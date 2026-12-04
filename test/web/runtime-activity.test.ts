import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConversationRoleState } from '../../src/application/conversation-role-observer.js';
import { publishFleetResourceCommit } from '../../src/application/resource-observer.js';
import { RoleControlServer } from '../../src/session/control.js';
import type { SessionEvent, SessionSnapshot } from '../../src/session/types.js';
import { FleetResourceViews } from '../../src/web/resource-views.js';
import { activityFromSnapshot, openActivityFollow as openActivityFollowReal, RuntimeActivity, type OpenActivityFollow } from '../../src/web/runtime-activity.js';

const clean: Array<() => unknown> = [];
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); });

/** A managed session runtime as the control server sees it: snapshot + typed lifecycle events. */
function fakeSession() {
  let seq = 0;
  const listeners = new Set<(event: SessionEvent) => void>();
  const retained: SessionEvent[] = [];
  const state: { snapshot: SessionSnapshot } = { snapshot: { backend: 'acp', alive: true, readiness: 'idle' } };
  const attached = vi.fn();
  const session = {
    backend: 'acp', pid: process.pid, isAlive: () => true,
    snapshot: () => ({ ...state.snapshot }),
    eventsSince: (since: number) => retained.filter(event => event.seq > since),
    subscribe: (listener: (event: SessionEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    setControllerAttached: attached,
    queuePrompt: vi.fn(), interrupt: vi.fn(),
  };
  const emit = (kind: SessionEvent['kind'], snapshot: Partial<SessionSnapshot>, fields: Partial<SessionEvent> = {}) => {
    state.snapshot = { ...state.snapshot, ...snapshot };
    const event = { version: 1 as const, seq: ++seq, at: new Date().toISOString(), kind, ...fields };
    retained.push(event);
    for (const listener of listeners) listener(event);
  };
  return { session, emit, attached, state, retained };
}

function roleState(stateDir: string | undefined, lifetime: string, availability: ConversationRoleState['availability'] = 'available'): ConversationRoleState {
  return { roleId: 'A', roleRevision: 1, roleLifetime: lifetime, availability, stateDir, backend: 'acp', health: 'healthy' };
}

/** The per-role endpoint observer: tests publish endpoint (socket) appearance and loss. */
function endpointObserver(initial: ConversationRoleState) {
  let current = initial, listener: ((state: ConversationRoleState) => void) | undefined;
  let active: { state: ConversationRoleState } | undefined;
  const dispose = vi.fn();
  return {
    observeRole: (_id: string, next: (state: ConversationRoleState) => void) => {
      listener = next;
      const own = { state: current }; active = own;
      return { snapshot: () => own.state, subscribe: () => ({ snapshot: own.state, unsubscribe() {} }), dispose };
    },
    publish(state: ConversationRoleState) { current = state; if (active) active.state = state; listener?.(state); },
    /** A failed observer is released and silent; the next observer starts from this state. */
    set(state: ConversationRoleState) { current = state; listener = undefined; active = undefined; },
    dispose,
  };
}

it('follows the real control socket passively: start, completion, permission, failure, unobserved boundary, loss and restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-activity-')); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const first = fakeSession();
  // Retained history before observation must not be replayed as live activity.
  first.emit('state', { readiness: 'idle' }, { status: 'running' });
  let server = new RoleControlServer(dir, first.session as any, () => undefined);
  await server.start(); clean.push(() => server.close());
  const endpoint = endpointObserver(roleState(dir, 'socket-1'));
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole });
  clean.push(() => activity.close());
  const changes = vi.fn(); activity.subscribe(changes);
  const state = () => activity.snapshot().A;

  activity.sync(['A']);
  await expect.poll(state).toMatchObject({ state: 'idle' });
  expect(first.attached).not.toHaveBeenCalledWith(true); // Observation never acquires the controller.

  first.emit('state', { readiness: 'running' }, { status: 'running', turnId: 't1' });
  await expect.poll(state).toMatchObject({ state: 'busy' });
  // Output and tool updates are not lifecycle: no extra snapshot traffic or publications.
  const before = changes.mock.calls.length;
  first.emit('agent_text', {}, { text: 'working' }); first.emit('tool_call', {}, { toolCallId: 'x' });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(changes.mock.calls.length).toBe(before);

  first.emit('turn_stop', { readiness: 'idle' }, { turnId: 't1', stopReason: 'end_turn' });
  await expect.poll(state).toMatchObject({ state: 'idle' }); // Completion is immediate, no recency window.

  first.emit('permission', { readiness: 'awaiting_permission', pendingPermissionId: 'p' }, { permissionId: 'p', status: 'pending' });
  await expect.poll(state).toMatchObject({ state: 'awaiting_permission' });
  first.emit('turn_stop', { readiness: 'idle', pendingPermissionId: undefined }, { stopReason: 'cancelled', cancellationSource: 'owner' });
  await expect.poll(state).toMatchObject({ state: 'idle' });

  first.emit('error', { readiness: 'failed', lastError: 'adapter crashed' }, { text: 'adapter crashed' });
  await expect.poll(state).toMatchObject({ state: 'failed', detail: 'adapter crashed' });

  first.emit('state', { readiness: 'idle', turnBoundary: 'unobserved', lastError: undefined }, { status: 'idle' });
  await expect.poll(state).toMatchObject({ state: 'unknown', boundary: 'unobserved' });

  // Losing the control connection proves only that observation ended.
  await server.close();
  await expect.poll(state).toMatchObject({ state: 'unknown' });
  expect(state().state).not.toBe('idle');

  // The session restarts: its control endpoint is published again (new socket identity).
  const second = fakeSession();
  second.state.snapshot = { backend: 'acp', alive: true, readiness: 'running' };
  server = new RoleControlServer(dir, second.session as any, () => undefined);
  await server.start();
  endpoint.publish(roleState(dir, 'socket-2'));
  await expect.poll(state).toMatchObject({ state: 'busy' });
  second.emit('turn_stop', { readiness: 'idle' }, { stopReason: 'end_turn' });
  await expect.poll(state).toMatchObject({ state: 'idle' });

  // The endpoint is withdrawn: unavailable, never idle or offline.
  endpoint.publish(roleState(dir, 'socket-2', 'unavailable'));
  await expect.poll(state).toMatchObject({ state: 'unavailable' });
  // A stopped session reports alive:false through its runtime.
  expect(activityFromSnapshot({ backend: 'acp', alive: false, readiness: 'idle' }).state).toBe('stopped');
});

function viewFixture(activity: RuntimeActivity, project: (descriptor: any) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'activity-views-')); clean.push(() => rmSync(root, { recursive: true, force: true }));
  const response = new EventEmitter() as any; response.write = vi.fn(() => true); response.end = vi.fn();
  const handles: any[] = [];
  const resources = new FleetResourceViews({ paths: [root], roots: [join(root, 'agents')], watch: () => { const h = new EventEmitter() as any; h.close = vi.fn(); handles.push(h); return h; } },
    async descriptor => descriptor.resource === 'runtime-activity' ? { roles: activity.snapshot() } : project(descriptor), () => [], 20, activity);
  const connection = resources.open(response, 'owner', () => true); clean.push(() => resources.close());
  const frames = () => response.write.mock.calls.map(([s]: [string]) => String(s)).filter((s: string) => s.startsWith('event: resource\n')).map((s: string) => JSON.parse(s.split('data: ')[1]));
  const register = (viewId: string, resource: string) => resources.register('owner', connection.connectionId, viewId, 1, { viewId, resource });
  const bound = (viewId: string, binding: { baselineId: string }) => resources.bound('owner', connection.connectionId, viewId, 1, binding.baselineId);
  return { root, response, handles, frames, register, bound };
}

function scriptedRuntime() {
  let push: ((snapshot: SessionSnapshot) => void) | undefined;
  let event: ((event: SessionEvent) => void) | undefined;
  let seq = 0;
  const openFollow: OpenActivityFollow = (_dir, handlers) => { push = handlers.snapshot; event = handlers.event; return { close: () => { push = undefined; } }; };
  const endpoint = endpointObserver(roleState('/state/A', 'socket-1'));
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole, openFollow });
  clean.push(() => activity.close());
  activity.sync(['A']);
  return {
    activity,
    push: (readiness: SessionSnapshot['readiness']) => push!({ backend: 'acp', alive: true, readiness }),
    snapshot: (fields: Partial<SessionSnapshot>) => push!({ backend: 'acp', alive: true, readiness: 'idle', ...fields }),
    emit: (kind: SessionEvent['kind'], fields: Partial<SessionEvent> = {}) => event!({ version: 1, seq: ++seq, at: new Date().toISOString(), kind, ...fields }),
  };
}

it('delivers activity transitions over the resource stream independently of filesystem observation failure and churn', async () => {
  const runtime = scriptedRuntime();
  runtime.push('idle');
  const project = vi.fn(async () => ({ roles: [], tasks: [], lists: [] }));
  const f = viewFixture(runtime.activity, project);
  const activityView = f.register('activity', 'runtime-activity');
  const directoryView = f.register('directory', 'directory');
  expect((await f.bound('activity', activityView)).payload).toMatchObject({ roles: { A: { state: 'idle' } } });
  await f.bound('directory', directoryView);
  const latest = () => f.frames().filter((frame: any) => frame.viewId === 'activity' && frame.kind === 'snapshot').at(-1)?.payload.roles.A.state;

  runtime.push('running');
  await expect.poll(latest).toBe('busy');

  // Unrelated SQLite/WAL and telemetry writes produce no activity frames and no directory work.
  const frames = f.frames().length, projections = project.mock.calls.length;
  for (let i = 0; i < 50; i++) publishFleetResourceCommit(join(f.root, 'subscriptions', 'codex', 'p-1', 'state_5.sqlite-wal'));
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  expect(f.frames().length).toBe(frames);
  expect(project.mock.calls.length).toBe(projections);

  // The filesystem observer fails: the directory view resyncs (its error stays visible),
  // the connection stays open and activity keeps delivering.
  f.handles[0].emit('error', Object.assign(Error('watch failed'), { code: 'ENOSPC' }));
  await new Promise(setImmediate);
  expect(f.frames().filter((frame: any) => frame.viewId === 'directory').at(-1)).toMatchObject({ kind: 'resync', payload: { reason: 'projection_unavailable' } });
  expect(f.frames().some((frame: any) => frame.kind === 'health')).toBe(false);
  expect(f.response.end).not.toHaveBeenCalled();
  runtime.push('idle');
  await expect.poll(latest).toBe('idle');
  // A new structural registration is refused while observation is down; activity is still admitted.
  expect(() => f.register('directory2', 'directory')).toThrow('resource observation unavailable');
  const again = f.register('activity2', 'runtime-activity');
  expect((await f.bound('activity2', again)).payload).toMatchObject({ roles: { A: { state: 'idle' } } });
});

it('keeps a quiet idle activity view qualified without file writes or re-projection', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); clean.push(() => vi.useRealTimers());
  const runtime = scriptedRuntime();
  runtime.push('idle');
  const f = viewFixture(runtime.activity, async () => ({}));
  const view = f.register('activity', 'runtime-activity');
  await f.bound('activity', view);
  f.response.write.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  const writes = f.response.write.mock.calls.map(([s]: [string]) => s);
  const coverage = writes.filter((s: string) => s.startsWith('event: resource-coverage\n'));
  // The App recovers a view without qualification for 45s: four 15s coverage batches.
  expect(coverage.length).toBeGreaterThanOrEqual(3);
  expect(f.frames()).toHaveLength(0);
});

it('reports unknown, never idle, before a runtime answers and for unobserved boundaries', () => {
  const endpoint = endpointObserver(roleState('/state/A', 'socket-1'));
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole, openFollow: () => ({ close() {} }) });
  clean.push(() => activity.close());
  activity.sync(['A']);
  expect(activity.snapshot().A.state).toBe('unknown');
  expect(activityFromSnapshot({ backend: 'acp', alive: true, readiness: 'idle', turnBoundary: 'unobserved' })).toMatchObject({ state: 'unknown', boundary: 'unobserved' });
  activity.sync([]);
  expect(activity.snapshot()).toEqual({});
  expect(endpoint.dispose).toHaveBeenCalled();
});

it('keeps an ordered start→finish observable when the runtime emits it synchronously', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-activity-batch-')); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = fakeSession();
  const server = new RoleControlServer(dir, runtime.session as any, () => undefined);
  await server.start(); clean.push(() => server.close());
  const endpoint = endpointObserver(roleState(dir, 'socket-1'));
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole });
  clean.push(() => activity.close());
  const seen: string[] = [];
  activity.subscribe(() => seen.push(activity.snapshot().A.state));
  activity.sync(['A']);
  await expect.poll(() => activity.snapshot().A.state).toBe('idle');
  // Start and finish in one tick, before any snapshot round trip can answer.
  runtime.emit('state', { readiness: 'running' }, { status: 'running', turnId: 't9' });
  runtime.emit('turn_stop', { readiness: 'idle' }, { turnId: 't9', stopReason: 'end_turn' });
  runtime.emit('state', { readiness: 'idle' }, { status: 'idle' });
  await expect.poll(() => activity.snapshot().A.lastTurn?.turnId).toBe('t9');
  const final = activity.snapshot().A;
  expect(final.state).toBe('idle');
  expect(final.lastTurn).toMatchObject({ turnId: 't9', stopReason: 'end_turn' });
  expect(final.lastTurn!.startedAt).toBeDefined();
  // The busy transition was published in order before idle.
  const busy = seen.lastIndexOf('busy');
  expect(busy).toBeGreaterThanOrEqual(0);
  expect(seen.slice(busy + 1)).toContain('idle');
});

it('keeps an established runtime follow delivering when endpoint discovery fails, and adopts it after replacement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-activity-discovery-')); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = fakeSession();
  const server = new RoleControlServer(dir, runtime.session as any, () => undefined);
  await server.start(); clean.push(() => server.close());
  const endpoint = endpointObserver(roleState(dir, 'socket-1'));
  const opened = vi.fn();
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole, openFollow: (stateDir, handlers) => { opened(); return (openActivityFollowReal)(stateDir, handlers); } });
  clean.push(() => activity.close());
  activity.sync(['A']);
  await expect.poll(() => activity.snapshot().A.state).toBe('idle');
  runtime.emit('state', { readiness: 'running' }, { status: 'running' });
  await expect.poll(() => activity.snapshot().A.state).toBe('busy');
  // Config/endpoint discovery watch fails (e.g. a split-definition directory watch error).
  endpoint.publish({ ...roleState(dir, 'socket-1'), health: 'failed', failure: 'watch-error' });
  expect(activity.snapshot().A).toMatchObject({ state: 'busy', discovery: 'failed' });
  runtime.emit('turn_stop', { readiness: 'idle' }, { stopReason: 'end_turn' });
  runtime.emit('state', { readiness: 'idle' }, { status: 'idle' });
  await expect.poll(() => activity.snapshot().A.state).toBe('idle'); // Still delivered by the runtime.
  // The next structural alignment replaces discovery without reopening the follow.
  endpoint.set(roleState(dir, 'socket-1b'));
  activity.sync(['A']);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(activity.snapshot().A.discovery).toBeUndefined();
  runtime.emit('state', { readiness: 'running' }, { status: 'running' });
  await expect.poll(() => activity.snapshot().A.state).toBe('busy');
});

it('reports a discovery failure without a follow as unknown', () => {
  const endpoint = endpointObserver({ ...roleState('/state/A', 'socket-1'), health: 'failed', failure: 'watch-error' });
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole, openFollow: () => ({ close() {} }) });
  clean.push(() => activity.close());
  activity.sync(['A']);
  expect(activity.snapshot().A).toMatchObject({ state: 'unknown', discovery: 'failed' });
});

it('delivers a synchronous start→finish to the activity view payload, not only to owner callbacks', async () => {
  const runtime = scriptedRuntime();
  runtime.push('idle');
  const f = viewFixture(runtime.activity, async () => ({}));
  const view = f.register('activity', 'runtime-activity');
  await f.bound('activity', view);
  // The whole turn happens before the view's serialized capture can run.
  runtime.emit('state', { status: 'running', turnId: 'fast' });
  runtime.emit('turn_stop', { turnId: 'fast', stopReason: 'end_turn' });
  runtime.emit('state', { status: 'idle' });
  runtime.push('idle');
  const last = () => f.frames().filter((frame: any) => frame.kind === 'snapshot').at(-1)?.payload.roles.A;
  await expect.poll(() => last()?.lastTurn?.turnId).toBe('fast');
  expect(last()).toMatchObject({ state: 'idle', lastTurn: { turnId: 'fast', stopReason: 'end_turn' } });
  expect(last().lastTurn.failed).toBeUndefined();
});

it('treats runtime error events as diagnostics, never as a turn end', () => {
  const runtime = scriptedRuntime();
  runtime.push('idle');
  const row = () => runtime.activity.snapshot().A;
  runtime.emit('state', { status: 'running', turnId: 't1' });
  // Codex diagnostic notification while the turn keeps running.
  runtime.emit('error', { text: 'transient upstream error' });
  expect(row()).toMatchObject({ state: 'busy', detail: 'transient upstream error' });
  // The reconciling snapshot (still running, lastError set) keeps the runtime's error detail.
  runtime.snapshot({ readiness: 'running', lastError: 'transient upstream error' });
  expect(row()).toMatchObject({ state: 'busy', detail: 'transient upstream error' });
  expect(row().lastTurn).toBeUndefined();
  runtime.emit('turn_stop', { turnId: 't1', stopReason: 'end_turn' });
  runtime.emit('state', { status: 'idle' });
  expect(row()).toMatchObject({ state: 'idle', lastTurn: { turnId: 't1', stopReason: 'end_turn' } });
  expect(row().lastTurn!.failed).toBeUndefined();
  // An ACP prompt that failed: error, then readiness leaves running with no stop reason.
  runtime.emit('state', { status: 'running', turnId: 't2' });
  runtime.emit('error', { turnId: 't2', text: 'prompt failed' });
  runtime.emit('state', { status: 'idle' });
  // An error then idle records the observed error; the outcome is not inferred as failed.
  expect(row().lastTurn).toMatchObject({ turnId: 't2', error: 'prompt failed' });
  expect(row().lastTurn!.failed).toBeUndefined();
  runtime.snapshot({ readiness: 'idle', lastError: 'prompt failed' });
  expect(row()).toMatchObject({ state: 'idle', detail: 'prompt failed', lastTurn: { turnId: 't2' } });
  // Only the runtime reporting readiness failed marks a turn failed.
  runtime.emit('state', { status: 'running', turnId: 't3' });
  runtime.emit('state', { status: 'failed', text: 'adapter exited' });
  expect(row()).toMatchObject({ state: 'failed', detail: 'adapter exited', lastTurn: { turnId: 't3', failed: true } });
  // A steering lease released by silence is not an observed end.
  runtime.emit('state', { status: 'running' });
  runtime.emit('state', { status: 'idle', reason: 'turn-boundary-unobserved' });
  expect(row()).toMatchObject({ state: 'unknown', boundary: 'unobserved', lastTurn: { turnId: 't3' } });
});
