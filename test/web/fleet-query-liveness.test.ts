import { agentId } from '../fixtures/agent-id.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RoleControlServer } from '../../src/session/control.js';
import { RoleRepository } from '../../src/application/role-repository.js';
import { agentAction } from '../../src/web/owner-agents.js';
import { writeV2Fixture } from '../v2-fixture.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FleetQueryService } from '../../src/application/fleet-query-service.js';
import { roleCapabilities } from '../../src/application/capabilities.js';
import type { Problem, RoleRecord } from '../../src/application/types.js';
import type { SessionReadiness } from '../../src/session/types.js';
import type { SupervisorBackend } from '../../src/supervisor/types.js';

const supervisor: SupervisorBackend = {
  id: 'systemd',
  async init() { return []; },
  async install() { return { created: false, detail: 'existing' }; },
  async start() {}, async stop() {}, async restart() {},
  async status() { return 'inactive'; },
  async liveness() { return { state: 'stopped', detail: 'inactive dead' }; },
  async uninstall() { return { removed: false, detail: 'absent' }; },
  logsArgs() { return { cmd: 'journalctl', args: [] }; },
};

function role(problems: Problem[] = []): RoleRecord {
  return {
    id: 'DetachedAcp', lifetime: 'permanent', configured: true,
    stateRef: { lifetime: 'permanent' }, stateHealth: 'present',
    configuredBackend: 'acp', detectedBackend: 'acp',
    compatibility: { compatible: true }, problems,
  };
}

async function status(
  readiness: SessionReadiness, problems: Problem[] = [],
  watchdogFindings?: () => Map<string, { watchdog: string; status: string; reason: string }>,
) {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-query-live-acp-'));
  const repository = { stateDir: () => stateDir };
  const query = new FleetQueryService({
    repository: repository as never,
    supervisor,
    control: async () => ({
      ok: true,
      result: { backend: 'acp', alive: true, readiness, sessionId: 'live-session' },
    }) as never,
    watchdogFindings,
  });
  return query.status(role(problems));
}

async function recoveryStatus(body: object) {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-query-recovery-'));
  writeFileSync(join(stateDir, '.daemon-recovery.json'), JSON.stringify(body));
  const query = new FleetQueryService({
    repository: { stateDir: () => stateDir } as never, supervisor,
    control: async () => ({ ok: true, result: {
      backend: 'acp', alive: true, readiness: 'idle', sessionId: 'live-session',
    } }) as never,
  });
  return query.status(role());
}

describe('authoritative session liveness precedence', () => {
  it.each(['acp', 'codex-app-server'] as const)('projects the bound owner mailbox for %s, never the configured agent identity', async backend => {
    const query = new FleetQueryService({
      repository: { stateDir: () => undefined } as never, supervisor,
    });
    const stateDir = mkdtempSync(join(tmpdir(), 'owner-cid-query-'));
    let cid = agentId('Role-owner') + '@' + 'B'.repeat(64);
    const live = new FleetQueryService({
      repository: { stateDir: () => stateDir } as never, supervisor,
      control: async () => ({ ok: true, result: {
        backend, alive: true, readiness: 'running', ownerChannelCid: cid,
        activity: { activeToolCalls: 1, lastUpdateAt: '2026-10-25T12:00:00Z' },
      } }) as never,
    });
    const record = { ...role(), configuredBackend: backend };
    const observed = await live.status(record);
    expect(observed.session.ownerChannelCid).toBe(agentId('Role-owner') + '@' + 'b'.repeat(64));
    expect(observed.session.activity.activeToolCalls).toBe(1);
    cid = 'Role-owner';
    expect((await live.status(record)).session.ownerChannelCid).toBeUndefined();
    expect((await query.status(record)).session.ownerChannelCid).toBeUndefined();
  });
  it('bare query list projects only configured permanent Agents', async () => {
    const permanent = role();
    const temporary = { ...role(), id: 'RoomWorker', configured: false,
      lifetime: 'temporary' as const, stateRef: { lifetime: 'temporary' as const } };
    const orphan = { ...role(), id: 'OldState', configured: false, lifetime: 'orphan' as const };
    const query = new FleetQueryService({
      repository: { list: async () => [permanent, temporary, orphan], stateDir: () => undefined } as never,
      supervisor,
    });
    const listed = await query.list();
    expect(listed.map(item => item.role.id)).toEqual(['DetachedAcp']);
  });
  it('surfaces only redacted daemon recovery diagnostics', async () => {
    const result = await recoveryStatus({
      version: 1, identity: 'DetachedAcp', epoch: 'abc123', state: 'degraded', updatedAt: 'now',
      paths: {
        agent: { state: 'recovered', attempts: 1 },
        owner: { state: 'degraded', attempts: 6, reason: 'OWNER_SECRET_BODY' },
      },
    });
    expect(result.overall).toBe('attention');
    const problem = result.problems.find(item => item.code === 'daemon_recovery');
    expect(problem).toEqual(expect.objectContaining({
      severity: 'warning', source: 'daemon-recovery',
      detail: 'degraded; owner:degraded; epoch abc123',
    }));
    expect(JSON.stringify(problem)).not.toContain('OWNER_SECRET_BODY');
  });
  it('reports stopped-service plus authoritative online/idle ACP as ready', async () => {
    const result = await status('idle');
    expect(result.overall).toBe('ready');
    expect(result.session).toMatchObject({
      reachability: 'online', readiness: 'idle', evidence: 'authoritative',
    });
    expect(result.problems).toContainEqual({
      code: 'session_supervisor_disagreement', severity: 'warning',
      detail: 'session is live while its permanent supervisor service is inactive',
    });
  });

  it.each(['running', 'awaiting_permission'] as const)(
    'reports stopped-service plus authoritative online/%s ACP as busy',
    async readiness => {
      expect((await status(readiness)).overall).toBe('busy');
    },
  );

  it('preserves attention precedence over a live idle session', async () => {
    const result = await status('idle', [{
      code: 'fixture_error', severity: 'error', detail: 'operator attention required',
    }]);
    expect(result.overall).toBe('attention');
  });

  it('flags overall attention and appends a source: watchdog problem when the injected map has this role', async () => {
    const result = await status('idle', [], () => new Map([
      ['DetachedAcp', { watchdog: 'nightwatch', status: 'blocked', reason: 'no heartbeat' }],
    ]));
    expect(result.overall).toBe('attention');
    expect(result.problems).toContainEqual({
      code: 'watchdog_finding', severity: 'warning',
      detail: 'nightwatch: blocked — no heartbeat', source: 'watchdog',
    });
  });

  it('leaves status unchanged when no watchdogFindings provider is injected', async () => {
    const result = await status('idle');
    expect(result.overall).toBe('ready');
    expect(result.problems.some(p => p.source === 'watchdog')).toBe(false);
  });

  it('leaves status unchanged when the injected map does not contain this role', async () => {
    const result = await status('idle', [], () => new Map());
    expect(result.overall).toBe('ready');
    expect(result.problems.some(p => p.source === 'watchdog')).toBe(false);
  });

  it('offers only start lifecycle control for an inactive permanent role', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-query-offline-acp-'));
    const query = new FleetQueryService({
      repository: { stateDir: () => stateDir } as never, supervisor,
      control: async () => ({
        ok: true, result: { backend: 'acp', alive: false, readiness: 'failed' },
      }) as never,
    });
    const stopped = await query.status(role());
    // Attention evidence retains precedence, but stopped + non-online is still
    // inactive for topology and lifecycle-control purposes.
    expect(stopped.overall).toBe('attention');
    expect(roleCapabilities(role(), stopped).lifecycle).toMatchObject({
      start: true, stop: false, restartResume: false, restartFresh: false,
    });
  });
});

it.each([
  ['timeout', 'timeout', 'unknown'], ['control-unavailable', 'control_unavailable', 'unavailable'],
  ['offline', 'offline', 'offline'], ['rejected', 'rejected', 'unknown'], ['backend','backend_failure','unknown'],
] as const)('reports %s without inventing failed turns or exposing the transport exception', async (kind,errorCode,reachability) => {
  const query = new FleetQueryService({
    repository: { stateDir: () => undefined } as never, supervisor,
  });
  const dir = mkdtempSync(join(tmpdir(), 'query-control-'));
  try {
    const service = new FleetQueryService({
      repository: { stateDir: () => dir } as never, supervisor,
      control: async () => ({ ok:false, kind, error:'PRIVATE_DIAGNOSTIC' }) as never,
    });
    const status = await service.status(role());
    expect(status.session).toMatchObject({ errorCode, reachability, readiness:'unknown', activity:{state:'unobservable'} });
    expect(status.overall).toBe(kind === 'offline' ? 'offline' : 'unknown');
    expect(JSON.stringify(status)).not.toContain('PRIVATE_DIAGNOSTIC');
    expect((await query.status(role())).session.errorCode).toBe('control_unavailable');
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

it('shows one permanent session and disconnect across CLI, App query and administrative MCP', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-observe-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  const name = 'DetachedAcp';
  const configPath = join(home, 'fleet.yaml');
  const dir = join(home,'.ours-fleet','agents',name);
  const temp = join(home,'.ours-fleet','tmp',name);
  const run = async () => {
    const {stdout} = await promisify(execFile)(process.execPath, [resolve('dist/cli.js'),'status',name], {
      env:{ HOME:home, PATH:home, OURS_FLEET_HOME:home, OURS_FLEET_SUPERVISOR:'none' }, timeout:10_000,
    });
    expect(stdout).not.toContain('PRIVATE_');
    return JSON.parse(stdout.split('\n').find(line => line.startsWith('session: '))!.slice(9));
  };
  const makeServer = (path:string, id:string) => new RoleControlServer(path, {
    snapshot: () => ({
      backend:'acp', alive:true, readiness:'idle', sessionId:id, launchModel:'observed',
      activity:{activeToolCalls:1}, lastError:'token=PRIVATE_TOKEN', extension:'PRIVATE_EXTRA',
    }),
  } as never, () => {});
  let permanent: RoleControlServer | undefined;
  let temporary: RoleControlServer | undefined;
  try {
    writeV2Fixture(configPath, {roles:{[name]: {session:'acp'}}});
    writeFileSync(join(home,'tmux'),'#!/bin/sh\nexit 1\n',{ mode:0o755 });
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'.monitor-status'),'armed secret=PRIVATE_STATUS');
    writeFileSync(join(dir,'.exit-status'),'token=PRIVATE_EXIT');
    const repository = new RoleRepository({ configPath });
    const query = new FleetQueryService({ repository, supervisor });
    const summary = async () => {
      const result = await agentAction({query} as never, { input:{ action:'agents', target:name, params:{} } } as never,'',()=>{});
      return (result.agents as any[])[0];
    };
    permanent = makeServer(dir,'own-session');
    await permanent.start();
    const live = (await query.detail(name)).status;
    expect(live.overall).toBe('busy');
    expect(live.session).toMatchObject({sessionId:'own-session', launchModel:'observed', lastError:'token=[REDACTED]'});
    expect(JSON.stringify(live)).not.toContain('PRIVATE_');
    expect(await run()).toEqual(JSON.parse(JSON.stringify(live.session)));
    expect(await summary()).toEqual({id:name,lifetime:'permanent',status:'busy',reachability:'online',activity:'active'});
    await permanent.close();
    mkdirSync(temp,{recursive:true});
    temporary = makeServer(temp,'PRIVATE_OTHER_SESSION');
    await temporary.start();
    const disconnected = await query.detail(name);
    expect(disconnected.role.stateRef?.lifetime).toBe('permanent');
    expect(disconnected.status.session).toMatchObject({errorCode:'control_unavailable',reachability:'unavailable'});
    expect(await run()).toEqual(JSON.parse(JSON.stringify(disconnected.status.session)));
    expect(await summary()).toMatchObject({reachability:'unavailable',activity:'unobservable',errorCode:'control_unavailable'});
    rmSync(dir,{recursive:true,force:true});
    expect((await query.detail(name)).role.stateRef).toBeUndefined();
    expect((await query.detail(name)).status.session.errorCode).toBe('control_unavailable');
  } finally {
    await Promise.allSettled([permanent?.close(), temporary?.close()]);
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  }
}, 30_000);
