import { createHash } from 'node:crypto';
import { ownAgentName } from './agent-display-name.js';
import { SessionCatalog } from './session-catalog.js';
import { reviewPrimaryRoom, taskReviewTarget, type RoomReviewRequest, type PrimaryRoomReview } from '../rooms-tasks/primary-room-review.js';
import { requireManualLaunch } from './team-authority.js';
import { admitRoomOwner } from '../rooms-tasks/owner-admission.js';
import { canonicalAddress } from '../ours-address.js';
import { FleetConfigService } from '../web/fleet-config-service.js';
import type { AddMemberRequest, MemberPreview } from '../rooms-tasks/add-member.js';
import { removalProblems, type MemberRemovalView, type RemoveMemberRequest } from '../rooms-tasks/remove-member.js';
import { TaskLayouts, assertLayoutOpenable, writeTaskBrief } from './task-layouts.js';
import { templateLayout, supportsMissionAdditions, templateMission, templateSource } from '../rooms-tasks/template-layout.js';
import { layoutDefinitionHash } from '../rooms-tasks/layout-config.js';
import { EMPTY_TASK_LAYOUT, EMPTY_TASK_ROOM } from '../rooms-tasks/empty-layout.js';
import { associationReceipt, readAssociation, REQUEST_ID, SessionMissionService, type AssociationReceiptView, type SessionMissionDeps } from './session-missions.js';
import { FleetError } from './errors.js';
import { memberProblem } from './member-choice.js';
import { readFileSync } from 'node:fs';
import { taskLiveReadiness, type LiveReadinessDeps, type TaskReadinessIssue } from '../rooms-tasks/live-readiness.js';

import { ConfigError, loadConfig, type FleetConfig } from '../config.js';
import {
  CoworkProtocolError, CoworkUnavailableError, createCoworkAdapter, type CoworkAdapter,
} from '../rooms-tasks/cowork-adapter.js';
import { getBinPath, provisionMembers } from '../rooms-tasks/provision.js';
import {
  activateRoom, advanceSaga, createRoomRecord, getRoomRecord, listRoomRecords, setOwnerSeat, setSagaError,
} from '../rooms-tasks/room-state.js';
import {
  activateTask, blockTask as persistBlockTask, createTask as persistTask,
  getDeletingTask, getTask as readTask, listTasks as readTasks, taskDeletionState,
  migrateMissionKeysLocked, moveTaskToList,
  reviewTask as persistReviewTask, startTask as transitionTask,
  TaskStateError, unblockTask as persistUnblockTask, updateTaskRoom, updateTaskTemplate,
  updateTaskExecutionPlan, updateTaskBrief, updateTaskLayout,
} from '../rooms-tasks/task-state.js';
import {
  createTaskListLocked, DEFAULT_TASK_LIST_ID, deleteTaskListRecordLocked, readTaskLists,
  renameTaskListLocked, resolveTaskList, setTaskListPrefixLocked, suggestTaskListPrefix, TaskListError, withTaskListsLock,
} from '../rooms-tasks/task-lists.js';
import { hashTemplate, listTemplates, resolveTemplate, sealTemplateSnapshot, snapshotTemplate } from '../rooms-tasks/templates.js';
import { acquireLaunchSnapshotLock, releaseLaunchSnapshot } from '../rooms-tasks/launch-snapshot.js';
import { hashMemberOverrides, prepareExecutionPlan, type MemberOverrides } from '../rooms-tasks/member-overrides.js';
import {
  recordFleetAuditPresentation, recordFleetAuditResource,
} from '../fleet-command-audit.js';
import {
  acceptManagedRoomClose, deleteManagedRoom, recordManagedRoomCloseError,
} from '../rooms-tasks/close.js';
import {
  acceptTaskTerminalIntent, recordTaskTerminalIntentError, settleTaskTerminalIntent,
  TASK_OPERATION_LOCK_STALE_MS, taskOperationLockPath,
} from '../rooms-tasks/terminal.js';
import {
  acceptTaskDeletion, recordTaskDeletionError, settleTaskDeletion,
  type TaskDeletionSettleResult,
} from '../rooms-tasks/deletion.js';
import { withFileLock } from '../atomic-file.js';
import { removeTaskWorkspace, type WorkspaceRemovalDeps, type WorkspaceRemovalOutcome } from '../rooms-tasks/workspace-removal.js';
import { continueAccepted, taskRoomWorkers, type TaskRoomWorkers } from './task-room-workers.js';
import type {
  RoomLaunchPolicy, RoomOrchestrationRecord, TaskDeletionActor, TaskListRecord,
  TaskOrigin, TaskOutcome, TaskRecord, TaskState, TemplateSnapshot,
} from '../rooms-tasks/types.js';
import type { TaskDeletionAcceptance } from '../rooms-tasks/task-state.js';
import { storedRoomLaunchPolicy, TASK_CANCELLABLE_STATES, TASK_TERMINAL_STATES } from '../rooms-tasks/types.js';
import { deriveTaskRoomName } from '../rooms-tasks/task-room-name.js';
import { associateRoomNotifications } from '../notifications/mission-ownership.js';

export type TaskRoomActor =
  | TaskDeletionActor
  | { kind: 'internal_worker'; surface: 'cli' };

export interface TaskSettlementPlan {
  task: TaskRecord;
  settlementRequired: boolean;
}
export type TaskProvisioningContinuationIssue =
  | { code: 'waiting_cowork' | 'waiting_owner_authorization' | 'waiting_owner_invite' | 'owner_cid_mismatch' | 'waiting_seats' | 'provisioning_resumed' }
  | { code: 'member_failed'; stepIndex: number }
  | { code: 'resume_failed'; error: string };
export interface TaskProvisioningContinuationResult {
  kind: 'provisioning_resumed' | 'provisioning_resume_failed' | 'provisioning_non_resumable' | 'no_op';
  task: TaskRecord;
  room: RoomOrchestrationRecord | undefined;
  issues: TaskProvisioningContinuationIssue[];
  reason?: 'missing_room' | 'missing_durable_template' | 'non_resumable_phase';
}
export interface TaskProvisioningOutcome {
  kind: 'ready' | 'in_progress' | 'failed';
  task: TaskRecord;
  room?: RoomOrchestrationRecord;
  launch: { template?: string; anonymous: boolean; owner_attached: boolean };
  members: { expected: number; active: number; launched: number };
  blocker?: string;
  next_action?: string;
}

/** Repairable terminal observation derived entirely from durable Task/Room state. */
export function recordTaskProvisioningOutcome(outcome: TaskProvisioningOutcome): void {
  const room = outcome.room;
  recordFleetAuditResource('task', outcome.task.task_id);
  if (room) recordFleetAuditResource('room', room.room_id);
  if (outcome.kind === 'ready' && room) recordFleetAuditPresentation({
    kind: 'task', operation: 'work', eventId: `task-ready:${room.activated_at ?? room.created_at}`,
    id: outcome.task.task_id, title: outcome.task.title,
    previousState: 'provisioning', newState: 'active', revision: room.activated_at ?? room.created_at,
    list: outcome.task.list_name ?? 'default', roomId: room.room_id, roomName: room.room_name,
    template: outcome.launch.template,
    agents: room.member_seats.map(member => ({ name: member.role_name, role: member.cowork_role,
      configuration: member.launch?.presentation })),
  });
  if (outcome.kind === 'failed') recordFleetAuditPresentation({
    kind: 'lifecycle_failure', resource: 'Task', id: outcome.task.task_id,
    label: outcome.task.title,
    state: outcome.task.state, category: 'provision_failed',
    eventId: outcome.task.ended_at ?? room?.created_at ?? outcome.task.created_at,
  });
  if (outcome.kind === 'in_progress') recordFleetAuditPresentation({
    kind: 'lifecycle_failure', resource: 'Task', id: outcome.task.task_id,
    label: outcome.task.title,
    state: outcome.task.state, category: 'provision_pending',
    eventId: room?.created_at ?? outcome.task.created_at,
  });
}
export class TaskRoomApplicationError extends Error {
  constructor(readonly code: 'template_not_found' | 'task_template_drift' | 'template_mismatch'
    | 'task_terminal' | 'task_terminal_already' | 'task_non_resumable' | 'task_deleting'
    | 'room_not_found' | 'room_record_not_found' | 'task_not_ready', message: string,
    readonly fields: Readonly<Record<string, string>> = {}) {
    super(message); this.name = 'TaskRoomApplicationError';
  }
}

export interface CreateTaskRequest {
  memberReview?: RoomReviewRequest;
  actor: TaskRoomActor;
  title: string;
  brief?: string;
  briefFile?: string;
  template?: string;
  backlog?: boolean;
  noRoom?: boolean;
  idempotencyKey?: string;
  origin: TaskOrigin;
  list?: string;
  members?: MemberOverrides;
  anonymous?: boolean;
  /** Room Layout name: the task's rooms and participants come from a layout run. */
  layout?: string;
  /** HTTP acceptance returns while a detached worker initializes the layout. */
  deferLayoutStart?: boolean;
}
export interface CreateRoomRequest {
  memberReview?: RoomReviewRequest;
  actor: TaskRoomActor;
  name: string;
  template?: string;
  goal?: string;
  brief?: string;
  briefFile?: string;
  members?: MemberOverrides;
  anonymous?: boolean;
}

export function resolveRoomLaunchPolicy(
  template: TemplateSnapshot | undefined, override: boolean | undefined,
): RoomLaunchPolicy {
  const anonymous = override ?? template?.room?.anonymous ?? false;
  return { anonymous };
}

export interface TaskRoomServiceDeps {
  taskLayouts?: TaskLayouts;
  liveReadiness?: LiveReadinessDeps;
  memberRecovery?: import('../rooms-tasks/recovery.js').TaskMemberRecoveryDeps;
  loadConfiguration?(path?: string): FleetConfig;
  cowork?(config: FleetConfig, options?: { timeoutMs: number }): CoworkAdapter;
  binPath?(): string;
  provisionMembers?: typeof provisionMembers;
  moveTaskToList?: typeof moveTaskToList;
  workers?: Partial<TaskRoomWorkers>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** Test seam: register a task room with the notification service before the Owner joins. */
  associateRoomNotifications?(taskId: string, roomCid: string): Promise<void>;
  /** Test seam: the process-use check of working-files removal. */
  processesUsing?: WorkspaceRemovalDeps['processesUsing'];
}

function detachedView({ requestId, taskId, roleId, state }: AssociationReceiptView): MemberRemovalView {
  const reason = 'not_detached';
  return { operation: 'remove', requestId, taskId, roleId, state,
    ...(state === 'succeeded' ? { outcome: 'detached' } : state === 'failed' ? { reason, error: removalProblems[reason] } : {}) };
}

/** Exact extraction of the previously CLI-owned task create/start behavior. */
export class TaskRoomApplicationService {
  constructor(
    private readonly configurationPath?: string,
    private readonly deps: TaskRoomServiceDeps = {},
  ) {}

  async recoverTaskMembers(input: { actor: TaskRoomActor; taskId: string }) {
    if (input.actor.kind !== 'local_control' || input.actor.surface !== 'cli')
      throw new FleetError('forbidden', 'Member recovery requires the local CLI.');
    requireManualLaunch();
    // Resolve the task before touching Cowork. The domain re-reads it under
    // the operation lock and checks ownership and liveness for every seat.
    const task = readTask(input.taskId);
    const { recoverTaskMembers } = await import('../rooms-tasks/recovery.js');
    let cowork: CoworkAdapter | undefined;
    if (!task.layout) {
      const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
      cowork = this.deps.cowork ? this.deps.cowork(cfg)
        : createCoworkAdapter({ configPath: cfg.rooms?.cowork?.config });
    }
    return recoverTaskMembers({
      taskId: task.task_id, binPath: (this.deps.binPath ?? getBinPath)(),
      cowork, deps: this.deps.memberRecovery,
    });
  }

  async previewMember(
    taskId: string,
    request: Omit<AddMemberRequest, 'requestId' | 'previewHash'>,
    guard?: () => void,
  ): Promise<MemberPreview> {
    requireManualLaunch();
    guard?.();
    const { planMember, MemberAdditionRejected } = await import('../rooms-tasks/add-member.js');
    guard?.();
    const configuration = new FleetConfigService({ configPath: this.configurationPath });
    const revision = configuration.read().revision;
    if (request?.configurationRevision !== undefined && request.configurationRevision !== revision)
      throw new MemberAdditionRejected(
        'Review the current Agent Template, Role and Brain before adding this member.',
        'stale_state',
      );
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    const { preview, assertSelected } = planMember(
      taskId,
      request,
      cfg,
      this.layouts(),
    );
    guard?.();
    assertSelected();
    if (configuration.read().revision !== revision)
      throw new MemberAdditionRejected('Member selection changed.', 'stale_state');
    return preview;
  }

  async addMember(
    taskId: string,
    request: AddMemberRequest,
    catalog: Pick<SessionCatalog, 'inline'> = new SessionCatalog({}),
    guard?: () => void,
    authorize?: (preview: MemberPreview, templateRole?: string) => void,
  ) {
    requireManualLaunch();
    guard?.();
    const { requestMemberAddition, MemberAdditionRejected } =
      await import('../rooms-tasks/add-member.js');
    const { removableMember, requestMemberRemoval } = await import('../rooms-tasks/remove-member.js');
    return requestMemberAddition({
      replace: (member) => {
        const { roleId } = removableMember(taskId, member, this.layouts());
        // Derived, so the removal keeps one receipt however often the addition is read.
        const requestId = createHash('sha256').update('replaces:' + request.requestId).digest('hex');
        return { roleId, remove: async () => (await requestMemberRemoval({
          taskId, request: { requestId, member }, layouts: this.layouts(), waitMs: 120_000,
        })).state === 'succeeded' };
      },
      taskId,
      request: structuredClone(request),
      configPath: this.configurationPath,
      binPath: (this.deps.binPath ?? getBinPath)(),
      provision: this.deps.provisionMembers,
      layouts: this.layouts(),
      guard,
      prepare: async (member) => {
        const configuration = new FleetConfigService({ configPath: this.configurationPath });
        const revision = member.configurationRevision ?? configuration.read().revision;
        const assertReviewed = () => {
          if (configuration.read().revision !== revision)
            throw new MemberAdditionRejected(
              'Review the current Agent Template, Role and Brain before adding this member.',
              'stale_state',
            );
        };
        assertReviewed();
        // The shared receipt lookup runs before this admission. Never probe a
        // new account to replay an old command, or override a saved Brain.
        if (member.brain && typeof member.brain === 'object' && 'inline' in member.brain) {
          try { await catalog.inline(member.brain.inline); }
          catch (error) {
            // Nothing is recorded or launched yet, so an unsupported choice can be corrected.
            if (error instanceof FleetError && error.code === 'invalid_request')
              throw new MemberAdditionRejected(error.message, 'invalid_request', 'brain_unsupported', 'brain.inline');
            throw error;
          }
        }
        guard?.();
        const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
        assertReviewed();
        return {
          cfg,
          cowork: readTask(taskId).layout
            ? undefined
            : (this.deps.cowork ?? createCoworkAdapter)(cfg),
          approve: (preview) => {
            guard?.();
            assertReviewed();
            if (member.previewHash !== undefined && member.previewHash !== preview.previewHash)
              throw new MemberAdditionRejected(
                'Review the current model and effort before adding this member.',
                'stale_state',
              );
            // Derive the template default from the configuration used to build this plan.
            authorize?.(preview, cfg.agentTemplateRoleRefs?.[member.agentTemplate]);
            // Only a live, authenticated manual request may authorize an
            // additional seat. Recovery and stored snapshots carry no grant.
            if (!guard) return undefined;
            return () => {
              guard();
              assertReviewed();
            };
          },
        };
      },
    });
  }
  /**
   * One removal for every participant. An agent the mission created is stopped and retired;
   * an attached session or permanent agent only leaves the mission and keeps running.
   */
  async removeMember(
    taskId: string,
    request: RemoveMemberRequest,
    lookup: SessionMissionDeps['lookup'],
    guard?: () => void,
  ): Promise<MemberRemovalView> {
    guard?.();
    const { memberRemoval, requestMemberRemoval } = await import('../rooms-tasks/remove-member.js');
    const { member, requestId } = request ?? {};
    // A repeated removal is answered from its own receipt, whatever is attached by now.
    const repeated = typeof requestId === 'string' && REQUEST_ID.test(requestId) && !!memberRemoval(taskId, requestId);
    const attached = !repeated && typeof member === 'string' && readAssociation(member)?.taskId === taskId;
    // A finished detach has no link any more, but repeating its request returns the same answer.
    const prior = typeof requestId === 'string' ? associationReceipt(requestId) : undefined;
    if (attached || (prior?.operation === 'detach' && prior.taskId === taskId && prior.roleId === member)) {
      if (!prior && this.layouts().view(readTask(taskId))?.participants.some(p => p.key === member || p.agent === member))
        throw memberProblem('member_ambiguous');
      return detachedView(await this.sessionMissions(lookup, guard).detach({ requestId, roleId: member, taskId }));
    }
    return requestMemberRemoval({ taskId, request, layouts: this.layouts(), guard });
  }

  /** The addition or removal recorded under this request ID, or undefined when there is none. */
  async memberRequest(taskId: string, requestId: string) {
    if (!REQUEST_ID.test(requestId)) return;
    const { memberAddition, hasMemberAddition } = await import('../rooms-tasks/add-member.js');
    if (hasMemberAddition(taskId, requestId))
      return { operation: 'add' as const, ...memberAddition(taskId, requestId, this.layouts()) };
    const { memberRemoval } = await import('../rooms-tasks/remove-member.js');
    const removal = memberRemoval(taskId, requestId);
    if (removal) return removal;
    const link = associationReceipt(requestId);
    return link?.taskId === taskId && link.operation === 'detach' ? detachedView(link) : undefined;
  }
  async memberAddition(taskId:string,requestId:string) { const {memberAddition}=await import('../rooms-tasks/add-member.js');return memberAddition(taskId,requestId,this.layouts()); }

  /**
   * Attach/detach of an existing session or agent: the mission room is the task's room, or its layout's mission room.
   * The same Cowork connection the task's rooms use seats or removes that same identity.
   */
  sessionMissions(lookup: SessionMissionDeps['lookup'], guard?: () => void): SessionMissionService {
    return new SessionMissionService({
      guard,
      recordedRoomCid: id => getRoomRecord(id)?.room_identity_cid,
      cowork: () => {
        const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
        if (!cfg.rooms) throw new FleetError('capability_unavailable', 'Rooms are not configured on this host.');
        return this.deps.cowork ? this.deps.cowork(cfg) : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
      },
      lookup,
      task: taskId => readTask(taskId),
      room: task => {
        if (task.layout) {
          const rooms = this.withLayoutRooms(task).layout_rooms ?? [];
          const room = rooms.find(item => item.key === EMPTY_TASK_ROOM && item.room_id)
            ?? rooms.find(item => item.room_id && item.state === 'active');
          return room?.room_id ? { roomId: room.room_id, ...(room.identity_cid ? { identityCid: room.identity_cid } : {}) } : undefined;
        }
        return task.room_id ? { roomId: task.room_id, ...(task.room_identity_cid ? { identityCid: task.room_identity_cid } : {}) } : undefined;
      },
    });
  }

  private layouts(): TaskLayouts {
    return this.deps.taskLayouts ?? new TaskLayouts(this.configurationPath, { binPath: this.deps.binPath });
  }

  private async createLayoutTask(request: CreateTaskRequest): Promise<TaskRecord> {
    if (request.template || request.noRoom || request.members || request.anonymous !== undefined)
      throw new FleetError('invalid_request', 'a layout task cannot be combined with a room template, no-room mode, member overrides or anonymity');
    let layout: { name: string; definition_hash: string };
    try { layout = this.layouts().resolve(request.layout!, !request.backlog); }
    catch (error) { throw new FleetError('invalid_request', (error as Error).message, { details: { layout: request.layout! } }); }
    const brief = request.briefFile ? readFileSync(request.briefFile, 'utf8') : request.brief;
    const task = await withTaskListsLock(() => persistTask({
      title: request.title, brief, brief_file: request.briefFile, layout,
      origin: request.origin, idempotency_key: request.idempotencyKey,
      start: !request.backlog, list: request.list ?? 'default',
    }));
    recordFleetAuditPresentation({ kind: 'task', operation: 'create', id: task.task_id,
      title: task.title, previousState: 'none', newState: task.state, revision: task.created_at,
      list: task.list_name ?? 'default', roomId: undefined, template: `layout:${layout.name}`, agents: [] });
    return task.state === 'provisioning' ? (await this.ensureLayoutWork(task, request.deferLayoutStart)).task : task;
  }

  /** Layout tasks never provision the legacy single room; their run is a local snapshot. */
  private async ensureLayoutWork(task: TaskRecord, defer = false, primary?: PrimaryRoomReview): Promise<{ task: TaskRecord; status: 'ready' | 'already_active' | 'in_progress' }> {
    if (TASK_TERMINAL_STATES.includes(task.state)) throw new TaskRoomApplicationError(
      'task_terminal', 'task terminal', { task: task.task_id, state: task.state });
    if (task.state === 'active' || task.state === 'review') return { task, status: 'already_active' };
    if (task.state === 'backlog') {
      // Verify the pinned source before leaving Backlog, so a stale choice stays editable on the task page.
      if (task.assistant_intent) (await import('./team-launch.js')).assistantLayout(task, this.configurationPath);
      else if (templateMission(task)) {
        if (layoutDefinitionHash(templateSource(task.execution_plan!)) !== task.layout!.definition_hash)
          throw new FleetError('conflict', 'The saved mission plan changed.');
      } else if (!this.layouts().runExists(task.layout!) && this.layouts().resolve(task.layout!.name, true).definition_hash !== task.layout!.definition_hash)
        throw new FleetError('conflict', `room layout ${task.layout!.name} changed after it was chosen for this task; choose it again on the task page to use the edited version`);
      task = transitionTask(task.task_id, task.assistant_team?.seal);
      if (task.state === 'active' || task.state === 'review') return { task, status: 'already_active' };
    }
    try {
      await this.layouts().ensureRun(task);
      if (defer) {
        primary?.guard();
        await this.layouts().launch(task, 'start', undefined, primary?.launchSelection);
        return { task: readTask(task.task_id), status: 'in_progress' };
      }
      await this.layouts().initializeRooms(task, primary);
    }
    catch (error) {
      const reason = `layout run could not be created: ${(error as Error).message}`;
      const current = readTask(task.task_id);
      if (current.state === 'provisioning' && !current.terminal_intent && current.deletion?.status !== 'pending')
        persistBlockTask(task.task_id, reason);
      throw new FleetError('conflict', reason, { details: { task: task.task_id } });
    }
    return { task: activateTask(task.task_id), status: 'ready' };
  }

  /** Compact room list for task listings; never fails the listing on an unreadable run. */
  withLayoutRooms<T extends TaskRecord>(task: T): T & { room_state?: RoomOrchestrationRecord['state']; layout_rooms?: Array<{ key: string; state: string; room_id?: string; identity_cid?: string }> } {
    if (!task.layout) {
      if (!task.room_id) return task;
      try {
        const room = getRoomRecord(task.room_id);
        return room?.task_id === task.task_id ? { ...task, room_state: room.state } : task;
      } catch { return task; }
    }
    try {
      const view = this.layouts().view(task);
      return { ...task, layout_rooms: (view?.rooms ?? []).map(({ key, state, room_id, identity_cid }) =>
        ({ key, state, ...(room_id ? { room_id } : {}), ...(identity_cid ? { identity_cid } : {}) })) };
    } catch { return task; /* An unreadable run cannot prove room absence. */ }
  }

  /** Backlog only: choose, change or clear the task's Room Layout before it starts. */
  async setTaskLayout(input: { actor: TaskRoomActor; taskId: string; layout: string | null; expectedLayout: string | null }): Promise<TaskRecord> {
    let next: { name: string; definition_hash: string } | null = null;
    if (input.layout !== null) {
      try { next = this.layouts().resolve(input.layout); }
      catch (error) { throw new FleetError('invalid_request', (error as Error).message, { details: { layout: input.layout } }); }
    }
    const current = readTask(input.taskId);
    if (current.layout && this.layouts().runExists(current.layout))
      throw new FleetError('conflict', 'this task already has a layout run; its room layout is fixed');
    let result: ReturnType<typeof updateTaskLayout>;
    const manual = !!current.assistant_intent && input.actor.kind !== 'internal_worker';
    if (manual) requireManualLaunch();
    try { result = updateTaskLayout(input.taskId, input.expectedLayout, next, manual); }
    catch (error) {
      if (error instanceof TaskStateError && !/task not found/.test(error.message)) throw new FleetError('conflict', error.message);
      throw error;
    }
    // Only after the task stopped referencing it; release re-checks every retained reference under its lock.
    if (result.releasedSnapshot) releaseLaunchSnapshot(result.releasedSnapshot);
    return result.task;
  }

  taskLayout(taskId: string) {
    const task = readTask(taskId);
    if (!task.layout) throw new FleetError('resource_not_found', 'task has no room layout');
    return this.layouts().view(task)!;
  }

  async launchTaskLayoutOperation(input: { actor: TaskRoomActor; taskId: string; operation: 'open' | 'close-room'; room: string }) {
    const task = readTask(input.taskId);
    if (!task.layout) throw new FleetError('resource_not_found', 'task has no room layout');
    if (input.operation === 'open') assertLayoutOpenable(task);
    else if (task.deletion?.status === 'pending' || task.terminal_intent)
      throw new FleetError('conflict', 'task is closing; its layout rooms are cleaned up by the terminal operation');
    return this.layouts().launch(task, input.operation, input.room);
  }

  /** Worker entry for detached layout operations. */
  async runTaskLayoutOperation(input: { actor: TaskRoomActor; taskId: string; operation: 'start' | 'open' | 'close-room' | 'close'; room?: string; operationId?: string }) {
    const task = readTask(input.taskId);
    // Preconditions are enforced inside the worker before side effects; the worker is directly callable.
    if (input.operation === 'open') assertLayoutOpenable(task);
    await this.layouts().run(task, input.operation, input.room, input.operationId);
    return this.layouts().view(task)!;
  }

  async createTask(request: CreateTaskRequest): Promise<TaskRecord> {
    if (!request.backlog && !request.noRoom) requireManualLaunch();
    await this.ensureMissionKeys();
    if (request.layout !== undefined) return this.createLayoutTask(request);
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    let template = this.createTemplate(cfg, request.template, request.noRoom);
    if (request.noRoom && request.anonymous !== undefined)
      throw new ConfigError('--anonymous/--no-anonymous cannot be combined with --no-room');
    const roomPolicy = resolveRoomLaunchPolicy(template, request.anonymous);
    let launchDefinitions: Record<string, import('../config.js').AgentTemplateDefinition> | undefined;
    let executionPlan: TaskRecord['execution_plan'];
    let preparedPlan: ReturnType<typeof prepareExecutionPlan> | undefined;
    if (template) {
      const definition = resolveTemplate(template.name, cfg.roomTemplates ?? {})!;
      preparedPlan = prepareExecutionPlan(definition, cfg, request.members ?? {});
      launchDefinitions = preparedPlan.launchDefinitions;
    }
    const brief = request.briefFile ? readFileSync(request.briefFile, 'utf8') : request.brief;
    const layout = preparedPlan && templateLayout({ snapshot: preparedPlan.snapshot, room_policy: roomPolicy });
    const primary = request.backlog || request.noRoom ? undefined : await reviewPrimaryRoom({
      mission: !!layout,
      review: request.memberReview, actor: request.actor, cfg,
      template: preparedPlan?.snapshot, definitions: launchDefinitions,
      target: { operation: 'task.create', title: request.title, list: request.list ?? 'default' },
    });
    const unlock = preparedPlan ? acquireLaunchSnapshotLock() : undefined;
    let sealedHash: string | undefined;
    let task: TaskRecord;
    try {
      if (preparedPlan) {
        template = sealTemplateSnapshot(preparedPlan.snapshot, cfg.agentTemplates ?? {}, preparedPlan.launchDefinitions);
        sealedHash = template.launch_snapshot_hash;
        executionPlan = { schema_version: 1, snapshot: template, room_policy: roomPolicy,
          overrides: preparedPlan.overrides,
          overrides_hash: preparedPlan.overridesHash,
          plan_hash: preparedPlan.planHash };
      }
      const ref = template && { name: template.name, version: template.version, content_hash: template.content_hash };
      task = await withTaskListsLock(() => persistTask({
        title: request.title, brief, brief_file: request.briefFile, template: ref,
        execution_plan: executionPlan,
        templateLayout: layout,
        origin: request.origin, idempotency_key: request.idempotencyKey,
        start: !request.backlog, no_room: request.noRoom, list: request.list ?? 'default',
      }));
    } catch (error) {
      unlock?.();
      if (sealedHash) releaseLaunchSnapshot(sealedHash);
      throw error;
    }
    unlock?.();
    const ref = template && { name: template.name, version: template.version, content_hash: template.content_hash };
    if (task.layout) {
      if (request.backlog || request.noRoom) return task;
      const result = await this.ensureLayoutWork(task, request.deferLayoutStart, primary);
      if (result.status === 'ready') recordTaskProvisioningOutcome(this.taskProvisioningOutcome(task.task_id));
      return result.task;
    }
    // A replay of an old receipt retains its original room protocol.
    // A successful create-and-start launch is recorded once by
    // recordTaskProvisioningOutcome after the linked Room and seats are ready.
    // Backlog and no-room tasks retain their direct Task lifecycle notice.
    if (request.backlog || request.noRoom) recordFleetAuditPresentation({ kind: 'task', operation: 'create', id: task.task_id,
      title: task.title, previousState: 'none', newState: task.state, revision: task.created_at,
      list: task.list_name ?? 'default', roomId: task.room_id,
      template: task.template ? `${task.template.name}@${task.template.version}` : undefined,
      agents: [] });
    if (!request.backlog && !request.noRoom && ref && !task.room_id) {
      try {
        const room = await this.provisionRoom(cfg, task, template!, created => {
          task = updateTaskRoom(task.task_id, created.room_id, created.room_identity_cid!);
        }, launchDefinitions, roomPolicy, primary);
        task = readTask(task.task_id);
        void room;
      } catch (error) {
        if (error instanceof CoworkUnavailableError)
          persistBlockTask(task.task_id, 'Cowork management is unavailable');
        // Once the durable Room exists, provisioning errors are resumable
        // saga state. Return that explicit state so the command can launch a
        // continuation and report the durable in-progress outcome.
        const current = readTask(task.task_id);
        if (!current.room_id || !getRoomRecord(current.room_id)) throw error;
        task = current;
      }
    }
    if (!request.backlog && !request.noRoom && task.room_id)
      recordTaskProvisioningOutcome(this.taskProvisioningOutcome(task.task_id));
    return task;
  }

  async createRoom(request: CreateRoomRequest): Promise<RoomOrchestrationRecord> {
    if (request.template) requireManualLaunch();
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    const brief = request.briefFile ? readFileSync(request.briefFile, 'utf8') : request.brief;
    let template: TemplateSnapshot | undefined;
    let definitions: Record<string, import('../config.js').AgentTemplateDefinition> | undefined;
    if (request.template) {
      const definition = resolveTemplate(request.template, cfg.roomTemplates ?? {});
      if (!definition) throw new TaskRoomApplicationError(
        'template_not_found', `template not found: ${request.template}`, { template: request.template });
      if (request.members && Object.keys(request.members).length) {
        const prepared = prepareExecutionPlan(definition, cfg, request.members);
        template = prepared.snapshot;
        definitions = prepared.launchDefinitions;
      } else template = snapshotTemplate(definition, cfg.agentTemplates);
    }
    const roomPolicy = resolveRoomLaunchPolicy(template, request.anonymous);
    const primary = await reviewPrimaryRoom({
      review: request.memberReview, actor: request.actor, cfg, template, definitions,
      target: { operation: 'room.create', name: request.name },
    });
    return this.provisionRoom(cfg, {
      title: request.name, brief, goal: request.goal,
    }, template, () => {}, definitions, roomPolicy, primary);
  }

  async startTask(input: {
    memberReview?: RoomReviewRequest;
    actor: TaskRoomActor; taskId: string; template?: string; members?: MemberOverrides; anonymous?: boolean; deferLayoutStart?: boolean;
  }): Promise<TaskRecord> {
    const result = await this.ensureTaskWork(input);
    if (result.status === 'already_active' && supportsMissionAdditions(result.task))
      await this.layouts().recoverAddition(result.task);
    if (result.status !== 'already_active')
      recordTaskProvisioningOutcome(this.taskProvisioningOutcome(result.task.task_id));
    return result.task;
  }

  listTasks(filter?: {
    state?: TaskState | TaskState[]; list?: string; includeDeleting?: boolean; strict?: boolean;
  }): TaskRecord[] {
    const listId = filter?.list === undefined ? undefined : resolveTaskList(filter.list).list_id;
    return readTasks({ state: filter?.state, listId, includeDeleting: filter?.includeDeleting, strict:filter?.strict });
  }

  listTaskLists(): TaskListRecord[] { return readTaskLists(); }

  groupedTasks(filter?: {
    state?: TaskState | TaskState[]; list?: string; includeDeleting?: boolean; strict?: boolean;
  }): Array<{
    list: TaskListRecord; tasks: TaskRecord[];
  }> {
    const tasks = this.listTasks(filter);
    const lists = filter?.list ? [resolveTaskList(filter.list)] : readTaskLists();
    return lists.map(list => ({ list, tasks: tasks.filter(task => task.list_id === list.list_id) }));
  }

  /** Run the one-time mission key migration now (service start, `task migrate-keys`). */
  prepareMissionKeys(): Promise<void> { return this.ensureMissionKeys(); }

  /** One-time key migration under the list lock, honoring `tasks.default_prefix`. */
  private ensureMissionKeys(): Promise<void> {
    const configured = (() => {
      try { return (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath).tasks?.default_prefix; }
      catch { return undefined; }
    })();
    return withTaskListsLock(() => migrateMissionKeysLocked(configured));
  }

  async createTaskList(input: { actor: TaskRoomActor; name: string; prefix?: string }): Promise<TaskListRecord> {
    await this.ensureMissionKeys();
    return withTaskListsLock(() => createTaskListLocked(input.name, input.prefix));
  }

  async setTaskListPrefix(input: { actor: TaskRoomActor; name: string; prefix: string }): Promise<TaskListRecord> {
    await this.ensureMissionKeys();
    return withTaskListsLock(() => setTaskListPrefixLocked(input.name, input.prefix));
  }

  async suggestTaskListPrefix(name: string): Promise<string> {
    await this.ensureMissionKeys();
    return suggestTaskListPrefix(name);
  }

  async renameTaskList(input: {
    actor: TaskRoomActor; name: string; newName: string;
  }): Promise<TaskListRecord> {
    return withTaskListsLock(() => renameTaskListLocked(input.name, input.newName));
  }

  async moveTask(input: {
    actor: TaskRoomActor; taskId: string; list: string;
  }): Promise<TaskRecord> {
    return withTaskListsLock(() => {
      const destination = resolveTaskList(input.list);
      return (this.deps.moveTaskToList ?? moveTaskToList)(input.taskId, destination.list_id);
    });
  }

  async deleteTaskList(input: {
    actor: TaskRoomActor; name: string; destination?: string;
  }): Promise<{ deleted: TaskListRecord; moved: number; destination?: TaskListRecord }> {
    return withTaskListsLock(() => {
      const source = resolveTaskList(input.name);
      if (source.list_id === DEFAULT_TASK_LIST_ID)
        throw new TaskListError('default_immutable', "the 'default' list cannot be deleted");
      const assigned = readTasks({ listId: source.list_id });
      let destination: TaskListRecord | undefined;
      if (assigned.length) {
        if (!input.destination)
          throw new TaskListError('destination_required', `task list '${source.name}' is not empty; destination is required`);
        destination = resolveTaskList(input.destination);
        if (destination.list_id === source.list_id)
          throw new TaskListError('same_destination', 'deletion destination must differ from the source list');
        for (const task of assigned)
          (this.deps.moveTaskToList ?? moveTaskToList)(task.task_id, destination.list_id);
      }
      deleteTaskListRecordLocked(source.list_id);
      return { deleted: source, moved: assigned.length, destination };
    });
  }

  editTaskDescription(input: { actor: TaskRoomActor; taskId: string; brief: string; expectedBrief: string }): TaskRecord {
    const task = updateTaskBrief(input.taskId, input.brief, input.expectedBrief);
    // Layout rooms reference the brief file, so rooms opened later read the edited brief.
    if (task.layout) writeTaskBrief(task);
    return task;
  }

  getTask(taskId: string, options?: { includeRoomState: boolean }): {
    task: TaskRecord; orchestration: RoomOrchestrationRecord | undefined;
  } {
    const stored = readTask(taskId);
    const orchestration = stored.room_id ? getRoomRecord(stored.room_id) : undefined;
    const task = stored.layout ? this.withLayoutRooms(stored)
      : options?.includeRoomState && orchestration?.task_id === stored.task_id
        ? { ...stored, room_state: orchestration.state } : stored;
    return { task, orchestration };
  }

  /** Durable provisioning progress only; use active task start/work for a live readiness check. */
  taskProvisioningOutcome(taskId: string): TaskProvisioningOutcome {
    const task = readTask(taskId);
    if (task.layout) {
      const failed = task.state === 'failed';
      const ready = ['active', 'review', 'done'].includes(task.state);
      const blocker = task.outcome?.summary ?? task.blocked?.reason;
      const view = this.layouts().view(task);
      const members = view?.participants.filter(m => !m.removed) ?? [];
      const planned = task.execution_plan?.snapshot.members.reduce((n, m) => n + m.count, 0) ?? 0;
      return {
        kind: failed ? 'failed' : ready ? 'ready' : 'in_progress', task, room: undefined,
        launch: { template: task.template ? `${task.template.name}@${task.template.version}` : `layout:${task.layout.name}`,
          anonymous: task.execution_plan?.room_policy?.anonymous ?? view?.anonymous ?? false,
          owner_attached: view?.owner_attached ?? false },
        members: { expected: members.length || planned,
          active: members.filter(m => !m.retired && view?.rooms.some(r => r.state === 'active' &&
            (!m.room || r.key === m.room) && r.ready.includes(m.participant ?? m.key))).length,
          launched: members.filter(m => !m.retired && m.cid).length },
        ...(blocker ? { blocker } : {}),
        ...(!ready && !failed && blocker ? { next_action: `Correct the blocker, then run ours-fleet task start ${task.task_id}.` } : {}),
      };
    }
    const room = task.room_id ? getRoomRecord(task.room_id) : undefined;
    const expected = (room?.template_snapshot?.members.reduce((sum, member) => sum + member.count, 0)
      ?? task.execution_plan?.snapshot.members.reduce((sum, member) => sum + member.count, 0) ?? 0)
      + (room?.additional_member_templates ?? []).reduce((n,t)=>n+t.members.reduce((m,s)=>m+s.count,0),0);
    const active = room?.member_seats.filter(seat => seat.seat_state === 'active').length ?? 0;
    const launched = room?.member_seats.filter(seat => seat.launch?.state === 'launched').length ?? 0;
    const failed = task.state === 'failed' || room?.saga.phase === 'failed';
    const ready = task.state === 'active' && room?.state === 'active'
      && active === expected && launched === expected;
    const blocker = task.outcome?.summary ?? task.blocked?.reason ?? room?.saga.error;
    const nextAction = blocker === 'FLEET_SERVICE_NOT_INSTALLED: run ours-fleet init'
      ? `Run ours-fleet init, then retry ours-fleet task start ${task.task_id}.`
      : task.terminal_intent
      ? `Complete the accepted ${task.terminal_intent.kind} operation; do not restart provisioning.`
      : room?.state === 'closing' || room?.state === 'closed'
        ? `Complete room cleanup; do not restart provisioning.`
      : room?.provisioning_detail === 'member_failed'
        ? `Inspect the failed launch, then run ours-fleet task start ${task.task_id}.`
      : room?.provisioning_detail === 'waiting_owner_authorization'
      ? `Ensure ours-cowork 1.3.0 or newer is running and available, then run ours-fleet task start ${task.task_id}.`
      : room?.provisioning_detail === 'waiting_owner_invite'
        ? `Rotate rooms.owner.public_invite, then run ours-fleet task start ${task.task_id}.`
      : room?.provisioning_detail === 'owner_cid_mismatch'
        ? `Verify rooms.owner.expected_cid, rotate the Owner invite, then run ours-fleet task start ${task.task_id}.`
        : room?.provisioning_detail === 'waiting_cowork'
          ? `Restore ours-cowork, then run ours-fleet task start ${task.task_id}.`
          : failed
            ? `Correct the blocker, then run ours-fleet task start ${task.task_id}.`
            : undefined;
    return {
      kind: failed ? 'failed' : ready ? 'ready' : 'in_progress', task, room,
      launch: {
        ...(room?.template_snapshot
          ? { template: `${room.template_snapshot.name}@${room.template_snapshot.version}` }
          : task.template ? { template: `${task.template.name}@${task.template.version}` } : {}),
        anonymous: storedRoomLaunchPolicy(room?.room_policy ?? task.execution_plan?.room_policy).anonymous,
        owner_attached: Boolean(room?.owner_seat_cid),
      },
      members: { expected, active, launched },
      ...(blocker ? { blocker } : {}),
      ...(nextAction ? { next_action: nextAction } : {}),
    };
  }

  async awaitTaskProvisioning(input: {
    actor: TaskRoomActor; taskId: string; waitMs?: number;
  }): Promise<TaskProvisioningOutcome> {
    const now = this.deps.now ?? Date.now;
    const sleep = this.deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const deadline = now() + (input.waitMs ?? 60_000);
    for (;;) {
      const outcome = this.taskProvisioningOutcome(input.taskId);
      if (outcome.kind === 'ready') {
        const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
        await this.assertTaskLiveReadiness(outcome.task, outcome.room, cfg);
      }
      if (outcome.kind !== 'in_progress' || now() >= deadline) {
        recordTaskProvisioningOutcome(outcome);
        return outcome;
      }
      await sleep(100);
    }
  }

  blockTask(input: { actor: TaskRoomActor; taskId: string; reason: string }): TaskRecord {
    return persistBlockTask(input.taskId, input.reason);
  }

  unblockTask(input: { actor: TaskRoomActor; taskId: string }): TaskRecord {
    return persistUnblockTask(input.taskId);
  }

  reviewTask(input: { actor: TaskRoomActor; taskId: string }): TaskRecord {
    return persistReviewTask(input.taskId);
  }

  private deletionActor(actor: TaskRoomActor): TaskDeletionActor {
    if (actor.kind === 'agent') return actor;
    if (actor.kind === 'local_control') return { kind: 'local_control', surface: actor.surface };
    if (actor.kind === 'authenticated_owner')
      return { kind: 'authenticated_owner', surface: 'messenger', cid: actor.cid };
    throw new Error('internal workers cannot originate a task deletion acceptance');
  }

  /** Accept a permanent deletion in any lifecycle state; audit at acceptance. */
  async requestTaskDeletion(input: {
    actor: TaskRoomActor; taskId: string;
  }): Promise<TaskDeletionAcceptance> {
    const result = await acceptTaskDeletion(input.taskId, this.deletionActor(input.actor));
    if (result.status === 'accepted') {
      const task = result.task;
      recordFleetAuditPresentation({ kind: 'task', operation: 'delete', id: task.task_id,
        title: task.title, previousState: task.state, newState: 'deleting',
        revision: task.deletion?.accepted_at ?? task.created_at, list: task.list_name ?? 'default',
        roomId: task.room_id,
        template: task.template ? `${task.template.name}@${task.template.version}` : undefined,
        agents: [] });
    }
    return result;
  }

  /** Remove only a Done task's working folder; the task and its retained material stay. */
  async removeTaskWorkingFiles(input: { actor: TaskRoomActor; taskId: string }): Promise<WorkspaceRemovalOutcome> {
    let permanentCwds: (string | undefined)[] | undefined;
    // An unreadable configuration cannot prove no permanent agent works in the folder.
    try { permanentCwds = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath).roles.map(role => role.cwd); }
    catch { permanentCwds = undefined; }
    return removeTaskWorkspace(input.taskId, this.deletionActor(input.actor), {
      permanentCwds, ...(this.deps.processesUsing ? { processesUsing: this.deps.processesUsing } : {}),
    });
  }

  /** Worker entry: converge an accepted deletion; Cowork is resolved lazily. */
  async settleTaskDeletion(input: {
    actor: { kind: 'internal_worker'; surface: 'cli' }; taskId: string;
  }): Promise<TaskDeletionSettleResult> {
    // Layout resources close first; a failure stays a retryable pending deletion.
    const deleting = (() => { try { return getDeletingTask(input.taskId); } catch { return undefined; } })();
    if (deleting?.layout) await this.layouts().closeAndForget(deleting);
    const result = await settleTaskDeletion({
      taskId: input.taskId,
      cowork: () => {
        // Config resolves only when room work exists: a no-room deletion must
        // settle even with missing or invalid rooms configuration.
        const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
        if (!cfg.rooms)
          throw new ConfigError('rooms: configuration is required before deleting task rooms');
        return this.deps.cowork ? this.deps.cowork(cfg)
          : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
      },
    });
    if (result.deleted && result.previous_state) {
      recordFleetAuditPresentation({ kind: 'task', operation: 'delete', id: result.task_id,
        title: result.title, previousState: result.previous_state, newState: 'deleted',
        revision: new Date().toISOString(), list: 'default', roomId: undefined,
        template: undefined, agents: [] });
    }
    return result;
  }

  private workers() {
    return { ...taskRoomWorkers(this.configurationPath, this.deps.binPath?.()), ...this.deps.workers };
  }

  async launchTaskDeletionWorker(input: {
    taskId: string; waitMs?: number; recoveryHint?: string;
  }): Promise<{ deleted: boolean; pending: boolean; error?: string }> {
    const { taskId } = input;
    const {pending,error} = await continueAccepted({
      waitMs: input.waitMs ?? 10_000, now: this.deps.now, sleep: this.deps.sleep,
      launch: () => this.workers().settleTaskDeletion(taskId),
      observe: () => {
        try {
          const deletion = getDeletingTask(taskId).deletion;
          if (!deletion || deletion.status !== 'pending') throw new TaskStateError('No accepted deletion.');
          return { settled: false, error: deletion.error, error_at: deletion.error_at };
        } catch (error) {
          if (taskDeletionState(taskId) === 'absent') return { settled: true };
          throw error;
        }
      },
      recordFailure: message => recordTaskDeletionError(taskId, message,
        input.recoveryHint ?? `External delete worker failed to start. Repeat the delete request for ${taskId}.`),
    });
    return { deleted: !pending, pending, ...(error ? {error} : {}) };
  }

  async launchRoomDeletionWorker(roomId: string, recorded: boolean, waitMs = 0, recoveryHint?: string) {
    // Cowork can know a room that has never had a local record. Only a
    // previously observed local record can prove completion by disappearing.
    const {pending,error} = await continueAccepted({
      waitMs: recorded ? waitMs : 0, now: this.deps.now, sleep: this.deps.sleep,
      launch: () => this.workers().closeRoom(roomId),
      observe: () => {
        if (!recorded) return { settled: false };
        const room = getRoomRecord(roomId);
        if (room && !room.close) throw new TaskStateError('No accepted room deletion.');
        return {settled: !room, error: room?.close?.error, error_at: room?.close?.error_at};
      },
      recordFailure: message => !recorded ? Promise.resolve() : recordManagedRoomCloseError(roomId, message,
        recoveryHint ?? `External delete worker failed to start. Retry room delete ${roomId}.`),
    });
    return { deleted: !pending, pending, error };
  }

  recordDeletionError(input: {
    actor: TaskRoomActor; taskId: string; error: string; recoveryHint: string;
  }): Promise<TaskRecord> {
    return recordTaskDeletionError(input.taskId, input.error, input.recoveryHint);
  }

  completeTask(input: {actor: TaskRoomActor; taskId: string; outcome?: TaskOutcome}) {
    return this.finishTask(input);
  }

  async finishTask(input: {
    actor: TaskRoomActor; taskId: string; outcome?: TaskOutcome;
  }): Promise<TaskSettlementPlan> {
    let task = readTask(input.taskId);
    if (task.state === 'done' && (task.room_id || task.layout))
      return this.retryArchive(task, input.outcome);
    if (TASK_TERMINAL_STATES.includes(task.state))
      throw new TaskRoomApplicationError(
        'task_terminal_already', 'task already terminal', { task: input.taskId, state: task.state });
    if (task.room_id) (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    if (task.state === 'active') task = persistReviewTask(task.task_id);
    return this.acceptTerminal(task.task_id, 'done', task.room_id, input.outcome);
  }

  private async retryArchive(task: TaskRecord, outcome?: TaskOutcome): Promise<TaskSettlementPlan> {
    if (outcome && outcome.summary !== task.outcome?.summary)
      throw new TaskStateError('The completed mission report cannot be changed.');
    if (task.layout) {
      const layouts = this.layouts();
      if (layouts.runExists(task.layout) && !layouts.view(task)?.closed)
        await layouts.launch(task, 'close');
      return { task, settlementRequired: false };
    }
    return this.acceptTerminal(task.task_id, task.state === 'done' ? 'done' : 'cancelled', task.room_id, task.outcome);
  }

  /** Terminal layout tasks archive their rooms and retire only agents their run created. */
  private async withLayoutCleanup(plan: TaskSettlementPlan): Promise<TaskSettlementPlan> {
    // The task is already terminal; a worker launch failure is recorded on the run for retry.
    if (plan.task.layout && this.layouts().runExists(plan.task.layout))
      await this.layouts().launch(plan.task, 'close').catch(() => {});
    return plan;
  }

  /** Retry terminal layout cleanup for known resources (e.g. after a failed close). */
  async retryTaskLayoutCleanup(input: { actor: TaskRoomActor; taskId: string }) {
    const task = readTask(input.taskId);
    if (!task.layout || !TASK_TERMINAL_STATES.includes(task.state))
      throw new TaskStateError('layout cleanup applies to finished or cancelled layout tasks');
    return this.layouts().launch(task, 'close');
  }

  async cancelTask(input: {
    actor: TaskRoomActor; taskId: string;
  }): Promise<TaskSettlementPlan> {
    const task = readTask(input.taskId);
    if (task.state === 'cancelled' && (task.room_id || task.layout)) return this.retryArchive(task);
    if (!TASK_CANCELLABLE_STATES.includes(task.state))
      throw new TaskStateError(`cannot cancel a '${task.state}' task`);
    if (task.room_id)
      (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    return this.acceptTerminal(input.taskId, 'cancelled', task.room_id);
  }

  /** Continue accepted operations outside the HTTP connection's lifetime. */
  async launchTaskSettlement(taskId: string): Promise<TaskRecord> {
    return (await this.continueTaskSettlement(taskId)).task;
  }

  async continueTaskSettlement(taskId: string, waitMs = 0, recoveryHint?: string) {
    const {snapshot, pending, error} = await continueAccepted({
      waitMs, now: this.deps.now, sleep: this.deps.sleep,
      launch: () => this.workers().settleTask(taskId),
      observe: () => {
        const task = readTask(taskId);
        const intent = task.terminal_intent;
        if (!intent) throw new TaskStateError('No accepted terminal request.');
        return {task, settled: intent.status === 'settled', error: intent.error, error_at: intent.error_at};
      },
      recordFailure: message => recordTaskTerminalIntentError(taskId, message,
        recoveryHint ?? 'The settlement worker could not start. Inspect the task before retrying.'),
    });
    return {task: snapshot.task, pending, error};
  }

  async launchTaskProvisioning(taskId: string): Promise<TaskProvisioningOutcome> {
    const outcome = this.taskProvisioningOutcome(taskId);
    if (outcome.task.layout) return outcome; // layout startup already has its own durable operation/worker
    if (outcome.kind === 'in_progress' && !outcome.next_action) {
      await this.workers().provisionTask(taskId);
    }
    return outcome;
  }

  async settleTask(input: {
    actor: { kind: 'internal_worker'; surface: 'cli' }; taskId: string;
  }): Promise<TaskRecord> {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    if (!cfg.rooms)
      throw new ConfigError('rooms: configuration is required before creating or querying rooms');
    const cowork = this.deps.cowork ? this.deps.cowork(cfg) : createCoworkAdapter({
      configPath: cfg.rooms.cowork?.config,
    });
    return settleTaskTerminalIntent({ taskId: input.taskId, cowork });
  }

  recordSettlementError(input: {
    actor: TaskRoomActor; taskId: string; error: string; recoveryHint: string;
  }): Promise<TaskRecord> {
    return recordTaskTerminalIntentError(input.taskId, input.error, input.recoveryHint);
  }

  async continueTaskProvisioning(input: {
    actor: { kind: 'internal_worker'; surface: 'cli' }; taskId: string;
  }): Promise<TaskProvisioningContinuationResult> {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    let task = readTask(input.taskId);
    let room = task.room_id ? getRoomRecord(task.room_id) : undefined;
    const issues: TaskProvisioningContinuationIssue[] = [];
    if (task.state !== 'provisioning' || task.terminal_intent
        || room?.state === 'closing' || room?.state === 'closed'
        || room?.provisioning_detail === 'member_failed') return {
      kind: 'no_op', task, room, issues,
    };
    if (!room) {
      if (!task.template) return {
        kind: 'provisioning_non_resumable', task, room, issues, reason: 'missing_room',
      };
      try {
        const template = task.execution_plan?.snapshot ?? this.existingTemplate(cfg, task);
        const roomPolicy = task.execution_plan
          ? storedRoomLaunchPolicy(task.execution_plan.room_policy)
          : resolveRoomLaunchPolicy(template, undefined);
        await this.provisionRoom(cfg, task, template, created => {
          task = updateTaskRoom(task.task_id, created.room_id, created.room_identity_cid!);
        }, undefined, roomPolicy);
        task = readTask(task.task_id);
        room = task.room_id ? getRoomRecord(task.room_id) : undefined;
        return { kind: 'provisioning_resumed', task, room, issues: [{ code: 'provisioning_resumed' }] };
      } catch (error) {
        issues.push({ code: 'resume_failed', error: error instanceof Error ? error.message : String(error) });
        return { kind: 'provisioning_resume_failed', task, room, issues };
      }
    }
    if (room.saga.phase === 'attach_owner'
        || room.provisioning_detail === 'waiting_owner_authorization'
        || room.provisioning_detail === 'waiting_owner_invite'
        || room.provisioning_detail === 'owner_cid_mismatch') {
      try {
        await this.reconcileProvisioningOwner(cfg, room.room_id);
        task = readTask(task.task_id);
        room = getRoomRecord(room.room_id);
        if (task.state === 'active' && room?.state === 'active') return {
          kind: 'provisioning_resumed', task, room, issues: [{ code: 'provisioning_resumed' }],
        };
      } catch (error) {
        issues.push({ code: 'resume_failed', error: error instanceof Error ? error.message : String(error) });
        return { kind: 'provisioning_resume_failed', task, room, issues };
      }
    }
    if (!room) return {
      kind: 'provisioning_non_resumable', task, room, issues, reason: 'missing_room',
    };
    if (room.provisioning_detail === 'waiting_cowork') issues.push({ code: 'waiting_cowork' });
    if (room.provisioning_detail === 'waiting_owner_authorization') issues.push({ code: 'waiting_owner_authorization' });
    if (room.provisioning_detail === 'waiting_owner_invite') issues.push({ code: 'waiting_owner_invite' });
    if (room.provisioning_detail === 'owner_cid_mismatch') issues.push({ code: 'owner_cid_mismatch' });
    if (room.provisioning_detail === 'member_failed') issues.push({ code: 'member_failed', stepIndex: room.saga.step_index });
    if (room.provisioning_detail === 'waiting_seats') issues.push({ code: 'waiting_seats' });
    const resumable = ['create_members', 'join_role_groups', 'wait_seats', 'launch_work', 'activate'];
    if (!resumable.includes(room.saga.phase)) return {
      kind: 'provisioning_non_resumable', task, room, issues, reason: 'non_resumable_phase',
    };
    const template = room.template_snapshot;
    if (!template) throw new Error(`room ${room.room_id} has no durable template snapshot`);
    if (!task.template || task.template.name !== template.name
        || task.template.version !== template.version || task.template.content_hash !== template.content_hash)
      throw new Error(`task ${task.task_id} template reference does not match room ${room.room_id}'s durable snapshot`);
    try {
      if (!cfg.rooms)
        throw new ConfigError('rooms: configuration is required before creating or querying rooms');
      const cowork = this.deps.cowork ? this.deps.cowork(cfg) : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
      await (this.deps.provisionMembers ?? provisionMembers)({
        configPath: this.configurationPath, cfg, cowork, roomId: room.room_id, taskId: task.task_id, template,
        binPath: (this.deps.binPath ?? getBinPath)(), brief: task.brief, goal: task.title,
      });
      task = readTask(task.task_id); room = getRoomRecord(room.room_id);
      return { kind: 'provisioning_resumed', task, room, issues: [{ code: 'provisioning_resumed' }] };
    } catch (error) {
      issues.push({ code: 'resume_failed', error: error instanceof Error ? error.message : String(error) });
      return { kind: 'provisioning_resume_failed', task, room, issues };
    }
  }

  private ensureRoomOwner(
    cowork: CoworkAdapter, cfg: FleetConfig, room: RoomOrchestrationRecord, roomCid: string,
    existing?: { role: string; identity_cid: string }, onAuthorizationFailure?: () => void,
  ) {
    const { owner } = cfg.rooms!;
    const taskId = room.task_id;
    return admitRoomOwner(cowork, {
      roomId: room.room_id, roomCid, admitted: !!existing,
      owner: { cid: existing?.identity_cid ?? owner.expected_cid, role: existing?.role ?? owner.role, invite: cfg.ownerInvite },
      register: taskId ? cid => (this.deps.associateRoomNotifications ?? associateRoomNotifications)(taskId, cid) : undefined,
      authorizationFailed: error => {
        onAuthorizationFailure?.();
        setSagaError(room.room_id, error instanceof Error ? error.message : String(error),
          'Ensure ours-cowork 1.3.0 or newer is running and available, then retry the originating task or room create command.',
          'waiting_owner_authorization');
      },
    });
  }

  private async reconcileProvisioningOwner(cfg: FleetConfig, roomId: string): Promise<void> {
    if (!cfg.rooms)
      throw new ConfigError('rooms: configuration is required before creating or querying rooms');
    const cowork = this.deps.cowork ? this.deps.cowork(cfg)
      : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
    const remote = await cowork.recoverRoom(roomId);
    const room = getRoomRecord(roomId);
    if (!room) throw new Error(`room ${roomId} has no durable orchestration record`);
    if (room.state === 'closing' || room.state === 'closed')
      throw new Error(`room ${roomId} is already ${room.state}`);
    const policy = storedRoomLaunchPolicy(room.room_policy);
    if ((remote.anonymous ?? false) !== policy.anonymous) {
      const error = `Cowork anonymity (${String(remote.anonymous ?? false)}) does not match Fleet's durable Room policy (${String(policy.anonymous)})`;
      setSagaError(roomId, error,
        'Do not respawn members. Repair or upgrade Cowork, then retry the originating task.',
        'waiting_cowork');
      throw new Error(error);
    }
    if (room.owner_seat_cid) {
      const ownerCid = canonicalAddress(room.owner_seat_cid);
      const ownerSeat = remote.seats.find(seat =>
        canonicalAddress(seat.identity_cid) === ownerCid && seat.seat_state !== 'removed');
      if (ownerSeat) await this.ensureRoomOwner(cowork, cfg, room, remote.identity_cid, ownerSeat);
      if (room.saga.phase === 'attach_owner') advanceSaga(roomId, 'create_members', 3);
      return;
    }
    const expected = cfg.rooms.owner.expected_cid;
    if (!expected)
      throw new ConfigError('rooms.owner.expected_cid is required before continuing Owner-seat provisioning');
    const existing = (await cowork.getSeats(roomId))
      .find(seat => canonicalAddress(seat.identity_cid) === expected && seat.seat_state !== 'removed');
    const acceptedCid = await this.ensureRoomOwner(cowork, cfg, room, remote.identity_cid, existing);
    setOwnerSeat(roomId, acceptedCid, cfg.ownerInviteFingerprint ?? '');
    advanceSaga(roomId, 'create_members', 3);
  }

  private async acceptTerminal(
    taskId: string, kind: 'done' | 'cancelled', roomId?: string, outcome?: TaskOutcome,
  ): Promise<TaskSettlementPlan> {
    const task = await acceptTaskTerminalIntent({ taskId, kind, roomId, outcome });
    // Every terminal path (complete, finish, cancel) closes a layout task's rooms.
    return this.withLayoutCleanup({ task, settlementRequired: task.terminal_intent?.status === 'pending' && !!roomId });
  }

  listTemplates() {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    return listTemplates(cfg.roomTemplates ?? {});
  }

  getTemplate(name: string) {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    const template = resolveTemplate(name, cfg.roomTemplates ?? {});
    if (!template) throw new TaskRoomApplicationError('template_not_found', 'template not found', { template: name });
    return { ...template, content_hash: hashTemplate(template) };
  }

  validateTemplates(): { template: string; issues: string[] }[] {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    return listTemplates(cfg.roomTemplates ?? {}).flatMap(template => {
      const issues = template.members.flatMap(member => {
        const ref = member.agent_template;
        return cfg.agentTemplates?.[ref]
          ? [] : [`member ${member.slot}: Agent Template '${ref}' not found`];
      });
      return issues.length ? [{ template: `${template.name}@${template.version}`, issues }] : [];
    });
  }

  async listRooms(filter?: { state?: 'active' | 'provisioning' }) {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    if (!cfg.rooms) throw new ConfigError('rooms: configuration is required before creating or querying rooms');
    const cowork = this.deps.cowork ? this.deps.cowork(cfg) : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
    const local = new Map(listRoomRecords().map(room => [room.room_id, room]));
    return (await cowork.listRooms()).filter(room => room.state === 'active' || room.state === 'provisioning')
      .filter(room => { const tracked = local.get(room.room_id);
        return !tracked || tracked.state === 'active' || tracked.state === 'provisioning'; })
      .filter(room => !filter?.state || room.state === filter.state)
      .map(room => ({ ...room, orchestration: local.get(room.room_id) ?? null }));
  }

  private async readRoom(id: string) {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    const orchestration = getRoomRecord(id);
    const archived = orchestration?.state === 'closed' && !!orchestration.task_id;
    const missing = () => new TaskRoomApplicationError('room_not_found', 'room not found', { room: id });
    if (orchestration?.state === 'closing' || (orchestration?.state === 'closed' && !archived))
      throw missing();
    if (!cfg.rooms) throw new ConfigError('rooms: configuration is required before creating or querying rooms');
    const adapter = this.deps.cowork ? this.deps.cowork(cfg) : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
    const room = await adapter.getRoom(id);
    if (!room || room.state === 'closing' || (room.state === 'closed') !== archived) throw missing();
    return { room, orchestration, adapter };
  }

  async getRoomDetail(id: string) {
    const { room, orchestration } = await this.readRoom(id);
    return { room, orchestration };
  }

  async getRoomMembers(id: string) {
    const { room, orchestration, adapter } = await this.readRoom(id);
    return { room, orchestration, members: await adapter.getSeats(id) };
  }

  async requestRoomDeletion(input: { actor: TaskRoomActor; roomId: string }) {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    if (!cfg.rooms) throw new ConfigError('rooms: configuration is required before creating or querying rooms');
    if (this.deps.cowork) this.deps.cowork(cfg);
    else createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
    const room = getRoomRecord(input.roomId);
    if (!room) {
      return { room: undefined, settlementRequired: true as const };
    }
    return { room: await acceptManagedRoomClose(input.roomId), settlementRequired: true as const };
  }

  async settleRoomDeletion(input: {
    actor: { kind: 'internal_worker'; surface: 'cli' }; roomId: string;
  }) {
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    if (!cfg.rooms) throw new ConfigError('rooms: configuration is required before creating or querying rooms');
    const cowork = this.deps.cowork ? this.deps.cowork(cfg)
      : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
    return deleteManagedRoom({ roomId: input.roomId, cowork });
  }

  recordRoomSettlementError(input: {
    actor: TaskRoomActor; roomId: string; error: string; recoveryHint: string;
  }) {
    return recordManagedRoomCloseError(input.roomId, input.error, input.recoveryHint);
  }

  /** Point-in-time health, separate from durable provisioning and lifecycle. */
  async observeTaskReadiness(taskId: string): Promise<{ state: 'ready' } | TaskReadinessIssue> {
    const task = readTask(taskId);
    const room = task.room_id ? getRoomRecord(task.room_id) : undefined;
    try {
      const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
      return await this.observeLiveReadiness(task, room, cfg) ?? { state: 'ready' };
    } catch { return { state: 'unknown', reason: 'readiness_unavailable' }; }
  }

  private async observeLiveReadiness(
    task: TaskRecord, room: RoomOrchestrationRecord | undefined, cfg: FleetConfig,
  ): Promise<TaskReadinessIssue | undefined> {
    if (task.layout) {
      const issue = await this.layouts().readiness(task);
      if (JSON.stringify(readTask(task.task_id)) !== JSON.stringify(task))
        return { state: 'unknown', reason: 'records_changed' };
      return issue;
    }
    const cowork = this.deps.cowork ? this.deps.cowork(cfg, { timeoutMs: 2_000 })
      : createCoworkAdapter({ configPath: cfg.rooms?.cowork?.config, timeoutMs: 2_000 });
    const issue = await taskLiveReadiness(task, room, cowork, this.deps.liveReadiness);
    if (issue) return issue;
    if (JSON.stringify(readTask(task.task_id)) !== JSON.stringify(task)
        || (room && JSON.stringify(getRoomRecord(room.room_id)) !== JSON.stringify(room)))
      return { state: 'unknown', reason: 'records_changed' };
  }

  private async assertTaskLiveReadiness(
    task: TaskRecord, room: RoomOrchestrationRecord | undefined, cfg: FleetConfig,
  ): Promise<void> {
    const issue = await this.observeLiveReadiness(task, room, cfg);
    if (issue) throw new TaskRoomApplicationError('task_not_ready',
      `Task readiness is ${issue.state}: ${issue.reason}. Ask ${ownAgentName()} to inspect the room and member status and choose supported recovery; do not blindly relaunch or reuse invites.`,
      { task: task.task_id, room: task.room_id ?? 'missing', readiness: issue.state,
        reason: issue.reason, ...(issue.member ? { member: issue.member } : {}) });
  }

  async ensureTaskWork(input: {
    expectedAssistantSeal?: string;
    memberReview?: RoomReviewRequest;
    actor: TaskRoomActor; taskId: string; template?: string; members?: MemberOverrides; anonymous?: boolean; deferLayoutStart?: boolean;
  }): Promise<{ task: TaskRecord; status: 'ready' | 'already_active' | 'in_progress' }> {
    requireManualLaunch();
    const cfg = (this.deps.loadConfiguration ?? loadConfig)(this.configurationPath);
    let task = readTask(input.taskId);
    if (input.expectedAssistantSeal !== undefined &&
        (!task.assistant_intent || task.assistant_team?.seal !== input.expectedAssistantSeal))
      throw Error('intent_manual_change');
    const manual = !!task.assistant_intent && input.actor.kind !== 'internal_worker' && task.state === 'backlog' && !task.layout;
    if (task.assistant_intent && !task.layout && !manual) throw new FleetError('conflict', 'This mission requires an approved team.');
    if (templateMission(task)) {
      const plan = task.execution_plan!;
      const { snapshot } = plan;
      const roomPolicy = storedRoomLaunchPolicy(plan.room_policy);
      if ((input.template && ![snapshot.name, snapshot.name + '@' + snapshot.version].includes(input.template)) ||
          (input.members && hashMemberOverrides(input.members) !== plan.overrides_hash) ||
          (input.anonymous !== undefined && input.anonymous !== roomPolicy.anonymous))
        throw new TaskRoomApplicationError('template_mismatch', 'The requested plan differs from this mission.', { task: task.task_id });
      if (['active', 'review'].includes(task.state)) return { task, status: 'already_active' };
      const primary = await reviewPrimaryRoom({
        mission: true, review: input.memberReview, actor: input.actor, cfg, template: snapshot,
        target: taskReviewTarget(task),
      });
      return this.ensureLayoutWork(task, input.deferLayoutStart, primary);
    }
    if (task.layout) {
      if (input.template || input.members || input.anonymous !== undefined)
        throw new FleetError('invalid_request', 'a layout task cannot take a room template or member overrides');
      return this.ensureLayoutWork(task, input.deferLayoutStart);
    }
    const recordedRoom = task.room_id ? getRoomRecord(task.room_id) : undefined;
    const recordedPolicy = storedRoomLaunchPolicy(
      recordedRoom?.room_policy ?? task.execution_plan?.room_policy);
    if (task.room_id && input.anonymous !== undefined && input.anonymous !== recordedPolicy.anonymous)
      throw new TaskRoomApplicationError('template_mismatch',
        'anonymous override does not match the existing Room launch policy', { room: task.room_id });
    if (TASK_TERMINAL_STATES.includes(task.state)) throw new TaskRoomApplicationError(
      'task_terminal', 'task terminal', { task: input.taskId, state: task.state });
    const durableTemplate = task.room_id
      ? getRoomRecord(task.room_id)?.template_snapshot ?? task.execution_plan?.snapshot
      : task.execution_plan?.snapshot;
    const templateRequestMatches = !input.template || (durableTemplate !== undefined
      && (input.template === durableTemplate.name
        || input.template === `${durableTemplate.name}@${durableTemplate.version}`));
    const memberRequestMatches = input.members === undefined || (task.execution_plan !== undefined
      && task.execution_plan.overrides_hash === hashMemberOverrides(input.members));
    const durableRequestMatches = durableTemplate !== undefined
      && templateRequestMatches && memberRequestMatches;
    if (task.state === 'active' && task.room_id) {
      if (input.template || input.members) {
        const pinned = durableTemplate;
        if (!pinned) throw new TaskRoomApplicationError('template_mismatch',
          'active task has no durable execution plan', { room: task.room_id });
        if (durableRequestMatches) {
          await this.assertTaskLiveReadiness(task, recordedRoom, cfg);
          return { task, status: 'already_active' };
        }
        const templateName = input.template ?? pinned.name;
        const definition = resolveTemplate(templateName, cfg.roomTemplates ?? {});
        if (!definition) throw new TaskRoomApplicationError('template_not_found',
          'template not found', { template: templateName });
        const requested = prepareExecutionPlan(definition, cfg, input.members ?? {});
        const pinnedPlanHash = task.execution_plan?.plan_hash ?? pinned.content_hash;
        if (pinned.name !== requested.snapshot.name || pinnedPlanHash !== requested.planHash)
          throw new TaskRoomApplicationError('template_mismatch', 'template mismatch', {
            requested: `${requested.snapshot.name}@${requested.snapshot.version}`, room: task.room_id,
            provisioned: `${pinned.name}@${pinned.version}` });
      }
      await this.assertTaskLiveReadiness(task, recordedRoom, cfg);
      return { task, status: 'already_active' };
    }
    let room = task.room_id ? getRoomRecord(task.room_id) : undefined;
    const durable = room?.template_snapshot ?? task.execution_plan?.snapshot;
    if (durable && (!task.template || task.template.name !== durable.name
      || task.template.version !== durable.version || task.template.content_hash !== durable.content_hash))
      throw new Error(`task ${task.task_id} template reference does not match its durable execution snapshot`);
    const templateName = input.template ?? durable?.name ?? task.template?.name
      ?? cfg.tasks?.default_room_template ?? cfg.rooms?.defaults?.template ?? 'single';
    const storedOverridesMatch = !!(durable && memberRequestMatches);
    const definition = durable && durableRequestMatches ? undefined
      : resolveTemplate(templateName, cfg.roomTemplates ?? {});
    if (input.template && !definition && !durableRequestMatches) throw new TaskRoomApplicationError(
      'template_not_found', 'template not found', { template: templateName });
    if (!durable && !definition) throw new TaskRoomApplicationError(
      'template_not_found', 'template not found', { template: templateName });
    let launchDefinitions: Record<string, import('../config.js').AgentTemplateDefinition> | undefined;
    let preparedPlan = !durable && definition
      ? prepareExecutionPlan(definition, cfg, input.members ?? {}) : undefined;
    let snapshot = durable ?? preparedPlan!.snapshot;
    const roomPolicy = input.anonymous !== undefined
      ? resolveRoomLaunchPolicy(snapshot, input.anonymous)
      : task.execution_plan
        ? storedRoomLaunchPolicy(task.execution_plan.room_policy)
        : resolveRoomLaunchPolicy(snapshot, undefined);
    if (preparedPlan) launchDefinitions = preparedPlan.launchDefinitions;
    if (input.members && Object.keys(input.members).length && !storedOverridesMatch) {
      if (!definition) throw new TaskRoomApplicationError('template_mismatch',
        'member overrides cannot change an existing Room execution plan');
      const prepared = preparedPlan ?? prepareExecutionPlan(definition, cfg, input.members);
      preparedPlan = prepared;
      if (durable && prepared.planHash !== durable.content_hash) throw new TaskRoomApplicationError(
        'template_mismatch', 'member overrides do not match existing execution plan');
      snapshot = prepared.snapshot;
      launchDefinitions = prepared.launchDefinitions;
    }
    if (durable && input.template && definition) {
      const requested = snapshotTemplate(definition, cfg.agentTemplates);
      if (requested.name !== durable.name || requested.content_hash !== durable.content_hash)
        throw new TaskRoomApplicationError('template_mismatch', 'template mismatch', {
          requested: `${requested.name}@${requested.version}`, room: room!.room_id,
          provisioned: `${durable.name}@${durable.version}` });
    }
    if (!input.template && task.template && snapshot.content_hash !== task.template.content_hash) {
      // Pre-execution-plan backlog records used the template-only hash. Accept
      // that exact legacy pin once, then upgrade it to the complete sealed plan.
      const legacyHash = definition
        ? snapshotTemplate(definition, cfg.agentTemplates).content_hash : undefined;
      if (task.template.content_hash !== legacyHash)
        throw new TaskRoomApplicationError('task_template_drift', 'task template drift', {
          template: `${task.template.name}@${task.template.version}` });
    }
    if (task.room_id && room?.template_snapshot
      && (room.template_snapshot.name !== snapshot.name || room.template_snapshot.content_hash !== snapshot.content_hash))
      throw new TaskRoomApplicationError('template_mismatch', 'template mismatch', {
        requested: `${snapshot.name}@${snapshot.version}`, room: task.room_id,
        provisioned: `${room.template_snapshot.name}@${room.template_snapshot.version}` });
    // Already supervised members have their own launch proof. Let retention
    // verify it; that path is never a grant to launch a replacement.
    const retainOnly = Boolean(room && room.member_seats.length > 0 &&
      room.member_seats.length === snapshot.members.reduce((n, m) => n + m.count, 0) &&
      room.member_seats.every(s => s.seat_state === 'active' || s.launch?.state === 'launched'));
    const layout = preparedPlan && !task.room_id && !task.execution_plan && task.state === 'backlog'
      ? templateLayout({ snapshot, room_policy: roomPolicy }) : undefined;
    const primary = retainOnly ? undefined : await reviewPrimaryRoom({
      mission: !!layout,
      review: input.memberReview, actor: input.actor, cfg, template:snapshot, definitions:launchDefinitions,
      target: taskReviewTarget(task,room),
    });
    if (preparedPlan && !task.room_id) {
      const unlock = acquireLaunchSnapshotLock();
      let sealed: TemplateSnapshot | undefined;
      try {
        sealed = sealTemplateSnapshot(snapshot, cfg.agentTemplates ?? {}, launchDefinitions);
        task = updateTaskExecutionPlan(task.task_id, { schema_version: 1, snapshot: sealed,
          room_policy: roomPolicy,
          overrides: preparedPlan.overrides, overrides_hash: preparedPlan.overridesHash,
          plan_hash: preparedPlan.planHash }, manual, layout);
        snapshot = sealed;
      } catch (error) {
        unlock();
        if (sealed?.launch_snapshot_hash) releaseLaunchSnapshot(sealed.launch_snapshot_hash);
        throw error;
      }
      unlock();
      if (task.layout) return this.ensureLayoutWork(task, input.deferLayoutStart, primary);
    } else if (!task.room_id && task.execution_plan && input.anonymous !== undefined) {
      task = updateTaskExecutionPlan(task.task_id, { ...task.execution_plan, room_policy: roomPolicy });
    } else if (!task.template || task.template.name !== snapshot.name || task.template.content_hash !== snapshot.content_hash)
      task = updateTaskTemplate(task.task_id, { name: snapshot.name, version: snapshot.version, content_hash: snapshot.content_hash });
    if (task.state === 'backlog') {
      task = transitionTask(task.task_id);
    }
    if (!task.room_id) {
      try {
        await this.provisionRoom(cfg, task, snapshot, created => {
          task = updateTaskRoom(task.task_id, created.room_id, created.room_identity_cid!);
        }, launchDefinitions, roomPolicy, primary);
        task = readTask(task.task_id);
      } catch (error) {
        if (error instanceof CoworkUnavailableError)
          persistBlockTask(task.task_id, 'Cowork management is unavailable');
        const current = readTask(task.task_id);
        if (!current.room_id || !getRoomRecord(current.room_id)) throw error;
        task = current;
      }
    } else if (task.state === 'provisioning') {
      if (room && (room.saga.phase === 'attach_owner'
          || room.provisioning_detail === 'waiting_owner_authorization'
          || room.provisioning_detail === 'waiting_owner_invite'
          || room.provisioning_detail === 'owner_cid_mismatch')) {
        try {
          await this.reconcileProvisioningOwner(cfg, room.room_id);
          room = getRoomRecord(room.room_id);
        } catch (error) {
          if (error instanceof CoworkUnavailableError)
            persistBlockTask(task.task_id, 'Cowork management is unavailable');
          task = readTask(task.task_id);
          return { task, status: 'in_progress' };
        }
      }
      if (!room || !['create_members','join_role_groups','wait_seats','launch_work','activate'].includes(room.saga.phase))
        throw new TaskRoomApplicationError('task_non_resumable', 'task non-resumable', { task: task.task_id, room: task.room_id });
      try {
        if (!cfg.rooms)
          throw new ConfigError('rooms: configuration is required before creating or querying rooms');
        const cowork = this.deps.cowork ? this.deps.cowork(cfg) : createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
        await (this.deps.provisionMembers ?? provisionMembers)({ configPath: this.configurationPath, cfg, cowork, roomId: room.room_id,
          primaryLaunch: primary?.bind(room), retainOnly,
          taskId: task.task_id, template: snapshot, binPath: (this.deps.binPath ?? getBinPath)(),
          brief: task.brief, goal: task.title });
        task = readTask(task.task_id);
      } catch (error) {
        if (error instanceof CoworkUnavailableError) persistBlockTask(task.task_id, 'Cowork management is unavailable');
        task = readTask(task.task_id);
      }
    }
    const resultingRoom = getRoomRecord(task.room_id!);
    if (task.state === 'active' && resultingRoom?.state === 'active') {
      await this.assertTaskLiveReadiness(task, resultingRoom, cfg);
      return { task, status: 'ready' };
    }
    return { task, status: 'in_progress' };
  }

  private createTemplate(
    cfg: FleetConfig, requested: string | undefined, noRoom: boolean | undefined,
  ): TemplateSnapshot | undefined {
    if (noRoom) return undefined;
    const name = requested
      ?? cfg.tasks?.default_room_template ?? cfg.rooms?.defaults?.template ?? 'team';
    const definition = resolveTemplate(name, cfg.roomTemplates ?? {});
    if (!definition) {
      if (requested) throw new TaskRoomApplicationError(
        'template_not_found', `template not found: ${requested}`,
      );
      return undefined;
    }
  return snapshotTemplate(definition, cfg.agentTemplates);
  }

  private existingTemplate(cfg: FleetConfig, task: TaskRecord): TemplateSnapshot {
    const ref = task.template!;
    const definition = resolveTemplate(ref.name, cfg.roomTemplates ?? {});
  const snapshot = definition ? snapshotTemplate(definition, cfg.agentTemplates) : undefined;
    if (!snapshot || snapshot.content_hash !== ref.content_hash)
      throw new TaskRoomApplicationError(
        'task_template_drift', `task template snapshot no longer matches ${ref.name}@${ref.version}`,
      );
    return snapshot;
  }

  private async provisionRoom(
    cfg: FleetConfig,
    task: Pick<TaskRecord, 'title' | 'brief' | 'key' | 'key_from_migration'> & { task_id?: string; goal?: string },
    template: TemplateSnapshot | undefined,
    onCreated: (room: RoomOrchestrationRecord) => void,
    launchDefinitions?: Record<string, import('../config.js').AgentTemplateDefinition>,
    policy: RoomLaunchPolicy = resolveRoomLaunchPolicy(template, undefined),
    primary?: PrimaryRoomReview,
  ): Promise<RoomOrchestrationRecord> {
    const rooms = cfg.rooms;
    if (!rooms) throw new ConfigError('rooms: configuration is required');
    const attachOwner = rooms.defaults?.attach_owner !== false;
    const cowork = this.deps.cowork ? this.deps.cowork(cfg) : (() => {
      if (!cfg.rooms)
        throw new ConfigError('rooms: configuration is required before creating or querying rooms');
      return createCoworkAdapter({ configPath: cfg.rooms.cowork?.config });
    })();
    // Only tasks keyed at creation lead with the key: a room create interrupted across the
    // upgrade must keep the name its earlier attempt used.
    const roomName = task.task_id ? deriveTaskRoomName(task.title, task.task_id,
      task.key && !task.key_from_migration ? task.key : undefined) : task.title;
    const unlockSnapshot = template ? acquireLaunchSnapshotLock() : undefined;
    let launchTemplate: TemplateSnapshot | undefined;
    let room: RoomOrchestrationRecord;
    let reusedRoom = false;
    try {
      launchTemplate = template ? (template.launch_snapshot_hash ? template
        : sealTemplateSnapshot(template, cfg.agentTemplates ?? {}, launchDefinitions)) : undefined;
      // Room publication window: for a task-bound room, hold the common
      // task-operation lock across remote creation, local record creation, and
      // the task link, so an accepted deletion linearizes strictly before
      // (bounded task_deleting abort) or strictly after (record visible to the
      // deletion scan). Lock order stays launch-snapshot → task-operation.
      const publishRoom = async (): Promise<RoomOrchestrationRecord> => {
        if (task.task_id) {
          const fresh = readTask(task.task_id);
          if (fresh.deletion?.status === 'pending')
            throw new TaskRoomApplicationError('task_deleting',
              `task ${task.task_id} is pending deletion`, { task: task.task_id });
          // A concurrent caller or a restart after local Room publication must
          // reuse the task's one durable room, never create a second workspace/room.
          const candidates = listRoomRecords().filter(record => record.task_id === task.task_id);
          if (candidates.length > 1) throw new Error('ambiguous task room ownership');
          const existing = fresh.room_id ? getRoomRecord(fresh.room_id) : candidates[0];
          if (fresh.room_id && !existing) throw new Error('recorded task room is missing; refusing duplicate creation');
          if (existing) {
            reusedRoom = true;
            // Heal a crash between durable room publication and task linkage.
            // Return a resumable phase, leaving owner admission/member launch to
            // the existing continuation rather than racing the original creator.
            const resumable = ['persist_intent', 'create_room'].includes(existing.saga.phase)
              ? advanceSaga(existing.room_id, attachOwner ? 'attach_owner' : 'create_members', attachOwner ? 2 : 3)
              : existing;
            onCreated(resumable);
            return resumable;
          }
        }
        const requiredRoles = new Map<string, number>();
        if (attachOwner) requiredRoles.set(rooms.owner.role, 1);
        for (const member of launchTemplate?.members ?? [])
          requiredRoles.set(member.role, (requiredRoles.get(member.role) ?? 0) + member.count);
        primary?.guard();
        const created = await cowork.createRoom({
          room_name: roomName, goal: task.goal?.trim() || task.title,
          briefing: task.brief?.trim() || launchTemplate?.contract?.trim() || task.goal?.trim() || task.title,
          quiet_membership: launchTemplate?.room?.quiet_membership,
          anonymous: policy.anonymous,
          activation_requirements: [...requiredRoles].map(([role, count]) => ({ role, count })),
        });
        const record = createRoomRecord({
          room_id: created.room_id, room_name: roomName, room_identity_cid: created.identity_cid,
          task_id: task.task_id, template_snapshot: launchTemplate, room_policy: policy,
        });
        const resumable = advanceSaga(record.room_id,
          attachOwner ? 'attach_owner' : 'create_members', attachOwner ? 2 : 3);
        onCreated(resumable);
        return resumable;
      };
      room = task.task_id
        ? await withFileLock(taskOperationLockPath(task.task_id), publishRoom, {}, TASK_OPERATION_LOCK_STALE_MS)
        : await publishRoom();
    } catch (error) {
      unlockSnapshot?.();
      if (launchTemplate?.launch_snapshot_hash) releaseLaunchSnapshot(launchTemplate.launch_snapshot_hash);
      throw error;
    }
    unlockSnapshot?.();
    if (reusedRoom) return room;
    if (task.task_id) primary?.checkTask(room);
    if (attachOwner) {
      room = advanceSaga(room.room_id, 'attach_owner', 2);
      let authorizationFailed = false;
      try {
        const acceptedCid = await this.ensureRoomOwner(cowork, cfg, room, room.room_identity_cid!, undefined,
          () => { authorizationFailed = true; });
        room = setOwnerSeat(room.room_id, acceptedCid, cfg.ownerInviteFingerprint ?? '');
      } catch (error) {
        if (authorizationFailed) throw error;
        const mismatch = error instanceof CoworkProtocolError && /CID|expected/i.test(error.message);
        setSagaError(room.room_id, error instanceof Error ? error.message : String(error),
          mismatch ? 'Verify rooms.owner.expected_cid and rotate the configured invite if necessary.'
            : 'Rotate rooms.owner.public_invite or public_invite_file, then retry the originating task or room create command.',
          mismatch ? 'owner_cid_mismatch' : 'waiting_owner_invite');
        if (!task.task_id) recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Room',
          id: room.room_id, label: room.room_name, state: room.state, category: 'provision_failed',
          eventId: room.created_at });
        throw error;
      }
    }
    room = advanceSaga(room.room_id, 'create_members', 3);
    if (launchTemplate && (launchTemplate.members.length > 0 || attachOwner)) try {
      room = await (this.deps.provisionMembers ?? provisionMembers)({
        configPath: this.configurationPath, cfg, cowork, roomId: room.room_id, taskId: task.task_id, template: launchTemplate,
        binPath: (this.deps.binPath ?? getBinPath)(), brief: task.brief,
        primaryLaunch: primary?.bind(room),
        goal: task.task_id ? task.title : task.goal,
      });
    } catch (error) {
      if (!task.task_id) recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Room',
        id: room.room_id, label: room.room_name, state: room.state, category: 'provision_failed',
        eventId: room.created_at });
      throw error;
    }
    else if (attachOwner) {
      const now = this.deps.now ?? Date.now;
      const sleep = this.deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
      const deadline = now() + 60_000;
      for (;;) {
        const seats = await cowork.getSeats(room.room_id);
        if (room.owner_seat_cid && seats.some(seat =>
          canonicalAddress(seat.identity_cid) === canonicalAddress(room.owner_seat_cid!)
            && seat.seat_state === 'active')) {
          room = activateRoom(room.room_id);
          break;
        }
        if (now() >= deadline) {
          room = advanceSaga(room.room_id, 'wait_seats', 5, 'waiting_seats');
          break;
        }
        await sleep(250);
      }
    } else room = activateRoom(room.room_id);
    if (!task.task_id && room.state === 'active') recordFleetAuditPresentation({
      kind: 'room', operation: 'activate', eventId: `room-ready:${room.activated_at ?? room.created_at}`,
      id: room.room_id, name: room.room_name, previousState: 'provisioning', newState: 'active',
      revision: room.activated_at ?? room.created_at,
      template: room.template_snapshot ? `${room.template_snapshot.name}@${room.template_snapshot.version}` : undefined,
      anonymous: policy.anonymous, memberCount: room.member_seats.length, ownerAttached: attachOwner,
      participants: [],
    });
    if (!task.task_id && room.state !== 'active') recordFleetAuditPresentation({
      kind: 'lifecycle_failure', resource: 'Room', id: room.room_id, label: room.room_name,
      state: room.state, category: 'provision_pending', eventId: room.created_at,
    });
    if (task.task_id && !launchTemplate?.members.length) activateTask(task.task_id);
    return room;
  }
}
