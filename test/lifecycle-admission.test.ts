import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeV2Fixture} from './v2-fixture.js';
import {getAdapter,registerAdapter} from '../src/harness/registry.js';
import {restartSummary,conversationNotice} from '../src/application/lifecycle-summary.js';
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
let generation=0;
const live=async()=>({...await running(),session:{backend:'acp',evidence:'authoritative',reachability:'online',
  readiness:'idle',generation:'gen-'+(++generation),runningHarness:'codex',sessionId:'same',confirmed:[]}});
function service(status:typeof running=live, deadline=70){
  return new RoleCommandService({
    configPath,repository:{get:async(id:string)=>({id,lifetime:'permanent'})} as never,
    ops:{backend:{stop},binPath:'local-only',log:()=>{}} as never,
    status:status as never,restart,restartTimeoutMs:deadline,restartPollMs:10,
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
  it.each(['start','restart_resume'] as const)('reports a proven new conversation for an opt-in adapter on %s',async action=>{
    const harness='one-shot';
    registerAdapter({...getAdapter('codex'),id:harness,supportsResume:false,conversationStart:'always-new'});
    writeV2Fixture(configPath,{roles:{Perm:{harness,session:'acp',model:'m'}}});
    const dir=agentDir('Perm');
    const bind=(id:string)=>{
      writeFileSync(join(dir,'.acp-session-id'),id);
      bindAssistantSession(dir,{harness,session:'acp'},'ready');
    };
    bind('previous');
    let after=false;
    const s=service(async()=>{
      if(!after){after=true;return {...await running(),session:{...(await live()).session,reachability:'offline',runningHarness:harness,sessionId:'previous'}};}
      bind('next');
      return {...await running(),session:{...(await live()).session,runningHarness:harness,sessionId:'next'}};
    },500);
    await s.execute({...request,action});
    await vi.waitFor(()=>expect(s.get(actionId)?.completedAt).toBeTruthy());
    expect(restartSummary(actionId,s.get(actionId)!)).toMatchObject({state:'succeeded',conversation:'new'});
    const receipt=s.get(actionId)!;
    expect(conversationNotice(receipt)).toBe('A new conversation started.');
    for (const state of ['running','accepted','failed','uncertain'] as const) {
      const pending=state==='accepted'||state==='running';
      expect(conversationNotice({...receipt,state})).toBe(pending?'':'Conversation outcome unconfirmed.');
      expect(restartSummary(actionId,{...receipt,state}).conversation).toBe(pending?undefined:'uncertain');
    }
  });
  it('does not claim a new conversation from a changed generation without a new bound ID',async()=>{
    const harness='one-shot-no-proof';
    registerAdapter({...getAdapter('codex'),id:harness,supportsResume:false,conversationStart:'always-new'});
    writeV2Fixture(configPath,{roles:{Perm:{harness,session:'acp',model:'m'}}});
    const dir=agentDir('Perm');
    writeFileSync(join(dir,'.acp-session-id'),'previous');
    bindAssistantSession(dir,{harness,session:'acp'},'ready');
    let after=false;
    const s=service(async()=>{
      if(after)writeFileSync(join(dir,'.acp-session-id'),'unbound');
      const session={...(await live()).session,runningHarness:harness,sessionId:after?'unbound':'previous'};
      after=true;
      return {...await running(),session};
    },120);
    await s.execute(request);
    await vi.waitFor(()=>expect(s.get(actionId)?.completedAt).toBeTruthy());
    expect(s.get(actionId)?.state).toBe('uncertain');
    expect(s.get(actionId)?.conversation).toBeUndefined();
  });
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
    expect(s.get(actionId)).toMatchObject({instructionsPending:true,applied:mode==='different'?['model']:[],
      state:mode==='offline'||mode==='same'?'uncertain':'succeeded'});
    expect(JSON.stringify(s.get(actionId))).not.toContain('retained');
  });
  // Allow for cold journal writes on CI. The simulated readiness windows stay unchanged.
  it.each(['ready','permission','breaker','never','offline','stale'] as const)('waits for new readiness and persists the real restart outcome (%s)',async mode=>{
    let n=0;
    const s=service(async()=>{
      const session=(await live()).session;
      const before=++n===1;
      const replacement=!before && mode!=='stale';
      return {...await running(),
        session:{...session,generation:replacement?'new':'old',
          readiness:before||mode==='stale'||(mode==='ready'&&n>=4)?'idle':mode==='permission'?'failed':'starting',
          lastError:'sensitive adapter details',confirmed:['model'],runtimeModel:{value:'m'}},
        restart:{circuit:!before&&mode==='breaker'?'open':'closed',consecutiveImmediateFailures:0},
        ...(mode==='offline'&&!before?{session:undefined}:{}),
      };
    },220);
    await s.execute(request);
    await vi.waitFor(()=>expect(s.get(actionId)?.completedAt).toBeTruthy());
    const receipt=service().get(actionId);
    expect(receipt?.state).toBe(mode==='ready'?'succeeded':['permission','breaker'].includes(mode)?'failed':'uncertain');
    if(mode==='ready')expect(receipt?.applied).toEqual(['model']);
    if(receipt?.state==='failed')expect(receipt?.error?.message).toMatch(/startup|session|restart/i);
    expect(JSON.stringify(receipt)).not.toContain('sensitive');
    await service().execute(request);
    expect(restart).toHaveBeenCalledOnce();
  }, 15_000);
  it('waits beyond process startup for a delayed fresh adapter',async()=>{
    let first=true;
    const began=Date.now();
    const s=service(async()=>{
      const session=(await live()).session;
      const before=first;
      first=false;
      return {...await running(),session:{...session,sessionId:before?'old':'new',
        readiness:before||Date.now()-began>=710?'idle':'starting'}};
    },1600);
    await s.execute({...request,action:'restart_fresh',confirmation:'Perm'});
    await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe('succeeded'),{timeout:2200});
    expect(Date.now()-began).toBeGreaterThanOrEqual(710);
    expect(restart).toHaveBeenCalledOnce();
  }, 15_000);
  it('keeps duplicate observers running while the ready snapshot is pending',async()=>{
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve});
    let reads=0;
    const s=service(async()=>{
      if(++reads===2)await wait;
      return live();
    },900);
    const first=await s.execute(request);
    try {
      await vi.waitFor(()=>expect(reads).toBe(2));
      expect((await s.execute(request)).state).toBe('running');
      expect(first.state).toBe('running');
    } finally {release();await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe('succeeded'))}
    expect(restart).toHaveBeenCalledOnce();
  });
  it('bounds a stuck status read after restart',async()=>{
    let first=true;
    const s=service(async()=>{
      if(!first)return new Promise<never>(()=>{});
      first=false;
      return live();
    });
    await s.execute(request);
    await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe('uncertain'));
    expect(restart).toHaveBeenCalledOnce();
  });
  it('recognizes a new permission refusal before the socket exists and preserves the pending request',async()=>{
    const {pendingReplacement,requestFreshSession}=await import('../src/assistant-chat/session-binding.js');
    const dir=agentDir('Perm');
    restart.mockImplementationOnce(async()=>{requestFreshSession(dir,{harness:'codex',session:'acp'})});
    const s=service(async()=>({...await running(),restart:{circuit:'closed',startupFailure:'permissions',
      updatedAt:pendingReplacement(dir)?'now':'earlier',lastReason:'sensitive adapter details'}}));
    await s.execute({...request,action:'restart_fresh',confirmation:'Perm'});
    await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe('failed'));
    expect(service().get(actionId)).toMatchObject({replacementPending:true,error:{message:expect.stringMatching(/permission/i)}});
    expect(pendingReplacement(dir)).toBeTruthy();
    expect(JSON.stringify(s.get(actionId))).not.toContain('sensitive');
  });
  it.each(['same-token','other-token','no-binding'])('checks the exact replacement for a stopped agent (%s)',async mode=>{
    const {requestFreshSession}=await import('../src/assistant-chat/session-binding.js');
    const dir=agentDir('Perm');
    const role={harness:'codex',session:'acp'};
    writeFileSync(join(dir,'.acp-session-id'),'retained');
    bindAssistantSession(dir,role,'ready');
    let after=false;
    restart.mockImplementationOnce((async (_:unknown,__:unknown,ops:{onReplacement(token:string):void})=>{
      const token=requestFreshSession(dir,role);
      ops.onReplacement(mode==='other-token'?'wrong-token':token);
      if(mode!=='no-binding'){
        writeFileSync(join(dir,'.acp-session-id'),'new-id');
        bindAssistantSession(dir,role,'ready',token);
      }
      after=true;
    }) as never);
    const s=service(async()=>after?{...await running(),session:{...(await live()).session,sessionId:'new-id'}}:
      {...await running(),session:{reachability:'offline',evidence:'authoritative'}});
    await s.execute({...request,action:'restart_fresh',confirmation:'Perm'});
    await vi.waitFor(()=>expect(s.get(actionId)?.state).toBe(mode==='same-token'?'succeeded':'uncertain'));
    expect(restart).toHaveBeenCalledOnce();
  });
  it('a final journal write failure after readiness cannot repeat the restart',async()=>{
    const update=LifecycleJournal.prototype.update;
    let injected=false;
    let published!:()=>void;
    const settled=new Promise<void>(resolve=>{published=resolve});
    const spy=vi.spyOn(LifecycleJournal.prototype,'update').mockImplementation(function(this:LifecycleJournal,row){
      if(row.state==='succeeded'){
        injected=true;
        throw new Error('injected write failure');
      }
      update.call(this,row);
      if(row.state==='uncertain')published();
    });
    try {
      // Observe the actual fallback write, not a race with the mock's 70ms readiness timeout.
      await service(live,3000).execute(request);
      await settled;
      expect(injected).toBe(true);
      expect(service().get(actionId)?.state).toBe('uncertain');
      await service().execute(request);
      expect(restart).toHaveBeenCalledOnce();
    } finally {spy.mockRestore()}
  }, 10_000);
  it.each(['stop','cancel_fresh'] as const)('allows %s to supersede readiness observation from another service',async action=>{
    const {pendingReplacement,requestFreshSession}=await import('../src/assistant-chat/session-binding.js');
    const dir=agentDir('Perm');
    restart.mockImplementationOnce(async()=>{requestFreshSession(dir,{harness:'codex',session:'acp'})});
    let observed=false;
    const a=service(async()=>{
      if(!pendingReplacement(dir))return live();
      observed=true;
      return new Promise<never>(()=>{});
    },4000);
    await a.execute({...request,action:'restart_fresh',confirmation:'Perm'});
    await vi.waitFor(()=>expect(observed).toBe(true));
    const b=service();
    await b.execute({roleId:'Perm',action,actionId:'newer',...(action==='cancel_fresh'
      ? {confirmation:'Perm',expectedRequest:pendingReplacement(dir)}:{})});
    await vi.waitFor(()=>expect(b.get('newer')?.completedAt).toBeTruthy(),{timeout:1000});
    await vi.waitFor(()=>expect(a.get(actionId)).toMatchObject({state:'uncertain',supersededBy:action}),{timeout:1000});
    expect(stop).toHaveBeenCalledTimes(action==='stop'?1:0);
    expect(restart).toHaveBeenCalledOnce();
  });
  it.each(['start','restart_resume'] as const)('waits for retry after a transient fault during %s',async action=>{
    let n=0;
    const s=service(async()=>{
      const session=(await live()).session;
      ++n;
      return {...await running(),session:{...session,readiness:n===1?'starting':n===2?'failed':n===3?'starting':'awaiting_permission'},
        restart:{circuit:'closed',startupFailure:n>1?'adapter':undefined,updatedAt:n>1?'new':'old'}};
    },350);
    await s.execute({...request,action});
    await vi.waitFor(()=>expect(s.get(actionId)).toMatchObject({state:'succeeded',awaitingPermission:true}));
    expect(n).toBeGreaterThanOrEqual(4);
  });
  it('fails start on a new permission refusal even if the supervisor stays up',async()=>{
    let n=0;
    const s=service(async()=>({...await running(),restart:{circuit:'closed',updatedAt:String(++n),
      startupFailure:'permissions'}}));
    await s.execute({...request,action:'start'});
    await vi.waitFor(()=>expect(s.get(actionId)).toMatchObject({state:'failed',startupFailure:'permissions'}));
    expect(up).toHaveBeenCalledOnce();
  });
  it('honors Stop from a separate process while an adapter remains unavailable',async()=>{
    const {execFile}=await import('node:child_process');
    const {promisify}=await import('node:util');
    let waiting=false;
    const s=service(async()=>{
      if(!restart.mock.calls.length)return live();
      waiting=true;
      return new Promise<never>(()=>{});
    },12000);
    await s.execute(request);
    await vi.waitFor(()=>expect(waiting).toBe(true));
    const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',`
      import {RoleCommandService} from './dist/application/role-command-service.js';
      const controller=new RoleCommandService({configPath:process.env.TEST_CONFIGURATION,
        repository:{get:async()=>({lifetime:'permanent'})},
        ops:{backend:{stop:async()=>{console.log('stop effect')}}},
        status:async()=>({supervisor:{liveness:'stopped'}})});
      await controller.execute({roleId:'Perm',actionId:'isolated-stop',action:'stop'});
      while(!controller.get('isolated-stop').completedAt)await new Promise(r=>setTimeout(r,10));
      console.log(controller.get('isolated-stop').state);
    `],{env:{...process.env,TEST_CONFIGURATION:configPath},timeout:7000});
    expect(stdout.trim()).toBe('stop effect\nsucceeded');
    await vi.waitFor(()=>expect(s.get(actionId)).toMatchObject({state:'uncertain',supersededBy:'stop'}));
    expect(restart).toHaveBeenCalledOnce();
  },10000);
  it('prevents an older queued launch overtaking a newer executed stop',()=>{
    const a=new LifecycleJournal(),b=new LifecycleJournal(),acceptedAt=new Date().toISOString();
    const launch=a.admit({...request,acceptedAt,state:'accepted'});
    const halt=b.admit({roleId:'Perm',actionId:'later',action:'stop',acceptedAt,state:'accepted'});
    expect(b.claim(halt)).toBe(true);
    expect(a.claim(launch)).toBe(false);
    expect(launch).toMatchObject({state:'uncertain',supersededBy:'stop'});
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
  it('accepts a fresh restart after a backend switch but rejects a contradictory target',async()=>{
    changeBackend();
    const s=service();
    await expect(s.execute({...request,action:'restart_fresh',confirmation:'Other'})).rejects.toMatchObject({code:'invalid_request'});
    expect(restart).not.toHaveBeenCalled();
    await s.execute({...request,action:'restart_fresh'});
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
describe('cli-messenger-batch',()=>{
  it('retains the detached action ID and returns the same saved receipt to every entry point',async()=>{
    const s=service();
    const [result]=await s.executeBatch({roleIds:['Perm'],action:'restart_resume',actionId});
    expect(result).toMatchObject({state:'succeeded',actionId});
    expect(restartSummary(actionId,result).conversation).toBe('resumed');
    expect(conversationNotice(result)).toBe('Conversation resumed.');
    expect(restartSummary(actionId,{...result,alreadyRunning:true}).conversation).toBe('not_started');
    expect(restartSummary(actionId,{...result,conversation:undefined}).conversation).toBe('uncertain');
    expect(service().get(actionId)).toEqual(result);
    await expect(service().execute(request)).resolves.toEqual(result);
    await service().executeBatch({roleIds:['Perm'],action:'restart_resume',actionId});
    expect(restart).toHaveBeenCalledOnce();
  });
  it('never sends an incompatible keep request through the CLI worker',async()=>{
    changeBackend();
    await expect(service().executeBatch({roleIds:['Perm'],action:'restart_resume'})).rejects.toThrow(/fresh/);
    expect(restart).not.toHaveBeenCalled();
    await service().executeBatch({roleIds:['Perm'],action:'restart_fresh'});
    expect(restart.mock.calls[0][3]).toBe('fresh');
  });
  it('resumes unrelated agents in a bare up even when another previously ran an incompatible harness',async()=>{
    changeBackend();
    writeV2Fixture(configPath,{roles:{Perm:{harness:'codex',session:'acp'},Other:{harness:'codex',session:'acp'}}} as never);
    const s=service(async()=>vi.mocked(up).mock.calls.length?live():
      {...await running(),session:{reachability:'offline'},supervisor:{liveness:'stopped'}} as never);
    await expect(s.executeBatch({roleIds:[],action:'start'})).rejects.toThrow(/Perm.*fresh/);
    expect(up).toHaveBeenCalledTimes(1);
    expect(vi.mocked(up).mock.calls[0][1]).toEqual(['Other']);
  });
  it('allows the detached worker to stop when owner authorization disappears',async()=>{
    const guard=vi.fn(deny).mockImplementationOnce(()=>undefined as never);
    const [outcome]=await service().executeBatch({roleIds:['Perm'],action:'restart_resume',guard});
    expect(outcome).toMatchObject({state:'failed',error:{code:'forbidden'}});
    expect(restart).not.toHaveBeenCalled();
  });
});
describe('idempotent lifecycle postconditions',()=>{
  it('accepts a whole fleet already ready without installing or observing again',async()=>{
    const names=['Perm','Bee','Cee','Dee'];
    writeV2Fixture(configPath,{roles:Object.fromEntries(names.map(name=>[name,{harness:'codex',session:'acp'}]))});
    const status=vi.fn(async()=>({...await running(),session:{...(await live()).session,generation:'unchanged'}}));
    const results=await service(status).executeBatch({roleIds:[],action:'start'});
    expect(results.map(r=>r.state)).toEqual(names.map(()=>'succeeded'));
    for(const result of results)expect(result.applied??[]).toEqual([]);
    expect(status).toHaveBeenCalledTimes(4);
    expect(up).not.toHaveBeenCalled();
  });
  it.each(['stopped','unknown','running'])('checks %s evidence after a failed Stop',async liveness=>{
    stop.mockRejectedValueOnce(Error('service unavailable'));
    const [result]=await service(async()=>({...await running(),supervisor:{liveness}}) as never)
      .executeBatch({roleIds:['Perm'],action:'stop'});
    expect(result.state).toBe(liveness==='stopped'?'succeeded':'failed');
  });
  it('accepts a previously requested new conversation on Start only by its token',async()=>{
    const {requestFreshSession}=await import('../src/assistant-chat/session-binding.js');
    const dir=agentDir('Perm');
    const role={harness:'codex',session:'acp'};
    writeFileSync(join(dir,'.acp-session-id'),'retained');
    bindAssistantSession(dir,role,'ready');
    const token=requestFreshSession(dir,role);
    let after=false;
    vi.mocked(up).mockImplementationOnce(async()=>{
      writeFileSync(join(dir,'.acp-session-id'),'new-id');
      bindAssistantSession(dir,role,'ready',token);
      after=true;
      return [] as never;
    });
    const s=service(async()=>after?{...await running(),session:{...(await live()).session,sessionId:'new-id'}}:
      {...await running(),session:{reachability:'offline',evidence:'authoritative'},supervisor:{liveness:'stopped'}} as never);
    const [result]=await s.executeBatch({roleIds:['Perm'],action:'start'});
    expect(result.state).toBe('succeeded');
  });
  it('can stop with corrupt sequence, without changing history or bypassing authority',async()=>{
    const log=new LifecycleJournal();
    log.admit({...request,acceptedAt:new Date().toISOString(),state:'accepted'});
    const root=join(stateRoot(),'lifecycle-actions');
    const head=join(root,readdirSync(root).find(x=>x.endsWith('.head'))!);
    writeFileSync(head,'{');
    const s=service(async()=>({...await running(),supervisor:{liveness:'stopped'}} as never));
    const action={roleIds:['Perm'],action:'stop' as const};
    await expect(s.executeBatch({...action,guard:deny})).rejects.toMatchObject({code:'forbidden'});
    expect(stop).not.toHaveBeenCalled();
    const [result]=await s.executeBatch(action);
    expect(result).toMatchObject({state:'succeeded',recorded:false});
    expect(stop).toHaveBeenCalledTimes(1);
    expect(readFileSync(head,'utf8')).toBe('{');
    await expect(s.execute({...request,actionId:'blocked'})).rejects.toThrow();
    expect(restart).not.toHaveBeenCalled();
  });
  it('still checks authorization at the unrecorded Stop effect',async()=>{
    const admission=vi.spyOn(LifecycleJournal.prototype,'admit').mockImplementationOnce(()=>{
      throw Object.assign(Error('no space'),{code:'ENOSPC'});
    });
    try {
      const guard=vi.fn(deny).mockImplementationOnce(()=>undefined as never);
      await expect(service().executeBatch({roleIds:['Perm'],action:'stop',guard})).rejects.toMatchObject({code:'forbidden'});
      expect(stop).not.toHaveBeenCalled();
    } finally {admission.mockRestore()}
  });
  it('keeps Stop available when the journal cannot be written',async()=>{
    const admission=vi.spyOn(LifecycleJournal.prototype,'admit').mockImplementationOnce(()=>{
      throw Object.assign(Error('no space'),{code:'ENOSPC'});
    });
    try {
      const s=service(async()=>({...await running(),supervisor:{liveness:'stopped'}} as never));
      const [result]=await s.executeBatch({roleIds:['Perm'],action:'stop'});
      expect(result).toMatchObject({state:'succeeded',recorded:false});
      expect(stop).toHaveBeenCalledTimes(1);
    }finally{admission.mockRestore()}
  });
});
