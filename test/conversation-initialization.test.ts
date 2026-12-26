import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {makeClaudeCodeAdapter} from '../src/harness/claude-code.js';
import {type ResolvedRole} from '../src/config.js';
import {agentDir} from '../src/paths.js';
import {continuation} from '../src/application/continuation.js';
import {launchEvidence,markFirstAttempt,bindAssistantSession} from '../src/assistant-chat/session-binding.js';

const role={name:'Analyst',harness:'claude-code',session:'acp',permissions:{approval:'ask',filesystem:'workspace'}} as ResolvedRole;
const fixture=fileURLToPath(new URL('./fixtures/acp-permissions.mjs',import.meta.url));
let dir:string,root:string;
const log=vi.fn();
beforeEach(()=>{
  vi.clearAllMocks();
  root=mkdtempSync(join(tmpdir(),'first-retry-'));
  vi.stubEnv('OURS_FLEET_HOME',root);
  dir=agentDir(role.name);
  mkdirSync(dir,{recursive:true});
  markFirstAttempt(dir,role);
  writeFileSync(join(dir,'.booted'),'previous');
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true})});

function start(extra={}){
  const adapter=makeClaudeCodeAdapter();
  const prep={env:{FIXTURE_MODE:JSON.stringify({adapter:'claude-agent',sources:{},...extra})}};
  const mode=continuation(role)==='resume'?'resume':'fresh';
  const evidence=launchEvidence(dir,role);
  return adapter.agentSession.start({role,prep,launch:{...adapter.agentSession.prepareLaunch(role,prep),argv:[process.execPath,fixture]},
    cwd:dir,stateDir:dir,permissions:role.permissions,permissionMode:adapter.effectivePermissionMode!(role),
    mode,requireResume:mode==='resume',evidence,log});
}
const marker=()=>JSON.parse(readFileSync(join(dir,'.assistant-session-harness.json'),'utf8'));
it('distinguishes no response to creation from an ID arriving before mode confirmation',async()=>{
  await expect(start({lostNew:true})).rejects.toThrow();
  expect(continuation(role)).toBe('first');
  expect(JSON.parse(readFileSync(join(dir,'.acp-pending-session.json'),'utf8')).phase).toBe('creating');
  markFirstAttempt(dir,role);
  await expect(start({refuse:true})).rejects.toThrow(/permission mode/);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/empty ACP conversation/i));
  expect(continuation(role)).toBe('first');
  expect(existsSync(join(dir,'.acp-session-id'))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir,'.acp-pending-session.json'),'utf8'))).toMatchObject({
    phase:'created',id:'original',prompted:false,
  });
  const ready=await start();
  try {
    bindAssistantSession(dir,role,'ready');
    expect(marker()).toMatchObject({state:'ready',id:'original',prompted:false});
    expect(readFileSync(join(dir,'observed'),'utf8')).not.toContain('session/resume');
  } finally {await ready.close()}
});
it.each(['network','wrong','missing'])('allows empty recovery only on a correlated missing response (%s)',async fault=>{
  const first=await start();
  await first.close();
  expect(marker()).toMatchObject({state:'created',id:'original',prompted:false});
  const previous=marker();
  await expect(start({fault})).rejects.toThrow();
  expect(continuation(role)).toBe(fault==='missing'?'first':'resume');
  if(fault!=='missing')expect(marker()).toEqual(previous);
  expect(readFileSync(join(dir,'observed'),'utf8')).not.toContain('session/prompt');
});
it('marks dispatch before transport loss and refuses a replacement even on a missing response',async()=>{
  const ready=await start({dropPrompt:true});
  try {
    bindAssistantSession(dir,role,'ready');
    await ready.submitPrompt('do not replay').catch(()=>undefined);
    expect(marker().prompted).toBe(true);
  } finally {await ready.close()}
  await expect(start({fault:'missing'})).rejects.toThrow();
  expect(continuation(role)).toBe('resume');
  expect(readFileSync(join(dir,'observed'),'utf8').match(/session\/prompt/g)).toHaveLength(1);
});
it('recovers the verified created ID after a crash between binding and writing the transport file',()=>{
  const evidence=launchEvidence(dir,role);
  evidence.created('known');
  rmSync(join(dir,'.acp-session-id'),{force:true});
  expect(continuation(role)).toBe('resume');
  expect(existsSync(join(dir,'.acp-session-id'))).toBe(false);
  launchEvidence(dir,role);
  expect(readFileSync(join(dir,'.acp-session-id'),'utf8').trim()).toBe('known');
  writeFileSync(join(dir,'.acp-session-id'),'unknown');
  expect(()=>continuation(role)).toThrow(/fresh/);
});

it.each([true,false])('keeps an explicit replacement pending until confirmation or cancellation (cancel=%s)',async(cancel)=>{
  const ready=await start();
  bindAssistantSession(dir,role,'ready');
  await ready.close();
  const prior=marker();
  const {requestFreshSession,cancelFreshSession,pendingReplacement}=await import('../src/assistant-chat/session-binding.js');
  const expected=requestFreshSession(dir,role);
  expect(continuation(role)).toBe('first');
  markFirstAttempt(dir,role);
  await expect(start({refuse:true})).rejects.toThrow(/permission mode/);
  expect(continuation(role)).toBe('first');
  expect(marker()).toEqual(prior);
  expect(readFileSync(join(dir,'.acp-session-id'),'utf8').trim()).toBe('original');
  expect(pendingReplacement(dir)).toBe(expected);
  if(cancel) {
    const competing=launchEvidence(dir,role);
    expect(()=>cancelFreshSession(dir,'different')).toThrow();
    cancelFreshSession(dir,expected);
    expect(()=>competing.created('late-replacement')).toThrow();
    expect(()=>launchEvidence(dir,role,'first')).toThrow();
    expect(continuation(role)).toBe('resume');
  }
  const retry=await start({sessionId:cancel?'original':'replacement'});
  try{
    expect(pendingReplacement(dir)).toBeUndefined();
    expect(()=>cancelFreshSession(dir,expected)).toThrow();
    expect(readFileSync(join(dir,'.acp-session-id'),'utf8').trim()).toBe(cancel?'original':'replacement');
    expect(readFileSync(join(dir,'observed'),'utf8').includes('session/resume')).toBe(cancel);
  }finally{await retry.close()}
});
