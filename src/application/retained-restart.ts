import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import type {ResolvedRole} from '../config.js';
import {agentDir} from '../paths.js';
import {memberKey,readMember} from '../supervisor/catalog.js';
import {getAdapter} from '../harness/registry.js';
import {requirePermissionPolicy} from '../permissions.js';
import {readManagedRecovery} from '../managed-recovery.js';
import {savedConversationId} from '../assistant-chat/session-binding.js';
import {DURABLE_SESSION_FILE,readTempSupervisor,stopTempSupervisor,tempSupervisorLiveness,
  resumeDurableSession} from '../temp-lifecycle.js';
import {canResumeWorker} from './capabilities.js';
import {hasAssociationFile} from './session-missions.js';
import {FleetError} from './errors.js';
import type {RoleStatus} from './types.js';
import type {CommandReceipt} from './role-command-service.js';

function stale():never {
  throw new FleetError('stale_state','Cannot verify the retained conversation and worker. Refresh the session.');
}

/** Captured at admission. A new worker under the same name is a different target. */
export function retainedTarget(id:string,initial:ResolvedRole) {
  const dir=agentDir(id,true);
  const key=memberKey(id,'temporary');
  const current=readMember(key);
  if(!current?.generation || current.retiring || current.desired!=='running' || current.taskOwner)stale();
  const launch=readTempSupervisor(dir);
  if(!launch?.launchId || launch.role!==id || launch.kind!=='fleet-managed' || launch.target!==key ||
    launch.taskOwner || launch.phase!=='active')stale();
  const read=(name:string)=>readFileSync(join(dir,name),'utf8').trim();
  const initialId=savedConversationId(dir,initial);
  if(!initialId)stale();
  const marker=read(DURABLE_SESSION_FILE);
  const snapshot=read('role.yaml');
  const runnerId=read('.session-id');
  if(!runnerId || JSON.parse(marker)?.version!==1)stale();
  function validate(role:ResolvedRole,conversation:string) {
    // The snapshot bytes are fenced below on both sides of Stop. A policy
    // rejected by the adapter must never take down the original worker.
    requirePermissionPolicy(role);
    const next=readTempSupervisor(dir);
    if(hasAssociationFile(id) || !next || next.launchId!==launch!.launchId || next.role!==id || next.kind!=='fleet-managed' ||
       next.target!==key || next.taskOwner || read(DURABLE_SESSION_FILE)!==marker ||
       read('role.yaml')!==snapshot || read('.session-id')!==runnerId ||
       role.name!==id || role.roomMemberStartup || !getAdapter(role.harness).supportsResume ||
       !existsSync(join(dir,'.booted')) || readManagedRecovery(dir)?.session==='pending' ||
       savedConversationId(dir,role)!==conversation)stale();
  }
  async function stopped(){
    return !readMember(key) && await tempSupervisorLiveness(dir)==='stopped' && !readMember(key);
  }
  return async (role:ResolvedRole,before:RoleStatus|undefined,saved:string|null,receipt:CommandReceipt,
    binPath:string,persist:()=>void,guard?:()=>void)=>{
    const session=before?.session;
    if(!saved || initialId!==saved || !canResumeWorker(role,before) || session?.sessionId!==saved)stale();
    validate(role,saved);
    const expected={incarnation:current.incarnation,generation:current.generation!};
    const live=readMember(key);
    if(live?.incarnation!==expected.incarnation || live.generation!==expected.generation)stale();
    try {
      await stopTempSupervisor(id,{expected});
      if(!await stopped())throw Error('stop unconfirmed');
    }catch{
      receipt.state='uncertain';
      receipt.error=new FleetError('backend_failure','Stop could not be confirmed. No start was requested.').toJSON();
      return false;
    }
    receipt.stoppedWithoutStart=true;
    try {
      persist();
      validate(role,saved);
      guard?.();
      if(readMember(key))stale();
      delete receipt.stoppedWithoutStart;
      persist();
      await resumeDurableSession(id,binPath);
      return true;
    } catch {
      if(!await stopped().catch(()=>false)) {
        receipt.state='uncertain';
        receipt.error=new FleetError('backend_failure','Stop was confirmed. Check whether the session started again.').toJSON();
      }else {
        receipt.state='failed';
        receipt.stoppedWithoutStart=true;
        receipt.error=new FleetError('backend_failure','Session stopped and was not started again. Check access and session settings.').toJSON();
      }
      return false;
    }
  };
}
