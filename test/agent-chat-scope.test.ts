import { agentId } from './fixtures/agent-id.mjs';
import '../src/harness/codex.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { writeV2Fixture } from './v2-fixture.js';
import { agentDir, defaultConfigPath, stateRoot } from '../src/paths.js';
import { binderKey } from '../src/agent-ours/state.js';
import {
  readMember,
  registerMember,
  unregisterMember,
  writeMember,
} from '../src/supervisor/catalog.js';
import { captureChatPopulation } from '../src/assistant-chat/population.js';
import {
  activateAgentChat,
  publicAgentChat,
  resolveAgentChat,
} from '../src/assistant-chat/agent-scope.js';
import { verifiedChatBinding } from '../src/assistant-chat/binding.js';

const daemon = '11111111-1111-1111-1111-111111111111';
let home: string;
const name = 'Analyst';
const cid = agentId(name) + '@' + 'a'.repeat(64);
const record = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const configure = (...names: string[]) =>
  writeV2Fixture(defaultConfigPath(), {
    defaults: { harness: 'codex', session: 'acp' },
    roles: Object.fromEntries(names.map((id) => [id, {}])),
  });
const register = async (id = name) =>
  (await registerMember({ name: id, kind: 'permanent', dir: agentDir(id) })).member;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-chat-scope-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', undefined);
  vi.stubEnv('OURS_CONFIG', join(home, 'profile'));
  record(join(home, 'profile'), {
    serverUrl: 'http://127.0.0.1:1',
    endpoint: 'http://127.0.0.1:1/daemon',
    expectedInstanceId: daemon,
    credentialPath: join(home, 'token'),
  });
  configure('Assistant', 'Existing');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});

async function ready(id = name, address = cid, generation = 1, instance: string = randomUUID()) {
  const member = { ...(await register(id)), generation: randomUUID() };
  writeMember(member);
  const dir = member.dir,
    bridge = join(dir, '.ours-bridge');
  mkdirSync(bridge, { recursive: true });
  const vault = join(stateRoot(), 'private-ours', binderKey(daemon, id));
  mkdirSync(vault, { recursive: true });
  record(join(vault, 'instance.json'), { instance, role: id, temporary: false });
  const pin = { daemon, name: id, cid: address };
  record(join(vault, 'identity-pin.json'), pin);
  const state = {
    ...pin,
    version: 1,
    instance,
    generation,
    revision: 1,
    lifetime: 'permanent',
    action: randomUUID(),
    phase: 'READY',
  };
  record(join(vault, 'state.json'), state);
  const runtime = {
    role: id,
    cid: address,
    dir,
    generation,
    capability: 'f'.repeat(64),
    task: false,
  };
  const descriptor = join(bridge, 'descriptor.json');
  record(descriptor, { ...runtime, identity: id });
  return { member, runtime, descriptor, vault, state };
}
const add = () => {
  captureChatPopulation();
  configure('Assistant', 'Existing', name);
};
const resolve = () => resolveAgentChat(name);

it('preserves registered and configured agents during an interrupted upgrade and never reclassifies them', async () => {
  await register('Existing');
  captureChatPopulation();
  add();
  await register();
  captureChatPopulation();
  expect(resolveAgentChat('Existing').mode).toBe('legacy');
  expect(resolve().mode).toBe('pending');
  expect(await register()).toEqual(readMember('permanent-' + name));
  const { member, runtime } = await ready();
  activateAgentChat(runtime, member);
  const first = resolve();
  expect(first).toMatchObject({ mode: 'personal', binding: { roleId: name, cid, generation: 1 } });
  expect(verifiedChatBinding(runtime)).toBeUndefined();
  activateAgentChat(runtime, member);
  expect(resolve()).toEqual(first);
  const view = JSON.stringify(publicAgentChat(first));
  expect(view).toContain('personal');
  for (const secret of [home, cid, runtime.capability, daemon]) expect(view).not.toContain(secret);
});

it('keeps an ambiguous first registration in legacy and protects an unbound new agent', async () => {
  await register('Existing');
  expect(resolveAgentChat('Existing').mode).toBe('legacy');
  add();
  await register();
  expect(resolve().mode).toBe('pending');
  expect(await register()).toMatchObject({ kind: 'permanent' });
  expect(resolve().mode).toBe('pending');
});

it('preserves the scope over a restart but fences stale runtimes, replaced identities and same-name successors', async () => {
  add();
  const first = await ready();
  activateAgentChat(first.runtime, first.member);
  const original = resolve().binding!;
  const restart = await ready(name, cid, 2, first.state.instance);
  activateAgentChat(restart.runtime, restart.member);
  expect(resolve().binding).toEqual({ ...original, generation: 2 });
  expect(() => activateAgentChat(first.runtime, first.member)).toThrow();
  const replacement = await ready(name, agentId(name) + '@' + 'b'.repeat(64), 3, first.state.instance);
  expect(resolve().binding).toBeUndefined();
  activateAgentChat(replacement.runtime, replacement.member);
  const changed = resolve().binding!;
  expect(changed.scope).not.toBe(original.scope);
  writeMember({ ...replacement.member, generation: undefined });
  await unregisterMember(replacement.member.key);
  expect(resolve().binding).toBeUndefined();
  const successor = await ready(name, replacement.runtime.cid);
  expect(resolve().mode).toBe('pending');
  activateAgentChat(successor.runtime, successor.member);
  expect(resolve().binding!.scope).not.toBe(changed.scope);
  expect(resolve().binding!.instance).not.toBe(changed.instance);
});

it.each([
  'pin',
  'journal',
  'instance',
  'capability',
  'generation',
  'room',
  'retiring',
  'temporary',
  'task-owned',
  'config',
])('rejects stale %s evidence', async (issue) => {
  add();
  const { runtime, member, vault, descriptor, state } = await ready();
  activateAgentChat(runtime, member);
  expect(resolve().mode).toBe('personal');
  if (issue === 'task-owned')
    record(join(member.dir, '.temp-supervisor.json'), { taskOwner: { taskId: 'mission' } });
  if (issue === 'pin') rmSync(join(vault, 'identity-pin.json'));
  if (issue === 'journal') record(join(vault, 'state.json'), { ...state, phase: 'RELEASED' });
  if (issue === 'instance')
    record(join(vault, 'instance.json'), { instance: randomUUID(), role: name, temporary: false });
  if (issue === 'capability')
    record(descriptor, { ...runtime, identity: name, capability: 'e'.repeat(64) });
  if (issue === 'generation') record(descriptor, { ...runtime, identity: name, generation: 99 });
  if (issue === 'room') record(join(vault, 'state.json'), { ...state, room: { id: 'room' } });
  if (issue === 'retiring') writeMember({ ...member, retiring: true });
  if (issue === 'temporary') record(join(vault, 'state.json'), { ...state, lifetime: 'temporary' });
  if (issue === 'config') rmSync(join(home, 'fleet', 'agents', name + '.yaml'));
  expect(resolve().binding).toBeUndefined();
  expect(resolve().mode).not.toBe('legacy');
  expect(() => activateAgentChat(runtime, member)).toThrow();
});

it('does not enroll unmanaged names, tasks, templates or external runtimes', async () => {
  add();
  for (const role of ['Developer', '../Other', 'Native', name])
    expect(resolveAgentChat(role).binding).toBeUndefined();
  await registerMember({ name, kind: 'temporary', dir: agentDir(name, true) });
  expect(resolve().mode).toBe('unavailable');
  const { member, runtime } = await ready();
  for (const delta of [
    { task: true },
    { role: 'Other' },
    { dir: agentDir(name, true) },
    { capability: 'wrong' },
  ]) {
    expect(() => activateAgentChat({ ...runtime, ...delta }, member)).toThrow();
  }
  expect(resolve().mode).toBe('pending');
});

it('retains the original Assistant scope and explicit preference without replacing the file', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  const assistant = 'Assistant',
    address = agentId(assistant) + '@' + 'c'.repeat(64);
  const { runtime, member } = await ready(assistant, address);
  const file = join(member.dir, '.personal-chat.json');
  const scope = 'ap_' + randomUUID();
  record(file, { scope, cid: address, since: 12 });
  const bytes = readFileSync(file);
  activateAgentChat(runtime, member);
  expect(resolveAgentChat(assistant)).toMatchObject({ mode: 'personal', binding: { scope } });
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', 'pause');
  expect(resolveAgentChat(assistant).mode).toBe('paused');
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', 'legacy');
  expect(resolveAgentChat(assistant).mode).toBe('legacy');
  expect(readFileSync(file)).toEqual(bytes);
});

it('keeps stopped history available from retained proof, with no live bridge or ability to publish', async () => {
  add();
  const { member, runtime, state, vault, descriptor } = await ready();
  activateAgentChat(runtime, member);
  const scope = resolve().binding;
  writeMember({ ...member, desired: 'stopped', generation: undefined });
  record(join(vault, 'state.json'), { ...state, phase: 'RECOVERING' });
  rmSync(descriptor);
  expect(resolve().binding).toEqual(scope);
  expect(() => activateAgentChat(runtime, member)).toThrow();
});

it('preserves paused Assistant startup before the first activation', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', 'pause');
  const { member, runtime } = await ready('Assistant', agentId('Assistant') + '@' + 'a'.repeat(64));
  activateAgentChat(runtime, member);
  expect(resolveAgentChat('Assistant').binding).toBeUndefined();
});

it('never gives a same-CID replacement Assistant a retired personal scope', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  const address = agentId('Assistant') + '@' + 'b'.repeat(64);
  const first = await ready('Assistant', address);
  activateAgentChat(first.runtime, first.member);
  const initial = resolveAgentChat('Assistant').binding!;
  writeMember({ ...first.member, generation: undefined });
  await unregisterMember(first.member.key);
  const next = await ready('Assistant', address);
  activateAgentChat(next.runtime, next.member);
  const replacement = resolveAgentChat('Assistant').binding!;
  expect(replacement.scope).not.toBe(initial.scope);
});

it('keeps the existing choice across registration rollback', async () => {
  captureChatPopulation();
  const first = await register('Existing');
  await unregisterMember(first.key);
  expect((await register('Existing')).personalScope).toBeUndefined();
  expect(resolveAgentChat('Existing').mode).toBe('legacy');
});
it('recognizes the first agent added to a manifest without an agents directory', async () => {
  rmSync(join(home, 'fleet', 'agents'), { recursive: true });
  captureChatPopulation();
  configure(name);
  captureChatPopulation();
  expect((await register()).personalScope).toMatch(/^ap_/);
});
it('survives a broken population snapshot without enabling any newly discovered role', async () => {
  captureChatPopulation();
  const dir = join(stateRoot(), 'supervisor', 'chat-population');
  const file = join(
    dir,
    readdirSync(dir).find((n) => n.endsWith('.json'))!,
  );
  writeFileSync(file, '{');
  expect(() => captureChatPopulation()).not.toThrow();
  configure('Existing', name);
  const discovered = await register();
  expect(discovered.personalScope).toBeUndefined();
  expect(discovered.chatEnrollmentUnknown).toBe(true);
  expect(resolve().mode).toBe('pending');
});

it('defers the migration boundary until a legacy manifest can be read',async()=>{
 writeFileSync(defaultConfigPath(),'roles:\n  Analyst: {}\n');
 captureChatPopulation();
 configure(name);
 captureChatPopulation();
 expect((await register()).personalScope).toBeUndefined();
 expect(resolve().mode).toBe('legacy');
});
it('requires a new managed worker after enabling an existing agent and keeps paused history separate', async()=>{
 const {agentChatSettings,changeChatSettings}=await import('../src/assistant-chat/agent-scope.js');
 const {privateTranscriptBlocked}=await import('../src/assistant-chat/binding.js');
 captureChatPopulation();
 const id='Existing', address=agentId(id)+'@'+'a'.repeat(64);
 const first=await ready(id,address);
 activateAgentChat(first.runtime,first.member);
 const initial=agentChatSettings(id);
 expect(initial.mode).toBe('legacy');
 expect(privateTranscriptBlocked(id)).toBe(false);
 const start={instance:initial.instance,revision:initial.revision,action:'enable',acknowledgeRestart:true};
 expect(changeChatSettings(id,start).mode).toBe('pending');
 expect(()=>changeChatSettings(id,start)).toThrow();
 expect(privateTranscriptBlocked(id)).toBe(true);
 activateAgentChat(first.runtime,first.member);
 expect(resolveAgentChat(id).mode).toBe('pending');
 const resumed=await ready(id,address,2,first.state.instance);
 activateAgentChat(resumed.runtime,resumed.member);
 const active=agentChatSettings(id);
 expect(active.mode).toBe('personal');
 const paused=changeChatSettings(id,{...active,action:'pause'});
 expect(paused.mode).toBe('paused');
 expect(privateTranscriptBlocked(id)).toBe(true);
 expect(changeChatSettings(id,{...paused,action:'resume'})).toMatchObject({mode:'personal',scope:active.scope});
});
it('quarantines damaged proofs only on an explicit versioned Owner recovery',async()=>{
 const {agentChatSettings,changeChatSettings}=await import('../src/assistant-chat/agent-scope.js');
 add();
 const first=await ready();
 activateAgentChat(first.runtime,first.member);
 const original=resolve().binding!;
 const dir=join(stateRoot(),'assistant-chat','agents');
 const path=join(dir,first.member.incarnation+'.json');
 writeFileSync(path,'{private-corruption');
 const damaged=agentChatSettings(name);
 expect(damaged.mode).toBe('unavailable');
 expect(damaged.recoveryAvailable).toBe(true);
 expect(()=>changeChatSettings(name,{...damaged,action:'recover'})).toThrow();
 expect(readFileSync(path,'utf8')).toBe('{private-corruption');
 const restored=changeChatSettings(name,{...damaged,action:'recover',confirmNewHistory:true,acknowledgeRestart:true});
 expect(restored.mode).toBe('pending');
 const second=await ready(name,cid,2,first.state.instance);
 activateAgentChat(second.runtime,second.member);
 expect(resolve().binding!.scope).not.toEqual(original.scope);
 expect(readdirSync(dir).some(f=>f.includes('quarantine'))).toBe(true);
});

it.each(['pin','profile','yaml','mode','proof'])('keeps explicit versioned Owner recovery accessible without %s',async broken=>{
 const {agentChatSettings,changeChatSettings}=await import('../src/assistant-chat/agent-scope.js');
 const {privateTranscriptBlocked}=await import('../src/assistant-chat/binding.js');
 const {agentProofPath}=await import('../src/assistant-chat/agent-policy.js');
 add();
 const first=await ready();
 activateAgentChat(first.runtime,first.member);
 const proof=agentProofPath(first.member);
 const paths={pin:join(first.vault,'identity-pin.json'),profile:join(home,'profile'),yaml:join(home,'fleet','agents',name+'.yaml'),mode:proof+'.mode',proof};
 const file=paths[broken as keyof typeof paths];
 writeFileSync(file,'{broken');
 const original=agentChatSettings(name);
 expect(privateTranscriptBlocked(name)).toBe(true);
 expect(()=>changeChatSettings(name,{...original,action:'legacy'})).toThrow();
 if(broken==='mode'){
  writeFileSync(file,'{modified');
  expect(()=>changeChatSettings(name,{...original,action:'legacy',confirmPrivateTranscript:true})).toThrow();
 }
 const request={...agentChatSettings(name),action:'legacy',confirmPrivateTranscript:true};
 const after=changeChatSettings(name,request);
 expect(after.mode).toBe('legacy');
 expect(privateTranscriptBlocked(name)).toBe(false);
 expect(()=>changeChatSettings(name,request)).toThrow();
 expect(()=>changeChatSettings(name,{...after,action:'enable',acknowledgeRestart:true})).not.toThrow();
 expect(privateTranscriptBlocked(name)).toBe(true);
});
it('does not silently expose the log of a previously opted-in role after re-registration',async()=>{
 const {agentChatSettings,changeChatSettings}=await import('../src/assistant-chat/agent-scope.js');
 const {privateTranscriptBlocked}=await import('../src/assistant-chat/binding.js');
 captureChatPopulation();
 const id='Existing',first=await register(id);
 changeChatSettings(id,{...agentChatSettings(id),action:'enable'});
 await unregisterMember(first.key);
 const next=await register(id);
 expect(next.incarnation).not.toBe(first.incarnation);
 expect(privateTranscriptBlocked(id)).toBe(true);
});

it('loads each configuration once per directory projection and rechecks on the next projection',async()=>{
 const config=await import('../src/config.js');
 const {withChatModes}=await import('../src/web/agent-chat-privacy.js');
 captureChatPopulation();configure('Analyst','Writer');
 await register('Analyst');await register('Writer');
 const spy=vi.spyOn(config,'loadConfig');
 try{
  const rows=['Analyst','Writer'].map(id=>({role:{id}}));
  expect(withChatModes(rows)).toMatchObject([{agentChat:{mode:'pending'}},{agentChat:{mode:'pending'}}]);
  expect(spy).toHaveBeenCalledOnce();
  withChatModes(rows);
  expect(spy).toHaveBeenCalledTimes(2);
 }finally{spy.mockRestore()}
});

it.each(['missing','cycle','other principal','wrong daemon','not released','temporary','wrong role'])('fails closed at a %s predecessor',async (issue)=>{
  add();
  const first=await ready();
  activateAgentChat(first.runtime,first.member);
  const scope=resolve().binding!.scope;
  const second=await ready();
  const prev=first.state.instance;
  const dir=join(first.vault,'retired-'+prev);
  mkdirSync(dir);
  record(join(dir,'state.json'),{...first.state,phase:issue==='not released'?'SERVING':'RELEASED',
    cid:issue==='other principal'?agentId(name)+'@'+'b'.repeat(64):cid,daemon:issue==='wrong daemon'?randomUUID():daemon});
  if(issue!=='missing')record(join(dir,'instance.json'),{role:issue==='wrong role'?'Reader':name,temporary:issue==='temporary',instance:prev});
  record(join(second.vault,'instance.json'),{role:name,temporary:false,instance:second.state.instance,
    predecessor:issue==='cycle'?second.state.instance:prev});
  activateAgentChat(second.runtime,second.member);
  expect(resolve().binding?.scope).not.toBe(scope);
});
