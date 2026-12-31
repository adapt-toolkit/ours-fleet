import type {ResolvedRole} from './config.js';
import type {SessionSnapshot} from './session/types.js';
import type {PermissionMode} from './permission-labels.js';
import {describePermissionMode,effectivePermissionMode} from './permissions.js';

type Mode = { nativeMode:string; description?:string; access?:PermissionMode };
export type PermissionStatus = {
  current?:Mode & {confirmed:boolean};
  saved?:Partial<Mode> & {
    approval:ResolvedRole['permissions']['approval'];
    source:NonNullable<ResolvedRole['approvalSource']>;
    conflict?:true;
  };
};

function mode(harness:string|undefined,value:{nativeMode:string;fleetMode?:PermissionMode}):Mode|undefined {
  const nativeMode=value.nativeMode;
  if(typeof nativeMode!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(nativeMode))return;
  const description=harness ? describePermissionMode(harness,{nativeMode}) : undefined;
  return {nativeMode,...(value.fleetMode?{access:value.fleetMode}:{}),...(description ? {description}:{})};
}

/** The live adapter can predate an edit. Never use saved settings as an observation. */
export function currentPermission(snapshot:Pick<SessionSnapshot,'alive'|'runningHarness'|'permissionMode'|'confirmed'>|undefined):PermissionStatus['current']{
  if(!snapshot?.alive || !snapshot.permissionMode)return;
  const current=mode(snapshot.runningHarness,snapshot.permissionMode);
  if(current)return {...current,confirmed:Array.isArray(snapshot.confirmed)&&snapshot.confirmed.includes('permissions')};
}
export function savedPermission(role:ResolvedRole):PermissionStatus['saved'] {
  const approval=role.permissions?.approval;
  if(!['deny','ask','auto','allow'].includes(approval))return;
  const source=role.approvalSource;
  const policy={approval,source:source && ['explicit','inherited','builtin'].includes(source)?source:'unknown' as const};
  try {return {...policy,...mode(role.harness,effectivePermissionMode(role))}}
  catch {return {...policy,conflict:true}}
}
