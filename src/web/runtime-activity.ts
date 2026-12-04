import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import type { ConversationRoleObservation, ConversationRoleState } from '../application/conversation-role-observer.js';
import { controlSocketPath, controlTokenPath } from '../session/control.js';
import type { SessionEventKind, SessionSnapshot } from '../session/types.js';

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
  boundary?: 'unobserved';
  detail?: string;
  observedAt: string;
}

/** Session events that change turn or session lifecycle. Output and tool events do not. */
const LIFECYCLE: ReadonlySet<SessionEventKind> = new Set(['state', 'turn_stop', 'permission', 'error']);

export function activityFromSnapshot(snapshot: SessionSnapshot, observedAt = new Date().toISOString()): RoleActivity {
  if (!snapshot.alive) return { state: 'stopped', ...(snapshot.lastError ? { detail: snapshot.lastError } : {}), observedAt };
  switch (snapshot.readiness) {
    case 'running': return { state: 'busy', observedAt };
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
        if (!message.event.replayed && LIFECYCLE.has(message.event.kind)) request('snapshot');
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
    // A failed endpoint observation is replaced at the next role-set alignment
    // (a structural projection), never on a timer.
    for (const [id, entry] of this.#roles) if (!wanted.has(id) || entry.observation.snapshot().health !== 'healthy') {
      this.#roles.delete(id); entry.follow?.close(); entry.observation.dispose(); changed = true;
    }
    for (const id of wanted) if (!this.#roles.has(id)) {
      const entry: Entry = { activity: { state: 'unknown', detail: 'observation starting', observedAt: this.#now() } } as Entry;
      this.#roles.set(id, entry);
      let initial = true, pending: ConversationRoleState | undefined;
      entry.observation = this.deps.observeRole(id, state => {
        if (initial) { pending = state; return; }
        this.#role(id, entry, state);
      });
      initial = false;
      this.#role(id, entry, pending ?? entry.observation.snapshot(), false);
      changed = true;
    }
    if (changed) this.#publish();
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
      entry.follow?.close(); entry.follow = undefined; entry.lifetime = undefined;
      this.#set(id, entry, { state: 'unknown', detail: `session endpoint observation ${state.failure ?? state.health}` }, publish);
      return;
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
      snapshot: snapshot => { if (entry.follow === follow) this.#set(id, entry, activityFromSnapshot(snapshot)); },
      closed: detail => {
        if (entry.follow !== follow) return;
        entry.follow = undefined; entry.lifetime = undefined;
        // Losing the connection proves observation ended, not that the session stopped.
        this.#set(id, entry, { state: 'unknown', detail });
      },
    });
    entry.follow = follow;
  }

  #publish() {
    this.#position++;
    for (const listener of [...this.#listeners]) { try { listener(); } catch { /* listeners own their failures */ } }
  }
}
