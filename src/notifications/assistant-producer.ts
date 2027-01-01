import { localService, type ProducerConfig } from './outbox.js';
import { postLocal } from './local-request.js';
import { ReadPushes } from './read-pushes.js';
import { messagePreview } from './status-producer.js';
import { recipient } from './personal-recipient.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { notificationBinding } from '../assistant-chat/notification-binding.js';
import { openChat, type ChatStore } from '../assistant-chat/store.js';
import { stateRoot } from '../paths.js';

export function capacityWarning(s:ChatStore,scope:string,warning:boolean){
 const result=s.db.prepare(warning?'INSERT OR IGNORE INTO capacity VALUES (?)':'DELETE FROM capacity WHERE scope=?').run(scope);
 if(result.changes)s.signalChange();
}
/** The text leaves the chat only for the notification service on this computer; any other service gets the label. */
function request(s:ChatStore,scope:string,id:string,payload:Record<string,unknown>,local:boolean){
 const {preview,...event}=payload;
 if(!preview||!local)return event;
 const row=s.db.prepare('SELECT text FROM entries WHERE scope=? AND id=?').get(scope,id);
 return {...event,body:messagePreview(String(row?.text??''))||event.body};
}
export async function drainChatPush(s:ChatStore,config:ProducerConfig,post?:typeof fetch,signal?:AbortSignal,accepted?:(eventId:string)=>void){
 const scopes=s.db.prepare("SELECT DISTINCT scope FROM jobs WHERE kind='push' AND (due<=? OR (recipient<>? AND error IS NULL))").all(Date.now(),recipient(config));
 for(const row of scopes){
  if(signal?.aborted)return;
  await drainScope(s,{scope:String(row.scope)},config,post,signal,accepted);
 }
}
async function drainScope(s:ChatStore,b:{scope:string},config:ProducerConfig,post:typeof fetch|undefined,signal?:AbortSignal,accepted?:(eventId:string)=>void){
 const key=recipient(config);
 const updateDelay=(change:()=>unknown)=>{
  const wasDelayed=s.delayed(b.scope);
  change();
  if(wasDelayed!==s.delayed(b.scope))s.signalChange();
 };
 if(s.db.prepare("SELECT 1 FROM jobs WHERE scope=? AND kind='push' AND recipient<>? AND error IS NULL LIMIT 1").get(b.scope,key)){
  updateDelay(()=>s.db.prepare("UPDATE jobs SET error='recipient_changed' WHERE scope=? AND kind='push' AND recipient<>? AND error IS NULL").run(b.scope,key));
 }
 const inactive=new Set<string>(),local=localService(config);
 for(const job of s.pending(b.scope,'push',key)){
  if(signal?.aborted)return;
  const target=job.payload.target as {kind?:string;agentId?:string}|undefined;
  const anchor=job.payload.anchor as {kind?:string;messageId?:string}|undefined;
  if(target?.kind!=='agent'||!target.agentId||anchor?.kind!=='fleet-message'||anchor.messageId!==job.id||
   job.payload.eventId!=='assistant:'+job.id||inactive.has(target.agentId))continue;
  if(notificationBinding(target.agentId)?.scope!==b.scope){inactive.add(target.agentId);continue}
  // A replaced credential cannot inherit a pending queue. Keep blocked jobs for recovery.
  const leased=s.db.prepare(`UPDATE jobs SET due=?, attempts=attempts+1,recipient=?
   WHERE scope=? AND id=? AND attempts=? AND due<=? AND (recipient IS NULL OR recipient=?)`)
   .run(Date.now()+30000,key,b.scope,job.id,job.attempts,Date.now(),key);
  if(!leased.changes)continue;
  const done=()=>s.db.prepare('DELETE FROM jobs WHERE id=? AND attempts=?').run(job.id,job.attempts+1);
  let error='offline',delay=Math.min(300000,Math.floor((1000+Math.random()*500)*2**Math.min(job.attempts,9)));
  try{
   const timeout=AbortSignal.timeout(10000);
   const init={signal:signal?AbortSignal.any([signal,timeout]):timeout,
    headers:{...(config.gatewayCredential?{'X-Ours-Api-Token':config.gatewayCredential,'X-Ours-Notifications-Producer':config.token}:
     {Authorization:'Bearer '+config.token}),'Content-Type':'application/json'} as Record<string,string>,body:JSON.stringify(request(s,b.scope,job.id,job.payload,local))};
   const url=config.origin+'/api/v1/send';
   // Message text may travel only on the direct connection, never through a proxy configured for fetch.
   const response=local&&!post?await postLocal(url,init):await (post??fetch)(url,{method:'POST',redirect:'error',...init});
   if(response.ok){
    const ack=await response.json() as {id?:string;capacityWarning?:string};
    if(!ack.id)throw Error('missing_receipt');
    capacityWarning(s,b.scope,ack.capacityWarning==='receipts');
    updateDelay(done);accepted?.('assistant:'+job.id);continue;
   }
   await response.body?.cancel();
   error='HTTP_'+response.status;
   if([400,409].includes(response.status))delay=Number.MAX_SAFE_INTEGER-Date.now()-10000;
   else if([401,403].includes(response.status))delay=300000;
   else if(response.status===429){
    const header=response.headers.get('retry-after');
    if(header)delay=Math.max(delay,Number.isFinite(Number(header))?Number(header)*1000:Date.parse(header)-Date.now()||0);
   }
  }catch{/* Never log response bodies or credentials. */}
  updateDelay(()=>s.db.prepare('UPDATE jobs SET due=?,error=? WHERE id=? AND attempts=?')
   .run(Date.now()+delay,error,job.id,job.attempts+1));
 }
}

/** Lifetime belongs to the Fleet manager even when no web client is running. */
export class AssistantProducer {
 private readonly stop=new AbortController();
 private readonly timer:ReturnType<typeof setInterval>;
 private active?:Promise<void>;
 private store?:ChatStore;
 private readonly read:ReadPushes;
 constructor(private config:ProducerConfig,private warn:(message:string)=>void){
  this.read=new ReadPushes(config);
  this.timer=setInterval(()=>this.drain(),1000);
  this.timer.unref();this.drain();
 }
 private drain(){
  if(this.active||this.stop.signal.aborted)return;
  this.active=(async()=>{
   if(!this.store){
    if(!existsSync(join(stateRoot(),'assistant-chat','chat.db')))return;
    this.store=openChat(stateRoot());
    this.store.db.prepare("UPDATE jobs SET due=0 WHERE kind='push' AND recipient=? AND error IN ('HTTP_400','HTTP_409')").run(recipient(this.config));
   }
   const store=this.store;
   await drainChatPush(store,this.config,undefined,this.stop.signal,id=>this.read.accepted(id));
   await this.read.cancel(ids=>store.db.prepare("SELECT 'assistant:'||id AS event FROM entries WHERE seen=1 AND id IN (SELECT substr(value,11) FROM json_each(?))")
    .all(JSON.stringify(ids)).map(row=>String(row.event)),this.stop.signal);
  })().catch(()=>this.warn('Personal notifications pending; check conversation storage')).finally(()=>{this.active=undefined});
 }
 async close(){clearInterval(this.timer);this.stop.abort();await this.active;this.store?.close()}
}
