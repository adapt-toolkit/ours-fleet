import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding, type ManagedRuntime } from '../src/assistant-chat/binding.js';
import { publish } from '../src/assistant-chat/tools.js';

let home:string,runtime:ManagedRuntime;
const cid=agentId('Assistant') + '@'+'a'.repeat(64);
beforeEach(()=>{
 home=mkdtempSync(join(tmpdir(),'chat-tools-'));vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');vi.stubEnv('OURS_FLEET_HOME',home);
 const dir=agentDir('Assistant');mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
 writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify({cid,generation:2,capability:'test'}));
 runtime={role:'Assistant',dir,cid,generation:2,capability:'test',task:false};
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true})});
function enable(){activateChat(runtime);return verifiedChatBinding(runtime)!}
import { drainChatPush } from '../src/notifications/assistant-producer.js';
import { statusRequest } from '../src/notifications/status-producer.js';
import { publishStatus, editLinked, recordPermissionRequest, type StatusRecord } from '../src/statuses/status-store.js';
const config={origin:'https://example.invalid',token:'a'.repeat(40)};
it('retains the exact committed event across lost ACK, retry, and reopen without a second event',async()=>{
 const b=enable();let s=openChat(stateRoot());
 const ids=['a','b'].map(key=>publish(b,{request_key:key,text:'private'}).message_id);
 const sent:string[]=[];
 const post=async(_url:unknown,init:any)=>{
  sent.push(init.body);
  if(sent.length===1)throw Error('lost ACK');
  return Response.json({id:'id',duplicate:true});
 };
 try{
  await drainChatPush(s,config,post);
  expect(sent.map(x=>JSON.parse(x).anchor.messageId)).toEqual(ids);
  expect(sent.join('')).not.toContain('private');
  s.close();s=openChat(stateRoot());
  s.db.exec('UPDATE jobs SET due=0');
  await drainChatPush(s,config,post);
  expect(sent[2]).toBe(sent[0]);
  await drainChatPush(s,config,post);
  expect(sent).toHaveLength(3);
  expect(s.pending(b.scope,'push')).toHaveLength(0);
 }finally{s.close()}
});
it('pauses between deliveries if the operator switches mode during a send',async()=>{
 const b=enable(),s=openChat(stateRoot());
 try {
  for(const key of ['a','b'])publish(b,{request_key:key,text:'private'});
  await drainChatPush(s,config,async()=>{
   vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
   return Response.json({id:'ok'});
  });
  expect(s.pending(b.scope,'push')).toHaveLength(1);
 }finally{s.close()}
});
it.each([400,401,403,409,429,503])('retains a failed %i without starving other events',async code=>{
 const b=enable(),s=openChat(stateRoot());
 try{
  for(const key of ['a','b'])publish(b,{request_key:key,text:'private'});
  let calls=0;
  await drainChatPush(s,config,async()=>++calls===1?new Response('',{status:code}):Response.json({id:'ok',capacityWarning:'receipts'}));
  expect(calls).toBe(2);
  const rows=s.db.prepare('select * from jobs').all();
  expect(rows).toHaveLength(1);
  expect(rows[0].due).toBeGreaterThan(Date.now());
  expect(s.summary(b.scope).capacityWarning).toBe(true);
 }finally{s.close()}
});
it('does not forward old messages to a replacement credential',async()=>{
 const b=enable(),s=openChat(stateRoot());
 try{
  publish(b,{request_key:'a',text:'Hi'});
  await drainChatPush(s,config,async()=>new Response('',{status:503}));
  s.db.exec('UPDATE jobs SET due=0');
  const different=vi.fn();
  await drainChatPush(s,{...config,token:'b'.repeat(40)},different);
  expect(different).not.toHaveBeenCalled();
 }finally{s.close()}
});
it('titles questions, updates and permission requests with the name of the agent, never its role ID',()=>{
 runtime.name='Max';
 const b=enable(),author={role:'Assistant',displayName:'Max',identityCid:cid,personal:b};
 const send=(status:StatusRecord)=>statusRequest(status,status.notification_events![0]).body;
 const update=publishStatus(author,{kind:'update',title:'Private',body:'private',request_key:'u'}).status;
 const question=publishStatus(author,{kind:'question',title:'Private',body:'private',request_key:'q',interaction:{mode:'text'}}).status;
 const permission=recordPermissionRequest(author,{sessionGeneration:'g1',permissionId:'p1',title:'rm private',options:[],requestedAt:new Date().toISOString()});
 expect([update,question,permission].map(status=>send(status).title)).toEqual(['Max','Max','Max']);
 expect(send(permission).body).toBe('Permission requested');
});
it('has only one status event even when changed before confirmation',()=>{
 const b=enable(),author={role:'Assistant',identityCid:cid,personal:b};
 const first=publishStatus(author,{kind:'alert',title:'Private',body:'private',request_key:'r'}).status;
 const event=statusRequest(first,first.notification_events![0]);
 editLinked(b,{status_id:first.status_id,title:'Second',body:'Changed',request_key:'x',expected_revision:1});
 const r=publishStatus(author,{kind:'alert',title:'Private',body:'private',request_key:'r'}).status;
 expect(r.notification_events).toHaveLength(1);
 expect(statusRequest(r,r.notification_events![0])).toEqual(event);
});
import { StatusNotificationProducer } from '../src/notifications/status-producer.js';
it('isolates a conflicting status receipt across retries without losing the event',async()=>{
 const b=enable(),author={role:'Assistant',identityCid:cid,personal:b};
 publishStatus(author,{kind:'alert',title:'Private',body:'private',request_key:'r'});
 const request=vi.fn(async()=>new Response('event id reused',{status:409}));
 const service=new StatusNotificationProducer(config,()=>{},request,false);
 try{await service.drain();await service.drain();expect(request).toHaveBeenCalledTimes(1)}
 finally{await service.close()}
 const restarted=new StatusNotificationProducer(config,()=>{},request,false);
 try{await restarted.drain();await restarted.drain();expect(request).toHaveBeenCalledTimes(2)}
 finally{await restarted.close()}
});

import { markStatusSeen } from '../src/statuses/status-store.js';
import { AssistantProducer } from '../src/notifications/assistant-producer.js';
it('recovers once per manager after a permanent refusal and clears the capacity warning',async()=>{
 const b=enable(),s=openChat(stateRoot());
 const post=vi.fn(async()=>Response.json({id:'recovered'}));
 try {
  publish(b,{request_key:'first',text:'Hi'});
  expect(s.summary(b.scope).delayed).toBe(false);
  await drainChatPush(s,config,async()=>Response.json({id:'first',capacityWarning:'receipts'}));
  publish(b,{request_key:'second',text:'Hi'});
  await drainChatPush(s,config,async()=>new Response('',{status:409}));
  await drainChatPush(s,config,post);
  expect(post).not.toHaveBeenCalled();
  vi.stubGlobal('fetch',post);
  const manager=new AssistantProducer(config,()=>{});
  try{await vi.waitFor(()=>expect(post).toHaveBeenCalledTimes(1))}finally{await manager.close()}
  expect(s.summary(b.scope)).toMatchObject({capacityWarning:false,delayed:false});
 }finally{vi.unstubAllGlobals();s.close()}
});
it('rotates a provisioned credential for a single instance without redirecting sends or resolves',async()=>{
 const b=enable(),s=openChat(stateRoot());
 const installed={...config,expectedInstanceId:'i1'};
 const rotated={...installed,token:'b'.repeat(40)};
 const moved={...rotated,expectedInstanceId:'i2'};
 const post=vi.fn(async()=>Response.json({id:'ok'}));
 const author={role:'Assistant',identityCid:cid,personal:b};
 const card=publishStatus(author,{kind:'alert',title:'Private',body:'private',request_key:'r'}).status;
 async function drain(c:typeof installed){
  const service=new StatusNotificationProducer(c,()=>{},post,false);
  try{await service.drain()}finally{await service.close()}
 }
 try {
  await drain(installed);
  expect(post).toHaveBeenCalledTimes(1);
  markStatusSeen(card.status_id,1);
  publish(b,{request_key:'a',text:'Hi'});
  await drainChatPush(s,installed,async()=>new Response('',{status:503}));
  s.db.exec('UPDATE jobs SET due=0');
  await drain(moved);await drainChatPush(s,moved,post);
  expect(post).toHaveBeenCalledTimes(1);
  await drain(rotated);await drainChatPush(s,rotated,post);
  expect(post).toHaveBeenCalledTimes(3);
 }finally{s.close()}
});

import { bindRecipient,currentRecipient,recipient } from '../src/notifications/personal-recipient.js';
it.each(['','garbage','a'.repeat(64)+'\n'])('repairs invalid recipient markers without blocking messages (%s)',bad=>{
 const b=enable(),s=openChat(stateRoot());
 try{
  writeFileSync(join(stateRoot(),'assistant-notification-recipient'),bad);
  publish(b,{request_key:'first',text:'Hi'});
  expect(s.db.prepare('SELECT recipient FROM jobs').get()?.recipient).toBeNull();
  bindRecipient(config);
  expect(currentRecipient()).toBe(recipient(config));
 }finally{s.close()}
});
it('signals only changes in delayed state, including a recipient mismatch',async()=>{
 const b=enable(),s=openChat(stateRoot());
 bindRecipient(config);
 try{
  publish(b,{request_key:'first',text:'Hi'});
  const wake=vi.spyOn(s,'signalChange');
  const moved={...config,token:'b'.repeat(40)};
  const post=vi.fn(async()=>new Response('',{status:503}));
  await drainChatPush(s,moved,post);await drainChatPush(s,moved,post);
  expect(post).not.toHaveBeenCalled();
  expect(s.summary(b.scope).delayed).toBe(true);
  expect(wake).toHaveBeenCalledTimes(1);
  await drainChatPush(s,config,post);
  expect(wake).toHaveBeenCalledTimes(1);
  s.db.exec('UPDATE jobs SET due=0');
  await drainChatPush(s,config,async()=>Response.json({id:'recovered'}));
  expect(wake).toHaveBeenCalledTimes(2);
  expect(s.summary(b.scope).delayed).toBe(false);
 }finally{s.close()}
});
