import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stringify} from 'yaml';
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
it.each(['explicit','builtin'] as const)('inherits %s approval from the caller without inventing an owner choice',source=>{
  const parent=config(source==='explicit'?ask:undefined).roles[1];
  if(source==='explicit'){parent.permissions.approval='ask';parent.approvalSource='explicit'}
  const {options}=inheritCallerSpawnDefaults(parent,{name:'Child',temp:true,brain:{inline:{harness:'claude-code'}},role:{inline:{}}},path);
  const child=spawnDryRun(options).resolvedRole;
  expect(child.approvalSource).toBe(source==='explicit'?'inherited':'builtin');
});
it('attributes a generated permanent child only while its saved definition matches',()=>{
  const cfg=config(ask);
  const a=cfg.roles[0];
  const state=agentDir('A');
  mkdirSync(state,{recursive:true});
  recordGeneratedAgentSource(state,path,a.sourceFile,'builtin');
  const generated=loadConfig(path).roles[0];
  expect(generated.approvalSource).toBe('builtin');
  expect(effectivePermissionMode(generated).nativeMode).toBe('acceptEdits');
  writeFileSync(a.sourceFile,readFileSync(a.sourceFile,'utf8')+'\n# owner changed agent\n');
  expect(loadConfig(path).roles[0].approvalSource).toBe('explicit');
});
vi.mock('../src/agent-ours/service.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agent-ours/service.js')>(),
  preparePermanentAssignment:vi.fn(async()=> 'verified'),
}));
