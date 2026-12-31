import { agentId } from './fixtures/agent-id.mjs';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RoomLayout, type LayoutInstance } from '../src/rooms-tasks/layout.js';
import { createLayoutControl } from '../src/rooms-tasks/layout-control.js';
import { stateRoot } from '../src/paths.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'reconcile-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});
const principal = '@' + 'A'.repeat(64);
async function fixture(effect: string, after: boolean) {
  const instances = new Map<string, LayoutInstance>(),
    rooms: any[] = [],
    sent = new Set<string>();
  const counts: Record<string, number> = {};
  let crash = true;
  const invoke = (id: string, work: () => any) => {
    const stop = crash && effect === id;
    if (stop) crash = false;
    if (stop && !after) throw Error('interrupted');
    counts[id] = (counts[id] ?? 0) + 1;
    const result = work();
    if (stop) throw Error('interrupted');
    return result;
  };
  const supervisor = {
    id: 'host',
    durableAssignments: true,
    spawn: async (key: string) =>
      invoke('spawn:' + key, () => {
        const i = {
          supervisor: 'host',
          agent: key,
          temporary: true,
          cid: agentId(key) + principal,
          launch: 'launch-' + key,
          session: 'session-' + key,
        };
        instances.set(key, i);
        return i;
      }),
    recoverSpawn: async (key: string) => instances.get(key),
    verify: async (i: LayoutInstance) => {
      expect(i).toEqual(instances.get(i.agent!));
    },
    assign: async (i: LayoutInstance) => {
      if (!sent.has(i.agent!)) invoke('assignment:' + i.agent, () => sent.add(i.agent!));
    },
  };
  const cowork = {
    createRoom: async (input: any) =>
      invoke('create', () => {
        const r = {
          ...input,
          identity_name: 'Room',
          identity_cid: agentId('Room') + principal,
          room_id: 'id',
          state: 'active',
          seats: [],
        };
        rooms.push(r);
        return { room_id: r.room_id, identity_name: r.identity_name, identity_cid: r.identity_cid };
      }),
    listRooms: async () => rooms,
    getRoom: async () => rooms[0],
    getSeats: async () => rooms[0].seats,
    admitLocal: async (_id: string, { identity, role }: any) =>
      invoke('admit:' + role, () =>
        rooms[0].seats.push({ role, identity_cid: identity, seat_state: 'active' }),
      ),
    setRoleCommands: vi.fn(async () => {}),
  };
  const engine = () =>
    new RoomLayout(
      join(home, 'layout.json'),
      cowork as never,
      supervisor as never,
      { cid: agentId('owner') + principal, role: 'Owner' },
      undefined,
      async () => {},
    );
  await engine().create(
    {
      participants: { dev: { agent_template: 'D' }, qa: { agent_template: 'C' } },
      rooms: { task: { goal: 'Review', members: ['dev', 'qa'] } },
    },
    'host',
  );
  const run = () => engine().activate('host', 'task', true);
  await expect(run()).rejects.toThrow('interrupted');
  return { engine, run, counts, rooms, sent, supervisor, cowork };
}
for (const step of [
  'spawn:dev',
  'spawn:qa',
  'create',
  'admit:Owner',
  'admit:dev',
  'admit:qa',
  'assignment:dev',
  'assignment:qa',
]) {
  it.each([false, true])(
    'reconciles ' + step + ' across concurrent retries, interrupted after effect=%s',
    async (after) => {
      const f = await fixture(step, after);
      await Promise.all([f.run(), f.run()]);
      expect(f.engine().snapshot().rooms.task.state).toBe('active');
      expect(f.rooms).toHaveLength(1);
      expect(f.rooms[0].seats).toHaveLength(3);
      expect(f.sent.size).toBe(2);
      expect(Object.values(f.counts)).toEqual(Array(8).fill(1));
    },
  );
}
it.each(['duplicate', 'briefing', 'anonymous', 'foreign'])(
  'holds unproven room creation: %s',
  async (reason) => {
    const f = await fixture('create', true),
      room = f.rooms[0];
    if (reason === 'duplicate') f.rooms.push({ ...room, room_id: 'other' });
    if (reason === 'briefing') room.briefing = 'changed';
    if (reason === 'anonymous') room.anonymous = true;
    if (reason === 'foreign')
      room.seats.push({ identity_cid: agentId('other') + principal, role: 'dev', seat_state: 'active' });
    await expect(f.run()).rejects.toThrow();
    expect(f.engine().snapshot().uncertain).toBe('create:task');
    expect(f.sent.size).toBe(0);
  },
);
it('does not re-admit a removed seat', async () => {
  const f = await fixture('admit:dev', true);
  f.rooms[0].seats.find((s: any) => s.role === 'dev').seat_state = 'removed';
  await expect(f.run()).rejects.toThrow();
  expect(f.counts['admit:dev']).toBe(1);
});
it('returns a durable admission receipt and refuses an unknown outcome after supervisor restart', async () => {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(stateRoot(), { recursive: true });
  const queuePrompt = vi.fn(async () => ({ promptId: 'id', completion: Promise.resolve() }));
  const handle = () =>
    createLayoutControl({
      agent: 'Dev',
      temporary: true,
      standalone: true,
      stopping: () => false,
      retire: async () => {},
      runtime: {
        snapshot: { instance: 'launch', cid: agentId('dev') + principal },
        admit: async () => () => {},
      } as never,
      session: { snapshot: () => ({ alive: true, sessionId: 'session' }), queuePrompt } as never,
    });
  const instance = (await handle()({ action: 'inspect' })) as LayoutInstance;
  const request = {
    action: 'assign' as const,
    instance,
    once: true,
    assignment: {
      id: 'task:dev',
      room_id: 'id',
      room_cid: 'room',
      goal: 'goal',
      participant: 'dev',
    },
  };
  await handle()(request);
  await handle()(request);
  expect(queuePrompt).toHaveBeenCalledTimes(1);
  await expect(
    handle()({ ...request, assignment: { ...request.assignment, goal: 'other' } }),
  ).rejects.toThrow();
  queuePrompt.mockRejectedValueOnce(Error('unknown'));
  const lost = { ...request, assignment: { ...request.assignment, id: 'task:other' } };
  await expect(handle()(lost)).rejects.toThrow();
  await expect(handle()(lost)).rejects.toThrow(/assignment/i);
  expect(queuePrompt).toHaveBeenCalledTimes(2);
});
