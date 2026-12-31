import {remindOnce,type Remind} from './reply-recovery.js';
import { agentModeRevision, resolveAgentChat, type AgentScope } from './agent-scope.js';
import {channelTarget,discussionPrompt,verifyChannelReference,type ChannelReader,type ChannelReference} from './channel-reference.js';
import { watch } from 'node:fs';
import { dirname } from 'node:path';
import { stateRoot } from '../paths.js';
import { SessionManagement } from '../application/session-management.js';
import { RoleSessionControlAdapter, type RoleSessionControl } from '../application/session-control.js';
import { chatEnabled, chatConfig, type ChatConfig } from './binding.js';
import { staged, linkFiles, filePath, sweepFiles } from './files.js';
import { openChat, type ChatStore } from './store.js';
import type { AgentSession } from '../session/types.js';
import { recoverPersonalCards } from '../statuses/status-store.js';
import { sessionIdentityCid } from '../statuses/status-ledger.js';

interface OwnerInput {key:string;text:string;reference?:ChannelReference;attachment_ids?:string[]}
export function queueOwner(s:ChatStore,b:ChatConfig|AgentScope,input:OwnerInput){
 const files=staged(s,b.scope,'owner',input.attachment_ids??[]);
 if(typeof input.text!=='string'||typeof input.key!=='string')throw Error('invalid_request');
 const text=input.reference?discussionPrompt(input.text,input.reference):input.text+files.map(f=>'\nOwner attachment '+JSON.stringify(f.name)+' at '+filePath(s,f.id)).join('');
 // The receiver checks the full prompt, including references. Never accept undeliverable input.
 if(Buffer.byteLength(text)>32768)throw Error('prompt_too_large');
 return s.commit(b.scope,{side:'owner',key:input.key,text:input.text,files},id=>linkFiles(s,b.scope,files,id),text,input.reference);
}
interface Progress {promptId:string;delivery:string;turnId?:string}
interface DeliveryPort {
 remind?:Remind;
 channel?:ChannelReader;
 generation():string|undefined;
 ledger?():{id:string;seq:number}|undefined;
 lookup(key:string):Progress|undefined;
 submit(input:Parameters<NonNullable<RoleSessionControl['submitPromptV2']>>[0]):Promise<{promptId:string}>;
}
function recordProgress(s:ChatStore,b:ChatConfig|AgentScope,id:string,p:Progress){
 const {scope}=b;
 return s.transaction(()=>{
  let delivery=p.delivery;
  if(delivery==='completed'){
   delivery=s.replied(scope,p.promptId)?'completed':'silent';
   if(delivery==='silent' && 'roleId' in b){
    const row=s.db.prepare('SELECT revision FROM chat_admissions WHERE id=?').get(id);
    if(row && row.revision!==agentModeRevision(b.roleId))delivery='chat_closed';
   }
  }
  if('roleId' in b && delivery!=='accepted' && delivery!=='working')
   s.db.prepare('DELETE FROM chat_admissions WHERE id=?').run(id);
  s.db.prepare("DELETE FROM jobs WHERE scope=? AND id=? AND kind IN ('owner','channel_owner')").run(scope,id);
  const updated=s.db.prepare('UPDATE entries SET delivery=?,promptId=? WHERE scope=? AND id=? AND delivery<>?')
   .run(delivery,p.promptId||null,scope,id,delivery);
  if(updated.changes)s.changed(scope,id);
  return !!updated.changes && delivery==='silent';
 });
}

function currentBinding(b:ChatConfig|AgentScope){
 if(!('roleId' in b))return chatEnabled()&&chatConfig()?.scope===b.scope;
 const now=resolveAgentChat(b.roleId,true);
 return now.mode==='personal'&&now.binding.scope===b.scope&&now.binding.cid===b.cid&&
   now.binding.generation===b.generation&&now.binding.instance===b.instance;
}

/** Only the bound runner drains its queue. Admission is durable even if the socket reply is lost. */
export async function drainOwner(s:ChatStore,b:ChatConfig|AgentScope,port:DeliveryPort){
 const allowed=()=>currentBinding(b);
 const {scope}=b;
 const groups=new Map<string, {id:string,promptId:string}[]>();
 const apply=async(id:string,p:Progress)=>{
  const silent=recordProgress(s,b,id,p);
  const turn=p.turnId??p.promptId;
  if(!silent||!port.remind||!('roleId' in b)||!turn)return;
  const group=groups.get(turn)??[];
  group.push({id,promptId:p.promptId});
  groups.set(turn,group);
 };
 if(!s.db.prepare("SELECT 1 FROM entries WHERE scope=? AND delivery IN ('working','accepted','saved') LIMIT 1").get(scope))return;
 if(!allowed())return;
 // A mode change can prevent a reply even after the runner accepted the prompt.
 // Track the mode at admission across lost acknowledgements and runner restarts.
 if('roleId' in b)s.db.exec('CREATE TABLE IF NOT EXISTS chat_admissions(id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,revision TEXT NOT NULL)');
 try {
 for(const row of s.db.prepare("SELECT id FROM entries WHERE scope=? AND delivery IN ('working','accepted')").all(scope)){
  const id=String(row.id),progress=port.lookup('assistant:'+id);
  if(progress)await apply(id,progress);
  else await apply(id,{promptId:'',delivery:'unknown'});
 }
 for(let count=0;count<32;count++){
  const generation=port.generation();
  if(!generation||!allowed())return;
  // Yield only a pre-submit verification delay. In-flight leases and
  // uncertain submissions keep their original ordering and ledger checks.
  const row=s.db.prepare(`SELECT * FROM jobs WHERE scope=? AND kind IN ('owner','channel_owner')
   AND (kind='owner' OR due<=? OR error IS NOT 'channel_recheck') ORDER BY rowid LIMIT 1`).get(scope,Date.now());
  if(!row)return;
  const id=String(row.id),key='assistant:'+id,payload=JSON.parse(String(row.payload));
  const previous=port.lookup(key);
  if(previous){await apply(id,previous);continue}
  const ledger=port.ledger?.();
  const restarted=payload.generation && payload.generation!==generation;
  if(restarted && (!ledger || ledger.id!==payload.ledger?.id || !(ledger.seq>=payload.ledger.seq))){
   await apply(id,{promptId:'',delivery:'unknown'});continue;
  }
  if(!restarted && Number(row.due)>Date.now())return;
  const attempts=Number(row.attempts);
  const lease=s.transaction(()=>{
   const result=s.db.prepare('UPDATE jobs SET attempts=attempts+1,due=?,payload=?,error=NULL WHERE id=? AND scope=? AND attempts=?')
    .run(Date.now()+60000,JSON.stringify({...payload,generation,ledger}),id,scope,attempts);
   if(result.changes && 'roleId' in b)
    s.db.prepare('INSERT OR REPLACE INTO chat_admissions VALUES (?,?)').run(id,agentModeRevision(b.roleId));
   return result;
  });
  if(!lease.changes)return;
  // Only new supervisors consume this kind. An older process must never
  // deliver a discussion as plain text without revalidating its source.
  if(row.kind==='channel_owner'){
   try{
    if(!port.channel||Date.now()>=payload.retryUntil)throw Error('missing_reader');
    const role='roleId' in b?b.roleId:'Assistant';
    const reference=channelTarget(payload.reference,role,b);
    await verifyChannelReference(reference,port.channel,AbortSignal.timeout(3000));
    channelTarget(reference,role,b);
    if(!allowed()||generation!==port.generation())throw Error('target_changed');
   }catch(error){
    const failure=error as {code?:string;name?:string;retryable?:boolean;message?:string};
    const transient=failure?.retryable ||
     ['timeout','control_unavailable','control-unavailable','prerequisite_unavailable','backend_failure','offline','rate_limited','ETIMEDOUT','ECONNRESET','EPIPE'].includes(failure?.code??'') ||
     ['AbortError','TimeoutError'].includes(failure?.name??'') || /^(timeout|timed out)$/i.test(failure?.message??'');
    const now=Date.now(),retryUntil=payload.retryUntil??now+300000;
    if(transient&&now<retryUntil){
     // No submission occurred. Preserve an earlier uncertain submission's
     // ledger if present, but do not manufacture one on a lookup timeout.
     s.db.prepare('UPDATE jobs SET due=?,payload=?,error=? WHERE id=? AND scope=? AND attempts=?')
      .run(Math.min(retryUntil,now+Math.min(60000,1000*2**Math.min(6,attempts))),JSON.stringify({...payload,retryUntil}),payload.generation?null:'channel_recheck',id,scope,attempts+1);
     if(payload.generation)return;
     continue;
    }
    await apply(id,{promptId:'',delivery:'failed'});continue;
   }
  }
  let receipt:{promptId:string};
  try{
   receipt=await port.submit({commandId:key,text:payload.text,expectedIdentityCid:b.cid,expectedSessionGeneration:generation,
    actorBrowserSession:'personal-chat',source:'owner_admin_console'});
  }catch(error){
   const progress=port.lookup(key);
   if(progress){await apply(id,progress);continue}
   if(['invalid_request','forbidden','conflict'].includes(String((error as {code?:string})?.code))){
    await apply(id,{promptId:'',delivery:'failed'});continue;
   }
   s.db.prepare('UPDATE jobs SET due=? WHERE id=? AND attempts=?').run(Date.now()+Math.min(60000,1000*2**Math.min(6,attempts)),id,attempts+1);
   return;
  }
  await apply(id,port.lookup(key)??{promptId:receipt.promptId,delivery:'accepted'});
 }
 } finally {
  if(port.remind) for(const group of groups.values())
   await remindOnce(s,scope,group,port.remind,allowed);
 }
}
export function startOwnerDelivery(dir:string,session:AgentSession,log:(s:string)=>void,agent?:AgentScope,remind?:Remind){
 const b=agent??chatConfig();
 if((!agent&&!chatEnabled())||!b||sessionIdentityCid(dir)!==b.cid||!session.personalProgress)return;
 const s=openChat(stateRoot()),control=new RoleSessionControlAdapter(dir);
 const port:DeliveryPort={
  channel:control,remind,
  generation:()=>session.isAlive()&&sessionIdentityCid(dir)===b.cid?session.conversationSnapshot?.().sessionGeneration:undefined,
  lookup:key=>session.personalProgress!(key),
  ledger:()=>session.personalLedger?.(),
  submit:input=>new SessionManagement({session:async()=>control},'roleId' in b?b.roleId:'Assistant',()=>{
   if(!session.isAlive()||sessionIdentityCid(dir)!==b.cid||
      session.conversationSnapshot?.().sessionGeneration!==input.expectedSessionGeneration)
    throw Error('target_changed');
   if(!currentBinding(b))throw Error('target_changed');
  }).submitBound(input)
 };
 let stopped=false,running=false,scheduled:ReturnType<typeof setTimeout>|undefined;
 const drain=async()=>{
  if(stopped||running)return;
  running=true;
  try{await drainOwner(s,b,port)}catch{log('Personal message delivery delayed')}
  finally{running=false;if(stopped)s.close()}
 };
 const schedule=()=>{if(!scheduled&&!stopped)scheduled=setTimeout(()=>{scheduled=undefined;void drain()},50)};
 const listener=session.subscribeConversation?.(event=>{
  if(event.kind==='prompt.started'||event.kind==='turn.completed')schedule();
 });
 let watcher:ReturnType<typeof watch>|undefined;
 try{watcher=watch(dirname(s.path),(_,name)=>{if(!name||name==='changed')schedule()});watcher.on('error',()=>watcher?.close())}catch{/* timer fallback */}
 const timer=setInterval(schedule,3000);timer.unref();
 const repair=()=>{try{recoverPersonalCards(b.cid);sweepFiles(s)}catch{log('Personal card index recovery delayed')}};
 repair();const maintenance=setInterval(repair,60000);maintenance.unref();schedule();
 return ()=>{stopped=true;listener?.();watcher?.close();clearInterval(timer);clearInterval(maintenance);clearTimeout(scheduled);if(!running)s.close()};
}
