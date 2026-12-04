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
import { activityFromSnapshot, RuntimeActivity, type OpenActivityFollow } from '../../src/web/runtime-activity.js';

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
  const dispose = vi.fn();
  return {
    observeRole: (_id: string, next: (state: ConversationRoleState) => void) => {
      listener = next;
      return { snapshot: () => current, subscribe: () => ({ snapshot: current, unsubscribe() {} }), dispose };
    },
    publish(state: ConversationRoleState) { current = state; listener?.(state); },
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
    async descriptor => descriptor.resource === 'activity' ? { roles: activity.snapshot() } : project(descriptor), () => [], 20, activity);
  const connection = resources.open(response, 'owner', () => true); clean.push(() => resources.close());
  const frames = () => response.write.mock.calls.map(([s]: [string]) => String(s)).filter((s: string) => s.startsWith('event: resource\n')).map((s: string) => JSON.parse(s.split('data: ')[1]));
  const register = (viewId: string, resource: string) => resources.register('owner', connection.connectionId, viewId, 1, { viewId, resource });
  const bound = (viewId: string, binding: { baselineId: string }) => resources.bound('owner', connection.connectionId, viewId, 1, binding.baselineId);
  return { root, response, handles, frames, register, bound };
}

function scriptedRuntime() {
  let push: ((snapshot: SessionSnapshot) => void) | undefined;
  const openFollow: OpenActivityFollow = (_dir, handlers) => { push = handlers.snapshot; return { close: () => { push = undefined; } }; };
  const endpoint = endpointObserver(roleState('/state/A', 'socket-1'));
  const activity = new RuntimeActivity({ observeRole: endpoint.observeRole, openFollow });
  clean.push(() => activity.close());
  activity.sync(['A']);
  return { activity, push: (readiness: SessionSnapshot['readiness']) => push!({ backend: 'acp', alive: true, readiness }) };
}

it('delivers activity transitions over the resource stream independently of filesystem observation failure and churn', async () => {
  const runtime = scriptedRuntime();
  runtime.push('idle');
  const project = vi.fn(async () => ({ roles: [], tasks: [], lists: [] }));
  const f = viewFixture(runtime.activity, project);
  const activityView = f.register('activity', 'activity');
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
  const again = f.register('activity2', 'activity');
  expect((await f.bound('activity2', again)).payload).toMatchObject({ roles: { A: { state: 'idle' } } });
});

it('keeps a quiet idle activity view qualified without file writes or re-projection', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); clean.push(() => vi.useRealTimers());
  const runtime = scriptedRuntime();
  runtime.push('idle');
  const f = viewFixture(runtime.activity, async () => ({}));
  const view = f.register('activity', 'activity');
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
