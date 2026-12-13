/**
 * Native turn interrupt and Finish through the session's own channel: never a process stop or signal; a Finish is
 * confirmed only by the session actually ending (its participation registration leaving).
 */
import {afterEach,beforeEach,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeConversation,type NativeConversationTransport} from '../../src/application/native-conversation.js';

const cid='session-abc@'+'f'.repeat(64);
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

it('Finish succeeds only once the session actually ends',async()=>{
 let live=true;
 const c=make({finish:async()=>{setTimeout(()=>{live=false;},50);},finishOutcome:()=>undefined},()=>live);
 try{expect(await c.finishNative('finish-0001',{timeoutMs:2_000,pollMs:10})).toEqual({state:'succeeded'});}finally{c.close();}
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
it('POST /roles/:id/actions and /interrupt reach a native session\'s own channel, never the managed command service',async()=>{
 const {buildWebServer}=await import('../../src/web/server.js');
 const {FleetQueryService}=await import('../../src/application/fleet-query-service.js');
 const {FleetEventBus}=await import('../../src/web/events.js');
 let live=true;const interrupts:string[]=[];const writes:boolean[]=[];
 const c=make({interrupt:async id=>{interrupts.push(id);return {requested:true};},finish:async()=>{setTimeout(()=>{live=false;},30);},finishOutcome:()=>undefined},()=>live);
 const commands={execute:async()=>{throw new Error('managed command service must not run for a native session');},get:()=>undefined};
 const auth={shutdown(){},validateBoundary(){},authenticate(request:any,write?:boolean){writes.push(!!write);if(request.headers['x-test-auth']!=='ok')throw Object.assign(new Error('unauthenticated'),{statusCode:401});return {id:'browser'};},sessionValid(){return true;},bindTransport(){return()=>{};}};
 const repository={get:async()=>undefined,list:async()=>[]};
 const web=await buildWebServer({
  query:new FleetQueryService({repository:repository as any,supervisor:{} as any,nativeParticipants:async()=>live?[{name:'session-abc',cid,harness:'claude',lastSeen:Date.now()}]:[]}),
  repository,events:new FleetEventBus(),commands,session:async()=>c,audit:{record:async()=>{}},
  nativeLifecycle:{stop:async(roleId:string,actionId:string)=>roleId==='session-abc'?c.finishNative(actionId,{timeoutMs:2_000,pollMs:10}):undefined},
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
  expect(finish.json()).toEqual({actionId:'finish-route-1',roleId:'session-abc',action:'stop',state:'succeeded'});
  expect(writes.every(Boolean)).toBe(true);
 }finally{c.close();await web.app.close();}
});
