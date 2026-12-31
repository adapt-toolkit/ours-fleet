import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {unregisterMember,readMember} from '../src/supervisor/catalog.js';
import {RoleCommandService} from '../src/application/role-command-service.js';
import {RoleRepository} from '../src/application/role-repository.js';
import {agentDir} from '../src/paths.js';
import {memberKey,memberPath,registerMember,writeMember} from '../src/supervisor/catalog.js';
import {markDurableSession,prepareTempSupervisor,updateTempSupervisor,stopTempSupervisor,
  resumeDurableSession,tempSupervisorLiveness} from '../src/temp-lifecycle.js';
import {writeV2Fixture} from './v2-fixture.js';

vi.mock('../src/temp-lifecycle.js', async original=>({
  ...await original<typeof import('../src/temp-lifecycle.js')>(),
  stopTempSupervisor:vi.fn(),resumeDurableSession:vi.fn(),tempSupervisorLiveness:vi.fn(),
}));
const id='Chat', key=memberKey(id,'temporary');
const action={roleIds:[id],action:'restart_resume' as const,actionId:'single'};
const stop=vi.mocked(stopTempSupervisor), start=vi.mocked(resumeDurableSession);
let home:string,dir:string,configPath:string,generation:string,conversation:string;
const remove=()=>rmSync(memberPath(key));
async function enroll(){
  const {member}=await registerMember({name:id,kind:'temporary',dir});
  generation=randomUUID();
  writeMember({...member,generation});
}
function service(runningHarness='codex',useMember=false){
  return new RoleCommandService({
    configPath,repository:new RoleRepository({configPath}),ops:{binPath:'isolated'} as never,
    restartTimeoutMs:120,restartPollMs:5,
    status:async()=>useMember && !readMember(key)
      ? {overall:'offline',observedAt:'now',supervisor:{liveness:'stopped'},session:{reachability:'offline'}} as never
      : ({overall:'online',observedAt:'now',supervisor:{liveness:'running'},
      session:{evidence:'authoritative',generation,sessionId:conversation,runningHarness,
        backend:'acp',reachability:'online',readiness:'idle',confirmed:[]}} as never),
  });
}
beforeEach(async()=>{
  vi.resetAllMocks();
  home=mkdtempSync(join(tmpdir(),'retained-'));
  vi.stubEnv('OURS_FLEET_HOME',home);
  configPath=join(home,'fleet.yaml');
  writeV2Fixture(configPath,{roles:{Alpha:{}}});
  dir=agentDir(id,true);
  mkdirSync(dir,{recursive:true});
  conversation='original';
  writeFileSync(join(dir,'role.yaml'),'name: Chat\nharness: codex\nsession: acp\npermissions: {approval: ask, filesystem: workspace}\n');
  for(const name of ['.booted','.session-id','.acp-session-id'])writeFileSync(join(dir,name),conversation);
  prepareTempSupervisor(dir,id);
  await updateTempSupervisor(dir,{phase:'active',kind:'fleet-managed',target:key});
  markDurableSession(dir);
  await enroll();
  stop.mockImplementation(async()=>{remove();return 'stopped'});
  vi.mocked(tempSupervisorLiveness).mockResolvedValue('stopped');
  start.mockImplementation(enroll);
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true})});

describe('durable-continue-stop-uncertain',()=>{
  const conflict=`name: Chat
harness: claude-code
session: acp
permissions: {approval: ask, filesystem: workspace}
approvalSource: explicit
harness_options: {permission_mode: bypassPermissions}
`;
  it('refuses a conflicting retained policy before stopping its worker',async()=>{
    writeFileSync(join(dir,'role.yaml'),conflict);
    const [result]=await service('claude-code').executeBatch(action);
    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(result).toMatchObject({state:'failed',error:{code:'conflict'}});
    expect(readMember(key)).toMatchObject({desired:'running',generation});
  });
  it('refuses a newly conflicting policy after the original worker stopped',async()=>{
    stop.mockImplementationOnce(async()=>{
      remove();
      writeFileSync(join(dir,'role.yaml'),conflict);
      return 'stopped';
    });
    const [result]=await service().executeBatch(action);
    expect(stop).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(result).toMatchObject({state:'failed',stoppedWithoutStart:true});
  });
  it('cannot retire a new worker under the same name',async()=>{
    const worker=readMember(key)!;
    await expect(unregisterMember(key,{}, {incarnation:worker.incarnation,generation:randomUUID()}))
      .rejects.toThrow('FLEET_MEMBER_RETIREMENT_CONFLICT');
    expect(readMember(key)).toMatchObject({desired:'running',generation});
  });
  it('resumes once, with a new worker on the original conversation, including replay from disk',async()=>{
    const [result]=await service().executeBatch(action);
    expect(result.state).toBe('succeeded');
    expect((await service().executeBatch(action))[0].state).toBe('succeeded');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
  it.each(['unknown','running','throw','retained'] as const)('never starts after %s stop',async mode=>{
    if(mode==='throw')stop.mockRejectedValue(Error('unproven'));
    else if(mode==='retained')stop.mockResolvedValue('stopped');
    else vi.mocked(tempSupervisorLiveness).mockResolvedValue(mode);
    const [result]=await service().executeBatch(action);
    expect(result.state).toBe('uncertain');
    expect(start).not.toHaveBeenCalled();
  });
  it.each(['guard','launch','replaced','id'] as const)('distinguishes confirmed stop without start on %s',async mode=>{
    let stopped=false;
    stop.mockImplementation(async()=>{
      remove();stopped=true;
      if(mode==='replaced')prepareTempSupervisor(dir,id);
      if(mode==='id')writeFileSync(join(dir,'.acp-session-id'),'other');
      return 'stopped';
    });
    if(mode==='launch')start.mockRejectedValue(Error('refused'));
    const guard=()=>{if(mode==='guard'&&stopped)throw Error('expired')};
    const [result]=await service().executeBatch({...action,guard});
    expect(result).toMatchObject({state:'failed',stoppedWithoutStart:true,error:{message:expect.stringMatching(/stopped.*not started/i)}});
    if(mode!=='launch')expect(start).not.toHaveBeenCalled();
    await service().executeBatch(action);
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('cannot call a launch with an unknown outcome a confirmed failure',async()=>{
    start.mockImplementation(async()=>{await enroll();throw Error('timeout')});
    expect((await service().executeBatch(action))[0].state).toBe('uncertain');
  });
  it('does not accept an unrelated new conversation',async()=>{
    start.mockImplementation(async()=>{await enroll();conversation='other'});
    expect((await service().executeBatch(action))[0].state).toBe('uncertain');
  });
  it.each(['unknown','unsupported','identity','unbooted','multiline-runner','mission'])('blocks %s before stop',async mode=>{
    if(mode==='unknown')rmSync(join(dir,'.acp-session-id'));
    if(mode==='unsupported')writeFileSync(join(dir,'role.yaml'),'name: Chat\nharness: hermes\nsession: acp\n');
    if(mode==='identity')conversation='different';
    if(mode==='multiline-runner')writeFileSync(join(dir,'.session-id'),'bad\nrunner');
    if(mode==='unbooted')rmSync(join(dir,'.booted'));
    if(mode==='mission')writeFileSync(join(dir,'role.yaml'),'name: Chat\nharness: codex\nsession: acp\nroomMemberStartup: {task_id: x}\n');
    await service().executeBatch(action).catch(()=>[]);
    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});

it.each(['start','restart_resume'] as const)('a queued Stop follows the same retained launch after %s replaces the worker record',async operation=>{
  const first=service('codex',true),second=service('codex',true);
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve});
  if(operation==='start'){
    remove();
    start.mockImplementationOnce(async()=>{await wait;await enroll()});
  }else stop.mockImplementationOnce(async()=>{await wait;remove();return 'stopped'});
  const running=await first.execute({roleId:id,action:operation});
  let pending;
  try {
    await vi.waitFor(()=>expect(operation==='start'?start:stop).toHaveBeenCalledOnce());
    pending=await second.execute({roleId:id,action:'stop'});
    expect(pending.state).toBe('accepted');
  } finally {release()}
  await vi.waitFor(()=>expect(pending.completedAt).toBeDefined(),{timeout:3000});
  expect(stop).toHaveBeenCalledTimes(operation==='start'?1:2);
  expect(readMember(key)).toBeUndefined();
  expect(pending.state).toBe('succeeded');
  expect(running.action).toBe(operation);
});
