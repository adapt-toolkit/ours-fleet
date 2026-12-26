import {spawn,type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect,vi} from 'vitest';
import {RoleCommandService} from '../src/application/role-command-service.js';
import {RoleRepository} from '../src/application/role-repository.js';
import {agentDir} from '../src/paths.js';
import {memberKey,memberPath,registerMember,readMember,writeMember} from '../src/supervisor/catalog.js';
import {markDurableSession,prepareTempSupervisor,updateTempSupervisor,clearRequestedTempStop,resumeDurableSession} from '../src/temp-lifecycle.js';
import {writeV2Fixture} from './v2-fixture.js';

vi.mock('../src/temp-lifecycle.js',async original=>({
  ...await original<typeof import('../src/temp-lifecycle.js')>(),resumeDurableSession:vi.fn(),
}));

// Only the launch and status projection are doubles. Both stops go through
// the actual supervisor catalog and wait for an isolated worker to exit.
it.each(['start','restart_resume'] as const)('Stop queued during %s reaches the new process on the same retained launch',async action=>{
  const home=mkdtempSync(join(tmpdir(),'queue-stop-'));
  vi.stubEnv('OURS_FLEET_HOME',home);
  const roleId='Chat',key=memberKey(roleId,'temporary'),dir=agentDir(roleId,true);
  const configPath=join(home,'fleet.yaml');
  const workers:ChildProcess[]=[];
  const exits:Promise<unknown[]>[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve});
  const launch=async()=>{
    clearRequestedTempStop(dir);
    const {member}=await registerMember({name:roleId,kind:'temporary',dir});
    const generation=randomUUID();
    const child=spawn(process.execPath,['-e',`
      const fs=require('node:fs');
      setInterval(()=>{
        const row=JSON.parse(fs.readFileSync(process.argv[4],'utf8'));
        if(row.desired==='stopped')process.exit(0);
      },20);
    `,'_run-managed',key,generation,memberPath(key)],{stdio:'ignore'});
    workers.push(child);
    exits.push(once(child,'exit'));
    await once(child,'spawn');
    writeMember({...member,generation,pid:child.pid});
  };
  try{
    writeV2Fixture(configPath,{roles:{Perm:{}}});
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'role.yaml'),'name: Chat\nharness: codex\nsession: acp\npermissions: {approval: ask, filesystem: workspace}\n');
    for(const file of ['.booted','.session-id','.acp-session-id'])writeFileSync(join(dir,file),'original');
    prepareTempSupervisor(dir,roleId);
    await updateTempSupervisor(dir,{phase:'active',kind:'fleet-managed',target:key});
    markDurableSession(dir);
    if(action==='restart_resume')await launch();
    const commands=()=>new RoleCommandService({configPath,repository:new RoleRepository({configPath}),
      ops:{binPath:process.execPath} as never,restartTimeoutMs:1200,restartPollMs:10,
      status:async()=>{
        const member=readMember(key);
        return (member?{supervisor:{liveness:'running'},session:{evidence:'authoritative',generation:member.generation,
          sessionId:'original',runningHarness:'codex',backend:'acp',reachability:'online',readiness:'idle',confirmed:[]}}
          :{supervisor:{liveness:'stopped'},session:{reachability:'offline'}}) as never;
      }});
    const resume=vi.mocked(resumeDurableSession).mockReset();
    resume.mockImplementationOnce(async()=>{await gate;await launch()});
    const start=await commands().execute({roleId,action});
    await vi.waitFor(()=>expect(resume).toHaveBeenCalledOnce(),{timeout:5000});
    const stop=await commands().execute({roleId,action:'stop'});
    expect(stop.state).toBe('accepted');
    release();
    await vi.waitFor(()=>expect(stop.state).toBe('succeeded'),{timeout:5000});
    await vi.waitFor(()=>expect(start.completedAt).toBeDefined());
    expect(readMember(key)).toBeUndefined();
    // The catalog can prove the worker stopped before Node delivers exit.
    expect(await Promise.all(exits)).toEqual(action==='start'?[[0,null]]:[[0,null],[0,null]]);
    expect(workers.map(child=>child.exitCode)).toEqual(action==='start'?[0]:[0,0]);
  }finally{
    release();
    for(const worker of workers)if(worker.exitCode===null && worker.signalCode===null){
      const ended=once(worker,'exit');worker.kill();await ended;
    }
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  }
},15000);
