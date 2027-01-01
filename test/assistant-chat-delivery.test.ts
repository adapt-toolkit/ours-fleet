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
function enable(){activateChat(runtime);return verifiedChatBinding(runtime)!}
import { buildWebServer } from '../src/web/server.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';
import { drainOwner, queueOwner } from '../src/assistant-chat/delivery.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { publish } from '../src/assistant-chat/tools.js';

it('persists authenticated input before admission, isolates scope and denies raw output',async()=>{
 const b=enable();
 const services={repository:{list:async()=>[{id:'Assistant'}],get:async()=>({id:'Assistant'}),stateDir:()=>runtime.dir},
  session:async()=>({readFileReference:async()=>({name:'report.md',mime:'text/markdown',size:6,data:Buffer.from('REPORT').toString('base64')}),describe:async()=>({snapshot:{alive:true,readiness:'idle',backend:'acp',sessionId:'s1',generation:'g1'},features:['generation_bound_prompts','idle_bound_prompts','targeted_voice_interrupt']}),conversationPage:async()=>({snapshot:{sessionGeneration:'g1'},events:[{text:'PRIVATE-TRACE'}]})})} as any;
 const boundary={origin:'http://127.0.0.1:49273',host:'127.0.0.1:49273'};
 const dir=join(home,'auth');mkdirSync(dir);
 const server=await buildWebServer(services,boundary,{auth:new WebAuth(boundary.origin,boundary.host,Date.now,new TrustedDeviceStore(dir))});
 try {
  const app=server.app;
  const exchange=await app.inject({method:'POST',url:'/api/v1/auth/exchange',headers:{host:boundary.host,origin:boundary.origin,authorization:'Bootstrap '+server.auth.bootstrapSecret}});
  const cookie=([].concat(exchange.headers['set-cookie'] as never)).map((v:string)=>v.split(';')[0]).join('; ');
  const headers={host:boundary.host,origin:boundary.origin,cookie,'x-csrf-token':exchange.json().csrfToken};
  const url='/api/v1/assistant-chat/messages',payload={scopeToken:b.scope,key:'test',text:'Hi'};
  const get=(url:string)=>app.inject({method:'GET',url,headers});
  expect((await app.inject({url,headers:{host:boundary.host,authorization:'Bearer expired'}})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url,headers:{...headers,'x-csrf-token':'bad'},payload})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url,headers,payload:{...payload,scopeToken:'other'}})).statusCode).toBe(409);
  expect((await app.inject({method:'POST',url,headers,payload})).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url,headers,payload})).statusCode).toBe(200);
  expect((await get(url)).json().items).toMatchObject([{text:'Hi',delivery:'saved'}]);
  expect((await get('/api/v1/roles/Assistant/conversation')).statusCode).toBe(403);
  expect((await get('/api/v1/roles/Assistant/voice-capabilities')).json()).toEqual({supported:true,scopeToken:b.scope,sessionGeneration:'g1'});
  expect((await app.inject({method:'POST',url:'/api/v1/roles/Assistant/live-presence',headers,payload:{expectedSessionGeneration:'g1'}})).statusCode).toBe(403);
  expect((await get('/api/v1/assistant-chat/capabilities')).json()).toMatchObject({mode:'personal',canOpenFiles:true});
  const fileRead=(scopeToken?:string)=>app.inject({method:'POST',url:'/api/v1/roles/Assistant/files/read',headers,payload:{path:'/home/me/report.md',scopeToken}});
  expect((await fileRead(b.scope)).body).toBe('REPORT');
  expect((await fileRead()).statusCode).toBe(403);
  expect((await fileRead('other')).statusCode).toBe(403);
  expect((await get('/api/v1/previews?ids=Assistant')).body).not.toContain('PRIVATE-TRACE');
  expect((await get(url)).body).not.toContain('PRIVATE-TRACE');
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  expect(verifiedChatBinding(runtime)).toBeUndefined();
  expect((await get('/api/v1/assistant-chat/capabilities')).json()).toMatchObject({mode:'read_only',scopeToken:b.scope,canSend:false});
  expect((await get(url)).json().items).toHaveLength(1);
  expect((await get('/api/v1/roles/Assistant/conversation')).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url,headers,payload})).statusCode).toBe(403);
  // A choice of the removed work log view from an earlier release means personal chat.
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','legacy');
  expect((await get('/api/v1/assistant-chat/capabilities')).json().mode).toBe('personal');
  expect((await get('/api/v1/roles/Assistant/conversation')).statusCode).toBe(403);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  expect(enable().scope).toBe(b.scope);
  expect((await get(url)).json().items).toHaveLength(1);
 }finally{await server.app.close()}
});
it.each(['acp','codex-app-server'])('%s reconciles an admission whose reply was lost and a started turn after restart',async backend=>{
 const b=enable(),s=openChat(stateRoot()),dir=join(runtime.dir,'.conversation');
 let ledger=new ConversationEventStore(dir,{roleId:'Assistant'}),generation='g1';
 const order:string[]=[];
 const port={generation:()=>generation,lookup:(key:string)=>ledger.personalProgress(key),
  submit:async({commandId,text,expectedIdentityCid,expectedSessionGeneration}:any)=>{
   expect(expectedIdentityCid).toBe(cid);expect(expectedSessionGeneration).toBe(generation);
   order.push(text);
   ledger.append({kind:'prompt.admitted',source:'owner_admin_console',sessionGeneration:generation,commandId,promptId:'p'+text,payload:{text:{text}}} as any);
   throw Error('lost ACK');
  }};
 try{
  queueOwner(s,b,{key:'1',text:'one'});queueOwner(s,b,{key:'2',text:'two'});
  await drainOwner(s,b,port);
  expect(order).toEqual(['one','two']);
  for(const id of ['pone','ptwo'])ledger.append({kind:'prompt.started',sessionGeneration:generation,promptId:id,turnId:'pone',payload:{}} as any);
  ledger.close();generation='g2';
  ledger=new ConversationEventStore(dir,{roleId:'Assistant'});
  for(const id of ['pone','ptwo'])ledger.append({kind:'turn.completed',sessionGeneration:generation,promptId:id,turnId:'pone',payload:{outcome:'unknown_after_restart'}} as any);
  await drainOwner(s,b,port);
  expect(order).toHaveLength(2);
  expect(s.page(b.scope,{}).items.map(x=>x.delivery)).toEqual(['unknown','unknown']);
 }finally{ledger.close();s.close()}
});
it.each(['intact', 'replaced', 'corrupt', 'truncated'])('retries a missed admission only with an intact ledger (%s)', async mode => {
 const b=enable(),s=openChat(stateRoot()),dir=join(runtime.dir,'.conversation');
 let ledger=new ConversationEventStore(dir,{roleId:'Assistant'}),generation='g1';
 try {
  ledger.append({kind:'prompt.admitted',sessionGeneration:generation,promptId:'other',payload:{}} as any);
  queueOwner(s,b,{key:'missed',text:'hello'});
  const send=vi.fn().mockRejectedValueOnce(Error('connection lost')).mockResolvedValue({promptId:'admitted'});
  const port={generation:()=>generation,lookup:(key:string)=>ledger.personalProgress(key),
   ledger:()=>ledger.personalLedger(),submit:send};
  await drainOwner(s,b,port);
  expect(send).toHaveBeenCalledTimes(1);
  ledger.close();
  if(mode==='replaced')rmSync(dir,{recursive:true});
  if(mode==='corrupt'||mode==='truncated')writeFileSync(join(dir,'events-000001.jsonl'),mode==='corrupt'?'broken':'');
  generation='g2';
  ledger=new ConversationEventStore(dir,{roleId:'Assistant'});
  await drainOwner(s,b,port);
  expect(send).toHaveBeenCalledTimes(mode==='intact'?2:1);
  expect(s.page(b.scope,{}).items[0].delivery).toBe(mode==='intact'?'accepted':'unknown');
  if(mode==='intact')expect(send.mock.calls[1][0]).toMatchObject({...send.mock.calls[0][0],expectedSessionGeneration:'g2'});
 }finally{ledger.close();s.close()}
});
it('does not silently replay across ledger loss and continues after the ambiguous message',async()=>{
 const b=enable(),s=openChat(stateRoot());
 try{
  queueOwner(s,b,{key:'1',text:'one'});
  const send=vi.fn().mockRejectedValueOnce(Error('connection lost')).mockResolvedValue({promptId:'two'});
  const port={generation:()=> 'first',lookup:()=>undefined,submit:send};
  await drainOwner(s,b,port);
  queueOwner(s,b,{key:'2',text:'two'});
  await drainOwner(s,b,{...port,generation:()=> 'second'});
  expect(send).toHaveBeenCalledTimes(2);
  expect(s.page(b.scope,{}).items.map(x=>x.delivery)).toEqual(['unknown','accepted']);
 }finally{s.close()}
});
import { AcpSession } from '../src/session/acp.js';
import { CodexAppServerSession } from '../src/session/codex-app-server.js';
import { FakeAppServer } from './fixtures/codex-app-server.js';
import { resolve } from 'node:path';
it.each(['acp','codex-app-server'])('%s completing privately leaves no public text or second prompt',async backend=>{
 const b=enable(),s=openChat(stateRoot());
 const options={name:'Assistant',cwd:runtime.dir,env:{},stateDir:runtime.dir,mode:'fresh' as const,permissions:{approval:'allow',filesystem:'workspace'} as const,log:()=>{}};
 const session=backend==='acp'?await AcpSession.start({...options,argv:[process.execPath,resolve('test/fixtures/acp-agent.mjs')]}):
  await CodexAppServerSession.start({...options,argv:['codex','app-server'],model:'gpt-fixture',effort:'medium',approvalPolicy:'never',sandbox:'workspace-write'},async o=>new FakeAppServer(o));
 try{
  const owner=queueOwner(s,b,{key:'job',text:'hello'});
  const source=session.conversationPage.bind(session);
  const port={generation:()=>session.conversationSnapshot().sessionGeneration,lookup:(key:string)=>session.personalProgress(key),
   submit:(cmd:any)=>session.submitPromptBrowser(cmd)};
  await drainOwner(s,b,port);
  await vi.waitFor(()=>expect(port.lookup('assistant:'+owner.message_id)?.delivery).toBe('completed'));
  expect(source({limit:100}).events.find(e=>e.commandId==='assistant:'+owner.message_id)?.personalChat).toBe(true);
  await drainOwner(s,b,port);
  expect(s.page(b.scope,{}).items).toMatchObject([{delivery:'silent',text:'hello'}]);
  expect(s.pending(b.scope,'push')).toHaveLength(0);
 }finally{await session.close();s.close()}
});
it('loads the newer side after opening an old anchor',()=>{
 const b=enable(),s=openChat(stateRoot());
 try{
  const ids=Array.from({length:10},(_,i)=>publish(b,{request_key:'k'+i,text:'hello'}));
  const first=s.page(b.scope,{around:ids[1].message_id,limit:4});
  expect(first.nextAfter).toBe(3);
  expect(s.page(b.scope,{after:first.nextAfter,limit:4}).items.map(x=>x.seq)).toEqual([4,5,6,7]);
 }finally{s.close()}
});

import { publishStatus } from '../src/statuses/status-store.js';
it.each(['card','merged'])('counts %s publications without assigning ambiguous speech',async kind=>{
 const ids=kind==='card'?['p1']:['p1','p2'];
 runtime.promptId=()=>ids.length===1?ids[0]:undefined;
 runtime.promptIds=()=>ids;
 const b=enable(),s=openChat(stateRoot());
 const progress=new Map<string,{promptId:string;delivery:string}>();
 const port={generation:()=> 'first',lookup:(key:string)=>progress.get(key),
  submit:async({commandId}:any)=>{
   const p={promptId:ids[progress.size],delivery:'working'};
   progress.set(commandId,p);return p;
  }};
 try{
  for(const key of ids)queueOwner(s,b,{key,text:key});
  await drainOwner(s,b,port);
  if(kind==='card')publishStatus({identityCid:cid,role:'Assistant',personal:b},
    {kind:'question',title:'Which?',body:'',interaction:{mode:'text'},request_key:'q'});
  else publish(b,{request_key:'reply',text:'done'});
  for(const p of progress.values())p.delivery='completed';
  await drainOwner(s,b,port);
  const items=s.page(b.scope,{}).items;
  expect(items.slice(0,-1).map(x=>x.delivery)).toEqual(ids.map(()=> 'completed'));
  expect(items.at(-1)?.promptId).toBe(kind==='card'?'p1':undefined);
 }finally{s.close()}
});

it('separates interruption of an admitted turn from a delivery failure',()=>{
 enable();
 const ledger=new ConversationEventStore(join(runtime.dir,'.conversation'),{roleId:'Assistant'});
 const commandId='assistant:ap1_'+'1'.repeat(32);
 const common={sessionGeneration:'g1',promptId:'admitted',turnId:'one'};
 try{
  ledger.append({...common,kind:'prompt.admitted',source:'owner_admin_console',commandId,payload:{text:{text:'hello'}}} as any);
  ledger.append({...common,kind:'prompt.started',payload:{}} as any);
  ledger.append({...common,kind:'turn.completed',payload:{outcome:'cancelled',cancellationSource:'shutdown'}} as any);
  expect(ledger.personalProgress(commandId)?.delivery).toBe('interrupted');
 }finally{ledger.close()}
});

it.each(['local_console','owner_channel',undefined])('does not treat a %s admission as personal based on command ID', source=>{
 enable();
 const ledger=new ConversationEventStore(join(runtime.dir,'.conversation'),{roleId:'Assistant'});
 const commandId='assistant:ap1_'+'1'.repeat(32);
 try{
  ledger.append({sessionGeneration:'g1',promptId:'admitted',source,kind:'prompt.admitted',commandId,payload:{text:{text:'hello'}}} as any);
  expect(ledger.personalProgress(commandId)).toBeUndefined();
 }finally{ledger.close()}
});
