import {describe,it,beforeEach,afterEach,expect,vi} from 'vitest';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fakeAdapter} from './registry.test.js';
import {registerAdapter} from '../src/harness/registry.js';
import {applyRole,up,down,restartRoles,type OpsDeps} from '../src/ops.js';
import {agentDir} from '../src/paths.js';
import {loadConfig} from '../src/config.js';
import {continuation,continuationReport} from '../src/application/continuation.js';
import {RoleRepository} from '../src/application/role-repository.js';
import {bindAssistantSession,launchEvidence} from '../src/assistant-chat/session-binding.js';
import {writeV2Fixture} from './v2-fixture.js';
let root:string;
const install=vi.fn(async()=>({created:false,detail:'installed'}));
const restart=vi.fn(async()=>{});
const ops={backend:{install,restart,liveness:async()=>({state:'stopped'})},binPath:'test',
  identityProvisioner:{exists:async()=>true},log:vi.fn()} as unknown as OpsDeps;
beforeEach(()=>{
  vi.clearAllMocks();
  root=mkdtempSync(join(tmpdir(),'verified-up-'));
  vi.stubEnv('OURS_FLEET_HOME',root);
  registerAdapter(fakeAdapter);
  writeV2Fixture(join(root,'fleet.yaml'),{roles:{A:{harness:'fake',session:'acp'},B:{harness:'fake',session:'acp'}}});
});
afterEach(()=>{
  vi.unstubAllEnvs();
  rmSync(root,{recursive:true,force:true});
});
function seed(){
  const role=loadConfig().roles.find(r=>r.name==='A')!;
  const dir=applyRole(role);
  writeFileSync(join(dir,'.booted'),'previous');
  writeFileSync(join(dir,'.acp-session-id'),'existing');
  bindAssistantSession(dir,role,'ready');
  return dir;
}
describe('verified Stop → Start',()=>{
  it('lists unverified agents before upgrade without exposing conversation IDs or modifying files',async()=>{
    const dir=seed();
    const {continuationReport}=await import('../src/application/continuation.js');
    const marker=join(dir,'.assistant-session-harness.json');
    rmSync(marker);
    expect(continuationReport(loadConfig().roles)).toEqual([
      {name:'A',state:'unverified'},{name:'B',state:'first'},
    ]);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(marker,'null');
    expect(continuationReport(loadConfig().roles)[0].state).toBe('unverified');
    expect(readFileSync(join(dir,'.acp-session-id'),'utf8')).toBe('existing');
  });

  it('resumes a stopped permanent role without deleting the boot marker',async()=>{
    const dir=seed();
    await up(loadConfig(),['A'],ops);
    expect(existsSync(join(dir,'.booted'))).toBe(true);
    expect(readFileSync(join(dir,'.acp-session-id'),'utf8')).toBe('existing');
    expect(install).toHaveBeenCalledOnce();
  });
  it('refuses an unbound session before installation and starts the other roles on bare up',async()=>{
    const dir=agentDir('A');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'.booted'),'previous');
    writeFileSync(join(dir,'.acp-session-id'),'legacy');
    await expect(up(loadConfig(),[],ops)).rejects.toThrow(/A.*fresh/i);
    expect(install.mock.calls.map(args=>args[0])).toEqual(['B']);
    expect(readFileSync(join(dir,'.booted'),'utf8')).toBe('previous');
  });
  it('uses the declared new conversation policy for up, Stop/Start, restart and interrupted startup',async()=>{
    registerAdapter({...fakeAdapter,supportsResume:false,conversationStart:'always-new'});
    const config=loadConfig(), role=config.roles[0];
    const dir=seed();
    const backend={...ops.backend,stop:vi.fn(async()=>{})};
    const deps={...ops,backend} as OpsDeps;
    await down(config,['A'],deps);
    expect(backend.stop).toHaveBeenCalledOnce();
    await up(config,['A'],deps);
    await restartRoles(config,['A'],deps,'keep');
    expect(restart).toHaveBeenCalledOnce();
    expect(ops.log).toHaveBeenCalledWith(expect.stringMatching(/new conversation/i));
    expect((await new RoleRepository().get('A',{probeBackend:false}))?.contextResume).toBe(false);
    expect(continuationReport([role])).toEqual([{name:'A',state:'new'}]);
    const evidence=launchEvidence(dir,role,continuation(role));
    evidence.created('interrupted');
    // Simulate process loss before the transport persisted its ID.
    expect(continuation(role)).toBe('new');
    launchEvidence(dir,role,continuation(role)).created('recovered');
    expect(readFileSync(join(dir,'.acp-session-id'),'utf8')).toBe('existing');
    bindAssistantSession(dir,{session:'acp',harness:'different'},'ready');
    expect(()=>continuation(role)).toThrow(/fresh/i);
  });
  it.each(['missing','wrong','interrupted','unresumable','changed briefing'] as const)('checks %s during up and keep restart',async kind=>{
    const dir=seed(), config=loadConfig();
    if(kind==='missing')rmSync(join(dir,'.acp-session-id'));
    if(kind==='wrong')writeFileSync(join(dir,'.acp-session-id'),'different');
    if(kind==='interrupted')bindAssistantSession(dir,config.roles[0],'starting');
    if(kind==='unresumable')registerAdapter({...fakeAdapter,supportsResume:false});
    if(kind==='changed briefing')config.roles[0].persona='changed instructions';
    const original=readFileSync(join(dir,'briefing.md'),'utf8');
    if(kind==='changed briefing') {
      await up(config,['A'],ops);
      expect(install).toHaveBeenCalledOnce();
      await restartRoles(config,['A'],ops,'keep');
      expect(restart).toHaveBeenCalledOnce();
      expect(readFileSync(join(dir,'briefing.md'),'utf8')).toBe(original);
      const {continuation}=await import('../src/application/continuation.js');
      expect(()=>continuation(config.roles[0],'apply')).toThrow(/instructions changed/i);
      return;
    } else await expect(up(config,['A'],ops)).rejects.toThrow(/fresh/i);
    await expect(restartRoles(config,['A'],ops,'keep')).rejects.toThrow(/fresh/i);
    expect(install).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(readFileSync(join(dir,'briefing.md'),'utf8')).toBe(original);
  });
});
vi.mock('../src/agent-ours/service.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agent-ours/service.js')>(),
  preparePermanentAssignment:vi.fn(async()=> 'verified'),
}));
