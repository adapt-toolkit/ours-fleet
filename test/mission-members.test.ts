/** Adding, checking, replacing and removing mission participants, as the Assistant and the App do it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentId } from './fixtures/agent-id.mjs';
import { memberTickets, missionFixture } from './mission-fixture.js';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { layoutRunPath } from '../src/rooms-tasks/layout-service.js';
import { stateRoot } from '../src/paths.js';

const principal = 'a'.repeat(64);
let root: string, f: Awaited<ReturnType<typeof missionFixture>>;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mission-members-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  f = await missionFixture(root);
});
afterEach(async () => {
  await f.server.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const flat = { harness: 'claude-code', session: 'acp', model: 'opus', effort: 'high' };
const critic = { slot: 'critic', role: 'Reviewer', agentTemplate: 'Agent', brain: { ref: 'test' } };
async function mission() {
  const { task_id: id, key } = (await f.call('POST', '/api/v1/tasks', { title: 'Members' })).body.task;
  const invoke = await memberTickets(f.app);
  const settled = async (requestId: string) => {
    await expect.poll(async () => (await invoke(key, 'member.get', { requestId })).state).not.toBe('running');
    return invoke(key, 'member.get', { requestId });
  };
  const add = async (requestId: string, params: Record<string, unknown> = critic) => {
    const accepted = await invoke(key, 'member.add', params, requestId);
    return accepted.state === 'running' ? settled(requestId) : accepted;
  };
  const room = () => [...f.rooms.values()][0];
  return { id, key, invoke, add, settled, room, run: () => JSON.parse(readFileSync(layoutRunPath('task-' + id), 'utf8')) };
}

describe('fleet_owner requests that cannot be accepted', () => {
  it('rejects a flat brain by name, proves nothing started, and lets a corrected request through', async () => {
    const m = await mission();
    const wrong = { ...critic, brain: flat };
    const refused = await m.invoke(m.key, 'member.add', wrong, 'msn1-add-critic-1');
    expect(refused).toMatchObject({ state: 'rejected', code: 'invalid_request', reason: 'invalid_field', field: 'brain' });
    expect(refused.message).toMatch(/inside brain\.inline/);
    expect(await m.invoke(m.key, 'member.preview', wrong)).toMatchObject({ state: 'rejected', field: 'brain', message: refused.message });
    // The same ID reports that refusal, not an unknown outcome.
    expect(await m.invoke(m.key, 'member.get', { requestId: 'msn1-add-critic-1' }))
      .toMatchObject({ state: 'rejected', field: 'brain', message: refused.message });
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
    expect(existsSync(join(stateRoot(), 'member-additions', m.id, String(refused.receipt) + '.json'))).toBe(false);
    expect((await m.add('msn1-add-critic-2')).state).toBe('succeeded');
  });

  it.each([
    [{ slot: 'has space' }, 'slot'],
    [{ slot: undefined }, 'slot'],
    [{ role: '' }, 'role'],
    [{ agentTemplate: 7 }, 'agentTemplate'],
    [{ brain: { inline: { model: 'opus' } } }, 'brain.inline.harness'],
    [{ brain: { inline: { ...flat, effort: 3 } } }, 'brain.inline.effort'],
    [{ brain: { inline: { ...flat, private_key: 'x' } } }, 'brain.inline'],
    [{ brain: { ref: 'test', inline: flat } }, 'brain'],
    [{ agent_template: 'Agent' }, 'agent_template'],
  ])('names the invalid field in %j', async (change, field) => {
    const m = await mission();
    for (const action of ['member.preview', 'member.add'] as const) {
      const result = await m.invoke(m.key, action, { ...critic, ...change }, 'invalid-' + action);
      expect(result).toMatchObject({ state: 'rejected', code: 'invalid_request', field });
      expect(result.message).toBeTruthy();
    }
    expect(f.supervisor.spawn).not.toHaveBeenCalled();
  });

  it('gives the App the same field and leaves its request ID unused', async () => {
    const m = await mission();
    const answer = await f.call('POST', `/api/v1/tasks/${m.id}/members`, { ...critic, brain: flat, requestId: 'app-request-1' });
    expect(answer).toMatchObject({ status: 409, body: { accepted: false, error: { code: 'member_not_accepted', field: 'brain' } } });
    expect((await f.call('POST', `/api/v1/tasks/${m.id}/members`, { ...critic, requestId: 'app-request-1' })).status).toBe(202);
    await expect.poll(async () => (await f.app.memberRequest(m.id, 'app-request-1'))?.state).toBe('succeeded');
  });

  it('explains a used slot', async () => {
    const m = await mission();
    await m.add('first-critic');
    expect(await m.invoke(m.key, 'member.add', critic, 'second-critic')).toMatchObject({ state: 'rejected', reason: 'slot_taken' });
  });
});

describe('member.get', () => {
  it('reads an addition by the ID its caller chose, by receipt, and only on its own mission', async () => {
    const m = await mission();
    const accepted = await m.invoke(m.key, 'member.add', critic, 'msn1-add-critic-astra-2');
    expect(accepted.state).toBe('running');
    const done = await m.settled('msn1-add-critic-astra-2');
    expect(done).toMatchObject({ state: 'succeeded', roleId: accepted.roleId, taskId: m.id });
    expect(await m.invoke(m.key, 'member.get', { requestId: accepted.receipt })).toEqual(done);
    const other = (await f.call('POST', '/api/v1/tasks', { title: 'Other' })).body.task;
    for (const [target, requestId] of [[other.key, 'msn1-add-critic-astra-2'], [m.key, 'never-sent-1']])
      expect(await m.invoke(target, 'member.get', { requestId })).toMatchObject({ state: 'rejected', code: 'resource_not_found' });
  });
});

describe('member.remove', () => {
  it('stops an agent the mission created, frees its seat and keeps its record', async () => {
    const m = await mission();
    const { roleId } = await m.add('add-critic-1');
    const removed = await m.invoke(m.key, 'member.remove', { member: roleId }, 'remove-critic-1');
    expect(removed).toMatchObject({ state: 'succeeded', outcome: 'retired', roleId, taskId: m.id });
    expect(f.running.size).toBe(0);
    expect(m.room().seats.filter(seat => seat.seat_state === 'active')).toHaveLength(1); // the Owner
    expect(m.run().participants.critic).toMatchObject({ retired: true, instance: { agent: roleId } });
    const rooms = await m.invoke(m.key, 'task.rooms', {});
    expect(rooms).toMatchObject({ rooms: [{ members: [] }], participants: [{ key: 'critic', retired: true, removed: true }] });
    expect(await m.invoke(m.key, 'member.get', { requestId: 'remove-critic-1' })).toMatchObject({ state: 'succeeded', outcome: 'retired' });
    // A lost reply repeats the answer. A new request says it is already gone.
    expect(await m.invoke(m.key, 'member.remove', { member: roleId }, 'remove-critic-1')).toMatchObject({ state: 'succeeded' });
    expect(await m.invoke(m.key, 'member.remove', { member: 'critic' }, 'remove-critic-2'))
      .toMatchObject({ state: 'rejected', reason: 'member_already_removed' });
    expect(f.supervisor.retire).toHaveBeenCalledOnce();
    // The mission stays usable, and closing it does not touch the retired agent again.
    expect(await f.layouts.readiness(f.app.getTask(m.id).task)).toBeUndefined();
    expect((await m.add('add-critic-2', { ...critic, slot: 'critic-2' })).state).toBe('succeeded');
    expect(f.app.taskProvisioningOutcome(m.id).members).toEqual({ expected: 1, active: 1, launched: 1 });
    await f.app.cancelTask({ actor: { kind: 'local_control', surface: 'web' }, taskId: m.id });
    await f.app.runTaskLayoutOperation({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId: m.id, operation: 'close' });
    expect(f.supervisor.retire).toHaveBeenCalledTimes(2);
  });

  it('reports an unfinished stop truthfully and finishes it when repeated', async () => {
    const m = await mission();
    const { roleId } = await m.add('add-critic-1');
    vi.mocked(f.supervisor.retire).mockRejectedValueOnce(Error('/private/path did not stop'));
    const partial = await m.invoke(m.key, 'member.remove', { member: 'critic' }, 'remove-critic-1');
    expect(partial).toMatchObject({ state: 'attention', roleId });
    expect(partial.message).toMatch(/Remove it again/);
    expect(JSON.stringify(partial)).not.toContain('/private/path');
    expect(f.app.taskLayout(m.id).participants).toEqual([expect.objectContaining({ key: 'critic', removed: true, removing: true })]);
    expect(f.running.size).toBe(1);
    // An unfinished removal must not block another agent.
    expect((await m.add('add-critic-2', { ...critic, slot: 'critic-2' })).state).toBe('succeeded');
    expect(await m.invoke(m.key, 'member.remove', { member: 'critic' }, 'remove-critic-2')).toMatchObject({ state: 'succeeded' });
    expect(f.running.size).toBe(1);
    expect(f.cowork.removeParticipant).toHaveBeenCalledOnce();
  });

  it.each([true, false])('trusts the room after a lost seat-removal reply (seat gone=%s)', async gone => {
    const m = await mission();
    await m.add('add-critic-1');
    const remove = vi.mocked(f.cowork.removeParticipant!).getMockImplementation()!;
    vi.mocked(f.cowork.removeParticipant!).mockImplementationOnce(async (...args) => {
      if (gone) await remove(...args);
      throw Error('reply lost');
    });
    const result = await m.invoke(m.key, 'member.remove', { member: 'critic' }, 'remove-critic-1');
    expect(result.state).toBe(gone ? 'succeeded' : 'attention');
    expect(f.supervisor.retire).toHaveBeenCalledTimes(gone ? 1 : 0); // never stopped while still seated
  });

  it('refuses a name that matches two participants, for removal and replacement', async () => {
    const m = await mission();
    const first = await m.add('add-one', { ...critic, slot: `${m.key}-Reviewer-2` });
    const second = await m.add('add-two', { ...critic, slot: 'second' });
    expect(second.roleId).toBe(`${m.key}-Reviewer-2`);
    expect(await m.invoke(m.key, 'member.remove', { member: second.roleId }, 'remove-1')).toMatchObject({ state: 'rejected', reason: 'member_ambiguous' });
    expect(await m.add('replace-1', { ...critic, slot: 'third', replaces: second.roleId })).toMatchObject({ state: 'rejected', reason: 'member_ambiguous' });
    expect(f.running.size).toBe(2);
    expect(await m.invoke(m.key, 'member.remove', { member: 'second' }, 'remove-2')).toMatchObject({ state: 'succeeded', roleId: second.roleId });
    expect([...f.running.values()].map(i => i.agent)).toEqual([first.roleId]);
  });

  it('changes nothing for an unknown participant, a missing name or an inactive mission', async () => {
    const m = await mission();
    await m.add('add-critic-1');
    expect(await m.invoke(m.key, 'member.remove', { member: 'someone' }, 'remove-1')).toMatchObject({ state: 'rejected', reason: 'member_not_found' });
    expect(await m.invoke(m.key, 'member.remove', {}, 'remove-2')).toMatchObject({ state: 'rejected', field: 'member' });
    await f.app.cancelTask({ actor: { kind: 'local_control', surface: 'web' }, taskId: m.id });
    expect(await m.invoke(m.key, 'member.remove', { member: 'critic' }, 'remove-3')).toMatchObject({ state: 'rejected', reason: 'mission_inactive' });
    expect(f.supervisor.retire).not.toHaveBeenCalled();
  });

  it('detaches an attached permanent agent without stopping it', async () => {
    const cid = `${agentId('Researcher')}@${principal}`, roomCid = `${agentId('room')}@${principal}`;
    vi.mocked(f.cowork.createRoom).mockImplementationOnce(async () => {
      f.rooms.set('room-p', { cid: roomCid, seats: [], state: 'active' });
      return { room_id: 'room-p', identity_cid: roomCid, identity_name: 'room-p' };
    });
    Object.assign(f.cowork, { admitLocal: vi.fn(async (id: string, o: { identity: string; role: string }) => {
      f.rooms.get(id)!.seats.push({ identity_cid: o.identity, role: o.role, seat_state: 'active' });
      return { seat_cid: o.identity, seat_state: 'active' };
    }) });
    const m = await mission();
    const app = new TaskRoomApplicationService(f.config, { taskLayouts: f.layouts, cowork: () => f.cowork });
    const lookup = async () => ({ roleId: 'Researcher', name: 'Researcher', cid });
    expect(await app.sessionMissions(lookup).attach({ requestId: 'attach-researcher', roleId: 'Researcher', taskId: m.id }))
      .toMatchObject({ state: 'succeeded' });
    const invoke = await memberTickets(app, { query: { list: async () => [{ role: { id: 'Researcher' }, status: { identityCid: cid } }] } });
    expect(await invoke(m.key, 'task.rooms', {})).toMatchObject({ attached: [{ agent: 'Researcher', state: 'attached' }] });
    vi.mocked(f.cowork.removeParticipant!).mockRejectedValueOnce(Error('/private/path diagnostic'));
    const failed = await invoke(m.key, 'member.remove', { member: 'Researcher' }, 'remove-researcher-0');
    expect(failed).toMatchObject({ state: 'failed', reason: 'not_detached' });
    expect(failed).not.toHaveProperty('outcome');
    expect(JSON.stringify(failed)).not.toContain('/private/path');
    expect(await invoke(m.key, 'member.remove', { member: 'Researcher' }, 'remove-researcher'))
      .toMatchObject({ state: 'succeeded', outcome: 'detached', roleId: 'Researcher' });
    expect(await invoke(m.key, 'member.get', { requestId: 'remove-researcher' })).toMatchObject({ state: 'succeeded', outcome: 'detached' });
    // Repeating a finished detach outside the journal returns the same answer.
    const direct = { requestId: 'direct-detach-1', member: 'Researcher' };
    await app.sessionMissions(lookup).attach({ requestId: 'attach-again-1', roleId: 'Researcher', taskId: m.id });
    const left = await app.removeMember(m.id, direct, lookup);
    expect(left).toMatchObject({ state: 'succeeded', outcome: 'detached' });
    expect(await app.removeMember(m.id, direct, lookup)).toEqual(left);
    expect(f.supervisor.retire).not.toHaveBeenCalled();
    expect(m.room().seats.find(seat => seat.identity_cid === cid)!.seat_state).toBe('removed');
  });

  it('points agent.stop and session.hide on a mission agent to member.remove', async () => {
    const m = await mission();
    const invoke = await memberTickets(f.app, { query: { list: async () => [{ role: { id: 'MSN-1-Critic', missionOwned: true }, status: {} }] } });
    for (const action of ['agent.stop', 'session.hide'] as const) {
      const result = await invoke('MSN-1-Critic', action, {}, 'stop-' + action);
      expect(result).toMatchObject({ state: 'rejected', reason: 'mission_member' });
      expect(result.message).toContain('member.remove');
    }
    expect(m.id).toBeTruthy();
  });
});

describe('member.add with replaces', () => {
  it('removes the previous agent only after the new one joined', async () => {
    const m = await mission();
    const first = await m.add('add-critic-1');
    const assign = vi.mocked(f.supervisor.assign);
    assign.mockImplementationOnce(async () => { expect(f.supervisor.retire).not.toHaveBeenCalled(); });
    const next = await m.add('replace-critic', { ...critic, slot: 'critic-2', replaces: first.roleId });
    expect(next).toMatchObject({ state: 'succeeded', replaces: first.roleId });
    expect(f.app.taskLayout(m.id).rooms[0].members).toEqual(['critic-2']);
    expect([...f.running.values()].map(i => i.agent)).toEqual([next.roleId]);
  });

  it('keeps the previous agent when the new one cannot start, and says when only the removal failed', async () => {
    const m = await mission();
    await m.add('add-critic-1');
    expect(await m.add('replace-nobody', { ...critic, slot: 'critic-2', replaces: 'nobody' })).toMatchObject({ state: 'rejected', reason: 'member_not_found' });
    vi.mocked(f.supervisor.retire).mockRejectedValueOnce(Error('stuck'));
    const partial = await m.add('replace-critic', { ...critic, slot: 'critic-3', replaces: 'critic' });
    expect(partial).toMatchObject({ state: 'attention', reason: 'previous_not_removed' });
    vi.mocked(f.supervisor.spawn).mockRejectedValueOnce(Error('lost'));
    expect((await m.add('replace-again', { ...critic, slot: 'critic-4', replaces: 'critic-3' })).state).toBe('attention');
    expect(f.app.taskLayout(m.id).rooms[0].members).toContain('critic-3');
  });
});

it('serves removal to the App with a readable receipt', async () => {
  const m = await mission();
  const { roleId } = await m.add('add-critic-1');
  const url = `/api/v1/tasks/${m.id}`;
  expect((await f.call('DELETE', `${url}/members/${roleId}`, {})).status).toBe(409);
  const removed = await f.call('DELETE', `${url}/members/${roleId}`, { requestId: 'app-remove-1' });
  expect(removed).toMatchObject({ status: 200, body: { state: 'succeeded', outcome: 'retired', roleId } });
  expect((await f.call('GET', `${url}/member-removals/app-remove-1`)).body).toEqual(removed.body);
  expect((await f.call('GET', `${url}/member-removals/unknown-request`)).status).toBe(404);
  // One ID never covers two operations.
  await f.call('POST', `${url}/members`, { ...critic, slot: 'critic-2', requestId: 'shared-request' });
  await expect.poll(async () => (await f.app.memberRequest(m.id, 'shared-request'))?.state).toBe('succeeded');
  expect((await f.call('DELETE', `${url}/members/critic-2`, { requestId: 'shared-request' })).status).toBe(409);
  expect((await f.call('POST', `${url}/members`, { ...critic, slot: 'critic-3', requestId: 'app-remove-1' })).status).toBe(409);
  expect(f.running.size).toBe(1);
  expect((await f.call('DELETE', `${url}/members/nobody`, { requestId: 'app-remove-2' })).body)
    .toMatchObject({ accepted: false, error: { reason: 'member_not_found' } });
});
