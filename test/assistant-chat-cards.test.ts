import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding, type ManagedRuntime } from '../src/assistant-chat/binding.js';

let home:string,runtime:ManagedRuntime;
const cid=agentId('Assistant') + '@'+'a'.repeat(64);
beforeEach(()=>{
 home=mkdtempSync(join(tmpdir(),'chat-tools-'));vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');vi.stubEnv('OURS_FLEET_HOME',home);
 const dir=agentDir('Assistant');mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
 writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify({cid,generation:2,capability:'test'}));
 runtime={role:'Assistant',dir,cid,generation:2,capability:'test',task:false};
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true})});
import { stageBytes, loadFile } from '../src/assistant-chat/files.js';
import { indexCard } from '../src/assistant-chat/cards.js';
import { publishStatus, editLinked, recordAnswer, findStatus, markStatusSeen, closeStatus, listAuthorStatuses, deleteTaskStatuses } from '../src/statuses/status-store.js';
import { statusRequest } from '../src/notifications/status-producer.js';
import { publicStatus } from '../src/statuses/status-routes.js';
import { statusLedgerEntries } from '../src/statuses/status-ledger.js';
const who={identityCid:cid,role:'Assistant'};
const update={kind:'update',title:'Private',body:'text',request_key:'new'};
const question={...update,kind:'question',interaction:{mode:'text'}};
const answer={expectedRevision:1,submissionId:'firstsubmission',text:'yes'};
function enable(){activateChat(runtime);return {...who,personal:verifiedChatBinding(runtime)!}}
it('freezes the first push and original retry digest, preserves seen and rejects stale edits',()=>{
 const author=enable();
 const first=publishStatus(author,update).status,id=first.status_id;
 const send=statusRequest(first,first.notification_events![0]);
 expect(send.body.body).toBe('Update');
 const edit={status_id:id,request_key:'change',title:'New',body:'changed',expected_revision:1};
 expect(editLinked(author.personal,edit).revision).toBe(2);
 expect(editLinked(author.personal,edit).revision).toBe(2);
 expect(()=>editLinked(author.personal,{...edit,request_key:'next'})).toThrow(/revision/);
 expect(()=>editLinked(author.personal,{...edit,request_key:'next',expected_revision:2,body:'next'})).toThrow(/rate/);
 expect(markStatusSeen(id,1).changed).toBe(false);
 const replay=publishStatus(author,update);
 expect(replay.replayed).toBe(true);
 expect(statusRequest(replay.status,replay.status.notification_events![0])).toEqual(send);
 expect(()=>publishStatus(author,{...update,body:'changed'})).toThrow(/request_key/);
 markStatusSeen(id,2);
 editLinked(author.personal,{...edit,request_key:'third',expected_revision:2,body:'third'},new Date(Date.now()+6100));
 const current=findStatus(id)!;
 expect(current.seen_revision).toBe(3);
 expect(current.notification_events?.map(e=>[e.op,e.eventId])).toEqual([['send','status:'+id+':1'],['resolve','status:'+id+':1']]);
 expect(publicStatus(current)).not.toHaveProperty('personal');
 expect(statusLedgerEntries(current)).toEqual([]);
 expect(()=>closeStatus(who,id,'closed')).toThrow();
 closeStatus(author,id,'closed');
 expect(()=>editLinked(author.personal,{...edit,expected_revision:3,request_key:'c'})).toThrow();
});
it('keeps one shared question, disallows a different answer and recovers a replacement after a crash',()=>{
 const a=enable(),old=publishStatus(a,question).status;
 const next=publishStatus(a,{...question,request_key:'next',supersedes:old.status_id}).status;
 const path=join(stateRoot(),'statuses',cid,old.status_id+'.json');
 writeFileSync(path,JSON.stringify(old));
 writeFileSync(join(stateRoot(),'statuses',cid,'.replacement'),JSON.stringify([old.status_id,next.status_id]));
 expect(()=>recordAnswer(old.status_id,answer)).toThrow(/closed/);
 expect(recordAnswer(next.status_id,answer).replayed).toBe(false);
 expect(recordAnswer(next.status_id,answer).replayed).toBe(true);
 expect(()=>recordAnswer(next.status_id,{...answer,submissionId:'anothersurface'})).toThrow(/already_answered/);
 expect(()=>publishStatus(a,{...question,request_key:'late',supersedes:next.status_id})).toThrow(/active/);
 expect(listAuthorStatuses(cid)).toHaveLength(2);
});
it('rebuilds the status projection without republishing, using the original sequence and staged photo',()=>{
 const old=publishStatus(who,{...update,request_key:'legacy'});
 const a=enable(),s=openChat(stateRoot());
 try{
  expect(publishStatus(a,{...update,request_key:'legacy'}).status.status_id).toBe(old.status.status_id);
  for(const item of [question,{...update,request_key:'u'}]){
   const f=stageBytes(s,a.personal.scope,'assistant','a.png','image/png',Buffer.from('abc'));
   const attachments=[{id:f.id,name:f.name,media_type:f.mime,size:f.size,sha256:f.sha256}];
   const q=publishStatus(a,{...item,attachments}).status;
   const page=s.page(a.personal.scope,{around:q.status_id});
   const row=page.items.at(-1)!;
   expect(row.statusId).toBe(q.status_id);
   expect(loadFile(s,a.personal.scope,row.id,f.id).bytes.toString()).toBe('abc');
   s.db.prepare('DELETE FROM entries WHERE id=?').run(row.id);
   indexCard(q);indexCard(q);
   expect(s.page(a.personal.scope,{}).items.at(-1)?.seq).toBe(row.seq);
   const again=()=>publishStatus(a,{...item,request_key:'different',attachments});
   if(item===question)expect(again).toThrow(/file/);
   else expect(again()).toMatchObject({duplicate:true,status:{status_id:q.status_id}});
  }
  expect(s.pending(a.personal.scope,'push')).toHaveLength(0);
  expect(s.page(a.personal.scope,{}).items).toHaveLength(2);
 }finally{s.close()}
});
import * as telegram from '../src/statuses/telegram.js';
it('keeps push with Telegram, resolves an unread closed card once and fences stale close',()=>{
 const author=enable();
 telegram.setStatusChannel({workspace:'https://example.invalid',route:'test',revision:'1',since:new Date().toISOString()});
 const send=vi.spyOn(telegram,'sendTelegram').mockResolvedValue(undefined);
 try{
  const c=publishStatus(author,update).status;
  publishStatus(author,update);
  expect(send).toHaveBeenCalledTimes(1);
  expect(c.notification_events?.[0].op).toBe('send');
  expect(()=>closeStatus({...author,personal:{...author.personal,runtime:{...runtime,generation:1}}},c.status_id,'old')).toThrow();
  closeStatus(author,c.status_id,'end');
  expect(findStatus(c.status_id)?.notification_events?.map(e=>e.op)).toEqual(['send','resolve']);
 }finally{send.mockRestore()}
});
it('replaces a question Fleet asked outside the chat with one in it, and deletes that with its mission, file included',()=>{
 const task_id='0mye8z8lc38790421',about={task_id,what:'block',of:'Which one?'} as const;
 const fleet=publishStatus({...who,about},{kind:'question',title:'Blocked',body:'secret plan',interaction:{mode:'text'}}).status;
 const a=enable(),s=openChat(stateRoot());
 try{
  const file=stageBytes(s,a.personal.scope,'assistant','plan.txt','text/plain',Buffer.from('plan'));
  const attachments=[{id:file.id,name:file.name,media_type:file.mime,size:file.size,sha256:file.sha256}];
  const again=publishStatus(a,{...question,request_key:'again',supersedes:fleet.status_id,attachments}).status;
  expect(again).toMatchObject({about,personal:{scope:a.personal.scope}});
  const row=()=>s.db.prepare('SELECT seen,text FROM entries WHERE statusId=?').get(again.status_id);
  expect(row()).toMatchObject({seen:0});
  const third=publishStatus(a,{...question,request_key:'third',supersedes:again.status_id}).status;
  expect(row()).toMatchObject({seen:1});
  expect(deleteTaskStatuses(task_id)).toBe(3);
  expect([fleet,again,third].map(item=>findStatus(item.status_id))).toEqual([undefined,undefined,undefined]);
  expect(()=>loadFile(s,a.personal.scope,again.personal!.id,file.id)).toThrow('file_not_found');
  expect(row()).toMatchObject({seen:1,text:''});
 }finally{s.close()}
});
