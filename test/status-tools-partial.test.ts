/** A store failure after the first durable write must not be reported as "nothing changed". */
import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { OursClient } from '@ours.network/sdk/client';
import type { ApplicationIdentityStore } from '@ours.network/mcp/application-identities';

const failing = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock('../src/atomic-file.js', async original => {
  const actual = await original<typeof import('../src/atomic-file.js')>();
  return { ...actual, replaceFileAtomically: (path: string, ...rest: Parameters<typeof actual.replaceFileAtomically> extends [string, ...infer R] ? R : never) => {
    if (failing.path && path === failing.path) { const error = new Error('EIO: injected rename failure') as NodeJS.ErrnoException; error.code = 'EIO'; throw error; }
    return actual.replaceFileAtomically(path, ...rest);
  } };
});

const { startMcpEndpoint } = await import('../src/agent-ours/mcp-endpoint.js');
const { listAuthorStatuses, statusesDir, findStatus } = await import('../src/statuses/status-store.js');
import type { AgentOursRuntime } from '../src/agent-ours/runtime.js';

const CID = agentId('cid') + '@' + 'd'.repeat(64);
let root: string, oldHome: string | undefined;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'status-partial-')); oldHome = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = root; });
afterEach(() => { failing.path = undefined; if (oldHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = oldHome; rmSync(root, { recursive: true, force: true }); });

it('a supersede whose second write fails reports possible partial storage and the same request_key completes it', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(root, 'bridge-'));
  const endpoint = await startMcpEndpoint({
    socket: join(dir, 'm.sock'), capability: 'partial-capability', generation: 1,
    runtime: { admit: async () => () => {} } as unknown as AgentOursRuntime,
    client: {} as OursClient, identities: { list: async () => ['Agent'] } as ApplicationIdentityStore, remoteDaemonFiles: true,
    status: () => ({ role: 'dev-1', identityCid: CID, attachment: async () => { throw Error('none'); } }),
  });
  writeFileSync(join(dir, 'descriptor.json'), JSON.stringify({ socket: join(dir, 'm.sock'), capability: 'partial-capability', generation: 1 }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('dist/agent-ours/bridge.js')], cwd: dir,
    env: { FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor(dir) }, stderr: 'pipe' }));
  const call = async (args: Record<string, unknown>) => client.callTool({ name: 'fleet_status_publish', arguments: args }) as Promise<any>;
  try {
    const question = { kind: 'question', body: '', interaction: { mode: 'text' } };
    const old = (await call({ ...question, title: 'Old' })).structuredContent.status;
    // The replacement is stored first; closing the old question then fails.
    failing.path = join(statusesDir(), CID, `${old.status_id}.json`);
    const replace = { ...question, title: 'New', supersedes: old.status_id, request_key: 'replace-old' };
    const failed = await call(replace);
    expect(failed.isError).toBe(true);
    const error = JSON.parse(failed.content[0].text);
    expect(error.error).toBe('status_store_failed');
    expect(error.message).not.toMatch(/nothing was changed/);
    expect(error.message).toMatch(/may have been stored in part/);
    expect(error.message).toMatch(/same request_key/);
    expect(listAuthorStatuses(CID)).toHaveLength(2);
    expect(findStatus(old.status_id)!.state).toBe('active');
    // Following the guidance completes the supersede without a duplicate status.
    failing.path = undefined;
    const completed = (await call(replace)).structuredContent;
    expect(completed).toMatchObject({ replayed: true, superseded: { status_id: old.status_id, state: 'closed' } });
    expect(listAuthorStatuses(CID)).toHaveLength(2);
  } finally { await client.close(); await endpoint.close(); }
});

function descriptor(dir: string) { return join(dir, 'descriptor.json'); }
