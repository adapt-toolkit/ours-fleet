import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentDir, stateRoot } from '../paths.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { transcriptOwner } from './agent-policy.js';
import { chatPreference } from './mode.js';
import { openChat } from './store.js';
import { bindSetup, setupScope } from './setup.js';

export interface ManagedRuntime {
 role:string; name?:string; dir:string; cid:string; generation:number; capability:string; task:boolean;
 assignment?: import('../rooms-tasks/task-tools.js').TaskToolBinding;
 greetingKey?:string;
 promptId?:()=>string|undefined;
 promptIds?:()=>readonly string[];
 /** Host-only output route. Never supplied by MCP or used to admit an operation. */
 appResultChannel?:()=>object|undefined;
}
export function activePrompts(runtime:ManagedRuntime){
 const ids=runtime.promptIds?.();
 if(ids)return [...ids];
 const single=runtime.promptId?.();
 return single?[single]:[];
}
export interface ChatConfig {scope:string;cid:string;since:number;restoredFrom?:string;archives?:Array<{scope:string;cid:string;since:number}>}
export interface ChatBinding extends ChatConfig {
 runtime:ManagedRuntime;
 personalText?:true;
 agentFence?: <T>(work:()=>T)=>T;
}
const configPath=()=>join(agentDir('Assistant'),'.personal-chat.json');
export const chatEnabled=()=>chatPreference().mode==='on';
export function chatConfig():ChatConfig|undefined{
 return storedConfig();
}
/** The conversation the App opens: during first setup it exists before the Assistant has an address. */
export function assistantConversation():ChatConfig|undefined{
 assertChatReady();
 const scope=setupScope();
 return scope?{scope,cid:'',since:0}:chatConfig();
}
// Existing streams can outlive an Assistant restart.
export function privateTranscriptBlocked(role: string) {
 return !transcriptRevision(role);
}
export function transcriptRevision(role: string) {
 return role==='Assistant'?undefined:transcriptOwner(role);
}
export function transcriptAccess(role:string) {
 const revision=transcriptRevision(role);
 return ()=>!!revision && revision===transcriptRevision(role);
}
export function assertChatReady(){
 if(existsSync(join(stateRoot(),'assistant-chat','repair-203.pending')))throw Error('chat_repair_incomplete');
}
function storedConfig():ChatConfig|undefined{
 assertChatReady();
 if(!existsSync(configPath()))return;
 const c=JSON.parse(readFileSync(configPath(),'utf8'));
 if(!c||!OURS_ADDRESS.test(c.cid)||!/^ap_[0-9a-f-]{36}$/.test(c.scope)||!Number.isSafeInteger(c.since))throw Error('chat_config_invalid');
 return {scope:c.scope,cid:c.cid,since:c.since,archives:c.archives??[],
   ...(typeof c.restoredFrom==='string' && /^ap_[0-9a-f-]{36}$/.test(c.restoredFrom) && c.restoredFrom!==c.scope ? {restoredFrom:c.restoredFrom} : {})};
}
// Pre-upgrade work receipts included the currently enrolled Assistant scope.
// This returns no chat access, including when personal delivery is disabled.
export function priorAssistantWorkScope(cid: string) {
 const config = storedConfig();
 return config?.cid === cid ? config.scope : undefined;
}
function live(r:ManagedRuntime){
 if(r.role!=='Assistant'||r.task||r.dir!==agentDir('Assistant')||!OURS_ADDRESS.test(r.cid)||!r.capability)return false;
 try{
  const d=JSON.parse(readFileSync(join(r.dir,'.ours-bridge','descriptor.json'),'utf8'));
  return d.generation===r.generation && d.capability===r.capability && canonicalAddress(d.cid)===canonicalAddress(r.cid);
 }catch{return false}
}
// A pre-upgrade file lacks an owner stamp. Adopt it once in place. Previously stamped
// scopes require an exact owner or a verified permanent handoff.
const ownerFile = () => join(stateRoot(),'assistant-chat','assistant-owner.json');
export function activateChat(runtime:ManagedRuntime, owner?:string, predecessor?:{owner:string;scope:string}):ChatConfig{
 return withSynchronousFileLock(configPath()+'.lock',()=>{
  if(!live(runtime))throw Error('forbidden');
  const current=storedConfig(),cid=canonicalAddress(runtime.cid);
  const previous = owner && existsSync(ownerFile()) ? JSON.parse(readFileSync(ownerFile(),'utf8')) : undefined;
  const stamp = (config:ChatConfig) => {
   if(owner) replaceFileAtomically(ownerFile(),JSON.stringify({owner,scope:config.scope}),0o600,{}, {durable:true});
   return config;
  };
  const continuation = predecessor && previous?.owner === predecessor.owner &&
    previous.scope === predecessor.scope && current?.scope === predecessor.scope;
  if(current?.cid===cid && (!previous || (previous.owner===owner && previous.scope===current.scope) || continuation)) {
   if(owner && !previous) openChat(stateRoot()).close();
   bindSetup(current.scope);
   return stamp(current);
  }
  openChat(stateRoot()).close();
  const archives=current?[...(current.archives??[]),{scope:current.scope,cid:current.cid,since:current.since}]:[];
  // First setup already opened this conversation. The Assistant continues it under the same id.
  const config={scope:setupScope()??'ap_'+randomUUID(),cid,since:Date.now(),archives};
  replaceFileAtomically(configPath(),JSON.stringify(config),0o600,{}, {durable:true});
  bindSetup(config.scope);
  return stamp(config);
 });
}
export function verifiedChatBinding(runtime:ManagedRuntime):ChatBinding|undefined{
 if(!chatEnabled()||!live(runtime))return;
 const c=chatConfig();
 if(c?.cid===canonicalAddress(runtime.cid))return {...c,runtime};
}
export function fenced<T>(binding:ChatBinding,work:()=>T){
 if(binding.agentFence)return binding.agentFence(work);
 return withSynchronousFileLock(configPath()+'.lock',()=>{
  const current=verifiedChatBinding(binding.runtime);
  if(!current||current.scope!==binding.scope||current.cid!==binding.cid)throw Error('forbidden');
  return work();
 });
}
