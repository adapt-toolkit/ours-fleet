import { MemberNotStarted, type MemberReview } from './member-review.js';
import type { SpawnOpts } from '../spawn.js';
import { canonicalJson } from '../canonical-json.js';
import { PreLaunchRefusal, requireManualLaunch } from '../application/team-authority.js';
import { FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV } from '../fleet-proxy.js';
import { readLaunchSnapshot } from './launch-snapshot.js';
import { getTask } from './task-state.js';
import { getRoomRecord } from './room-state.js';
import { sha256Text } from './member-startup.js';
import { storedRoomLaunchPolicy, type TemplateSnapshot } from './types.js';

export type ReviewedLaunch = (options: SpawnOpts) => Promise<string>;

export function reviewedAddition(
  input: MemberReview & {
    taskId: string;
    roomId: string;
    configPath?: string;
    binPath: string;
    template: TemplateSnapshot;
  },
): ReviewedLaunch {
  const [slot] = input.template.members;
  if (input.template.members.length !== 1 || slot.count !== 1 || !slot.launch_definition_id)
    throw Error('A sealed single member selection is required.');
  return reviewedSeat({
    ...input,
    mode: 'append',
    index: 0,
    attempt: 1,
    surface: 'web',
    original: getRoomRecord(input.roomId)!,
  });
}

// Both manual paths consume exactly one recorded launch intent. Initial seats
// belong to a provisioning room; additions must belong to an active task.
export function reviewedSeat(
  input: MemberReview & {
    mode: 'primary' | 'append';
    legacyDefinition?: import('../config.js').AgentTemplateDefinition;
    index: number;
    attempt: number;
    original: import('./types.js').RoomOrchestrationRecord;
    surface: 'cli' | 'web';
    taskId?: string;
    roomId: string;
    configPath?: string;
    binPath: string;
    template: TemplateSnapshot;
  },
): ReviewedLaunch {
  const { taskId, roomId, roleId, binPath, configPath, guard, original } = input;
  const primary = input.mode === 'primary';
  const { template, preview } = structuredClone({
    template: input.template,
    preview: input.preview,
  });
  const slot = template.members[input.index];
  const snapshot = template.launch_snapshot_hash;
  if (!slot) throw Error('A reviewed member selection is required.');
  const definition = snapshot
    ? readLaunchSnapshot(snapshot)[slot.launch_definition_id ?? slot.agent_template]
    : primary && !slot.launch_definition_id
      ? structuredClone(input.legacyDefinition)
      : undefined;
  if (!definition || sha256Text(canonicalJson(definition)) !== slot.agent_template_hash)
    throw Error('The sealed member definition changed.');
  if (original.workspace) definition.cwd = original.workspace.path;
  const fingerprint = sha256Text(canonicalJson(definition));
  let used = false;
  return async (supplied) => {
    if (used) throw Error('This member launch was already requested.');
    used = true;
    const { creationActionId, roomMemberStartup: startup } = structuredClone(supplied);
    if (
      !creationActionId ||
      !startup ||
      supplied.callerRole ||
      supplied.name !== roleId ||
      supplied.identity !== roleId ||
      supplied.configPath !== configPath ||
      !supplied.agentDefinition ||
      sha256Text(canonicalJson(supplied.agentDefinition)) !== fingerprint
    )
      throw Error('Member launch does not match the reviewed role.');
    const reserved = JSON.stringify(getRoomRecord(roomId));
    const current = () => {
      requireManualLaunch(
        !!process.env[FLEET_PROXY_STATE_DIR_ENV] || !!process.env[FLEET_PROXY_CALLER_ENV],
      );
      guard();
      const task = taskId ? getTask(taskId) : undefined,
        room = getRoomRecord(roomId);
      const seat = room?.member_seats.find((s) => s.role_name === roleId);
      const launch = seat?.launch;
      if (
        JSON.stringify(room) !== reserved ||
        (!task && !primary) ||
        (task &&
          (task.assistant_intent ||
            task.layout ||
            task.room_id !== roomId ||
            task.deletion ||
            task.terminal_intent ||
            room?.room_identity_cid !== task.room_identity_cid ||
            (primary
              ? task.state !== 'provisioning'
              : !['active', 'review'].includes(task.state)))) ||
        room?.state !== (primary ? 'provisioning' : 'active') ||
        room.created_at !== original.created_at ||
        room.close ||
        room.task_id !== taskId ||
        room.room_identity_cid !== original.room_identity_cid ||
        (room.owner_seat_cid ?? null) !== startup.owner_seat_cid ||
        storedRoomLaunchPolicy(room.room_policy).anonymous !== startup.anonymous ||
        JSON.stringify(room.workspace) !== JSON.stringify(original.workspace) ||
        (primary
          ? !room.template_snapshot ||
            canonicalJson(room.template_snapshot) !== canonicalJson(template)
          : !room.additional_member_templates?.some(
              (t) => canonicalJson(t) === canonicalJson(template),
            )) ||
        !seat ||
        seat.retirement ||
        seat.slot !== slot.slot ||
        seat.cowork_role !== slot.role ||
        seat.invite_id !== startup.invite_id ||
        seat.seat_state !== 'pending' ||
        startup.task_id !== taskId ||
        startup.room_id !== roomId ||
        startup.room_identity_cid !== room.room_identity_cid ||
        startup.role !== slot.role ||
        startup.identity_name !== roleId ||
        launch?.state !== 'intent' ||
        launch.attempt !== input.attempt ||
        launch.action_id !== creationActionId ||
        launch.agent_fingerprint !== fingerprint ||
        launch.agent_template !== slot.agent_template ||
        launch.agent_template_hash !== slot.agent_template_hash ||
        launch.mission_sha256 !== sha256Text(startup.task)
      )
        throw Error('The approved task, room or seat changed before launch.');
    };
    const { createReviewedRoomMember } = await import('../application/role-creation-service.js');
    let refusal: PreLaunchRefusal | undefined;
    try {
      return await createReviewedRoomMember(
        {
          name: roleId,
          identity: roleId,
          temp: true,
          configPath,
          creationActionId,
          roomMemberStartup: startup,
          agentDefinition: definition,
          surface: input.surface,
          loopSource: slot.loop_source,
          ...(slot.loop_source === 'cli' && !definition.loops ? { noLoops: true } : {}),
        },
        binPath,
        preview,
        current,
        (cause) => {
          throw (refusal = new PreLaunchRefusal(cause));
        },
      );
    } catch (error) {
      if (refusal && error === refusal)
        throw new MemberNotStarted(refusal.cause, input.assertReservation);
      throw error;
    }
  };
}
