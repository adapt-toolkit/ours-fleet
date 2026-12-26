import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { planConversion, changeSchedules } from '../src/reminders/convert.js';
import { ReminderStore } from '../src/reminders/store.js';
import { deterministicJitter } from '../src/reminders/jitter.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const now = () => Date.parse('2027-01-01T00:00Z');
const owner = {
  role: 'Dev',
  cid: 'Dev@' + 'a'.repeat(64),
  action: 'action',
  instance: 'instance',
  lifetime: 'temporary' as const,
};
const input = {
  title: 'Review',
  local_time: '2027-01-01T01:00',
  time_zone: 'UTC',
  note: 'private',
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'schedule-convert-'));
  dirs.push(root);
  const dir = join(root, 'state'),
    backup = join(root, 'backup');
  mkdirSync(dir, { mode: 0o700 });
  const write = (path: string, v: unknown) =>
    writeFileSync(path, JSON.stringify(v), { mode: 0o600 });
  const store = new ReminderStore(dir, owner, now);
  const { id } = store.create('same-key', input).reminder;
  const old = JSON.parse(readFileSync(store.path, 'utf8'));
  delete old.health;
  delete old.checkpoint;
  old.version = 1;
  const row = old.reminders[id];
  delete row.rule;
  delete row.cursor;
  row.lateWindowSeconds = 3600;
  row.expiresAt = '2027-01-01T02:00:00.000Z';
  rmSync(store.path);
  const reminders = join(dir, '.self-reminders.json'),
    loops = join(dir, '.scheduled-loops.json');
  write(reminders, old);
  const base = {
    role: 'Dev',
    name: 'progress',
    intervalMs: 900000,
    initialDelayMs: 18000,
    jitterMs: 1000,
    enabled: true,
  };
  const prompt = 'a'.repeat(16384);
  const definitionHash = hash(base),
    promptHash = hash(prompt);
  const definitions = [
    {
      ...base,
      prompt,
      promptBytes: prompt.length,
      definitionHash,
      promptHash,
      sourceFile: 'sealed',
    },
  ];
  const at = now() - 300000;
  const nextDueAt = new Date(at + deterministicJitter('Dev', 'progress', at, 1000)).toISOString();
  const state = {
    version: 1,
    role: 'Dev',
    ownerKey: hash([owner.cid, owner.instance, owner.action, 1]),
    generation: hash([{ name: 'progress', definitionHash, promptHash }]),
    health: 'healthy',
    anomaly: null,
    clock: { lastWallMs: at },
    loops: {
      progress: {
        nextScheduledAt: new Date(at).toISOString(),
        nextDueAt,
        definitionHash,
        promptHash,
        enabled: true,
        operatorDisabled: true,
        missedGap: null,
        lastScheduledAt: null,
        lastStartedAt: null,
        lastFinishedAt: null,
        lastOutcome: null,
        lastRunId: null,
        lastCancellationSource: null,
        activeRunId: null,
        counts: {
          started: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
          skipped: 0,
          skippedBusy: 0,
          skippedMissed: 0,
        },
        lastError: null,
      },
    },
  };
  write(loops, state);
  const source = { dir, backup, owner, generation: 1, definitions };
  return { source, dir, old, write, id, reminders, loops, state, nextDueAt, output: store.path };
}

it('seals private copies, preserves keys, full instructions, disabled state, grid and deadlines', () => {
  const f = fixture();
  const plan = planConversion(f.source);
  expect(plan).toMatchObject({ once: 1, templates: 1, events: 0 });
  expect(JSON.stringify(plan)).not.toContain('private');
  expect(() => new ReminderStore(f.dir, owner, now)).toThrow(/conversion/);
  changeSchedules(f.source, plan.seal, 'apply');
  changeSchedules(f.source, plan.seal, 'apply');
  const store = new ReminderStore(f.dir, owner, now);
  expect(store.create('same-key', input)).toMatchObject({
    created: false,
    reminder: { id: f.id, expires_at: '2027-01-01T02:00:00.000Z' },
  });
  expect(store.list({ state: 'all' }).reminders).toContainEqual(
    expect.objectContaining({
      origin: 'config',
      due_at: f.nextDueAt,
      note: f.source.definitions[0].prompt,
      state: 'cancelled',
      overridden: true,
    }),
  );
  expect(() => changeSchedules(f.source, plan.seal, 'restore')).toThrow();
});
it.each([1, 2, 3, 4])('resumes or restores after durable transition %s', (step) => {
  for (const op of ['apply', 'restore'] as const) {
    const f = fixture(),
      { seal } = planConversion(f.source);
    let n = 0;
    expect(() =>
      changeSchedules(f.source, seal, 'apply', () => {
        if (++n === step) throw Error('interrupted');
      }),
    ).toThrow('interrupted');
    expect(() => new ReminderStore(f.dir, owner, now)).toThrow(/conversion/);
    changeSchedules(f.source, seal, op);
    changeSchedules(f.source, seal, op);
    expect(existsSync(f.output)).toBe(op === 'apply');
    changeSchedules(f.source, seal, 'restore');
    expect(JSON.parse(readFileSync(f.reminders, 'utf8'))).toEqual(f.old);
    expect(JSON.parse(readFileSync(f.loops, 'utf8'))).toEqual(f.state);
  }
});
it('refuses changed, missing, unbound, unknown or ambiguous data', () => {
  for (const error of [
    'foreign',
    'unknown',
    'run',
    'grid',
    'prompt',
    'source',
    'backup',
    'missing',
    'seal',
  ]) {
    const f = fixture();
    if (error === 'foreign') f.state.ownerKey = 'f'.repeat(64);
    if (error === 'unknown') Object.assign(f.old, { unknown: true });
    if (error === 'run') Object.assign(f.state.loops.progress, { activeRunId: 'active' });
    if (error === 'grid') f.state.loops.progress.nextDueAt = new Date(now()).toISOString();
    if (error === 'prompt') f.source.definitions[0].prompt = 'changed';
    f.write(f.reminders, f.old);
    f.write(f.loops, f.state);
    if (['foreign', 'unknown', 'run', 'grid', 'prompt'].includes(error)) {
      expect(() => planConversion(f.source)).toThrow();
      continue;
    }
    const { seal } = planConversion(f.source);
    if (error === 'missing') rmSync(f.loops);
    if (error === 'source') f.write(f.loops, {});
    if (error === 'backup') f.write(join(f.source.backup, '.self-reminders.json'), {});
    expect(() => changeSchedules(f.source, error === 'seal' ? 'invalid' : seal, 'apply')).toThrow();
    expect(existsSync(f.output)).toBe(false);
  }
});

it('carries forward an uncertain one-off without a loop file or a second schedule', () => {
  const f = fixture();
  rmSync(f.loops);
  f.source.definitions = [];
  const id = 'rev_00000000-0000-4000-8000-000000000001';
  const row = f.old.reminders[f.id];
  row.state = 'delivered';
  f.old.events[id] = {
    id,
    reminderId: f.id,
    revision: 1,
    attempts: 1,
    state: 'uncertain',
    createdAt: row.dueAt,
    dispatchedAt: row.dueAt,
  };
  f.write(f.reminders, f.old);
  const plan = planConversion(f.source);
  expect(plan).toMatchObject({ once: 1, templates: 0, events: 1, active: 1 });
  changeSchedules(f.source, plan.seal, 'apply');
  const open = () => new ReminderStore(f.dir, owner, () => Date.parse(row.dueAt) + 500);
  const store = open();
  expect(store.sweep()).toMatchObject([{ id, redelivery: true }]);
  expect(store.markAdmitting(id)).toBe(true);
  expect(store.claimDispatch(id, false).dispatch).toBe(true);
  const again = open();
  expect(again.sweep()).toHaveLength(0);
  expect(again.inspect(id).event.state).toBe('uncertain');
});
it('keeps a legacy missed gap visible at the next due slot', () => {
  const f = fixture();
  rmSync(f.reminders);
  const row = f.state.loops.progress;
  const at = new Date(now() - 1200000).toISOString();
  row.operatorDisabled = false;
  Object.assign(row, {
    missedGap: { count: 1, fromAt: at, throughAt: at, detectedAt: row.nextScheduledAt },
  });
  f.write(f.loops, f.state);
  const plan = planConversion(f.source);
  changeSchedules(f.source, plan.seal, 'apply');
  const store = new ReminderStore(f.dir, owner, now);
  const [due] = store.sweep();
  expect(due.previousGap).toBeTruthy();
  expect(store.inspect(due.id).history).toContainEqual(
    expect.objectContaining({
      id: due.previousGap,
      reason: 'legacy_missed',
      count: 1,
      first_due: at,
    }),
  );
});

it('requires the permanent FleetCoordinator rename before planning conversion', () => {
  const f = fixture();
  const previous = {...owner, role:'FleetCoordinator', cid:'FleetCoordinator@'+'a'.repeat(64), lifetime:'permanent' as const};
  rmSync(f.loops);
  f.old.owner = previous;
  f.write(f.reminders, f.old);
  const original = readFileSync(f.reminders);
  const source = {...f.source, owner:previous, definitions:[]};
  expect(() => planConversion(source)).toThrow(/rename.*Assistant/);
  expect(readFileSync(f.reminders)).toEqual(original);
  expect(existsSync(source.backup)).toBe(false);
  expect(existsSync(f.output)).toBe(false);
  const renamed = {...previous, role:'Assistant', cid:'Assistant@'+'a'.repeat(64)};
  f.old.owner = renamed;
  f.write(f.reminders, f.old);
  const ready = {...source, owner:renamed};
  const {seal} = planConversion(ready);
  changeSchedules(ready, seal, 'apply');
  const current = new ReminderStore(f.dir, renamed, now);
  expect(current.create('same-key', input)).toMatchObject({created:false, reminder:{id:f.id}});
});
