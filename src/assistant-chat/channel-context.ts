import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { managedMemberEnvironment, memberKey, readMember } from '../supervisor/catalog.js';
import { taskOwnership } from '../task-supervision.js';
import { channelOwnerAddress, profileContext } from './agent-scope.js';
import { digest } from './store.js';

// Reading correspondence does not enroll a mission member in personal chat.
// Resolve the same unique catalog entry at enumeration, read and send time.
export function channelContext(id: string, cache?: Parameters<typeof profileContext>[1]) {
  const member = readMember(memberKey(id, 'task'));
  if (!member) return profileContext(id, cache);
  if (
    member.retiring ||
    member.desired !== 'running' ||
    !member.generation ||
    readMember(memberKey(id, 'permanent'))
  )
    return;
  const proof = taskOwnership(id, managedMemberEnvironment(member));
  if (!proof || !proof.state?.cid) return;
  const { role, supervisor, task, state } = proof;
  if (
    supervisor.launchId !== member.launchId ||
    !isDeepStrictEqual(supervisor.taskOwner, member.taskOwner) ||
    !['READY', 'SERVING'].includes(state.phase) ||
    !Number.isSafeInteger(state.generation) ||
    state.generation < 1 ||
    !state.cid ||
    !OURS_ADDRESS.test(state.cid) ||
    state.cid.slice(0, state.cid.lastIndexOf('@')) !== role.identity
  )
    return;

  const startup = role.roomMemberStartup;
  if (
    startup
      ? !state.room ||
        state.room.id !== startup.room_id ||
        state.room.cid !== startup.room_identity_cid ||
        state.room.agentCid !== state.cid ||
        state.room.seat !== startup.invite_id ||
        state.room.action !== startup.invite_id
      : state.room || state.admissionIntent
  )
    return;
  const bridge = JSON.parse(
    readFileSync(join(member.dir, '.ours-bridge', 'descriptor.json'), 'utf8'),
  );
  const cid = canonicalAddress(state.cid);
  if (
    bridge.role !== id ||
    bridge.identity !== role.identity ||
    bridge.generation !== state.generation ||
    !bridge.capability ||
    typeof bridge.capability !== 'string' ||
    typeof bridge.cid !== 'string' ||
    canonicalAddress(bridge.cid) !== cid
  )
    return;
  const mission = [task.key, task.title].filter(Boolean).join(' · ').slice(0, 160) || task.task_id;
  return {
    member,
    role,
    owner: { role: id, cid, instance: state.instance },
    mission,
    ownerAddress: channelOwnerAddress(member, cache),
    online: true,
    generation: state.generation,
    revision: digest([
      member.incarnation,
      member.generation,
      member.taskOwner,
      member.launchId,
      state.daemon,
      state.instance,
      state.action,
      cid,
      state.generation,
      mission,
    ]),
  };
}
