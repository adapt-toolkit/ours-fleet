import { agentId } from './fixtures/agent-id.mjs';
import {finishCodex} from '../src/harness/codex-native-session.js';
import {it,expect,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FleetQueryService} from '../src/application/fleet-query-service.js';
import {RoleCommandService} from '../src/application/role-command-service.js';
import {SessionRemovalService} from '../src/application/session-removal.js';
import {FleetEventBus} from '../src/web/events.js';
import {buildWebServer} from '../src/web/server.js';
import {nativeStopResolver} from '../src/harness/native-lifecycle.js';
import {isNativeHidden,isRoleHidden,roleSessionKey} from '../src/session-hidden.js';
import {writeV2Fixture} from './v2-fixture.js';

it.each(['lag','replaced','retry','failed','uncertain'] as const)('native remove over HTTP with a %s registration uses at most one Finish per attempt',async mode=>{
  const root=mkdtempSync(join(tmpdir(),'remove-proof-'));
  vi.stubEnv('OURS_FLEET_HOME',root);
  const configPath=join(root,'fleet.yaml');
  writeV2Fixture(configPath,{roles:{Perm:{}}});
  const nativeId='thread-registered',harness='codex' as const;
  const row={name:'N',nativeId,cid:agentId('N') + '@'+'a'.repeat(64),generation:'old',harness,lastSeen:Date.now()};
  let present=true;
  const list=()=>present?[{...row}]:[];
  const forgetNative=vi.fn(async()=>{
    present=false;
    if(mode==='retry' && forgetNative.mock.calls.length===1)throw Error('registration observer unavailable');
  });
  const finish=vi.fn(async()=>{
    if(mode==='uncertain')return {state:'uncertain' as const};
    if(mode==='failed' && finish.mock.calls.length===1)return {state:'failed' as const,reason:'turn running'};
    if(mode==='replaced')row.generation='new';
    return {state:'succeeded' as const};
  });
  const resolver=nativeStopResolver({
    async initialize(){},list,async participation(){return {authorization:()=>({grant:'test'})}},
  } as never,{codex:{finish:finishCodex({finish})}});
  const repository={list:async()=>[],get:async()=>undefined} as never;
  const query=new FleetQueryService({repository,supervisor:{} as never,nativeParticipants:async()=>list()});
  const build=async()=>{
    const commands=new RoleCommandService({repository,configPath,ops:{} as never,resolveNative:resolver,
      status:async()=>{throw Error('unexpected supervisor read')}});
    const sessionRemoval=new SessionRemovalService({rows:()=>query.list(true),finish:commands.finishForRemoval.bind(commands),observeFinish:commands.observeRemovalFinish.bind(commands),forgetNative});
    return buildWebServer({query,commands,repository,sessionRemoval,events:new FleetEventBus(),
      audit:{record:async()=>{}}} as never,{origin:'http://127.0.0.1',host:'127.0.0.1'},
      {auth:{authenticate:()=>({id:'s'}),sessionValid:()=>true,validateBoundary(){},bindTransport:()=>()=>{},shutdown(){}} as never});
  };
  let web=await build();
  try{
    const remove=()=>web.app.inject({method:'POST',url:'/api/v1/sessions/roles/N/remove',payload:{confirmed:true,actionId:'remove-registration',expectedNative:{harness,nativeId,generation:'old'}}});
    const wrong=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/N/remove',
      payload:{confirmed:true,actionId:'remove-previous',expectedNative:{harness,nativeId,generation:'other'}}});
    expect(wrong.json().error?.code).toBe('stale_state');
    expect(wrong.json().error?.details).toMatchObject({finish:'not_started'});
    for (const [expectedNative,code] of [[null,'stale_state'],[{harness,nativeId},'stale_state'],
      [{harness},'invalid_request'],[{harness,nativeId,generation:7},'invalid_request']] as const) {
      const bad=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/N/remove',
        payload:{confirmed:true,actionId:'remove-previous',expectedNative}});
      expect(bad.json().error?.code).toBe(code);
    }
    expect(finish).not.toHaveBeenCalled();
    if(mode==='uncertain'){
      expect((await remove()).json().error.details).toMatchObject({finish:'uncertain'});
      await web.app.close();
      web=await build();
      expect((await remove()).json().error.details).toMatchObject({finish:'uncertain'});
      expect(finish).toHaveBeenCalledOnce();
      expect(isNativeHidden(harness,nativeId)).toBe(false);
      return;
    }
    if(mode==='failed'){
      for(let i=0;i<2;i++)expect((await remove()).json().error.details).toMatchObject({finish:'failed'});
      expect(finish).toHaveBeenCalledOnce();
      const fresh=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/N/remove',
        payload:{confirmed:true,actionId:'remove-retry-fresh',expectedNative:{harness,nativeId,generation:'old'}}});
      expect(fresh.json()).toMatchObject({removed:true});
      expect(finish).toHaveBeenCalledTimes(2);
      return;
    }
    const first=await remove();
    const reused=await web.app.inject({method:'POST',url:'/api/v1/sessions/roles/N/remove',
      payload:{confirmed:true,actionId:'remove-registration',expectedNative:{harness,nativeId,generation:'new'}}});
    expect(reused.json().error?.code).toBe('stale_state');
    if(mode==='replaced'){
      expect(first.json().error.code).toBe('stale_state');
      expect(forgetNative).not.toHaveBeenCalled();
      expect(isNativeHidden(harness,nativeId)).toBe(false);
    }else{
      if(mode==='retry'){
        expect(first.json().error.code).toBe('backend_failure');
        expect(isNativeHidden(harness,nativeId)).toBe(false);
        await web.app.close();
        web=await build();
      }else expect(first.statusCode).toBe(200);
      expect((await remove()).json()).toMatchObject({removed:true});
      expect(isNativeHidden(harness,nativeId)).toBe(true);
      expect(forgetNative).toHaveBeenLastCalledWith(harness,nativeId,{cid:row.cid,harness,nativeId,generation:'old'});
    }
    expect(finish).toHaveBeenCalledOnce();
  }finally{
    await web.app.close();
    vi.unstubAllEnvs();
    rmSync(root,{recursive:true,force:true});
  }
});

it('replays a lost managed removal response after restart and Restore without hiding twice',async()=>{
  const root=mkdtempSync(join(tmpdir(),'managed-remove-'));
  vi.stubEnv('OURS_FLEET_HOME',root);
  const id='Chat',key=roleSessionKey(id);
  let stopped=false;
  const finish=vi.fn(async()=>{stopped=true;return {state:'succeeded' as const}});
  const rows=vi.fn(async()=>isRoleHidden(id)?[]:[{role:{id,durableSession:true,config:{name:id,harness:'codex'}},
    status:{supervisor:{liveness:stopped?'stopped':'running'}}}] as never);
  const build=()=>buildWebServer({sessionRemoval:new SessionRemovalService({rows,finish}),
    repository:{get:async()=>undefined,list:async()=>[]},commands:{get:()=>undefined},query:{list:rows},
    events:new FleetEventBus(),audit:{record:async()=>{}}} as never,{origin:'http://127.0.0.1',host:'127.0.0.1'},
    {auth:{authenticate:()=>({id:'s'}),sessionValid:()=>true,validateBoundary(){},bindTransport:()=>()=>{},shutdown(){}} as never});
  let web=await build();
  try{
    const remove=()=>web.app.inject({method:'POST',url:'/api/v1/sessions/roles/Chat/remove',
      payload:{confirmed:true,actionId:'managed-lost-response',expectedNative:null}});
    const first=(await remove()).json();
    expect(first).toMatchObject({removed:true,restorable:true,key});
    expect(isRoleHidden(id)).toBe(true);
    await web.app.close();
    web=await build();
    expect((await remove()).json()).toEqual(first);
    const restore=await web.app.inject({method:'POST',url:'/api/v1/sessions/removed/'+key+'/restore',payload:{}});
    expect(restore.json()).toMatchObject({restored:true});
    stopped=false;
    expect((await remove()).json()).toEqual(first);
    expect(isRoleHidden(id)).toBe(false);
    expect(finish).toHaveBeenCalledOnce();
  }finally{await web.app.close();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true})}
});
