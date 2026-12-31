import { startsNewConversation } from '../harness/registry.js';
import type {NativeRemovalTarget} from './removal-journal.js';
import { requireLifecycleAction, type ManagedDriver, type NativeStopTarget } from './lifecycle-policy.js';
import { memberKey,readMember } from '../supervisor/catalog.js';
import { canResumeWorker } from './capabilities.js';
import { retainedTarget } from './retained-restart.js';
import { loadTempRole } from '../runner.js';
import { localLaunchGuard, requireLocalLaunch } from './team-authority.js';
import { LifecycleJournal } from './lifecycle-journal.js';
import { continuation } from './continuation.js';
import { randomUUID } from 'node:crypto';
import { loadConfig, type ResolvedRole } from '../config.js';
import { sessionOrigin, instructionsPending, pendingReplacement, cancelFreshSession, savedConversationId, replacementConfirmed } from '../assistant-chat/session-binding.js';
import { effectivePermissionMode, requirePermissionPolicy } from '../permissions.js';
import type { ConfirmedSetting } from '../session/types.js';
import { up, restartRoles, reconcileWatchdogScheduler, stopWatchdogScheduler, type OpsDeps } from '../ops.js';
import { FleetError, normalizeError } from './errors.js';
import { RoleRepository } from './role-repository.js';
import { agentDir, defaultConfigPath } from '../paths.js';
import { existsSync } from 'node:fs';
import { isDurableSession, readTempSupervisor, resumeDurableSession, stopTempSupervisor } from '../temp-lifecycle.js';
import type { RoleStatus } from './types.js';

function requireContinuation(config: ReturnType<typeof loadConfig>, id:string) {
  const role = config.roles.find(r=>r.name===id);
  if (role && pendingReplacement(agentDir(id)))
    throw new FleetError('conflict','A new conversation is pending. Cancel in App session settings or use ours-fleet continuation-check and cancel-fresh before resuming.');
  if (role) continuation(role);
}

export interface RestartBatchPlan {
  readonly roleIds: readonly string[];
  readonly mode: 'keep' | 'fresh';
  readonly config: ReturnType<typeof loadConfig>;
  readonly configPath?: string;
}

/** Keep both the caller's authority and the effect-specific check alive
 * across discovery, assignment and supervisor I/O. */
function guardedLaunchOps(ops: OpsDeps, guard?: () => void): OpsDeps {
  if (!guard) return ops;
  return { ...ops, beforeInstall() { guard(); ops.beforeInstall?.(); } };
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

  async executeRestart(plan: RestartBatchPlan, onReplacement?: OpsDeps["onReplacement"], guard?: () => void): Promise<void> {
    requireLocalLaunch();
    guard=localLaunchGuard(guard);
    if(plan.mode==='keep')
      for(const id of plan.roleIds.length ? plan.roleIds : plan.config.roles.map(role=>role.name))
        requireContinuation(plan.config,id);
    const ops = guardedLaunchOps(this.options.ops, guard);
    guard?.();
    await (this.options.restart ?? restartRoles)(
      plan.config, [...plan.roleIds], onReplacement ? { ...ops, onReplacement(value) {
        onReplacement(value);
        ops.onReplacement?.(value);
      } } : ops, plan.mode, plan.configPath,
    );
  }

  status(roleId: string): Promise<RoleStatus> { return this.options.status(roleId); }
}

export type LifecycleAction = 'start' | 'stop' | 'restart_resume' | 'restart_fresh' | 'cancel_fresh';
export interface CommandReceipt {
  actionId: string;
  roleId: string;
  action: LifecycleAction;
  acceptedAt: string;
  conversation?:'new'|'resumed';
  applied?:ConfirmedSetting[];
  instructionsPending?:boolean;
  expectedRequest?:string;
  replacementPending?:boolean;
  supersededBy?:LifecycleAction;
  awaitingPermission?:boolean;
  stoppedWithoutStart?:boolean;
  recorded?:false;
  alreadyRunning?:true;
  native?:true;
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
  resolveNative?:(roleId:string)=>Promise<NativeStopTarget|undefined>;
  modelMatchers?:Readonly<Record<string,ModelMatcher>>;
  repository: RoleRepository;
  ops: OpsDeps;
  configPath?: string;
  status(roleId: string): Promise<RoleStatus>;
  onProgress?: (receipt: CommandReceipt) => void;
  onInstallation?: (outcome: import('../ops.js').InstallOutcome) => void;
  identityGuarantee?: 'verified' | 'created' | 'unverified';
  restart?: typeof restartRoles;
  restartTimeoutMs?:number;
  restartPollMs?:number;
  lifecycle?: RoleLifecycleService;
}

interface Command {
  requireNative?:NativeRemovalTarget;
  requireDurable?:true;
  roleId: string;
  action: LifecycleAction;
  actionId?: string;
  confirmation?: string;
  expectedRequest?:string;
  guard?: () => void;
}

type Target = ManagedDriver | NativeStopTarget;
const durable=(id:string)=>/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) && isDurableSession(agentDir(id,true));

export class RoleCommandService {
  private readonly journal = new LifecycleJournal();
  // Only for callers following an active object in this process. Never used as the retry ledger.
  private readonly active = new Map<string,CommandReceipt>();
  private readonly completion = new Map<string,Promise<void>>();
  readonly lifecycle: RoleLifecycleService;
  constructor(private readonly options: RoleCommandOptions) {
    this.lifecycle = options.lifecycle ?? new RoleLifecycleService(options);
  }

  // A standalone native participant can exist without a managed manifest.
  // Never treat a malformed manifest as absent or a durable worker as external.
  private manifest(){
    const path=this.options.configPath??defaultConfigPath();
    return existsSync(path)?loadConfig(path):undefined;
  }
  private target(config: ReturnType<typeof loadConfig>, id:string, action:LifecycleAction): ManagedDriver {
    if (config.roles.some(role=>role.name===id)) {
      requireLifecycleAction('permanent',action);
      if (action==='start') continuation(config.roles.find(role=>role.name===id)!);
      if (action==='restart_resume') requireContinuation(config,id);
      return 'permanent';
    }
    if (durable(id)) {
      if (readTempSupervisor(agentDir(id,true))?.taskOwner)
        throw new FleetError('capability_unavailable','This session belongs to its mission.');
      requireLifecycleAction('durable',action);
      return 'durable';
    }
    if (config.agentTemplates?.[id]) throw new FleetError('capability_unavailable',
      "'"+id+"' is an inert Agent Template; lifecycle commands target only persistent fleet/agents instances");
    throw new FleetError('role_not_found',"no such role '"+id+"'");
  }

  private replay(input:Command, prior:CommandReceipt) {
    input.guard?.();
    if ((input.requireNative && (!prior.native || !this.journal.matchesRemoval(prior.actionId,input.requireNative))) || (input.requireDurable && prior.native))
      throw new FleetError('idempotency_conflict','action ID already belongs to another operation');
    if (prior.roleId!==input.roleId || prior.action!==input.action || prior.expectedRequest!==input.expectedRequest)
      throw new FleetError('idempotency_conflict','action ID already belongs to another operation');
    return this.active.get(prior.actionId) ?? prior;
  }

  async execute(input:Command): Promise<CommandReceipt> {
    if (input.action!=='stop') {
      requireLocalLaunch();
      input={...input,guard:localLaunchGuard(input.guard)};
    }
    const actionId=input.actionId ?? randomUUID();
    if (typeof actionId!=='string' || !actionId || actionId.length>256)
      throw new FleetError('invalid_request','Invalid action ID.');
    if (input.action==='cancel_fresh') {
      if((input.confirmation!==undefined && input.confirmation!==input.roleId) || typeof input.expectedRequest!=='string' || !input.expectedRequest)
        throw new FleetError('invalid_request','Specify the pending replacement ID for this role.');
    } else if(input.expectedRequest!==undefined) throw new FleetError('invalid_request','Unexpected replacement ID.');
    const prior=this.get(actionId);
    if (prior) return this.replay(input,prior);
    const config=this.manifest();
    const id=input.roleId;
    const managed=config?.roles.some(role=>role.name===id) || durable(id);
    const native=managed ? undefined : await this.options.resolveNative?.(id);
    if(native && input.action==='start')throw new FleetError('conflict','This session is already running.');
    if(native && input.action!=='stop')
      throw new FleetError('capability_unavailable','This runtime can only finish its own session.');
    const target=native ?? this.target(config??loadConfig(this.options.configPath),id,input.action);
    if((input.requireNative && !native?.matches?.(input.requireNative)) ||
        (input.requireDurable && target!=='durable'))
      throw new FleetError('stale_state','The session was replaced.');
    const stopGuard=input.action==='stop'?this.stopGuard(config,input.roleId,target,input.guard):undefined;
    if (target==='permanent') {
      const role=await this.options.repository.get(input.roleId);
      if (!role) throw new FleetError('role_not_found',"no such role '"+input.roleId+"'");
      if (role.lifetime!=='permanent')
        throw new FleetError('capability_unavailable','lifecycle is unavailable for temporary/orphan roles');
    }
    if (input.action==='restart_fresh' && input.confirmation!==undefined && input.confirmation!==input.roleId)
      throw new FleetError('invalid_request','conflicting role names');
    if(input.action==='cancel_fresh' && pendingReplacement(agentDir(input.roleId))!==input.expectedRequest)
      throw new FleetError('stale_state','The replacement request has changed.');
    const retained=target==='durable' && input.action==='restart_resume'
      ? retainedTarget(input.roleId,loadTempRole(input.roleId)) : undefined;
    const receipt:CommandReceipt={
      ...(native?{native:true as const}:{}),
      ...(input.action==='cancel_fresh'?{expectedRequest:input.expectedRequest}:{}),
      actionId,roleId:input.roleId,action:input.action,acceptedAt:new Date().toISOString(),state:'accepted',
    };
    let accepted:CommandReceipt;
    let denied=false;
    try {
      accepted=this.journal.admit(receipt,()=>{
        try {input.guard?.()} catch(error) {denied=true;throw error}
      },input.requireNative);
    } catch (error) {
      // Only a new Stop can proceed without a writable journal. A refused
      // guard or a known receipt must never become a different operation.
      if(denied || input.action!=='stop')throw error;
      const previous=this.get(actionId);
      if(previous)return this.replay(input,previous);
      return this.unrecordedStop(receipt,target,()=>stopGuard!(true));
    }
    if (accepted!==receipt) return this.replay(input,accepted);
    this.active.set(actionId,receipt);
    const work=this.journal.serial(receipt.roleId,()=>this.run(receipt,target,stopGuard??input.guard,retained))
      .then(async observe=>{
        if(!observe)return;
        await observe();
        receipt.completedAt=new Date().toISOString();
        this.publish(receipt);
      })
      .catch(()=>{
        // A failed lock or final journal write cannot establish the outcome.
        receipt.state='uncertain';
        delete receipt.conversation;
        if(receipt.applied)receipt.applied=[];
        receipt.completedAt=new Date().toISOString();
        try { this.publish(receipt); } catch { /* Leave the prior disk claim in place. */ }
      })
      .finally(()=>{
        this.active.delete(actionId);
        this.completion.delete(actionId);
      });
    this.completion.set(actionId,work);
    // Finish historically returns its terminal outcome synchronously. A
    // dropped response is recoverable through the same receipt as managed Stop.
    if(native)await work;
    return receipt;
  }

  /** CLI and detached workers wait for their own effects. An existing receipt
   * owned by another process is observed as-is and never causes a second effect. */
  async executeBatch(input:{
    roleIds:string[];action:LifecycleAction;actionId?:string;guard?:()=>void;
    expectedRequest?:string;onReceipt?:(receipt:CommandReceipt)=>void;
  }):Promise<CommandReceipt[]> {
    const {action,actionId,guard,expectedRequest}=input;
    if(action!=='stop')requireLocalLaunch();
    const all=input.roleIds.length===0;
    if((actionId!==undefined || action==='cancel_fresh') && input.roleIds.length!==1)
      throw new FleetError('invalid_request','Provide one exact role name.');
    const config=loadConfig(this.options.configPath);
    const roles=all?config.roles.map(role=>role.name):[...new Set(input.roleIds)];
    const replay=actionId!==undefined && this.get(actionId);
    const singleRetained=!replay && (action==='restart_resume'||action==='restart_fresh') && roles.length===1 &&
      this.target(config,roles[0],action)==='durable';
    if(!replay && !singleRetained && (action==='restart_resume'||action==='restart_fresh'))
      await this.lifecycle.prepareRestart({roleIds:roles,mode:action==='restart_resume'?'keep':'fresh',config});
    const receipts:CommandReceipt[]=[];
    const refused:string[]=[];
    for(const roleId of roles) {
      let receipt:CommandReceipt;
      try{
        receipt=await this.execute({roleId,action,actionId,guard,expectedRequest,
          confirmation:action==='restart_fresh'||action==='cancel_fresh'?roleId:undefined});
      }catch(error){
        if(!all || action!=='start' || !(error instanceof FleetError) || error.code!=='conflict')throw error;
        refused.push(error.message);
        continue;
      }
      await this.completion.get(receipt.actionId);
      const current=receipt.recorded===false ? receipt : this.get(receipt.actionId)??receipt;
      receipts.push(current);
      input.onReceipt?.(current);
    }
    if(all && action==='stop')await stopWatchdogScheduler(this.options.ops);
    if(all && action==='start' && receipts.every(r=>r.alreadyRunning))
      await reconcileWatchdogScheduler(config,this.options.ops,this.options.configPath);
    if(refused.length)throw new FleetError('conflict',refused.join('\n'));
    return receipts;
  }

  /** Remove never interprets admission or an unconfirmed end as permission to hide. */
  async observeRemovalFinish(roleId:string,actionId:string,guard?:()=>void,native?:NativeRemovalTarget) {
    guard?.();
    const prior=this.get(actionId);
    if(!prior)return {state:'uncertain' as const};
    const receipt=await this.replay({roleId,actionId,action:'stop',guard,
      ...(native ? {requireNative:native} : {requireDurable:true})},prior);
    return this.finishOutcome(receipt);
  }

  async finishForRemoval(roleId:string,actionId:string,guard?:()=>void,native?:NativeRemovalTarget):Promise<{state:'succeeded'|'failed'|'uncertain';reason?:string}>{
    let receipt:CommandReceipt;
    try {
      receipt=await this.execute({roleId,actionId,action:'stop',guard,
        ...(native ? {requireNative:native} : {requireDurable:true})});
    } catch (error) {
      // Only a pre-admission refusal proves that a fresh attempt is safe.
      if (error instanceof FleetError && ['role_not_found','capability_unavailable','stale_state','invalid_request'].includes(error.code)
          && !this.get(actionId)) {
        throw new FleetError(error.code,error.message,{details:{finish:'not_started'}});
      }
      throw error;
    }
    const until=Date.now()+30_000;
    while((receipt.state==='accepted'||receipt.state==='running') && Date.now()<until){
      await new Promise(resolve=>setTimeout(resolve,250));
      guard?.();
      receipt=this.get(actionId)??receipt;
    }
    return this.finishOutcome(receipt);
  }

  private finishOutcome(receipt:CommandReceipt):{state:'succeeded'|'failed'|'uncertain';reason?:string}{
    const state=receipt.state==='succeeded'||receipt.state==='failed'?receipt.state:'uncertain' as const;
    return {state,reason:receipt.error?.message};
  }

  get(actionId:string):CommandReceipt|undefined {
    return this.journal.get(actionId);
  }
  private claim(receipt:CommandReceipt){
    if(this.journal.claim(receipt))return true;
    receipt.completedAt=new Date().toISOString();
    this.publish(receipt);
    return false;
  }
  private publish(receipt:CommandReceipt) {
    this.journal.update(receipt);
    try { this.options.onProgress?.(structuredClone(receipt)); }
    catch { /* A disconnected observer cannot cancel or repeat a command. */ }
  }
  // A backend restart acknowledges a process. Only the new adapter can prove readiness.
  private async sample(id:string,ms:number,receipt?:CommandReceipt) {
    let check:ReturnType<typeof setInterval>|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      return await Promise.race([
        this.options.status(id),
        new Promise<undefined>(resolve=>{
          timer=setTimeout(()=>resolve(undefined),ms);
          if(receipt)check=setInterval(()=>{
            try {if(this.journal.superseded(receipt))resolve(undefined)}
            catch {resolve(undefined)}
          },100);
        }),
      ]);
    }catch { return undefined; }
    finally {clearTimeout(timer);clearInterval(check)}
  }

  private stopGuard(config:ReturnType<typeof loadConfig>|undefined,id:string,target:Target,guard?:()=>void) {
    if(typeof target==='object')return ()=>{
      guard?.();
      if(this.manifest()?.roles.some(role=>role.name===id) || durable(id))
        throw new FleetError('stale_state','The session was replaced.');
      target.verify();
    };
    // Capture only logical identity. A worker generation can change without
    // changing the registration. No identifier goes into the public receipt.
    const key=memberKey(id,target==='durable'?'temporary':'permanent');
    const capture=(cfg:ReturnType<typeof loadConfig>)=>({
      identity:cfg.roles.find(role=>role.name===id)?.identity,
      launchId:target==='durable'?readTempSupervisor(agentDir(id,true))?.launchId:undefined,
      incarnation:readMember(key)?.incarnation,
    });
    const admitted=capture(config??loadConfig(this.options.configPath));
    let locked=false;
    let incarnation=admitted.incarnation;
    return (emergency=false)=>{
      guard?.();
      const current=loadConfig(this.options.configPath);
      const next=capture(current);
      // A regular Stop can wait behind a Start (first registration) or a
      // retained Restart (new registration, same launch). Bind that worker
      // once under the command lock, then require it at the member lock.
      const canBind=!locked && !emergency && (target==='durable'
        ? !!admitted.launchId : !admitted.incarnation && !!admitted.identity);
      if(this.target(current,id,'stop')!==target || admitted.identity!==next.identity ||
        admitted.launchId!==next.launchId || (!canBind && incarnation!==next.incarnation))
        throw new FleetError('stale_state','The stop target changed. Refresh the session.');
      locked=true;
      incarnation=next.incarnation;
    };
  }

  private async stopEffect(receipt:CommandReceipt,target:Target,beforeStop?:()=>void) {
    const {roleId}=receipt;
    if(typeof target==='object'){
      const verify=beforeStop??(()=>target.verify());
      verify();
      const outcome=await target.finish(receipt.actionId,verify);
      return async()=>{
        receipt.state=outcome.state;
        if(outcome.state!=='succeeded')
          receipt.error=new FleetError('backend_failure',outcome.reason??'The session end could not be confirmed.').toJSON();
      };
    }
    let failure:unknown;
    try {
      if(target==='durable')await stopTempSupervisor(roleId,{beforeStop});
      else await this.options.ops.backend.stop(roleId,beforeStop);
    }catch(error){
      if(error instanceof FleetError)throw error;
      failure=error;
    }
    return async()=>{
      const status=await this.sample(roleId,3500,receipt.recorded===false?undefined:receipt);
      if(status)receipt.postcondition={overall:status.overall,observedAt:status.observedAt};
      if(status?.supervisor?.liveness==='stopped')receipt.state='succeeded';
      else if(failure){
        receipt.state='failed';
        receipt.error=normalizeError(failure).toJSON();
      }else receipt.state='uncertain';
    };
  }

  private async unrecordedStop(receipt:CommandReceipt,target:Target,guard:()=>void) {
    receipt.recorded=false;
    guard();
    let entered=false;
    const run=()=>{
      entered=true;
      guard();
      return this.stopEffect(receipt,target,guard);
    };
    const observe=await this.journal.serial(receipt.roleId,run).catch(error=>{
      if(entered || !['ENOSPC','EDQUOT','EROFS'].includes(error?.code))throw error;
      return run();
    });
    await observe();
    receipt.completedAt=new Date().toISOString();
    return receipt;
  }

  private async observeLaunch(receipt:CommandReceipt,role:ResolvedRole,before:RoleStatus|undefined,
    saved:string|null,dir:string,token?:string) {
    const fresh=receipt.action==='restart_fresh'||!!token;
    const startsNew=startsNewConversation(role.harness);
    const old=before?.session;
    const deadline=performance.now()+(this.options.restartTimeoutMs??35_000);
    let lastFailure:CommandReceipt['startupFailure'];
    do {
      if(this.journal.superseded(receipt))break;
      const status=await this.sample(receipt.roleId,Math.max(1,deadline-performance.now()),receipt);
      if(this.journal.superseded(receipt))break;
      if(fresh)receipt.replacementPending=!!pendingReplacement(dir);
      if(status && performance.now()<=deadline) {
        receipt.postcondition={overall:status.overall,observedAt:status.observedAt};
        const {session:next,restart}=status;
        const changed=next?.evidence==='authoritative' && !!next.generation && next.generation!==old?.generation;
        const circuit=restart?.circuit==='open' && (before?.restart?.circuit!=='open' ||
          restart.openedAt!==before.restart.openedAt);
        const denial=restart?.startupFailure && restart.updatedAt!==before?.restart?.updatedAt
          ? restart.startupFailure : undefined;
        if(denial==='adapter')lastFailure=denial;
        // The supervisor retries transient failures. A later healthy generation
        // can still complete this request even while the ledger retains a fault.
        if(circuit || denial==='permissions' || (changed && next.readiness==='failed' && !lastFailure)) {
          receipt.startupFailure=circuit?'circuit':denial ?? 'adapter';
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
          const first=!prior && old?.reachability==='offline' &&
            savedConversationId(dir,role)===next.sessionId;
          const match=fresh
            ? next.sessionId!==prior && next.sessionId!==old?.sessionId &&
              (token ? replacementConfirmed(dir,role,token,next.sessionId) : previousKnown)
            : startsNew ? next.sessionId!==prior && next.sessionId!==old?.sessionId &&
              sessionOrigin(dir,role)==='resume' && savedConversationId(dir,role)===next.sessionId
            : first || (previousKnown || (old?.reachability==='offline' && !!saved)) &&
              next.sessionId===prior && (!old?.sessionId || old.sessionId===prior);
          if(match) {
            if(fresh || startsNew || (first && sessionOrigin(dir,role)==='resume'))
              receipt.conversation='new';
            else if(!first)receipt.conversation='resumed';
            if(next.readiness==='awaiting_permission')receipt.awaitingPermission=true;
            receipt.applied=appliedSettings(role,next,this.options.modelMatchers?.[role.harness]);
            receipt.instructionsPending=!startsNew && instructionsPending(dir,role);
            receipt.state='succeeded';
            return;
          }
        }
      }
      const remaining=deadline-performance.now();
      if(remaining<=0)break;
      await new Promise(resolve=>setTimeout(resolve,Math.min(remaining,this.options.restartPollMs??350)));
    }while(performance.now()<deadline);
    if(lastFailure) {
      receipt.state='failed';
      receipt.startupFailure=lastFailure;
      receipt.error=new FleetError('backend_failure','Session startup failed. No retry became ready before the deadline.').toJSON();
    }else receipt.state='uncertain';
  }
  private async run(receipt:CommandReceipt,target:Target,guard?:()=>void,retained?:ReturnType<typeof retainedTarget>) {
    receipt.state='running';
    this.publish(receipt);
    const {roleId,action}=receipt;
    try {
      if(action==='stop'){
        guard!();
        if(!this.claim(receipt))return;
        return await this.stopEffect(receipt,target,guard);
      }
      const config=loadConfig(this.options.configPath);
      if (target!==this.target(config,roleId,action))
        throw new FleetError('stale_state','The session was replaced.');
      const plan=target==='permanent' && (action==='restart_fresh'||action==='restart_resume')
        ? await this.lifecycle.prepareRestart({roleIds:[roleId],mode:action==='restart_fresh'?'fresh':'keep',config})
        : undefined;
      const dir=agentDir(roleId,target==='durable');
      const launch=!!plan||!!retained||action==='start';
      if(target==='durable' && launch)guard?.();
      const role=!launch?undefined:target==='durable'?loadTempRole(roleId):config.roles.find(item=>item.name===roleId);
      let before:RoleStatus|undefined;
      let saved:string|null=null;
      let token:string|undefined;
      if(role) {
        before=await this.sample(roleId,Math.min(this.options.restartTimeoutMs??3500,3500));
        saved=savedConversationId(dir,role);
        receipt.applied=[];
        receipt.instructionsPending=!startsNewConversation(role.harness) && instructionsPending(dir,role);
      }
      guard?.();
      if(action==='start' && role){
        token=pendingReplacement(dir);
        const session=before?.session;
        if(!token && session && canResumeWorker(role,before) && (!saved||saved===session.sessionId) &&
            ['idle','running','awaiting_permission'].includes(session.readiness)){
          receipt.state='succeeded';
          receipt.alreadyRunning=true;
          if(session.readiness==='awaiting_permission')receipt.awaitingPermission=true;
          receipt.completedAt=new Date().toISOString();
          this.publish(receipt);
          return;
        }
      }
      if(role && action==='start')requirePermissionPolicy(role);
      if(!this.claim(receipt))return;
      if(action==='cancel_fresh'){
        try { cancelFreshSession(agentDir(roleId),receipt.expectedRequest!); }
        catch { throw new FleetError('stale_state','The pending replacement could not be cancelled. Check its current status.'); }
        receipt.state='succeeded';
      }
      else if (plan) {
        await this.lifecycle.executeRestart(plan, action==='restart_fresh' ? value => { token = value; } : undefined, guard);

      }
      else if (target==='durable') {
        if(retained && role){
          if(!await retained(role,before,saved,receipt,this.options.ops.binPath,()=>this.publish(receipt),guard)){
            receipt.completedAt=new Date().toISOString();
            this.publish(receipt);
            return;
          }
        } else if (action==='start') await resumeDurableSession(roleId,this.options.ops.binPath);
      } else if (action === 'start') {
        const outcomes = await up(config, [roleId], guardedLaunchOps(this.options.ops, guard),
          this.options.configPath, this.options.identityGuarantee);
        if (this.options.onInstallation)
          for (const outcome of outcomes) this.options.onInstallation(outcome);
      }

      // Return the observer so the per-role effect lock is already released
      // before waiting for a socket. Publication rechecks the fence atomically.
      if(role)return ()=>this.observeLaunch(receipt,role,before,saved,dir,token);
      if(action!=='cancel_fresh')receipt.state='uncertain';
    } catch (error) {
      if(action==='restart_fresh' || action==='start' && target==='permanent') {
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
