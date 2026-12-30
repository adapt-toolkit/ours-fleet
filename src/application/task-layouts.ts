import { loadConfig } from '../config.js';
import { reviewPrimaryRoom, taskReviewTarget } from '../rooms-tasks/primary-room-review.js';
import { requireManualLaunch } from './team-authority.js';
import { publishFleetResourceCommit } from './resource-observer.js';
/** Task ↔ Room Layout bridge.
 * A layout task owns exactly one Room Layout run, `task-<task_id>`, snapshotted
 * from the named source layout with task context added to every room contract.
 * Room opening and closing reuse the #199 engine in detached workers; each
 * operation's outcome is recorded beside the run so HTTP callers can observe it.
 */
import { randomUUID } from 'node:crypto';
import { incarnationEnded, processIncarnation, type ProcessIncarnation } from '../process-incarnation.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { layoutDefinitionHash } from '../rooms-tasks/layout-config.js';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import { assertLayoutFile, type RoomLayoutDefinition } from '../rooms-tasks/layout-config.js';
import { getTask as readTask, activateTask, blockTask } from '../rooms-tasks/task-state.js';
import { stateRoot } from '../paths.js';
import { launchFleetWorker } from '../rooms-tasks/external-worker.js';
import { layoutSupervisorId } from '../rooms-tasks/layout-control.js';
import { layoutRunPath, RoomLayoutService } from '../rooms-tasks/layout-service.js';
import { currentRoomSpec, type RoomLayoutState } from '../rooms-tasks/layout.js';
import { FleetError } from './errors.js';
import type { TaskLayoutLink, TaskRecord } from '../rooms-tasks/types.js';
import { allocateLayoutMemberName, ownedLayoutRetirementSeats } from '../rooms-tasks/layout-member-retirement.js';
import { eraseMemberArtifacts } from '../rooms-tasks/erasure.js';
import { assertTaskRegistrationsAbsent } from '../supervisor/catalog.js';
import { missionRoomKey, supportsMissionAdditions, templateMission, templateRun } from '../rooms-tasks/template-layout.js';
import { roomAuthorityRules } from '../rooms-tasks/member-startup.js';
import { EMPTY_TASK_LAYOUT, EMPTY_TASK_ROOM } from '../rooms-tasks/empty-layout.js';

export type TaskLayoutOperation = 'start' | 'open' | 'close-room' | 'close';
export interface TaskLayoutOperationRecord {
  /** Only the worker holding the current ID may update the record. */
  id: string; operation: TaskLayoutOperation; room?: string;
  status: 'launching' | 'running' | 'succeeded' | 'failed';
  error?: string; updated_at: string;
}
export interface TaskLayoutRoomView {
  key: string; goal: string; members: string[]; roles?: Record<string, string>;
  state: 'declared' | 'provisioning' | 'active' | 'closed';
  room_id?: string; identity_cid?: string; ready: string[];
}
export interface TaskLayoutView {
  name: string; run_id: string; created: boolean;
  closed: boolean; closing: boolean; uncertain?: string;
  rooms: TaskLayoutRoomView[];
  owner_attached?: boolean; anonymous?: boolean;
  participants: Array<{ key: string; participant?: string; room?: string; agent_template?: string; owned: boolean; retired: boolean;
    /** Taken off the mission; `removing` while its seat or process still needs cleanup. */
    removed?: true; removing?: true; agent?: string; cid?: string }>;
  operation?: TaskLayoutOperationRecord;
}

export { layoutDefinitionHash } from '../rooms-tasks/layout-config.js';

/** Always-current brief for layout participants; rooms may open long after the run snapshot.
 * It lives in Fleet's private layout state, never in the agent-writable task workspace. */
export function taskBriefPath(task: Pick<TaskRecord, 'task_id'>): string {
  return layoutRunPath(`task-${task.task_id}`).replace(/\.json$/, '.brief.md');
}
export function writeTaskBrief(task: Pick<TaskRecord, 'task_id' | 'title' | 'brief'>): void {
  const path = taskBriefPath(task); // layoutRunPath verified the private directory
  if (existsSync(path)) assertLayoutFile(path);
  replaceFileAtomically(path, `# ${task.title}\n\nTask ${task.task_id}\n\n${task.brief?.trim() ?? ''}\n`, 0o600);
}

/** Task context reaches every participant through the room contract (briefing text).
 * The contract references the brief file instead of copying the brief, so later edits reach later rooms. */
export function taskScopedDefinition(definition: RoomLayoutDefinition, task: Pick<TaskRecord, 'task_id' | 'title' | 'brief' | 'workspace'>): RoomLayoutDefinition {
  const preamble = [
    `Task ${task.task_id}: ${task.title}`,
    ...(task.workspace ? [`Task workspace: ${task.workspace.path}`] : []),
    `Current task brief: ${taskBriefPath(task)} (kept up to date by Fleet; read it before starting work)`,
  ].join('\n');
  for (const room of Object.values(definition.rooms))
    room.contract = room.contract ? `${preamble}\n\nRoom contract:\n${room.contract}` : preamble;
  return definition;
}

const ROOM_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;
interface RunProvenance { task_id: string; source_hash: string; scoped_hash: string }

/** Opening rooms requires a started, live task; checked again by the worker before any side effect. */
export function assertLayoutOpenable(task: TaskRecord): void {
  if (task.deletion?.status === 'pending') throw new FleetError('conflict', 'task is being deleted; its layout rooms cannot be opened');
  if (task.terminal_intent || ['done', 'cancelled', 'failed'].includes(task.state))
    throw new FleetError('conflict', 'task is closing or closed; its layout rooms cannot be opened');
  if (task.state !== 'active' && task.state !== 'review')
    throw new FleetError('conflict', `start the task before opening rooms (state '${task.state}')`);
}

export class TaskLayouts {
  constructor(private configPath?: string, private deps: {
    service?: RoomLayoutService;
    launch?: (args: string[], operation: string) => Promise<void>;
    binPath?: () => string | undefined;
  } = {}) {}

  private service(): RoomLayoutService { return this.deps.service ?? new RoomLayoutService(this.configPath); }

  private operationPath(runId: string): string { return join(stateRoot(), 'layouts', `${runId}.op.json`); }
  private provenancePath(runId: string): string { return layoutRunPath(runId).replace(/\.json$/, '.provenance.json'); }
  /** Serializes run creation, worker preconditions and deletion's removal of the run. */
  private withTaskLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    return withFileLock(layoutRunPath(runId).replace(/\.json$/, '.task.lock'), fn);
  }

  /** Lock in the same order as startup and cleanup. Discard only a private,
   * unused snapshot after the caller has verified the new owner reply and task.
   * If interrupted before the task write, ensureRun rebuilds the old snapshot. */
  async withTeamRevision<T>(taskId: string, change: (discard: (task: TaskRecord) => void) => T): Promise<T> {
    const runId = 'task-' + taskId, path = layoutRunPath(runId);
    return this.withTaskLock(runId, () => withFileLock(this.operationPath(runId) + '.lock', () =>
      withFileLock(path + '.lock', () => change(task => {
        const locked = () => { throw Error('intent_team_locked'); };
        if (task.task_id !== taskId || !task.assistant_intent || !task.assistant_team ||
            task.layout?.run_id !== runId || task.member_roles.length || task.room_id ||
            task.workspace_removal || !['backlog', 'provisioning'].includes(task.state)) return locked();
        const op = this.readOperation(runId);
        if (op && (op.operation !== 'start' || op.status !== 'failed')) return locked();
        if (!existsSync(path)) return;
        this.verifyProvenance(task);
        const state = this.service().open(runId, true).snapshot();
        if (state.controller !== layoutSupervisorId() || state.closed || state.closing || state.uncertain ||
            state.order.length || Object.keys(state.additional_members ?? {}).length ||
            Object.values(state.rooms).some(r => r.native || r.deleted || r.ready.length || r.owner_ready || r.state !== 'provisioning') ||
            Object.keys(state.participants).length !== task.assistant_team.seats.length ||
            task.assistant_team.seats.some(({key}) => {
              const seat = state.participants[key];
              return !seat?.owned || seat.instance || seat.retired;
            })) return locked();
        rmSync(path);
      }))));
  }

  /** Resolve a layout for task creation: it must exist, parse and reference known Agent Templates. */
  resolve(name: string, requireModels = false): { name: string; definition_hash: string } {
    return { name, definition_hash: layoutDefinitionHash(this.service().definition(name, requireModels)) };
  }

  runExists(link: TaskLayoutLink): boolean { return existsSync(layoutRunPath(link.run_id)); }

  /** Idempotent: reuse a run whose provenance matches this task, or snapshot one from the pinned source. */
  async ensureRun(task: TaskRecord, precondition?: (current: TaskRecord) => void): Promise<void> {
    const link = task.layout;
    if (!link) throw Error(`task ${task.task_id} has no layout`);
    await this.withTaskLock(link.run_id, async () => {
      const current = readTask(task.task_id);
      precondition?.(current);
      writeTaskBrief(current);
      if (this.runExists(link)) { this.verifyProvenance(current); return; }
      const service = this.service();
      const team = current.assistant_intent
        ? (await import('./team-launch.js')).assistantLayout(current, this.configPath) : undefined;
      const template = templateMission(current) ? templateRun(current) : undefined;
      const source = team?.source ?? template?.source ?? service.definition(link.name);
      // A team's layout is generated by Fleet, so an upgrade may word it differently.
      if (!team && layoutDefinitionHash(source) !== link.definition_hash)
        throw Error(`room layout ${link.name} changed before this task's layout run was created; create a new task to use the edited layout`);
      const scoped = taskScopedDefinition(structuredClone(source), current);
      if (link.name === EMPTY_TASK_LAYOUT) scoped.rooms[EMPTY_TASK_ROOM].goal = current.brief?.trim() || current.title;
      if (template) {
        const room = scoped.rooms[EMPTY_TASK_ROOM];
        room.goal = current.title;
        room.contract = [room.contract, roomAuthorityRules({
          anonymous: room.anonymous, ownerSeatCid: service.owner()?.cid ?? null,
        })].join('\n');
      }
      const provenance: RunProvenance = { task_id: current.task_id, source_hash: link.definition_hash, scoped_hash: layoutDefinitionHash(scoped) };
      // Provenance precedes the run: a crash in between is re-derived from the same pinned source.
      replaceFileAtomically(this.provenancePath(link.run_id), JSON.stringify(provenance), 0o600);
      await service.create(link.name, {}, link.run_id, { source: scoped, cwd: current.workspace?.path, templates: team?.templates ?? template?.templates, roleLabels: template?.roleLabels });
    });
  }

  // An active Empty task can still have an interrupted manual addition. This
  // path only settles a reservation. It cannot grant an agent launch.
  async recoverAddition(task: TaskRecord): Promise<void> {
    const link = task.layout;
    if (
      !link || !supportsMissionAdditions(task) ||
      !['active', 'review'].includes(task.state)
    )
      return;
    await this.withTaskLock(link.run_id, async () => {
      const current = readTask(task.task_id);
      assertLayoutOpenable(current);
      if (
        current.layout?.run_id !== link.run_id ||
        !supportsMissionAdditions(current) ||
        current.deletion
      )
        throw new FleetError('conflict', 'Task changed.');
      this.verifyProvenance(current);
      const engine = this.service().open(link.run_id);
      const state = engine.snapshot();
      if (
        state.rooms[missionRoomKey(current)]?.state !== 'provisioning' ||
        !Object.keys(state.additional_members ?? {}).some(
          (key) => !state.participants[key]?.instance,
        )
      )
        return;
      const { settleUnstartedAddition } = await import('../rooms-tasks/add-member.js');
      await engine.recoverAddition(layoutSupervisorId(), missionRoomKey(current), (slot, entry) =>
        settleUnstartedAddition(current.task_id, link.run_id, slot, entry, this), link.name !== EMPTY_TASK_LAYOUT,
      );
    });
  }

  /** Starting a mission initializes every room and its required agents before Active. */
  async initializeRooms(task: TaskRecord, primary?: import('../rooms-tasks/primary-room-review.js').PrimaryRoomReview): Promise<void> {
    await this.recoverAddition(task);
    await this.withTaskLock(task.layout!.run_id, async () => {
      const current = readTask(task.task_id);
      if (current.deletion?.status === 'pending' || current.terminal_intent || !['provisioning', 'active'].includes(current.state))
        throw new FleetError('conflict', 'task is no longer starting; its room cannot be opened');
      this.verifyProvenance(current);
      const engine = this.service().open(task.layout!.run_id);
      const state = engine.snapshot();
      const rooms = Object.keys(state.definition.rooms);
      const review: import('../rooms-tasks/layout.js').LayoutSeatReview | undefined =
        templateMission(current) && primary ? (key, id, definition, labels) => {
          primary.guard();
          const name = allocateLayoutMemberName(current.layout!.run_id, key, labels);
          return primary.layoutSeat(current, id, name, definition);
        } : undefined;
      // A retry can have stopped in a later room. Never infer permission
      // to relaunch a manually added seat from a mission start.
      const pending = rooms.filter((key) => state.rooms[key]?.state === 'provisioning');
      if (state.uncertain && pending.length === 1 && !Object.keys(state.additional_members ?? {}).length) {
        await engine.activate(layoutSupervisorId(), pending[0], true, review);
        rooms.splice(rooms.indexOf(pending[0]), 1);
      }
      for (const key of rooms) await engine.activate(layoutSupervisorId(), key, false, review);
    });
  }

  async addMember(task: TaskRecord, input: Omit<import('../rooms-tasks/layout.js').LayoutAddition,'room'>): Promise<void> {
    const link = task.layout!;
    await this.withTaskLock(link.run_id, async () => {
      const current = readTask(task.task_id);
      assertLayoutOpenable(current);
      this.verifyProvenance(current);
      if (!supportsMissionAdditions(current) || current.layout?.run_id !== link.run_id)
        throw new FleetError('conflict', 'Mission membership changed.');
      await this.service().open(link.run_id).addMember(layoutSupervisorId(),
        { ...input, room: missionRoomKey(current) }, link.name !== EMPTY_TASK_LAYOUT);
    });
  }

  /** Repeatable: an interrupted removal continues from its saved step. */
  async removeMember(task: TaskRecord, key: string): Promise<void> {
    await this.recoverAddition(task);
    const link = task.layout!;
    await this.withTaskLock(link.run_id, async () => {
      const current = readTask(task.task_id);
      assertLayoutOpenable(current);
      this.verifyProvenance(current);
      if (!supportsMissionAdditions(current) || current.layout?.run_id !== link.run_id)
        throw new FleetError('conflict', 'Mission membership changed.');
      // Leaving needs no owner invitation or launch account, so neither can block it.
      await this.service().open(link.run_id, true).removeMember(layoutSupervisorId(), key);
    });
  }

  private verifyProvenance(task: TaskRecord): void {
    const link = task.layout!, path = this.provenancePath(link.run_id);
    let provenance: RunProvenance | undefined;
    try { assertLayoutFile(path); provenance = JSON.parse(readFileSync(path, 'utf8')); } catch { /* missing or untrusted */ }
    const snapshot = this.service().open(link.run_id, true).snapshot();
    if (!provenance || provenance.task_id !== task.task_id || provenance.source_hash !== link.definition_hash
        || provenance.scoped_hash !== layoutDefinitionHash({ version: 1, ...snapshot.definition } as RoomLayoutDefinition))
      throw Error(`layout run ${link.run_id} does not match this task's pinned layout; inspect it before continuing`);
  }

  readOperation(runId: string): TaskLayoutOperationRecord | undefined {
    const saved = this.workerOperation(runId);
    if (!saved) return;
    const { launchSelection: _private, ...record } = saved;
    return record;
  }

  private workerOperation(runId: string): (TaskLayoutOperationRecord & { launchSelection?: string }) | undefined {
    const path = this.operationPath(runId);
    try {
      if (!existsSync(path)) return;
      const {worker,...record}: TaskLayoutOperationRecord & {worker?:ProcessIncarnation & {pid:number}} =
        JSON.parse(readFileSync(path, 'utf8'));
      // Never publish PID/boot data. A lock being free alone does not establish worker death.
      if (record.operation === 'start' && record.status === 'running' && worker &&
          Number.isSafeInteger(worker.pid) && worker.pid > 0) {
        let ended = incarnationEnded(worker.pid, worker);
        try { process.kill(worker.pid, 0); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') ended = true; }
        if (ended) return {...record,status:'failed',error:'The startup worker exited. Retry the same task to check its saved steps.'};
      }
      return record;
    } catch { return undefined; }
  }

  /** Update only the still-current operation; a superseded or forgotten one is never resurrected. */
  private updateOperation(runId: string, record: Omit<TaskLayoutOperationRecord, 'updated_at'>): Promise<boolean> {
    return withFileLock(this.operationPath(runId) + '.lock', () => {
      if (this.readOperation(runId)?.id !== record.id) return false;
      this.writeOperation(runId, record); return true;
    });
  }

  private writeOperation(runId: string, record: Omit<TaskLayoutOperationRecord, 'updated_at'> & { launchSelection?: string }): void {
    layoutRunPath(runId); // validates the ID and creates the private layouts directory
    const worker = record.operation === 'start' && record.status === 'running'
      ? {pid:process.pid,...processIncarnation(process.pid)} : undefined;
    replaceFileAtomically(this.operationPath(runId), JSON.stringify({ ...record, worker, updated_at: new Date().toISOString() }), 0o600);
    publishFleetResourceCommit(this.operationPath(runId));
  }

  /** Sanitized read model: no Agent Template snapshots, owner fingerprints or session internals. */
  async readiness(task: TaskRecord) {
    this.verifyProvenance(task);
    return this.service().open(task.layout!.run_id, true).readiness();
  }

  view(task: TaskRecord): TaskLayoutView | undefined {
    const link = task.layout;
    if (!link) return undefined;
    const base = { name: link.name, run_id: link.run_id, operation: this.readOperation(link.run_id) };
    if (!this.runExists(link)) return { ...base, created: false, closed: false, closing: false, rooms: [], participants: [] };
    const state: RoomLayoutState = this.service().open(link.run_id, true).snapshot();
    return {
      ...base, created: true, closed: state.closed, closing: Boolean(state.closing),
      owner_attached: !!state.owner && Object.values(state.rooms).some(room => room.owner_ready && room.state === 'active'),
      anonymous: Object.values(state.definition.rooms).every(room => room.anonymous),
      ...(state.uncertain ? { uncertain: state.uncertain } : {}),
      rooms: Object.entries(state.definition.rooms).map(([key, spec]) => {
        const room = state.rooms[key];
        const { members, roles } = currentRoomSpec(state, key);
        return {
          key, goal: spec.goal, members,
          ...(roles && Object.keys(roles).length ? { roles } : {}),
          state: room?.state ?? 'declared', ready: [...(room?.ready ?? [])],
          ...(room?.native ? { room_id: room.native.room_id, identity_cid: room.native.identity_cid } : {}),
        };
      }),
      participants: Object.entries(state.participants).map(([key, p]) => ({
        key, ...(p.participant ? { participant: p.participant, room: p.room } : {}),
        agent_template: state.definition.participants[p.participant ?? key]?.agent_template ?? state.additional_members?.[key]?.template, owned: p.owned, retired: Boolean(p.retired),
        ...(p.removed ? { removed: true as const, ...(p.left_rooms && (p.retired || !p.owned) ? {} : { removing: true as const }) } : {}),
        ...(p.instance?.agent ? { agent: p.instance.agent } : {}), ...(p.instance?.cid ? { cid: p.instance.cid } : {}),
      })),
    };
  }

  /** Accept an operation and run it in a detached worker; the outcome is recorded for polling. */
  async launch(task: TaskRecord, operation: TaskLayoutOperation, room?: string, launchSelection?: string): Promise<TaskLayoutOperationRecord> {
    if (operation === 'start' || operation === 'open') requireManualLaunch();
    const link = task.layout;
    if (!link) throw Error(`task ${task.task_id} has no layout`);
    if (!['start', 'close'].includes(operation) && (!room || !ROOM_KEY.test(room))) throw new FleetError('invalid_request', 'a valid room key is required');
    if (room) {
      const definition = this.runExists(link) ? this.service().open(link.run_id, true).snapshot().definition : undefined;
      if (definition && !Object.hasOwn(definition.rooms, room)) throw new FleetError('resource_not_found', `unknown layout room: ${room}`);
    }
    const record = { id: randomUUID(), operation, ...(room ? { room } : {}), status: 'launching' as const };
    let accepted = false;
    const selected = await withFileLock(this.operationPath(link.run_id) + '.lock', () => {
      const current = this.readOperation(link.run_id);
      // Full close always proceeds: terminal cleanup must not wait behind an open; the engine lock serializes them.
      if (operation === 'start' && current?.operation === 'start' && ['launching', 'running'].includes(current.status) && Date.now() - Date.parse(current.updated_at) < 10 * 60_000)
        return current;
      if (operation !== 'close' && current && ['launching', 'running'].includes(current.status) && Date.now() - Date.parse(current.updated_at) < 10 * 60_000)
        throw new FleetError('conflict', `layout operation already in progress: ${current.operation}${current.room ? ' ' + current.room : ''}`);
      this.writeOperation(link.run_id, { ...record, launchSelection });
      accepted = true;
      return record;
    });
    if (!accepted) return selected as TaskLayoutOperationRecord;
    const args = ['task', '_layout', task.task_id, operation, ...(room ? [room] : []), '--operation-id', record.id];
    const launch = this.deps.launch
      ?? ((cli: string[], name: string) => launchFleetWorker(cli, name, this.configPath, this.deps.binPath?.()));
    try { await launch(args, `task-layout-${task.task_id}`); }
    catch (error) {
      await this.updateOperation(link.run_id, { ...record, status: 'failed', error: `worker failed to start: ${String((error as Error).message ?? error)}` });
      throw error;
    }
    return this.readOperation(link.run_id)!;
  }

  /** Worker body. Errors are recorded and rethrown; unknown engine outcomes stay in run state for inspection. */
  /** Without an ID (direct CLI use) the worker claims a new current operation. */
  async run(task: TaskRecord, operation: TaskLayoutOperation, room?: string, operationId?: string): Promise<void> {
    if (operation === 'start' || operation === 'open') requireManualLaunch();
    const link = task.layout;
    if (!link) throw Error(`task ${task.task_id} has no layout`);
    const record = { id: operationId ?? randomUUID(), operation, ...(room ? { room } : {}) };
    const templateStart = operation === 'start' && templateMission(task);
    const selection = await withFileLock(this.operationPath(link.run_id) + '.lock', () => {
      const current = this.workerOperation(link.run_id);
      if (operation === 'start' && (operationId || templateStart)) {
        if (!operationId || current?.id !== operationId || current.operation !== 'start' || current.status !== 'launching')
          throw new FleetError('conflict', 'startup worker superseded');
      }
      if (!operationId || current?.id === operationId)
        this.writeOperation(link.run_id, { ...record, status: 'running' });
      return current?.launchSelection;
    });
    try {
      await this.perform(task, operation, room, templateStart ? { selection, id: record.id } : undefined);
      await this.updateOperation(link.run_id, { ...record, status: 'succeeded' });
    } catch (error) {
      await this.updateOperation(link.run_id, { ...record, status: 'failed', error: (error as Error).message ?? String(error) });
      throw error;
    }
  }

  private async perform(task: TaskRecord, operation: TaskLayoutOperation, room?: string,
    deferred?: { selection?: string; id: string }): Promise<void> {
    const link = task.layout!;
    if (operation === 'start') {
      try {
        let primary;
        if (deferred && task.execution_plan?.snapshot.members.length) {
          if (!deferred.selection) throw Error('Missing start settings. Retry Start for this mission.');
          const assertCurrent = () => {
            const op = this.readOperation(link.run_id);
            if (op?.id !== deferred.id || op.operation !== 'start' || op.status !== 'running')
              throw new FleetError('conflict', 'startup worker superseded');
          };
          primary = await reviewPrimaryRoom({
            mission: true, actor: { kind: 'internal_worker', surface: 'cli' },
            deferred: { selection: deferred.selection, assertCurrent },
            cfg: loadConfig(this.configPath), template: task.execution_plan.snapshot,
            target: taskReviewTarget(task),
          });
        }
        await this.initializeRooms(task, primary);
        if (readTask(task.task_id).state !== 'active') activateTask(task.task_id);
      } catch (error) {
        const current = readTask(task.task_id);
        if (current.state === 'provisioning' && !current.terminal_intent && current.deletion?.status !== 'pending')
          blockTask(task.task_id, `layout startup failed: ${(error as Error).message}`);
        throw error;
      }
      return;
    }
    if (operation === 'open') {
      // Re-read under the task-layout lock: a deletion or terminal action accepted after HTTP admission wins.
      await this.ensureRun(task, assertLayoutOpenable);
      // If deletion removed the run since, fail rather than recreate it.
      if (!this.runExists(link)) throw new FleetError('conflict', 'task layout run was removed');
      await this.recoverAddition(task);
      await this.service().open(link.run_id).activate(layoutSupervisorId(), room!);
      return;
    }
    if (!this.runExists(link)) return; // nothing was created, nothing to close
    const engine = this.service().open(link.run_id, true);
    if (operation === 'close-room') {
      if (!engine.snapshot().rooms[room!]?.native) return; // declared but never opened
      await engine.closeRoom(layoutSupervisorId(), room!);
    } else await engine.close(layoutSupervisorId());
  }

  /** Deletion: close every layout resource, then remove the run and its operation record. */
  async closeAndForget(task: Pick<TaskRecord, 'task_id' | 'layout'>): Promise<void> {
    const link = task.layout;
    if (!link) return;
    if (this.runExists(link)) {
      const engine = this.service().open(link.run_id, true);
      await engine.delete(layoutSupervisorId());
      const state = engine.snapshot();
      const rooms = Object.values(state.rooms).flatMap(room => room.native ? [room.native.room_id] : []);
      assertTaskRegistrationsAbsent(task.task_id);
      await eraseMemberArtifacts('task', task.task_id, ownedLayoutRetirementSeats(state, link.run_id), rooms);
    }
    assertTaskRegistrationsAbsent(task.task_id);
    await this.withTaskLock(link.run_id, async () => {
      for (const path of [layoutRunPath(link.run_id), this.provenancePath(link.run_id), taskBriefPath(task)])
        rmSync(path, { force: true });
      await withFileLock(this.operationPath(link.run_id) + '.lock', () => rmSync(this.operationPath(link.run_id), { force: true }));
    });
  }
}
