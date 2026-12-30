import { agentId } from './fixtures/agent-id.mjs';
import { it, expect, vi } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import {
  activateAgentChat,
  agentChatSettings,
  changeChatSettings,
  resolveAgentChat,
  verifiedAgentBinding,
} from '../src/assistant-chat/agent-scope.js';
import { publish } from '../src/assistant-chat/tools.js';
import { openChat } from '../src/assistant-chat/store.js';
import { queueOwner, drainOwner } from '../src/assistant-chat/delivery.js';
import { stateRoot } from '../src/paths.js';

it('publishes only from the active worker, rejects forged credentials and stale generation after a restart', async () => {
  const { first, second, ready } = await provision();
  const binding = verifiedAgentBinding(first.runtime)!;
  expect(binding).toBeTruthy();
  expect(verifiedAgentBinding({ ...first.runtime, task: true })).toBeUndefined();
  expect(verifiedAgentBinding({ ...first.runtime, capability: 'wrong' })).toBeUndefined();
  expect(verifiedAgentBinding({ ...first.runtime, role: 'Reader' })).toBeUndefined();
  const answer = { request_key: 'received', text: 'I will check' };
  const result = publish(binding, answer);
  expect(publish(binding, answer)).toEqual(result);
  expect(() => publish(binding, { ...answer, text: 'Different' })).toThrow('idempotency_conflict');
  const next = await ready('Analyst', first.runtime.cid, 2, first.state.instance);
  activateAgentChat(next.runtime, next.member);
  expect(() => publish(binding, { ...answer, request_key: 'old' })).toThrow();
  expect(verifiedAgentBinding(first.runtime)).toBeUndefined();
  const updated = verifiedAgentBinding(next.runtime)!;
  expect(updated.scope).toBe(binding.scope);
  expect(publish(updated, answer)).toEqual(result);
  const s = openChat(stateRoot());
  try {
    expect(s.page(binding.scope, {}).items).toHaveLength(1);
    expect(s.page(verifiedAgentBinding(second.runtime)!.scope, {}).items).toEqual([]);
    expect(
      JSON.parse(
        String(s.db.prepare('select payload from jobs where scope=?').get(binding.scope)?.payload),
      ).target.agentId,
    ).toBe('Analyst');
  } finally {
    s.close();
  }
});

it('retains the owner queue on pause, isolates the recipient and records a silent completion after a lost response', async () => {
  const { first } = await provision();
  const role = first.runtime.role;
  const initial = resolveAgentChat(role).binding!;
  const s = openChat(stateRoot());
  try {
    const owner = queueOwner(s, initial, { key: 'ask', text: 'Hello' });
    let progress: { promptId: string; delivery: string } | undefined;
    const submit = vi.fn(async () => {
      progress = { promptId: 'turn', delivery: 'accepted' };
      throw Error('response lost');
    });
    const port = { generation: () => 'active', lookup: () => progress, submit };
    changeChatSettings(role, { ...agentChatSettings(role), action: 'pause' });
    await drainOwner(s, initial, port);
    expect(submit).not.toHaveBeenCalled();
    changeChatSettings(role, { ...agentChatSettings(role), action: 'resume' });
    await drainOwner(s, { ...initial, cid: agentId('Reader') + '@' + 'b'.repeat(64) }, port);
    expect(submit).not.toHaveBeenCalled();
    await drainOwner(s, initial, port);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedIdentityCid: first.runtime.cid,
        commandId: 'assistant:' + owner.message_id,
      }),
    );
    progress = { promptId: 'turn', delivery: 'completed' };
    await drainOwner(s, initial, port);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(s.page(initial.scope, {}).items).toMatchObject([{ delivery: 'silent' }]);
    expect(s.db.prepare('select * from jobs where scope=?').all(initial.scope)).toHaveLength(0);
  } finally {
    s.close();
  }
});

it('publishes the agent’s explicit question only to its own conversation', async () => {
  const { first, second } = await provision();
  const { publishStatus } = await import('../src/statuses/status-store.js');
  const personal = verifiedAgentBinding(first.runtime)!;
  const author = { identityCid: personal.cid, role: 'Analyst', personal };
  const question = {
    kind: 'question',
    title: 'Which document?',
    body: 'Choose the source',
    request_key: 'doc',
    interaction: { mode: 'text' },
  };
  expect(() => publishStatus({ ...author, role: 'Reader' }, question)).toThrow();
  const status = publishStatus(author, question).status;
  expect(status.personal?.scope).toEqual(personal.scope);
  expect(status.personal?.push.title).toEqual('Analyst');
  const store = openChat(stateRoot());
  try {
    expect(store.page(personal.scope, {}).items).toMatchObject([{ statusId: status.status_id }]);
    expect(store.page(verifiedAgentBinding(second.runtime)!.scope, {}).items).toEqual([]);
  } finally {
    store.close();
  }
});
it('reminds the agent on startup and resume to acknowledge once, send no timed updates and deliver the outcome once with runtime mission tools', async () => {
  const { first } = await provision();
  const { managedStartupPrompt } = await import('../src/startup-prompt.js');
  for (const mode of ['fresh', 'resume'] as const) {
    const startup = managedStartupPrompt(first.runtime.dir, mode);
    expect(startup).toContain('fleet_assistant_publish');
    expect(startup).toMatch(/immediately.*first step/i);
    expect(startup).not.toMatch(/about a minute|regularly thereafter/i);
    expect(startup).toContain('Send no timed or periodic');
    expect(startup).toContain('Deliver the outcome once');
    expect(startup).toContain('fleet_assistant_task');
  }
});

it('discards bytes when the worker is replaced in the middle of a file read', async () => {
  const { first, ready } = await provision();
  const { stageFromBridge } = await import('../src/assistant-chat/files.js');
  const original = verifiedAgentBinding(first.runtime)!;
  let finish!: () => void;
  const close = vi.fn(async () => {});
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from('a'));
      finish = () => {
        controller.enqueue(Buffer.from('b'));
        controller.close();
      };
    },
  });
  const pending = stageFromBridge(
    original,
    { path: 'hello.txt' },
    async () => ({ path: '/tmp/hello.txt', body, size: 2, close }),
    [],
  );
  const next = await ready('Analyst', first.runtime.cid, 2, first.state.instance);
  activateAgentChat(next.runtime, next.member);
  finish();
  await expect(pending).rejects.toThrow('forbidden');
  expect(close).toHaveBeenCalledOnce();
  const s = openChat(stateRoot());
  try {
    expect(s.db.prepare('select * from files').all()).toHaveLength(0);
  } finally {
    s.close();
  }
});
it('hands a saved request to the new worker once, even if the old worker is still draining', async () => {
  const { first, ready } = await provision();
  const old = resolveAgentChat(first.runtime.role).binding!;
  const store = openChat(stateRoot());
  try {
    queueOwner(store, old, { text: 'Check', key: 'one' });
    const next = await ready('Analyst', first.runtime.cid, 2, first.state.instance);
    const submit = vi.fn(async () => ({ promptId: 'turn' }));
    const port = { generation: () => 'active', lookup: () => undefined, submit };
    await drainOwner(store, old, port);
    expect(submit).not.toHaveBeenCalled();
    activateAgentChat(next.runtime, next.member);
    await drainOwner(store, old, port);
    expect(submit).not.toHaveBeenCalled();
    const updated = resolveAgentChat('Analyst').binding!;
    await drainOwner(store, updated, port);
    await drainOwner(store, updated, port);
    expect(submit).toHaveBeenCalledOnce();
    expect(store.page(old.scope, {}).items).toMatchObject([{ delivery: 'unknown' }]);
  } finally {
    store.close();
  }
});

it('keeps the stopped agent history readable and queued without admitting to its retiring worker', async () => {
  const { first } = await provision();
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const old = resolveAgentChat('Analyst').binding!;
  writeFileSync(
    join(first.vault, 'state.json'),
    JSON.stringify({ ...first.state, phase: 'RECOVERING' }),
  );
  expect(resolveAgentChat('Analyst').binding?.scope).toEqual(old.scope);
  const store = openChat(stateRoot());
  try {
    queueOwner(store, old, { text: 'Check', key: 'one' });
    const submit = vi.fn(async () => ({ promptId: 'turn' }));
    await drainOwner(store, old, { generation: () => 'active', lookup: () => undefined, submit });
    expect(submit).not.toHaveBeenCalled();
    expect(store.page(old.scope, {}).items).toMatchObject([{ delivery: 'saved' }]);
  } finally {
    store.close();
  }
});

it('distinguishes a reply interrupted by a mode change from a genuinely silent turn', async () => {
  const { first } = await provision();
  const role = first.runtime.role;
  const initial = resolveAgentChat(role).binding!;
  const s = openChat(stateRoot());
  try {
    queueOwner(s, initial, { key: 'ask', text: 'Hello' });
    let progress: { promptId: string; delivery: string } | undefined;
    const port = {
      generation: () => 'active',
      lookup: () => progress,
      submit: async () => (progress = { promptId: 'turn', delivery: 'working' }),
    };
    await drainOwner(s, initial, port);
    const paused = changeChatSettings(role, { ...agentChatSettings(role), action: 'pause' });
    progress = { promptId: 'turn', delivery: 'completed' };
    await drainOwner(s, initial, port);
    changeChatSettings(role, { ...paused, action: 'resume' });
    await drainOwner(s, initial, port);
    expect(s.page(initial.scope, {}).items).toMatchObject([{ delivery: 'chat_closed' }]);
  } finally {
    s.close();
  }
});

import * as yaml from '../src/config-yaml.js';
import { defaultConfigPath } from '../src/paths.js';
import { writeFileSync, readFileSync } from 'node:fs';
it('reuses unchanged YAML for profile checks, still rejecting a changed or malformed file', async () => {
  const { first } = await provision();
  const parse = vi.spyOn(yaml, 'parseFleetDocument');
  try {
    const role = first.runtime.role;
    expect(resolveAgentChat(role).mode).toBe('personal');
    parse.mockClear();
    const start = performance.now();
    for (let i = 0; i < 20; i++) expect(resolveAgentChat(role).mode).toBe('personal');
    console.log('20 binding checks in ms', performance.now() - start);
    expect(parse).not.toHaveBeenCalled();
    const path = defaultConfigPath();
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, '['.repeat(original.length));
    expect(resolveAgentChat(role).mode).toBe('unavailable');
    writeFileSync(path, original);
    expect(resolveAgentChat(role).mode).toBe('personal');
  } finally {
    parse.mockRestore();
  }
});
