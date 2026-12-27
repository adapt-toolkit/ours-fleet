import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { localRemoval, rmRole } from '../src/application/local-lifecycle.js';
import { SessionRemovalService } from '../src/application/session-removal.js';
import { loadConfig } from '../src/config.js';
import { agentDir } from '../src/paths.js';
import { isRoleHidden, roleSessionKey } from '../src/session-hidden.js';
import { makeFleetBackend } from '../src/supervisor/fleet.js';
import {
  isDurableSession,
  markDurableSession,
  prepareTempSupervisor,
  updateTempSupervisor,
} from '../src/temp-lifecycle.js';
import { FleetEventBus } from '../src/web/events.js';
import { buildWebServer } from '../src/web/server.js';
import { writeV2Fixture } from './v2-fixture.js';

it('keeps saved session state restorable through CLI, SDK and legacy HTTP, even on a new removal id', async () => {
  const home = mkdtempSync(join(tmpdir(), 'role-remove-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  const role = 'Saved',
    dir = agentDir(role, true),
    configPath = join(home, 'fleet.yaml');
  writeV2Fixture(configPath, { roles: { Alpha: {} } });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'role.yaml'), 'harness: codex\nsession: acp\n');
  prepareTempSupervisor(dir, role);
  await updateTempSupervisor(dir, { phase: 'active', kind: 'fleet-managed' });
  markDurableSession(dir);
  const ops = { backend: makeFleetBackend(), binPath: process.execPath, log: vi.fn() };
  const sessions = new SessionRemovalService({
    rows: async () => [],
    finish: vi.fn(),
    managedStateExists: () => isDurableSession(dir),
  });
  const web = await buildWebServer(
    {
      removal: localRemoval(configPath, ops),
      sessionRemoval: sessions,
      repository: { get: async () => undefined, list: async () => [] },
      commands: { get: () => undefined },
      query: { list: async () => [] },
      events: new FleetEventBus(),
      audit: { record: async () => {} },
    } as never,
    { origin: 'http://127.0.0.1', host: '127.0.0.1' },
    {
      auth: {
        authenticate: () => ({ id: 's' }),
        sessionValid: () => true,
        validateBoundary() {},
        bindTransport: () => () => {},
        shutdown() {},
      } as never,
    },
  );
  const http = (actionId: string) =>
    web.app.inject({
      method: 'POST',
      url: '/api/v1/roles/Saved/remove',
      payload: { confirmed: true, actionId },
    });
  const cli = (key: string) =>
    spawnSync(process.execPath, ['dist/cli.js', 'rm', role, '--action-id', key], {
      encoding: 'utf8',
      timeout: 12000,
    });
  const restore = async () => {
    expect(isRoleHidden(role)).toBe(true);
    expect(isDurableSession(dir)).toBe(true);
    await sessions.restore(roleSessionKey(role));
    expect(isRoleHidden(role)).toBe(false);
  };
  try {
    const first = cli('remove-cli');
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout + first.stderr).toContain('remove-cli');
    expect(cli('remove-cli-again').status).toBe(1);
    expect((await http('second-http')).json()).toMatchObject({ error: { code: 'stale_state' } });
    await restore();
    const replay = cli('remove-cli');
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout + replay.stderr).toMatch(/already completed/i);
    expect(replay.stdout + replay.stderr).not.toContain('Use Restore');
    expect(isRoleHidden(role)).toBe(false);
    expect((await http('remove-http')).json()).toMatchObject({ removed: true, restorable: true });
    await restore();
    expect(await rmRole(loadConfig(configPath), role, ops)).toMatchObject({ restorable: true });
    await restore();
  } finally {
    await web.app.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 35000);
