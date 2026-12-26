import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeV2Fixture} from './v2-fixture.js';
import {RoleCommandService} from '../src/application/role-command-service.js';
import {LifecycleJournal} from '../src/application/lifecycle-journal.js';
import {FleetError} from '../src/application/errors.js';
import {agentDir,stateRoot} from '../src/paths.js';
import {bindAssistantSession} from '../src/assistant-chat/session-binding.js';
import {markDurableSession,stopTempSupervisor,resumeDurableSession} from '../src/temp-lifecycle.js';
import {up} from '../src/ops.js';

vi.mock('../src/temp-lifecycle.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/temp-lifecycle.js')>(),
  stopTempSupervisor:vi.fn(async()=> 'stopped'), resumeDurableSession:vi.fn(async()=>undefined),
}));
vi.mock('../src/ops.js', async importOriginal=>({
  ...await importOriginal<typeof import('../src/ops.js')>(),up:vi.fn(async()=>undefined),
}));
let root:string, configPath:string;
const restart=vi.fn(async()=>{});
const stop=vi.fn(async()=>{});
const running=async()=>({overall:'online',observedAt:'now',supervisor:{liveness:'running'}} as const);
function service(status=running){
  return new RoleCommandService({
    configPath,repository:{get:async(id:string)=>({id,lifetime:'permanent'})} as never,
    ops:{backend:{stop},binPath:'local-only',log:()=>{}} as never,
    status:status as never,restart,
  });
}
beforeEach(()=>{
  vi.clearAllMocks();
  root=mkdtempSync(join(tmpdir(),'admission-'));
  vi.stubEnv('OURS_FLEET_HOME',root);
  configPath=join(root,'fleet.yaml');
  writeV2Fixture(configPath,{roles:{Perm:{harness:'codex',session:'acp',model:'m'}}} as never);
  mkdirSync(agentDir('Perm'),{recursive:true});
  mkdirSync(agentDir('Temp',true),{recursive:true});
  markDurableSession(agentDir('Temp',true));
});
afterEach(()=>{
  vi.unstubAllEnvs();
  rmSync(root,{recursive:true,force:true});
});
const changeBackend=()=>{
  const dir=agentDir('Perm');
  writeFileSync(join(dir,'.acp-session-id'),'previous');
  bindAssistantSession(dir,{harness:'claude-code',session:'acp'},'ready');
};
const actionId='same-action-1';
const request={roleId:'Perm',action:'restart_resume' as const,actionId};
const deny=()=>{throw new FleetError('forbidden','permission changed')};
describe('lifecycle-guard-replay-reset',()=>{
  it('rejects a denied temporary command before admission',async()=>{
    const s=service();
    await expect(s.execute({roleId:'Temp',action:'stop',actionId,guard:deny})).rejects.toMatchObject({code:'forbidden'});
    expect(s.get(actionId)).toBeUndefined();
    expect(stopTempSupervisor).not.toHaveBeenCalled();
  });
  for (const roleId of ['Perm','Temp']) for (const action of ['start','stop'] as const) {
    it('rechecks permission immediately before '+roleId+' '+action,async()=>{
      const s=service();
      const guard=vi.fn(deny).mockImplementationOnce(()=>undefined as never);
      await s.execute({roleId,action,actionId,guard});
      await vi.waitFor(()=>expect(s.get(actionId)?.completedAt).toBeTruthy());
      expect(s.get(actionId)).toMatchObject({state:'failed',error:{code:'forbidden'}});
      for (const effect of [up,stop,stopTempSupervisor,resumeDurableSession]) expect(effect).not.toHaveBeenCalled();
    });
  }
  it.each(['start','restart_resume'] as const)('rejects silent loss of context on %s',async action=>{
    changeBackend();
    await expect(service().execute({...request,action})).rejects.toMatchObject({code:'conflict'});
    expect(restart).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
  });
  it('also rejects incompatible continuation during batch admission',async()=>{
    changeBackend();
    await expect(service().lifecycle.prepareRestart({roleIds:[],mode:'keep'})).rejects.toMatchObject({code:'conflict'});
  });
  it('does not trust an unbound session from a previous installation',async()=>{
    writeFileSync(join(agentDir('Perm'),'.acp-session-id'),'previous');
    writeFileSync(join(agentDir('Perm'),'.booted'),'previous');
    await expect(service().execute(request)).rejects.toMatchObject({code:'conflict'});
    expect(restart).not.toHaveBeenCalled();
  });
  it.each(['same','different','unconfirmed','offline','changed-model'])('reports only confirmed changes on a compatible restart (%s)',async mode=>{
    const dir=agentDir('Perm');
    writeFileSync(join(dir,'.acp-session-id'),'retained');
    bindAssistantSession(dir,{name:'Perm',harness:'codex',session:'acp',persona:'previous'} as never,'ready');
    let n=0;
    const s=service(async()=>({...await running(),session:{
      backend:'acp',reachability:mode==='offline'?'offline':'online',evidence:'authoritative',readiness:'idle',
      generation:++n===1||mode==='same'?'old':'new',sessionId:'retained',runningHarness:'codex',
      confirmed:mode==='unconfirmed'?[]:['model','effort'],
      runtimeModel:{value:mode==='changed-model'?'other':'m'},reasoningEffort:{value:'not-configured'},
    }}));
    await s.execute(request);
    await vi.waitFor(()=>expect(s.get(actionId)?.completedAt).toBeTruthy());
    expect(restart).toHaveBeenCalledOnce();
    expect(s.get(actionId)).toMatchObject({instructionsPending:true,applied:mode==='different'?['model']:[]});
    expect(JSON.stringify(s.get(actionId))).not.toContain('retained');
  });
  it('cancels only the named pending replacement, deduplicates replay and never invokes the supervisor', async()=>{
    const {pendingReplacement,requestFreshSession}=await import('../src/assistant-chat/session-binding.js');
    const dir=agentDir('Perm');
    const role={harness:'codex',session:'acp'};
    const expectedRequest=requestFreshSession(dir,role);
    const s=service();
    const cancel={roleId:'Perm',action:'cancel_fresh' as const,expectedRequest,confirmation:'Perm',actionId};
    await expect(s.execute({...cancel,confirmation:'Other'})).rejects.toMatchObject({code:'invalid_request'});
    await expect(s.execute({...cancel,guard:deny})).rejects.toMatchObject({code:'forbidden'});
    await expect(s.execute({...cancel,expectedRequest:'stale'})).rejects.toMatchObject({code:'stale_state'});
    expect(pendingReplacement(dir)).toBe(expectedRequest);
    await expect(s.execute({...request,actionId:'keep'})).rejects.toMatchObject({code:'conflict'});
    const guard=vi.fn(deny).mockImplementationOnce(()=>undefined as never);
    await s.execute({...cancel,actionId:'expired',guard});
    await vi.waitFor(()=>expect(s.get('expired')?.state).toBe('failed'));
    expect(pendingReplacement(dir)).toBe(expectedRequest);
    await s.execute(cancel);
    await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe('succeeded'));
    expect(pendingReplacement(dir)).toBeUndefined();
    const other=requestFreshSession(dir,role);
    await service().execute(cancel);
    expect(pendingReplacement(dir)).toBe(other);
    await expect(service().execute({...cancel,expectedRequest:other})).rejects.toMatchObject({code:'idempotency_conflict'});
    expect(restart).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
  });
  it.each(['same','new','unconfirmed','offline','old-generation'])('requires proof of a new conversation for force restart (%s)',async mode=>{
    let n=0;
    const s=service(async()=>{
      const before=++n===1;
      return {...await running(),session:{
        backend:'acp',evidence:mode==='unconfirmed'?'inferred':'authoritative',
        reachability:mode==='offline'?'offline':'online',readiness:'idle',runningHarness:'codex',
        generation:before||mode==='old-generation'?'old':'new',sessionId:before||mode==='same'?'old-id':'new-id',
      }};
    });
    await s.execute({...request,action:'restart_fresh',confirmation:'Perm'});
    await vi.waitFor(()=>expect(s.get(actionId)?.completedAt).toBeTruthy());
    expect(s.get(actionId)?.state).toBe(mode==='new'?'succeeded':'uncertain');
  });
  it('permits a confirmed fresh restart after a backend switch',async()=>{
    changeBackend();
    const s=service();
    await expect(s.execute({...request,action:'restart_fresh'})).rejects.toMatchObject({code:'invalid_request'});
    await s.execute({...request,action:'restart_fresh',confirmation:'Perm'});
    await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe('uncertain'));
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart.mock.calls[0][3]).toBe('fresh');
  });
  it('loads terminal receipts after web service replacement and rejects conflicting reuse',async()=>{
    const first=service();
    await first.execute(request);
    await vi.waitFor(()=>expect(first.get(actionId)?.state).toBe('succeeded'));
    const second=service();
    expect(second.get(actionId)).toEqual(first.get(actionId));
    await expect(second.execute(request)).resolves.toEqual(first.get(actionId));
    await expect(second.execute({...request,action:'stop'})).rejects.toMatchObject({code:'idempotency_conflict'});
    expect(restart).toHaveBeenCalledTimes(1);
  });
  it('admits a concurrent retry through another service exactly once',async()=>{
    const a=service(), b=service();
    await Promise.all([a.execute(request),b.execute(request)]);
    await vi.waitFor(()=>expect([a,b].map(s=>s.get(actionId)?.state)).toEqual(['succeeded','succeeded']));
    expect(restart).toHaveBeenCalledTimes(1);
  });
});
describe('durable command receipts',()=>{
  function interrupted(){
    const log=new LifecycleJournal();
    log.admit({...request,acceptedAt:new Date().toISOString(),state:'running'});
    const folder=join(stateRoot(),'lifecycle-actions');
    const file=join(folder,readdirSync(folder).find(name=>name.endsWith('.json'))!);
    expect(statSync(file).mode&0o777).toBe(0o600);
    return file;
  }
  it('marks a lost executor uncertain and never runs the effect again, including PID reuse',async()=>{
    const file=interrupted();
    const row=JSON.parse(readFileSync(file,'utf8'));
    row.owner={pid:process.pid,boot:'previous-boot'};
    writeFileSync(file,JSON.stringify(row));
    await expect(service().execute(request)).resolves.toMatchObject({state:'uncertain'});
    expect(service().get(actionId)?.state).toBe('uncertain');
    expect(JSON.parse(readFileSync(file,'utf8')).receipt.state).toBe('uncertain');
    expect(restart).not.toHaveBeenCalled();
  });
  it('refuses to repeat when a disk receipt cannot be read',async()=>{
    writeFileSync(interrupted(),'{');
    await expect(service().execute(request)).rejects.toMatchObject({code:'backend_failure'});
    expect(restart).not.toHaveBeenCalled();
  });
  it('serializes different commands across service instances and rechecks authorization after waiting',async()=>{
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve});
    restart.mockImplementationOnce(()=>wait);
    const a=service(), b=service();
    await a.execute(request);
    try {
      await vi.waitFor(()=>expect(restart).toHaveBeenCalledOnce());
      let allowed=true;
      await b.execute({...request,actionId:'queued-stop',action:'stop',guard:()=>{if(!allowed)deny()}});
      await new Promise(resolve=>setTimeout(resolve,70));
      expect(stop).not.toHaveBeenCalled();
      expect(a.get('queued-stop')?.state).toBe('accepted');
      allowed=false;
    }finally{release()}
    await vi.waitFor(()=>expect(b.get('queued-stop')?.state).toBe('failed'));
    expect(a.get('queued-stop')?.error?.code).toBe('forbidden');
    expect(stop).not.toHaveBeenCalled();
  });
});
