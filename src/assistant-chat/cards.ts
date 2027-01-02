import { currentRecipient } from '../notifications/personal-recipient.js';
import { createHash } from 'node:crypto';
import { stateRoot } from '../paths.js';
import type { StatusRecord } from '../statuses/status-store.js';
import { staged, linkFiles, removeFile } from './files.js';
import { openChat, digest, pushLabel, pushTitle } from './store.js';
import { activePrompts, type ChatBinding } from './binding.js';
import { memberKey, readMember } from '../supervisor/catalog.js';

export interface PersonalCard {
 promptIds?:string[]; blocked?:number; recipient?:string|null; scope:string; seq:number; id:string; original:string; push:{title:string;body:string};
 /** The publishing agent's unique ID (its catalog incarnation). Cards of earlier releases have only the conversation's. */
 agent?:string;
 editedAt?:number; edits:Array<{key:string;digest:string;revision:number}>;
}
export const cardDigest=(r:StatusRecord)=>digest([r.kind,r.title,r.body,r.interaction??null,r.supersedes??null,
 r.attachments.map(({name,media_type,size,sha256})=>[name,media_type,size,sha256]),...(r.about?[r.about]:[])]);

/** Caller holds the author lock. File references are durable before the status can become visible. */
export function prepareCard(b:ChatBinding,record:StatusRecord){
 const s=openChat(stateRoot());
 try{
  return s.transaction(()=>{
   const id='ap1_'+createHash('sha256').update(b.scope+':'+record.status_id).digest('hex').slice(0,32);
   const files=staged(s,b.scope,'assistant',record.attachments.map(a=>a.id));
   for(const [i,f] of files.entries()){
    const a=record.attachments[i];
    if(f.name!==a.name||f.mime!==a.media_type||f.size!==a.size||f.sha256!==a.sha256)throw Error('invalid_file');
   }
   linkFiles(s,b.scope,files,id);
   const agent=readMember(memberKey(b.runtime.role,'permanent'))?.incarnation;
   return {id,...(agent?{agent}:{}),promptIds:activePrompts(b.runtime),recipient:currentRecipient(),scope:b.scope,seq:s.reserve(),original:cardDigest(record),edits:[],
    push:{title:pushTitle(b.runtime.role,b.runtime.name),body:pushLabel(record.kind==='question'?'question':'update')}};
  });
 }finally{s.close()}
}

/** Persist the previous receipt before replacing the one crash-safe receipt in the status file. */
export function priorEdit(record:StatusRecord,key:string){
 const p=record.personal!,s=openChat(stateRoot());
 try{
  return s.transaction(()=>{
   for(const e of p.edits)s.db.prepare('INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?)')
     .run(p.scope,record.status_id,e.key,e.digest,String(e.revision));
   const previous=s.db.prepare('SELECT digest,result FROM requests WHERE scope=? AND side=? AND key=?').get(p.scope,record.status_id,key);
   return previous?{digest:previous.digest,revision:Number(previous.result)}:undefined;
  });
 }finally{s.close()}
}

/** A derived pointer only. The status file remains the sole copy of the card and its pending push. */
export function indexCard(record:StatusRecord){
 const p=record.personal;if(!p)return;
 const s=openChat(stateRoot());
 try{
  s.transaction(()=>{
   // A restored chat backup can be older than a durable status file.
   if(Number(s.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='counter'").get()?.seq??0)<p.seq){
    s.db.prepare('INSERT INTO counter(seq) VALUES(?)').run(p.seq);
    s.db.prepare('DELETE FROM counter WHERE seq=?').run(p.seq);
   }
   // Replaced or settled by Fleet: nothing is left to read. Closed by its author, it stays news until displayed.
   const seen=!!record.answer || !!record.seen_revision || !!record.closed?.superseded_by || !!record.closed?.settled;
   const version=digest(['shared-seen',record.revision,record.state,record.seen_revision??0,record.answer??null]);
   const result=s.db.prepare(`INSERT INTO entries(scope,id,seq,side,text,files,at,seen,statusId,version,promptId)
     VALUES(?,?,?,'assistant','','[]',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,seen=MAX(entries.seen,excluded.seen)
     WHERE entries.version<>excluded.version`).run(p.scope,p.id,p.seq,Date.parse(record.created_at),+seen,record.status_id,version,p.promptIds?.length===1?p.promptIds[0]:null);
   if(result.changes){s.linkShared(p.scope,p.id,p.promptIds??[]);s.changed(p.scope,p.id)}
  });
 }finally{s.close()}
}

/** The card is being deleted with its mission. The chat keeps an empty, read row ("unavailable") and no file of it. */
export function dropCard(record:StatusRecord){
 const p=record.personal;if(!p)return;
 const s=openChat(stateRoot());
 try{
  if(s.db.prepare('SELECT 1 FROM entries WHERE scope=? AND id=?').get(p.scope,p.id))for(const file of record.attachments)removeFile(s,p.scope,p.id,file.id);
  s.transaction(()=>{
   if(s.db.prepare('UPDATE entries SET seen=1 WHERE scope=? AND id=?').run(p.scope,p.id).changes)s.changed(p.scope,p.id);
  });
 }finally{s.close()}
}
