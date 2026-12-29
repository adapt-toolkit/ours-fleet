vi.mock('../src/client-profile.js', () => ({ readClientProfile: () => ({ serverUrl: 'http://gateway.test', endpoint: 'http://gateway.test/daemon', expectedInstanceId: '11111111-2222-3333-4444-555555555555', credentialPath: '/fixture/credential' }) }));
import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sdk = vi.hoisted(() => ({
  listIdentities: vi.fn(),
  removeIdentity: vi.fn(),
  releaseLease: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
}));

vi.mock('@ours.network/sdk/client', () => ({
  attachOursClient: vi.fn(async () => sdk),
}));

import {
  closeManagedRoom, deleteManagedRoom, type RoomCloseDeps,
} from '../src/rooms-tasks/close.js';
import {
  activateRoom, createRoomRecord, getRoomRecord, updateMemberSeats,
} from '../src/rooms-tasks/room-state.js';

const ROOM_ID = '01hzyk8m0000000000000000aa';
const principalCid = 'ab'.repeat(32);
const CID = `${agentId('member-1')}@${principalCid}`;

let root: string;
let previousHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ours-fleet-room-close-'));
  previousHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = root;
  createRoomRecord({ room_id: ROOM_ID, room_name: 'Close me' });
  updateMemberSeats(ROOM_ID, [{
    role_name: 'member-1', identity_cid: CID, slot: 'dev',
    cowork_role: 'Developer', seat_state: 'active',
  }]);
  activateRoom(ROOM_ID);
  sdk.listIdentities.mockReset().mockResolvedValue([]);
  sdk.removeIdentity.mockReset().mockResolvedValue(undefined);
  sdk.releaseLease.mockClear();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME;
  else process.env.OURS_FLEET_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const calls: string[] = [];
  const deps: RoomCloseDeps = {
    inspectMember: vi.fn(async seat => {
      calls.push(`inspect:${seat.role_name}`);
      return { launchId: 'launch-1' };
    }),
    requestStop: vi.fn(async role => { calls.push(`stop:${role}`); }),
    waitForLivenessAbsent: vi.fn(async role => { calls.push(`absent:${role}`); }),
    secureArchive: vi.fn(async role => {
      calls.push(`archive:${role}`);
      return `/recovery/${role}-launch-1`;
    }),
    removeIdentity: vi.fn(async seat => { calls.push(`identity:${seat.role_name}`); }),
  };
  const cowork = {
    closeRoom: vi.fn(async (roomId: string) => { calls.push(`cowork:${roomId}`); }),
    deleteRoom: vi.fn(async (roomId: string) => { calls.push(`delete:${roomId}`); }),
  };
  return { calls, deps, cowork };
}

describe('deterministic managed room close', () => {
  it.each(['same-role', 'shared-identity'])('preserves a permanent agent despite a legacy room seat: %s', async mode => {
    const permanent = join(root, '.ours-fleet', 'agents', mode === 'same-role' ? 'member-1' : 'PersonalAssistant');
    mkdirSync(permanent, { recursive: true });
    writeFileSync(join(permanent, '.identity'), 'member-1\n');
    writeFileSync(join(permanent, '.session-id'), 'permanent-conversation\n');
    sdk.listIdentities.mockResolvedValue([{ id: agentId('member-1'), name: 'member-1', principalCid, address: agentId('member-1') + '@' + principalCid }]);
    const cowork = { closeRoom: vi.fn(async () => undefined) };
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork })).rejects.toThrow(/permanent agent/);
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
    expect(cowork.closeRoom).not.toHaveBeenCalled();
    expect(readFileSync(join(permanent, '.session-id'), 'utf8')).toBe('permanent-conversation\n');
    expect(getRoomRecord(ROOM_ID)!.member_seats[0].retirement).toBeUndefined();
  });

  it('retires appended members alongside the original roster',async()=>{
    const original=getRoomRecord(ROOM_ID)!.member_seats[0];
    updateMemberSeats(ROOM_ID,[original,{...original,role_name:'added-2',identity_cid:'cd'.repeat(32),slot:'extra'}],
      {name:'extra',version:1,description:'Added',content_hash:'hash',members:[{slot:'extra',role:'Developer',count:1,agent_template:'worker'}]});
    const f=fixture();const closed=await closeManagedRoom({roomId:ROOM_ID,cowork:f.cowork,deps:f.deps});
    expect(closed.state).toBe('closed');
    expect(f.calls).toContain('stop:member-1');expect(f.calls).toContain('stop:added-2');
    expect(f.calls.indexOf('identity:added-2')).toBeLessThan(f.calls.indexOf(`cowork:${ROOM_ID}`));
    expect(closed.member_seats.every(s=>s.retirement?.phase==='identity_absent')).toBe(true);
  });

  it.each([true, false])('does not trust an old retirement cursor for a replacement launch (live state=%s)', async live => {
    updateMemberSeats(ROOM_ID, [{ role_name: 'member-1', identity_cid: CID, slot: 'dev', cowork_role: 'Developer', seat_state: 'active',
      launch: { state: 'launched', attempt: 2, action_id: 'new-action', launch_id: 'new-launch', updated_at: '2026-08-24T00:00:00.000Z' },
      retirement: { phase: 'identity_absent', launch_id: 'old-launch', updated_at: '2026-08-24T00:00:00.000Z' } }]);
    if (live) mkdirSync(join(root, '.ours-fleet', 'tmp', 'member-1'), { recursive: true });
    const cowork = { closeRoom: vi.fn(async () => undefined) };
    if (live) {
      await expect(closeManagedRoom({ roomId: ROOM_ID, cowork })).rejects.toThrow(/replacement launch/);
      expect(cowork.closeRoom).not.toHaveBeenCalled();
    } else {
      expect((await closeManagedRoom({ roomId: ROOM_ID, cowork })).state).toBe('closed');
      expect(sdk.listIdentities).toHaveBeenCalledOnce();
    }
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
  });

  it('settles failed-before-state provisioning only after authoritative identity absence', async () => {
    updateMemberSeats(ROOM_ID, [{ role_name: 'member-1', slot: 'dev', cowork_role: 'Developer', seat_state: 'pending',
      launch: { state: 'failed', attempt: 2, action_id: 'failed-action', updated_at: '2026-08-24T00:00:00.000Z' } }]);
    const cowork = { closeRoom: vi.fn(async () => undefined) };
    const room = await closeManagedRoom({ roomId: ROOM_ID, cowork });
    expect(room.state).toBe('closed');
    expect(room.member_seats[0].retirement?.phase).toBe('identity_absent');
    expect(sdk.listIdentities).toHaveBeenCalledOnce();
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
  });

  it.each(['same-name', 'unavailable'])('refuses failed-before-state retirement when absence is not proven: %s', async mode => {
    // Without a recorded address only the name can show that the agent may still exist.
    updateMemberSeats(ROOM_ID, [{ role_name: 'member-1', ...(mode === 'unavailable' && { identity_cid: CID }), slot: 'dev', cowork_role: 'Developer', seat_state: 'pending',
      launch: { state: 'failed', attempt: 1, action_id: 'failed-action', updated_at: '2026-08-24T00:00:00.000Z' } }]);
    if (mode === 'unavailable') sdk.listIdentities.mockRejectedValue(new Error('daemon unavailable'));
    else sdk.listIdentities.mockResolvedValue([{ id: agentId('other'), name: 'member-1', principalCid: 'cd'.repeat(32), address: agentId('other') + '@' + 'cd'.repeat(32) }]);
    const cowork = { closeRoom: vi.fn(async () => undefined) };
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork })).rejects.toThrow(/absence|unavailable/);
    expect(cowork.closeRoom).not.toHaveBeenCalled();
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
    expect(getRoomRecord(ROOM_ID)!.member_seats[0].retirement).toBeUndefined();
  });

  it('checkpoints exact retirement before Cowork and terminal close', async () => {
    const f = fixture();
    const closed = await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(closed.state).toBe('closed');
    expect(f.calls).toEqual([
      'inspect:member-1', 'stop:member-1', 'absent:member-1',
      'archive:member-1', 'identity:member-1', `cowork:${ROOM_ID}`,
    ]);
    expect(closed.member_seats[0]).toMatchObject({
      seat_state: 'removed',
      retirement: {
        phase: 'identity_absent', launch_id: 'launch-1',
        archive_path: '/recovery/member-1-launch-1',
      },
    });
    expect(closed.close).toMatchObject({ phase: 'completed' });
  });

  it('removes an exact-CID never-launched identity without requiring launch proof', async () => {
    updateMemberSeats(ROOM_ID, [{
      role_name: 'member-1', identity_cid: CID, slot: 'dev',
      cowork_role: 'Developer', seat_state: 'pending',
      launch: { state: 'pending', attempt: 0, updated_at: '2026-08-24T00:00:00.000Z' },
    }]);
    sdk.listIdentities.mockResolvedValueOnce([{
      id: agentId('member-1'), name: 'member-1', principalCid, address: agentId('member-1') + '@' + principalCid, type: 'agent', temporary: true, temp: null, session: null,
    }]).mockResolvedValue([]);
    const cowork = { closeRoom: vi.fn(async () => undefined) };

    const closed = await closeManagedRoom({ roomId: ROOM_ID, cowork });

    expect(closed.member_seats[0]).toMatchObject({
      seat_state: 'removed',
      retirement: { phase: 'identity_absent', launch_id: 'never-launched' },
    });
    expect(sdk.removeIdentity).toHaveBeenCalledWith({ id: agentId('member-1') });
  });

  it('fails closed when a never-launched identity unexpectedly has Fleet temp state', async () => {
    updateMemberSeats(ROOM_ID, [{
      role_name: 'member-1', identity_cid: CID, slot: 'dev',
      cowork_role: 'Developer', seat_state: 'pending',
      launch: { state: 'pending', attempt: 0, updated_at: '2026-08-24T00:00:00.000Z' },
    }]);
    mkdirSync(join(root, '.ours-fleet', 'tmp', 'member-1'), { recursive: true });
    const cowork = { closeRoom: vi.fn(async () => undefined) };

    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork }))
      .rejects.toThrow(/unexpectedly has Fleet temp state/);
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
    expect(cowork.closeRoom).not.toHaveBeenCalled();
  });

  it('refuses never-launched cleanup by name alone', async () => {
    updateMemberSeats(ROOM_ID, [{
      role_name: 'member-1', slot: 'dev',
      cowork_role: 'Developer', seat_state: 'pending',
      launch: { state: 'pending', attempt: 0, updated_at: '2026-08-24T00:00:00.000Z' },
    }]);
    sdk.listIdentities.mockResolvedValue([{
      id: agentId('other'), name: 'member-1', principalCid: 'cd'.repeat(32), address: agentId('other') + '@' + 'cd'.repeat(32), type: 'agent', temporary: true, temp: null, session: null,
    }]);
    const cowork = { closeRoom: vi.fn(async () => undefined) };

    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork }))
      .rejects.toThrow(/absence is not proven/);
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
    expect(cowork.closeRoom).not.toHaveBeenCalled();
    expect(getRoomRecord(ROOM_ID)!.member_seats[0].retirement).toBeUndefined();
  });

  it('does not advance past an accepted stop until liveness is proven absent', async () => {
    const f = fixture();
    f.deps.waitForLivenessAbsent = vi.fn(async () => { throw new Error('still running'); });
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .rejects.toThrow('still running');
    const room = getRoomRecord(ROOM_ID)!;
    expect(room.state).toBe('closing');
    expect(room.member_seats[0].retirement?.phase).toBe('stop_requested');
    expect(room.close).toMatchObject({ phase: 'retire_members', error: 'still running' });
    expect(f.cowork.closeRoom).not.toHaveBeenCalled();
  });

  it('retries from the last durable member checkpoint without repeating retirement effects', async () => {
    const f = fixture();
    f.deps.removeIdentity = vi.fn()
      .mockRejectedValueOnce(new Error('identity lease still draining'))
      .mockImplementationOnce(async seat => { f.calls.push(`identity:${seat.role_name}`); });
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .rejects.toThrow('identity lease still draining');
    expect(getRoomRecord(ROOM_ID)!.member_seats[0].retirement?.phase).toBe('archive_secured');

    await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(f.deps.inspectMember).toHaveBeenCalledTimes(1);
    expect(f.deps.requestStop).toHaveBeenCalledTimes(1);
    expect(f.deps.waitForLivenessAbsent).toHaveBeenCalledTimes(1);
    expect(f.deps.secureArchive).toHaveBeenCalledTimes(1);
    expect(f.deps.removeIdentity).toHaveBeenCalledTimes(2);
    expect(f.cowork.closeRoom).toHaveBeenCalledTimes(1);
  });

  it('keeps closing after Cowork failure and retries only the idempotent Cowork boundary', async () => {
    const f = fixture();
    f.cowork.closeRoom
      .mockRejectedValueOnce(new Error('cowork unavailable'))
      .mockResolvedValueOnce(undefined);
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .rejects.toThrow('cowork unavailable');
    let room = getRoomRecord(ROOM_ID)!;
    expect(room.state).toBe('closing');
    expect(room.close?.phase).toBe('close_cowork');
    expect(room.member_seats[0].retirement?.phase).toBe('identity_absent');

    room = await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(room.state).toBe('closed');
    expect(f.deps.requestStop).toHaveBeenCalledTimes(1);
    expect(f.deps.removeIdentity).toHaveBeenCalledTimes(1);
    expect(f.cowork.closeRoom).toHaveBeenCalledTimes(2);
  });

  it('preserves first close failure across re-acceptance, progress, and a later failure', async () => {
    const f = fixture();
    f.deps.waitForLivenessAbsent = vi.fn()
      .mockRejectedValueOnce(new Error('first liveness failure'))
      .mockResolvedValueOnce(undefined);
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .rejects.toThrow('first liveness failure');
    const { acceptManagedRoomClose } = await import('../src/rooms-tasks/close.js');
    let room = await acceptManagedRoomClose(ROOM_ID);
    expect(room.close).toMatchObject({
      error: 'first liveness failure', first_failure: 'first liveness failure',
    });

    f.cowork.closeRoom.mockRejectedValueOnce(new Error('later Cowork failure'));
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .rejects.toThrow('later Cowork failure');
    room = getRoomRecord(ROOM_ID)!;
    expect(room.close).toMatchObject({
      phase: 'close_cowork',
      error: 'later Cowork failure',
      first_failure: 'first liveness failure',
    });
    expect(room.close?.first_recovery_hint).toContain('ours-fleet room delete');
  });

  it('serializes concurrent duplicate close calls and performs effects once', async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.deps.requestStop = vi.fn(async role => {
      f.calls.push(`stop:${role}`);
      entered();
      await gate;
    });
    const first = closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    await started;
    const duplicate = closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    release();
    const [one, two] = await Promise.all([first, duplicate]);
    expect(one.state).toBe('closed');
    expect(two.state).toBe('closed');
    expect(f.deps.requestStop).toHaveBeenCalledTimes(1);
    expect(f.deps.removeIdentity).toHaveBeenCalledTimes(1);
    expect(f.cowork.closeRoom).toHaveBeenCalledTimes(1);
  });

  it('completes retirement and leaves another agent that took the name of an absent member', async () => {
    const f = fixture();
    delete f.deps.removeIdentity;
    sdk.listIdentities.mockResolvedValue([{
      id: agentId('other'), name: 'member-1', principalCid, address: agentId('other') + '@' + principalCid, type: 'agent', temporary: true, temp: null, session: null,
    }]);
    const closed = await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(closed.member_seats[0].retirement?.phase).toBe('identity_absent');
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
  });

  it('removes a renamed member by its recorded address and leaves the agent that took its name', async () => {
    const f = fixture();
    delete f.deps.removeIdentity;
    const other = { id: agentId('other'), name: 'member-1', principalCid, address: agentId('other') + '@' + principalCid, type: 'agent' };
    sdk.listIdentities
      .mockResolvedValueOnce([other, { id: agentId('member-1'), name: 'renamed', principalCid, address: agentId('member-1') + '@' + principalCid.toUpperCase(), type: 'agent' }])
      .mockResolvedValue([other]);
    const closed = await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(closed.state).toBe('closed');
    expect(sdk.removeIdentity.mock.calls).toEqual([[{ id: agentId('member-1') }]]);
  });

  it('refuses to remove an identity by name alone', async () => {
    updateMemberSeats(ROOM_ID, [{ role_name: 'member-1', slot: 'dev', cowork_role: 'Developer', seat_state: 'active' }]);
    const f = fixture();
    delete f.deps.removeIdentity;
    sdk.listIdentities.mockResolvedValue([{ id: agentId('member-1'), name: 'member-1', principalCid, address: CID, type: 'agent' }]);
    await expect(closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps })).rejects.toThrow(/absence is not proven/);
    expect(sdk.removeIdentity).not.toHaveBeenCalled();
  });

  it('accepts NO_SUCH_IDENTITY only after the exact recorded CID was observed and absence confirmed', async () => {
    const f = fixture();
    delete f.deps.removeIdentity;
    sdk.listIdentities
      .mockResolvedValueOnce([{
        id: agentId('member-1'), name: 'member-1', principalCid, address: agentId('member-1') + '@' + principalCid, type: 'agent', temporary: true, temp: null, session: null,
      }])
      .mockResolvedValue([{ id: agentId('member-2'), name: 'member-2', principalCid, address: agentId('member-2') + '@' + principalCid, type: 'agent', temporary: true }]);
    sdk.removeIdentity.mockRejectedValue(
      Object.assign(new Error('gone concurrently'), { name: 'OursError', code: 'NO_SUCH_IDENTITY' }),
    );

    const closed = await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(closed.state).toBe('closed');
    expect(sdk.removeIdentity).toHaveBeenCalledWith({ id: agentId('member-1') });
    expect(sdk.listIdentities).toHaveBeenCalledTimes(3);
  });

  it('deletes Cowork retained state and the Fleet live record after close', async () => {
    const f = fixture();
    await expect(deleteManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .resolves.toEqual({ room_id: ROOM_ID, deleted: true });
    expect(f.calls.at(-2)).toBe(`cowork:${ROOM_ID}`);
    expect(f.calls.at(-1)).toBe(`delete:${ROOM_ID}`);
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
  });

  it('leaves a legacy closed record available for a direct delete retry', async () => {
    const f = fixture();
    await closeManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    f.cowork.deleteRoom.mockRejectedValueOnce(new Error('delete failed'));
    await expect(deleteManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps }))
      .rejects.toThrow('delete failed');
    expect(getRoomRecord(ROOM_ID)).toMatchObject({
      state: 'closed', close: { error: 'delete failed' },
    });

    await deleteManagedRoom({ roomId: ROOM_ID, cowork: f.cowork, deps: f.deps });
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
    expect(f.cowork.closeRoom).toHaveBeenCalledTimes(1);
    expect(f.cowork.deleteRoom).toHaveBeenCalledTimes(2);
  });
});
