import {finishClaude} from '../src/harness/claude-native-session.js';
import {finishCodex} from '../src/harness/codex-native-session.js';
import {it,expect,vi} from 'vitest';
import {nativeStopResolver} from '../src/harness/native-lifecycle.js';

async function setup(harness:'claude'|'codex',hosted=false) {
  const grant={grant:'one'};
  const row={name:'N',nativeId:'native-N',cid:'N@one',harness,generation:'g1'};
  const plugin=vi.fn(async()=>({state:'succeeded'}));
  const claude=vi.fn(async()=>hosted);
  const codex=vi.fn(async()=>hosted?{state:'uncertain' as const}:'not_hosted' as const);
  const resolve=nativeStopResolver({
    async initialize(){},list:()=>[row],
    async participation(){return {authorization:()=>grant}},
    async session(){return {finishNative:plugin}},
  } as never,{claude:{finish:finishClaude({finish:claude})},codex:{finish:finishCodex({finish:codex})}});
  const target=(await resolve('N'))!;
  return {grant,row,target,plugin,claude,codex};
}

it('uses the hosted Claude hold or the external plugin exactly once',async()=>{
  for(const hosted of [false,true]){
    const {target,plugin,claude,codex}=await setup('claude',hosted);
    expect(await target.finish('finish-1234',target.verify)).toEqual({state:'succeeded'});
    expect(claude).toHaveBeenCalledWith('native-N');
    expect(plugin).toHaveBeenCalledTimes(hosted?0:1);
    expect(codex).not.toHaveBeenCalled();
  }
});
it('propagates uncertainty for a hosted Codex hold and requires an authorized socket otherwise',async()=>{
  const {target,codex,plugin}=await setup('codex',true);
  expect(await target.finish('finish-1234',target.verify)).toMatchObject({state:'uncertain'});
  expect(codex).toHaveBeenCalledWith('native-N');
  expect(plugin).not.toHaveBeenCalled();
  const external=(await setup('codex')).target;
  await expect(external.finish('finish-1234',external.verify)).rejects.toMatchObject({code:'capability_unavailable'});
});
it.each(['grant','generation','cid','nativeId'] as const)('rejects a changed %s before the external effect',async field=>{
  const {target,plugin,claude,grant,row}=await setup('claude');
  claude.mockImplementationOnce(async()=>{
    if(field==='grant')grant.grant='other';
    else row[field]='other';
    return false;
  });
  await expect(target.finish('finish-1234',target.verify)).rejects.toMatchObject({code:'stale_state'});
  expect(plugin).not.toHaveBeenCalled();
});

it('creates, stops and closes a third adapter using only common runtime context',async()=>{
 const {createNativeRuntime}=await import('../src/harness/native-runtime.js');
 const row={name:'N',nativeId:'native-N',cid:'N@one',harness:'sample',generation:'g1'};
 const native={async initialize(){},list:()=>[row],async participation(){return {authorization:()=>({grant:'one'})}}};
 const stop=vi.fn(async()=>({state:'succeeded' as const})),close=vi.fn(async()=>{}),adoptLegacy=vi.fn(async()=>{});
 const saved=vi.fn(()=>({harness:'sample-cli',label:'Sample',states:['active' as const],
    list:async()=>({sessions:[]}),resume:vi.fn(),receipt:vi.fn(),finish:()=>stop,close,adoptLegacy}));
 const runtime=createNativeRuntime(native as never,{sample:{saved}});
 try{
  expect(saved).toHaveBeenCalledWith({native,directory:expect.any(String)});
  expect(runtime.saved.routes().map(r=>r.key)).toEqual(['sample']);
  await runtime.adoptLegacy();
  expect(adoptLegacy).toHaveBeenCalledOnce();
  const target=(await runtime.resolveNative('N'))!;
  await target.finish('finish-1234',target.verify);
  expect(stop).toHaveBeenCalledOnce();
 }finally{await runtime.close();}
 expect(close).toHaveBeenCalledOnce();
});
