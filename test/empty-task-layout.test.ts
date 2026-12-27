/** Real HTTP/task/layout persistence; only Cowork transport and agent runtime are faked. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeV2Fixture } from './v2-fixture.js';
import { FleetConfigService } from '../src/web/fleet-config-service.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';
import { AuditSink } from '../src/web/audit.js';
import { buildWebServer } from '../src/web/server.js';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { TaskLayouts } from '../src/application/task-layouts.js';
import { RoomLayoutDefinitions } from '../src/application/room-layout-definitions.js';
import { RoomLayoutService, layoutRunPath } from '../src/rooms-tasks/layout-service.js';
import { RoomLayout, type LayoutInstance, type LayoutSupervisor } from '../src/rooms-tasks/layout.js';
import type { CoworkAdapter } from '../src/rooms-tasks/cowork-adapter.js';
import { EMPTY_TASK_LAYOUT, emptyTaskLayout } from '../src/rooms-tasks/empty-layout.js';
import { stateRoot } from '../src/paths.js';
import { layoutOwnedMemberName } from '../src/rooms-tasks/layout-member-retirement.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const owner = { cid: 'owner@' + 'a'.repeat(64), role: 'Owner', invite: 'fixture-owner-invite' };
let root: string, previous: string | undefined;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'empty-layout-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

async function fixture(withTemplate = false) {
  const config = join(root, 'fleet.yaml');
  writeV2Fixture(config, { roles: {}, rooms: { owner: { expected_cid: owner.cid, public_invite: owner.invite } },
    ...(withTemplate ? { room_templates: { research: { version: 1, description: 'Research',
      members: [{ slot: 'research', role: 'Researcher', count: 1, agent_template: 'Agent' }] } } } : {}),
  });
  for (const [dir, name, body] of [['roles', 'Reviewer', 'mission: Review the mission\n'], ['brains', 'test', 'harness: claude-code\n']]) {
    mkdirSync(join(root, 'fleet', dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'fleet', dir, name + '.yaml'), body, { mode: 0o600 });
  }
  const rooms = new Map<string, { cid: string; seats: any[]; state: string }>();
  let count = 0, runId = '';
  const running = new Map<string, LayoutInstance>();
  const supervisor: LayoutSupervisor = {
    id: stateRoot(), verify: vi.fn(async i => { if (running.get(i.launch)?.cid !== i.cid) throw Error('stale instance'); }),
    spawn: vi.fn(async key => { const i = { supervisor: stateRoot(), launch: 'launch-' + key, cid: 'cid-' + key,
      session: 'session-' + key, agent: layoutOwnedMemberName(runId, key), temporary: true }; running.set(i.launch, i); return i; }),
    join: vi.fn(async (i, invite, _cid, membership) => { rooms.get(membership!.roomId)!.seats.push({ identity_cid: i.cid, role: membership!.role, seat_state: 'active' }); }),
    assign: vi.fn(async () => {}), retire: vi.fn(async i => { running.delete(i.launch); }),
  };
  const cowork = {
    createRoom: vi.fn(async () => { const id = 'room-' + ++count; rooms.set(id, { cid: 'room-cid-' + count, seats: [], state: 'active' }); return { room_id: id, identity_cid: 'room-cid-' + count, identity_name: id }; }),
    acceptInvite: vi.fn(async (id, _invite, options) => { rooms.get(id)!.seats.push({ identity_cid: options.expected_cid, role: options.role, seat_state: 'active' }); return { seat_cid: options.expected_cid, seat_state: 'active' }; }),
    setRoleCommands: vi.fn(async () => {}), issueInvite: vi.fn(async () => ({ invite: 'fixture-member-invite' })),
    getSeats: vi.fn(async id => rooms.get(id)!.seats),
    getRoom: vi.fn(async id => { const r = rooms.get(id); return r && { identity_cid: r.cid, state: r.state, seats: r.seats }; }),
    closeRoom: vi.fn(async id => { rooms.get(id)!.state = 'closed'; }),
    deleteRoom: vi.fn(async id => { rooms.delete(id); }),
  } as unknown as CoworkAdapter;
  class BoundLayouts extends RoomLayoutService {
    override open(id: string, cleanup = false) { runId = id; return new RoomLayout(layoutRunPath(id), cowork, supervisor, cleanup ? undefined : owner); }
  }
  const workers: Array<() => Promise<unknown>> = [];
  let app!: TaskRoomApplicationService;
  const layouts = new TaskLayouts(config, { service: new BoundLayouts(config), launch: async args => {
    if (args[3] !== 'start') return;
    const operationId = args[args.indexOf('--operation-id') + 1];
    workers.push(() => app.runTaskLayoutOperation({ actor: { kind: 'internal_worker', surface: 'cli' },
      taskId: args[2], operation: 'start', operationId }).catch(error => error));
  } });
  app = new TaskRoomApplicationService(config, { taskLayouts: layouts, cowork: () => { throw Error('unexpected legacy provisioner'); } });
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(root, 'web')));
  const server = await buildWebServer({ taskRooms: app, roomLayouts: new RoomLayoutDefinitions(config), audit: new AuditSink(join(root, 'audit')) } as any, boundary, { auth });
  const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: {
    host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
  const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
  const headers = { host: boundary.host, cookie, origin: boundary.origin, 'x-csrf-token': exchange.json().csrfToken as string };
  const settle = async () => { while (workers.length) await workers.shift()!(); };
  const call = async (method: string, url: string, payload?: unknown, extra = {}, wait = true) => {
    const r = await server.app.inject({ method: method as any, url, headers: { ...headers, ...extra }, ...(payload === undefined ? {} : { payload: payload as any }) });
    if (wait) await settle();
    return { status: r.statusCode, body: r.json() };
  };
  return { app, layouts, cowork, supervisor, rooms, running, call, settle, workers, server, config };
}

it('omitted layout creates exactly one Owner room and no agents, and idempotent retry/restart reuse it', async () => {
  const f = await fixture();
  try {
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Plan', brief: 'Agree the plan' }, { 'idempotency-key': 'empty-once' });
    expect(created.status).toBe(201);
    const task = created.body.task;
    expect(task).toMatchObject({ layout: { name: EMPTY_TASK_LAYOUT }, member_roles: [] });
    expect(f.app.getTask(task.task_id).task.state).toBe('active');
    expect(task.no_room).toBeUndefined(); expect(task.room_id).toBeUndefined();
    const view = f.app.taskLayout(task.task_id);
    expect(view.rooms).toEqual([expect.objectContaining({ key: 'mission', state: 'active', members: [], goal: 'Agree the plan' })]);
    expect(view.participants).toEqual([]);
    expect(f.rooms.size).toBe(1);
    expect([...f.rooms.values()][0].seats).toEqual([{ identity_cid: owner.cid, role: 'Owner', seat_state: 'active' }]);
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    const again = await f.call('POST', '/api/v1/tasks', { title: 'Plan', brief: 'Agree the plan' }, { 'idempotency-key': 'empty-once' });
    expect(again.body.task.task_id).toBe(task.task_id);
    await f.layouts.ensureRun(task); await f.layouts.initializeRooms(task);
    expect(f.cowork.createRoom).toHaveBeenCalledTimes(1);
    expect(f.cowork.acceptInvite).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(view)).not.toContain(owner.invite);
  } finally { await f.server.close(); }
});

it('backlog has no native side effects; Start creates the default room once', async () => {
  const f = await fixture();
  try {
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Later', backlog: true });
    expect(created.status).toBe(201); expect(created.body.task.state).toBe('backlog');
    expect(f.app.taskLayout(created.body.task.task_id).created).toBe(false); expect(f.rooms.size).toBe(0);
    const start = await f.call('POST', `/api/v1/tasks/${created.body.task.task_id}/start`);
    expect([200, 202]).toContain(start.status); expect(f.app.getTask(created.body.task.task_id).task.state).toBe('active'); expect(f.rooms.size).toBe(1);
    await f.call('POST', `/api/v1/tasks/${created.body.task.task_id}/start`);
    expect(f.cowork.createRoom).toHaveBeenCalledTimes(1); expect(f.supervisor.spawn).not.toHaveBeenCalled();
  } finally { await f.server.close(); }
});

it('refuses success without the exact active Owner seat and does not replay unknown creation', async () => {
  const f = await fixture();
  try {
    vi.mocked(f.cowork.acceptInvite).mockImplementationOnce(async () => ({} as any));
    const denied = await f.call('POST', '/api/v1/tasks', { title: 'Missing Owner' });
    expect(denied.status).toBe(201); expect(f.app.getTask(denied.body.task.task_id).task.blocked?.reason).toContain('owner membership not active');
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    vi.mocked(f.cowork.createRoom).mockImplementationOnce(async () => { throw Error('response lost'); });
    const backlog = await f.call('POST', '/api/v1/tasks', { title: 'Uncertain', backlog: true });
    const id = backlog.body.task.task_id;
    expect((await f.call('POST', `/api/v1/tasks/${id}/start`)).status).toBe(202);
    const count = vi.mocked(f.cowork.createRoom).mock.calls.length;
    expect((await f.call('POST', `/api/v1/tasks/${id}/start`)).status).toBe(202);
    expect(f.cowork.createRoom).toHaveBeenCalledTimes(count);
    expect(f.app.taskLayout(id).uncertain).toBe('create:mission');
  } finally { await f.server.close(); }
});

it('adds an agent later through the existing receipt API, preserves provenance, and cleans up owned resources', async () => {
  const f = await fixture();
  try {
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Manual agents' });
    const task = created.body.task, id = task.task_id;
    const choice = { configurationRevision: new FleetConfigService({configPath:f.config}).read().revision, slot: 'Reviewer', role: 'Reviewer', brain: 'test', agentTemplate: 'Agent' };
    const request = { ...choice, requestId: 'manual-request-123', previewHash: (await f.app.previewMember(id, choice)).previewHash };
    const add = await f.call('POST', `/api/v1/tasks/${id}/members`, request);
    expect(add.status, JSON.stringify(add.body)).toBe(202);
    await expect.poll(async () => (await f.app.memberAddition(id, request.requestId)).state).toBe('succeeded');
    expect((await f.call('POST', `/api/v1/tasks/${id}/members`, request)).body.state).toBe('succeeded');
    expect(f.supervisor.spawn).toHaveBeenCalledTimes(1); expect(f.supervisor.assign).toHaveBeenCalledTimes(1);
    expect(f.rooms.size).toBe(1); expect([...f.rooms.values()][0].seats).toHaveLength(2);
    expect(f.app.taskLayout(id).participants).toEqual([expect.objectContaining({ key: 'Reviewer', owned: true })]);
    await f.layouts.ensureRun(task); // source provenance is unchanged by additions
    expect((await f.call('POST', `/api/v1/tasks/${id}/members`, { ...request, requestId: 'other-request-123' })).status).toBe(409);
    await f.app.cancelTask({ actor: { kind: 'local_control', surface: 'web' }, taskId: id });
    await f.app.runTaskLayoutOperation({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id, operation: 'close' });
    expect(f.running.size).toBe(0); expect(f.cowork.closeRoom).toHaveBeenCalledTimes(1);
    await f.layouts.closeAndForget(task); expect(f.rooms.size).toBe(0);
  } finally { await f.server.close(); }
});

it('requires an Owner for empty layouts and reserves the built-in source against edits', async () => {
  const f = await fixture();
  try {
    const engine = new RoomLayout(join(root, 'ownerless.json'), f.cowork, f.supervisor);
    await expect(engine.create(emptyTaskLayout(), 'operator')).rejects.toThrow('requires an attached room owner');
    expect(f.cowork.createRoom).not.toHaveBeenCalled();
    expect((await f.call('PUT', `/api/v1/room-layouts/${EMPTY_TASK_LAYOUT}`, { revision: 'absent', definition: emptyTaskLayout() })).status).toBe(400);
    for (const layout of ['', null, 1, false]) expect((await f.call('POST', '/api/v1/tasks', { title: 'Invalid', layout })).status).toBe(400);
  } finally { await f.server.close(); }
});

it.each([
  { identity_cid: 'b'.repeat(64), role: 'Owner', seat_state: 'active' },
  { identity_cid: owner.cid, role: 'Other', seat_state: 'active' },
  { identity_cid: owner.cid, role: 'Owner', seat_state: 'pending' },
])('rejects an incorrect or inactive Owner seat: %j', async seat => {
  const f = await fixture();
  try {
    vi.mocked(f.cowork.acceptInvite).mockImplementationOnce(async id => { f.rooms.get(id)!.seats.push(seat); return {} as any; });
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Owner required' });
    expect(created.status).toBe(201);
    expect(f.app.getTask(created.body.task.task_id).task.blocked?.reason).toContain('owner membership not active');
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
  } finally { await f.server.close(); }
});

it('does not replay a later agent launch with an unknown outcome', async () => {
  const f = await fixture();
  try {
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Uncertain addition' });
    const id = created.body.task.task_id;
    vi.mocked(f.supervisor.spawn).mockRejectedValueOnce(Error('spawn response lost'));
    const choice = { configurationRevision: new FleetConfigService({configPath:f.config}).read().revision, slot: 'Reviewer', role: 'Reviewer', brain: 'test', agentTemplate: 'Agent' };
    const request = { ...choice, requestId: 'unknown-launch-123', previewHash: (await f.app.previewMember(id, choice)).previewHash };
    expect((await f.call('POST', `/api/v1/tasks/${id}/members`, request)).status).toBe(202);
    await expect.poll(async () => (await f.app.memberAddition(id, request.requestId)).state).toBe('attention');
    await f.call('POST', `/api/v1/tasks/${id}/members`, request);
    expect(f.supervisor.spawn).toHaveBeenCalledTimes(1);
    expect(f.app.taskLayout(id).uncertain).toBe('spawn:Reviewer');
  } finally { await f.server.close(); }
});

it.each([false, true])('automatically starts every saved-layout room and shared agents (backlog=%s)', async backlog => {
  const f = await fixture();
  try {
    const definition = { version: 1, participants: { writer: { agent_template: 'Agent' }, reviewer: { agent_template: 'Agent' } },
      rooms: { design: { goal: 'Design', members: ['writer'] }, delivery: { goal: 'Deliver', members: ['writer', 'reviewer'] } } };
    expect((await f.call('PUT', '/api/v1/room-layouts/saved', { revision: 'absent', definition })).status).toBe(200);
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Saved mission', layout: 'saved', backlog });
    expect(created.status).toBe(201);
    const id = created.body.task.task_id;
    if (backlog) {
      expect(f.rooms.size).toBe(0); expect(f.supervisor.spawn).not.toHaveBeenCalled();
      expect((await f.call('POST', `/api/v1/tasks/${id}/start`)).status).toBe(202);
    }
    expect(f.app.getTask(id).task.state).toBe('active');
    expect(f.app.taskLayout(id).rooms.map(r => [r.key, r.state])).toEqual([['design', 'active'], ['delivery', 'active']]);
    expect(f.supervisor.spawn).toHaveBeenCalledTimes(2); // shared writer is not spawned twice
    expect(f.cowork.createRoom).toHaveBeenCalledTimes(2);
    expect(f.cowork.acceptInvite).toHaveBeenCalledTimes(2);
    await f.call('POST', `/api/v1/tasks/${id}/start`);
    expect(f.supervisor.spawn).toHaveBeenCalledTimes(2); expect(f.cowork.createRoom).toHaveBeenCalledTimes(2);
  } finally { await f.server.close(); }
});

it('accepts startup without waiting for a worker, deduplicates it, and cancellation wins before side effects', async () => {
  const f = await fixture();
  try {
    const body = { title: 'Queued mission' }, headers = { 'idempotency-key': 'queued-once' };
    const created = await f.call('POST', '/api/v1/tasks', body, headers, false);
    expect(created.status).toBe(201); expect(created.body.task.state).toBe('provisioning');
    expect(f.rooms.size).toBe(0); expect(f.workers).toHaveLength(1);
    await f.call('POST', '/api/v1/tasks', body, headers, false);
    expect(f.workers).toHaveLength(1);
    const id = created.body.task.task_id;
    await f.app.cancelTask({ actor: { kind: 'local_control', surface: 'web' }, taskId: id });
    await f.settle();
    expect(f.app.getTask(id).task.state).toBe('cancelled');
    expect(f.cowork.createRoom).not.toHaveBeenCalled(); expect(f.supervisor.spawn).not.toHaveBeenCalled();
  } finally { await f.server.close(); }
});

it('does not disclose or reuse a queued launch after the template selection changes', async () => {
  const f = await fixture(true);
  try {
    const actor = { kind: 'local_control', surface: 'cli' } as const;
    const task = await f.app.createTask({ actor, origin: { type: 'cli' },
      title: 'Pinned', template: 'research', deferLayoutStart: true });
    const id = task.task_id;
    expect(task.state).toBe('provisioning');
    const run = f.app.taskLayout(id);
    expect(run.operation).not.toHaveProperty('launchSelection');
    const path = layoutRunPath(run.run_id).replace(/\.json$/, '.op.json');
    const op = JSON.parse(readFileSync(path, 'utf8'));
    expect(op.launchSelection).toMatch(/^[a-f0-9]{64}$/);
    writeFileSync(path, JSON.stringify({ ...op, launchSelection: 'stale' }));
    await f.settle();
    expect(f.app.taskLayout(id).operation).toMatchObject({ status: 'failed' });
    expect(f.app.getTask(id).task.blocked?.reason).toContain('settings changed');
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    expect(f.rooms.size).toBe(0);
  } finally { await f.server.close(); }
});

it('accepts a pinned template before effects, persists the worker failure and retries the same mission', async () => {
  const f = await fixture(true);
  try {
    const task = await f.app.createTask({ actor: { kind: 'local_control', surface: 'cli' },
      origin: { type: 'cli' }, title: 'Run later', template: 'research', backlog: true });
    const id = task.task_id, url = '/api/v1/tasks/' + id + '/start';
    const start = () => f.call('POST', url, undefined, {}, false);
    const first = await start();
    expect(first.status).toBe(202);
    expect(first.body.task.state).toBe('provisioning');
    expect((await start()).status).toBe(202);
    expect(f.workers).toHaveLength(1);
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    expect(f.rooms.size).toBe(0);
    const initial = f.app.taskLayout(id).operation!;
    expect(initial.status).toBe('launching');
    vi.spyOn(f.layouts, 'initializeRooms').mockRejectedValueOnce(Error('test worker unavailable'));
    await f.settle();
    expect(f.app.taskLayout(id).operation).toMatchObject({ status: 'failed', error: 'test worker unavailable' });
    expect(f.app.taskProvisioningOutcome(id).blocker).toContain('test worker unavailable');
    await expect(f.app.runTaskLayoutOperation({ actor: { kind: 'internal_worker', surface: 'cli' },
      taskId: id, operation: 'start', operationId: initial.id })).rejects.toThrow();
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    expect((await start()).status).toBe(202);
    await f.settle();
    expect(f.app.taskLayout(id).operation).toMatchObject({ status: 'succeeded' });
    expect(f.app.taskProvisioningOutcome(id)).toMatchObject({ kind: 'ready' });
    expect(f.app.getTask(id).task.blocked).toBeUndefined();
    expect(vi.mocked(f.supervisor.spawn).mock.calls[0][6]?.preview).toBeDefined();
    expect(f.supervisor.spawn).toHaveBeenCalledOnce();
    expect(f.rooms.size).toBe(1);
  } finally { await f.server.close(); }
});

it.each([true, false])('starts a backlog template via the shared mission engine without a review (pinned=%s)', async pinned => {
  const f = await fixture(true);
  try {
    const actor = { kind: 'local_control', surface: 'cli' } as const;
    const task = await f.app.createTask({ actor, title: 'Research later', backlog: true,
      origin: { type: 'cli' }, ...(pinned ? { template: 'research' } : { noRoom: true }) });
    expect(f.rooms.size).toBe(0);
    const input = { actor: { kind: 'local_control', surface: 'web' } as const, taskId: task.task_id,
      ...(pinned ? {} : { template: 'research' }) };
    const active = await f.app.startTask(input);
    expect(active).toMatchObject({ state: 'active', layout: { name: 'builtin-template' } });
    expect(active.no_room).toBeUndefined();
    expect((await f.app.startTask(input)).layout).toEqual(active.layout);
    expect(f.rooms.size).toBe(1);
    expect(f.supervisor.spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(f.supervisor.spawn).mock.calls[0][6]?.preview).toBeDefined();
  } finally { await f.server.close(); }
});

it('adds a member to a template mission without a preview, with one receipt and no replacement of initial seats', async () => {
  const f = await fixture(true);
  try {
    const input = {
      actor: { kind: 'local_control', surface: 'cli' }, title: 'Research',
      origin: { type: 'cli' }, template: 'research', memberReview: {},
    } as const;
    const task = await f.app.createTask(input);
    const url = '/api/v1/tasks/' + task.task_id;
    const request = { requestId: 'without-preview', slot: 'Reviewer', role: 'Reviewer', brain: 'test', agentTemplate: 'Agent' };
    const first = await f.call('POST', url + '/members', request);
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    await vi.waitFor(() => expect(f.app.taskProvisioningOutcome(task.task_id).members.active).toBe(2));
    expect((await f.call('POST', url + '/members', request)).body.roleId).toBe(first.body.roleId);
    expect(f.supervisor.spawn).toHaveBeenCalledTimes(2);
    expect((await f.call('GET', url)).body.task.member_addition_room_key).toBe('mission');
    expect(f.app.taskProvisioningOutcome(task.task_id).members).toEqual({ expected: 2, launched: 2, active: 2 });
  } finally { await f.server.close(); }
});

it('binds a new mission member to the configuration shown and replays the original receipt after edits', async () => {
  const f = await fixture();
  try {
    const config = new FleetConfigService({ configPath: f.config });
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Reviewed model' });
    const id = created.body.task.task_id;
    const url = `/api/v1/tasks/${id}/members`;
    const request = { requestId: 'original-123', slot: 'Reviewer', role: 'Reviewer', brain: 'test',
      agentTemplate: 'Agent', configurationRevision: config.read().revision };
    const change = (model: string) => writeFileSync(join(root, 'fleet', 'brains', 'test.yaml'),
      'harness: claude-code\nmodel: ' + model + '\n', {mode:0o600});
    const invalid = await f.call('POST', url, { ...request, configurationRevision: 'stale' });
    expect(invalid.status).toBe(409);
    expect(invalid.body).toMatchObject({ accepted: false, error: { code: 'member_not_accepted' } });
    change('second');
    const stale = await f.call('POST', url, request);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ accepted: false, error: { code: 'member_not_accepted' } });
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    await expect(f.app.memberAddition(id, request.requestId)).rejects.toThrow('not found');
    let allowed = true;
    const guard = () => { if (!allowed) throw Error('revoked'); };
    // Only manual choices await the inline catalog. Supply a valid preview so
    // both denials below depend on the mutation during that await.
    const manual = { ...request, brain: { inline: { harness: 'claude-code', model: 'second' } },
      configurationRevision: config.read().revision };
    const { previewHash } = await f.app.previewMember(id, manual);
    const revoked = { ...manual, previewHash, requestId: 'revoked-123' };
    await expect(f.app.addMember(id, revoked, {inline: async () => { allowed = false; }}, guard))
      .rejects.toThrow('revoked');
    await expect(f.app.memberAddition(id, revoked.requestId)).rejects.toThrow('not found');
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    const interrupted = { ...manual, previewHash, requestId: 'interrupted-123' };
    await expect(f.app.addMember(id, interrupted, {inline: async () => { change('newer'); }}))
      .rejects.toThrow(/review/i);
    expect(config.read().revision).not.toBe(manual.configurationRevision);
    await expect(f.app.memberAddition(id, interrupted.requestId)).rejects.toThrow('not found');
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    const current = { ...request, requestId: 'reviewed-123', configurationRevision: config.read().revision };
    const reviewed = { ...current, previewHash:(await f.app.previewMember(id, current)).previewHash };
    expect((await f.call('POST', url, reviewed)).status).toBe(202);
    await expect.poll(async () => (await f.app.memberAddition(id, reviewed.requestId)).state).toBe('succeeded');
    change('third');
    await expect(f.app.addMember(id, reviewed, undefined, guard)).rejects.toThrow('revoked');
    expect((await f.call('POST', url, reviewed)).body.state).toBe('succeeded');
    await expect(f.app.addMember(id, { ...reviewed, slot: 'SomeoneElse' })).rejects.toThrow('different settings');
    const receipt = join(stateRoot(), 'member-additions', id, reviewed.requestId + '.json');
    const proof = readFileSync(receipt, 'utf8');
    writeFileSync(receipt, JSON.stringify({ ...JSON.parse(proof), taskId: 'other' }));
    await expect(f.app.memberAddition(id, reviewed.requestId)).rejects.toThrow(/target/i);
    await expect(f.app.addMember(id, reviewed)).rejects.toThrow(/target/i);
    writeFileSync(receipt, proof);
    const path = layoutRunPath('task-' + id);
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state.rooms.mission.native.identity_cid = 'replacement';
    writeFileSync(path, JSON.stringify(state));
    await expect(f.app.memberAddition(id, reviewed.requestId)).rejects.toThrow(/target/i);
    await expect(f.app.addMember(id, reviewed)).rejects.toThrow(/target/i);
    expect(f.supervisor.spawn).toHaveBeenCalledOnce();
  } finally { await f.server.close(); }
});

it('previews the effective member Brain without allocating a name and refuses a different seat or account', async () => {
  const f = await fixture();
  try {
    const { readSubscriptionState, updateSubscriptionState } =
      await import('../src/subscriptions/store.js');
    const config = new FleetConfigService({ configPath: f.config });
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Choose a member' });
    const id = created.body.task.task_id;
    const url = `/api/v1/tasks/${id}/members`;
    writeFileSync(
      join(root, 'fleet', 'brains', 'test.yaml'),
      'harness: codex\nsession: acp\nmodel_chain: [primary, second]\neffort: high\n',
      { mode: 0o600 },
    );
    const choice = {
      slot: 'Reviewer',
      role: 'Reviewer',
      brain: 'test',
      agentTemplate: 'Agent',
      configurationRevision: config.read().revision,
    };
    const invalid = await f.call('POST', url + '/preview', {
      ...choice,
      configurationRevision: 'stale',
    });
    expect(invalid.status).toBeGreaterThanOrEqual(400);
    expect(invalid.body).not.toHaveProperty('previewHash');
    const plan = await f.call('POST', url + '/preview', choice);
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body).toMatchObject({
      harness: 'codex',
      session: 'acp',
      model: 'primary',
      fallbacks: ['second'],
      effort: 'high',
    });
    expect(Object.keys(plan.body).sort()).toEqual([
      'effort',
      'fallbacks',
      'harness',
      'model',
      'previewHash',
      'session',
    ]);
    expect(f.app.getTask(id).task.member_naming?.counters ?? {}).toEqual({});
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    const request = { ...choice, requestId: 'selection-123', previewHash: plan.body.previewHash };
    expect((await f.call('POST', url, { ...request, slot: 'Other' })).status).toBe(409);
    expect((await f.call('POST', url, { ...request, previewHash: 'invalid' })).status).toBe(409);
    const original = readSubscriptionState().providers.codex.activeProfileId;
    await updateSubscriptionState((s) => {
      s.providers.codex.profiles.push({ id: 'another', label: 'Another', createdAt: '' });
      s.providers.codex.activeProfileId = 'another';
    });
    await updateSubscriptionState((s) => {
      s.providers.codex.activeProfileId = original;
    });
    expect((await f.call('POST', url, request)).status).toBe(409);
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    await expect(f.app.memberAddition(id, request.requestId)).rejects.toThrow('not found');
  } finally {
    await f.server.close();
  }
});

it('reports a permission conflict without disclosing the native diagnostic', async () => {
  const f = await fixture();
  const permissions = await import('../src/permissions.js');
  const inspect = permissions.analyzeRolePermissions;
  const analysis = vi.spyOn(permissions, 'analyzeRolePermissions').mockImplementation((role) => ({
    ...inspect(role),
    conflicts: [
      {
        key: 'mode',
        fromNeutral: 'neutral',
        fromNative: 'private-mode',
        warning: 'hidden-instruction',
      },
    ],
  }));
  try {
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Restricted member' });
    const id = created.body.task.task_id;
    const response = await f.call('POST', '/api/v1/tasks/' + id + '/members', {
      requestId: 'denied-mode',
      slot: 'Review',
      role: 'Reviewer',
      agentTemplate: 'Agent',
      configurationRevision: new FleetConfigService({ configPath: f.config }).read().revision,
    });
    expect(response.body).toMatchObject({
      accepted: false,
      error: { reason: 'permission_conflict' },
    });
    expect(JSON.stringify(response.body)).not.toMatch(/hidden-instruction|private-mode/);
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
  } finally {
    analysis.mockRestore();
    await f.server.close();
  }
});

it.each([false, true])(
  'lets the same Owner source correct only a definite refusal (lost launch reply=%s)',
  async (lostReply) => {
    const f = await fixture();
    try {
      const { activateChat } = await import('../src/assistant-chat/binding.js');
      const { executeOwner } = await import('../src/web/owner-runner.js');
      const { directWords } = await import('../src/application/owner-source.js');
      const { agentDir } = await import('../src/paths.js');
      vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
      const dir = agentDir('Assistant'),
        cid = 'Assistant@' + 'a'.repeat(64);
      mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
      writeFileSync(
        join(dir, '.ours-bridge', 'descriptor.json'),
        JSON.stringify({ cid, generation: 2, capability: 'test' }),
      );
      const binding = activateChat({
        role: 'Assistant',
        dir,
        cid,
        generation: 2,
        capability: 'test',
        task: false,
        promptIds: () => [],
      });
      const created = await f.call('POST', '/api/v1/tasks', { title: 'Confirmed member' });
      const id = created.body.task.task_id;
      const run = (
        action: 'member.preview' | 'member.add',
        params: Record<string, unknown>,
        source = 'ap1_123456789012345678901234',
        command = lostReply
          ? `Добавь Reviewer в ${id}, роль Reviewer, шаблон Agent, Brain test, модель primary, усилие low`
          : `Add Reviewer to ${id} with role Reviewer, template Agent and Brain test`,
      ) =>
        executeOwner({ taskRooms: f.app } as any, {
          scope: binding.scope,
          cid: binding.cid,
          generation: 2,
          owner: 'test-owner',
          words: directWords(command),
          input: { action, target: id, source, params },
        });
      const config = new FleetConfigService({ configPath: f.config });
      const change = (effort: string, fallbacks = 'second, third') =>
        writeFileSync(
          join(root, 'fleet', 'brains', 'test.yaml'),
          'harness: codex\nsession: acp\nmodel_chain: [primary, ' +
            fallbacks +
            ']\neffort: ' +
            effort +
            '\n',
          { mode: 0o600 },
        );
      change('low');
      const selection = {
        slot: 'Reviewer',
        role: 'Reviewer',
        agentTemplate: 'Agent',
        brain: 'test',
      };
      const pending = await f.call('POST', '/api/v1/tasks', {
        title: 'Backlog member',
        backlog: true,
      });
      const backlog = pending.body.task.task_id;
      const noRoom = await f.call('POST', '/api/v1/tasks/' + backlog + '/members', {
        ...selection,
        configurationRevision: config.read().revision,
        requestId: 'no-room-request',
      });
      expect(noRoom.status).toBe(409);
      expect(noRoom.body).toMatchObject({
        accepted: false,
        error: { code: 'member_not_accepted', reason: 'room_unavailable' },
      });
      const refused = await executeOwner({ taskRooms: f.app } as any, {
        scope: binding.scope,
        cid: binding.cid,
        generation: 2,
        owner: 'test-owner',
        words: directWords('Add Reviewer to ' + backlog + ' Agent test'),
        input: {
          action: 'member.add',
          target: backlog,
          source: 'ap1_123456789012345678901234',
          params: { ...selection, configurationRevision: config.read().revision },
        },
      });
      expect(refused).toMatchObject({ state: 'rejected', reason: 'room_unavailable' });
      for (const [field, reason] of [
        ['role', 'role_unavailable'],
        ['agentTemplate', 'template_unavailable'],
        ['brain', 'brain_unavailable'],
      ]) {
        const bad = {
          ...selection,
          [field]: 'hidden-instruction',
          configurationRevision: config.read().revision,
        };
        const attempt = await f.call('POST', '/api/v1/tasks/' + id + '/members', {
          ...bad,
          requestId: 'invalid-' + field,
        });
        expect(attempt.body).toMatchObject({
          accepted: false,
          error: { code: 'member_not_accepted', reason },
        });
        expect(JSON.stringify(attempt.body)).not.toContain('hidden-instruction');
        const result = await run('member.preview', bad);
        expect(result).toMatchObject({ state: 'rejected', reason });
        expect(JSON.stringify(result)).not.toContain('hidden-instruction');
      }
      const preview = async () => {
        const current = { ...selection, configurationRevision: config.read().revision };
        const response = await run('member.preview', current);
        expect(response).toMatchObject({
          state: 'succeeded',
          model: 'primary',
          brainSummary: expect.stringContaining('codex · acp · primary →'),
        });
        return { ...current, previewHash: response.previewHash };
      };
      expect(await run('member.add', selection)).toMatchObject({
        state: 'rejected',
        code: 'stale_state',
      });
      const old = await preview();
      change('high');
      expect(await run('member.add', old)).toMatchObject({
        state: 'rejected',
        code: 'stale_state',
      });
      const changed = await preview();
      expect(await run('member.add', changed)).toMatchObject({
        state: 'rejected',
        reason: 'confirm_choice',
      });
      expect(f.supervisor.spawn).not.toHaveBeenCalled();
      change('low', 'third, second');
      expect(await run('member.add', await preview())).toMatchObject({
        state: 'rejected',
        reason: 'confirm_choice',
      });
      change('low', 'second');
      expect(await run('member.add', await preview())).toMatchObject({
        state: 'rejected',
        reason: 'confirm_choice',
      });
      expect(f.supervisor.spawn).not.toHaveBeenCalled();
      change('low');
      const corrected = await preview();
      for (const [i, extra] of [
        'primary → third → second, low',
        'primary → second, low',
        'primary with effort high',
        'gpt-6.1-sol',
      ].entries()) {
        const denied = await run(
          'member.add',
          corrected,
          'ap1_12345678901234567890123' + i,
          `Add Reviewer to ${id} with role Reviewer, template Agent and Brain test, ${extra}`,
        );
        expect(denied, extra).toMatchObject({ state: 'rejected', reason: 'confirm_choice' });
      }
      expect(f.supervisor.spawn).not.toHaveBeenCalled();
      if (lostReply) {
        const add = f.app.addMember.bind(f.app);
        vi.spyOn(f.app, 'addMember').mockImplementationOnce(async (...args) => {
          await add(...args);
          throw Error('Transport lost after acceptance');
        });
      }
      const accepted = await run('member.add', corrected);
      expect(accepted.state).toBe(lostReply ? 'uncertain' : 'running');
      await expect
        .poll(async () => (await f.app.memberAddition(id, String(accepted.receipt))).state)
        .toBe('succeeded');
      change('high');
      expect(await run('member.add', corrected)).toEqual(lostReply?accepted:{...accepted,state:'succeeded'});
      await expect(run('member.add', changed)).rejects.toThrow('conflict');
      expect(f.supervisor.spawn).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      await f.server.close();
    }
  },
);

it.each(['unchanged', 'custom', 'fallback', 'missing', 'different selection', 'updated before', 'reverted after', 'updated after', 'reverted chain', 'preview after proposal'] as const)(
  'checks the pre-proposal member choice when the Owner answers yes (%s)',
  async (mode) => {
    const f = await fixture();
    const { activateChat, verifiedChatBinding } = await import('../src/assistant-chat/binding.js');
    const { openChat } = await import('../src/assistant-chat/store.js');
    const { OwnerTickets } = await import('../src/application/owner-operations.js');
    const { executeOwner } = await import('../src/web/owner-runner.js');
    const { agentDir, stateRoot } = await import('../src/paths.js');
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
    const dir = agentDir('Assistant'),
      cid = 'Assistant@' + 'a'.repeat(64),
      active: string[] = [];
    mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
    writeFileSync(
      join(dir, '.ours-bridge', 'descriptor.json'),
      JSON.stringify({ cid, generation: 2, capability: 'test' }),
    );
    const runtime = {
      role: 'Assistant',
      dir,
      cid,
      generation: 2,
      capability: 'test',
      task: false,
      promptIds: () => active,
    };
    activateChat(runtime);
    const binding = verifiedChatBinding(runtime)!;
    const chat = openChat(stateRoot()),
      tickets = new OwnerTickets();
    try {
      const config = new FleetConfigService({ configPath: f.config });
      const save = (brain: string, model: string) =>
        writeFileSync(
          join(root, 'fleet', 'brains', brain + '.yaml'),
          'harness: codex\nsession: acp\neffort: high\n' + model + '\n',
          { mode: 0o600 },
        );
      let model = mode === 'fallback'||mode==='reverted chain' ? 'gpt-6-luna' : 'cheap-custom';
      const chain='model_chain: [gpt-6-luna, gpt-6.1-sol]';
      save('test', mode==='reverted chain'?chain:'model: ' + model);
      save('other', 'model: other-choice');
      const created = await f.call('POST', '/api/v1/tasks', { title: 'Proposed member' });
      const target = created.body.task.key;
      const say = (side: 'owner' | 'assistant', text: string) => {
        const key = 'p' + (active.length + 1);
        const { message_id } = chat.commit(binding.scope, { side, key, text, files: [] });
        chat.db
          .prepare('UPDATE entries SET promptId=?,delivery=? WHERE id=?')
          .run(key, 'working', message_id);
        active.push(key);
        return message_id;
      };
      const run = (
        source: string,
        action: 'member.preview' | 'member.add',
        params: Record<string, unknown>,
      ) =>
        executeOwner(
          { taskRooms: f.app } as any,
          tickets.take(
            tickets.offer(binding, {
              source,
              action,
              target,
              params,
              ...(action === 'member.add' ? { confirmedProposal: action } : {}),
            }),
          )!,
        );
      const choice = () => ({
        slot: 'Reviewer',
        role: 'Reviewer',
        agentTemplate: 'Agent',
        brain: 'test',
        configurationRevision: config.read().revision,
      });
      const initial = say('owner', 'Предложи участника для ' + target);
      if (mode === 'different selection')
        expect((await run(initial, 'member.preview', { ...choice(), brain: 'other' })).state).toBe(
          'succeeded',
        );
      if (mode !== 'missing') {
        const shown = await run(initial, 'member.preview', choice());
        expect(shown).toMatchObject({ state: 'succeeded', model, changed: false });
      }
      if(mode==='reverted chain'){
        save('test','model: '+model);
        expect(await run(initial,'member.preview',choice())).toMatchObject({model,changed:true});
      }
      if(mode==='updated before'||mode==='reverted after'){
        model='new-custom';
        save('test','model: '+model);
        expect(await run(initial,'member.preview',choice())).toMatchObject({model,changed:true});
      }
      say(
        'assistant',
        `Добавить Reviewer в ${target}, роль Reviewer, шаблон Agent, Brain test, ${model} high?`,
      );
      if(mode==='reverted chain')save('test',chain);
      if(mode==='preview after proposal'){
        save('test','model: new-custom');
        await run(initial,'member.preview',choice());
        save('test','model: cheap-custom');
      }
      if(mode==='updated after'){
        save('test','model: new-custom');
        await run(initial,'member.preview',choice());
      }
      if(mode==='reverted after')save('test','model: cheap-custom');
      if (mode === 'custom') save('test', 'model: custom-expensive');
      if (mode === 'fallback') save('test', 'model_chain: [gpt-6-luna, gpt-6.1-sol]');
      const yes = say('owner', 'Да');
      const again = await run(yes, 'member.preview', choice());
      const approved=['unchanged','different selection','updated before','preview after proposal'].includes(mode);
      expect.soft(again.changed).toBe(!approved);
      const result = await run(yes, 'member.add', { ...choice(), previewHash: again.previewHash });
      if (approved) {
        expect(result.state).toBe('running');
        await expect
          .poll(
            async () =>
              (await f.app.memberAddition(created.body.task.task_id, String(result.receipt))).state,
          )
          .toBe('succeeded');
        expect(f.supervisor.spawn).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject({ state: 'rejected', reason: 'confirm_choice' });
        expect(f.supervisor.spawn).not.toHaveBeenCalled();
      }
    } finally {
      chat.close();
      vi.unstubAllEnvs();
      await f.server.close();
    }
  },
);

it.each(['access', 'account', 'configuration', 'final guard'] as const)(
  'cannot restart an unapproved manual addition after a change during %s',
  async (mode) => {
    const f = await fixture();
    try {
      const created = await f.call('POST', '/api/v1/tasks', { title: 'Late change' });
      const id = created.body.task.task_id;
      const selection = {
        slot: 'Reviewer',
        role: 'Reviewer',
        agentTemplate: 'Agent',
        brain: 'test',
        configurationRevision: new FleetConfigService({ configPath: f.config }).read().revision,
      };
      let allowed = true;
      const guard = () => {
        if (!allowed) throw Error('expired');
      };
      const review = await f.app.previewMember(id, selection, guard);
      const request = {
        ...selection,
        requestId: 'review-late-change',
        previewHash: review.previewHash,
      };
      const getRoom = f.cowork.getRoom.bind(f.cowork);
      vi.mocked(f.cowork.getRoom).mockImplementationOnce(async (roomId) => {
        const current = await getRoom(roomId);
        if (mode === 'access') allowed = false;
        if (mode === 'account') {
          const { updateSubscriptionState } = await import('../src/subscriptions/store.js');
          await updateSubscriptionState((s) => {
            s.providers.claude.profiles.push({ id: 'another', label: 'Another', createdAt: '' });
            s.providers.claude.activeProfileId = 'another';
          });
        }
        if (mode === 'configuration')
          writeFileSync(join(root, 'fleet', 'roles', 'Reviewer.yaml'), 'mission: Another.\n');
        return current;
      });
      const spawn = f.supervisor.spawn;
      const launcher = vi.fn();
      let retry = false;
      const original = vi.mocked(spawn).getMockImplementation()!;
      vi.mocked(spawn).mockImplementation(async (...args) => {
        if (!retry && mode === 'final guard') allowed = false;
        args[4]?.();
        launcher();
        return original(...args);
      });
      await f.app.addMember(id, request, undefined, guard);
      await expect
        .poll(async () => (await f.app.memberAddition(id, request.requestId)).state)
        .not.toBe('running');
      expect(launcher).not.toHaveBeenCalled();
      expect(f.app.taskLayout(id).uncertain).toBeUndefined();
      expect(f.app.taskLayout(id).participants).toHaveLength(0);
      expect(f.app.taskLayout(id).rooms[0].state).toBe('active');
      await f.layouts.initializeRooms(f.app.getTask(id).task);
      expect(launcher).not.toHaveBeenCalled();
      expect(await f.app.memberAddition(id, request.requestId)).toMatchObject({
        state: 'failed',
        retryable: true,
      });
      retry = true;
      allowed = true;
      const current = {
        ...selection,
        configurationRevision: new FleetConfigService({ configPath: f.config }).read().revision,
      };
      const next = await f.app.previewMember(id, current, guard);
      const again = { ...current, requestId: 'review-late-retry', previewHash: next.previewHash };
      await f.app.addMember(id, again, undefined, guard);
      await expect
        .poll(async () => (await f.app.memberAddition(id, again.requestId)).state)
        .not.toBe('running');
      expect((await f.app.memberAddition(id, again.requestId)).state).toBe('succeeded');
      expect(launcher).toHaveBeenCalledOnce();
    } finally {
      await f.server.close();
    }
  },
);

it.each(['approved', 'late', 'expired', 'catalog', 'changed', 'after', 'lost'] as const)(
  'checks a manual Empty addition through the native supervisor (%s)',
  async (mode) => {
    const f = await fixture();
    const real = await import('../src/spawn.js');
    const { SessionCatalog } = await import('../src/application/session-catalog.js');
    const launcher = vi.fn();
    const spawn = real.spawnTemp;
    let allowed = true,
      retry = false;
    const dispatch = vi.spyOn(real, 'spawnTemp').mockImplementation((opts, bin, _launch, deps) =>
      spawn(opts, bin, launcher, {
        ...deps,
        onStage(stage) {
          if (stage !== 'starting_temp' || retry) return;
          if (mode === 'late') allowed = false;
          if (mode === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
          if (mode === 'changed') {
            const file = layoutRunPath(opts.taskOwner!.layout!.runId);
            const data = JSON.parse(readFileSync(file, 'utf8'));
            data.additional_members.Reviewer.request_id = 'reassigned';
            writeFileSync(file, JSON.stringify(data));
          }
        },
      }),
    );
    const catalog = vi.spyOn(SessionCatalog.prototype, 'inline').mockImplementation(async () => {
      if (!retry && mode === 'catalog') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
    });
    try {
      const created = await f.call('POST', '/api/v1/tasks', { title: 'Native Empty' });
      const id = created.body.task.task_id;
      const runId = f.app.getTask(id).task.layout!.run_id;
      const native = new RoomLayoutService(f.config).supervisor(runId);
      vi.mocked(f.supervisor.spawn).mockImplementation(native.spawn.bind(native));
      Object.assign(f.supervisor, { taskSupervised: native.taskSupervised });
      const original = vi.fn(async (name: string) => {
        if (mode === 'after') {
          const file = layoutRunPath(runId);
          const data = JSON.parse(readFileSync(file, 'utf8'));
          data.additional_members.Reviewer.request_id = 'reassigned';
          writeFileSync(file, JSON.stringify(data));
        }
        const i = {
          supervisor: stateRoot(),
          launch: 'native-launch',
          cid: 'cid-Reviewer',
          session: 'session-Reviewer',
          agent: name,
          temporary: true,
        };
        f.running.set(i.launch, i);
        return i;
      });
      vi.spyOn(native, 'inspect').mockImplementation(original);
      if (mode === 'lost')
        vi.mocked(f.supervisor.verify).mockRejectedValueOnce(Error('lost after launcher'));
      const selection = {
        slot: 'Reviewer',
        role: 'Reviewer',
        agentTemplate: 'Agent',
        brain: 'test',
        configurationRevision: new FleetConfigService({ configPath: f.config }).read().revision,
      };
      const guard = () => {
        if (!allowed) throw Error('expired');
      };
      const perform = async (requestId: string) => {
        const review = await f.app.previewMember(id, selection, guard);
        const request = { ...selection, requestId, previewHash: review.previewHash };
        await f.app.addMember(id, request, undefined, guard);
        await expect
          .poll(async () => (await f.app.memberAddition(id, requestId)).state)
          .not.toBe('running');
        return f.app.memberAddition(id, requestId);
      };
      const receipt = await perform('native-first');
      if (vi.isMockFunction(Date.now)) vi.mocked(Date.now).mockRestore();
      allowed = true;
      retry = true;
      if (mode === 'changed' || mode === 'after') {
        expect(launcher).toHaveBeenCalledTimes(mode === 'after' ? 1 : 0);
        expect(receipt.state).toBe('attention');
        expect(
          JSON.parse(readFileSync(layoutRunPath(runId), 'utf8')).additional_members.Reviewer
            .request_id,
        ).toBe('reassigned');
        return;
      }
      if (mode === 'lost') {
        expect(receipt.state).toBe('attention');
        expect(receipt.retryable).toBeUndefined();
        expect(launcher).toHaveBeenCalledOnce();
        await f.layouts.initializeRooms(f.app.getTask(id).task).catch(() => {});
        expect(launcher).toHaveBeenCalledOnce();
        return;
      }
      if (mode !== 'approved') {
        expect(receipt).toMatchObject({
          state: 'failed',
          retryable: true,
          reason: mode === 'late' ? 'check_failed' : 'check_expired',
        });
        expect(launcher).not.toHaveBeenCalled();
        expect(f.app.taskLayout(id).uncertain).toBeUndefined();
        expect(f.app.taskLayout(id).participants).toHaveLength(0);
        expect((await perform('native-again')).state).toBe('succeeded');
      } else expect(receipt.state).toBe('succeeded');
      expect(launcher).toHaveBeenCalledOnce();
    } finally {
      if (vi.isMockFunction(Date.now)) vi.mocked(Date.now).mockRestore();
      dispatch.mockRestore();
      catalog.mockRestore();
      await f.server.close();
    }
  },
);

it.each([
  'before',
  'before spawn',
  'active peer',
  'uncertain',
  'changed request',
  'changed room',
  'persisted agent',
  'admitted',
] as const)('recovers only a proven unstarted manual Empty seat (%s)', async (mode) => {
  const f = await fixture();
  try {
    const created = await f.call('POST', '/api/v1/tasks', { title: 'Crash' });
    const id = created.body.task.task_id;
    const task = f.app.getTask(id).task;
    const run = task.layout!.run_id;
    const file = layoutRunPath(run);
    const selection = {
      slot: 'Reviewer',
      role: 'Reviewer',
      agentTemplate: 'Agent',
      brain: 'test',
      configurationRevision: new FleetConfigService({ configPath: f.config }).read().revision,
    };
    const review = await f.app.previewMember(id, selection, () => {});
    const request = {
      ...selection,
      requestId: 'review-crash-first',
      previewHash: review.previewHash,
    };
    if (mode === 'active peer') {
      const first = { ...selection, slot: 'Observer' };
      const shown = await f.app.previewMember(id, first, () => {});
      await f.app.addMember(
        id,
        { ...first, requestId: 'older-accepted', previewHash: shown.previewHash },
        undefined,
        () => {},
      );
      await expect
        .poll(async () => (await f.app.memberAddition(id, 'older-accepted')).state)
        .toBe('succeeded');
      vi.mocked(f.supervisor.spawn).mockClear();
    }
    const receiptFile = join(stateRoot(), 'member-additions', id, request.requestId + '.json');
    let saved = '',
      layout = '';
    const freeze = () => {
      saved = readFileSync(receiptFile, 'utf8');
      layout = readFileSync(file, 'utf8');
      throw Error('simulated interruption');
    };
    // Restore exactly the two files visible at the interruption point.
    const mock =
      mode === 'uncertain'
        ? vi.mocked(f.supervisor.spawn)
        : vi.spyOn(
            RoomLayout.prototype as any,
            mode === 'before spawn' ? 'mutation' : 'activateRoom',
          );
    mock.mockImplementationOnce(freeze);
    const accepted = await f.app.addMember(id, request, undefined, () => {});
    await expect
      .poll(async () => (await f.app.memberAddition(id, request.requestId)).state)
      .not.toBe('running');
    expect(saved).toBeTruthy();
    if (mode !== 'uncertain') mock.mockRestore();
    const state = JSON.parse(layout);
    expect(state.rooms.mission.state).toBe('provisioning');
    if (mode === 'changed request') state.additional_members.Reviewer.request_id = 'reassigned';
    if (mode === 'changed room') state.rooms.mission.native.identity_cid = 'changed';
    if (mode === 'admitted')
      f.rooms.get(state.rooms.mission.native.room_id)!.seats.push({
        identity_cid: 'waiting',
        role: 'Reviewer',
        seat_state: 'active',
      });
    if (mode === 'persisted agent') {
      const { agentDir } = await import('../src/paths.js');
      mkdirSync(agentDir(accepted.roleId, true), { recursive: true });
    }
    writeFileSync(file, JSON.stringify(state));
    writeFileSync(receiptFile, saved);
    const recover = () => f.layouts.initializeRooms(f.app.getTask(id).task);
    if (!['before', 'before spawn', 'active peer'].includes(mode)) {
      await expect(recover()).rejects.toThrow();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(state);
      expect(readFileSync(receiptFile, 'utf8')).toBe(saved);
      expect(f.supervisor.spawn).toHaveBeenCalledTimes(mode === 'uncertain' ? 1 : 0);
      return;
    }
    if (mode === 'active peer') {
      await f.app.startTask({ taskId: id, actor: { kind: 'local_control', surface: 'cli' } });
      expect(f.app.taskLayout(id).rooms[0].state).toBe('active');
    } else await recover();
    await recover();
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    expect(f.app.taskLayout(id).participants).toHaveLength(mode === 'active peer' ? 1 : 0);
    expect(f.app.taskLayout(id).rooms[0].state).toBe('active');
    expect(await f.app.addMember(id, request, undefined, () => {})).toMatchObject({
      state: 'failed',
      retryable: true,
    });
    const next = { ...request, requestId: 'review-crash-second' };
    await f.app.addMember(id, next, undefined, () => {});
    await expect
      .poll(async () => (await f.app.memberAddition(id, next.requestId)).state)
      .toBe('succeeded');
    expect(f.supervisor.spawn).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    await f.server.close();
  }
});

it('explains fixed mission membership for an arbitrary named layout before resolving the room',async()=>{
  const {createTask}=await import('../src/rooms-tasks/task-state.js');
  const f=await fixture();
  try{
    const task=createTask({title:'Fixed roster',origin:{type:'web'},start:false,
      layout:{name:'Custom',definition_hash:'b'.repeat(64)}});
    const choice={configurationRevision:new FleetConfigService({configPath:f.config}).read().revision,
      slot:'review',role:'Reviewer',agentTemplate:'Agent',brain:'test'};
    const preview=await f.call('POST','/api/v1/tasks/'+task.task_id+'/members/preview',choice);
    expect(preview.body.error.message).toMatch(/fixed/i);
    const add=await f.call('POST','/api/v1/tasks/'+task.task_id+'/members',
      {...choice,requestId:'no-new-member'});
    expect(add.body).toMatchObject({accepted:false,error:{reason:'fixed_membership',message:preview.body.error.message}});
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
  }finally{await f.server.close()}
});
