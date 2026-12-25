import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import type { ConversationRoleObservation, ConversationRoleState } from '../application/conversation-role-observer.js';
import { controlSocketPath, controlTokenPath } from '../session/control.js';
import type { SessionEvent, SessionEventKind, SessionSnapshot } from '../session/types.js';

/**
 * Live agent activity, as reported by each managed session runtime.
 *
 * - busy / awaiting_permission / idle / failed / starting come from the
 *   session's own snapshot, re-read at every lifecycle event it emits
 *   (state, turn_stop, permission, error).
 * - stopped: the runtime answered and reports its session is not alive.
 * - unavailable: the role publishes no control endpoint, so no runtime can
 *   be observed. This is not proof that the agent is offline.
 * - unknown: observation was lost, or the last turn ended without a reported
 *   boundary (`boundary: 'unobserved'`). Never presented as idle.
 */
export type RoleActivityState =
  | 'busy' | 'awaiting_permission' | 'idle' | 'failed' | 'starting' | 'stopped' | 'unavailable' | 'unknown';
export interface RoleActivity {
  state: RoleActivityState;
  source?: SessionSnapshot['messageSource'];
  boundary?: 'unobserved';
  detail?: string;
  /**
   * The latest turn whose end this runtime reported, in event order. A turn that
   * starts and finishes between two deliveries still advances this record, so
   * a completed transition is never lost to coalescing.
   */
  lastTurn?: { turnId?: string; startedAt?: string; endedAt: string; stopReason?: string; cancellationSource?: string; failed?: boolean; error?: string };
  /** The endpoint discovery observer failed; an established runtime follow is unaffected. */
  discovery?: 'failed';
  observedAt: string;
}

/** `state` event reason: a steering-started turn's lease ended by adapter silence. */
export const TURN_BOUNDARY_UNOBSERVED = 'turn-boundary-unobserved';

/** Session events that change turn or session lifecycle. Output and tool events do not. */
const LIFECYCLE: ReadonlySet<SessionEventKind> = new Set(['state', 'turn_stop', 'permission', 'error', 'message_activity']);

function messageField(state: RoleActivityState, source: RoleActivity['source']) {
  return state === 'busy' && (source === 'telegram' || source === 'peer' || source === 'messages')
    ? { source } : {};
}

// Diagnostic details can include tool output. Only expose them to the permitted journal.
export function publicActivity(row: RoleActivity, journal = false): RoleActivity {
  const {state, observedAt, boundary, discovery} = row;
  return {state, observedAt, ...(journal && row.detail ? {detail:row.detail} : {}), ...messageField(state,row.source),
    ...(boundary ? {boundary} : {}), ...(discovery ? {discovery} : {})};
}

export function activityFromSnapshot(snapshot: SessionSnapshot, observedAt = new Date().toISOString()): RoleActivity {
  const activity = activityState(snapshot, observedAt);
  // The runtime's own last error stays visible in every state it reports.
  return snapshot.lastError && !activity.detail ? { ...activity, detail: snapshot.lastError } : activity;
}

function activityState(snapshot: SessionSnapshot, observedAt: string): RoleActivity {
  if (!snapshot.alive) return { state: 'stopped', ...(snapshot.lastError ? { detail: snapshot.lastError } : {}), observedAt };
  switch (snapshot.readiness) {
    case 'running': return { state: 'busy', observedAt, ...messageField('busy',snapshot.messageSource) };
    case 'awaiting_permission': return { state: 'awaiting_permission', observedAt };
    case 'starting': return { state: 'starting', observedAt };
    case 'failed': return { state: 'failed', ...(snapshot.lastError ? { detail: snapshot.lastError } : {}), observedAt };
    case 'idle': return snapshot.turnBoundary === 'unobserved'
      ? { state: 'unknown', boundary: 'unobserved', detail: 'the last turn ended without a reported boundary', observedAt }
      : { state: 'idle', observedAt };
    default: return { state: 'unknown', detail: 'unrecognized session readiness', observedAt };
  }
}

/** A passive control follow: never acquires the controller, never replays retained events. */
export interface ActivityFollow { close(): void }
export type OpenActivityFollow = (stateDir: string, handlers: {
  snapshot(snapshot: SessionSnapshot): void;
  /** Live lifecycle events in runtime order (never retained replay). */
  event(event: SessionEvent): void;
  closed(detail: string): void;
}) => ActivityFollow;

export const openActivityFollow: OpenActivityFollow = (stateDir, handlers) => {
  let socket: Socket | undefined, closed = false, token: string;
  const close = (detail: string) => {
    if (closed) return;
    closed = true; socket?.destroy(); handlers.closed(detail);
  };
  try { token = readFileSync(controlTokenPath(stateDir), 'utf8').trim(); }
  catch (error) { queueMicrotask(() => close(`cannot read the role control token: ${(error as Error).message}`)); return { close: () => { closed = true; } }; }
  socket = createConnection(controlSocketPath(stateDir));
  socket.setEncoding('utf8');
  const request = (command: 'follow' | 'snapshot', fields: Record<string, unknown> = {}) =>
    socket!.write(JSON.stringify({ version: 1, id: `${command}:${randomUUID()}`, token, command, ...fields }) + '\n');
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk;
    for (let newline = buffer.indexOf('\n'); newline >= 0 && !closed; newline = buffer.indexOf('\n')) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: any;
      try { message = JSON.parse(line); } catch { close('malformed control message'); return; }
      if (message.event) {
        // Apply each lifecycle event in order, then reconcile with the runtime's own
        // snapshot (answered after every event already written on this socket).
        if (!message.event.replayed && LIFECYCLE.has(message.event.kind)) { handlers.event(message.event); request('snapshot'); }
        continue;
      }
      if (message.ok !== true) { close(`control request refused: ${String(message.error ?? 'unknown error')}`); return; }
      // The follow baseline (retained page snapshot) and later snapshot answers are both authoritative.
      const snapshot = message.result?.snapshot ?? message.result;
      if (snapshot && typeof snapshot === 'object' && typeof snapshot.readiness === 'string') handlers.snapshot(snapshot);
    }
  });
  socket.once('connect', () => request('follow', { since: Number.MAX_SAFE_INTEGER, controller: false }));
  socket.once('error', error => close(`role control socket: ${error.message}`));
  socket.once('close', () => close('role control connection closed'));
  return { close: () => { closed = true; socket?.destroy(); } };
};

interface Entry {
  observation: ConversationRoleObservation;
  lifetime?: string;
  follow?: ActivityFollow;
  /** A replaced discovery observer adopts the established follow instead of reopening it. */
  adopt?: boolean;
  /** The turn observed starting and not yet observed ending. */
  turn?: { turnId?: string; startedAt: string; stop?: { turnId?: string; stopReason?: string; cancellationSource?: string }; error?: string };
  activity: RoleActivity;
}

/**
 * Owns one passive runtime follow per managed role in this web process.
 * The role's control endpoint publication (the existing per-role observer)
 * attaches and detaches the follow; everything after attachment is runtime
 * events. There is no polling, retry timer or ledger read.
 */
export class RuntimeActivity {
  readonly producerGeneration = randomUUID();
  #position = 0;
  #closed = false;
  readonly #roles = new Map<string, Entry>();
  readonly #listeners = new Set<() => void>();
  constructor(private readonly deps: {
    observeRole(roleId: string, listener: (state: ConversationRoleState) => void): ConversationRoleObservation;
    openFollow?: OpenActivityFollow;
    now?: () => string;
  }) {}

  get position(): number { return this.#position; }

  /** Align followed roles with the current managed role set. */
  sync(roleIds: readonly string[]): void {
    if (this.#closed) return;
    const wanted = new Set(roleIds);
    let changed = false;
    for (const [id, entry] of this.#roles) if (!wanted.has(id)) {
      this.#roles.delete(id); entry.follow?.close(); entry.observation.dispose(); changed = true;
    }
    for (const id of wanted) {
      const existing = this.#roles.get(id);
      if (!existing) {
        const entry = { activity: { state: 'unknown', detail: 'observation starting', observedAt: this.#now() } } as Entry;
        this.#roles.set(id, entry);
        this.#observe(id, entry);
        changed = true;
      } else if (existing.observation.snapshot().health !== 'healthy') {
        // A failed discovery observer is replaced at the next role-set alignment
        // (a structural projection), never on a timer. A live follow is kept.
        existing.observation.dispose();
        existing.adopt = existing.follow !== undefined;
        this.#observe(id, existing);
        changed = true;
      }
    }
    if (changed) this.#publish();
  }

  #observe(id: string, entry: Entry) {
    let initial = true, pending: ConversationRoleState | undefined;
    entry.observation = this.deps.observeRole(id, state => {
      if (initial) { pending = state; return; }
      this.#role(id, entry, state);
    });
    initial = false;
    this.#role(id, entry, pending ?? entry.observation.snapshot(), false);
  }

  snapshot(): Record<string, RoleActivity> {
    return Object.fromEntries([...this.#roles].map(([id, entry]) => [id, { ...entry.activity }]));
  }

  subscribe(listener: () => void): () => void {
    if (!this.#closed) this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of this.#roles.values()) { entry.follow?.close(); entry.observation.dispose(); }
    this.#roles.clear(); this.#listeners.clear();
  }

  #now() { return this.deps.now?.() ?? new Date().toISOString(); }

  #set(id: string, entry: Entry, activity: Omit<RoleActivity, 'observedAt'>, publish = true) {
    if (this.#roles.get(id) !== entry) return;
    entry.activity = { ...activity, observedAt: this.#now() };
    if (publish) this.#publish();
  }

  #role(id: string, entry: Entry, state: ConversationRoleState, publish = true) {
    if (this.#closed || this.#roles.get(id) !== entry) return;
    if (state.health !== 'healthy') {
      // Discovery only attaches follows. An established runtime follow keeps
      // delivering; without one, the runtime cannot be found: unknown.
      if (entry.follow) this.#set(id, entry, { ...entry.activity, discovery: 'failed' }, publish);
      else this.#set(id, entry, { state: 'unknown', discovery: 'failed', detail: `session endpoint discovery ${state.failure ?? state.health}` }, publish);
      return;
    }
    if (entry.adopt) {
      entry.adopt = false;
      if (entry.follow && state.availability === 'available') {
        entry.lifetime = state.roleLifetime;
        const { discovery: _failed, ...rest } = entry.activity;
        this.#set(id, entry, rest, publish);
        return;
      }
    }
    if (state.availability !== 'available' || !state.stateDir) {
      entry.follow?.close(); entry.follow = undefined; entry.lifetime = undefined;
      this.#set(id, entry, { state: 'unavailable', detail: 'no session control endpoint is published' }, publish);
      return;
    }
    // Same endpoint and token: the existing follow remains authoritative.
    if (entry.follow && entry.lifetime === state.roleLifetime) return;
    entry.follow?.close();
    entry.lifetime = state.roleLifetime;
    this.#set(id, entry, { state: 'unknown', detail: 'connecting to the session runtime' }, publish);
    const follow = (this.deps.openFollow ?? openActivityFollow)(state.stateDir, {
      snapshot: snapshot => {
        if (entry.follow !== follow) return;
        const next = activityFromSnapshot(snapshot);
        this.#set(id, entry, { ...next, ...(entry.activity.lastTurn ? { lastTurn: entry.activity.lastTurn } : {}), ...(entry.activity.discovery ? { discovery: entry.activity.discovery } : {}) });
      },
      event: event => { if (entry.follow === follow) this.#event(id, entry, event); },
      closed: detail => {
        if (entry.follow !== follow) return;
        entry.follow = undefined; entry.lifetime = undefined;
        // Losing the connection proves observation ended, not that the session stopped.
        this.#set(id, entry, { state: 'unknown', detail });
      },
    });
    entry.follow = follow;
  }

  /**
   * Ordered lifecycle evidence; the following snapshot reconciles anything else.
   * A turn ends only where the runtime reports readiness leaving `running`
   * (with turn_stop details when sent). Generic error events are diagnostics:
   * they never end a turn on their own.
   */
  #event(id: string, entry: Entry, event: SessionEvent) {
    const current = entry.activity;
    const keep = { ...(current.lastTurn ? { lastTurn: current.lastTurn } : {}), ...(current.discovery ? { discovery: current.discovery } : {}) };
    if (event.kind === 'error') {
      if (entry.turn && event.text) entry.turn.error = event.text;
      if (event.text) this.#set(id, entry, { ...current, detail: event.text });
      return;
    }
    if (event.kind === 'turn_stop') {
      if (current.source) this.#set(id,entry,{...keep,state:'unknown'});
      if (entry.turn) entry.turn.stop = {
        ...(event.turnId ? { turnId: event.turnId } : {}),
        ...(event.stopReason ? { stopReason: event.stopReason } : {}),
        ...(event.cancellationSource ? { cancellationSource: event.cancellationSource } : {}),
      };
      return;
    }
    if (event.kind === 'permission') {
      if (event.status === 'pending') this.#set(id, entry, { ...keep, state: 'awaiting_permission' });
      return;
    }
    if (event.kind !== 'state') return;
    if (event.status === 'running') {
      if (!entry.turn) entry.turn = { ...(event.turnId ? { turnId: event.turnId } : {}), startedAt: event.at };
      this.#set(id, entry, { ...keep, state: 'busy' });
      return;
    }
    if (event.status !== 'idle' && event.status !== 'failed') {
      if (event.status === 'awaiting_permission') this.#set(id, entry, { ...keep, state: 'awaiting_permission' });
      return;
    }
    const turn = entry.turn;
    entry.turn = undefined;
    const unobserved = event.status === 'idle' && event.reason === TURN_BOUNDARY_UNOBSERVED;
    // The runtime left `running`: that observed transition ends the turn.
    const lastTurn: RoleActivity['lastTurn'] = turn && !unobserved ? {
      ...(turn.stop?.turnId ?? turn.turnId ? { turnId: turn.stop?.turnId ?? turn.turnId } : {}),
      startedAt: turn.startedAt,
      endedAt: event.at,
      ...(turn.stop?.stopReason ? { stopReason: turn.stop.stopReason } : {}),
      ...(turn.stop?.cancellationSource ? { cancellationSource: turn.stop.cancellationSource } : {}),
      // Failed only when the runtime reports readiness failed; an observed error is recorded, not judged.
      ...(event.status === 'failed' ? { failed: true } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    } : current.lastTurn;
    const base = { ...(lastTurn ? { lastTurn } : {}), ...(current.discovery ? { discovery: current.discovery } : {}) };
    if (event.status === 'failed') this.#set(id, entry, { ...base, state: 'failed', ...(event.text ? { detail: event.text } : {}) });
    else if (unobserved) this.#set(id, entry, { ...base, state: 'unknown', boundary: 'unobserved', detail: 'the last turn ended without a reported boundary' });
    else this.#set(id, entry, { ...base, state: 'idle' });
  }

  #publish() {
    this.#position++;
    for (const listener of [...this.#listeners]) { try { listener(); } catch { /* listeners own their failures */ } }
  }
}
