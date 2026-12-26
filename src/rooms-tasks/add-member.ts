import { requireManualLaunch } from '../application/team-authority.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import { canonicalJson } from '../canonical-json.js';
import type { FleetConfig } from '../config.js';
import { stateRoot } from '../paths.js';
import { allocateTaskMemberNames, getTask, TaskStateError } from './task-state.js';
import { getRoomRecord } from './room-state.js';
import { prepareExecutionPlan } from './member-overrides.js';
import { sealTemplateSnapshot } from './templates.js';
import { assertMemberNameAvailable, provisionMembers } from './provision.js';
import type { CoworkAdapter } from './cowork-adapter.js';
import type { TaskLayouts } from '../application/task-layouts.js';
import { EMPTY_TASK_LAYOUT, EMPTY_TASK_ROOM } from './empty-layout.js';
import { allocateLayoutMemberName } from './layout-member-retirement.js';
import { validLayoutKey } from './layout-config.js';

export class MemberAdditionRejected extends TaskStateError { readonly accepted=false; }
/** A one-off harness/model/effort for this member only; no Brain is saved. Omitted model/effort keep the harness default. */
export interface ManualBrain { harness: string; session?: string; model?: string; effort?: string }
/** `brain` omitted: the member uses its Agent Template's own Brain, unchanged. */
export interface AddMemberRequest { configurationRevision?: string; requestId: string; slot: string; role: string; brain?: string | { inline: ManualBrain }; agentTemplate: string }
const MANUAL_KEYS = ['harness', 'session', 'model', 'effort'];
const text = (v: unknown, max = 128): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
/** No Brain, a saved Brain name, or exactly one manual harness/model/effort. */
export function validMemberBrain(brain: unknown): brain is AddMemberRequest['brain'] {
  if (brain === undefined || text(brain)) return true;
  const inline = (brain as { inline?: unknown } | null)?.inline as Record<string, unknown> | undefined;
  return Boolean(brain) && typeof brain === 'object' && Object.keys(brain as object).join() === 'inline'
    && Boolean(inline) && typeof inline === 'object' && !Array.isArray(inline)
    && Object.keys(inline!).every(key => MANUAL_KEYS.includes(key)) && text(inline!.harness)
    && ['session', 'model', 'effort'].every(key => inline![key] === undefined || text(inline![key]));
}
/** The member override: a saved Brain by name, or the manual triple as this member's own inline Brain. */
function brainOverride(brain: AddMemberRequest['brain']) {
  if (brain === undefined) return {};
  if (typeof brain === 'string') return { brain };
  const { harness, session, model, effort } = brain.inline;
  return { overrides: { brain: { inline: { harness, session: session ?? 'acp',
    ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) } } } };
}
interface Receipt { target?:string; requestId:string; taskId:string; roleId:string; hash:string; state:'running'|'succeeded'|'attention'|'failed'; error?:string }
const running = new Set<string>();
function pathFor(taskId:string, requestId:string) {
  if (!/^[a-z0-9]{10,40}$/.test(taskId) || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new TaskStateError('Invalid task or request ID');
  return join(stateRoot(),'member-additions',taskId,requestId+'.json');
}
// The receipt belongs to the task's specific room incarnation. Older records
// still carry task and request IDs, but cannot authorize a new launch.
function memberTarget(task: ReturnType<typeof getTask>, layouts?: TaskLayouts) {
  const view = task.layout && layouts?.view(task);
  const mission = view?.rooms.find(room => room.key === EMPTY_TASK_ROOM);
  const classic = !task.layout && task.room_id ? getRoomRecord(task.room_id) : undefined;
  const roomId = mission?.room_id ?? classic?.room_id;
  const cid = mission?.identity_cid ?? classic?.room_identity_cid;
  if (!roomId || !cid || (task.layout
      ? task.layout.name !== EMPTY_TASK_LAYOUT || view?.run_id !== task.layout.run_id
      : classic?.task_id !== task.task_id || cid !== task.room_identity_cid))
    throw new TaskStateError('Member request target is unavailable');
  return createHash('sha256').update(canonicalJson([task.task_id, task.layout?.run_id ?? null, roomId, cid])).digest('hex');
}
export function memberAddition(taskId:string,requestId:string, layouts?: TaskLayouts, expectedHash?: string) {
  const task = getTask(taskId);
  const path=pathFor(taskId,requestId);
  if(!existsSync(path))throw new TaskStateError('Member request not found');
  const receipt=JSON.parse(readFileSync(path,'utf8')) as Receipt;
  const {hash, target, ...view}=receipt;
  if (receipt.taskId !== taskId || receipt.requestId !== requestId
      || (target !== undefined && memberTarget(task, layouts) !== target))
    throw new TaskStateError('Member request target changed');
  if (expectedHash !== undefined && hash !== expectedHash)
    throw new TaskStateError('Request ID was already used with different settings');
  return receipt.state==='running'&&!running.has(path) ? {...view,state:'attention',error:'The server stopped observing this launch. Inspect the existing agent before any recovery.'} : view;
}
interface MemberInputs { cfg: FleetConfig; cowork?: CoworkAdapter }
export async function requestMemberAddition(input: {
  taskId: string; request: AddMemberRequest; configPath?: string; binPath: string;
  provision?: typeof provisionMembers; layouts?: TaskLayouts;
  guard?: () => void;
  prepare: (request: AddMemberRequest) => Promise<MemberInputs>;
}) {
  const {request:r,taskId}=input;
  requireManualLaunch();
  if(!r || typeof r.slot!=='string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(r.slot)
      || ![r.role,r.agentTemplate].every(v=>text(v)) || !validMemberBrain(r.brain))
    // No receipt lookup has happened yet: this request ID may already be accepted.
    throw new TaskStateError('Slot, Role and Agent Template are required; Brain must be a saved Brain or a harness, model and effort');
  const path=pathFor(taskId,r.requestId);
  const hash=createHash('sha256').update(canonicalJson(r)).digest('hex');
  mkdirSync(join(stateRoot(),'member-additions',taskId),{recursive:true,mode:0o700});
  return withFileLock(path+'.lock',async()=>{
    input.guard?.();
    if (existsSync(path)) return memberAddition(taskId, r.requestId, input.layouts, hash);
    // Never re-run an admission check, rebuild the Cowork client or read a
    // possibly edited manifest to discover an already accepted receipt.
    const { cfg, cowork } = await input.prepare(r);
    input.guard?.();
    const task=getTask(taskId);const room=task.room_id&&getRoomRecord(task.room_id);
    if (task.layout?.name === EMPTY_TASK_LAYOUT && input.layouts) {
      if (!validLayoutKey(r.slot)) throw new MemberAdditionRejected('Invalid member name');
      const view = input.layouts.view(task);
      if (!['active', 'review'].includes(task.state) || task.terminal_intent || task.deletion?.status === 'pending'
        || view?.rooms.find(room => room.key === EMPTY_TASK_ROOM)?.state !== 'active' || view.uncertain || view.closing)
        throw new MemberAdditionRejected('Adding an agent requires an active task room');
      if (view.participants.some(p => p.key === r.slot)) throw new MemberAdditionRejected('This member slot already exists');
      if (r.slot === (cfg.rooms?.owner.role ?? 'Owner')) throw new MemberAdditionRejected('A member cannot use the Owner role');
      const definition = (() => {
        try {
          const plan = prepareExecutionPlan({ name: 'additional-member', version: 1, description: 'Additional task participant',
            members: [{ slot: r.slot, role: r.slot, count: 1, agent_template: r.agentTemplate }] }, cfg,
          { [r.slot]: { role: r.role, ...brainOverride(r.brain), ...(task.workspace ? { cwd: task.workspace.path } : {}) } });
          return Object.values(plan.launchDefinitions)[0];
        } catch (error) { throw new MemberAdditionRejected(error instanceof Error ? error.message : 'Invalid member configuration'); }
      })();
      const receipt: Receipt = { taskId, requestId: r.requestId, target: memberTarget(task, input.layouts),
        roleId: allocateLayoutMemberName(task.layout.run_id, r.slot, [
          { label: r.role, source: 'role_override' },
          { label: cfg.agentTemplateRoleRefs?.[r.agentTemplate], source: 'template_ref' },
          { label: r.slot, source: 'participant_key' }]), hash, state: 'running' };
      const save = () => { replaceFileAtomically(path, JSON.stringify(receipt)+'\n', 0o600); publishFleetResourceCommit(path); };
      save(); running.add(path);
      void input.layouts.addMember(task, { key: r.slot, role: r.slot, requestId: r.requestId, hash, definition }).then(() => {
        receipt.state = 'succeeded';
      }).catch(() => { receipt.state = 'attention'; receipt.error = 'Member launch is not confirmed. Inspect the task layout and agent before recovery.'; })
        .finally(() => { try { save(); } finally { running.delete(path); } }).catch(() => { running.delete(path); });
      return memberAddition(taskId, r.requestId, input.layouts);
    }
    if(!room || !['active','review'].includes(task.state) || task.terminal_intent || room.state!=='active'
        || room.task_id!==taskId || room.room_identity_cid!==task.room_identity_cid)
      throw new MemberAdditionRejected('Adding an agent requires an active task room');
    // Keyed tasks take the next durable role ordinal; unkeyed tasks keep the legacy one-per-slot name.
    const allocationKey=`add:${r.requestId}`;
    const roleId=allocateTaskMemberNames(taskId,[{allocationKey,candidates:[
      {label:r.role,source:'role_override'},
      {label:cfg.agentTemplateRoleRefs?.[r.agentTemplate],source:'template_ref'},
      {label:r.role,source:'room_role'},{label:r.slot,source:'slot'}]}],assertMemberNameAvailable)?.[0]
      ??`${taskId.slice(0,8)}-${r.slot}-1`;
    if(room.member_seats.some(s=>s.role_name===roleId))throw new MemberAdditionRejected('This member slot already exists');
    const plan=(()=>{try{return prepareExecutionPlan({name:'additional-member',version:1,description:'Additional task participant',
      contract:room.template_snapshot?.contract,members:[{slot:r.slot,role:r.role,count:1,agent_template:r.agentTemplate}]},cfg,
      {[r.slot]:{role:r.role,...brainOverride(r.brain)}});}catch(error){throw new MemberAdditionRejected(error instanceof Error?error.message:'Invalid member configuration');}})();
    const template=sealTemplateSnapshot(plan.snapshot,cfg.agentTemplates??{},plan.launchDefinitions);
    const receipt:Receipt={taskId,requestId:r.requestId,roleId,hash,target:memberTarget(task),state:'running'};
    const save=()=>{replaceFileAtomically(path,JSON.stringify(receipt)+'\n',0o600);publishFleetResourceCommit(path);};
    save();running.add(path);
    void (input.provision??provisionMembers)({cfg,cowork:cowork!,configPath:input.configPath,binPath:input.binPath,
      taskId,roomId:room.room_id,template,goal:task.title,brief:task.brief,append:true,allocationKey}).then(result=>{
        const seat=result.member_seats.find(s=>s.role_name===roleId);
        receipt.state=seat?.seat_state==='active'&&getTask(taskId).member_roles.some(m=>m.name===roleId)?'succeeded':'attention';
        if(receipt.state==='attention')receipt.error='Admission is not confirmed. Inspect the existing launch; no automatic retry was made.';
      }).catch(()=>{receipt.state='failed';receipt.error='Member launch failed. Inspect the task and agent logs before recovery.';})
      .finally(()=>{try{save();}finally{running.delete(path);}}).catch(()=>{running.delete(path);});
    return memberAddition(taskId,r.requestId);
  });
}
