import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { currentRecipient } from '../notifications/personal-recipient.js';
import { readOnboardingTour } from '../application/tour-record.js';
import { canonicalJson } from '../canonical-json.js';
import { openDatabase } from './schema.js';
import type { Command, Delta, Entry, Job, JobKind, Page, PageQuery, Receipt, Scope } from './types.js';

/** Who a push is from: the agent's own name. The role ID of the personal agent is never shown in place of one. */
export const pushTitle=(role?:string,name?:string)=>name||(!role||role==='Assistant'?'Your agent':role);
export function pushLabel(kind:'message'|'question'|'update'){
 let language='';
 try{language=readOnboardingTour()?.language?.trim().toLowerCase()??''}catch{/* optional preference */}
 const labels=/^(ru(-|$)|русск|russian)/.test(language)?{message:'Новое сообщение',question:'Вопрос',update:'Обновление'}:
  {message:'New message',question:'Question',update:'Update'};
 return labels[kind];
}
export function openChat(root:string){return new ChatStore(join(root,'assistant-chat'))}
const opaque=()=> 'ap1_'+randomBytes(16).toString('hex');
export const digest=(input:unknown)=>createHash('sha256').update(canonicalJson(input)).digest('hex');
const entry=(r:any):Entry=>({id:r.id,seq:r.seq,side:r.side,text:r.text,files:JSON.parse(r.files),at:r.at,seen:!!r.seen,
 ...(r.statusId?{statusId:r.statusId}:{}),...(r.delivery?{delivery:r.delivery}:{}),...(r.promptId?{promptId:r.promptId}:{})});

export class ChatStore {
 readonly db:DatabaseSync;
 readonly path:string;
 private closed=false;
 private dirty=false;
 constructor(dir:string){const {db,path}=openDatabase(dir);this.db=db;this.path=path}
 backup(path:string){
  closeSync(openSync(path,'wx',0o600));
  this.db.prepare('VACUUM INTO ?').run(path);
 }
 close(){if(!this.closed){this.db.close();this.closed=true}}
 transaction<T>(work:()=>T,write=true):T{
  this.db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
  this.dirty=false;
  try{
   const result=work();
   this.db.exec('COMMIT');
   if(this.dirty)this.signalChange();
   return result;
  }
  catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error}
 }
 // Shared replies count for every merged input but have no unique voice attribution.
 linkShared(scope:string,id:string,prompts:readonly string[]){
  if(prompts.length<2)return;
  const link=this.db.prepare('INSERT OR IGNORE INTO shared_replies VALUES(?,?,?)');
  for(const prompt of prompts)link.run(scope,prompt,id);
 }
 replied(scope:string,prompt:string){
  return !!this.db.prepare("SELECT 1 FROM entries WHERE scope=? AND side='assistant' AND promptId=? UNION ALL SELECT 1 FROM shared_replies WHERE scope=? AND promptId=? LIMIT 1").get(scope,prompt,scope,prompt);
 }
 reserve(){
  const seq=Number(this.db.prepare('INSERT INTO counter DEFAULT VALUES').run().lastInsertRowid);
  this.db.prepare('DELETE FROM counter WHERE seq=?').run(seq);
  return seq;
 }
 signalChange(){
  // Cross-process wake only. Failure cannot revoke a durable commit.
  try{writeFileSync(join(dirname(this.path),'changed'),'1',{mode:0o600})}catch{/* recovered by the next snapshot */}
 }
 changed(scope:Scope,id:string){
  this.dirty=true;
  const at=Date.now();
  const cursor=this.db.prepare('INSERT INTO changes(scope,id,at) VALUES (?,?,?)').run(scope,id,at).lastInsertRowid;
  this.db.prepare('UPDATE entries SET createdCursor=? WHERE id=? AND createdCursor IS NULL').run(cursor,id);
  const trimmed=this.db.prepare('DELETE FROM changes WHERE at<? AND cursor < (SELECT max(cursor) FROM changes WHERE scope=?) AND scope=?')
   .run(at-7*86400000,scope,scope);
  if(trimmed.changes)this.db.prepare('INSERT OR IGNORE INTO trimmed VALUES(?)').run(scope);
 }
 commit(scope:Scope,input:Command,attach?:(id:string)=>void,prompt?:string,reference?:import('./channel-reference.js').ChannelReference):Receipt{
  const {key,side,text,files=[]}=input;
  if(!scope||!/^[a-zA-Z0-9._:-]{1,128}$/.test(key)||typeof text!=='string'||(!text.trim()&&!files.length)
    ||Buffer.byteLength(text)>65536||files.length>10)throw Error('invalid_request');
  const hash=digest({text,...(reference?{reference}:{}),files:files.map(({name,mime,sha256,size})=>({name,mime,sha256,size}))});
  return this.transaction(()=>{
   const prior=this.db.prepare('SELECT digest,result FROM requests WHERE scope=? AND side=? AND key=?').get(scope,side,key);
   if(prior){
    if(prior.digest!==hash)throw Error('idempotency_conflict');
    return JSON.parse(String(prior.result)) as Receipt;
   }
   const id=opaque(), seq=this.reserve(), receipt={message_id:id,seq}, owner=side==='owner';
   this.db.prepare('INSERT INTO entries(id,scope,seq,side,text,files,at,seen,delivery,promptId) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id,scope,seq,side,text,JSON.stringify(files),Date.now(),+owner,owner?'saved':null,input.promptId??null);
   if(owner && reference){
    this.db.exec('CREATE TABLE IF NOT EXISTS channel_references(id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE, scope TEXT NOT NULL, reference TEXT NOT NULL)');
    this.db.prepare('INSERT INTO channel_references(id,scope,reference) VALUES (?,?,?)').run(id,scope,JSON.stringify(reference));
   }
   attach?.(id);
   const payload=owner?{commandId:'assistant:'+id,text:prompt??text,...(reference?{reference}:{})}:{
    eventId:'assistant:'+id,delivery:'push-only',title:pushTitle(input.agentId,input.agentName),body:pushLabel('message'),
    // The producer may replace the label with the text. Pushes queued before this marker existed stay as committed.
    ...(text.trim()?{preview:true}:{}),
    target:{kind:'agent',agentId:input.agentId??'Assistant'},anchor:{kind:'fleet-message',messageId:id}
   };
   this.db.prepare('INSERT INTO jobs(id,scope,kind,payload,recipient) VALUES(?,?,?,?,?)').run(id,scope,owner?(reference?'channel_owner':'owner'):'push',JSON.stringify(payload),owner?null:currentRecipient());
   this.db.prepare('INSERT INTO requests VALUES(?,?,?,?,?)').run(scope,side,key,hash,JSON.stringify(receipt));
   this.changed(scope,id);
   return receipt;
  });
 }
 /** Record a setup line inside the caller's transaction. It is already read, waits for no reply and notifies nobody. */
 note(scope:Scope,side:Command['side'],key:string,text:string){
  if(!/^[a-zA-Z0-9._:-]{1,128}$/.test(key)||!text.trim()||Buffer.byteLength(text)>4096)throw Error('invalid_request');
  // The setup record decides what is a repetition. A key used by any other message is a conflict.
  if(this.db.prepare('SELECT 1 FROM requests WHERE scope=? AND side=? AND key=?').get(scope,side,key))throw Error('idempotency_conflict');
  const id=opaque(),seq=this.reserve();
  this.db.prepare('INSERT INTO entries(id,scope,seq,side,text,files,at,seen) VALUES (?,?,?,?,?,?,?,1)').run(id,scope,seq,side,text,'[]',Date.now());
  this.db.prepare('INSERT INTO requests VALUES(?,?,?,?,?)').run(scope,side,key,digest({text,files:[]}),JSON.stringify({message_id:id,seq}));
  this.changed(scope,id);
 }
 discussions(scope:Scope,ids:string[]){
  const result=new Map<string,import('./channel-reference.js').ChannelReference>();
  if(!ids.length||!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_references'").get())return result;
  const rows=this.db.prepare('SELECT id,reference FROM channel_references WHERE scope=? AND id IN (SELECT value FROM json_each(?))').all(scope,JSON.stringify(ids));
  for(const row of rows)result.set(String(row.id),JSON.parse(String(row.reference)));
  return result;
 }
 pending(scope:Scope,kind:JobKind,key?:string):Job[]{
  return this.db.prepare('SELECT id,payload,due,attempts FROM jobs WHERE scope=? AND kind=? AND due<=? AND (? IS NULL OR recipient IS NULL OR recipient=?) ORDER BY due,rowid LIMIT 50')
   .all(scope,kind,Date.now(),key??null,key??null).map(r=>({id:String(r.id),payload:JSON.parse(String(r.payload)),due:Number(r.due),attempts:Number(r.attempts)}));
 }
 delayed(scope:Scope){
  return !!this.db.prepare("SELECT 1 FROM jobs WHERE scope=? AND kind='push' AND error IS NOT NULL LIMIT 1").get(scope);
 }
 summary(scope:Scope){
  const row=this.db.prepare(`SELECT
    (SELECT max(cursor) FROM changes WHERE scope=t.scope) AS cursor,
    u.count, u.revision, e.id AS firstUnreadId,
    EXISTS(SELECT 1 FROM capacity WHERE scope=t.scope) AS capacityWarning,
    EXISTS(SELECT 1 FROM jobs WHERE scope=t.scope AND kind='push' AND error IS NOT NULL) AS delayed
    FROM (SELECT ? AS scope) t LEFT JOIN unread_summary u USING(scope)
    LEFT JOIN entries e ON e.scope=t.scope AND e.seq=u.firstSeq`).get(scope)!;
  const count=Number(row.count??0);
  return {scopeToken:scope,cursor:String(row.cursor??0), unread:count,count,
   revision:Number(row.revision??0),firstUnreadId:row.firstUnreadId===null?null:String(row.firstUnreadId),
   capacityWarning:!!row.capacityWarning,delayed:!!row.delayed};
 }
 page(scope:Scope,query:PageQuery):Page{
  return this.transaction(()=>{
   const limit=query.limit??50;
   if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('invalid_request');
   let before=query.before??Number.MAX_SAFE_INTEGER;
   if(!Number.isSafeInteger(before)||before<1)throw Error('invalid_request');
   const summary=this.summary(scope);
   const around=query.around??(query.firstUnread?summary.firstUnreadId:null);
   if(around){
    const row=this.db.prepare('SELECT seq FROM entries WHERE scope=? AND (id=? OR statusId=?)').get(scope,around,around);
    if(!row)throw Error('not_found');
    const end=this.db.prepare('SELECT seq FROM entries WHERE scope=? AND seq>=? ORDER BY seq LIMIT 1 OFFSET ?')
     .get(scope,row.seq,Math.ceil(limit/2));
    before=Number(end?.seq??Number.MAX_SAFE_INTEGER);
   }
   const forward=query.after!==undefined;
   if(forward&&(!Number.isSafeInteger(query.after)||query.after!<0||query.before!==undefined||around))throw Error('invalid_request');
   const filter=query.unread?'AND seen=0 ':'';
   const rows=this.db.prepare('SELECT * FROM entries WHERE scope=? AND seq'+(forward?'>? ':'<? ')+filter+'ORDER BY seq '+(forward?'ASC':'DESC')+' LIMIT ?')
    .all(scope,query.after??before,limit);
   const items=(forward?rows:rows.reverse()).map(entry);
   const first=items[0]?.seq,last=items.at(-1)?.seq;
   const older=first&&this.db.prepare('SELECT 1 FROM entries WHERE scope=? AND seq<? '+filter+'LIMIT 1').get(scope,first);
   const newer=last&&this.db.prepare('SELECT 1 FROM entries WHERE scope=? AND seq>? '+filter+'LIMIT 1').get(scope,last);
   return {...summary,items,...(older?{nextBefore:first}:{}),...(newer?{nextAfter:last}:{})};
  },false);
 }
 changes(scope:Scope,after:string):Delta{
  if(!/^\d+$/.test(after)||!Number.isSafeInteger(+after))throw Error('invalid_request');
  return this.transaction(()=>{
   const summary=this.summary(scope);
   const known=after==='0'?!this.db.prepare('SELECT 1 FROM trimmed WHERE scope=?').get(scope):this.db.prepare('SELECT 1 FROM changes WHERE scope=? AND cursor=?').get(scope,+after);
   if(!known)return {...summary,items:[],reset:true};
   const rows=this.db.prepare(`SELECT entries.*,changes.cursor FROM changes JOIN entries USING(scope,id)
    WHERE changes.scope=? AND cursor>? ORDER BY cursor LIMIT 100`).all(scope,+after);
   return {...summary,cursor:String(rows.at(-1)?.cursor??summary.cursor),items:[...new Map(rows.map(r=>[r.id,entry(r)])).values()]};
  },false);
 }
 seen(scope:Scope,ids:string[],through?:number,readCards?:(ids:string[])=>void){
  if(ids.length>100||ids.some(id=>typeof id!=='string'))throw Error('invalid_request');
  if(through!==undefined){
   if(ids.length||!Number.isSafeInteger(through)||through<0||through>+this.summary(scope).cursor)throw Error('invalid_request');
  }
  // The status file owns the marker. Never take its author lock inside SQLite.
  let more=false;
  const cards:string[]=[];
  if(readCards){
   const rows=this.db.prepare(`SELECT statusId FROM entries WHERE scope=? AND statusId IS NOT NULL AND seen=0
     AND ${through===undefined?'id IN (SELECT value FROM json_each(?))':'createdCursor<=?'} LIMIT 9`).all(scope,through??JSON.stringify(ids));
   more=rows.length>8;
   cards.push(...rows.slice(0,8).map(row=>String(row.statusId)));
   if(cards.length)readCards(cards);
  }
  this.transaction(()=>{
   for(const statusId of cards){
    const row=this.db.prepare('UPDATE entries SET seen=1 WHERE scope=? AND seen=0 AND statusId=? RETURNING id').get(scope,statusId);
    if(row)this.changed(scope,String(row.id));
   }
   if(more)return;
   if(through!==undefined){
    ids=this.db.prepare(`SELECT id FROM entries WHERE scope=? AND seen=0 AND statusId IS NULL AND createdCursor<=? LIMIT 101`).all(scope,through).map(r=>String(r.id));
    if(ids.length>100){
     // A bulk read changes more rows than a delta page. Invalidate older cursors
     // once instead of writing one change record per historical message.
     this.db.prepare('UPDATE entries SET seen=1 WHERE scope=? AND seen=0 AND statusId IS NULL AND createdCursor<=?').run(scope,through);
     this.db.prepare('DELETE FROM changes WHERE scope=?').run(scope);
     this.db.prepare('INSERT OR IGNORE INTO trimmed VALUES(?)').run(scope);
     this.changed(scope,ids[0]);
     return;
    }
   }
   const mark=this.db.prepare('UPDATE entries SET seen=1 WHERE scope=? AND id=? AND seen=0 AND statusId IS NULL');
   for(const id of ids)if(mark.run(scope,id).changes)this.changed(scope,id);
  });
  return more;
 }
}
