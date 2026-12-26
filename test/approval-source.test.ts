import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parse,stringify} from 'yaml';
import {makeClaudeCodeAdapter} from '../src/harness/claude-code.js';
import {loadConfig,splitRootFor} from '../src/config.js';
import {agentDir} from '../src/paths.js';
import {analyzeRolePermissions,effectivePermissionMode} from '../src/permissions.js';
import {loadTempRole} from '../src/runner.js';
import {recordGeneratedAgentSource} from '../src/generated-agent-source.js';
import {up,restartRoles,type OpsDeps} from '../src/ops.js';
import {inheritCallerSpawnDefaults} from '../src/fleet-proxy.js';
import {spawnDryRun} from '../src/spawn.js';
import {writeV2Fixture} from './v2-fixture.js';

let root:string, path:string;
const ask={approval:'ask'};
const override=(permission_mode='acceptEdits')=>({harness:'claude-code',harness_options:{permission_mode}});
beforeEach(()=>{
  root=mkdtempSync(join(tmpdir(),'source-'));
  path=join(root,'fleet.yaml');
  vi.stubEnv('OURS_FLEET_HOME',root);
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true})});
function config(permissions?:object,defaults?:object,mode='acceptEdits'){
  writeV2Fixture(path,{defaults:{permissions:defaults},roles:{
    A:{...override(mode),permissions}, B:{harness:'claude-code'}
  }} as never);
  return loadConfig(path);
}
it.each(['explicit','inherited'] as const)('rejects %s ask before mutating a role and continues unrelated up', async source=>{
  const cfg=source==='explicit'?config(ask):config({filesystem:'workspace'},ask);
  const a=cfg.roles.find(r=>r.name==='A')!;
  expect(a.approvalSource).toBe(source);
  const original=readFileSync(a.sourceFile,'utf8');
  expect(analyzeRolePermissions(a)).toMatchObject({supported:false});
  expect(()=>effectivePermissionMode(a)).toThrow(/approval.*ask.*permission_mode.*acceptEdits/);
  const dir=agentDir('A');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'.acp-session-id'),'existing');
  const install=vi.fn(async()=>({created:false,detail:'installed'})),restart=vi.fn();
  const deps={backend:{install,restart,liveness:async()=>({state:'stopped'})},binPath:'test',
    identityProvisioner:{exists:async()=>true},log:vi.fn()} as unknown as OpsDeps;
  await expect(up(cfg,[],deps)).rejects.toThrow(/A.*approval.*ask/);
  expect(install.mock.calls.map(args=>args[0])).toEqual(['B']);
  await expect(restartRoles(cfg,['A'],deps,'fresh')).rejects.toThrow(/approval.*ask/);
  expect(restart).not.toHaveBeenCalled();
  expect(readFileSync(a.sourceFile,'utf8')).toBe(original);
  expect(readFileSync(join(dir,'.acp-session-id'),'utf8')).toBe('existing');
});
it.each(['auto','dontAsk','bypassPermissions'])('rejects conflicting %s',mode=>{
  expect(()=>effectivePermissionMode(config(ask,undefined,mode).roles[0])).toThrow(/approval.*ask/);
});
it.each(['default','plan'])('accepts compatible %s',mode=>{
  expect(effectivePermissionMode(config(ask,undefined,mode).roles[0])).toMatchObject({nativeMode:mode,fleetMode:'ask'});
});
it.each([undefined,{filesystem:'workspace'}])('preserves an override with built-in ask and %j',permissions=>{
  const a=config(permissions).roles[0];
  expect(a.approvalSource).toBe('builtin');
  expect(analyzeRolePermissions(a).conflicts).toEqual([]);
  expect(effectivePermissionMode(a)).toMatchObject({nativeMode:'acceptEdits',fleetMode:'auto'});
});
it('keeps template and override origin separate, including temporary mission snapshots',()=>{
  config();
  const dir=splitRootFor(path);
  const template={role:{inline:{}},brain:{inline:override()},permissions:ask};
  writeFileSync(join(dir,'agent_templates','Agent.yaml'),stringify(template));
  const file=join(dir,'agents','A.yaml');
  writeFileSync(file,stringify({template:'Agent'}));
  const role=loadConfig(path).roles[0];
  expect(role.approvalSource).toBe('inherited');
  expect(()=>effectivePermissionMode(role)).toThrow(/approval.*ask/);
  writeFileSync(file,stringify({template:'Agent',overrides:{permissions:ask}}));
  expect(loadConfig(path).roles[0].approvalSource).toBe('explicit');
  const state=agentDir('Member',true);
  mkdirSync(state,{recursive:true});
  for(const mission of [false,true]){
    const record={...role,name:'Member',roomMemberStartup:mission?{task_id:'test'}:undefined};
    writeFileSync(join(state,'role.yaml'),stringify(record));
    expect(()=>effectivePermissionMode(loadTempRole('Member'))).toThrow(/approval.*ask/);
    delete record.approvalSource;
    writeFileSync(join(state,'role.yaml'),stringify(record));
    const legacy=loadTempRole('Member');
    expect(legacy.approvalSource).toBe('unknown');
    expect(effectivePermissionMode(legacy).nativeMode).toBe('acceptEdits');
  }
});
it('preserves the deny policy when a managed child inherits planning mode',()=>{
  const parent=config({approval:'deny'},undefined,'plan').roles[0];
  const {options}=inheritCallerSpawnDefaults(parent,{name:'Child',temp:true,brain:{inline:{harness:'claude-code'}},role:{inline:{}}},path);
  const child=spawnDryRun(options).resolvedRole;
  expect(child.approvalSource).toBe('inherited');
  expect(child.permissions.approval).toBe('deny');
  expect(effectivePermissionMode(child).nativeMode).toBe('plan');
});
it.each(['acp','codex-app-server'])('keeps strict approval when a planning parent spawns Codex %s',session=>{
  const parent=config({approval:'deny'},undefined,'plan').roles[0];
  const {options}=inheritCallerSpawnDefaults(parent,{name:'Child',temp:true,
    brain:{inline:{harness:'codex',session}},role:{inline:{}}},path);
  const {resolvedRole:child,roleDocument}=spawnDryRun(options);
  expect(options.approval).toBe('deny');
  expect(roleDocument.permissions).toMatchObject({approval:'ask'});
  expect(child.approvalSource).toBe('inherited');
  expect(child.permissions.approval).toBe('ask');
  expect(analyzeRolePermissions(child)).toMatchObject({supported:true,native:{approval:'untrusted'}});
  expect(effectivePermissionMode(child).fleetMode).toBe('ask');
});
it.each(['explicit','inherited'] as const)('rejects custom ACP when %s plan restrictions cannot be enforced',source=>{
  for(const [approval,mode] of [['deny',undefined],['deny','plan'],['ask','plan'],['ask','default']] as const){
    const [role]=source==='explicit'?config({approval},undefined,mode).roles:config(undefined,{approval},mode).roles;
    if(!mode)role.harness_options={};
    role.session_options={acp:{command:['custom-acp']}} as never;
    if(mode==='default'){
      expect(effectivePermissionMode(role).nativeMode).toBe('default');
      continue;
    }
    expect(()=>effectivePermissionMode(role)).toThrow(/custom ACP.*plan/i);
    expect(analyzeRolePermissions(role).supported).toBe(false);
  }
});
it.each(['acp','codex-app-server'] as const)('inherits ask from a Codex %s parent with legacy deny',session=>{
  const base=config({approval:'deny'},undefined,'plan').roles[0];
  const parent={...base,harness:'codex',session,harness_options:{}};
  for(const brain of [{harness:'claude-code'},{harness:'codex',session:'acp'},{harness:'codex',session:'codex-app-server'}]){
    const {options}=inheritCallerSpawnDefaults(parent,{name:'Child',temp:true,
      brain:{inline:brain},role:{inline:{}}},path);
    const {resolvedRole:child,roleDocument}=spawnDryRun(options);
    expect(roleDocument.permissions).toMatchObject({approval:'ask'});
    expect(child.approvalSource).toBe('inherited');
    expect(effectivePermissionMode(child).fleetMode).toBe('ask');
  }
});
it('renders dontAsk as a refusal policy, preserving the original native mode',async()=>{
  const {describePermissionMode}=await import('../src/permissions.js');
  const role=config({approval:'auto'},undefined,'dontAsk').roles[0];
  expect(describePermissionMode(role.harness,effectivePermissionMode(role))).toMatch(/dontAsk.*never prompts.*rejects/);
});
it.each(['explicit','builtin'] as const)('inherits %s approval from the caller without inventing an owner choice',source=>{
  const parent=config(source==='explicit'?ask:undefined).roles[1];
  if(source==='explicit'){parent.permissions.approval='ask';parent.approvalSource='explicit'}
  const {options}=inheritCallerSpawnDefaults(parent,{name:'Child',temp:true,brain:{inline:{harness:'claude-code'}},role:{inline:{}}},path);
  const child=spawnDryRun(options).resolvedRole;
  expect(child.approvalSource).toBe(source==='explicit'?'inherited':'builtin');
});
it.each(['explicit','inherited'] as const)('checks the complete declared Claude matrix (%s)',source=>{
  const modes=['plan','default','acceptEdits','auto','dontAsk','bypassPermissions'];
  for(const [approval,count] of Object.entries({deny:1,ask:2,auto:5,allow:6})){
    for(const [index,mode] of modes.entries()){
      const [role]=source==='explicit'?config({approval},undefined,mode).roles:config(undefined,{approval},mode).roles;
      const check=()=>effectivePermissionMode(role);
      if(index<count)expect(check().nativeMode).toBe(mode);
      else {
        expect(check,approval+' '+mode).toThrow(/approval.*permission_mode/);
        expect(analyzeRolePermissions(role).supported).toBe(false);
      }
    }
  }
});
it.each(['ask','deny','auto'] as const)('sends plan constraints with the plugin settings for %s',async approval=>{
  const [role]=config({approval},undefined,'plan').roles;
  const adapter=makeClaudeCodeAdapter();
  role.harness_options={...role.harness_options,plugins:{'test@fixture':true}};
  const prep=await adapter.prepareSession(role,{stateDir:root,runCwd:root});
  const settings=JSON.parse(readFileSync(prep.settingsOverlay!,'utf8'));
  expect(settings.enabledPlugins['test@fixture']).toBe(true);
  expect(settings.disableAutoMode).toBe(approval==='auto'?undefined:'disable');
  expect(settings.useAutoModeDuringPlan).toBe(approval==='auto'?undefined:false);
});
it('keeps the existing read-only planning mode for legacy deny without overrides',()=>{
  const [role]=config({approval:'deny'}).roles;
  role.harness_options={};
  expect(effectivePermissionMode(role).nativeMode).toBe('plan');
  expect(analyzeRolePermissions(role).capabilities).toEqual(['read-state']);
});
it('does not infer an explicit choice from a legacy generated marker',()=>{
  const [role]=config(ask).roles;
  const dir=agentDir('A');
  mkdirSync(dir,{recursive:true});
  recordGeneratedAgentSource(dir,path,role.sourceFile);
  const old=loadConfig(path).roles[0];
  expect(old.approvalSource).toBe('unknown');
  expect(effectivePermissionMode(old).nativeMode).toBe('acceptEdits');
});
it.each(['builtin','explicit','inherited','unknown'] as const)('retains the generated source %s on unrelated revisions',source=>{
  const cfg=config(ask);
  const a=cfg.roles[0];
  const state=agentDir('A');
  mkdirSync(state,{recursive:true});
  recordGeneratedAgentSource(state,path,a.sourceFile,source,'ask');
  const generated=loadConfig(path).roles[0];
  expect(generated.approvalSource).toBe(source);
  writeFileSync(a.sourceFile,readFileSync(a.sourceFile,'utf8')+'\n# owner changed agent\n');
  expect(loadConfig(path).roles[0].approvalSource).toBe(source);
  const value=parse(readFileSync(a.sourceFile,'utf8'));
  value.brain.inline.model='claude-opus-4-6';
  value.brain.inline.effort='high';
  value.role.inline.persona='Revised name and instructions';
  writeFileSync(a.sourceFile,stringify(value));
  expect(loadConfig(path).roles[0].approvalSource).toBe(source);
  value.permissions.approval='deny';
  writeFileSync(a.sourceFile,stringify(value));
  expect(loadConfig(path).roles[0].approvalSource).toBe('explicit');
});
vi.mock('../src/agent-ours/service.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agent-ours/service.js')>(),
  preparePermanentAssignment:vi.fn(async()=> 'verified'),
}));
