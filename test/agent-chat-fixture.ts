import { agentId } from './fixtures/agent-id.mjs';
import '../src/harness/codex.js';
import { afterEach, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { writeV2Fixture } from './v2-fixture.js';
import { agentDir, defaultConfigPath, stateRoot } from '../src/paths.js';
import { binderKey } from '../src/agent-ours/state.js';
import { registerMember, writeMember } from '../src/supervisor/catalog.js';
import { captureChatPopulation } from '../src/assistant-chat/population.js';
import { activateAgentChat } from '../src/assistant-chat/agent-scope.js';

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

export async function provision() {
  captureChatPopulation();
  configure('Assistant', 'Existing', name, 'Reader');
  const first = await ready(),
    second = await ready('Reader', agentId('Reader') + '@' + 'b'.repeat(64));
  for (const { runtime, member } of [first, second]) activateAgentChat(runtime, member);
  return { home, first, second, ready };
}
