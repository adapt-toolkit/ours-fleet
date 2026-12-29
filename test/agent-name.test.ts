import './agent-chat-fixture.js';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { agentId } from './fixtures/agent-id.mjs';
import { checkNewAgentName, currentAgentName, renamePersistentAgent, type NameAccess } from '../src/application/agent-name.js';
import { activateAgentChat, resolveAgentChat, verifiedAgentBinding } from '../src/assistant-chat/agent-scope.js';
import { publish } from '../src/assistant-chat/tools.js';
import { openChat } from '../src/assistant-chat/store.js';
import { stateRoot } from '../src/paths.js';
import { withChatModes } from '../src/web/agent-chat-privacy.js';

/** One daemon with its rule of unique names. */
function daemon(...names: string[]) {
  const used = new Set(names);
  const renameAgent = vi.fn(async ({ id, newName }: { id: string; newName: string }) => {
    if (used.has(newName)) throw Object.assign(Error('taken'), { code: 'NAME_TAKEN' });
    used.add(newName);
    return { id, name: newName, renamed: true };
  });
  const listIdentities = async () => [...used].map(name => ({ name, principal: 'default' }));
  const access: NameAccess = async (_member, work) => work({ renameAgent, listIdentities } as never);
  return { access, renameAgent };
}

it('renames any persistent agent by its ID and leaves its role, address, chat and worker alone', async () => {
  const { first, second, ready } = await provision();
  const assistant = await ready('Assistant', agentId('Assistant') + '@' + 'd'.repeat(64));
  activateAgentChat(assistant.runtime, assistant.member);
  const { access, renameAgent } = daemon('Analyst', 'Reader', 'Assistant');
  for (const [agent, name] of [[first, 'Brian'], [assistant, 'Мила 🌿']] as const) {
    const role = agent.runtime.role;
    const before = resolveAgentChat(role);
    const result = await renamePersistentAgent(role, `  ${name} `, () => {}, access);
    const id = agent.runtime.cid.split('@')[0]!.toLowerCase();
    expect(result).toMatchObject({ roleId: role, name });
    expect(renameAgent).toHaveBeenLastCalledWith({ id, newName: name });
    expect(resolveAgentChat(role)).toEqual(before);
    expect(currentAgentName(role)).toBe(name);
    expect(JSON.parse(readFileSync(agent.descriptor, 'utf8'))).toEqual({ ...JSON.parse(JSON.stringify(agent.runtime)), identity: role, name });
  }
  expect(withChatModes(['Assistant', 'Analyst', 'Reader'].map(id => ({ role: { id } }))).map((row: any) => row.agentName))
    .toEqual(['Мила 🌿', 'Brian', undefined]);
  // Another agent called like the old role gains nothing from the label.
  await renamePersistentAgent('Reader', 'Assistant 2', () => {}, access);
  expect(resolveAgentChat('Reader').binding!.roleId).toBe('Reader');
  expect(second.runtime.role).toBe('Reader');
});

it('explains names that cannot be used and changes nothing', async () => {
  const { first } = await provision();
  const { access, renameAgent } = daemon('Analyst', 'Reader');
  for (const bad of ['', '   ', 'a/b', 'a\nb', 'x'.repeat(65), 7])
    await expect(renamePersistentAgent('Analyst', bad, () => {}, access)).rejects.toMatchObject({ code: 'invalid_request' });
  expect(renameAgent).not.toHaveBeenCalled();
  await expect(renamePersistentAgent('Analyst', 'Reader', () => {}, access)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Reader') });
  await expect(renamePersistentAgent('Nobody', 'New', () => {}, access)).rejects.toMatchObject({ code: 'role_not_found' });
  await expect(renamePersistentAgent('Analyst', 'New', () => { throw Error('signed out'); }, access)).rejects.toThrow('signed out');
  expect(currentAgentName('Analyst')).toBeUndefined();
  expect(first.runtime.role).toBe('Analyst');
  await expect(checkNewAgentName('Reader', access)).rejects.toMatchObject({ code: 'conflict' });
  expect(await checkNewAgentName(' Brian ', access)).toBe('Brian');
  expect(await checkNewAgentName('Brian', async () => { throw Error('offline'); })).toBe('Brian');
});

it('titles a notification with the current name and still targets the role ID', async () => {
  const { first } = await provision();
  const binding = verifiedAgentBinding({ ...first.runtime, name: 'Brian' })!;
  publish(binding, { request_key: 'k', text: 'Done' });
  const s = openChat(stateRoot());
  try {
    expect(s.pending(binding.scope, 'push')[0]!.payload).toMatchObject({ title: 'Brian', target: { kind: 'agent', agentId: 'Analyst' } });
  } finally { s.close(); }
});
