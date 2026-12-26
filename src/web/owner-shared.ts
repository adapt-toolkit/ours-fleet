import type { WebServices } from './server.js';
import { EMPTY_TASK_LAYOUT } from '../rooms-tasks/empty-layout.js';
import type { CreateRoleSessionRequest } from '../application/role-creation-service.js';
import { FleetError } from '../application/errors.js';
import { harnessCapabilities, validateBrainChoice } from '../application/harness-capabilities.js';
type Rooms = NonNullable<WebServices['taskRooms']>;
export function brainChecks(services: WebServices) {
  // A new agent's own harness/model/effort must be one its adapter supports; saved Brains are used as they are.
  const checkBrainChoice = async (brain: object | undefined) => {
    if (!brain || typeof brain !== 'object') return;
    const value = brain as Record<string, unknown>;
    const check = validateBrainChoice(
      await harnessCapabilities({
        harnesses: [String(value.harness)],
        codexModels: services.codexModels,
        claudeModels: services.claudeModels,
        checkReadiness: false,
      }),
      {
        harness: String(value.harness),
        session: value.session as string | undefined,
        model: value.model as string | null | undefined,
        effort: value.effort as string | undefined,
      },
    );
    if (!check.ok) throw new FleetError('invalid_request', `Brain: ${check.message}`);
    const missing = await services.harnessMissing?.(String(value.harness));
    if (missing) throw new FleetError('prerequisite_unavailable', `Brain: ${missing}`);
  };
  const checkInlineBrain = (creation: CreateRoleSessionRequest | undefined) =>
    checkBrainChoice((creation as { brain?: { inline?: object } } | undefined)?.brain?.inline);

  return { checkBrainChoice, checkInlineBrain };
}
export function createMission(api: Rooms, body: Record<string, unknown>, key: unknown) {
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
    actor: { kind: 'local_control', surface: 'web' },
    title: body.title as string,
    brief: typeof body.brief === 'string' ? body.brief : undefined,
    backlog: body.backlog === true,
    list: typeof body.list === 'string' ? body.list : undefined,
    layout: body.layout === undefined ? EMPTY_TASK_LAYOUT : (body.layout as string),
    deferLayoutStart: true,
    idempotencyKey: typeof key === 'string' ? key : undefined,
    origin: { type: 'web' },
  });
}
export async function transitionTask(
  api: Rooms,
  taskId: string,
  action: 'start' | 'block' | 'unblock' | 'review' | 'finish' | 'cancel',
  body: { reason?: string },
  pendingResponse: () => void,
  markChanged?: () => void,
) {
  const input = { actor: { kind: 'local_control' as const, surface: 'web' as const }, taskId };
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
