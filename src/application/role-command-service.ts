import { requireManualLaunch } from './team-authority.js';
import { LifecycleJournal } from './lifecycle-journal.js';
import { continuation } from './continuation.js';
import { randomUUID } from 'node:crypto';
import { loadConfig, type ResolvedRole } from '../config.js';
import { instructionsPending, pendingReplacement, cancelFreshSession, savedConversationId, replacementConfirmed } from '../assistant-chat/session-binding.js';
import { effectivePermissionMode } from '../permissions.js';
import type { ConfirmedSetting } from '../session/types.js';
import { up, restartRoles, type OpsDeps } from '../ops.js';
import { FleetError, normalizeError } from './errors.js';
import { RoleRepository } from './role-repository.js';
import { agentDir } from '../paths.js';
import { isDurableSession, readTempSupervisor, resumeDurableSession, stopTempSupervisor } from '../temp-lifecycle.js';
import type { RoleStatus } from './types.js';

function requireContinuation(config: ReturnType<typeof loadConfig>, id:string) {
  const role = config.roles.find(r=>r.name===id);
  if (role && pendingReplacement(agentDir(id)))
    throw new FleetError('conflict','A new conversation is pending. Cancel that request in App session settings before resuming the old conversation.');
  if (role) continuation(role);
}

export interface RestartBatchPlan {
  readonly roleIds: readonly string[];
  readonly mode: 'keep' | 'fresh';
  readonly config: ReturnType<typeof loadConfig>;
  readonly configPath?: string;
}

/** Shared restart kernel. Receipt policy and surface rendering stay with callers. */
export class RoleLifecycleService {
  constructor(private readonly options: RoleCommandOptions) {}

  async prepareRestart(input: {
    roleIds: string[]; mode: 'keep' | 'fresh'; config?: ReturnType<typeof loadConfig>;
  }): Promise<RestartBatchPlan> {
    const config = input.config ?? loadConfig(this.options.configPath);
    const selected = input.roleIds.length ? input.roleIds : config.roles.map(role => role.name);
    for (const roleId of selected) {
      if (config.agentTemplates?.[roleId] && !config.roles.some(role => role.name === roleId))
        throw new FleetError('capability_unavailable',
          `'${roleId}' is an inert Agent Template; lifecycle commands target only persistent fleet/agents instances`);
      if (!config.roles.some(role => role.name === roleId))
        throw new FleetError('role_not_found', `no such role '${roleId}'`);
      const role = await this.options.repository.get(roleId);
      if (!role) throw new FleetError('role_not_found', `no such role '${roleId}'`);
      if (role.lifetime !== 'permanent')
        throw new FleetError('capability_unavailable', 'lifecycle is unavailable for temporary/orphan roles');
    }
    if (input.mode==='keep') for(const id of selected) requireContinuation(config,id);
    return Object.freeze({
      roleIds: Object.freeze([...input.roleIds]), mode: input.mode, config,
      ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
    });
  }

  async executeRestart(plan: RestartBatchPlan,onReplacement?:OpsDeps["onReplacement"]): Promise<void> {
    if(plan.mode==='keep')
      for(const id of plan.roleIds.length ? plan.roleIds : plan.config.roles.map(role=>role.name))
        requireContinuation(plan.config,id);
    await (this.options.restart ?? restartRoles)(
      plan.config, [...plan.roleIds], onReplacement ? {...this.options.ops,onReplacement} : this.options.ops, plan.mode, plan.configPath,
    );
  }

  status(roleId: string): Promise<RoleStatus> { return this.options.status(roleId); }
}

/** Adapter-facing batch entry point used by CLI and detached Messenger workers. */
export async function executeRestartBatch(
  lifecycle: Pick<RoleLifecycleService, 'prepareRestart' | 'executeRestart'>,
  input: { roleIds: string[]; mode: 'keep' | 'fresh'; config?: ReturnType<typeof loadConfig> },
): Promise<RestartBatchPlan> {
  const plan = await lifecycle.prepareRestart(input);
  await lifecycle.executeRestart(plan);
  return plan;
}

export type LifecycleAction = 'start' | 'stop' | 'restart_resume' | 'restart_fresh' | 'cancel_fresh';
export interface CommandReceipt {
  actionId: string;
  roleId: string;
  action: LifecycleAction;
  acceptedAt: string;
  applied?:ConfirmedSetting[];
  instructionsPending?:boolean;
  expectedRequest?:string;
  replacementPending?:boolean;
  startupFailure?:'permissions'|'adapter'|'circuit';
  completedAt?: string;
  state: 'accepted' | 'running' | 'succeeded' | 'failed' | 'uncertain';
  error?: ReturnType<FleetError['toJSON']>;
  postcondition?: Pick<RoleStatus, 'overall' | 'observedAt'>;
}

function appliedSettings(role:ResolvedRole,after:RoleStatus['session'],matches?:ModelMatcher):ConfirmedSetting[] {
  const result:ConfirmedSetting[]=[];
  if(role.model && after.confirmed?.includes('model') && after.runtimeModel?.value &&
    (role.model===after.runtimeModel.value || matches?.(role,after.runtimeModel.value)))
    result.push('model');
  if(role.effort && after.confirmed?.includes('effort') && role.effort===after.reasoningEffort?.value)
    result.push('effort');
  if(after.confirmed?.includes('permissions') && after.permissionMode) {
    const expected=effectivePermissionMode(role);
    if(expected.fleetMode===after.permissionMode.fleetMode && expected.nativeMode===after.permissionMode.nativeMode)
      result.push('permissions');
  }
  return result;
}

type ModelMatcher=(role:ResolvedRole,observed:string)=>boolean;
export interface RoleCommandOptions {
  modelMatchers?:Readonly<Record<string,ModelMatcher>>;
  repository: RoleRepository;
  ops: OpsDeps;
  configPath?: string;
  status(roleId: string): Promise<RoleStatus>;
  onProgress?: (receipt: CommandReceipt) => void;
  restart?: typeof restartRoles;
  restartTimeoutMs?:number;
  restartPollMs?:number;
  lifecycle?: RoleLifecycleService;
}

interface Command {
  roleId: string;
  action: LifecycleAction;
  actionId?: string;
  confirmation?: string;
  expectedRequest?:string;
  guard?: () => void;
}

type Target = 'durable' | 'permanent';

export class RoleCommandService {
  private readonly journal = new LifecycleJournal();
  // Only for callers following an active object in this process. Never used as the retry ledger.
  private readonly active = new Map<string,CommandReceipt>();
  readonly lifecycle: RoleLifecycleService;
  constructor(private readonly options: RoleCommandOptions) {
    this.lifecycle = options.lifecycle ?? new RoleLifecycleService(options);
  }

  private target(config: ReturnType<typeof loadConfig>, id:string, action:LifecycleAction): Target {
    if (config.roles.some(role=>role.name===id)) {
      if (action==='start') continuation(config.roles.find(role=>role.name===id)!);
      if (action==='restart_resume') requireContinuation(config,id);
      return 'permanent';
    }
    if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) && isDurableSession(agentDir(id,true))) {
      if (readTempSupervisor(agentDir(id,true))?.taskOwner)
        throw new FleetError('capability_unavailable','This session belongs to its mission.');
      if (action!=='start' && action!=='stop')
        throw new FleetError('capability_unavailable','A session can be stopped and started again; fresh restart applies only to agents.');
      return 'durable';
    }
    if (config.agentTemplates?.[id]) throw new FleetError('capability_unavailable',
      "'"+id+"' is an inert Agent Template; lifecycle commands target only persistent fleet/agents instances");
    throw new FleetError('role_not_found',"no such role '"+id+"'");
  }

  private replay(input:Command, prior:CommandReceipt) {
    input.guard?.();
    if (prior.roleId!==input.roleId || prior.action!==input.action || prior.expectedRequest!==input.expectedRequest)
      throw new FleetError('idempotency_conflict','action ID already belongs to another operation');
    return this.active.get(prior.actionId) ?? prior;
  }

  async execute(input:Command): Promise<CommandReceipt> {
    if (input.action!=='stop') requireManualLaunch();
    const actionId=input.actionId ?? randomUUID();
    if (typeof actionId!=='string' || !actionId || actionId.length>256)
      throw new FleetError('invalid_request','Invalid action ID.');
    if (input.action==='cancel_fresh') {
      if(input.confirmation!==input.roleId || typeof input.expectedRequest!=='string' || !input.expectedRequest)
        throw new FleetError('invalid_request','Confirm the exact pending replacement and role.');
    } else if(input.expectedRequest!==undefined) throw new FleetError('invalid_request','Unexpected replacement ID.');
    const prior=this.get(actionId);
    if (prior) return this.replay(input,prior);
    const config=loadConfig(this.options.configPath);
    const target=this.target(config,input.roleId,input.action);
    if (target==='permanent') {
      const role=await this.options.repository.get(input.roleId);
      if (!role) throw new FleetError('role_not_found',"no such role '"+input.roleId+"'");
      if (role.lifetime!=='permanent')
        throw new FleetError('capability_unavailable','lifecycle is unavailable for temporary/orphan roles');
    }
    if (input.action==='restart_fresh' && input.confirmation!==input.roleId)
      throw new FleetError('invalid_request','fresh restart requires the exact role name');
    if(input.action==='cancel_fresh' && pendingReplacement(agentDir(input.roleId))!==input.expectedRequest)
      throw new FleetError('stale_state','The replacement request has changed.');
    const receipt:CommandReceipt={
      ...(input.action==='cancel_fresh'?{expectedRequest:input.expectedRequest}:{}),
      actionId,roleId:input.roleId,action:input.action,acceptedAt:new Date().toISOString(),state:'accepted',
    };
    const accepted=this.journal.admit(receipt,input.guard);
    if (accepted!==receipt) return this.replay(input,accepted);
    this.active.set(actionId,receipt);
    void this.journal.serial(receipt.roleId,()=>this.run(receipt,target,input.guard))
      .catch(()=>{
        // A failed lock or final journal write cannot establish the outcome.
        receipt.state='uncertain';
        if(receipt.applied)receipt.applied=[];
        receipt.completedAt=new Date().toISOString();
        try { this.publish(receipt); } catch { /* Leave the prior disk claim in place. */ }
      })
      .finally(()=>this.active.delete(actionId));
    return receipt;
  }

  get(actionId:string):CommandReceipt|undefined {
    return this.journal.get(actionId);
  }
  private publish(receipt:CommandReceipt) {
    this.journal.update(receipt);
    try { this.options.onProgress?.(structuredClone(receipt)); }
    catch { /* A disconnected observer cannot cancel or repeat a command. */ }
  }
  // A backend restart acknowledges a process. Only the new adapter can prove readiness.
  private async sample(id:string,ms:number) {
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      return await Promise.race([
        this.options.status(id),
        new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),ms)}),
      ]);
    }catch { return undefined; }
    finally { clearTimeout(timer); }
  }

  private async observeRestart(receipt:CommandReceipt,role:ResolvedRole,before:RoleStatus|undefined,
    saved:string|null,token?:string) {
    const dir=agentDir(receipt.roleId);
    const fresh=receipt.action==='restart_fresh';
    const old=before?.session;
    const deadline=performance.now()+(this.options.restartTimeoutMs??35_000);
    do {
      const status=await this.sample(receipt.roleId,Math.max(1,deadline-performance.now()));
      if(fresh)receipt.replacementPending=!!pendingReplacement(dir);
      if(status && performance.now()<=deadline) {
        receipt.postcondition={overall:status.overall,observedAt:status.observedAt};
        const {session:next,restart}=status;
        const changed=next?.evidence==='authoritative' && !!next.generation && next.generation!==old?.generation;
        const circuit=restart?.circuit==='open' && (before?.restart?.circuit!=='open' ||
          restart.openedAt!==before.restart.openedAt);
        const denial=restart?.startupFailure && restart.updatedAt!==before?.restart?.updatedAt
          ? restart.startupFailure : undefined;
        if(circuit || denial || (changed && next.readiness==='failed')) {
          receipt.startupFailure=denial ?? (circuit?'circuit':'adapter');
          receipt.error=new FleetError('backend_failure',receipt.startupFailure==='permissions'
            ? 'Session startup failed. The adapter did not confirm the permission mode.'
            : circuit?'The supervisor stopped retrying after repeated startup failures.'
            : 'Session startup failed. Check the adapter and the saved settings.').toJSON();
          receipt.state='failed';
          return;
        }
        if(changed && status.supervisor.liveness==='running' && next.reachability==='online' &&
          ['idle','running','awaiting_permission'].includes(next.readiness) &&
          next.runningHarness===role.harness && next.backend===role.session && next.sessionId &&
          !pendingReplacement(dir)) {
          const prior=saved??old?.sessionId;
          const previousKnown=old?.evidence==='authoritative' && !!old.generation && !!old.sessionId;
          const match=fresh
            ? next.sessionId!==prior && next.sessionId!==old?.sessionId &&
              (token ? replacementConfirmed(dir,role,token,next.sessionId) : previousKnown)
            : (previousKnown || (old?.reachability==='offline' && !!saved)) &&
              next.sessionId===prior && (!old?.sessionId || old.sessionId===prior);
          if(match) {
            receipt.applied=appliedSettings(role,next,this.options.modelMatchers?.[role.harness]);
            receipt.instructionsPending=instructionsPending(dir,role);
            receipt.state='succeeded';
            return;
          }
        }
      }
      const remaining=deadline-performance.now();
      if(remaining<=0)break;
      await new Promise(resolve=>setTimeout(resolve,Math.min(remaining,this.options.restartPollMs??350)));
    }while(performance.now()<deadline);
    receipt.state='uncertain';
  }
  private async run(receipt:CommandReceipt,target:Target,guard?:()=>void) {
    receipt.state='running';
    this.publish(receipt);
    const {roleId,action}=receipt;
    try {
      const config=loadConfig(this.options.configPath);
      if (target!==this.target(config,roleId,action))
        throw new FleetError('stale_state','The session was replaced.');
      const plan=target==='permanent' && (action==='restart_fresh'||action==='restart_resume')
        ? await this.lifecycle.prepareRestart({roleIds:[roleId],mode:action==='restart_fresh'?'fresh':'keep',config})
        : undefined;
      const role=plan?.config.roles.find(item=>item.name===roleId);
      let before:RoleStatus|undefined;
      let saved:string|null=null;
      let token:string|undefined;
      if(role) {
        before=await this.sample(roleId,Math.min(this.options.restartTimeoutMs??3500,3500));
        saved=savedConversationId(agentDir(roleId),role);
        receipt.applied=[];
        receipt.instructionsPending=instructionsPending(agentDir(roleId),role);
      }
      guard?.();
      if(action==='cancel_fresh'){
        try { cancelFreshSession(agentDir(roleId),receipt.expectedRequest!); }
        catch { throw new FleetError('stale_state','The pending replacement could not be cancelled. Check its current status.'); }
        receipt.state='succeeded';
      }
      else if (plan) {
        await this.lifecycle.executeRestart(plan,action==='restart_fresh'?value=>{token=value}:undefined);
        if(role)await this.observeRestart(receipt,role,before,saved,token);
        else receipt.state='uncertain';
      }
      else if (target==='durable') {
        if (action==='start') await resumeDurableSession(roleId,this.options.ops.binPath);
        else await stopTempSupervisor(roleId);
      } else if (action==='start') await up(config,[roleId],this.options.ops,this.options.configPath);
      else await this.options.ops.backend.stop(roleId);

      if(!plan && action!=='cancel_fresh')try {
        const status=await this.options.status(roleId);
        receipt.postcondition={overall:status.overall,observedAt:status.observedAt};
        receipt.state=status.supervisor.liveness===(action==='stop'?'stopped':'running') ? 'succeeded' : 'uncertain';
      } catch { receipt.state='uncertain'; }
    } catch (error) {
      if(action==='restart_fresh') {
        try { receipt.replacementPending=!!pendingReplacement(agentDir(roleId)); }
        catch { receipt.replacementPending=true; }
      }
      receipt.error=normalizeError(error).toJSON();
      receipt.state='failed';
    }
    receipt.completedAt=new Date().toISOString();
    this.publish(receipt);
  }
}
