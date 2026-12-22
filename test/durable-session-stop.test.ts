import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FleetQueryService } from '../src/application/fleet-query-service.js';
import { RoleCommandService } from '../src/application/role-command-service.js';
import { RoleRepository } from '../src/application/role-repository.js';
import { SessionRemovalService } from '../src/application/session-removal.js';
import { agentDir } from '../src/paths.js';
import { isRoleHidden } from '../src/session-hidden.js';
import { memberPath, readMember, registerMember, writeMember } from '../src/supervisor/catalog.js';
import { makeFleetBackend } from '../src/supervisor/fleet.js';
import { isDurableSession, markDurableSession, prepareTempSupervisor, updateTempSupervisor } from '../src/temp-lifecycle.js';
import { writeV2Fixture } from './v2-fixture.js';

it.each(['Finish', 'Remove'])('%s stops a managed App session and keeps its identity', async action => {
  const home = mkdtempSync(join(tmpdir(), 'ours-session-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  const roleId = 'chat-1432';
  const dir = agentDir(roleId, true);
  const configPath = join(home, 'fleet.yaml');
  writeV2Fixture(configPath, { roles: { Alpha: {} } });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'role.yaml'), 'harness: codex\nsession: acp\n');
  prepareTempSupervisor(dir, roleId);
  markDurableSession(dir);
  const { member } = await registerMember({ name: roleId, kind: 'temporary', dir });
  const generation = randomUUID();
  // Stand in for the parent and worker. Exit only on the supervisor's actual stop intent.
  const worker = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    setInterval(() => {
      if (JSON.parse(fs.readFileSync(process.argv[4], 'utf8')).desired === 'stopped') process.exit(0);
    }, 20);
  `, '_run-managed', member.key, generation, memberPath(member.key)], { stdio: 'ignore' });
  const exited = once(worker, 'exit');
  try {
    await once(worker, 'spawn');
    writeMember({ ...member, generation, pid: worker.pid });
    const repository = new RoleRepository({ configPath });
    const supervisor = makeFleetBackend();
    const query = new FleetQueryService({ repository, supervisor,
      control: async () => ({ ok: true, result: { backend: 'acp', alive: action === 'Finish', readiness: 'idle' } }) });
    expect((await query.detail(roleId)).capabilities.lifecycle).toMatchObject({ start: false, stop: false });
    await updateTempSupervisor(dir, { phase: 'active', kind: 'fleet-managed', target: member.key });
    const rows = () => query.list(true);
    const row = (await rows()).find(item => item.role.id === roleId)!;
    expect(row.role.durableSession).toBe(true);
    expect(row.status.supervisor.liveness).toBe('running');
    expect((await query.detail(roleId)).capabilities.lifecycle).toMatchObject({ start: false, stop: true });
    const commands = new RoleCommandService({ repository, configPath,
      ops: { backend: supervisor, binPath: process.execPath, log: vi.fn() },
      status: async id => (await query.detail(id)).status });
    const finishManaged = async () => {
      const receipt = await commands.execute({ roleId, action: 'stop' });
      await vi.waitFor(() => expect(receipt.state).toBe('succeeded'));
      expect(isRoleHidden(roleId)).toBe(false);
      return { state: 'succeeded' as const };
    };
    if (action === 'Finish') await finishManaged();
    else await new SessionRemovalService({ rows, finishManaged, finishNative: async () => undefined }).removeRole(roleId);
    expect(await exited).toEqual([0, null]);
    expect(readMember(member.key)).toBeUndefined();
    expect(isRoleHidden(roleId)).toBe(action === 'Remove');
    expect(isDurableSession(dir)).toBe(true);
    if (action === 'Finish')
      expect((await query.detail(roleId)).capabilities.lifecycle).toMatchObject({ start: true, stop: false });
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await exited;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
