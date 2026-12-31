import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RoleCommandService} from '../src/application/role-command-service.js';
import {RoleRepository} from '../src/application/role-repository.js';
import {writeV2Fixture} from './v2-fixture.js';
import {FleetError} from '../src/application/errors.js';

let home:string,configPath:string;
let generation:string;
const verify=vi.fn();
const stop=vi.fn(async()=>({state:'succeeded' as const}));
const managed=vi.fn();
const input={roleId:'Native',action:'stop' as const,actionId:'finish-native-one'};
function service(){
  const resolveNative=async(id:string)=>{
    if(id!=='Native')return;
    const current=generation;
    return {
      verify(){
        verify();
        if(generation!==current)throw new FleetError('stale_state','The session changed.');
      },
      matches:(target:{generation?:string})=>target.generation===current,
      finish:stop,
    };
  };
  return new RoleCommandService({repository:new RoleRepository({configPath}),configPath,
    ops:{backend:{stop:managed}} as never,resolveNative,status:async()=>{throw Error('must not inspect a native process as a managed agent')}});
}
beforeEach(()=>{
  vi.clearAllMocks();
  home=mkdtempSync(join(tmpdir(),'native-command-'));
  vi.stubEnv('OURS_FLEET_HOME',home);
  configPath=join(home,'fleet.yaml');
  generation='one';
  writeV2Fixture(configPath,{roles:{Perm:{}}});
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true})});

it('native-finish-replay shares the action ledger across service instances and never uses a managed stop',async()=>{
  const first=await service().execute(input);
  expect(first).toMatchObject({state:'succeeded',actionId:input.actionId});
  expect(await service().execute(input)).toMatchObject({state:'succeeded'});
  expect(service().get(input.actionId)?.state).toBe('succeeded');
  expect(stop).toHaveBeenCalledOnce();
  expect(managed).not.toHaveBeenCalled();
  await expect(service().execute({...input,roleId:'Perm'})).rejects.toMatchObject({code:'idempotency_conflict'});
});
it('refuses a replaced native activation before the command is sent',async()=>{
  const result=await service().execute({...input,guard:()=>{generation='two'}});
  expect(result).toMatchObject({state:'failed',error:{code:'stale_state'}});
  expect(stop).not.toHaveBeenCalled();
  expect(managed).not.toHaveBeenCalled();
});
it('rechecks authorization under the role lock',async()=>{
  let authorized=true;
  const result=await service().execute({...input,guard:()=>{
    if(!authorized)throw new FleetError('forbidden','permission changed');
    authorized=false;
  }});
  expect(result).toMatchObject({state:'failed',error:{code:'forbidden'}});
  expect(stop).not.toHaveBeenCalled();
});
it('keeps an uncertain result on replay without issuing another finish',async()=>{
  stop.mockResolvedValueOnce({state:'uncertain',reason:'The end of the session is not confirmed.'} as never);
  const result=await service().execute(input);
  expect(result.state).toBe('uncertain');
  expect((await service().execute(input)).state).toBe('uncertain');
  expect(stop).toHaveBeenCalledOnce();
});
it('does not reinterpret Start or Restart on an active native runtime as a managed operation',async()=>{
  for(const action of ['start','restart_resume','restart_fresh'] as const){
    await expect(service().execute({...input,action})).rejects.toMatchObject({code:action==='start'?'conflict':'capability_unavailable'});
  }
  expect(stop).not.toHaveBeenCalled();
});
it('supports an authorized external finish even when the managed manifest is absent',async()=>{
  rmSync(configPath);
  expect(await service().execute(input)).toMatchObject({state:'succeeded'});
  expect(stop).toHaveBeenCalledOnce();
  expect(managed).not.toHaveBeenCalled();
});
it('does not use a previous managed Stop as a native removal receipt',async()=>{
  await expect(service().finishForRemoval('Perm','finish-wrong-target',undefined,{nativeId:'N',cid:'N@one',harness:'claude'}))
    .rejects.toMatchObject({code:'stale_state'});
  expect(managed).not.toHaveBeenCalled();
});

it('does not convert an old native Stop into proof for another removal',async()=>{
  await service().execute(input);
  const target={harness:'claude' as const,nativeId:'N',cid:'N@one',generation:'two'};
  await expect(service().finishForRemoval(input.roleId,input.actionId,undefined,target))
    .rejects.toMatchObject({code:'idempotency_conflict'});
  expect(stop).toHaveBeenCalledOnce();
});

it('allows recovery only for the original removal target without publishing its identifiers',async()=>{
  const target={harness:'claude' as const,nativeId:'native-secret',cid:'N@one',generation:'one'};
  const finish=(expected=target)=>service().finishForRemoval(input.roleId,input.actionId,undefined,expected);
  expect(await finish()).toMatchObject({state:'succeeded'});
  generation='two';
  expect(await finish()).toMatchObject({state:'succeeded'});
  await expect(finish({...target,generation:'two'})).rejects.toMatchObject({code:'idempotency_conflict'});
  expect(JSON.stringify(service().get(input.actionId))).not.toContain('native-secret');
  expect(stop).toHaveBeenCalledOnce();
});
