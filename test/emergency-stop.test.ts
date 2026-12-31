import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {RoleCommandService} from '../src/application/role-command-service.js';
import {LifecycleJournal} from '../src/application/lifecycle-journal.js';
import {RoleRepository} from '../src/application/role-repository.js';
import {writeV2Fixture} from './v2-fixture.js';
import {agentDir} from '../src/paths.js';
import {registerMember,writeMember,readMember} from '../src/supervisor/catalog.js';
import {markDurableSession,prepareTempSupervisor,updateTempSupervisor,TEMP_STOP_REQUEST_FILE} from '../src/temp-lifecycle.js';
import {existsSync} from 'node:fs';

let root:string;
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'unrecorded-'));vi.stubEnv('OURS_FLEET_HOME',root)});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true})});

it.each(['permanent','temporary'] as const)('does not follow a reused %s name after Stop admission fails',async kind=>{
  const configPath=join(root,'fleet.yaml');
  const roleId=kind==='temporary'?'Chat':'Perm';
  writeV2Fixture(configPath,{roles:{Perm:{harness:'codex',session:'acp'}}});
  const dir=agentDir(roleId,kind==='temporary');
  mkdirSync(dir,{recursive:true});
  const {member}=await registerMember({name:roleId,kind,dir});
  if(kind==='temporary'){
    markDurableSession(dir);
    prepareTempSupervisor(dir,roleId);
    await updateTempSupervisor(dir,{phase:'active',kind:'fleet-managed',target:member.key});
  }
  const stop=vi.fn();
  const commands=new RoleCommandService({configPath,repository:new RoleRepository({configPath}),
    ops:{backend:{stop}} as never,status:async()=>({supervisor:{liveness:'stopped'}} as never)});
  vi.spyOn(LifecycleJournal.prototype,'admit').mockImplementationOnce(()=>{
    writeMember({...member,incarnation:randomUUID()});
    throw Object.assign(Error('no space'),{code:'ENOSPC'});
  });
  await expect(commands.execute({roleId,action:'stop'})).rejects.toMatchObject({code:'stale_state'});
  expect(stop).not.toHaveBeenCalled();
  expect(readMember(member.key)?.desired).toBe('running');
  expect(existsSync(join(dir,TEMP_STOP_REQUEST_FILE))).toBe(false);
});

it('a recorded Stop also refuses a replaced member before the effect', async()=>{
  const configPath=join(root,'fleet.yaml');
  const roleId='Perm';
  writeV2Fixture(configPath,{roles:{Perm:{}}});
  const dir=agentDir(roleId);
  mkdirSync(dir,{recursive:true});
  const {member}=await registerMember({name:roleId,kind:'permanent',dir});
  const stop=vi.fn();
  const commands=new RoleCommandService({configPath,repository:new RoleRepository({configPath}),
    ops:{backend:{stop}} as never,status:async()=>({supervisor:{liveness:'stopped'}} as never)});
  const receipt=await commands.execute({roleId,action:'stop',guard:vi.fn().mockImplementationOnce(()=>{
    writeMember({...member,incarnation:randomUUID()});
  })});
  await vi.waitFor(()=>expect(receipt.completedAt).toBeDefined());
  expect(receipt).toMatchObject({state:'failed',error:{code:'stale_state'}});
  expect(stop).not.toHaveBeenCalled();
});

it('a Stop queued during first registration reaches the same permanent agent',async()=>{
  const configPath=join(root,'fleet.yaml'),roleId='Perm';
  writeV2Fixture(configPath,{roles:{Perm:{}}});
  const dir=agentDir(roleId);
  mkdirSync(dir,{recursive:true});
  const stop=vi.fn();
  const commands=new RoleCommandService({configPath,repository:new RoleRepository({configPath}),
    ops:{backend:{stop}} as never,status:async()=>({supervisor:{liveness:'stopped'}} as never)});
  const receipt=await new LifecycleJournal().serial(roleId,async()=>{
    const result=await commands.execute({roleId,action:'stop'});
    await registerMember({name:roleId,kind:'permanent',dir});
    return result;
  });
  await vi.waitFor(()=>expect(receipt.state).toBe('succeeded'));
  expect(stop).toHaveBeenCalledOnce();
});

it('does not follow a replacement launch while a recorded Stop waits',async()=>{
  const configPath=join(root,'fleet.yaml'),roleId='Chat';
  writeV2Fixture(configPath,{roles:{Perm:{}}});
  const dir=agentDir(roleId,true);
  mkdirSync(dir,{recursive:true});
  markDurableSession(dir);
  prepareTempSupervisor(dir,roleId);
  const commands=new RoleCommandService({configPath,repository:new RoleRepository({configPath}),
    ops:{} as never,status:async()=>({supervisor:{liveness:'stopped'}} as never)});
  const receipt=await new LifecycleJournal().serial(roleId,async()=>{
    const result=await commands.execute({roleId,action:'stop'});
    prepareTempSupervisor(dir,roleId);
    return result;
  });
  await vi.waitFor(()=>expect(receipt.state).toBe('failed'));
  expect(receipt.error?.code).toBe('stale_state');
  expect(existsSync(join(dir,TEMP_STOP_REQUEST_FILE))).toBe(false);
});
