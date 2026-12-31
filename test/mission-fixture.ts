/** Real HTTP/task/layout persistence for mission tests; only Cowork transport and the agent runtime are faked. */
import { vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentId } from './fixtures/agent-id.mjs';
import { writeV2Fixture } from './v2-fixture.js';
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
import { stateRoot } from '../src/paths.js';
import { layoutOwnedMemberName } from '../src/rooms-tasks/layout-member-retirement.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
export const owner = { cid: agentId('owner') + '@' + 'a'.repeat(64), role: 'Owner', invite: 'fixture-owner-invite' };

export async function missionFixture(root: string, withTemplate = false) {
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
    removeParticipant: vi.fn(async (id, identity) => { const seats = rooms.get(id)!.seats;
      const seat = seats.find(item => item.identity_cid === identity && item.seat_state !== 'removed');
      if (seat) seat.seat_state = 'removed'; return { removed: !!seat }; }),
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

export type MemberAction = 'member.preview'|'member.add'|'member.remove'|'member.get'|'task.rooms'|'agent.stop'|'session.hide';
/** `member` speaks as an agent working on that mission, which it did not create. */
export async function memberTickets(app:TaskRoomApplicationService, services:Record<string,unknown> = {}, member?:{role:string;taskId:string}) {
  const { activateChat } = await import('../src/assistant-chat/binding.js');
  const { executeOwner } = await import('../src/web/owner-runner.js');
  const { OwnerTickets } = await import('../src/application/owner-operations.js');
  const { agentDir } = await import('../src/paths.js');
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  const role = member?.role ?? 'Assistant', dir = agentDir(role, !!member);
  const cid = agentId(role) + '@' + 'a'.repeat(64);
  const runtime = {
    role,dir,cid,generation:2,capability:'test',task:!!member,
    ...(member ? {assignment:{taskId:member.taskId,role,identityCid:cid,taskOwned:true}} : {}),
  };
  mkdirSync(join(runtime.dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(runtime.dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  if (!member) activateChat(runtime);
  const tickets = new OwnerTickets();
  return (target:string, action:MemberAction, params:Record<string,unknown>, requestId?:string) =>
    executeOwner({taskRooms:app,...services} as never, tickets.take(tickets.offerWork(runtime,{action,target,params,requestId}))!);
}
