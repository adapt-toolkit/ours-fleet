import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountBasePathField, validateAccountBasePath, validateAccountOrigin } from './account-origin.js';
import { stateRoot } from './paths.js';

/** This host's recorded workspace binding, if any. */
export function readWorkspaceBinding():{workspaceId:string;hostWorkspaceId:string;appOrigin:string;accountBasePath?:'/nightly'}|undefined {
  const file=join(stateRoot(),'workspace','binding.json');if(!existsSync(file))return;
  let value:any;try{value=JSON.parse(readFileSync(file,'utf8'));}catch{throw Error('Workspace binding record is invalid');}
  if(typeof value?.workspaceId!=='string' || typeof value.hostWorkspaceId!=='string')throw Error('Workspace binding record is invalid');
  let accountBasePath;try{accountBasePath=validateAccountBasePath(value.accountBasePath);}catch{throw Error('Workspace binding record is invalid');}
  return {workspaceId:value.workspaceId,hostWorkspaceId:value.hostWorkspaceId,appOrigin:validateAccountOrigin(value.appOrigin),...accountBasePathField(accountBasePath)};
}
