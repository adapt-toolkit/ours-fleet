import { it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { provision } from './agent-chat-fixture.js';
import { verifiedAgentBinding } from '../src/assistant-chat/agent-scope.js';
import { registerChatTools } from '../src/assistant-chat/tools.js';
import { openChat } from '../src/assistant-chat/store.js';
import { stateRoot } from '../src/paths.js';
import { writeMember } from '../src/supervisor/catalog.js';
import { prepareManagedHarness, managedClaudeMeta } from '../src/agent-ours/harness.js';
import { makeCodexAdapter } from '../src/harness/codex.js';
import { makeClaudeCodeAdapter } from '../src/harness/claude-code.js';
import {
  managedCodexToolPolicy,
  rewriteCodexAppServerRequest,
} from '../src/harness/codex-app-server-proxy.js';

const name = 'fleet_agent_reply_text';
const claudeName = 'mcp__ours__' + name;
it('binds only the new personal agent and rejects extras over real MCP, including stale and forged scopes', async () => {
  const { first, second } = await provision();
  const b = verifiedAgentBinding(first.runtime)!;
  let binding: typeof b | undefined = b;
  const other = verifiedAgentBinding(second.runtime)!;
  const mcp = new McpServer({ name: 'ours', version: '1' });
  const client = new Client({ name: 'test', version: '1' });
  const [a, z] = InMemoryTransport.createLinkedPair();
  registerChatTools(
    mcp,
    () => binding,
    async () => () => {},
    async () => {
      throw Error('never stage');
    },
  );
  await mcp.connect(a);
  await client.connect(z);
  const store = openChat(stateRoot());
  const send = (extra: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: { request_key: 'reply', text: 'Hi', ...extra } });
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === name);
    expect(tool).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).not.toBe(true);
    for (const field of [
      'recipient',
      'chat',
      'status',
      'attachment_ids',
      'files',
      'reference',
      'message_id',
      'scope',
      '__extra',
    ])
      expect((await send({ [field]: [] })).isError).toBe(true);
    for (const text of ['   ', '🌙'.repeat(4097)])
      expect((await send({ text })).isError).toBe(true);
    expect(
      (
        await client.callTool({
          name: 'fleet_assistant_publish',
          arguments: { request_key: 'f', attachment_ids: ['unstaged'] },
        })
      ).isError,
    ).toBe(true);
    for (const bad of [
      undefined,
      { ...b, agentFence: undefined },
      { ...b, scope: other.scope },
      other,
      { ...b, runtime: { ...b.runtime, task: true } },
      { ...b, runtime: { ...b.runtime, role: 'Assistant' } },
    ]) {
      binding = bad;
      expect((await send()).isError).toBe(true);
    }
    expect(store.page(b.scope, {}).items).toHaveLength(0);
    expect(store.page(other.scope, {}).items).toHaveLength(0);
    binding = b;
    const receipt = await send();
    expect(receipt.isError).toBeFalsy();
    expect((await send()).content).toEqual(receipt.content);
    expect((await send({ text: 'different' })).isError).toBe(true);
    expect(store.pending(b.scope, 'push')).toHaveLength(1);
    writeMember({ ...first.member, desired: 'stopped' });
    expect((await send({ request_key: 'late' })).isError).toBe(true);
    expect(store.page(b.scope, {}).items).toHaveLength(1);
  } finally {
    store.close();
    await client.close();
    await mcp.close();
  }
});
it('does not enroll an existing personal agent on a later launch', async () => {
  const { first } = await provision();
  const old = { ...first.member };
  delete old.personalText;
  writeMember(old);
  expect(verifiedAgentBinding(first.runtime)?.personalText).toBeUndefined();
});

function effective(
  harness: string,
  session: string,
  approval: string,
  eligible = true,
  harness_options = {},
  config = {},
) {
  const role: any = {
    name: 'Analyst',
    harness,
    session,
    permissions: { approval, filesystem: 'workspace' },
    harness_options,
  };
  const p = prepareManagedHarness(
    role,
    '/state',
    '/work',
    '/descriptor',
    { CODEX_CONFIG: JSON.stringify(config) },
    eligible,
  );
  const transport = vi.fn<any>();
  const adapter =
    harness === 'codex'
      ? makeCodexAdapter(undefined, transport, transport)
      : makeClaudeCodeAdapter(undefined, transport);
  adapter.agentSession!.start({
    role,
    prep: {},
    launch: { argv: [], env: p.env },
    managedOurs: p.ours,
  } as any);
  const options = transport.mock.calls[0][0];
  if (harness === 'claude-code') return options.sessionMeta.claudeCode.options.allowedTools ?? [];
  if (session === 'codex-app-server') return options.config.mcp_servers.ours.tools ?? {};
  const request = {
    method: 'thread/start',
    params: { config: { mcp_servers: { ours: { command: 'bridge' } } } },
  };
  return (
    JSON.parse(
      rewriteCodexAppServerRequest(
        JSON.stringify(request),
        'untrusted',
        'workspace-write',
        false,
        managedCodexToolPolicy(options.env),
      ),
    ).params.config.mcp_servers.ours.tools ?? {}
  );
}
for (const [harness, session] of [
  ['codex', 'acp'],
  ['codex', 'codex-app-server'],
  ['claude-code', 'acp'],
] as const) {
  it.each(['ask', 'allow', 'deny', 'auto'])(
    'limits ' + harness + ' ' + session + ' to the single text tool in %s',
    (approval) => {
      const base = effective(harness, session, approval, false);
      const granted = effective(harness, session, approval);
      expect(JSON.stringify(base)).not.toContain(name);
      expect(granted).toEqual(
        approval === 'deny'
          ? base
          : harness === 'codex'
            ? { ...base, [name]: { approval_mode: 'approve' } }
            : [...base, claudeName],
      );
    },
  );
}
it('keeps explicit Claude restrictions, grants and settings', () => {
  const base = {
    claudeCode: { options: { allowedTools: ['Read'], settings: { env: { keep: '1' } } } },
  };
  expect(managedClaudeMeta(base, true)).toMatchObject({
    claudeCode: {
      options: { allowedTools: ['Read', claudeName], settings: base.claudeCode.options.settings },
    },
  });
  for (const mode of ['plan', 'dontAsk'])
    expect(effective('claude-code', 'acp', 'ask', true, { permission_mode: mode })).toEqual([]);
  for (const options of [
    { disallowedTools: [claudeName] },
    { settings: { permissions: { ask: ['mcp__ours'] } } },
    { settings: { permissions: { deny: ['mcp__ours__*'] } } },
  ]) {
    const base = { claudeCode: { options: { ...options, allowedTools: ['Read'] } } };
    expect(managedClaudeMeta(base, true)).toMatchObject(base);
  }
});
it('preserves explicit Codex policy and tool options at both boundaries', () => {
  for (const restrictions of [
    { tools: { [name]: { approval_mode: 'prompt' } } },
    { disabled_tools: [name] },
    { enabled_tools: ['other'] },
    { enabled: false },
    { default_tools_approval_mode: 'prompt' },
  ]) {
    const ours = {
      ...restrictions,
      tools: { other: { output_token_limit: 123 }, ...restrictions.tools },
    };
    const config = { mcp_servers: { ours } };
    const native = effective('codex', 'codex-app-server', 'ask', true, {}, config);
    expect(native).toEqual(ours.tools);
    const frame = { method: 'thread/resume', params: { config } };
    expect(
      JSON.parse(
        rewriteCodexAppServerRequest(JSON.stringify(frame), 'untrusted', 'workspace-write', false, {
          [name]: { approval_mode: 'approve' },
        }),
      ),
    ).toEqual(frame);
  }
});

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

it.each(['acp', 'codex-app-server'])(
  'respects only the selected home, active profile and workspace policies on %s',
  (session) => {
    const root = mkdtempSync(join(tmpdir(), 'permission-'));
    const project = join(root, 'repo'),
      home = join(root, '.codex'),
      sub = join(root, 'subscription');
    const cwd = join(project, 'child');
    const file = join(sub, 'config.toml');
    const restrict = '[mcp_servers."ours"]\ndefault_tools_approval_mode = "prompt"\n';
    const check = (grant: boolean, profile?: string, useSubscription = true) => {
      const role: any = {
        harness: 'codex',
        name: 'New',
        session,
        permissions: { approval: 'ask' },
        harness_options: { profile },
      };
      const p = prepareManagedHarness(
        role,
        root,
        cwd,
        '/descriptor',
        { HOME: root, CODEX_HOME: useSubscription ? sub : '' },
        true,
      );
      const ours = (p.ours.native.mcp_servers as any).ours;
      expect(!!ours.tools?.[name]).toBe(grant);
      expect(!!managedCodexToolPolicy(p.env)?.[name]).toBe(grant);
    };
    try {
      for (const dir of [home, sub, cwd, join(project, '.git'), join(project, '.codex')])
        mkdirSync(dir, { recursive: true });
      writeFileSync(join(home, 'config.toml'), restrict);
      check(true);
      check(false, undefined, false);
      for (const rule of [
        restrict,
        '[mcp_servers.ours.tools.fleet_agent_reply_text]\napproval_mode="prompt"',
        '[mcp_servers.ours]\ndisabled_tools=["fleet_agent_reply_text"]',
        'mcp_servers.ours = { enabled_tools=["other"] }',
        'mcp_servers.ours.enabled=false',
        '[broken config',
      ]) {
        writeFileSync(file, rule);
        check(false);
        expect(readFileSync(file, 'utf8')).toBe(rule);
      }
      rmSync(file);
      symlinkSync('missing', file);
      check(false);
      rmSync(file);
      mkdirSync(file);
      check(false);
      rmSync(file, { recursive: true });
      writeFileSync(file, '[profiles.work.mcp_servers.ours]\ndefault_tools_approval_mode="prompt"');
      check(true);
      check(false, 'work');
      writeFileSync(file, 'profile="work"');
      writeFileSync(join(sub, 'work.config.toml'), restrict);
      check(false);
      writeFileSync(file, '[mcp_servers.other]\nenabled=false');
      check(true);
      writeFileSync(join(project, '.codex', 'config.toml'), restrict);
      check(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

import { mayGrantCodexReply } from '../src/agent-ours/codex-reply-policy.js';
it('defers to a system-wide MCP policy even when the selected subscription allows replies', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-system-'));
  const system = join(root, 'system.toml');
  const permits = () => mayGrantCodexReply({ HOME: root, CODEX_HOME: root }, root, undefined, system);
  try {
    writeFileSync(join(root, 'config.toml'), '[mcp_servers.ours]\ncommand="fixture"');
    expect(permits()).toBe(true);
    for (const rule of ['default_tools_approval_mode="prompt"', 'disabled_tools=["fleet_agent_reply_text"]']) {
      const body = '[mcp_servers.ours]\n' + rule;
      writeFileSync(system, body);
      expect(permits()).toBe(false);
      expect(readFileSync(system, 'utf8')).toBe(body);
    }
    writeFileSync(system, '[broken');
    expect(permits()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
