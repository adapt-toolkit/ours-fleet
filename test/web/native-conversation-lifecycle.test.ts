/**
 * Native turn interrupt and Finish through the session's own channel: never a process stop or signal; a Finish is
 * confirmed only by real session-end evidence (the SessionEnd hook's end marker, newer than the request).
 */
import { agentId } from '../fixtures/agent-id.mjs';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {readdirSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeConversation,type NativeConversationTransport} from '../../src/application/native-conversation.js';
import {NativeClaudeConversation,claudeEndedPath,recordClaudeSessionEnd} from '../../src/application/native-claude-conversation.js';

const cid=agentId('session-abc') + '@'+'f'.repeat(64);
let previous:string|undefined,root:string,directory:string;
beforeEach(()=>{previous=process.env.OURS_FLEET_HOME;root=mkdtempSync(join(tmpdir(),'native-life-'));process.env.OURS_FLEET_HOME=root;directory=mkdtempSync(join(root,'conv-'));});
afterEach(()=>{if(previous===undefined)delete process.env.OURS_FLEET_HOME;else process.env.OURS_FLEET_HOME=previous;rmSync(root,{recursive:true,force:true});});

const make=(native:Partial<NativeConversationTransport>,connected:()=>boolean=()=>true)=>new NativeConversation({id:'session-abc',cid,harness:'claude',directory,connected,
 native:{read:async()=>({status:'busy',messages:[],queued:[],finished:[]}),submit:async()=>{},...native}});

it('interrupts through the session channel and says so when nothing runs',async()=>{
 const requested:string[]=[];let running=true;
 const c=make({interrupt:async id=>{requested.push(id);return {requested:running};}});
 try{
  expect(await c.interruptV2('cmd-1')).toEqual({accepted:true,state:'requested',commandId:'cmd-1'});
  running=false;
  await expect(c.interruptV2('cmd-2')).rejects.toMatchObject({code:'conflict',message:'Nothing is running.'});
  expect(requested).toEqual(['cmd-1','cmd-2']);
 }finally{c.close();}
});

it('refuses an interrupt the session cannot take',async()=>{
 const c=make({});
 try{await expect(c.interruptV2('cmd-3')).rejects.toMatchObject({code:'capability_unavailable'});}finally{c.close();}
});

it('Finish succeeds only once the session\'s end is recorded',async()=>{
 let live=true,ended=false;
 const c=make({finish:async()=>{setTimeout(()=>{ended=true;live=false;},50);},finishOutcome:()=>ended?{ended:true}:undefined},()=>live);
 try{expect(await c.finishNative('finish-0001',{timeoutMs:2_000,pollMs:10})).toEqual({state:'succeeded'});}finally{c.close();}
});

it('a registration that disappears without an end marker is uncertain, never success',async()=>{
 let live=true;
 const c=make({finish:async()=>{setTimeout(()=>{live=false;},20);},finishOutcome:()=>undefined},()=>live);
 try{expect(await c.finishNative('finish-0005',{timeoutMs:2_000,pollMs:10})).toEqual({state:'uncertain'});}finally{c.close();}
});

it('the Claude transport reports ended only for an end marker newer than the request, of the same activation',()=>{
 const session='00000000-0000-4000-8000-0000000000e1';
 const bridge=join(root,'bridge');mkdirSync(bridge,{recursive:true});
 const at=Date.now();
 writeFileSync(join(bridge,'finish.json'),JSON.stringify({requestId:'finish-0006',at,handedAt:at}));
 const transport=new NativeClaudeConversation(bridge,session,()=>{},undefined,undefined,undefined,undefined,'activation-1');
 expect(transport.finishOutcome('finish-0006')).toBeUndefined();
 // A stale marker (an earlier end of this session) is ignored.
 mkdirSync(join(root,'.ours-fleet','native-participation','claude-ended'),{recursive:true});
 writeFileSync(claudeEndedPath(session),JSON.stringify({at:at-60_000,activation:'activation-1'}));
 expect(transport.finishOutcome('finish-0006')).toBeUndefined();
 // Another activation's end is not this Finish.
 writeFileSync(claudeEndedPath(session),JSON.stringify({at:at+1,activation:'activation-0'}));
 expect(transport.finishOutcome('finish-0006')).toBeUndefined();
 recordClaudeSessionEnd(session,{reason:'prompt_input_exit',activation:'activation-1'});
 expect(transport.finishOutcome('finish-0006')).toEqual({ended:true});
 expect(transport.finishOutcome('finish-other')).toEqual({expired:true});
});

it('Finish reports the session\'s own failure, and is uncertain when the end is never observed',async()=>{
 const failing=make({finish:async()=>{},finishOutcome:()=>({failure:'the built-in /exit command is unavailable in this session'})});
 try{expect(await failing.finishNative('finish-0002',{timeoutMs:2_000,pollMs:10})).toEqual({state:'failed',reason:'the built-in /exit command is unavailable in this session'});}finally{failing.close();}
 const silent=make({finish:async()=>{},finishOutcome:()=>undefined});
 try{expect(await silent.finishNative('finish-0003',{timeoutMs:100,pollMs:10})).toEqual({state:'uncertain'});}finally{silent.close();}
 const unclaimed=make({finish:async()=>{},finishOutcome:()=>({expired:true})});
 try{expect(await unclaimed.finishNative('finish-0004',{timeoutMs:2_000,pollMs:10})).toEqual({state:'uncertain'});}finally{unclaimed.close();}
});

// LC #1114: the exposed path, through the real HTTP route, auth check and dispatch (not only the service).
it('POST /roles/:id/actions and /interrupt reach a native session\'s own channel, through the shared receipt without a managed process stop',async()=>{
 const {buildWebServer}=await import('../../src/web/server.js');
 const {FleetQueryService}=await import('../../src/application/fleet-query-service.js');
 const {FleetEventBus}=await import('../../src/web/events.js');
 let live=true,ended=false;const interrupts:string[]=[];const writes:boolean[]=[];
 const c=make({interrupt:async id=>{interrupts.push(id);return {requested:true};},finish:async()=>{setTimeout(()=>{ended=true;live=false;},30);},finishOutcome:()=>ended?{ended:true}:undefined},()=>live);
 const {RoleCommandService}=await import('../../src/application/role-command-service.js');
 const {writeV2Fixture}=await import('../v2-fixture.js');
 const configPath=join(root,'fleet.yaml');
 writeV2Fixture(configPath,{roles:{Perm:{}}});
 const auth={shutdown(){},validateBoundary(){},authenticate(request:any,write?:boolean){writes.push(!!write);if(request.headers['x-test-auth']!=='ok')throw Object.assign(new Error('unauthenticated'),{statusCode:401});return {id:'browser'};},sessionValid(){return true;},bindTransport(){return()=>{};}};
 const repository={get:async()=>undefined,list:async()=>[]};
 const commands=new RoleCommandService({configPath,repository:repository as never,ops:{} as never,status:async()=>{throw Error('unexpected status')},
   resolveNative:async roleId=>roleId==='session-abc' && live ? {verify(){if(!live)throw Error('gone')},
     finish:actionId=>c.finishNative(actionId,{timeoutMs:2_000,pollMs:10})}:undefined});
 const web=await buildWebServer({
  query:new FleetQueryService({repository:repository as any,supervisor:{} as any,nativeParticipants:async()=>live?[{name:'session-abc',cid,harness:'claude',lastSeen:Date.now()}]:[]}),
  repository,events:new FleetEventBus(),commands,session:async()=>c,audit:{record:async()=>{}},

 } as any,{origin:'http://127.0.0.1',host:'127.0.0.1'},{auth:auth as any});
 try{
  const denied=await web.app.inject({method:'POST',url:'/api/v1/roles/session-abc/actions',payload:{action:'stop',actionId:'finish-route-1'}});
  expect(denied.statusCode).toBeGreaterThanOrEqual(400);expect(live).toBe(true);
  const headers={'x-test-auth':'ok'};
  const start=await web.app.inject({method:'POST',url:'/api/v1/roles/session-abc/actions',headers,payload:{action:'start',actionId:'start-route-1'}});
  expect(start.statusCode).toBe(409);expect(start.json().error.message).toBe('This session is already running.');
  const interrupt=await web.app.inject({method:'POST',url:'/api/v1/roles/session-abc/interrupt',headers,payload:{commandId:'interrupt-route-1'}});
  expect(interrupt.statusCode).toBe(202);expect(interrupt.json()).toMatchObject({accepted:true,state:'requested',commandId:'interrupt-route-1'});
  expect(interrupts).toEqual(['interrupt-route-1']);
  const finish=await web.app.inject({method:'POST',url:'/api/v1/roles/session-abc/actions',headers,payload:{action:'stop',actionId:'finish-route-1'}});
  expect(finish.statusCode).toBe(200);
  const retry=await web.app.inject({method:'POST',url:'/api/v1/roles/session-abc/actions',headers,payload:{action:'stop',actionId:'finish-route-1'}});
  expect(retry.json()).toEqual(finish.json());
  expect(commands.get('finish-route-1')?.state).toBe('succeeded');
  expect(finish.json()).toEqual({actionId:'finish-route-1',roleId:'session-abc',action:'stop',state:'succeeded'});
  expect(writes.every(Boolean)).toBe(true);
 }finally{c.close();await web.app.close();}
});

// LC #1120/#1130: Remove of a native session through the real route: Finish first, then hidden (never the destructive
// configured-agent removal), listed under removed sessions, and restored as the same session.
it('POST /sessions/roles/:id/remove finishes and hides a native session; GET /sessions/removed and restore bring it back',async()=>{
 const {buildWebServer}=await import('../../src/web/server.js');
 const {FleetQueryService}=await import('../../src/application/fleet-query-service.js');
 const {FleetEventBus}=await import('../../src/web/events.js');
 const {SessionRemovalService}=await import('../../src/application/session-removal.js');
 const {nativeSessionKey}=await import('../../src/session-hidden.js');
 const nativeId='00000000-0000-4000-8000-0000000000b2';
 let live=true;const finishes:string[]=[];
 const query=new FleetQueryService({repository:{list:async()=>[]} as any,supervisor:{} as any,
  nativeParticipants:async()=>live?[{name:'session-abc',cid,harness:'claude' as const,nativeId,lastSeen:Date.now()}]:[]});
 const sessionRemoval=new SessionRemovalService({rows:()=>query.list(true),
  finish:async(roleId,actionId,guard,native)=>{expect(native).toEqual({nativeId,cid,harness:'claude'});guard?.();finishes.push(`${roleId}:${actionId}`);live=false;return {state:'succeeded'};},
  forgetNative:async()=>{}});
 const removal={removeWeb:async()=>{throw new Error('the destructive configured-agent removal must not run for a session');}};
 const auth={shutdown(){},validateBoundary(){},authenticate(request:any){if(request.headers['x-test-auth']!=='ok')throw Object.assign(new Error('unauthenticated'),{statusCode:401});return {id:'browser'};},sessionValid(){return true;},bindTransport(){return()=>{};}};
 const web=await buildWebServer({query,repository:{get:async()=>undefined,list:async()=>[]},events:new FleetEventBus(),
  commands:{execute:async()=>{throw new Error('no managed command');},get:()=>undefined},session:async()=>{throw new Error('no session');},
  audit:{record:async()=>{}},removal,sessionRemoval} as any,{origin:'http://127.0.0.1',host:'127.0.0.1'},{auth:auth as any});
 const headers={'x-test-auth':'ok'};
 try{
  const denied=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/session-abc/remove',payload:{actionId:'remove-route-1'}});
  expect(denied.statusCode).toBeGreaterThanOrEqual(400);expect(finishes).toEqual([]);
  const removed=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/session-abc/remove',headers,payload:{actionId:'remove-route-1'}});
  expect(removed.statusCode).toBe(200);
  expect(removed.json()).toEqual({removed:true,key:nativeSessionKey('claude',nativeId),restorable:true});
  expect(finishes).toEqual(['session-abc:remove-route-1']);
  live=true; // the session runs again: still hidden from every list until Restore
  expect((await query.list(true)).map(row=>row.role.id)).toEqual([]);
  const listed=await web.app.inject({method:'GET',url:'/api/v1/sessions/removed',headers});
  expect(listed.json().sessions).toEqual([expect.objectContaining({key:nativeSessionKey('claude',nativeId),name:expect.any(String),harness:'claude',restorable:true})]);
  const restored=await web.app.inject({method:'POST',url:`/api/v1/sessions/removed/${nativeSessionKey('claude',nativeId)}/restore`,headers});
  expect(restored.statusCode).toBe(200);expect(restored.json()).toMatchObject({restored:true,nativeId});
  expect((await query.list(true)).map(row=>row.role.id)).toEqual(['session-abc']);
  live=false;
  const unknown=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/not-a-session/remove',headers,payload:{confirmed:true}});
  expect(unknown.statusCode).toBe(409);
  expect(unknown.json().error.code).toBe('capability_unavailable'); // no destructive fallback
  const inactive=await web.app.inject({method:'POST',url:'/api/v1/native/codex/sessions/thread-0004-saved/remove',headers,payload:{name:'Saved work'}});
  expect(inactive.json()).toEqual({removed:true,key:nativeSessionKey('codex','thread-0004-saved'),restorable:true});
 }finally{await web.app.close();}
});

it('refuses only new input before recording it and replays the prior receipt during a conflict',async()=>{
 let blocked=false;
 const sent:string[]=[];
 const c=new NativeConversation({id:'session-abc',cid,harness:'claude',directory,connected:()=>true,
  beforeInput:async()=>{if(blocked)throw Error('other owner');},
  native:{read:async()=>({status:'idle',messages:[],queued:[],finished:[]}),submit:async text=>{sent.push(text);}}});
 const send=(text:string)=>c.submitPromptV2({commandId:text,text,actorBrowserSession:'b',source:'owner_admin_console'});
 try{
  const first=await send('first');
  blocked=true;
  expect(await send('first')).toEqual(first);
  await expect(send('second')).rejects.toThrow('other owner');
  expect(sent).toEqual(['first']);
  blocked=false;
  await send('second');
  expect(sent).toEqual(['first','second']);
 }finally{c.close();}
});

it('observes competing owners before the identity fence and skips discovery for accepted commands',async()=>{
 const events:string[]=[];
 const c=new NativeConversation({id:'session-abc',cid,harness:'claude',directory,connected:()=>true,
  beforeInput:async()=>{events.push('observe');},
  identityFence:async(_expected,work)=>{events.push('lock');try{return await work();}finally{events.push('unlock');}},
  native:{read:async()=>({status:'idle',messages:[],queued:[],finished:[]}),submit:async()=>{events.push('dispatch');}}});
 const send=()=>c.submitPromptV2({commandId:'command-01',text:'Hi',expectedIdentityCid:cid,actorBrowserSession:'b',source:'owner_admin_console'});
 try{
  const first=await send();
  expect(events).toEqual(['observe','lock','dispatch','unlock']);
  events.length=0;
  expect(await send()).toEqual(first);
  expect(events).toEqual(['lock','unlock']);
 }finally{c.close();}
});

it('keeps the previous outcome unknown when an input receipt vanishes before replay',async()=>{
 let dispatched=0;
 const c=new NativeConversation({id:'session-abc',cid,harness:'claude',directory,connected:()=>true,
  beforeInput:async()=>{},
  identityFence:async(_expected,work)=>{
    for(const file of readdirSync(directory))if(file.startsWith('command-'))rmSync(join(directory,file));
    return work();
  },
  native:{read:async()=>({status:'idle',messages:[],queued:[],finished:[]}),submit:async()=>{dispatched++;}}});
 const send=()=>c.submitPromptV2({commandId:'command-01',text:'Hi',expectedIdentityCid:cid,actorBrowserSession:'b',source:'owner_admin_console'});
 try{
  await send();
  await expect(send()).rejects.toMatchObject({code:'conflict'});
  expect(dispatched).toBe(1);
 }finally{c.close();}
});
