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
  } as never,{finish:claude},{finish:codex});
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
