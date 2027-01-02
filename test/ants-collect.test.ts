import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { collect, type CollectExec } from '../src/ants/collect.js';
import { parseAntsConfig } from '../src/ants/config.js';
import { resolveAgentChat } from '../src/assistant-chat/agent-scope.js';
import { openChat } from '../src/assistant-chat/store.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { createTask } from '../src/rooms-tasks/task-state.js';

const ants = (text: string) => parseAntsConfig(`ants:\n  ${text}\n`).ants[0]!;

it('reads only the recipient\'s own chat, without credentials, and notices when something is new', async () => {
  await provision();
  const say = (agent: string, side: 'owner' | 'assistant', text: string) => {
    const chat = resolveAgentChat(agent);
    const store = openChat(stateRoot());
    try { store.commit(chat.binding!.scope, { key: `k${Math.random().toString(36).slice(2)}`, side, text } as never); } finally { store.close(); }
  };
  say('Analyst', 'owner', 'Can you send the summary tomorrow? password=hunter2secret');
  say('Analyst', 'assistant', 'I will do it tomorrow.');
  say('Reader', 'owner', 'private-to-reader');
  const ant = ants('memory: {recipient: Analyst}');
  const first = await collect(ant, { now: Date.now() });
  expect(first.text).toMatch(/OWNER: Can you send the summary tomorrow\? password=\[REDACTED\]\n.*AGENT: I will do it tomorrow\./);
  expect(first.text).not.toContain('private-to-reader');
  expect((await collect(ant, { now: Date.now() })).digest).toBe(first.digest);
  say('Reader', 'owner', 'still not ours');
  expect((await collect(ant, { now: Date.now() })).digest).toBe(first.digest);
  say('Analyst', 'owner', 'Any news?');
  expect((await collect(ant, { now: Date.now() })).digest).not.toBe(first.digest);
  expect((await collect(ants('memory: {recipient: Existing}'), { now: Date.now() })).text).toContain('(not available)');
});

it('reports the health of the host from scripts, and changes its verdict only when something changed', async () => {
  await provision();
  const task = createTask({ title: 'Fix the importer', origin: { type: 'cli' } });
  mkdirSync(agentDir('Reader'), { recursive: true });
  writeFileSync(join(agentDir('Reader'), 'supervisor.log'), 'all good\nmail delivery failed after 31 ms\nmail delivery failed after 77 ms\n');
  let conclusion = 'success';
  const calls: string[][] = [];
  const exec: CollectExec = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'gh') return { code: 0, stdout: JSON.stringify([
      { name: 'CI', headBranch: 'main', status: 'completed', conclusion, createdAt: new Date().toISOString(), url: 'https://example.test/2' },
      { name: 'CI', headBranch: 'main', status: 'completed', conclusion: 'failure', createdAt: new Date().toISOString(), url: 'https://example.test/1' }]) };
    return { code: 0, stdout: args.includes('--user') ? 'sync.service loaded failed failed Sync\n' : '' };
  };
  const ant = ants('health: {repositories: [acme/app]}');
  const now = Date.now();
  const first = await collect(ant, { now, exec });
  expect(first.text).toContain(`${task.key ?? task.task_id} [${task.state}] Fix the importer`);
  expect(first.text).toContain('2x Reader: mail delivery failed after 77 ms');
  expect(first.text).toContain('CI on main: success');
  expect(first.text).not.toContain('CI on main: failure');
  if (process.platform === 'linux') expect(first.text).toContain('user: sync.service');
  expect((await collect(ant, { now: now + 60_000, exec })).digest).toBe(first.digest);
  conclusion = 'failure';
  expect((await collect(ant, { now, exec })).digest).not.toBe(first.digest);
  conclusion = 'success';
  expect((await collect(ant, { now: now + 2 * 86_400_000, exec })).digest).not.toBe(first.digest);
  expect(calls.every(([command, ...args]) => command === 'gh' ? args[0] === 'run' && args[1] === 'list' : args.includes('--failed'))).toBe(true);
});

it('keeps outside research off until interests are set', async () => {
  expect(await collect(ants('scout: {}'), { now: 0 })).toMatchObject({ missing: 'interests are not set' });
  expect((await collect(ants('scout: {interests: Rust}'), { now: 0 })).text).toContain('Rust');
});

it('gives up on slow commands together at the limit, and at once when it is stopped', async () => {
  await provision();
  const hang: CollectExec = (_command, _args, { signal }) => new Promise(resolve => { signal.addEventListener('abort', () => resolve({ stdout: '', code: 1 }), { once: true }); if (signal.aborted) resolve({ stdout: '', code: 1 }); });
  const ant = ants(`health: {repositories: [${Array.from({ length: 20 }, (_, i) => `acme/app${i}`).join(', ')}]}`);
  const started = Date.now();
  expect((await collect(ant, { now: started, exec: hang, timeoutMs: 200 })).text).toContain('cannot read CI');
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 100);
  await collect(ant, { now: started, exec: hang, signal: abort.signal });
  expect(Date.now() - started).toBeLessThan(3_000);
});
