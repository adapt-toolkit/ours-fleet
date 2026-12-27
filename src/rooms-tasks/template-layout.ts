import type { TaskRecord } from './types.js';
import { layoutDefinitionHash, type RoomLayoutDefinition } from './layout-config.js';
import { readLaunchSnapshot } from './launch-snapshot.js';
import { EMPTY_TASK_LAYOUT, EMPTY_TASK_ROOM } from './empty-layout.js';

export const TEMPLATE_TASK_LAYOUT = 'builtin-template';
type Plan = NonNullable<TaskRecord['execution_plan']>;

/** Only a sealed, single-room task can use this adapter. A saved layout
 * with the same display name never becomes eligible for manual additions. */
export function templateMission(task: TaskRecord) {
  return task.layout?.name === TEMPLATE_TASK_LAYOUT && !!task.execution_plan && !task.assistant_intent;
}

export function supportsMissionAdditions(task: TaskRecord) {
  if (task.assistant_intent || task.assistant_team)
    return !!(task.assistant_intent && task.assistant_team && task.layout?.run_id === 'task-' + task.task_id);
  return task.layout?.name === EMPTY_TASK_LAYOUT || templateMission(task);
}

export function missionRoomKey(task: TaskRecord) {
  return task.assistant_team ? 'task' : EMPTY_TASK_ROOM;
}

type TemplateInput = Pick<Plan, 'snapshot' | 'room_policy'>;
export function templateLayout(plan: TemplateInput) {
  return { name: TEMPLATE_TASK_LAYOUT, definition_hash: layoutDefinitionHash(templateSource(plan)) };
}

export function templateSource(plan: TemplateInput): RoomLayoutDefinition {
  const { snapshot } = plan;
  const participants: RoomLayoutDefinition['participants'] = {};
  const roles: Record<string, string> = {};
  for (const [index, member] of snapshot.members.entries()) {
    if (!member.launch_definition_id || !Number.isSafeInteger(member.count) || member.count < 1)
      throw Error('Invalid template slot in the saved mission plan.');
    for (let seat = 1; seat <= member.count; seat++) {
      // Numeric coordinates avoid collisions between a repeated slot and a
      // different slot with a suffix. Room roles keep their original names.
      const key = `seat-${index + 1}-${seat}`;
      participants[key] = { agent_template: member.launch_definition_id };
      roles[key] = member.role;
    }
  }
  return { version: 1, participants, rooms: { [EMPTY_TASK_ROOM]: {
    goal: 'Work on the mission', roles, members: Object.keys(participants),
    ...(snapshot.contract ? { contract: snapshot.contract } : {}),
    anonymous: plan.room_policy?.anonymous ?? false,
    quiet_membership: snapshot.room?.quiet_membership ?? true,
  } } };
}

export function templateRun(task: TaskRecord) {
  const plan = task.execution_plan!;
  const hash = plan.snapshot.launch_snapshot_hash;
  if (!hash) throw Error('Mission launch snapshot is missing.');
  const templates = readLaunchSnapshot(hash);
  const roleLabels: Record<string, string> = {};
  for (const member of plan.snapshot.members)
    if (member.role_label) roleLabels[member.launch_definition_id!] = member.role_label;
  return { source: templateSource(plan), templates, roleLabels };
}
