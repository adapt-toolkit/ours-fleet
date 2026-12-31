import type { WebServices } from './server.js';
import { EMPTY_TASK_LAYOUT } from '../rooms-tasks/empty-layout.js';
import { FleetError } from '../application/errors.js';
type Rooms = NonNullable<WebServices['taskRooms']>;
type AgentActor = Extract<import('../application/task-room-service.js').TaskRoomActor, { kind: 'agent' }>;
type MissionSurface = 'web' | 'mcp' | AgentActor;
const missionActor = (surface: MissionSurface) =>
  typeof surface === 'string' ? { kind: 'local_control' as const, surface } : surface;
export function createMission(api: Rooms, body: Record<string, unknown>, key: unknown, surface: MissionSurface) {
  if (typeof body?.title !== 'string' || !body.title)
    throw new FleetError('invalid_request', 'title is required');
  // Omission selects a real built-in layout, never a legacy no-room task.
  if (body.layout !== undefined && (typeof body.layout !== 'string' || !body.layout))
    throw new FleetError(
      'invalid_request',
      'layout must be a non-empty room layout name, or omitted for the empty layout',
    );
  if (body.template !== undefined || body.noRoom !== undefined)
    throw new FleetError(
      'invalid_request',
      'tasks use room layouts; template and noRoom are not accepted',
    );
  return api.createTask({
    actor: missionActor(surface),
    title: body.title as string,
    brief: typeof body.brief === 'string' ? body.brief : undefined,
    backlog: body.backlog === true,
    list: typeof body.list === 'string' ? body.list : undefined,
    layout: body.layout === undefined ? EMPTY_TASK_LAYOUT : (body.layout as string),
    deferLayoutStart: true,
    idempotencyKey: typeof key === 'string' ? key : undefined,
    origin: typeof surface === 'string' ? { type: surface }
      : { type: 'mcp', agent: surface.role, identity_cid: surface.cid },
  });
}
export async function transitionTask(
  api: Rooms,
  taskId: string,
  action: 'start' | 'block' | 'unblock' | 'review' | 'finish' | 'cancel',
  body: { reason?: string },
  surface: MissionSurface,
  pendingResponse: () => void,
  markChanged?: () => void,
) {
  const input = { actor: missionActor(surface), taskId };
  switch (action) {
    case 'start': {
      // A task's layout can be chosen or changed but never removed, so this check cannot go stale.
      if (!api.getTask(taskId).task.layout)
        throw new FleetError('conflict', 'choose a room layout for this task before starting it');
      const task = await api.startTask({ ...input, deferLayoutStart: true });
      markChanged?.();
      const provisioning = await api.launchTaskProvisioning(taskId);
      if (provisioning.kind !== 'ready') pendingResponse();
      return { task, provisioning };
    }
    case 'block':
      if (typeof body.reason !== 'string' || !body.reason.trim())
        throw new FleetError('invalid_request', 'reason is required');
      return { task: api.blockTask({ ...input, reason: body.reason }) };
    case 'unblock':
      return { task: api.unblockTask(input) };
    case 'review':
      return { task: api.reviewTask(input) };
    case 'finish':
    case 'cancel': {
      const plan = action === 'finish' ? await api.finishTask(input) : await api.cancelTask(input);
      markChanged?.();
      const task = plan.settlementRequired ? await api.launchTaskSettlement(taskId) : plan.task;
      const pending = task.terminal_intent?.status === 'pending';
      if (pending) pendingResponse();
      return { task, pending };
    }
  }
}
