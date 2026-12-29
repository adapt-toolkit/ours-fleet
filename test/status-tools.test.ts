/** Status tools through the real managed MCP endpoint and bridge, with bindings from the supervisor. */
import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { OursClient } from '@ours.network/sdk/client';
import type { ApplicationIdentityStore } from '@ours.network/mcp/application-identities';
import { startMcpEndpoint } from '../src/agent-ours/mcp-endpoint.js';
import { statusToolBinding } from '../src/agent-ours/service.js';
import type { AgentOursRuntime } from '../src/agent-ours/runtime.js';
import { createTask, tasksDir } from '../src/rooms-tasks/task-state.js';
import { STATUS_TOOL_NAMES, type StatusToolBinding } from '../src/statuses/status-tools.js';
import { findStatus, listAllStatuses } from '../src/statuses/status-store.js';
import { writeV2Fixture } from './v2-fixture.js';

const CID = agentId('cid') + '@' + 'd'.repeat(64), OTHER = agentId('other') + '@' + 'e'.repeat(64);
const FILE = { id: '11111111-1111-4111-8111-111111111111', name: 'report.md', media_type: 'text/markdown', size: 12, sha256: 'b'.repeat(64) };
let root: string, oldHome: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'status-tools-'));
  oldHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = root;
  writeV2Fixture(join(root, 'fleet.yaml'), {});
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = oldHome;
  rmSync(root, { recursive: true, force: true });
});

function withMembers(taskId: string, members: Array<{ name: string; identity_cid: string }>) {
  const path = join(tasksDir(), `${taskId}.json`);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  record.member_roles = members.map(member => ({ ...member, slot: member.name, cowork_role: 'member' }));
  writeFileSync(path, JSON.stringify(record));
}
async function bridge(binding: () => StatusToolBinding | undefined, fenced = { value: false }) {
  const dir = mkdtempSync(join(root, 'bridge-'));
  const endpoint = await startMcpEndpoint({
    socket: join(dir, 'm.sock'), capability: 'status-capability', generation: 1,
    runtime: { admit: async () => { if (fenced.value) throw Error('RUNTIME_NOT_READY'); return () => {}; } } as unknown as AgentOursRuntime,
    client: {} as OursClient, identities: { list: async () => ['Agent'] } as ApplicationIdentityStore, remoteDaemonFiles: true,
    status: binding,
  });
  const descriptor = join(dir, 'descriptor.json');
  writeFileSync(descriptor, JSON.stringify({ socket: join(dir, 'm.sock'), capability: 'status-capability', generation: 1 }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('dist/agent-ours/bridge.js')], cwd: dir,
    env: { FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor }, stderr: 'pipe',
  }));
  const call = async (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<any>;
  return { client, call, close: async () => { await client.close(); await endpoint.close(); } };
}
const error = (response: any) => JSON.parse(response.content[0].text).error;
const update = { kind: 'update', title: 'Build finished', body: 'All green.' };

describe('agent status tools', { timeout: 60_000 }, () => {
  it('lets agents publish with or without a mission; author and mission come only from the binding', async () => {
    const task = createTask({ title: 'Mission', origin: { type: 'cli' } });
    const stateDir = mkdtempSync(join(root, 'role-'));
    let role: any = { name: 'helper', identity: 'Helper' };
    let cid: string | undefined = CID;
    const fenced = { value: false };
    const mcp = await bridge(() => ({ ...statusToolBinding(role, stateDir, cid),
      attachment: async (id: string) => { if (id !== FILE.id) throw Error('ARTIFACT_NOT_FOUND'); return FILE; } }), fenced);
    try {
      expect((await mcp.client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining([...STATUS_TOOL_NAMES]));

      // A persistent/standalone agent without a mission.
      const standalone = (await mcp.call('fleet_status_publish', { ...update, attachment_ids: [FILE.id] })).structuredContent;
      expect(standalone).toMatchObject({ replayed: false, status: { kind: 'update', revision: 1, state: 'active', attachments: [FILE],
        author: { identity_cid: CID, role: 'helper', display_name: 'Helper' } } });
      expect(standalone.status).not.toHaveProperty('task_id');

      // Caller-supplied author or task is rejected and nothing is stored.
      const before = listAllStatuses().length;
      for (const field of ['author', 'task_id', 'taskId'])
        expect(error(await mcp.call('fleet_status_publish', { ...update, [field]: field === 'author' ? OTHER : task.task_id }))).toBe('invalid_request');
      expect(error(await mcp.call('fleet_status_publish', { ...update, attachment_ids: ['22222222-2222-4222-8222-222222222222'] }))).toBe('invalid_request');
      expect(error(await mcp.call('fleet_status_publish', { ...update, body: 'x'.repeat(70 * 1024) }))).toBe('limit_exceeded');
      expect(listAllStatuses()).toHaveLength(before);

      // A mission agent: the task binding supplies the mission.
      withMembers(task.task_id, [{ name: 'dev-1', identity_cid: CID }]);
      role = { name: 'dev-1', identity: 'Dev', roomMemberStartup: { task_id: task.task_id } };
      const question = (await mcp.call('fleet_status_publish', { kind: 'question', title: 'Deploy?', body: '',
        interaction: { mode: 'single', options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }] }, request_key: 'deploy' })).structuredContent;
      expect(question.status).toMatchObject({ task_id: task.task_id, author: { identity_cid: CID, role: 'dev-1' } });
      expect(question.status).not.toHaveProperty('request_key');
      expect((await mcp.call('fleet_status_publish', { kind: 'question', title: 'Deploy?', body: '',
        interaction: { mode: 'single', options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }] }, request_key: 'deploy' })).structuredContent.replayed).toBe(true);
      expect((await mcp.call('fleet_status_get', { status_id: question.status.status_id })).structuredContent.status.state).toBe('active');

      // A task binding the task record does not confirm is refused, not silently published without a mission.
      withMembers(task.task_id, [{ name: 'dev-1', identity_cid: OTHER }]);
      expect(error(await mcp.call('fleet_status_publish', update))).toBe('conflict');
      withMembers(task.task_id, [{ name: 'dev-1', identity_cid: CID }]);

      // Close own status; another identity can neither close nor read it.
      cid = OTHER;
      expect(error(await mcp.call('fleet_status_close', { status_id: question.status.status_id, reason: 'mine now' }))).toBe('forbidden');
      expect(error(await mcp.call('fleet_status_get', { status_id: question.status.status_id }))).toBe('forbidden');
      expect(findStatus(question.status.status_id)!.state).toBe('active');
      cid = CID;
      expect((await mcp.call('fleet_status_close', { status_id: question.status.status_id, reason: 'Not needed' })).structuredContent)
        .toMatchObject({ changed: true, status: { state: 'closed', closed: { reason: 'Not needed' } } });

      // No identity yet: nothing is published.
      cid = undefined;
      expect(error(await mcp.call('fleet_status_publish', update))).toBe('forbidden');
      cid = CID;
      fenced.value = true;
      expect(error(await mcp.call('fleet_status_publish', update))).toBe('runtime_not_ready');
    } finally { await mcp.close(); }
  });

  it('resolves attachments only from the agent\'s own delivered files', async () => {
    const stateDir = mkdtempSync(join(root, 'role-'));
    writeFileSync(join(stateDir, '.session-id'), '33333333-3333-4333-8333-333333333333');
    const binding = statusToolBinding({ name: 'helper' } as any, stateDir, CID);
    await expect(binding.attachment('44444444-4444-4444-8444-444444444444')).rejects.toThrow();
    expect(binding).not.toHaveProperty('task');
  });
});
