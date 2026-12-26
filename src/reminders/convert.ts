/**
 * Offline, operator-only v1 conversion. Never imported by the runner or MCP.
 * Caller must fence all writers, supply a verified identity and resolved role
 * definitions, and retain the returned manifest seal outside both directories.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { fsyncDirectory, replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { OURS_ADDRESS } from '../ours-address.js';
import {
  ReminderStore,
  validReminderSnapshot,
  MAX_OPEN_REMINDERS,
  SELF_REMINDERS_FILE,
  type StoreFile,
} from './store.js';
import { deterministicJitter } from './jitter.js';

const once = '.self-reminders.json',
  cycles = '.scheduled-loops.json',
  target = SELF_REMINDERS_FILE;
const pending = '.schedule-conversion.pending',
  manifest = 'manifest.json';
const originals = [once, cycles];
const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const serial = (v: unknown) => JSON.stringify(v) + '\n';
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Schedule conversion refused: inconsistent or changed evidence');
}
const word = z.string().min(1),
  hex = z.string().regex(/^[a-f0-9]{64}$/),
  integer = z.int().nonnegative();
const instant = z.iso.datetime();
const owner = z.strictObject({
  cid: z.string().regex(OURS_ADDRESS),
  instance: word,
  action: word,
  role: word,
  lifetime: z.enum(['permanent', 'temporary']),
});
const definition = z.strictObject({
  name: word,
  role: word,
  intervalMs: integer,
  initialDelayMs: integer,
  jitterMs: integer,
  enabled: z.boolean(),
  prompt: word,
  promptBytes: integer,
  promptHash: hex,
  definitionHash: hex,
  sourceFile: word,
});
const source = z.strictObject({
  dir: word,
  backup: word,
  owner,
  generation: z.int().positive(),
  definitions: z.array(definition),
});
export type ConversionSource = z.infer<typeof source>;
const interrupt = z.strictObject({
  requestedAt: instant,
  target: z.strictObject({
    source: word,
    promptId: word,
    generation: word,
    sessionId: word.optional(),
  }),
  outcome: z.enum(['requested', 'cancelled', 'ended', 'forced', 'failed', 'unknown']),
  settledAt: instant.optional(),
  reason: word.optional(),
});
const reminders = z.strictObject({
  version: z.literal(1),
  owner,
  reminders: z.record(
    word,
    z.strictObject({
      id: word,
      requestKey: word,
      requestDigest: hex,
      revision: z.int().positive(),
      state: z.enum(['active', 'acknowledged', 'delivered', 'expired', 'cancelled']),
      title: word,
      note: z.string(),
      localTime: word,
      timeZone: word,
      fold: z.union([z.literal(0), z.literal(1)]).optional(),
      dueAt: instant,
      lateWindowSeconds: z.int().min(60).max(604800),
      expiresAt: instant,
      createdAt: instant,
      updatedAt: instant,
      closedReason: word.optional(),
      interrupt: z.literal(true).optional(),
    }),
  ),
  events: z.record(
    word,
    z.strictObject({
      id: word,
      reminderId: word,
      revision: z.int().positive(),
      state: z.enum([
        'pending',
        'admitting',
        'dispatched',
        'uncertain',
        'acknowledged',
        'invalidated',
        'expired',
      ]),
      createdAt: instant,
      attempts: integer,
      retryAt: instant.optional(),
      promptId: word.optional(),
      admittedAt: instant.optional(),
      dispatchedAt: instant.optional(),
      closedAt: instant.optional(),
      reason: word.optional(),
      interrupt: interrupt.optional(),
      interruptDeferred: word.optional(),
    }),
  ),
});
const counter = z.strictObject({
  started: integer,
  completed: integer,
  failed: integer,
  cancelled: integer,
  skipped: integer,
  skippedBusy: integer,
  skippedMissed: integer,
});
const loops = z.strictObject({
  version: z.literal(1),
  role: word,
  ownerKey: hex,
  generation: hex,
  clock: z.strictObject({ lastWallMs: integer }),
  health: z.enum(['healthy', 'degraded', 'failed']),
  anomaly: word.nullable(),
  loops: z.record(
    word,
    z.strictObject({
      definitionHash: hex,
      promptHash: hex,
      enabled: z.boolean(),
      operatorDisabled: z.boolean(),
      nextScheduledAt: instant,
      nextDueAt: instant,
      lastScheduledAt: instant.nullable(),
      lastStartedAt: instant.nullable(),
      lastFinishedAt: instant.nullable(),
      lastOutcome: word.nullable(),
      lastCancellationSource: word.nullable(),
      lastRunId: word.nullable(),
      activeRunId: z.null(),
      counts: counter,
      lastError: z.strictObject({ kind: word, at: instant }).nullable(),
      missedGap: z
        .strictObject({
          count: z.int().positive(),
          fromAt: instant,
          throughAt: instant,
          detectedAt: instant,
        })
        .nullable(),
    }),
  ),
});

function verify(input: ConversionSource) {
  const s = source.parse(input);
  check(
    resolve(s.dir) === s.dir &&
      resolve(s.backup) === s.backup &&
      s.dir !== s.backup &&
      !s.backup.startsWith(s.dir + sep) &&
      !s.dir.startsWith(s.backup + sep),
  );
  for (const item of s.definitions) {
    const { role, name, intervalMs, initialDelayMs, jitterMs, enabled, prompt } = item;
    check(
      role === s.owner.role &&
        digest(prompt) === item.promptHash &&
        Buffer.byteLength(prompt) === item.promptBytes &&
        digest({ role, name, intervalMs, initialDelayMs, jitterMs, enabled }) ===
          item.definitionHash,
    );
  }
  return s;
}
function privateDir(dir: string) {
  const st = lstatSync(dir);
  check(
    st.isDirectory() &&
      realpathSync(dir) === dir &&
      (st.mode & 0o077) === 0 &&
      st.uid === process.getuid?.(),
  );
}
function read(dir: string, key: string) {
  const file = join(dir, key),
    st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  check(
    st.isFile() &&
      st.nlink === 1 &&
      st.size <= 16 * 1024 * 1024 &&
      (st.mode & 0o077) === 0 &&
      st.uid === process.getuid?.(),
  );
  const raw = readFileSync(file);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
}
function write(dir: string, key: string, value: string) {
  check(read(dir, key) === null);
  replaceFileAtomically(join(dir, key), value, 0o600, {}, { durable: true });
  check(read(dir, key) === value);
}
function remove(dir: string, key: string, value: string) {
  check(read(dir, key) === value);
  unlinkSync(join(dir, key));
  fsyncDirectory(dir);
}
function convert(s: ConversionSource, old: string | null, history: string | null) {
  const { owner, definitions, generation } = s;
  let out!: StoreFile;
  const store = new ReminderStore(
    s.backup,
    owner,
    Date.now,
    () => {},
    (_, contents) => {
      out = JSON.parse(contents);
    },
  );
  store.reconcile(definitions);
  if (history !== null) {
    const prev = loops.parse(JSON.parse(history));
    check(
      prev.role === owner.role &&
        prev.ownerKey === digest([owner.cid, owner.instance, owner.action, generation]),
    );
    check(
      prev.generation ===
        digest(
          definitions.map(({ name, definitionHash, promptHash }) => ({
            name,
            definitionHash,
            promptHash,
          })),
        ),
    );
    check(Object.keys(prev.loops).length === definitions.length && prev.health !== 'failed');
    for (const item of definitions) {
      const row = Object.values(out.reminders).find((r) => r.template?.key === item.name);
      const prior = prev.loops[item.name];
      check(
        row &&
          row.template &&
          row.cursor.kind === 'interval' &&
          prior &&
          prior.definitionHash === item.definitionHash &&
          prior.promptHash === item.promptHash &&
          prior.enabled === item.enabled &&
          row.note === item.prompt,
      );
      const nominal = Date.parse(prior.nextScheduledAt);
      check(
        Date.parse(prior.nextDueAt) ===
          nominal + deterministicJitter(item.role, item.name, nominal, item.jitterMs),
      );
      row.cursor.grid.anchor = nominal;
      row.cursor.dueAt = Date.parse(prior.nextDueAt);
      row.dueAt = row.localTime = prior.nextDueAt;
      if (prior.operatorDisabled) {
        row.state = 'cancelled';
        row.template.overridden = true;
        if (item.enabled) row.closedReason = 'operator_disabled';
      }
      if (prior.missedGap) {
        const gap = prior.missedGap;
        check(gap.fromAt <= gap.throughAt && gap.throughAt < prior.nextScheduledAt);
        const id = 'rev_' + randomUUID();
        out.events[id] = {
          id,
          reminderId: row.id,
          revision: row.revision,
          state: 'expired',
          createdAt: gap.detectedAt,
          closedAt: gap.detectedAt,
          firstDue: gap.fromAt,
          lastDue: gap.throughAt,
          count: gap.count,
          reason: 'legacy_missed',
          attempts: 0,
        };
        row.previousGap = id;
      }
    }
  }
  const templates = Object.keys(out.reminders).length;
  check(templates === definitions.length);
  if (old !== null) {
    const prev = reminders.parse(JSON.parse(old));
    check(digest(prev.owner) === digest(owner));
    const keys = new Set<string>();
    for (const [id, row] of Object.entries(prev.reminders)) {
      check(
        !keys.has(row.requestKey) &&
          !Object.hasOwn(out.reminders, id) &&
          Date.parse(row.dueAt) + row.lateWindowSeconds * 1000 === Date.parse(row.expiresAt),
      );
      keys.add(row.requestKey);
      out.reminders[id] = {
        ...row,
        rule: { kind: 'once', local_time: row.localTime, time_zone: row.timeZone, fold: row.fold },
        cursor: { kind: 'once', dueAt: Date.parse(row.dueAt) },
      };
    }
    const active = new Set<string>();
    for (const [id, e] of Object.entries(prev.events)) {
      const r = prev.reminders[e.reminderId];
      check(r && !Object.hasOwn(out.events, id));
      if (!['acknowledged', 'invalidated', 'expired'].includes(e.state)) {
        check(
          !active.has(r.id) &&
            e.revision === r.revision &&
            r.state === (['pending', 'admitting'].includes(e.state) ? 'active' : 'delivered'),
        );
        active.add(r.id);
      }
      const due = e.revision === r.revision ? r.dueAt : e.createdAt;
      out.events[id] = { ...e, firstDue: due, lastDue: due, count: 1 };
      if (e.state === 'uncertain') {
        out.events[id].state = 'pending';
        out.events[id].redelivery = true;
        delete out.events[id].closedAt;
        delete out.events[id].promptId;
        out.reminders[r.id].state = 'active';
      }
    }
    check(Object.values(prev.reminders).every((r) => r.state !== 'delivered' || active.has(r.id)));
    check(Object.keys(out.reminders).length === templates + keys.size);
  }
  check(
    validReminderSnapshot(out) &&
      Object.values(out.reminders).filter((r) => r.state === 'active' || r.state === 'delivered')
        .length <= MAX_OPEN_REMINDERS,
  );
  return out;
}

function summary(out: StoreFile) {
  const rows = Object.values(out.reminders),
    templates = rows.filter((r) => r.template).length;
  return {
    once: rows.length - templates,
    templates,
    events: Object.keys(out.events).length,
    active: rows.filter((r) => r.state === 'active').length,
  };
}
function signedPlan(s: ConversionSource, copies: Map<string, string | null>, data: StoreFile) {
  return serial({
    version: 1,
    source: digest(s),
    ...summary(data),
    files: Object.fromEntries([...copies].map(([k, v]) => [k, v === null ? null : hash(v)])),
  });
}
// Template hashes, jitter slots and the migration seal all bind the role.
// Updating just owner.cid after conversion would invalidate that evidence.
function requireCurrentRole(s: ConversionSource) {
  if (s.owner.lifetime === 'permanent' && s.owner.role === 'FleetCoordinator')
    throw Error('Complete the permanent FleetCoordinator rename to Assistant before schedule conversion');
}
export function planConversion(input: ConversionSource) {
  const s = verify(input);
  requireCurrentRole(s);
  privateDir(s.dir);
  check(realpathSync(dirname(s.backup)) === dirname(s.backup));
  check(!readPending(s.dir) && read(s.dir, target) === null);
  const copies = new Map(originals.map((k) => [k, read(s.dir, k)]));
  check([...copies.values()].some((v) => v !== null));
  mkdirSync(s.backup, { mode: 0o700 });
  fsyncDirectory(dirname(s.backup));
  privateDir(s.backup);
  const data = convert(s, copies.get(once)!, copies.get(cycles)!);
  copies.set(target, serial(data));
  for (const [key, value] of copies) if (value !== null) write(s.backup, key, value);
  const raw = signedPlan(s, copies, data);
  write(s.backup, manifest, raw);
  return { seal: hash(raw), ...summary(data) };
}
function readPending(dir: string) {
  const marker = read(dir, pending);
  check(marker === null || hex.safeParse(marker).success);
  return marker;
}
/** Only the exact plan is reversible. Refuse even a valid post-boot checkpoint. */
export function changeSchedules(
  input: ConversionSource,
  seal: string,
  action: 'apply' | 'restore',
  afterStep = () => {},
) {
  const s = verify(input);
  check(action === 'apply' || action === 'restore');
  if (action === 'apply') requireCurrentRole(s);
  privateDir(s.dir);
  privateDir(s.backup);
  return withSynchronousFileLock(join(s.dir, '.schedule-convert.lock'), () => {
    const raw = read(s.backup, manifest);
    check(raw && hash(raw) === seal);
    const keys = [...originals, target];
    const copies = new Map(keys.map((k) => [k, read(s.backup, k)]));
    const data = JSON.parse(copies.get(target)!);
    check(validReminderSnapshot(data) && signedPlan(s, copies, data) === raw);
    const marker = readPending(s.dir);
    check(marker === null || marker === seal);
    const current = new Map(keys.map((k) => [k, read(s.dir, k)]));
    for (const key of keys)
      check(current.get(key) === null || current.get(key) === copies.get(key));
    const before =
      current.get(target) === null && originals.every((k) => current.get(k) === copies.get(k));
    const after = current.get(target) !== null && originals.every((k) => current.get(k) === null);
    if (marker === null) {
      check(before || after);
      if (action === 'apply' ? after : before) return summary(data);
      write(s.dir, pending, seal);
      afterStep();
    }
    // Establish and check the new side before retiring any file on the other side.
    for (const key of action === 'apply' ? [target] : originals) {
      const v = copies.get(key)!;
      if (v !== null && current.get(key) === null) {
        write(s.dir, key, v);
        afterStep();
      }
      check(read(s.dir, key) === v);
    }
    for (const key of action === 'apply' ? originals : [target]) {
      const v = current.get(key)!;
      if (v !== null) {
        remove(s.dir, key, v);
        afterStep();
      }
      check(read(s.dir, key) === null);
    }
    remove(s.dir, pending, seal);
    return summary(data);
  });
}
