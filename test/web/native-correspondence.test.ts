import {expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeCorrespondence} from '../../src/application/native-correspondence.js';

it('adapts Human mail to the existing conversation API, with replay, deduplication and withdrawal',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'native-mail-'));
 let connected=true,sends=0;
 let messages:any[]=[];
 const mailbox={history:async()=>messages,send:async(text:string)=>{sends++;messages.push({wire_id:'out1',dir:'out',text});return {wire_id:'out1'};}};
 const c=new NativeCorrespondence({id:'fleet-codex-test',cid:'a'.repeat(64),harness:'codex',directory:dir,connected:()=>connected,mailbox});
 try {
  const request={commandId:'command1',text:'hello',actorBrowserSession:'test',source:'owner_admin_console' as const};
  const receipt=await c.submitPromptV2(request);
  expect(receipt.promptId).toBeTruthy();expect(receipt.state).toBe('queued');
  expect(await c.submitPromptV2(request)).toEqual(receipt);expect(sends).toBe(1);
  await expect(c.submitPromptV2({...request,text:'changed'})).rejects.toMatchObject({code:'idempotency_conflict'});
  messages.push({wire_id:'reply1',dir:'in',text:'reply'});
  const page=await c.conversationTail({});
  expect(page.events.filter(e=>e.kind==='prompt.admitted')).toHaveLength(1);
  expect(page.events.filter(e=>e.kind==='message.replace')).toHaveLength(1);
  expect(page.events.find(e=>e.kind==='message.replace')?.payload).toMatchObject({role:'assistant',content:{text:'reply'}});
  expect(page.snapshot).toMatchObject({readiness:'idle',queueDepth:0,pendingPromptCount:0});
  let ready:any;const seen:any[]=[];
  const follow=await c.followConversation({controller:false,expectedGeneration:page.snapshot.sessionGeneration,after:0,onReplay:p=>seen.push(...p.events),onReady:r=>{ready=r;},onEvent:()=>{},onState:()=>{},onClose:()=>{}});
  await vi.waitFor(()=>expect(ready).toBeTruthy());
  expect(ready.coveredThrough).toBe(Number(page.nextCursor));expect(seen.length).toBe(page.events.length);
  follow.close();connected=false;
  await expect(c.submitPromptV2({...request,commandId:'new'})).rejects.toMatchObject({code:'role_not_found'});
  expect(sends).toBe(1);
 } finally {c.close();rmSync(dir,{recursive:true,force:true});}
});

it('does not resend an ambiguously acknowledged message after retry or process restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'native-uncertain-'));let sends=0;
 const options={id:'native',cid:'a'.repeat(64),harness:'codex' as const,directory:dir,connected:()=>true,mailbox:{history:async()=>[],send:async()=>{sends++;throw Error('ack lost');}}};
 const request={commandId:'once',text:'hello',actorBrowserSession:'test',source:'owner_admin_console' as const};
 let c=new NativeCorrespondence(options);
 try{
  await expect(c.submitPromptV2(request)).rejects.toThrow();c.close();c=new NativeCorrespondence(options);
  await expect(c.submitPromptV2(request)).rejects.toMatchObject({code:'conflict'});expect(sends).toBe(1);
 }finally{c.close();rmSync(dir,{recursive:true,force:true});}
});

it('serves the unchanged App REST input and live conversation contracts for a native role',async()=>{
 const {buildWebServer}=await import('../../src/web/server.js');
 const {FleetQueryService}=await import('../../src/application/fleet-query-service.js');
 const {FleetEventBus}=await import('../../src/web/events.js');
 const dir=mkdtempSync(join(tmpdir(),'native-http-'));let messages:any[]=[],sent=0;
 const id='fleet-codex-http',cid='a'.repeat(64);
 const control=new NativeCorrespondence({id,cid,harness:'codex',directory:dir,connected:()=>true,mailbox:{history:async()=>messages,send:async(text)=>{sent++;messages.push({wire_id:'sent',dir:'out',text});return {wire_id:'sent'};}}});
 const roleState={roleId:id,roleRevision:0,roleLifetime:cid,availability:'available',health:'healthy',fallbackHarness:'codex'};
 const repository={get:async()=>undefined,list:async()=>[]};
 const auth={shutdown(){},validateBoundary(){},authenticate(){return {id:'browser'};},sessionValid(){return true;},bindTransport(){return()=>{};}};
 const web=await buildWebServer({query:new FleetQueryService({repository:repository as any,supervisor:{} as any,nativeParticipants:async()=>[{name:id,cid,harness:'codex',lastSeen:Date.now()}]}),repository,events:new FleetEventBus(),session:async()=>control,observeRole:()=>({snapshot:()=>roleState,subscribe:()=>({snapshot:roleState,unsubscribe(){}}),dispose(){}}),audit:{record:async()=>{}}} as any,{origin:'http://127.0.0.1',host:'127.0.0.1'},{auth:auth as any});
 const address=await web.app.listen({host:'127.0.0.1',port:0});const abort=new AbortController();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
 try{
  const history=await web.app.inject({url:`/api/v1/roles/${id}/conversation?latest=1&limit=200`});expect(history.statusCode).toBe(200);const page=history.json();expect(page.events).toEqual([]);
  const response=await fetch(`${address}/api/v1/roles/${id}/conversation/events?expectedGeneration=${encodeURIComponent(page.snapshot.sessionGeneration)}&after=0`,{signal:abort.signal});expect(response.status).toBe(200);reader=response.body!.getReader();let received='';const decoder=new TextDecoder();
  const until=async(needle:string)=>{while(!received.includes(needle)){const chunk=await reader!.read();if(chunk.done)throw Error('stream ended');received+=decoder.decode(chunk.value);}};
  await until('ready');
  const input={commandId:'same-command',text:'hello'};
  const send=await web.app.inject({method:'POST',url:`/api/v1/roles/${id}/input`,payload:input});expect(send.statusCode,send.body).toBe(202);
  expect((await web.app.inject({method:'POST',url:`/api/v1/roles/${id}/input`,payload:input})).json()).toEqual(send.json());expect(sent).toBe(1);
  messages.push({wire_id:'reply',dir:'in',text:'native reply'});await until('native reply');
  const latest=(await web.app.inject({url:`/api/v1/roles/${id}/conversation?latest=1&limit=200`})).json();expect(latest.snapshot.pendingPromptCount).toBe(0);expect(latest.events.some((e:any)=>e.kind==='turn.completed')).toBe(true);
  expect((await web.app.inject({method:'POST',url:`/api/v1/roles/${id}/interrupt`,payload:{}})).statusCode).toBe(409);
 }finally{abort.abort();await reader?.cancel().catch(()=>{});await web.close();control.close();rmSync(dir,{recursive:true,force:true});}
},15000);

it('rechecks authority inside the send queue before recording or delivering mail',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-mail-guard-'));
 const send=vi.fn(async()=>({wire_id:'sent'}));
 const c=new NativeCorrespondence({id:'role',cid:'a'.repeat(64),harness:'codex',directory,connected:()=>true,mailbox:{history:async()=>[],send}});
 try{
  let active=true;
  const result=c.submitPromptV2({source:'owner_admin_console',commandId:'case',text:'Hi',actorBrowserSession:'browser'},()=>{
   if(!active)throw Error('revoked');
  });
  active=false;
  await expect(result).rejects.toThrow('revoked');
  expect(send).not.toHaveBeenCalled();
  expect((await c.conversationTail({})).events).toEqual([]);
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});
