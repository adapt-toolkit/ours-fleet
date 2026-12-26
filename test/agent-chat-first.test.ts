import { it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { provision } from './agent-chat-fixture.js';
import { captureChatPopulation } from '../src/assistant-chat/population.js';
import { applyRole } from '../src/ops.js';
import { loadConfig } from '../src/config.js';
import { defaultConfigPath, stateRoot } from '../src/paths.js';
import { writeV2Fixture } from './v2-fixture.js';
import { resolveAgentChat, verifiedAgentBinding } from '../src/assistant-chat/agent-scope.js';
import { registerChatTools } from '../src/assistant-chat/tools.js';
import { openChat } from '../src/assistant-chat/store.js';
import { queueOwner, drainOwner } from '../src/assistant-chat/delivery.js';
import { batchContentBlocks } from '../src/session/acp.js';
import { nativeBatchAdditionalContext } from '../src/session/codex-app-server.js';

it('writes publication rules before an identity or personal bridge exists, only for the new permanent role', () => {
  captureChatPopulation();
  const path = defaultConfigPath();
  writeV2Fixture(path, {
    defaults: { harness: 'codex', session: 'acp' },
    roles: { Existing: {}, NewAgent: {} },
  });
  const config = loadConfig(path);
  for (const [name, temp, wanted] of [
    ['NewAgent', false, true],
    ['Existing', false, false],
    ['NewAgent', true, false],
  ] as const) {
    const dir = applyRole(
      config.roles.find((r) => r.name === name)!,
      { configPath: path, temp },
    );
    const text = readFileSync(join(dir, 'briefing.md'), 'utf8');
    expect(text.includes('fleet_assistant_publish')).toBe(wanted);
    expect(text.includes('console tasks use the console response')).toBe(!wanted);
  }
});
it('marks personal routing in each backend without rewriting Owner input or changing ordinary prompts', () => {
  const text = 'Hello';
  const ordinary = { text, origin: { kind: 'owner-admin-console' as const, commandId: 'browser' } };
  const owner = {
    text,
    origin: { ...ordinary.origin, commandId: 'assistant:ap1_' + 'a'.repeat(32) },
  };
  for (const render of [batchContentBlocks, nativeBatchAdditionalContext]) {
    expect(JSON.stringify(render([ordinary]))).not.toContain('fleet_assistant_publish');
    for (const rows of [[owner], [ordinary, owner]]) {
      expect(JSON.stringify(render(rows)).match(/fleet_assistant_publish/g)).toHaveLength(1);
      expect(rows.every((r) => r.text === text)).toBe(true);
    }
  }
});
it.each([false, true])(
  'publishes over MCP with a real agent fence and recovers at most once (missed=%s)',
  async (missed) => {
    const { first } = await provision();
    const b = resolveAgentChat(first.runtime.role).binding!;
    const s = openChat(stateRoot());
    const mcp = new McpServer({ name: 'ours', version: '1' });
    const client = new Client({ name: 'test', version: '1' });
    const [a, z] = InMemoryTransport.createLinkedPair();
    let prompt = 'first';
    const runtime = { ...first.runtime, promptIds: () => [prompt] };
    registerChatTools(
      mcp,
      () => verifiedAgentBinding(runtime),
      async () => () => {},
      async () => {
        throw Error('not used');
      },
    );
    await mcp.connect(a);
    await client.connect(z);
    try {
      expect(
        (await client.listTools()).tools.some((t) => t.name === 'fleet_assistant_publish'),
      ).toBe(true);
      const owner = queueOwner(s, b, { key: 'ask', text: 'Hi' });
      const send = (key: string) =>
        client.callTool({
          name: 'fleet_assistant_publish',
          arguments: { request_key: key, text: 'Hello' },
        });
      const key = missed ? 'recover:' + owner.message_id : 'first-answer';
      const remind = vi.fn(async (text: string, eligible: () => boolean) => {
        expect(eligible()).toBe(true);
        expect(text).toContain(key);
        prompt = 'reminder';
        expect((await send(key)).isError).toBeFalsy();
        expect(eligible()).toBe(false);
      });
      let done = false;
      const port = {
        generation: () => 'g',
        lookup: () => (done ? { promptId: 'first', delivery: 'completed' } : undefined),
        submit: async () => ({ promptId: 'first' }),
        remind,
      };
      await drainOwner(s, b, port);
      if (!missed) expect((await send(key)).isError).toBeFalsy();
      done = true;
      await drainOwner(s, b, port);
      await drainOwner(s, b, port);
      expect(remind).toHaveBeenCalledTimes(missed ? 1 : 0);
      expect((await send(key)).isError).toBeFalsy();
      expect(s.pending(b.scope, 'push')).toHaveLength(1);
      expect(s.page(b.scope, {}).items).toMatchObject([
        { delivery: 'completed' },
        { side: 'assistant', text: 'Hello' },
      ]);
    } finally {
      await client.close();
      await mcp.close();
      s.close();
    }
  },
);

import { buildProvenance } from '../src/creation.js';
import { randomUUID } from 'node:crypto';
import { pendingGreeting } from '../src/assistant-chat/welcome.js';
import { publish } from '../src/assistant-chat/tools.js';
import { managedStartupPrompt } from '../src/startup-prompt.js';

it.each([false, true])(
  'reserves one agent introduction per creation and yields to the Owner (ownerFirst=%s)',
  async (ownerFirst) => {
    const { first, ready } = await provision();
    const b = verifiedAgentBinding(first.runtime)!;
    const creation = buildProvenance({
      role: first.runtime.role,
      lifetime: 'permanent',
      fleetVersion: 'test',
      settings: {},
    });
    expect(pendingGreeting(b, creation)).toBeUndefined();
    creation.greetingId = randomUUID();
    expect(pendingGreeting(b, { ...creation, lifetime: 'temporary' })).toBeUndefined();
    expect(pendingGreeting(b, { ...creation, role: 'Assistant' })).toBeUndefined();
    const key = pendingGreeting(b, creation)!;
    expect(key).toBe('hello:' + creation.greetingId);
    expect(
      managedStartupPrompt(first.runtime.dir, 'fresh', false, { name: first.runtime.role, key }),
    ).toContain(key);
    expect(managedStartupPrompt(first.runtime.dir, 'resume')).not.toContain(key);
    const bound = { ...b, runtime: { ...b.runtime, greetingKey: key } };
    const s = openChat(stateRoot());
    try {
      const send = () => publish(bound, { request_key: 'model-choice', text: 'Hi, I am Analyst.' });
      if (ownerFirst) {
        queueOwner(s, b, { key: 'ask', text: 'Hi' });
        expect(send).toThrow('conversation_started');
        expect(s.pending(b.scope, 'push')).toHaveLength(0);
      } else {
        expect(send()).toEqual(send());
        expect(s.pending(b.scope, 'push')).toHaveLength(1);
      }
      expect(s.page(b.scope, {}).items).toHaveLength(1);
      expect(pendingGreeting(b, creation)).toBeUndefined();
      const next = await ready('Analyst', first.runtime.cid, 2, first.state.instance);
      const { activateAgentChat } = await import('../src/assistant-chat/agent-scope.js');
      activateAgentChat(next.runtime, next.member);
      expect(pendingGreeting(verifiedAgentBinding(next.runtime)!, creation)).toBeUndefined();
    } finally {
      s.close();
    }
  },
);
