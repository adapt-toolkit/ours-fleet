import { configuredAgentTemplate } from '../config.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadRoomsConfig, splitRootFor, type AgentTemplateDefinition } from '../config.js';
import { agentDir, stateRoot, defaultConfigPath } from '../paths.js';
import { controlRequest } from '../session/control.js';
import { spawnTemp } from '../spawn.js';
import { layoutSupervisorId, type LayoutControlRequest } from './layout-control.js';
import { RoomLayout, type LayoutInstance, type LayoutSupervisor, type RoomLayoutState } from './layout.js';
import { assertLayoutFile, validLayoutKey, readRoomLayout, readRoomLayouts, type RoomLayoutDefinition } from './layout-config.js';
import { createCoworkAdapter } from './cowork-adapter.js';
import { callRemoteLayoutBinding, type LayoutBindingRequest } from './layout-binding-client.js';
import { readClientProfile } from '../client-profile.js';
import { readTempSupervisor, tempArchiveForCreationAction, tempSupervisorLiveness } from '../temp-lifecycle.js';
import {
  allocateLayoutMemberName, retireOwnedLayoutMember,
} from './layout-member-retirement.js';
import type { LabelCandidate } from './member-naming.js';
import { EMPTY_TASK_LAYOUT, emptyTaskLayout } from './empty-layout.js';

export class NativeLayoutSupervisor implements LayoutSupervisor {
  readonly taskSupervised: boolean;
  readonly id: string;
  constructor(private configPath: string | undefined,
    private runId: string, private templates: Record<string, AgentTemplateDefinition>) {
    mkdirSync(stateRoot(), { recursive: true, mode: 0o700 }); this.id = layoutSupervisorId();
    this.taskSupervised = runId.startsWith('task-') && process.env.OURS_FLEET_SUPERVISOR !== 'none';
  }
  private async request(agent: string, temporary: boolean, request: LayoutControlRequest): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]+$/.test(agent)) throw Error('invalid agent name');
    const response = await controlRequest(agentDir(agent, temporary), { command: 'layout_control', layout: request }, 60_000);
    if (!response.ok) throw Error(response.error ?? 'layout control rejected'); return response.result;
  }
  async inspect(agent: string, temporary: boolean): Promise<LayoutInstance> {
    return await this.request(agent, temporary, { action: 'inspect' }) as LayoutInstance;
  }
  private call(i: LayoutInstance, request: LayoutBindingRequest): Promise<unknown> {
    if (i.remote) return callRemoteLayoutBinding(i, request, readClientProfile().expectedInstanceId);
    if (i.supervisor !== this.id || !i.agent || typeof i.temporary !== 'boolean') throw Error('invalid local layout binding');
    return this.request(i.agent, i.temporary, { ...request, instance: i });
  }
  async verify(i: LayoutInstance): Promise<void> { await this.call(i, { action: 'verify' }); }
  get durableAssignments() { return this.runId.startsWith('task-'); }
  async recoverSpawn(key: string): Promise<LayoutInstance|undefined> {
    const taskId=this.runId.slice(5);
    const action=this.runId+':'+key;
    const {recordedMemberName}=await import('./task-state.js');
    const name=recordedMemberName(taskId,'layout:'+action);
    // Name allocation precedes any attempt to spawn. Never substitute a different name.
    if(!name)return;
    const dir=agentDir(name,true);
    if(tempArchiveForCreationAction(name,action))throw Error('reconciliation required: inspect archived participant '+name);
    if(!existsSync(dir))return;
    const owner=readTempSupervisor(dir)?.taskOwner;
    if(owner?.taskId!==taskId || owner.creationActionId!==action ||
       owner.layout?.runId!==this.runId || owner.layout.participant!==key ||
       !(await import('../task-supervision.js')).taskSupervisorMayRun(name))
      throw Error('reconciliation required: verify the original participant '+name);
    const result=await this.inspect(name,true);
    if(result.agent!==name || !result.temporary || result.supervisor!==this.id)throw Error('TASK_LAYOUT_OWNER_MISMATCH');
    return result;
  }
  async spawn(key: string, template: string, snapshot?: AgentTemplateDefinition,
    labels: LabelCandidate[] = [], recheck?: () => void,
    refuseBeforeLaunch?: (cause: Error) => never,
    review?: import('./member-review.js').MemberReview): Promise<LayoutInstance> {
    recheck?.();
    const definition = snapshot ?? this.templates[template];
    if (!definition) throw Error(`agent template not found in run snapshot: ${template}`);
    // The first allocation is durable on the task; recovery reuses it once its durability is confirmed.
    // Labels come from the run snapshot only.
    const name = allocateLayoutMemberName(this.runId, key, labels);
    const taskId = this.runId.startsWith('task-') ? this.runId.slice(5) : undefined;
    const task = taskId ? (await import('./task-state.js')).getTask(taskId) : undefined;
    if (task && task.layout?.run_id !== this.runId) throw Error('TASK_LAYOUT_OWNER_MISMATCH');
    if (task?.layout && task.execution_plan && !review)
      throw Error('Start this mission with its saved template and current agent choices.');
    let agentDefinition=definition;
    const originalSeat = task?.assistant_team?.seats.some(seat => seat.key === key);
    if (task?.assistant_intent && !originalSeat && !review)
      throw Error('A new team member requires its own reservation.');
    if (task?.assistant_intent && originalSeat) {
      if(!recheck)throw Error('team_launch_missing_approval');
      const {seatTemplate}=await import('../application/team-launch.js');
      recheck();
      agentDefinition=seatTemplate(task,key,definition,true);
    }
    const options: import('../spawn.js').SpawnOpts = { name, temp: true, configPath: this.configPath, agentDefinition: agentDefinition ? configuredAgentTemplate(agentDefinition, template) : undefined,
      ...(task ? { taskOwner: { taskId: task.task_id, layout: { runId: this.runId, participant: key },
        creationActionId: `${this.runId}:${key}` } } : {}),
      creationActionId: `${this.runId}:${key}`, surface: review ? 'web' : 'cli' };
    const bin = fileURLToPath(new URL('../cli.js', import.meta.url));
    if (review) {
      if (!task || originalSeat || !recheck || !refuseBeforeLaunch || review.roleId !== name)
        throw Error('Member launch does not match the reviewed role.');
      const { createReviewedRoomMember } = await import('../application/role-creation-service.js');
      await createReviewedRoomMember(options, bin, review.preview, recheck, refuseBeforeLaunch);
    } else await spawnTemp(options, bin, undefined, { guard: recheck, refuseBeforeLaunch });
    const deadline = Date.now() + 120_000; let last: unknown;
    while (Date.now() < deadline) {
      try { return await this.inspect(name, true); } catch (e) { last = e; }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw Error(`layout agent startup not confirmed: ${name}: ${String(last)}`);
  }
  async join(i: LayoutInstance, invite: string, roomCid: string, membership?: { roomId: string; role: string }): Promise<void> {
    if (i.remote) {
      if (!membership) throw Error('cross-Fleet join requires room ID and role');
      await this.call(i, { action: 'join', roomCid, roomId: membership.roomId, roomRole: membership.role });
      return;
    }
    await this.call(i, { action: 'join', invite, roomCid });
    const cowork = createCoworkAdapter();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const rooms = await cowork.listRooms();
      if (rooms.some(r => r.identity_cid === roomCid && r.seats.some(s => s.identity_cid === i.cid && s.seat_state !== 'removed'))) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('room admission not observed');
  }
  async assign(i: LayoutInstance, assignment: import('./layout.js').LayoutAssignment): Promise<void> {
    if(this.durableAssignments && i.temporary && i.agent && !i.remote && i.supervisor===this.id) {
      await this.request(i.agent,true,{action:'assign',instance:i,assignment,once:true});
      return;
    }
    await this.call(i, { action: 'assign', assignment });
  }
  async retire(i: LayoutInstance): Promise<void> {
    if (i.remote) throw Error('cannot retire a borrowed cross-Fleet instance');
    if (i.supervisor !== this.id || !i.agent || !/^[A-Za-z0-9_-]+$/.test(i.agent) || i.temporary !== true)
      throw Error('invalid local temporary layout instance');
    if (!this.runId.startsWith('task-')) {
      const dir = agentDir(i.agent, true);
      const stopped = async () => !existsSync(dir) || await tempSupervisorLiveness(dir) === 'stopped';
      if (await stopped()) return;
      try { await this.call(i, { action: 'retire' }); }
      catch (error) { if (!await stopped()) throw error; }
      return;
    }
    const snapshot = JSON.parse(readFileSync(layoutRunPath(this.runId), 'utf8')) as RoomLayoutState;
    const owned = Object.entries(snapshot.participants).filter(([, participant]) => participant.owned
      && participant.instance?.agent === i.agent && JSON.stringify(participant.instance) === JSON.stringify(i));
    if (owned.length !== 1) throw Error('LAYOUT_MEMBER_NOT_OWNED');
    await retireOwnedLayoutMember(i, this.runId, owned[0][0], {}, owned[0][1].task_supervised);
  }
}
export const layoutRunPath = (id: string): string => {
  if (!validLayoutKey(id)) throw Error('invalid layout run ID');
  const root = join(stateRoot(), 'layouts'); mkdirSync(root, { recursive: true, mode: 0o700 });
  assertLayoutFile(root, true); return join(root, id + '.json');
};
function taskLayoutOwner(id: string) {
  return /^task-([0-9a-z]{9}[0-9a-f]{8})$/.exec(id)?.[1];
}

/** Standalone commands have no mission journal or task admission. */
export function standaloneLayout(id: string | undefined, configPath?: string) {
  const owner = id && taskLayoutOwner(id);
  if (owner)
    throw Error(`This layout belongs to a mission. Use its room controls. Inspect it with ours-fleet task show ${owner}. If the mission record is missing or corrupt, preserve the files for manual review.`);
  return new RoomLayoutService(configPath);
}

export class RoomLayoutService {
  constructor(private configPath?: string) {}
  list(): Record<string, RoomLayoutDefinition> {
    const layouts = readRoomLayouts(join(splitRootFor(this.configPath ?? defaultConfigPath()), 'room_layouts'), []);
    const cfg = loadConfig(this.configPath);
    for (const [name, layout] of Object.entries(layouts)) for (const participant of Object.values(layout.participants))
      if (participant.agent_template && !cfg.agentTemplates?.[participant.agent_template])
        throw Error(`room layout ${name}: agent template not found: ${participant.agent_template}`);
    return layouts;
  }
  /** Reads only the named file, so an unrelated broken layout cannot block this one. */
  definition(name: string, requireModels = false): RoomLayoutDefinition {
    if (name === EMPTY_TASK_LAYOUT) return emptyTaskLayout();
    if (!validLayoutKey(name)) throw Error(`room layout not found: ${name}`);
    const root = join(splitRootFor(this.configPath ?? defaultConfigPath()), 'room_layouts');
    const files = existsSync(root) ? (assertLayoutFile(root, true), readdirSync(root).filter(f => f === `${name}.yaml` || f === `${name}.yml`)) : [];
    if (files.length > 1) throw Error(`duplicate room layout: ${name}`);
    if (!files.length) throw Error(`room layout not found: ${name}`);
    const def = readRoomLayout(join(root, files[0]));
    const cfg = loadConfig(this.configPath);
    for (const participant of Object.values(def.participants)) {
      if (!participant.agent_template) continue;
      const template = cfg.agentTemplates?.[participant.agent_template];
      if (!template) throw Error(`room layout ${name}: agent template not found: ${participant.agent_template}`);
      if (requireModels) configuredAgentTemplate(template, participant.agent_template);
    }
    return def;
  }
  supervisor(id = 'inspect', templates: Record<string, AgentTemplateDefinition> = {}): NativeLayoutSupervisor {
    return new NativeLayoutSupervisor(this.configPath, id, templates);
  }
  owner(): import('./layout.js').LayoutOwner | undefined {
    const rooms = loadRoomsConfig(this.configPath);
    if (rooms.defaults?.attach_owner === false) return undefined;
    return { cid: rooms.owner.expected_cid, role: rooms.owner.role ?? 'Owner', invite: rooms._invite?.value };
  }
  private engine(id: string, cleanup = false): RoomLayout {
    const path = layoutRunPath(id); if (existsSync(path)) assertLayoutFile(path);
    let guard: ReturnType<typeof import('../application/team-launch.js').teamGuard> | undefined;
    return new RoomLayout(path, () => createCoworkAdapter(), this.supervisor(id),
      cleanup ? undefined : this.owner(), this.beforeOwner(id), async (state, effect) => {
        guard ??= (await import('../application/team-launch.js')).teamGuard(id, this.configPath);
        return guard(state, effect);
      });
  }
  /** A task's layout rooms attempt notification registration before Owner admission. */
  private beforeOwner(id: string): ((roomCid: string) => Promise<void>) | undefined {
    const taskId = taskLayoutOwner(id);
    return taskId ? async roomCid => (await import('../notifications/mission-ownership.js')).associateRoomNotifications(taskId, roomCid) : undefined;
  }
  open(id: string, cleanup = false): RoomLayout {
    const engine = this.engine(id, cleanup);
    engine.snapshot(); // Check existence and JSON now. Mutations read again under lock.
    return engine;
  }
  /** `scope` lets an owner (e.g. a Task) snapshot an adjusted definition and pin agent working directories. */
  async create(name: string, bindings: Record<string, LayoutInstance> = {}, id = `run-${randomUUID()}`,
    scope: { roleLabels?: Record<string, string>; templates?: Record<string, AgentTemplateDefinition>; source?: RoomLayoutDefinition; definition?: (source: RoomLayoutDefinition) => RoomLayoutDefinition; cwd?: string } = {}): Promise<{ id: string; state: RoomLayoutState }> {
    const cfg = loadConfig(this.configPath);
    // A caller that already verified the source passes it, so no second read can race an edit.
    const source = scope.source ?? this.definition(name);
    const definition = scope.definition ? scope.definition(structuredClone(source)) : source;
    const templates: Record<string, AgentTemplateDefinition> = {};
    const roleLabels: Record<string, string> = {};
    for (const [key, participant] of Object.entries(definition.participants)) {
      if (bindings[key] || !participant.agent_template) continue;
      const template = (scope.templates ?? cfg.agentTemplates)?.[participant.agent_template];
      if (!template) throw Error(`agent template not found: ${participant.agent_template}`);
      configuredAgentTemplate(template, participant.agent_template);
      templates[participant.agent_template] = { ...structuredClone(template), ...(scope.cwd && !(scope.roleLabels && template.cwd) ? { cwd: scope.cwd } : {}) };
      const roleRef = (scope.roleLabels ?? cfg.agentTemplateRoleRefs)?.[participant.agent_template];
      if (roleRef) roleLabels[participant.agent_template] = roleRef;
    }
    const engine = this.engine(id);
    await engine.create(definition, layoutSupervisorId(), bindings, templates, roleLabels);
    return { id, state: engine.snapshot() };
  }
}
