import { agentId } from './fixtures/agent-id.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { FleetQueryService } from '../src/application/fleet-query-service.js';
import type { RoleRecord } from '../src/application/types.js';
import type { SupervisorBackend } from '../src/supervisor/types.js';

// The agent's own identity (the author of its statuses, the address of its feed) is reported with
// its status whether or not it has an owner channel, and whether or not its session is reachable.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const supervisor: SupervisorBackend = {
  id: 'none',
  async install() { return { installed: false, detail: 'test' }; },
  async start() {}, async stop() {}, async restart() {},
  async liveness() { return { state: 'stopped', detail: 'inactive' }; },
  async uninstall() { return { removed: false, detail: 'absent' }; },
  logsArgs() { return { cmd: 'true', args: [] }; },
} as never;
const role: RoleRecord = {
  id: 'Builder', lifetime: 'permanent', configured: true,
  stateRef: { lifetime: 'permanent' }, stateHealth: 'present',
  configuredBackend: 'acp', detectedBackend: 'acp',
  compatibility: { compatible: true }, problems: [],
};

function query(descriptor?: unknown, online = false) {
  const dir = mkdtempSync(join(tmpdir(), 'role-identity-'));
  dirs.push(dir);
  if (descriptor !== undefined) {
    mkdirSync(join(dir, '.ours-bridge'));
    writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify(descriptor));
  }
  return new FleetQueryService({
    repository: { stateDir: () => dir } as never,
    supervisor,
    // No owner channel: the snapshot carries no ownerChannelCid.
    control: async () => (online
      ? { ok: true, result: { backend: 'acp', alive: true, readiness: 'idle', sessionId: 's' } }
      : { ok: false, kind: 'offline', error: 'session offline' }) as never,
  });
}

describe('role status identity', () => {
  it('reports the bound agent identity without an owner channel, even while offline', async () => {
    const status = await query({ cid: agentId('Agent') + '@' + 'AB'.repeat(32) }).status(role);
    expect(status.identityCid).toBe(agentId('Agent') + '@' + 'ab'.repeat(32));
    expect(status.session.ownerChannelCid).toBeUndefined();
    expect(status.session.reachability).toBe('offline');
  });
  it('is the same identity while the session is online', async () => {
    expect((await query({ cid: agentId('Agent') + '@' + 'CD'.repeat(32) }, true).status(role)).identityCid).toBe(agentId('Agent') + '@' + 'cd'.repeat(32));
  });
  it('is absent until a bridge has bound an identity, or when the descriptor is malformed', async () => {
    expect((await query().status(role)).identityCid).toBeUndefined();
    expect((await query({ cid: 'not-a-cid' }).status(role)).identityCid).toBeUndefined();
  });
});
