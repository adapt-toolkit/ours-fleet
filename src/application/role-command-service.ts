import { requireManualLaunch } from './team-authority.js';
import { LifecycleJournal } from './lifecycle-journal.js';
import { continuation } from './continuation.js';
import { randomUUID } from 'node:crypto';
import { loadConfig, type ResolvedRole } from '../config.js';
import { instructionsPending, pendingReplacement, cancelFreshSession } from '../assistant-chat/session-binding.js';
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
    throw new FleetError('conflict','A new conversation is pending. Cancel that request before resuming the old conversation.');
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

  async executeRestart(plan: RestartBatchPlan): Promise<void> {
    if(plan.mode==='keep')
      for(const id of plan.roleIds.length ? plan.roleIds : plan.config.roles.map(role=>role.name))
        requireContinuation(plan.config,id);
    await (this.options.restart ?? restartRoles)(
      plan.config, [...plan.roleIds], this.options.ops, plan.mode, plan.configPath,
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
  completedAt?: string;
  state: 'accepted' | 'running' | 'succeeded' | 'failed' | 'uncertain';
  error?: ReturnType<FleetError['toJSON']>;
  postcondition?: Pick<RoleStatus, 'overall' | 'observedAt'>;
}

function confirmedReplacement(
  role:ResolvedRole,before:RoleStatus['session']|undefined,after:RoleStatus['session']|undefined,
){
  return !!before?.generation && before.evidence==='authoritative' && !!after?.generation &&
    after.evidence==='authoritative' && after.generation!==before.generation &&
    after.reachability==='online' && (after.readiness==='idle'||after.readiness==='running') &&
    after.runningHarness===role.harness && after.backend===role.session &&
    !!after.sessionId && !!before.sessionId;
}

function appliedSettings(
  role:ResolvedRole, before:RoleStatus['session']|undefined, after:RoleStatus['session']|undefined, fresh:boolean,
):ConfirmedSetting[] {
  if(!after || !before || !confirmedReplacement(role,before,after) ||
      (before.sessionId===after.sessionId)===fresh) return [];
  const result:ConfirmedSetting[]=[];
  if(role.model && after.confirmed?.includes('model') && role.model===after.runtimeModel?.value)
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

export interface RoleCommandOptions {
  repository: RoleRepository;
  ops: OpsDeps;
  configPath?: string;
  status(roleId: string): Promise<RoleStatus>;
  onProgress?: (receipt: CommandReceipt) => void;
  restart?: typeof restartRoles;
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
      let before:RoleStatus['session']|undefined;
      if(role) {
        try { before=(await this.options.status(roleId))?.session; }
        catch { /* Missing evidence prevents field confirmation, not recovery. */ }
        receipt.applied=[];
        receipt.instructionsPending=instructionsPending(agentDir(roleId),role);
      }
      guard?.();
      if(action==='cancel_fresh'){
        try { cancelFreshSession(agentDir(roleId),receipt.expectedRequest!); }
        catch { throw new FleetError('stale_state','The pending replacement could not be cancelled. Check its current status.'); }
        receipt.state='succeeded';
      }
      else if (plan) await this.lifecycle.executeRestart(plan);
      else if (target==='durable') {
        if (action==='start') await resumeDurableSession(roleId,this.options.ops.binPath);
        else await stopTempSupervisor(roleId);
      } else if (action==='start') await up(config,[roleId],this.options.ops,this.options.configPath);
      else await this.options.ops.backend.stop(roleId);

      if(action!=='cancel_fresh')try {
        const status=await this.options.status(roleId);
        receipt.postcondition={overall:status.overall,observedAt:status.observedAt};
        if(role && status.supervisor.liveness==='running'){
          receipt.applied=appliedSettings(role,before,status.session,action==='restart_fresh');
          receipt.instructionsPending=instructionsPending(agentDir(roleId),role);
        }
        receipt.state=status.supervisor.liveness===(action==='stop'?'stopped':'running') ? 'succeeded' : 'uncertain';
        if(action==='restart_fresh'){
          receipt.replacementPending=!!pendingReplacement(agentDir(roleId));
          if(receipt.replacementPending || !role || !confirmedReplacement(role,before,status.session) ||
              before?.sessionId===status.session?.sessionId){
            receipt.state='uncertain';
            receipt.applied=[];
          }
        }
      } catch { receipt.state='uncertain'; }
    } catch (error) {
      receipt.error=normalizeError(error).toJSON();
      receipt.state='failed';
    }
    receipt.completedAt=new Date().toISOString();
    this.publish(receipt);
  }
}
