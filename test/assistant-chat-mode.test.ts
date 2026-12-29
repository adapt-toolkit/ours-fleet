import { agentId } from './fixtures/agent-id.mjs';
import '../src/harness/codex.js';
import '../src/harness/claude-code.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, unlinkSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initializePersonalChat } from '../src/assistant-chat/mode.js';
import { generateSetup, publishSetup, readInitSettings } from '../src/init-wizard.js';
import { realExec } from '../src/exec.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { activateChat, chatConfig, chatEnabled, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { publish } from '../src/assistant-chat/tools.js';
import { openChat } from '../src/assistant-chat/store.js';
import { managedStartupPrompt } from '../src/startup-prompt.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'assistant-mode-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
const run = (...args: string[]) => realExec(process.execPath, [resolve('dist/cli.js'), ...args], {
  env: { ...process.env, HOME: home, OURS_FLEET_SUPERVISOR: 'none' },
});
const command = (...args: string[]) => run('assistant-chat', ...args);
const file = () => join(stateRoot(), 'assistant-chat-mode.json');

function settingsPath() {
  const settings = join(home, 'settings.json');
  const model = { harness: 'codex', session: 'acp', model: 'gpt-5.6-sol', efforts: ['low','medium','high','xhigh','max','ultra'] };
  writeFileSync(settings, JSON.stringify({ subscriptions: ['codex'], assignmentStrategy: 'one-model', reasoning: 'balanced',
    models: { development: model, review: model, coordination: model } }));
  return settings;
}

it('enables a newly installed Assistant without a mode command and leaves subsequent operator choices alone', async () => {
  const settings = settingsPath();
  const setup = async () => expect((await run('init','--settings',settings)).code).toBe(0);
  await setup();
  expect(chatEnabled()).toBe(true);
  expect((await command('status')).stdout).toContain('on (source: file)');
  expect(managedStartupPrompt(agentDir('Assistant'), 'fresh')).toContain('fleet_assistant_publish');
  for (const mode of ['pause', 'legacy', 'on']) {
    expect((await command(mode, ...(mode === 'legacy' ? ['--confirm-private-transcript'] : []))).code).toBe(0);
    const before = readFileSync(file(),'utf8');
    await setup();
    expect(readFileSync(file(),'utf8')).toBe(before);
  }
  unlinkSync(file());
  await setup();
  expect(existsSync(file())).toBe(false);
  expect(chatEnabled()).toBe(false);
}, 60_000);

it.each(['paused', 'invalid', 'override', 'existing-state'])('does not replace %s during initial configuration',async kind=>{
  if (kind === 'override') vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','legacy');
  if (kind === 'existing-state') mkdirSync(agentDir('Assistant'),{recursive:true});
  if (kind === 'paused' || kind === 'invalid') {
    mkdirSync(stateRoot(),{recursive:true});
    writeFileSync(file(),kind === 'paused' ? '{"version":1,"mode":"pause"}' : '{');
  }
  const old=existsSync(file())?readFileSync(file(),'utf8'):undefined;
  expect((await run('init','--settings',settingsPath())).code).toBe(0);
  expect(existsSync(file())?readFileSync(file(),'utf8'):undefined).toBe(old);
  expect(chatEnabled()).toBe(false);
}, 20_000);

it('retries a failed first publication without selecting personal mode on a retained manifest', async()=>{
  const config=join(home,'fleet.yaml'), setup=generateSetup(readInitSettings(settingsPath()));
  const options={onFirstProfile(){expect(existsSync(config)).toBe(false); initializePersonalChat();}};
  await expect(publishSetup(config,setup,{...options,beforePublish:target=>{if(target==='manifest')throw Error('interrupted');}})).rejects.toThrow(/interrupted/);
  expect(existsSync(file())).toBe(false);
  await publishSetup(config,setup,options);
  expect(chatEnabled()).toBe(true);
  unlinkSync(file());
  await publishSetup(config,setup,options);
  expect(existsSync(file())).toBe(false);
});
it('the operator can opt in, retain the mode across setup, pause, and explicitly return to legacy', async () => {
  expect(chatEnabled()).toBe(false);
  expect((await command('status')).stdout).toContain('default');
  expect((await command('on')).code).toBe(0);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  expect(chatEnabled()).toBe(true);
  const dir = agentDir('Assistant');
  expect(managedStartupPrompt(dir, 'resume')).toContain('fleet_assistant_publish');
  const settings = settingsPath();
  for (let i=0; i<2; i++) {
    expect((await run('init','--settings',settings)).code).toBe(0);
    expect((await run('service','refresh','--json')).code).toBe(0);
    expect(chatEnabled()).toBe(true);
  }
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  const runtime = {role:'Assistant',dir,cid:agentId('Assistant') + '@'+'a'.repeat(64),generation:3,capability:'isolated',task:false};
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  const {scope} = activateChat(runtime);
  const input = {request_key:'first',text:'visible'};
  const receipt = publish(verifiedChatBinding(runtime)!,input);
  expect((await command('pause')).code).toBe(0);
  expect(chatEnabled()).toBe(false);
  expect(chatConfig()?.scope).toBe(scope);
  expect(verifiedChatBinding(runtime)).toBeUndefined();
  expect((await command('legacy')).code).not.toBe(0);
  expect(chatConfig()?.scope).toBe(scope);
  expect((await command('legacy','--confirm-private-transcript')).code).toBe(0);
  expect(chatConfig()).toBeUndefined();
  writeFileSync(file(),'{');
  expect(chatEnabled()).toBe(false);
  expect(chatConfig()?.scope).toBe(scope);
  expect((await command('on')).code).toBe(0);
  expect(activateChat(runtime).scope).toBe(scope);
  expect(publish(verifiedChatBinding(runtime)!,input)).toEqual(receipt);
  const store = openChat(stateRoot());
  try { expect(store.page(scope,{}).items).toHaveLength(1); } finally { store.close(); }
}, 45_000);

it('does not silently write a shadowed preference or accept an unknown mode', async () => {
  expect((await command('typo')).code).not.toBe(0);
  expect((await command('pause')).code).toBe(0);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  expect(chatEnabled()).toBe(true);
  expect((await command('status')).stdout).toContain('environment');
  expect((await command('on')).code).not.toBe(0);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT',undefined);
  expect(chatEnabled()).toBe(false);
}, 20_000);
