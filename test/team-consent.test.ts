vi.mock('../src/application/team-account.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/application/team-account.js')>()),
  activeTeamAccount: async () => ({ email: 'test@example.invalid' }),
}));
import '../src/harness/codex.js';
import '../src/harness/claude-code.js';
import { generateSetup, publishSetup } from '../src/init-wizard.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';
import { WorkspaceDeviceStore } from '../src/web/workspace-devices.js';
import { buildWebServer } from '../src/web/server.js';
import { FleetConfigService } from '../src/web/fleet-config-service.js';
import { AuditSink } from '../src/web/audit.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import * as caller from '../src/fleet-command-audit.js';
import { TeamConsent, type TeamInputs } from '../src/application/team-consent.js';
import { registerTeamConsentRoutes } from '../src/web/team-consent-routes.js';

let root: string, file: string, state: TeamInputs, consent: TeamConsent;
const model = { harness: 'codex', session: 'acp', model: 'gpt-5.4', effort: 'high' };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'team-consent-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  mkdirSync(join(root, '.ours-fleet'));
  file = join(root, '.ours-fleet', 'team-consent.json');
  state = {
    workspaceId: 'w1',
    configurationRevision: 'c1',
    profiles: { codex: 'test-profile', claude: 'other' },
    brains: {
      development: { ...model },
      critic: { ...model },
      coordination: { ...model },
      alternative: { harness: 'claude-code', session: 'acp', model: 'opus-x' },
    },
  };
  consent = new TeamConsent(() => state);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function proposal(...purposes: string[]) {
  const view = consent.read();
  return {
    action: 'confirm',
    revision: view.revision,
    configurationRevision: view.configurationRevision,
    choices: purposes.map((purpose) => ({
      purpose,
      brain: purpose,
      version: view.brains.find((item) => item.brain === purpose)?.version,
    })),
  };
}

describe('scoped model consent', () => {
  it('never promotes suggested, imported or existing Assistant defaults on a read', () => {
    expect(consent.read().purposes.map((p) => p.reason)).toEqual(['missing', 'missing', 'missing']);
    expect(existsSync(file)).toBe(false);
  });

  it('binds only the requested purposes and survives restart without storing provider options', () => {
    state.brains.development.harness_options = { secret: 'private-option' };
    const accepted = consent.change(proposal('development', 'critic'));
    expect(accepted.purposes.map((p) => p.reason)).toEqual(['confirmed', 'confirmed', 'missing']);
    expect(new TeamConsent(() => state).read()).toEqual(accepted);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8') + JSON.stringify(accepted)).not.toContain('private-option');
    expect(JSON.stringify(accepted)).not.toContain('test-profile');
    state.workspaceId = 'w2';
    expect(consent.read().purposes.every((p) => p.reason !== 'confirmed')).toBe(true);
  });

  it.each([
    { model: 'other' },
    { effort: 'medium' },
    { session: 'codex-app-server' },
    { session_options: { acp: { args: ['--x'] } } },
    { harness_options: { x: 1 } },
    { model_chain: ['other'] },
    { harness: 'claude-code' },
  ])('invalidates only a changed choice %j', (change) => {
    consent.change(proposal('development', 'critic'));
    Object.assign(state.brains.development, change);
    state.configurationRevision = 'c2';
    expect(consent.read().purposes.map((p) => p.reason)).toEqual([
      'changed',
      'confirmed',
      'missing',
    ]);
  });

  it('checks the active profile again at approval and on later use', () => {
    const old = proposal('critic');
    state.profiles.codex = 'next';
    expect(() => consent.change(old)).toThrow(/changed/i);
    const input = proposal('critic');
    consent.change(input);
    state.profiles.codex = 'test-profile';
    expect(consent.read().purposes[1].reason).toBe('changed');
  });

  it('rejects stale consent and configuration, and revokes even if a Brain has disappeared', () => {
    const before = proposal('critic');
    consent.change(proposal('development'));
    expect(() => consent.change(before)).toThrow(/changed/i);
    const next = proposal('critic');
    delete state.brains.development;
    state.configurationRevision = 'changed';
    expect(() => consent.change(next)).toThrow(/changed/i);
    const revoked = consent.change({
      ...proposal(),
      action: 'revoke',
      choices: [{ purpose: 'development' }],
    });
    expect(revoked.purposes[0].reason).toBe('missing');
    expect(() => consent.change(before)).toThrow(/changed/i);
  });

  it('rejects chains, missing or implicit models, unknown purposes and partial approvals atomically', () => {
    for (const change of [
      { model: null },
      { model: 'default' },
      { model_chain: ['next'] },
      { model: ' ' },
      { harness: 'unknown' },
    ]) {
      state.brains.critic = { ...model, ...change };
      expect(() => consent.change(proposal('development', 'critic'))).toThrow();
    }
    for (const keys of [[], ['Assistant'], ['development', 'development'], ['__proto__']])
      expect(() => consent.change(proposal(...keys))).toThrow();
    expect(existsSync(file)).toBe(false);
  });

  it('rejects a managed caller even when the name suggests owner privileges', () => {
    vi.spyOn(caller, 'verifiedFleetCaller').mockReturnValue({ caller: 'Owner', stateDir: root });
    expect(() => consent.change(proposal('coordination'))).toThrow(/owner/i);
    expect(existsSync(file)).toBe(false);
  });

  it('does not silently overwrite damaged state', () => {
    const input = proposal('development');
    writeFileSync(file, '{');
    expect(() => consent.change(input)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{');
  });

  it('authenticates reads, requires mutation checks and rejects caller-supplied workspace values', async () => {
    const app = Fastify();
    const authorize = vi.fn();
    registerTeamConsentRoutes(app, consent, authorize);
    const url = '/api/v1/team-consent';
    try {
      expect((await app.inject({ url })).statusCode).toBe(200);
      expect(authorize).toHaveBeenLastCalledWith(expect.anything(), false);
      const payload = proposal('coordination');
      const post = (body: object) => app.inject({ url, method: 'POST', payload: body });
      authorize.mockImplementationOnce(() => {
        throw Error('CSRF');
      });
      expect((await post(payload)).statusCode).toBeGreaterThanOrEqual(400);
      expect(authorize).toHaveBeenLastCalledWith(expect.anything(), true);
      expect(
        (await post({ ...payload, workspaceId: 'attacker' })).statusCode,
      ).toBeGreaterThanOrEqual(400);
      expect(existsSync(file)).toBe(false);
      expect((await post(payload)).statusCode).toBe(200);
      expect(consent.read().purposes.map((p) => p.reason)).toEqual([
        'missing',
        'missing',
        'confirmed',
      ]);
    } finally {
      await app.close();
    }
  });
});

it('checks owner session and CSRF on a real host, supports custom choices and a single concurrent winner', async () => {
  const configPath = join(root, 'fleet.yaml');
  const chosen = {
    harness: 'codex',
    session: 'acp',
    model: 'gpt-6.1-sol',
    effort: 'medium',
  } as const;
  await publishSetup(
    configPath,
    generateSetup({
      subscriptions: ['codex'],
      assignmentStrategy: 'one-model',
      models: { development: chosen, review: chosen, coordination: chosen },
    }),
  );
  const boundary = { origin: 'http://127.0.0.1:49275', host: '127.0.0.1:49275' };
  const devices = new WorkspaceDeviceStore();
  const auth = new WebAuth(
    boundary.origin,
    boundary.host,
    Date.now,
    new TrustedDeviceStore(root),
    undefined,
    devices,
  );
  const server = await buildWebServer(
    {
      audit: new AuditSink(join(root, 'audit')),
      configuration: new FleetConfigService({ configPath }),
    } as any,
    boundary,
    { auth },
  );
  const url = '/api/v1/team-consent';
  try {
    expect((await server.app.inject({ url, headers: boundary })).statusCode).toBe(401);
    const exchange = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { ...boundary, authorization: 'Bootstrap ' + auth.bootstrapSecret },
    });
    const cookie = ([] as string[])
      .concat(exchange.headers['set-cookie'] ?? [])
      .map((h) => h.split(';')[0])
      .join('; ');
    const headers = { ...boundary, cookie, 'x-csrf-token': exchange.json().csrfToken };
    const get = () => server.app.inject({ url, headers });
    const first = await get();
    expect(first.statusCode).toBe(200);
    const view = first.json();
    expect(view.purposes.every((p: any) => p.reason === 'missing')).toBe(true);
    expect(existsSync(file)).toBe(false);
    const selected = view.brains.find((b: any) => b.brain === 'critic');
    expect(selected).toMatchObject(chosen);
    const payload = {
      action: 'confirm',
      revision: view.revision,
      configurationRevision: view.configurationRevision,
      choices: [{ purpose: 'coordination', brain: selected.brain, version: selected.version }],
    };
    expect(
      (await server.app.inject({ method: 'POST', url, headers: { ...boundary, cookie }, payload }))
        .statusCode,
    ).toBe(403);
    expect(existsSync(file)).toBe(false);
    const confirm = () => server.app.inject({ method: 'POST', url, headers, payload });
    const responses = await Promise.all([confirm(), confirm()]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const after = await get();
    expect(after.json().purposes[2]).toMatchObject({
      purpose: 'coordination',
      brain: 'critic',
      reason: 'confirmed',
    });
    expect(after.body).not.toContain(devices.workspaceId);
    expect(after.body).not.toContain(root);
    writeFileSync(file, '{broken');
    const damaged = await get();
    expect(damaged.statusCode).toBe(409);
    const resetRevision = damaged.json().error.details.resetRevision;
    expect(resetRevision).toMatch(/^[a-f0-9]{64}$/);
    const reset = (token: string) =>
      server.app.inject({
        method: 'POST',
        url,
        headers,
        payload: { action: 'reset', resetRevision: token, confirm: true },
      });
    writeFileSync(file, '{other');
    expect((await reset(resetRevision)).statusCode).toBe(409);
    expect(readFileSync(file, 'utf8')).toBe('{other');
    const next = (await get()).json().error.details.resetRevision;
    const cleared = await reset(next);
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().purposes.every((p: any) => p.reason === 'missing')).toBe(true);
    expect((await reset(next)).statusCode).toBe(409);
  } finally {
    await server.app.close();
    devices.close();
  }
}, 30000);

it('identifies changed profiles and extra options without exposing values', () => {
  state.brains.development.harness_options = { mode: 'private' };
  expect(consent.read().brains.find((b) => b.brain === 'development')?.extraOptions).toBe(true);
  consent.change(proposal('development'));
  state.profiles.codex = 'other';
  expect(consent.read().purposes[0].change).toBe('profile');
  state.profiles.codex = 'test-profile';
  state.brains.development.effort = 'low';
  expect(consent.read().purposes[0].change).toBe('brain');
  expect(JSON.stringify(consent.read())).not.toContain('private');
});

it('binds a private account fingerprint at approval without exporting it', async () => {
  const checked = vi.fn(async () => ({ email: 'owner@example.org', org: 'Private' }));
  const result = await consent.changeChecked(proposal('development', 'critic'), checked);
  expect(checked).toHaveBeenCalledTimes(1);
  const ref = consent.accountRef('critic');
  expect(ref).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain(ref);
  expect(readFileSync(file, 'utf8')).not.toContain('owner@example.org');
  expect(readFileSync(file, 'utf8')).not.toContain('Private');
});
