import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SESSION_ROOM_ROLE, SessionMissionService, hasAssociationFile, missionView, readAssociation, sessionLookupFrom,
} from '../src/application/session-missions.js';
import type { CoworkAdapter, CoworkSeatInfo } from '../src/rooms-tasks/cowork-adapter.js';
import type { TaskRecord } from '../src/rooms-tasks/types.js';

const P = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const SESSION = `claude-1432@${P}`;
const ROOM = `cowork:01ROOM@${P}`;

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'fleet-session-missions-')); process.env.OURS_FLEET_HOME = home; });
afterEach(() => { delete process.env.OURS_FLEET_HOME; rmSync(home, { recursive: true, force: true }); });

function fakeRoom(options: { seats?: CoworkSeatInfo[]; admitFails?: boolean; admitAppliesThenThrows?: boolean; removeFails?: boolean; neverSeats?: boolean; seatsFailAfter?: number; admitGate?: Promise<void> } = {}) {
  const seats: CoworkSeatInfo[] = [...(options.seats ?? [])];
  const calls: string[] = [];
  const cowork = {
    async getSeats() {
      calls.push('getSeats');
      if (options.seatsFailAfter !== undefined && calls.filter(call => call === 'getSeats').length > options.seatsFailAfter)
        throw new Error('room unreachable');
      return seats.map(seat => ({ ...seat }));
    },
    async admitLocal(_room: string, opts: { identity: string; role: string }) {
      calls.push(`admit:${opts.role}`);
      if (options.admitGate) await options.admitGate;
      if (options.admitFails) throw new Error('room refused');
      if (options.admitAppliesThenThrows) {
        seats.push({ identity_cid: opts.identity, display_name: 'x', invite_id: '', role: opts.role, seat_state: 'active' });
        throw new Error('connection reset after the room applied it');
      }
      if (!options.neverSeats) seats.push({ identity_cid: opts.identity, display_name: 'x', invite_id: '', role: opts.role, seat_state: 'active' });
      return { seat_cid: opts.identity, seat_state: 'active' };
    },
    async removeParticipant(_room: string, identity: string) {
      calls.push('remove');
      if (options.removeFails) throw new Error('remove failed');
      const index = seats.findIndex(seat => seat.identity_cid === identity);
      if (index < 0) return { removed: false };
      seats.splice(index, 1);
      return { removed: true };
    },
  } as unknown as CoworkAdapter;
  return { cowork, seats, calls };
}

function service(cowork: CoworkAdapter, tasks: Record<string, Partial<TaskRecord>> = {},
  lookup: { cid?: string; missionOwner?: string } = {}) {
  const all: Record<string, Partial<TaskRecord>> = { 'task-1': { task_id: 'task-1', key: 'MSN-1', state: 'active', room_id: '01ROOM' }, ...tasks };
  return new SessionMissionService({
    cowork: () => cowork,
    lookup: async roleId => roleId === 'claude-1432'
      ? { roleId, name: 'claude-1432', cid: 'cid' in lookup ? lookup.cid : SESSION, ...(lookup.missionOwner ? { missionOwner: lookup.missionOwner } : {}) }
      : undefined,
    task: id => { const task = all[id]; if (!task) throw new Error('no task'); return task as TaskRecord; },
    room: task => task.room_id ? { roomId: task.room_id, identityCid: ROOM } : undefined,
  });
}
const active = (id: string) => (id === 'task-1' || id === 'task-2' ? 'active' : 'done');

describe('session missions', () => {
  it('attaches the same identity live and lists it under the mission only once seated', async () => {
    const room = fakeRoom();
    const receipt = await service(room.cowork).attach({ requestId: 'req-attach-1', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'succeeded', operation: 'attach' });
    expect(room.calls).toEqual(['getSeats', `admit:${SESSION_ROOM_ROLE}`, 'getSeats']);
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'attached', taskId: 'task-1', cid: SESSION });
    expect(missionView('claude-1432', active)).toEqual({
      taskId: 'task-1', missionAssociation: { taskId: 'task-1', state: 'attached' }, lastMissionId: 'task-1',
    });
  });

  it('replays an idempotent request and refuses a reused request ID for another operation', async () => {
    const room = fakeRoom();
    const svc = service(room.cowork, { 'task-2': { task_id: 'task-2', key: 'MSN-2', state: 'active', room_id: '01ROOM' } });
    await svc.attach({ requestId: 'req-attach-1', roleId: 'claude-1432', taskId: 'task-1' });
    expect(await svc.attach({ requestId: 'req-attach-1', roleId: 'claude-1432', taskId: 'task-1' })).toMatchObject({ state: 'succeeded' });
    expect(room.calls.filter(call => call.startsWith('admit'))).toHaveLength(1);
    await expect(svc.attach({ requestId: 'req-attach-1', roleId: 'claude-1432', taskId: 'task-2' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('a failed admission leaves the session in Sessions and records no link', async () => {
    const room = fakeRoom({ admitFails: true });
    const receipt = await service(room.cowork).attach({ requestId: 'req-attach-2', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'failed', error: { message: 'room refused' } });
    // Critic #1087 (3): an admission error may still have reached the room, so the seat is always checked back out.
    expect(receipt.compensation).toBe('removed');
    expect(room.calls).toContain('remove');
    expect(hasAssociationFile('claude-1432')).toBe(false);
    expect(missionView('claude-1432', active).taskId).toBeUndefined();
  });

  it('an unconfirmed seat is taken back out, and only the seat this attach added', async () => {
    const room = fakeRoom({ neverSeats: true });
    const receipt = await service(room.cowork).attach({ requestId: 'req-attach-3', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'failed', compensation: 'removed' });
    expect(room.calls).toContain('remove');
    expect(hasAssociationFile('claude-1432')).toBe(false);
  });

  it('keeps an unwinding record when compensation fails, never listing the session as attached', async () => {
    const room = fakeRoom({ neverSeats: true, removeFails: true });
    const svc = service(room.cowork);
    const receipt = await svc.attach({ requestId: 'req-attach-4', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'failed', compensation: 'failed' });
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'unwinding' });
    expect(missionView('claude-1432', active).taskId).toBeUndefined();
    await expect(svc.attach({ requestId: 'req-attach-5', roleId: 'claude-1432', taskId: 'task-1' }))
      .resolves.toMatchObject({ state: 'failed', error: { code: 'conflict' } });
  });

  it('reconcile retries the unwinding removal and then drops the record', async () => {
    const failing = fakeRoom({ neverSeats: true, removeFails: true });
    await service(failing.cowork).attach({ requestId: 'req-attach-6', roleId: 'claude-1432', taskId: 'task-1' });
    const healthy = fakeRoom();
    await service(healthy.cowork).reconcile();
    expect(healthy.calls).toContain('remove');
    expect(hasAssociationFile('claude-1432')).toBe(false);
  });

  it('leaves a pre-existing seat untouched when verification fails', async () => {
    const seat: CoworkSeatInfo = { identity_cid: SESSION, display_name: 'x', invite_id: 'i', role: 'Developer', seat_state: 'active' };
    const room = fakeRoom({ seats: [seat] });
    const receipt = await service(room.cowork).attach({ requestId: 'req-attach-7', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'succeeded' });
    expect(room.calls).not.toContain(`admit:${SESSION_ROOM_ROLE}`);
    expect(readAssociation('claude-1432')).toMatchObject({ seatPreexisting: true, state: 'attached' });
  });

  it('refuses a second active mission, an inactive mission, mission-owned members and other accounts', async () => {
    const room = fakeRoom();
    const tasks = {
      'task-2': { task_id: 'task-2', key: 'MSN-2', state: 'active' as const, room_id: '01ROOM' },
      'task-3': { task_id: 'task-3', key: 'MSN-3', state: 'done' as const, room_id: '01ROOM' },
    };
    const svc = service(room.cowork, tasks);
    await svc.attach({ requestId: 'req-attach-8', roleId: 'claude-1432', taskId: 'task-1' });
    expect(await svc.attach({ requestId: 'req-attach-9', roleId: 'claude-1432', taskId: 'task-2' }))
      .toMatchObject({ state: 'failed', error: { code: 'conflict', message: 'claude-1432 is already in MSN-1.' } });
    expect(await svc.attach({ requestId: 'req-attach-10', roleId: 'claude-1432', taskId: 'task-3' }))
      .toMatchObject({ state: 'failed', error: { message: 'MSN-3 is no longer active. Choose another mission.' } });
    expect(await service(fakeRoom().cowork, {}, { missionOwner: 'task-1' }).attach({ requestId: 'req-attach-11', roleId: 'claude-1432', taskId: 'task-1' }))
      .toMatchObject({ state: 'failed', error: { code: 'conflict' } });
    expect(await service(fakeRoom().cowork, {}, { cid: `claude-1432@${OTHER}` }).attach({ requestId: 'req-attach-12', roleId: 'claude-1432', taskId: 'task-1' }))
      .toMatchObject({ state: 'failed', error: { code: 'capability_unavailable' } });
  });

  it('detach removes the seat and returns the session to Sessions; a failed removal keeps it attached', async () => {
    const room = fakeRoom();
    const svc = service(room.cowork);
    await svc.attach({ requestId: 'req-attach-13', roleId: 'claude-1432', taskId: 'task-1' });
    expect(await svc.detach({ requestId: 'req-detach-1', roleId: 'claude-1432', taskId: 'task-1' })).toMatchObject({ state: 'succeeded' });
    expect(room.seats).toHaveLength(0);
    expect(missionView('claude-1432', active)).toEqual({ lastMissionId: 'task-1' });

    const stuck = fakeRoom({ removeFails: true });
    const svc2 = service(stuck.cowork);
    await svc2.attach({ requestId: 'req-attach-14', roleId: 'claude-1432', taskId: 'task-1' });
    expect(await svc2.detach({ requestId: 'req-detach-2', roleId: 'claude-1432', taskId: 'task-1' })).toMatchObject({ state: 'failed' });
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'attached' });
  });

  it('a mission that ends returns the session to Sessions without touching the session', async () => {
    const room = fakeRoom();
    await service(room.cowork).attach({ requestId: 'req-attach-15', roleId: 'claude-1432', taskId: 'task-1' });
    expect(missionView('claude-1432', () => 'done')).toEqual({ lastMissionId: 'task-1' });
  });

  it('reconcile settles an interrupted join from the room answer', async () => {
    const room = fakeRoom({ neverSeats: true });
    const svc = service(room.cowork);
    // Simulate an interrupted join: a `joining` link whose receipt is older than the settle window.
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const key = createHash('sha256').update('role:claude-1432').digest('hex');
    const dir = join(home, '.ours-fleet', 'session-associations', 'links');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${key}.json`), JSON.stringify({ version: 1, roleId: 'claude-1432', cid: SESSION, taskId: 'task-1',
      roomId: '01ROOM', state: 'joining', requestId: 'req-lost-1', updatedAt: '2026-01-01T00:00:00Z' }));
    room.seats.push({ identity_cid: SESSION, display_name: 'x', invite_id: '', role: SESSION_ROOM_ROLE, seat_state: 'active' });
    await svc.reconcile();
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'attached' });
  });

  it('looks sessions up from the listing, native sessions included', async () => {
    const lookup = sessionLookupFrom(async () => [
      { role: { id: 'codex-7', nativeParticipation: { harness: 'codex', cid: SESSION, nativeId: 'n' } } as never, status: {} },
      { role: { id: 'dev', taskId: 'task-1', missionOwned: true } as never, status: { identityCid: SESSION } },
    ]);
    expect(await lookup('codex-7')).toEqual({ roleId: 'codex-7', name: 'codex-7', cid: SESSION, native: { harness: 'codex', nativeId: 'n' } });
    expect(await lookup('dev')).toMatchObject({ missionOwner: 'task-1' });
    expect(await lookup('nobody')).toBeUndefined();
  });

  it('lists an attached native session under its mission only while the mission is active', async () => {
    const { createTask, startTask, activateTask } = await import('../src/rooms-tasks/task-state.js');
    const { FleetQueryService } = await import('../src/application/fleet-query-service.js');
    const task = createTask({ title: 'Mission', start: false, origin: { type: 'cli' } } as never);
    startTask(task.task_id);
    activateTask(task.task_id);
    const room = fakeRoom();
    await service(room.cowork, { [task.task_id]: { ...task, state: 'active', room_id: '01ROOM' } })
      .attach({ requestId: 'req-attach-20', roleId: 'claude-1432', taskId: task.task_id });
    const query = new FleetQueryService({
      repository: { list: async () => [] } as never, supervisor: {} as never,
      nativeParticipants: async () => [{ harness: 'claude' as const, cid: SESSION, name: 'claude-1432', lastSeen: Date.now() }],
    });
    const [row] = await query.list(true);
    expect(row.role).toMatchObject({ id: 'claude-1432', taskId: task.task_id, missionAssociation: { state: 'attached' } });
    expect(row.role.missionOwned).toBeUndefined();
  });

  it('an admission that reached the room before it threw is taken back out, never left as an orphan', async () => {
    const room = fakeRoom({ admitAppliesThenThrows: true });
    const receipt = await service(room.cowork).attach({ requestId: 'req-attach-30', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'failed', compensation: 'removed' });
    expect(room.seats).toHaveLength(0);
    expect(hasAssociationFile('claude-1432')).toBe(false);
  });

  it('keeps the only record as unwinding when an applied admission cannot be taken back', async () => {
    const room = fakeRoom({ admitAppliesThenThrows: true, removeFails: true });
    const receipt = await service(room.cowork).attach({ requestId: 'req-attach-31', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt).toMatchObject({ state: 'failed', compensation: 'failed' });
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'unwinding' });
    expect(missionView('claude-1432', active).taskId).toBeUndefined();
  });

  it('a detach issued during an attach waits for it instead of deleting its joining link', async () => {
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const room = fakeRoom({ admitGate: gate });
    const svc = service(room.cowork);
    const attaching = svc.attach({ requestId: 'req-attach-32', roleId: 'claude-1432', taskId: 'task-1' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'joining' });
    const detaching = svc.detach({ requestId: 'req-detach-32', roleId: 'claude-1432', taskId: 'task-1' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'joining' }); // the detach has not run underneath
    open();
    expect(await attaching).toMatchObject({ state: 'succeeded' });
    expect(await detaching).toMatchObject({ state: 'succeeded' });
    expect(room.seats).toHaveLength(0);
    expect(hasAssociationFile('claude-1432')).toBe(false);
  });

  it('a detach whose removal worked but whose check could not be read stays leaving, and reconcile settles it', async () => {
    const room = fakeRoom({ seatsFailAfter: 2 }); // attach reads seats twice; the detach check fails
    const svc = service(room.cowork);
    await svc.attach({ requestId: 'req-attach-33', roleId: 'claude-1432', taskId: 'task-1' });
    const receipt = await svc.detach({ requestId: 'req-detach-33', roleId: 'claude-1432', taskId: 'task-1' });
    expect(receipt.state).toBe('running'); // neither attached nor detached is claimed
    expect(readAssociation('claude-1432')).toMatchObject({ state: 'leaving' });
    await service(fakeRoom().cowork).reconcile();
    expect(hasAssociationFile('claude-1432')).toBe(false);
    expect(svc.receipt('req-detach-33')).toMatchObject({ state: 'succeeded' });
  });

  it('reconcile settles a running receipt that has no link', async () => {
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const dir = join(home, '.ours-fleet', 'session-associations', 'receipts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'req-lost-2.json'), JSON.stringify({ requestId: 'req-lost-2', operation: 'attach', roleId: 'claude-1432',
      taskId: 'task-1', state: 'running', hash: 'h', updatedAt: new Date().toISOString() }));
    const svc = service(fakeRoom().cowork);
    await svc.reconcile();
    expect(svc.receipt('req-lost-2')).toMatchObject({ state: 'failed', error: { message: 'Fleet restarted during this request; the room was checked again.' } });
  });

  it('keeps a native session\'s mission for its inactive history row', async () => {
    const { lastMissionForNative } = await import('../src/application/session-missions.js');
    const room = fakeRoom();
    const svc = new SessionMissionService({
      cowork: () => room.cowork,
      lookup: async roleId => ({ roleId, name: roleId, cid: SESSION, native: { harness: 'claude', nativeId: '00000000-0000-4000-8000-000000000009' } }),
      task: () => ({ task_id: 'task-1', key: 'MSN-1', state: 'active', room_id: '01ROOM' }) as TaskRecord,
      room: () => ({ roomId: '01ROOM', identityCid: ROOM }),
    });
    await svc.attach({ requestId: 'req-attach-34', roleId: 'claude-1432', taskId: 'task-1' });
    expect(readAssociation('claude-1432')?.native).toEqual({ harness: 'claude', nativeId: '00000000-0000-4000-8000-000000000009' });
    expect(lastMissionForNative('claude', '00000000-0000-4000-8000-000000000009')).toBe('task-1');
    expect(lastMissionForNative('codex', '00000000-0000-4000-8000-000000000009')).toBeUndefined();
  });

  it('native rows carry interrupt, Finish and where they run', async () => {
    const { FleetQueryService } = await import('../src/application/fleet-query-service.js');
    const query = new FleetQueryService({
      repository: { list: async () => [] } as never, supervisor: {} as never,
      nativeParticipants: async () => [
        { harness: 'claude' as const, cid: SESSION, name: 'claude-app-1', lastSeen: Date.now(), interruptAvailable: true, finishAvailable: true, nativeRuntime: 'external' as const, nativeClient: 'claude-app' as const },
        { harness: 'claude' as const, cid: SESSION, name: 'claude-old-plugin', lastSeen: Date.now() },
        { harness: 'codex' as const, cid: SESSION, name: 'codex-hosted', lastSeen: Date.now(), interruptAvailable: true, finishAvailable: true, nativeRuntime: 'hosted' as const, nativeClient: 'terminal' as const },
      ],
    });
    const rows = Object.fromEntries((await query.list(true)).map(row => [row.role.id, row]));
    expect(rows['claude-app-1'].role).toMatchObject({ nativeRuntime: 'external', nativeClient: 'claude-app' });
    expect(rows['claude-app-1'].capabilities).toMatchObject({ input: { interrupt: true }, lifecycle: { stop: true, start: false } });
    expect(rows['claude-old-plugin'].role).toMatchObject({ nativeRuntime: 'external' });
    expect(rows['claude-old-plugin'].role.nativeClient).toBeUndefined();
    expect(rows['claude-old-plugin'].capabilities).toMatchObject({ input: { interrupt: false }, lifecycle: { stop: false } });
    expect(rows['codex-hosted'].role).toMatchObject({ nativeRuntime: 'hosted', nativeClient: 'terminal' });
  });

  it('a periodic pass runs only while something is unsettled, and a settling answer asks for one more pass', async () => {
    const { scheduleAssociationReconcile } = await import('../src/application/session-missions.js');
    const timeouts: Array<{ fn: () => void; ms: number; unref: boolean }> = [];
    const intervals: Array<{ fn: () => void; ms: number; unref: boolean }> = [];
    const handle = (list: typeof timeouts) => (fn: () => void, ms: number) => {
      const entry = { fn, ms, unref: false }; list.push(entry); return { unref: () => { entry.unref = true; } };
    };
    let settles = 0, unsettled = false;
    const immediate: Array<() => void> = [];
    const scheduled = scheduleAssociationReconcile(async () => { settles += 1; }, {
      timers: { setTimeout: handle(timeouts), setInterval: handle(intervals) },
      unsettled: () => unsettled, immediate: fn => immediate.push(fn),
    });
    immediate[0]();
    expect(settles).toBe(1);
    expect(timeouts).toMatchObject([{ ms: 65_000, unref: true }]);
    expect(intervals).toMatchObject([{ ms: 60_000, unref: true }]);
    intervals[0].fn();
    expect(settles).toBe(1);
    unsettled = true;
    intervals[0].fn();
    expect(settles).toBe(2);
    scheduled.soon();
    expect(timeouts).toHaveLength(2);
    expect(timeouts[1]).toMatchObject({ ms: 65_000, unref: true });
    timeouts[1].fn();
    expect(settles).toBe(3);
  });

  it('the periodic pass never throws, even when settling or the check fails', async () => {
    const { scheduleAssociationReconcile } = await import('../src/application/session-missions.js');
    const fns: Array<() => void> = [];
    const timers = { setTimeout: (fn: () => void) => { fns.push(fn); return {}; }, setInterval: (fn: () => void) => { fns.push(fn); return {}; } };
    scheduleAssociationReconcile(() => { throw new Error('rooms not configured'); }, { timers, unsettled: () => true, immediate: fn => fns.push(fn) });
    scheduleAssociationReconcile(async () => { throw new Error('room unreachable'); }, { timers, unsettled: () => { throw new Error('unreadable'); }, immediate: fn => fns.push(fn) });
    for (const fn of fns) expect(() => fn()).not.toThrow();
  });

  it('the cheap check sees a non-attached link or a running receipt', async () => {
    const { hasUnsettledAssociations } = await import('../src/application/session-missions.js');
    expect(hasUnsettledAssociations()).toBe(false);
    await service(fakeRoom().cowork).attach({ requestId: 'req-attach-cheap', roleId: 'claude-1432', taskId: 'task-1' });
    expect(hasUnsettledAssociations()).toBe(false);
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const dir = join(home, '.ours-fleet', 'session-associations', 'receipts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'req-lost-3.json'), JSON.stringify({ requestId: 'req-lost-3', operation: 'attach', roleId: 'claude-1432',
      taskId: 'task-1', state: 'running', hash: 'h', updatedAt: new Date().toISOString() }));
    expect(hasUnsettledAssociations()).toBe(true);
  });
});
