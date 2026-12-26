import { validCursor, afterClockCorrection, revisedWallSlot } from './planner.js';
import { templateStatus, type TemplateAction } from './template-control.js';
import type { ResolvedRoleLoop } from '../loops/config.js';
import { canonicalAddress } from '../ours-address.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { replaceFileAtomically } from '../atomic-file.js';
import { collectSlots, planRule, ruleSchema, type Cursor, type ScheduleRule } from './planner.js';
import { ReminderScheduleError, resolveSchedule } from './schedule.js';

/**
 * Durable, private, single-writer state for one agent's self-reminders.
 *
 * The runner that supervises the agent is the only writer: the agent's MCP
 * tools, the dispatch timer and the session's release guard all run in that
 * one process, and every mutation here is synchronous, so each method call is
 * its own linearization point. Asynchronous callers (a queue receipt, a turn
 * completion) never carry state across an `await`; they re-read the current
 * record and apply only forward transitions, so a late receipt can never undo
 * an acknowledgement, update or cancellation that happened meanwhile.
 *
 * Event lifecycle — the boundary that matters is `dispatched`:
 *
 *   pending ──admit──▶ admitting ──release guard──▶ dispatched ──ack──▶ acknowledged
 *      ▲                   │                            │
 *      └── not released ───┘                            └─ restart ─▶ uncertain (held)
 *
 * `dispatched` is written durably by the session's release guard immediately
 * before the prompt is handed to the model. An event found `admitting` after a
 * restart therefore provably never reached the model (reminder prompt bodies
 * are not retained, so session recovery cannot replay them) and is retried
 * under the same event id. An event found `dispatched` may or may not have been
 * seen. One-off events allow a single marked recovery. Recurring schedules
 * carry the uncertain event id into their next wake.
 *
 * Urgency is an explicit opt-in per reminder (`interrupt`). Absent means false,
 * so stores written before it existed keep their exact idle-only meaning, and
 * an older runtime that ignores the field stays idle-only. An urgent event may
 * request at most ONE interruption of the agent's current turn per revision:
 * the request is durably recorded before the session is asked to cancel, so a
 * crash, a forced adapter restart or a second urgent reminder can never turn
 * it into a cancellation loop. Every later admission of that event is
 * idle-only, and only the release guard ever records `dispatched`.
 */

export const SELF_REMINDERS_FILE = '.schedules.json';
export const MAX_OPEN_REMINDERS = 100;
export const MAX_RETAINED_CLOSED = 200;
export const DEFAULT_LATE_WINDOW_SECONDS = 3600;
export const MAX_LATE_WINDOW_SECONDS = 7 * 24 * 3600;
export const MIN_LATE_WINDOW_SECONDS = 60;
const MAX_HORIZON_MS = 5 * 366 * 24 * 3600 * 1000;
const MAX_TITLE_CHARS = 200;
const MAX_NOTE_CHARS = 16384;
const MAX_REQUEST_KEY_CHARS = 200;

export type ReminderState = 'active' | 'delivered' | 'acknowledged' | 'cancelled' | 'expired';
export type ReminderEventState =
  'pending' | 'admitting' | 'dispatched' | 'uncertain' | 'acknowledged' | 'invalidated' | 'expired';

/**
 * Who a store belongs to. The fields that must match depend on lifetime,
 * because that is what each lifetime keeps stable across its ordinary
 * stop/start:
 *
 * - `permanent`: an orderly stop releases the managed runtime, and the next
 *   start provisions a new runtime instance and action for the SAME identity
 *   and state directory. Ownership is the role plus its identity CID. A
 *   removed agent's state directory is deleted, so a later same-named agent
 *   starts without this store; a replaced identity has a different CID.
 * - `temporary` (including task members): suspend/resume keeps the runtime
 *   instance and action, and retirement archives the directory with this store
 *   removed. Ownership is role, CID, instance and action.
 */
export interface ReminderOwner {
  role: string;
  lifetime: 'permanent' | 'temporary';
  /** Logical managed-runtime instance. */
  instance: string;
  cid: string;
  /** Creation action of that runtime instance. */
  action: string;
}

export interface ReminderRecord {
  id: string;
  rule: ScheduleRule;
  cursor: Cursor;
  template?: { key: string; hash: string; overridden: boolean; removed?: boolean };
  lastUncertain?: string;
  adjustment?: {
    reason: 'zone_rules_changed' | 'clock_reversed' | 'enabled';
    previous_due_at: string;
    at: string;
  };
  previousGap?: string;
  requestKey: string;
  requestDigest: string;
  revision: number;
  state: ReminderState;
  title: string;
  note: string;
  localTime: string;
  timeZone: string;
  fold?: 0 | 1;
  dueAt: string;
  lateWindowSeconds?: number;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
  closedReason?: string;
  /** Present (true) only for an urgent reminder; absent is the idle-only default. */
  interrupt?: true;
}

/**
 * What became of an urgent event's single interruption request. `requested` is
 * the durable mark written before the session is asked to cancel; it is never
 * evidence that anything was cancelled or delivered.
 *
 * - `cancelled`: the target turn's own terminal result says it was cancelled
 *   by this request (correlated, not inferred).
 * - `ended`: the session reported the cancellation settled, but the target's
 *   terminal could not be correlated, or it ended some other way.
 * - `forced`: the adapter ignored the cancel and was restarted.
 * - `failed`: the control call failed; it may or may not have reached the adapter.
 * - `unknown`: the supervisor restarted before the outcome was recorded.
 */
export type ReminderInterruptOutcome =
  'requested' | 'cancelled' | 'ended' | 'forced' | 'failed' | 'unknown';
const INTERRUPT_OUTCOMES = new Set<string>([
  'requested',
  'cancelled',
  'ended',
  'forced',
  'failed',
  'unknown',
]);

/**
 * The exact turn an urgent event asked to stop: typed provenance and the
 * session's own identifiers for it (prompt id within that session generation),
 * never a body.
 */
export interface ReminderInterruptTarget {
  source: string;
  promptId: string;
  generation: string;
  sessionId?: string;
}

export interface ReminderEventInterrupt {
  requestedAt: string;
  target: ReminderInterruptTarget;
  outcome: ReminderInterruptOutcome;
  settledAt?: string;
  reason?: string;
}

export interface ReminderEvent {
  id: string;
  reminderId: string;
  revision: number;
  state: ReminderEventState;
  createdAt: string;
  firstDue: string;
  lastDue: string;
  count: number;
  skippedDates?: number;
  uncertainPrevious?: string;
  previousGap?: string;
  redelivery?: boolean;
  manual?: true;
  deferredReason?: string;
  deferredAt?: string;
  turnOutcome?: string;
  previousTurnOutcome?: string;
  attempts: number;
  retryAt?: string;
  promptId?: string;
  admittedAt?: string;
  dispatchedAt?: string;
  closedAt?: string;
  reason?: string;
  /** The one interruption an urgent event may have requested. */
  interrupt?: ReminderEventInterrupt;
  /** Why an urgent event last found the busy turn not interruptible (diagnostic). */
  interruptDeferred?: string;
}

export interface StoreFile {
  checkpoint: number;
  health: 'healthy' | 'degraded' | 'failed';
  version: 2;
  owner: ReminderOwner;
  reminders: Record<string, ReminderRecord>;
  events: Record<string, ReminderEvent>;
}

export class ReminderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ReminderError';
  }
}

export interface ReminderWriter {
  (path: string, contents: string): void;
}

const durableWrite: ReminderWriter = (path, contents) =>
  replaceFileAtomically(path, contents, 0o600, {}, { durable: true });

const OPEN_EVENT_STATES = new Set<ReminderEventState>([
  'pending',
  'admitting',
  'dispatched',
  'uncertain',
]);
const iso = (ms: number) => new Date(ms).toISOString();

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function text(raw: unknown, field: string, max: number, required: boolean): string {
  if (raw === undefined || raw === null) {
    if (required) throw new ReminderError('invalid_request', `${field} is required`);
    return '';
  }
  if (typeof raw !== 'string') throw new ReminderError('invalid_request', `${field} must be text`);
  const value = raw.replace(/\r\n?/g, '\n').normalize('NFC');
  if (required && !value.trim())
    throw new ReminderError('invalid_request', `${field} must not be blank`);
  if (value.includes('\0'))
    throw new ReminderError('invalid_request', `${field} must not contain NUL`);
  if (Array.from(value).length > max)
    throw new ReminderError('invalid_request', `${field} exceeds ${max} characters`);
  return value;
}

function lateWindow(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < MIN_LATE_WINDOW_SECONDS ||
    raw > MAX_LATE_WINDOW_SECONDS
  )
    throw new ReminderError(
      'invalid_request',
      `late_window_seconds must be a whole number from ${MIN_LATE_WINDOW_SECONDS} to ${MAX_LATE_WINDOW_SECONDS}`,
    );
  return raw;
}

function revisionOf(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1)
    throw new ReminderError(
      'invalid_request',
      'expected_revision must be the current positive revision',
    );
  return raw;
}

export interface ScheduleInput {
  rule?: ScheduleRule;
  title?: unknown;
  note?: unknown;
  local_time?: unknown;
  time_zone?: unknown;
  fold?: unknown;
  late_window_seconds?: unknown;
  interrupt?: unknown;
}

function urgency(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean')
    throw new ReminderError('invalid_request', 'interrupt must be true or false');
  return raw;
}

export interface ReminderView {
  id: string;
  /** The caller's own idempotency key, so a retried or interrupted run can find its work. */
  request_key: string;
  rule: ScheduleRule;
  origin: 'config' | 'agent';
  overridden: boolean;
  revision: number;
  state: ReminderState;
  title: string;
  note: string;
  local_time: string;
  time_zone: string;
  fold?: 0 | 1;
  due_at: string;
  late_window_seconds?: number;
  /** True only when this reminder may interrupt a busy turn when due. */
  interrupt: boolean;
  expires_at?: string;
  created_at: string;
  updated_at: string;
  adjustment?: ReminderRecord['adjustment'];
  closed_reason?: string;
  /** The current revision's wake, if one exists. */
  event?: {
    id: string;
    state: ReminderEventState;
    revision: number;
    interrupt_state?: ReminderInterruptOutcome;
  };
}

export class ReminderStore {
  readonly path: string;
  private state: StoreFile;

  /**
   * Load or create the store for exactly this owner (see `ReminderOwner`). A
   * store written for anyone else is never adopted: it is moved aside and
   * nothing in it is delivered, so a same-named successor or a replaced
   * identity cannot inherit a predecessor's wakes.
   */
  constructor(
    stateDir: string,
    readonly owner: ReminderOwner,
    private readonly now: () => number,
    private readonly log: (line: string) => void = () => {},
    private readonly write: ReminderWriter = durableWrite,
  ) {
    for (const file of [
      '.self-reminders.json',
      '.scheduled-loops.json',
      '.schedule-conversion.pending',
    ]) {
      if (lstatSync(join(stateDir, file), { throwIfNoEntry: false }))
        throw Error('Offline schedule conversion required');
    }
    this.path = join(stateDir, SELF_REMINDERS_FILE);
    let restored: StoreFile | undefined;
    if (lstatSync(this.path, { throwIfNoEntry: false })) {
      let reason: string | undefined;
      try {
        if (!privateFile(this.path)) throw new Error('insecure');
        const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as StoreFile;
        if (parsed.version === 2 && sameOwner(parsed.owner, owner)) this.refreshWallSlots(parsed);
        if (!validReminderSnapshot(parsed)) reason = 'corrupt';
        else if (!sameOwner(parsed.owner, owner)) reason = 'foreign-owner';
        else {
          // A permanent agent's runtime is re-provisioned on every orderly
          // start; record the current one, keep the reminders.
          parsed.owner = { ...owner };
          restored = parsed;
        }
      } catch {
        reason = 'corrupt';
      }
      if (reason === 'corrupt') throw Error('Unreadable or corrupt schedule state');
      if (!restored) {
        const aside = `${this.path}.${reason}-${now()}`;
        renameSync(this.path, aside);
        this.log(
          `[${owner.role}] self-reminder store ${reason}; moved aside, nothing in it will be delivered`,
        );
      }
    }
    this.state = restored ?? {
      version: 2,
      checkpoint: now(),
      health: 'healthy',
      owner: { ...owner },
      reminders: {},
      events: {},
    };
    if (restored) this.recover();
    this.persist();
  }

  private refreshWallSlots(file: StoreFile) {
    const at = iso(this.now());
    for (const row of Object.values(file.reminders)) {
      if (
        (row.state !== 'active' && row.state !== 'delivered') ||
        row.rule.kind === 'interval' ||
        row.rule.kind !== row.cursor.kind ||
        validCursor(row.rule, row.cursor, this.owner.role, row.requestKey)
      )
        continue;
      if (row.cursor.dueAt !== Date.parse(row.dueAt)) continue;
      let cursor: Cursor | undefined;
      try {
        cursor = revisedWallSlot(row.rule, row.cursor);
      } catch (error) {
        if (
          !(error instanceof ReminderScheduleError) ||
          !['nonexistent_local_time', 'invalid_time_zone', 'ambiguous_local_time'].includes(
            error.code,
          )
        )
          throw error;
        this.supersedeEvents(file, row.id, 'zone_rules_unresolvable', at);
        row.revision++;
        row.state = 'cancelled';
        row.closedReason = 'zone_rules_unresolvable';
        row.updatedAt = at;
        continue;
      }
      if (!cursor) continue;
      // Preserve the history of earlier revisions, only pending events use the new date.
      if (row.state === 'active') {
        this.supersedeEvents(file, row.id, 'zone_rules_changed', at);
        row.revision++;
      }
      row.adjustment = { reason: 'zone_rules_changed', previous_due_at: row.dueAt, at };
      row.cursor = cursor;
      row.dueAt = iso(cursor.dueAt);
      row.updatedAt = at;
      if (cursor.kind === 'calendar') row.timeZone = cursor.rule.time_zone;
      if (row.lateWindowSeconds) row.expiresAt = iso(cursor.dueAt + row.lateWindowSeconds * 1000);
    }
  }

  /** Release is durable. One uncertain one-off may be reissued with its original id. */
  private recover(): void {
    const at = iso(this.now());
    for (const event of Object.values(this.state.events)) {
      // An interruption requested by the previous process has an unknown end.
      // Keep the mark (so it is never requested again) and say so.
      if (event.interrupt?.outcome === 'requested')
        event.interrupt = {
          ...event.interrupt,
          outcome: 'unknown',
          settledAt: at,
          reason: 'restarted_before_outcome',
        };
      if (event.state === 'admitting') {
        // The release guard never ran, so the model never saw it.
        event.state = 'pending';
        delete event.promptId;
        delete event.retryAt;
      } else if (event.state === 'dispatched' && event.turnOutcome !== 'completed') {
        const owner = this.state.reminders[event.reminderId];
        event.reason = 'restarted_after_dispatch';
        if (
          owner &&
          owner.revision === event.revision &&
          owner.rule.kind === 'once' &&
          !event.redelivery
        ) {
          owner.state = 'active';
          event.redelivery = true;
          event.previousTurnOutcome = event.turnOutcome;
          delete event.turnOutcome;
          event.state = 'pending';
          delete event.promptId;
          delete event.retryAt;
        } else {
          event.state = 'uncertain';
          event.closedAt = at;
          if (owner && owner.revision === event.revision && owner.rule.kind !== 'once')
            owner.lastUncertain = event.id;
        }
      }
    }
  }

  private failed = false;
  checkpoint() {
    if (Math.abs(this.now() - this.state.checkpoint) >= 120000) this.persist();
  }
  status() {
    return templateStatus(this.state, this.failed);
  }
  private persist(): void {
    this.state.checkpoint = this.now();
    try {
      this.write(this.path, JSON.stringify(this.state) + '\n');
      this.failed = false;
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  /**
   * Apply a mutation and persist it as one step. If the write fails the
   * in-memory state is restored, so memory never claims what disk does not.
   */
  private commit<T>(mutate: (state: StoreFile) => T): T {
    const before = structuredClone(this.state);
    try {
      const result = mutate(this.state);
      this.persist();
      return result;
    } catch (error) {
      this.state = before;
      throw error;
    }
  }

  private reminder(id: unknown): ReminderRecord {
    if (typeof id !== 'string' || !Object.hasOwn(this.state.reminders, id))
      throw new ReminderError('not_found', 'no such reminder for this agent');
    return this.state.reminders[id]!;
  }

  private event(id: unknown): ReminderEvent {
    if (typeof id !== 'string' || !Object.hasOwn(this.state.events, id))
      throw new ReminderError('not_found', 'no such reminder event for this agent');
    return this.state.events[id]!;
  }

  private schedule(input: ScheduleInput, previous?: ReminderRecord, key = '') {
    const title =
      input.title === undefined && previous
        ? previous.title
        : text(input.title, 'title', MAX_TITLE_CHARS, true);
    const note =
      input.note === undefined && previous
        ? previous.note
        : text(input.note, 'note', MAX_NOTE_CHARS, false);
    if (Buffer.byteLength(note) > 16384)
      throw new ReminderError('invalid_request', 'note exceeds 16 KiB UTF-8');
    const onceFields =
      input.local_time !== undefined || input.time_zone !== undefined || input.fold !== undefined;
    if (input.rule && onceFields)
      throw new ReminderError('invalid_request', 'Choose rule or local_time');
    const retime = !!input.rule || onceFields || !previous;
    const interrupt =
      input.interrupt === undefined && previous ? !!previous.interrupt : urgency(input.interrupt);
    try {
      const rule = ruleSchema.parse(
        input.rule ??
          (!retime
            ? previous!.rule
            : {
                kind: 'once',
                local_time: input.local_time ?? previous?.localTime,
                time_zone: input.time_zone ?? previous?.timeZone,
                fold:
                  input.fold ??
                  (input.local_time === undefined && input.time_zone === undefined
                    ? previous?.fold
                    : undefined),
              }),
      );
      const late =
        input.late_window_seconds === undefined && previous && previous.rule.kind === rule.kind
          ? previous.lateWindowSeconds
          : lateWindow(input.late_window_seconds);
      if (rule.kind !== 'once' && late !== undefined)
        throw new ReminderError('invalid_request', 'Expiration applies only to one-off schedules');
      const now = this.now();
      const cursor = retime
        ? planRule(
            rule,
            now,
            this.owner.role,
            previous?.template?.key ?? previous?.requestKey ?? key,
          )
        : previous!.cursor;
      const dueAt = cursor.dueAt;
      if (retime && rule.kind === 'once') {
        if (dueAt <= now)
          throw new ReminderError('not_in_future', 'the reminder time must be in the future');
        if (dueAt - now > MAX_HORIZON_MS)
          throw new ReminderError('too_far', 'the reminder time must be within five years');
      }
      const when =
        rule.kind === 'once'
          ? resolveSchedule(rule.local_time, rule.time_zone, rule.fold)
          : {
              localTime: rule.kind === 'calendar' ? rule.time : iso(dueAt),
              timeZone: rule.kind === 'calendar' ? rule.time_zone : 'UTC',
              fold: undefined,
            };
      return {
        title,
        note,
        localTime: when.localTime,
        timeZone: when.timeZone,
        fold: when.fold,
        dueAt,
        late,
        interrupt,
        rule,
        cursor,
      };
    } catch (error) {
      if (error instanceof ReminderError) throw error;
      if (error instanceof ReminderScheduleError)
        throw new ReminderError(error.code, error.message);
      throw new ReminderError('invalid_request', 'Invalid schedule rule');
    }
  }

  /** Synchronize trusted configuration once at boot and on definition changes.
   * The stable template key is separate from the model-supplied request namespace.
   * A cancelled template remains a tombstone until its definition changes. */
  reconcile(definitions: readonly ResolvedRoleLoop[]) {
    const byName = new Map(definitions.map((item) => [item.name, item]));
    if (
      byName.size !== definitions.length ||
      definitions.some((item) => item.role !== this.owner.role)
    )
      throw new ReminderError('invalid_request', 'Invalid schedule owner or duplicate definition');
    return this.commit((state) => {
      const at = iso(this.now());
      const existing = new Map<string, ReminderRecord>();
      for (const row of Object.values(state.reminders)) {
        if (!row.template) continue;
        existing.set(row.template.key, row);
        if (!byName.has(row.template.key) && !row.template.removed) {
          this.supersedeEvents(state, row.id, 'template_removed', at);
          row.template.removed = true;
          row.state = 'cancelled';
          row.closedReason = 'template_removed';
          row.revision++;
          row.updatedAt = at;
        }
      }
      for (const item of definitions) {
        const previous = existing.get(item.name);
        const hash = digest([item.definitionHash, item.promptHash]);
        if (previous?.template?.hash === hash && !previous.template.removed) continue;
        const values = this.schedule(
          {
            title: item.name,
            note: item.prompt,
            rule: {
              kind: 'interval',
              interval_ms: item.intervalMs,
              initial_delay_ms: item.initialDelayMs,
              jitter_ms: item.jitterMs,
            },
          },
          undefined,
          item.name,
        );
        if (
          previous &&
          !previous.template?.removed &&
          previous.state === 'active' &&
          JSON.stringify(previous.rule) === JSON.stringify(values.rule)
        ) {
          values.cursor = previous.cursor;
          values.dueAt = previous.cursor.dueAt;
          values.localTime = previous.localTime;
        }
        const id = previous?.id ?? 'rem_' + randomUUID();
        if (previous) this.supersedeEvents(state, id, 'template_changed', at);
        state.reminders[id] = {
          id,
          requestKey: 'config:' + item.name,
          requestDigest: hash,
          revision: (previous?.revision ?? 0) + 1,
          state: item.enabled ? 'active' : 'cancelled',
          ...(!item.enabled ? { closedReason: 'template_disabled' } : {}),
          template: { key: item.name, hash, overridden: false },
          title: values.title,
          note: values.note,
          rule: values.rule,
          cursor: values.cursor,
          localTime: values.localTime,
          timeZone: values.timeZone,
          dueAt: iso(values.dueAt),
          createdAt: previous?.createdAt ?? at,
          updatedAt: at,
        };
      }
      if (this.openCount() > MAX_OPEN_REMINDERS)
        throw new ReminderError('limit_reached', 'Too many active schedules');
    });
  }

  templateAction(key: string, action: 'enable' | 'disable' | 'run'): TemplateAction {
    const row = Object.values(this.state.reminders).find(
      (r) => r.template?.key === key && !r.template.removed,
    );
    if (!row || row.closedReason === 'template_disabled') return { state: 'unavailable' };
    if (action === 'disable') {
      if (row.state === 'active') this.cancel(row.id, row.revision);
      return { state: 'disabled' };
    }
    if (action === 'enable') {
      if (row.state !== 'active')
        this.commit(() => {
          const next = collectSlots(row.cursor, this.now()).next;
          if (!next) throw new ReminderError('not_in_future', 'Set a new future time');
          if (this.openCount() >= MAX_OPEN_REMINDERS)
            throw new ReminderError('limit_reached', 'Too many active schedules');
          row.adjustment = { reason: 'enabled', previous_due_at: row.dueAt, at: iso(this.now()) };
          row.cursor = next;
          row.dueAt = iso(next.dueAt);
          if (next.kind === 'interval') row.localTime = row.dueAt;
          row.state = 'active';
          row.revision++;
          row.updatedAt = iso(this.now());
          delete row.closedReason;
          row.template!.overridden = true;
        });
      return { state: 'enabled' };
    }
    if (row.state !== 'active') return { state: 'disabled' };
    const open = this.openEvent(row);
    if (open) return { state: 'queued', runId: open.id };
    if (row.cursor.dueAt <= this.now()) return { state: 'queued', runId: row.id };
    return this.commit((state) => {
      const at = iso(this.now()),
        id = 'rev_' + randomUUID();
      state.events[id] = {
        id,
        reminderId: row.id,
        revision: row.revision,
        manual: true,
        createdAt: at,
        firstDue: at,
        lastDue: at,
        state: 'pending',
        attempts: 0,
        count: 1,
        ...(row.lastUncertain ? { uncertainPrevious: row.lastUncertain } : {}),
      };
      this.prune(state);
      return { state: 'queued' as const, runId: id };
    });
  }

  private openCount(): number {
    return Object.values(this.state.reminders).filter(
      (item) => item.state === 'active' || item.state === 'delivered',
    ).length;
  }

  create(requestKey: unknown, input: ScheduleInput): { reminder: ReminderView; created: boolean } {
    const key = text(requestKey, 'request_key', MAX_REQUEST_KEY_CHARS, true);
    const requestDigest = digest({
      ...(input.rule ? { rule: ruleSchema.safeParse(input.rule).data ?? input.rule } : {}),
      title: input.title ?? null,
      note: input.note ?? null,
      local_time: input.local_time ?? null,
      time_zone: input.time_zone ?? null,
      fold: input.fold ?? null,
      late_window_seconds: input.late_window_seconds ?? null,
      // Only an explicit urgent request changes the digest, so a retry of a
      // call made before `interrupt` existed (or with it false) still matches.
      ...(input.interrupt === true ? { interrupt: true } : {}),
    });
    const existing = Object.values(this.state.reminders).find(
      (item) => !item.template && item.requestKey === key,
    );
    if (existing) {
      if (existing.requestDigest !== requestDigest)
        throw new ReminderError(
          'request_key_conflict',
          'request_key was already used with different input',
        );
      return { reminder: this.view(existing), created: false };
    }
    if (this.openCount() >= MAX_OPEN_REMINDERS)
      throw new ReminderError(
        'limit_reached',
        `at most ${MAX_OPEN_REMINDERS} open reminders per agent`,
      );
    const values = this.schedule(input, undefined, key);
    return this.commit((state) => {
      const at = iso(this.now());
      const record: ReminderRecord = {
        id: `rem_${randomUUID()}`,
        requestKey: key,
        requestDigest,
        revision: 1,
        state: 'active',
        rule: values.rule,
        cursor: values.cursor,
        title: values.title,
        note: values.note,
        localTime: values.localTime,
        timeZone: values.timeZone,
        ...(values.fold === undefined ? {} : { fold: values.fold }),
        dueAt: iso(values.dueAt),
        lateWindowSeconds: values.late,
        expiresAt: values.late === undefined ? undefined : iso(values.dueAt + values.late * 1000),
        createdAt: at,
        updatedAt: at,
        ...(values.interrupt ? { interrupt: true as const } : {}),
      };
      state.reminders[record.id] = record;
      this.prune(state);
      return { reminder: this.view(record), created: true };
    });
  }

  update(id: unknown, expectedRevision: unknown, input: ScheduleInput): ReminderView {
    const record = this.reminder(id);
    const revision = revisionOf(expectedRevision);
    if (record.revision !== revision)
      throw new ReminderError('stale_revision', `reminder is at revision ${record.revision}`);
    if (record.state !== 'active' && record.state !== 'delivered')
      throw new ReminderError('closed', `reminder is ${record.state}`);
    if (Object.values(input).every((value) => value === undefined))
      throw new ReminderError('invalid_request', 'nothing to update');
    const values = this.schedule(input, record);
    return this.commit((state) => {
      const target = state.reminders[record.id]!;
      const at = iso(this.now());
      this.supersedeEvents(state, target.id, 'superseded_by_update', at);
      Object.assign(target, {
        revision: target.revision + 1,
        state: 'active' as const,
        rule: values.rule,
        cursor: values.cursor,
        title: values.title,
        note: values.note,
        localTime: values.localTime,
        timeZone: values.timeZone,
        dueAt: iso(values.dueAt),
        lateWindowSeconds: values.late,
        expiresAt: values.late === undefined ? undefined : iso(values.dueAt + values.late * 1000),
        updatedAt: at,
      });
      if (values.fold === undefined) delete target.fold;
      else target.fold = values.fold;
      if (values.interrupt) target.interrupt = true;
      else delete target.interrupt;
      if (target.template) target.template.overridden = true;
      delete target.lastUncertain;
      delete target.closedReason;
      return this.view(target);
    });
  }

  cancel(id: unknown, expectedRevision: unknown): ReminderView {
    const record = this.reminder(id);
    const revision = revisionOf(expectedRevision);
    if (record.revision !== revision)
      throw new ReminderError('stale_revision', `reminder is at revision ${record.revision}`);
    if (record.state !== 'active' && record.state !== 'delivered')
      throw new ReminderError('closed', `reminder is ${record.state}`);
    return this.commit((state) => {
      const target = state.reminders[record.id]!;
      const at = iso(this.now());
      this.supersedeEvents(state, target.id, 'cancelled', at);
      target.revision++;
      if (target.template) target.template.overridden = true;
      target.state = 'cancelled';
      target.closedReason = 'cancelled';
      target.updatedAt = at;
      this.prune(state);
      return this.view(target);
    });
  }

  list(filter: { state?: unknown; limit?: unknown; after?: unknown } = {}) {
    const scope = filter.state ?? 'open';
    if (!['open', 'closed', 'all'].includes(scope as string))
      throw new ReminderError('invalid_request', "state must be 'open', 'closed' or 'all'");
    const limit = filter.limit ?? 50;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new ReminderError('invalid_request', 'limit must be 1..100');
    if (filter.after !== undefined && typeof filter.after !== 'string')
      throw new ReminderError(
        'invalid_request',
        'after must be a reminder id from a previous page',
      );
    const open = (item: ReminderRecord) => item.state === 'active' || item.state === 'delivered';
    const rows = Object.values(this.state.reminders)
      .filter((item) => scope === 'all' || (scope === 'open') === open(item))
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
    const start = filter.after ? rows.findIndex((item) => item.id === filter.after) + 1 : 0;
    if (filter.after && start === 0)
      throw new ReminderError('invalid_request', 'after does not name a reminder in this listing');
    const page = rows.slice(start, start + limit);
    const more = start + limit < rows.length;
    return {
      reminders: page.map((item) => this.view(item)),
      more,
      ...(more ? { after: page.at(-1)!.id } : {}),
      uncertain_events: Object.values(this.state.events).filter(
        (event) => event.state === 'uncertain',
      ).length,
    };
  }

  inspect(eventId: unknown) {
    const event = this.event(eventId);
    const record = this.state.reminders[event.reminderId];
    const now = this.now();
    const current = Boolean(record && record.revision === event.revision);
    const eligible = Boolean(
      record &&
      current &&
      (event.state === 'dispatched' || event.state === 'uncertain') &&
      (record.state === 'delivered' || record.state === 'active'),
    );
    return {
      event: this.eventView(event),
      history: Object.values(this.state.events)
        .filter((e) => e.reminderId === event.reminderId)
        .slice(-20)
        .reverse()
        .map((e) => this.eventView(e)),
      reminder: record ? this.view(record) : undefined,
      current,
      eligible,
      late_by_ms: record ? Math.max(0, now - Date.parse(event.firstDue)) : undefined,
    };
  }

  ack(eventId: unknown, expectedRevision: unknown) {
    const event = this.event(eventId);
    const revision = revisionOf(expectedRevision);
    if (event.revision !== revision)
      throw new ReminderError('stale_revision', `event belongs to revision ${event.revision}`);
    if (event.state === 'acknowledged')
      return { event: this.eventView(event), acknowledged: true, duplicate: true };
    if (event.state !== 'dispatched' && event.state !== 'uncertain')
      throw new ReminderError('not_acknowledgeable', `event is ${event.state}`);
    const record = this.state.reminders[event.reminderId];
    if (!record || record.revision !== event.revision)
      throw new ReminderError(
        'stale_revision',
        'the reminder changed after this wake; this event is no longer current',
      );
    return this.commit((state) => {
      const target = state.events[event.id]!;
      const at = iso(this.now());
      target.state = 'acknowledged';
      target.closedAt = at;
      const owner = state.reminders[target.reminderId]!;
      if (owner.lastUncertain === target.id) delete owner.lastUncertain;
      if (owner.rule.kind === 'once') {
        owner.state = 'acknowledged';
        owner.closedReason = 'acknowledged';
      }
      owner.updatedAt = at;
      this.prune(state);
      return { event: this.eventView(target), acknowledged: true, duplicate: false };
    });
  }

  // ── dispatch side (runner only) ────────────────────────────────────────────

  /**
   * Earliest instant the dispatcher has work, or undefined when idle.
   * `live` names admissions still owned by a queued prompt in this process:
   * their own completion re-arms the dispatcher, so they are not work here.
   */
  nextWorkAt(live: ReadonlySet<string> = new Set()): number | undefined {
    let next: number | undefined;
    const consider = (value: number) => {
      next = next === undefined ? value : Math.min(next, value);
    };
    for (const record of Object.values(this.state.reminders)) {
      if (record.state !== 'active') continue;
      const open = this.openEvent(record);
      if (open && live.has(open.id)) continue;
      if (!open) consider(Date.parse(record.dueAt));
      else if (open.state === 'pending') consider(Date.parse(open.retryAt ?? open.firstDue));
      else if (open.state === 'admitting') consider(Date.parse(open.firstDue));
      if (record.expiresAt && (!open || open.state === 'pending' || open.state === 'admitting'))
        consider(Date.parse(record.expiresAt));
    }
    return next;
  }

  private openEvent(record: ReminderRecord): ReminderEvent | undefined {
    return Object.values(this.state.events).find(
      (event) =>
        event.reminderId === record.id &&
        event.revision === record.revision &&
        (event.state === 'pending' || event.state === 'admitting'),
    );
  }

  /**
   * Expire what is past its window and create a pending event for each due
   * reminder. Returns the events ready to admit now, earliest due first.
   */
  sweep(live: ReadonlySet<string> = new Set()): ReminderEvent[] {
    const now = this.now();
    let changed = false;
    const ready: ReminderEvent[] = [];
    const next = structuredClone(this.state);
    for (const record of Object.values(next.reminders).sort((a, b) =>
      a.dueAt.localeCompare(b.dueAt),
    )) {
      if (record.state !== 'active') continue;
      const open = Object.values(next.events).find(
        (event) =>
          event.reminderId === record.id &&
          event.revision === record.revision &&
          (event.state === 'pending' || event.state === 'admitting'),
      );
      if (open && live.has(open.id)) continue;
      const corrected = afterClockCorrection(record.cursor, now);
      if (corrected && !open?.manual) {
        record.adjustment = {
          reason: 'clock_reversed',
          previous_due_at: record.dueAt,
          at: iso(now),
        };
        record.cursor = corrected;
        record.dueAt = iso(corrected.dueAt);
        if (corrected.kind === 'interval') record.localTime = record.dueAt;
        record.updatedAt = iso(now);
        if (open) {
          open.firstDue = open.lastDue = record.dueAt;
          open.count = 1;
          delete open.retryAt;
        }
        changed = true;
      }
      if (open?.state === 'admitting') {
        // No queued prompt in this process owns it (a write that would have
        // returned it to pending failed). The release guard never committed
        // a dispatch, so it is still undispatched: the same move as restart
        // recovery, made here so it can neither strand nor spin.
        open.state = 'pending';
        delete open.promptId;
        delete open.retryAt;
        changed = true;
      }
      if (
        record.expiresAt &&
        now >= Date.parse(record.expiresAt) &&
        (!open || open.state === 'pending')
      ) {
        if (open) {
          open.state = 'expired';
          open.closedAt = iso(now);
        }
        record.state = 'expired';
        record.closedReason = 'late_window_elapsed';
        record.updatedAt = iso(now);
        changed = true;
        continue;
      }
      if (open?.manual) {
        if (now >= Date.parse(open.firstDue) && (!open.retryAt || Date.parse(open.retryAt) <= now))
          ready.push(open);
        continue;
      }
      if (now < Date.parse(record.dueAt)) continue;
      const range = collectSlots(record.cursor, now);
      const span = {
        firstDue: record.dueAt,
        lastDue: iso(range.last!),
        count: range.count,
        skippedDates: range.skippedDates,
      };
      if (!open) {
        const event: ReminderEvent = {
          id: `rev_${randomUUID()}`,
          reminderId: record.id,
          revision: record.revision,
          state: 'pending',
          createdAt: iso(now),
          attempts: 0,
          ...span,
          ...(record.previousGap ? { previousGap: record.previousGap } : {}),
          ...(record.lastUncertain ? { uncertainPrevious: record.lastUncertain } : {}),
          ...(now - Date.parse(record.dueAt) >= 60000
            ? { deferredReason: 'overdue', deferredAt: record.dueAt }
            : {}),
        };
        next.events[event.id] = event;
        changed = true;
        ready.push(event);
      } else if (open.state === 'pending' && (!open.retryAt || Date.parse(open.retryAt) <= now)) {
        if (open.count !== span.count) {
          Object.assign(open, span);
          changed = true;
        }
        ready.push(open);
      }
    }
    if (changed) {
      this.prune(next);
      const before = this.state;
      this.state = next;
      try {
        this.persist();
      } catch (error) {
        this.state = before;
        throw error;
      }
    }
    return ready.map((event) => structuredClone(this.state.events[event.id]!));
  }

  markAdmitting(eventId: string) {
    return this.markBatch([eventId]);
  }

  markBatch(ids: readonly string[]): boolean {
    const now = this.now();
    if (
      !ids.length ||
      ids.some((id) => {
        const e = this.state.events[id],
          r = e && this.state.reminders[e.reminderId];
        return (
          !e ||
          e.state !== 'pending' ||
          !r ||
          r.state !== 'active' ||
          r.revision !== e.revision ||
          now < Date.parse(e.firstDue) ||
          (r.expiresAt && now >= Date.parse(r.expiresAt))
        );
      })
    )
      return false;
    return this.commit((state) => {
      for (const id of ids) {
        const e = state.events[id]!;
        e.state = 'admitting';
        e.attempts++;
        e.admittedAt = iso(now);
        delete e.retryAt;
      }
      return true;
    });
  }

  defer(ids: readonly string[], reason: string) {
    const rows = ids
      .map((id) => this.state.events[id])
      .filter((e) => e && e.state === 'pending' && e.deferredReason !== reason);
    if (rows.length)
      this.commit(() => {
        for (const e of rows) {
          e!.deferredReason = reason;
          e!.deferredAt ??= iso(this.now());
        }
      });
  }

  recordOutcome(ids: readonly string[], outcome: string) {
    const rows = ids
      .map((id) => this.state.events[id])
      .filter((e) => e?.dispatchedAt && !e.turnOutcome);
    if (rows.length)
      this.commit(() => {
        for (const e of rows) e!.turnOutcome = outcome;
      });
  }

  /** Record the session's queue receipt; never moves an event backwards. */
  recordReceipt(eventId: string, promptId: string): void {
    this.recordBatchReceipt([eventId], promptId);
  }
  recordBatchReceipt(ids: readonly string[], promptId: string) {
    const rows = ids
      .map((id) => this.state.events[id])
      .filter((e) => e && (e.state === 'admitting' || e.state === 'dispatched') && !e.promptId);
    if (rows.length)
      this.commit(() => {
        for (const e of rows) e!.promptId = promptId;
      });
  }

  /**
   * The release guard: called synchronously by the session at the moment the
   * prompt would be handed to the model. It returns true only after
   * `dispatched` is durably on disk; any doubt refuses the dispatch.
   */
  claimDispatch(eventId: string, stopping: boolean): { dispatch: boolean; reason?: string } {
    return this.claimBatch([eventId], stopping);
  }

  claimBatch(ids: readonly string[], stopping: boolean): { dispatch: boolean; reason?: string } {
    if (stopping) return { dispatch: false, reason: 'stopping' };
    if (!ids.length || new Set(ids).size !== ids.length)
      return { dispatch: false, reason: 'invalid_batch' };
    const now = this.now();
    const updates: Array<{
      event: ReminderEvent;
      record: ReminderRecord;
      next: Cursor | undefined;
    }> = [];
    for (const id of ids) {
      const event = this.state.events[id];
      if (!event || event.state !== 'admitting')
        return { dispatch: false, reason: 'event_not_admitting' };
      const record = this.state.reminders[event.reminderId];
      if (!record || record.revision !== event.revision || record.state !== 'active')
        return { dispatch: false, reason: 'stale_revision' };
      if (now < Date.parse(event.firstDue)) return { dispatch: false, reason: 'not_due' };
      if (record.expiresAt && now >= Date.parse(record.expiresAt)) {
        try {
          this.commit(() => {
            event.state = 'expired';
            event.reason = 'late_window_elapsed';
            event.closedAt = iso(now);
            record.state = 'expired';
            record.closedReason = 'late_window_elapsed';
            record.updatedAt = iso(now);
          });
        } catch {
          /* Still undispatched. */
        }
        return { dispatch: false, reason: 'expired' };
      }
      if (event.manual) {
        updates.push({ event, record, next: record.cursor });
        continue;
      }
      const range = collectSlots(record.cursor, now, true);
      if (range.count !== event.count) return { dispatch: false, reason: 'slots_changed' };
      updates.push({ event, record, next: range.next });
    }
    try {
      this.commit(() => {
        for (const { event, record, next } of updates) {
          event.state = 'dispatched';
          event.dispatchedAt = iso(now);
          delete record.lastUncertain;
          delete record.previousGap;
          if (next) {
            record.cursor = next;
            record.dueAt = iso(next.dueAt);
            if (next.kind === 'interval') record.localTime = record.dueAt;
          } else record.state = 'delivered';
          record.updatedAt = iso(now);
        }
      });
    } catch {
      return { dispatch: false, reason: 'dispatch_commit_failed' };
    }
    return { dispatch: true };
  }

  /**
   * Whether this undispatched event may still ask to interrupt a busy turn: its
   * reminder is urgent and current, and no interruption was ever requested
   * for it (in this process or before a restart).
   */
  mayInterrupt(eventId: string): boolean {
    const event = this.state.events[eventId];
    const record = event && this.state.reminders[event.reminderId];
    return Boolean(
      event &&
      record &&
      record.interrupt === true &&
      !event.interrupt &&
      (event.state === 'pending' || event.state === 'admitting') &&
      record.state === 'active' &&
      record.revision === event.revision,
    );
  }

  /**
   * Durable mark made BEFORE the session is asked to cancel. False: do not
   * interrupt. Once written it is never cleared, which is what bounds every
   * urgent event to one interruption.
   */
  markInterruptRequested(eventId: string, target: ReminderInterruptTarget): boolean {
    if (!this.mayInterrupt(eventId) || this.state.events[eventId]!.state !== 'admitting')
      return false;
    if (!target.source || !target.promptId || !target.generation) return false;
    const event = this.state.events[eventId]!;
    try {
      this.commit(() => {
        event.interrupt = {
          requestedAt: iso(this.now()),
          outcome: 'requested',
          target: {
            source: target.source,
            promptId: target.promptId,
            generation: target.generation,
            ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          },
        };
        delete event.interruptDeferred;
      });
    } catch {
      return false;
    }
    return true;
  }

  /**
   * Record why an urgent event did not interrupt this time. Written only when
   * the reason changes, so a long busy stretch costs one write, not one per poll.
   */
  recordInterruptDeferred(eventId: string, reason: string): void {
    const event = this.state.events[eventId];
    if (!event || event.interrupt || event.interruptDeferred === reason) return;
    try {
      this.commit(() => {
        event.interruptDeferred = reason;
      });
    } catch {
      /* diagnostic only */
    }
  }

  /** How the requested interruption ended. Diagnostic; never moves the event. */
  recordInterruptOutcome(
    eventId: string,
    outcome: Exclude<ReminderInterruptOutcome, 'requested'>,
    reason?: string,
  ): void {
    const event = this.state.events[eventId];
    if (!event?.interrupt || event.interrupt.outcome !== 'requested') return;
    try {
      this.commit(() => {
        event.interrupt = {
          ...event.interrupt!,
          outcome,
          settledAt: iso(this.now()),
          ...(reason ? { reason } : {}),
        };
      });
    } catch {
      /* stays `requested`: still never re-requested, still not delivered */
    }
  }

  /** Still the current, undispatched claim this process made? Re-checked after every await. */
  stillAdmitting(eventId: string): boolean {
    const event = this.state.events[eventId];
    const record = event && this.state.reminders[event.reminderId];
    return Boolean(
      event &&
      record &&
      event.state === 'admitting' &&
      record.state === 'active' &&
      record.revision === event.revision,
    );
  }

  /**
   * An admission that ended without the release guard dispatching it (queue
   * refused, session died, release refused while stopping) goes back to
   * pending. Anything already past `admitting` is left exactly as it is.
   */
  releaseUndispatched(eventId: string, retryAt: number): void {
    const event = this.state.events[eventId];
    if (!event || event.state !== 'admitting') return;
    try {
      this.commit(() => {
        event.state = 'pending';
        event.retryAt = iso(retryAt);
        delete event.promptId;
      });
    } catch {
      /* stays admitting; restart recovery makes the same move */
    }
  }

  eventSummary(eventId: string): { event: ReminderEvent; reminder: ReminderRecord } | undefined {
    const event = this.state.events[eventId];
    const reminder = event && this.state.reminders[event.reminderId];
    return event && reminder ? structuredClone({ event, reminder }) : undefined;
  }

  private supersedeEvents(state: StoreFile, reminderId: string, reason: string, at: string): void {
    for (const event of Object.values(state.events))
      if (event.reminderId === reminderId && OPEN_EVENT_STATES.has(event.state)) {
        event.state = 'invalidated';
        event.reason = reason;
        event.closedAt = at;
      }
  }

  /** Bound retained history; open reminders and their events are never dropped. */
  private prune(state: StoreFile): void {
    const history = Object.values(state.events)
      .filter(
        (e) =>
          e.state !== 'admitting' &&
          e.state !== 'pending' &&
          state.reminders[e.reminderId]?.rule.kind !== 'once',
      )
      .reverse();
    const keep = new Set<string>();
    for (const [i, e] of history.entries()) {
      if (
        keep.has(e.reminderId) &&
        i >= MAX_RETAINED_CLOSED &&
        state.reminders[e.reminderId]?.previousGap !== e.id
      )
        delete state.events[e.id];
      else keep.add(e.reminderId);
    }
    const closed = Object.values(state.reminders)
      .filter(
        (item) =>
          !item.template &&
          item.state !== 'active' &&
          item.state !== 'delivered' &&
          !Object.values(state.events).some(
            (event) => event.reminderId === item.id && event.state === 'uncertain',
          ),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const item of closed.slice(MAX_RETAINED_CLOSED)) {
      delete state.reminders[item.id];
      for (const [id, event] of Object.entries(state.events))
        if (event.reminderId === item.id) delete state.events[id];
    }
  }

  private view(record: ReminderRecord): ReminderView {
    const event = Object.values(this.state.events)
      .filter((item) => item.reminderId === record.id && item.revision === record.revision)
      .at(-1);
    return {
      id: record.id,
      request_key: record.requestKey,
      rule: structuredClone(record.rule),
      origin: record.template ? 'config' : 'agent',
      overridden: !!record.template?.overridden,
      revision: record.revision,
      state: record.state,
      title: record.title,
      note: record.note,
      local_time: record.localTime,
      time_zone: record.timeZone,
      ...(record.fold === undefined ? {} : { fold: record.fold }),
      due_at: record.dueAt,
      late_window_seconds: record.lateWindowSeconds,
      interrupt: record.interrupt === true,
      expires_at: record.expiresAt,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
      ...(record.adjustment ? { adjustment: { ...record.adjustment } } : {}),
      ...(record.closedReason ? { closed_reason: record.closedReason } : {}),
      ...(event
        ? {
            event: {
              id: event.id,
              state: event.state,
              revision: event.revision,
              ...(event.interrupt ? { interrupt_state: event.interrupt.outcome } : {}),
            },
          }
        : {}),
    };
  }

  private eventView(event: ReminderEvent) {
    return {
      id: event.id,
      reminder_id: event.reminderId,
      revision: event.revision,
      state: event.state,
      created_at: event.createdAt,
      first_due: event.firstDue,
      last_due: event.lastDue,
      count: event.count,
      manual: event.manual,
      skipped_dates: event.skippedDates,
      deferred_reason: event.deferredReason,
      deferred_at: event.deferredAt,
      previous_gap: event.previousGap,
      uncertain_previous: event.uncertainPrevious,
      redelivery: event.redelivery,
      turn_outcome: event.turnOutcome,
      previous_turn_outcome: event.previousTurnOutcome,
      ...(event.dispatchedAt ? { dispatched_at: event.dispatchedAt } : {}),
      ...(event.closedAt ? { closed_at: event.closedAt } : {}),
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.interruptDeferred ? { interrupt_deferred: event.interruptDeferred } : {}),
      ...(event.interrupt
        ? {
            interrupt: {
              state: event.interrupt.outcome,
              requested_at: event.interrupt.requestedAt,
              target_source: event.interrupt.target.source,
              target: {
                source: event.interrupt.target.source,
                prompt_id: event.interrupt.target.promptId,
                generation: event.interrupt.target.generation,
                ...(event.interrupt.target.sessionId
                  ? { session_id: event.interrupt.target.sessionId }
                  : {}),
              },
              ...(event.interrupt.settledAt ? { settled_at: event.interrupt.settledAt } : {}),
              ...(event.interrupt.reason ? { reason: event.interrupt.reason } : {}),
            },
          }
        : {}),
    };
  }
}

function sameOwner(a: ReminderOwner, b: ReminderOwner): boolean {
  if (
    a.role !== b.role ||
    a.lifetime !== b.lifetime ||
    canonicalAddress(a.cid) !== canonicalAddress(b.cid)
  )
    return false;
  return a.lifetime === 'permanent' || (a.instance === b.instance && a.action === b.action);
}

function privateFile(path: string): boolean {
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  return (
    stat.isFile() &&
    stat.nlink === 1 &&
    stat.size <= 16 * 1024 * 1024 &&
    (stat.mode & 0o400) !== 0 &&
    !stat.isSymbolicLink() &&
    (uid === undefined || stat.uid === uid)
  );
}

export function validReminderSnapshot(value: unknown): value is StoreFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as StoreFile;
  const owner = file.owner;
  if (
    file.version !== 2 ||
    !Number.isSafeInteger(file.checkpoint) ||
    !['healthy', 'degraded', 'failed'].includes(file.health) ||
    !owner ||
    typeof owner !== 'object' ||
    !['role', 'instance', 'cid', 'action'].every(
      (key) => typeof (owner as unknown as Record<string, unknown>)[key] === 'string',
    ) ||
    (owner.lifetime !== 'permanent' && owner.lifetime !== 'temporary') ||
    Array.isArray(file.events) ||
    Array.isArray(file.reminders) ||
    !file.reminders ||
    typeof file.reminders !== 'object' ||
    !file.events ||
    typeof file.events !== 'object'
  )
    return false;
  const reminderStates = new Set(['active', 'delivered', 'acknowledged', 'cancelled', 'expired']);
  const eventStates = new Set([
    'pending',
    'admitting',
    'dispatched',
    'uncertain',
    'acknowledged',
    'invalidated',
    'expired',
  ]);
  return (
    Object.entries(file.reminders).every(
      ([id, item]) =>
        item &&
        item.id === id &&
        /^rem_[a-f0-9-]{36}$/.test(id) &&
        /^[a-f0-9]{64}$/.test(item.requestDigest) &&
        Number.isSafeInteger(item.revision) &&
        item.revision >= 1 &&
        reminderStates.has(item.state) &&
        typeof item.requestKey === 'string' &&
        typeof item.title === 'string' &&
        typeof item.note === 'string' &&
        Buffer.byteLength(item.note) <= 16384 &&
        !!item.title.trim() &&
        !!item.requestKey.trim() &&
        (item.template === undefined ||
          (!!item.template &&
            typeof item.template.key === 'string' &&
            !!item.template.key &&
            typeof item.template.overridden === 'boolean' &&
            item.template.hash === item.requestDigest &&
            (item.template.removed === undefined || typeof item.template.removed === 'boolean'))) &&
        validCursor(
          item.rule,
          item.cursor,
          owner.role,
          item.template?.key ?? item.requestKey,
          item.state !== 'active' && item.state !== 'delivered',
        ) &&
        Number.isFinite(item.cursor.dueAt) &&
        item.cursor.dueAt === Date.parse(item.dueAt) &&
        (!item.expiresAt || Number.isFinite(Date.parse(item.expiresAt))) &&
        (item.interrupt === undefined || item.interrupt === true),
    ) &&
    Object.entries(file.events).every(
      ([id, item]) =>
        item &&
        item.id === id &&
        /^rev_[a-f0-9-]{36}$/.test(id) &&
        Object.hasOwn(file.reminders, item.reminderId) &&
        Number.isFinite(Date.parse(item.firstDue)) &&
        Date.parse(item.lastDue) >= Date.parse(item.firstDue) &&
        item.revision > 0 &&
        item.revision <= file.reminders[item.reminderId]!.revision &&
        typeof item.reminderId === 'string' &&
        Number.isSafeInteger(item.revision) &&
        eventStates.has(item.state) &&
        Number.isSafeInteger(item.attempts) &&
        Number.isSafeInteger(item.count) &&
        item.count > 0 &&
        (item.interrupt === undefined ||
          (typeof item.interrupt === 'object' &&
            item.interrupt !== null &&
            typeof item.interrupt.requestedAt === 'string' &&
            typeof item.interrupt.target?.source === 'string' &&
            typeof item.interrupt.target.promptId === 'string' &&
            typeof item.interrupt.target.generation === 'string' &&
            (item.interrupt.target.sessionId === undefined ||
              typeof item.interrupt.target.sessionId === 'string') &&
            INTERRUPT_OUTCOMES.has(item.interrupt.outcome))),
    )
  );
}

// Retirement also covers pre-conversion stores and interrupted migrations.
// Only remove these exact files, their quarantines and atomic staging copies.
export function removeReminderState(stateDir: string): void {
  const files = [SELF_REMINDERS_FILE, '.self-reminders.json', '.scheduled-loops.json', '.schedule-conversion.pending'];
  let names: string[];
  try { names = readdirSync(stateDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names)
    if (files.some(file => name === file || name.startsWith(`${file}.`) || name.startsWith(`.${file}.`)))
      rmSync(join(stateDir, name), { force: true });
}
