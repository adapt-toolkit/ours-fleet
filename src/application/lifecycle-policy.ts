import type {NativeRemovalTarget} from './removal-journal.js';
import {FleetError} from './errors.js';
import type {LifecycleAction} from './role-command-service.js';
import type {RoleRecord} from './types.js';

/** A fresh conversation requires the same driver to stage, confirm and cancel
 * replacement. The retained worker instead owns a recovery cursor tied to its
 * original conversation and has no transactional replacement protocol. */
export const lifecycleDrivers = {
  permanent: {replacement:'bound-token',resume:true},
  durable: {replacement:null,resume:true},
  external: {replacement:null,resume:false},
} as const;

export interface NativeStopTarget {
  matches?(expected:NativeRemovalTarget):boolean;
  verify():void;
  finish(actionId:string,verify:()=>void):Promise<{state:'succeeded'|'failed'|'uncertain';reason?:string}>;
}

export type ManagedDriver = Exclude<keyof typeof lifecycleDrivers,'external'>;

export function lifecycleDriver(role:RoleRecord){
  if(role.nativeParticipation || role.missionOwned)return lifecycleDrivers.external;
  if(role.durableSession)return lifecycleDrivers.durable;
  return role.lifetime==='permanent'?lifecycleDrivers.permanent:lifecycleDrivers.external;
}

export function requireLifecycleAction(target:ManagedDriver,action:LifecycleAction){
  const driver=lifecycleDrivers[target];
  if((action==='restart_fresh'||action==='cancel_fresh') && !driver.replacement)
    throw new FleetError('capability_unavailable',
      'The session driver cannot safely replace its retained conversation. Create a new session instead.');
}
