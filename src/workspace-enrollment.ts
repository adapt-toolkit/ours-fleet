import { canonicalAddress, OURS_ADDRESS } from './ours-address.js';
import {accountApiUrl,accountBasePathField,sameAccountRealm,validateAccountBasePath,validateAccountOrigin,validateConfiguredAccountRealm,validateConfiguredWorkspaceHost} from './account-origin.js';
import { lstatSync, readFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readClientProfile } from './client-profile.js';
import { stateRoot,defaultConfigPath,workspaceBindingLock } from './paths.js';
import { replaceFileAtomically, withSynchronousFileLock } from './atomic-file.js';
import { loadConfig, splitRootFor } from './config.js';
import { parse, stringify } from 'yaml';
import { preflightInitPaths } from './init-wizard.js';
import { WebAccessStore } from './web/access.js';
import { WorkspaceDeviceStore } from './web/workspace-devices.js';
/** The App's provision payload (D-4): no invitation, server identity or root name; the challenge nonce is the single-use binding capability. */
/** accountBasePath is present only for the isolated account deployment ('/nightly') sharing appOrigin with the root one. */
export interface WorkspacePayload {version:1;appOrigin:string;accountBasePath?:'/nightly';hostname:string;fullName?:string|null;name?:string|null;surname?:string|null;connectorToken?:string;renewal?:true;challenge:{nonce:string;workspaceId:string;accountId:string;expiresAt:number}}
export function readWorkspacePayload(file:string):WorkspacePayload {
  const path=resolve(file),stat=lstatSync(path);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.size>32768)throw Error('Setup payload requires a regular file');
  return decodeWorkspacePayload(readFileSync(path,'utf8'));
}
export function decodeWorkspacePayload(input:string,options:{allowExpired?:boolean}={}):WorkspacePayload {
  let p:WorkspacePayload;try{p=JSON.parse(Buffer.from(input.trim(),'base64url').toString());}catch{throw Error('Invalid workspace payload');}
  try { if(!p || typeof p!=='object' || ('accountBasePath' in p && p.accountBasePath!=='/nightly'))throw Error(); validateConfiguredAccountRealm(p.appOrigin,p.accountBasePath); } catch { throw Error('Workspace payload is invalid or expired'); }
  if(!p || typeof p!=='object' || Array.isArray(p) || p.version!==1 || !validateConfiguredWorkspaceHost(p.hostname) || (p.renewal!==undefined && p.renewal!==true) || !p.challenge || !['nonce','accountId','workspaceId'].every(k=>/^[\w-]{43}$/.test(String(p.challenge[k as keyof typeof p.challenge]))) || (!options.allowExpired && p.challenge.expiresAt<=Date.now()) || !Number.isSafeInteger(p.challenge.expiresAt) || p.challenge.expiresAt>Date.now()+16*60000)throw Error('Workspace payload is invalid or expired');
  if(p.connectorToken!==undefined && (typeof p.connectorToken!=='string' || !p.connectorToken || p.connectorToken.length>8192 || /[\x00-\x1f\x7f]/.test(p.connectorToken)))throw Error('Invalid workspace payload');
  for(const k of ['fullName','name','surname'] as const){const value=p[k];if(value==null || value===''){p[k]=null;continue;}if(typeof value!=='string' || value.length>8192 || /[\x00-\x1f\x7f]/.test(value))throw Error('Invalid workspace profile');p[k]=value.trim()||null;}
  return p;
}
/** Credential-free renewal is allowed only on the host already holding this private connector. */
export function checkWorkspaceConnector(payload:WorkspacePayload):void {
  if(payload.connectorToken!==undefined)return;
  const reject=()=>{throw Error('This command renews an existing host without a connector credential. Restore its owned private connector file, or remove and re-create the workspace in the App before setting it up again');};

  const dir=join(stateRoot(),'workspace');let previous:any;
  try{previous=JSON.parse(readFileSync(join(dir,'binding.json'),'utf8'));}catch{reject();}
  try{if(previous.workspaceId!==payload.challenge.workspaceId || !sameAccountRealm({appOrigin:validateAccountOrigin(previous.appOrigin),accountBasePath:previous.accountBasePath},payload))reject();}catch{reject();}
  try{
    const file=join(dir,'connector'),stat=lstatSync(file);
    if(!stat.isFile() || stat.isSymbolicLink() || stat.size>8193 || !readFileSync(file,'utf8').trim())reject();
    const tunnel=JSON.parse(readFileSync(join(dir,'tunnel.json'),'utf8'));
    if(tunnel.origin!==`https://${payload.hostname}` || tunnel.tokenFile!==file)reject();
  }catch{reject();}
}
const GENERATED_VERSION='ours.network/fleet/v2';
/** The rooms section tunnel setup writes for this host's Messenger identity as the room Owner. */
const generatedRooms=(ownerAddress:string)=>({rooms:{owner:{provider:'messenger-server',expected_cid:ownerAddress,role:'Owner'},defaults:{attach_owner:true,close_when_task_done:true}}});
/**
 * True only when this configuration is, key for key, what tunnel setup generated itself and nothing
 * else was added beside it. Only then may its Owner entry be treated as the record of an enrollment.
 */
function generatedConfigurationOnly(configuration:string):boolean {
  let document:unknown;try{document=parse(readFileSync(configuration,'utf8'));}catch{return false;}
  const only=(value:unknown,keys:string[]):value is Record<string,any>=>!!value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).sort().join()===[...keys].sort().join();
  if(!only(document,['api_version','rooms']) || document.api_version!==GENERATED_VERSION)return false;
  const rooms=document.rooms;
  if(!only(rooms,['owner','defaults']) || !only(rooms.owner,['provider','expected_cid','role']) || !only(rooms.defaults,['attach_owner','close_when_task_done']))return false;
  if(rooms.owner.provider!=='messenger-server' || rooms.owner.role!=='Owner' || typeof rooms.owner.expected_cid!=='string' || !OURS_ADDRESS.test(rooms.owner.expected_cid)
    || rooms.defaults.attach_owner!==true || rooms.defaults.close_when_task_done!==true)return false;
  const split=splitRootFor(configuration);
  if(!existsSync(split))return true;
  const entries=readdirSync(split);
  return entries.every(entry=>entry==='agents') && (!entries.length || (lstatSync(join(split,'agents')).isDirectory() && readdirSync(join(split,'agents')).length===0));
}
/**
 * The Owner entry of a generated configuration records an enrollment whose host state is gone:
 * no local binding remains. Nothing else is ever replaced.
 */
const recordsLostEnrollment=(configuration:string):boolean=>!existsSync(join(stateRoot(),'workspace','binding.json')) && generatedConfigurationOnly(configuration);
function hostMessenger() {
  const profile=readClientProfile();const base=new URL(profile.endpoint);base.pathname=base.pathname.replace(/\/daemon\/?$/,'/messenger/');
  if(!base.pathname.endsWith('/messenger/'))throw Error('Workspace setup requires the supported gateway client profile');
  const secret=readFileSync(profile.credentialPath,'utf8').trim();
  return async(path:string,value?:unknown)=>{const response=await fetch(new URL('api/'+path,base),{method:value===undefined?'GET':'POST',headers:{'X-Ours-Api-Token':secret,...(value===undefined?{}:{'Content-Type':'application/json','Origin':base.origin,'X-Ours-Messenger-CSRF':'1'})},...(value===undefined?{}:{body:JSON.stringify(value)}),signal:AbortSignal.timeout(value===undefined?15000:60000),redirect:'error'});if(!response.ok){await response.body?.cancel();throw Object.assign(Error('Workspace Messenger enrollment failed (HTTP '+response.status+'); request a fresh setup payload before retrying'),{status:response.status});}return response.json();};
}

/** The Messenger identity used as the local room Owner. */
async function messengerAddress(request: ReturnType<typeof hostMessenger>): Promise<string> {
  const identity = await request('identity');
  if (identity?.principal !== 'default' || typeof identity.address !== 'string'
      || !OURS_ADDRESS.test(identity.address)) throw Error('Default Principal Messenger identity unavailable');
  return canonicalAddress(identity.address);
}
/**
 * Check the Fleet configuration tunnel setup will use, before the one-time command is used.
 * Reads only; an existing Owner is compared with this host's own Messenger identity.
 */
export async function checkWorkspaceConfiguration(configuration=defaultConfigPath()):Promise<void> {
  if(new WebAccessStore().read().mode==='none')throw Error('Workspace enrollment requires protected web access; enable pairing or password before setup');
  const paths=preflightInitPaths(configuration);
  if(!paths.manifestExisted){
    if(paths.rootExisted)throw Error(`${paths.splitRoot} exists without ${paths.configPath}. Restore that file or move the directory away.`);
    return;
  }
  const loaded=loadConfig(paths.configPath,{yamlMode:'strict'});
  if(!loaded.rooms)return;
  if(loaded.rooms.defaults?.attach_owner===false)throw Error(`${paths.configPath}: rooms.defaults.attach_owner is disabled; enable it before tunnel setup.`);
  let address:string|undefined;
  try{address=await messengerAddress(hostMessenger());}catch{address=undefined;}
  if(address===undefined)throw Error(`${paths.configPath} names a room Owner, and this host's Messenger identity cannot be read to compare with it. Start Messenger on this host first.`);
  if(loaded.rooms.owner.expected_cid!==address && !recordsLostEnrollment(paths.configPath))
    throw Error(`${paths.configPath}: rooms.owner.expected_cid names a different Owner than this host's Messenger identity. Tunnel setup does not replace an existing Owner.`);
}
/**
 * Prepare this host for the workspace: the Messenger profile, the room Owner
 * entry, the connector credential and the local binding record. Nothing is sent over Ours Network;
 * the account binds the workspace when the tunnel target is configured with the challenge.
 */
export async function enrollWorkspace(payload:WorkspacePayload,configuration=defaultConfigPath(),options:{migrateAppOrigin?:boolean;preserveProfile?:boolean;replacingWorkspace?:string}={}) {
  const request=hostMessenger();
  if(new WebAccessStore().read().mode==='none')throw Error('Workspace enrollment requires protected web access; enable pairing or password before setup');
  checkWorkspaceConnector(payload);
  const dir=join(stateRoot(),'workspace');mkdirSync(dir,{recursive:true,mode:0o700});
  const appOrigin=validateAccountOrigin(payload.appOrigin);
  const previousFile=join(dir,'binding.json');
  // Every decision below rests on this binding; it is rechecked under the binding lock before the
  // final write, so a concurrent setup is never overwritten.
  const read=(file:string)=>existsSync(file)?readFileSync(file,'utf8'):null;
  const priorBinding=read(previousFile);
  const unchangedBinding=()=>{if(read(previousFile)!==priorBinding)throw Error('The workspace binding changed during setup; existing setup preserved. Run the setup command again');};
  if(priorBinding!==null){
    const previous=JSON.parse(priorBinding);
    if(previous.workspaceId!==payload.challenge.workspaceId && options.replacingWorkspace!==previous.workspaceId)throw Error('This host is already associated with another workspace. If that workspace was removed in the App, run setup again with --replace-registration');
    const migrating=!sameAccountRealm({appOrigin:validateAccountOrigin(previous.appOrigin),accountBasePath:previous.accountBasePath},payload) && options.replacingWorkspace!==previous.workspaceId;
    if(migrating && !options.migrateAppOrigin)throw Error('Account deployment change (origin or account path) requires explicit --migrate-app-origin and a fresh setup payload');
  }
  const loaded=loadConfig(configuration);
  const lost=Boolean(loaded.rooms) && recordsLostEnrollment(resolve(configuration));
  if(loaded.rooms?.defaults?.attach_owner===false)throw Error('Existing rooms.defaults.attach_owner is disabled; enable automatic Owner admission before workspace setup');
  const ownerAddress=await messengerAddress(request);
  if(loaded.rooms && !lost && loaded.rooms.owner.expected_cid!==ownerAddress)
    throw Error("Retained room owner conflicts with this host's Messenger identity");
  const devices=new WorkspaceDeviceStore();const hostWorkspaceId=devices.workspaceId;devices.close();
  withSynchronousFileLock(workspaceBindingLock(),unchangedBinding);
  if(!options.preserveProfile)await request('identity/profile',{fullName:payload.fullName??null,name:payload.name??null,surname:payload.surname??null});
  if(await messengerAddress(request)!==ownerAddress)
    throw Error("This host's Messenger identity changed while setup was running; local configuration is unchanged");
  const origin=`https://${payload.hostname}`;
  // Local files commit together under the binding lock, after rechecking the binding this setup decided
  // on, so a stale concurrent setup refuses before changing any of them.
  withSynchronousFileLock(workspaceBindingLock(),()=>{
  unchangedBinding();
  const split=splitRootFor(configuration);mkdirSync(split,{recursive:true,mode:0o700});
  if(!loaded.rooms)replaceFileAtomically(configuration,readFileSync(configuration,'utf8')+'\n'+stringify(generatedRooms(ownerAddress)),0o600);
  else if(lost && loaded.rooms.owner.expected_cid!==ownerAddress)replaceFileAtomically(configuration,`api_version: ${GENERATED_VERSION}\n\n`+stringify(generatedRooms(ownerAddress)),0o600);
  if(payload.connectorToken!==undefined)replaceFileAtomically(join(dir,'connector'),payload.connectorToken+'\n',0o600);
  replaceFileAtomically(join(dir,'tunnel.json'),JSON.stringify({origin,tokenFile:join(dir,'connector')})+'\n',0o600);
  replaceFileAtomically(previousFile,JSON.stringify({workspaceId:payload.challenge.workspaceId,hostWorkspaceId,appOrigin,...accountBasePathField(validateAccountBasePath(payload.accountBasePath))})+'\n',0o600);
  });
  loadConfig(configuration);return {origin,hostWorkspaceId};
}

const ACCOUNT_ERROR_CODES=new Set(['invalid_challenge','invalid_enrollment_receipt']);
/** The account's error code when it is one this host knows; reads at most 4 KiB and never returns other response content. */
async function accountErrorCode(response:Response):Promise<string|undefined> {
  const reader=response.body?.getReader();if(!reader)return;
  const chunks:Uint8Array[]=[];let size=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>4096)return;chunks.push(value);}
  }catch{return;}finally{await reader.cancel().catch(()=>{});}
  let value:unknown;try{value=JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));}catch{return;}
  const code=(value as {error?:unknown}|null)?.error;
  return typeof code==='string' && ACCOUNT_ERROR_CODES.has(code)?code:undefined;
}

/**
 * Bind the workspace and point its tunnel at this host's port (D-4): the account consumes the
 * single-use challenge only after the tunnel target is configured, so a failure can be retried.
 */
export async function configureWorkspacePort(payload:Pick<WorkspacePayload,'appOrigin'|'accountBasePath'|'challenge'>,hostWorkspaceId:string,port:number,request:typeof fetch=fetch):Promise<void> {
  const {workspaceId,accountId,nonce}=payload.challenge;
  const response=await request(accountApiUrl(payload,'workspace-tunnel-configure'),{method:'POST',headers:{Origin:payload.appOrigin,'Content-Type':'application/json'},credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15000),body:JSON.stringify({workspaceId,accountId,nonce,hostWorkspaceId,port})});
  if(response.status===401){
    const code=await accountErrorCode(response);
    if(code==='invalid_challenge')throw Error('The account rejected the setup challenge (invalid_challenge): it expired or was already used. Get a fresh setup command from the App');
    if(code==='invalid_enrollment_receipt')throw Error('The account App rejected the workspace binding (invalid_enrollment_receipt): it runs an older, incompatible account App version. Update and restart the account App backend to a version compatible with this Fleet before retrying setup');
    throw Error('The account rejected the workspace binding (HTTP 401)');
  }
  if(response.status===409){await response.body?.cancel();throw Error('The workspace is already bound to another host (workspace_already_bound). Remove it in the App and add it again to move it here');}
  if(!response.ok){await response.body?.cancel();throw Error('Workspace tunnel target configuration failed (HTTP '+response.status+')');}
  let receipt:{configured?:boolean;status?:string};try{receipt=await response.json() as typeof receipt;}catch{throw Error('Invalid workspace binding response');}
  if(receipt.configured!==true || receipt.status!=='bound')throw Error('The account did not confirm the workspace binding; tunnel target was not changed');
}

/** This host's recorded workspace binding, if any. */
export function readWorkspaceBinding():{workspaceId:string;hostWorkspaceId:string;appOrigin:string;accountBasePath?:'/nightly'}|undefined {
  const file=join(stateRoot(),'workspace','binding.json');if(!existsSync(file))return;
  let value:any;try{value=JSON.parse(readFileSync(file,'utf8'));}catch{throw Error('Workspace binding record is invalid');}
  if(typeof value?.workspaceId!=='string' || typeof value.hostWorkspaceId!=='string')throw Error('Workspace binding record is invalid');
  let accountBasePath;try{accountBasePath=validateAccountBasePath(value.accountBasePath);}catch{throw Error('Workspace binding record is invalid');}
  return {workspaceId:value.workspaceId,hostWorkspaceId:value.hostWorkspaceId,appOrigin:validateAccountOrigin(value.appOrigin),...accountBasePathField(accountBasePath)};
}
