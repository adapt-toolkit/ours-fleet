import { execFileSync } from 'node:child_process';
import { it, beforeEach, afterEach, vi, expect } from 'vitest';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  existsSync,
  appendFileSync,
} from 'node:fs';
import { parse } from 'yaml';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeV2Fixture } from './v2-fixture.js';
import {
  RoleCreationService,
  type CreateRoleSessionRequest,
  type CreationAction,
} from '../src/application/role-creation-service.js';
import { SessionCatalog } from '../src/application/session-catalog.js';
import { updateSubscriptionState } from '../src/subscriptions/store.js';
import { FleetError } from '../src/application/errors.js';
import { preparePermanentAssignment, privateRuntimeRoot } from '../src/agent-ours/service.js';
vi.mock('../src/agent-ours/service.js', async (original) => ({
  ...(await original()),
  preparePermanentAssignment: vi.fn(async () => 'unverified'),
}));

const model = 'gpt-6.1-sol';
let root: string, configPath: string;
const identity = vi.fn(async () => false);
const install = vi.fn(async () => ({ created: true, detail: 'fixture' }));
const liveness = vi.fn(async () => ({ state: 'stopped' }));
const launch = vi.fn(() => {});
const discover = vi.fn(async () => ({ state: 'known' as const, models: [model] }));
const request: CreateRoleSessionRequest = {
  name: 'Analyst',
  brain: { inline: { harness: 'codex', session: 'acp', model, effort: 'medium' } },
  role: { inline: {} },
  lifetime: 'temporary',
  openAfterCreate: true,
  permissions: { approval: 'ask', filesystem: 'workspace' },
};
const key = '0123456789abcdef0123456789abcdef';
function createService(onProgress?: (action: CreationAction) => void) {
  return new RoleCreationService({
    configPath,
    onProgress,
    binPath: '/bin/true',
    ops: { backend: { liveness, install }, log() {}, binPath: '/bin/true' } as never,
    catalog: new SessionCatalog({ codexModels: discover }),
    identityProvisioner: { exists: identity },
    tempLauncher: launch,
    probeReady: async () => 'ready',
  });
}
async function change() {
  await updateSubscriptionState((s) => {
    s.providers.codex.profiles.push({ id: 'another', label: 'Another', createdAt: '' });
    s.providers.codex.activeProfileId = 'another';
  });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'create-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  configPath = join(root, 'fleet.yaml');
  writeV2Fixture(configPath, { roles: {} });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('binds a reviewed model to the active subscription even if both offer it', async () => {
  const service = createService();
  const { previewHash } = await service.preview(request);
  await change();
  await expect(service.create(request, previewHash, key, 'browser')).rejects.toMatchObject({
    code: 'stale_state',
  });
  expect(launch).not.toHaveBeenCalled();
});
it.each(['account', 'configuration', 'access'])(
  'checks %s again after identity verification',
  async (mode) => {
    const service = createService();
    let allowed = true;
    const guard = () => {
      if (!allowed) throw new FleetError('forbidden', 'changed');
    };
    identity.mockImplementationOnce(async () => {
      if (mode === 'account') await change();
      if (mode === 'configuration') appendFileSync(configPath, '\n# changed\n');
      if (mode === 'access') allowed = false;
      return false;
    });
    await expect(service.preview(request, { guard })).rejects.toMatchObject({
      code: mode === 'access' ? 'forbidden' : 'stale_state',
    });
  },
);
it.each(['permanent', 'temporary'] as const)(
  'checks the accepted %s request before the first launch effect',
  async (lifetime) => {
    const service = createService();
    const input = { ...request, lifetime };
    let allowed = true;
    const guard = () => {
      if (!allowed) throw new FleetError('forbidden', 'changed');
    };
    const { previewHash } = await service.preview(input);
    identity.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      allowed = false;
      return false;
    });
    const action = await service.create(input, previewHash, key, 'browser', { guard });
    await vi.waitFor(() =>
      expect(service.get(action.actionId)).toMatchObject({
        state: 'failed',
        error: { code: 'forbidden' },
      }),
    );
    expect(preparePermanentAssignment).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'fleet', 'agents', 'Analyst.yaml'))).toBe(false);
  },
);
it('rolls back the new role when the selected profile changes while the supervisor is checked', async () => {
  const service = createService(),
    input = { ...request, lifetime: 'permanent' as const };
  const { previewHash } = await service.preview(input);
  liveness.mockImplementationOnce(async () => {
    await change();
    return { state: 'stopped' };
  });
  const action = await service.create(input, previewHash, key, 'browser');
  await vi.waitFor(() =>
    expect(service.get(action.actionId)).toMatchObject({
      state: 'failed',
      error: { code: 'stale_state' },
    }),
  );
  expect(liveness).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
  expect(existsSync(join(root, 'fleet', 'agents', 'Analyst.yaml'))).toBe(false);
});
it('validates inline model and fallback choices at both the web and CLI boundaries', async () => {
  const service = createService();
  const brain = { inline: { harness: 'codex', model, model_chain: [model, 'gpt-5.5'] } };
  await expect(service.preview({ ...request, brain })).rejects.toMatchObject({
    code: 'invalid_request',
  });
  await expect(
    service.createDirect({ name: 'Other', temp: true, brain, role: { inline: {} }, configPath }),
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect(launch).not.toHaveBeenCalled();
});
it('concurrent retries observe one action and a single launch', async () => {
  const service = createService();
  const { previewHash } = await service.preview(request);
  const start = () => service.create(request, previewHash, key, 'browser');
  const [a, b] = await Promise.all([start(), start()]);
  expect(a.actionId).toBe(b.actionId);
  await vi.waitFor(() => expect(service.get(a.actionId)?.state).toBe('session_reachable'));
  await change();
  discover.mockClear();
  expect((await start()).actionId).toBe(a.actionId);
  expect(discover).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledOnce();
});
it.each(['account', 'logout', 'retry', 'invalid'] as const)(
  'checks the authenticated creation routes on %s',
  async (mode) => {
    const { buildWebServer } = await import('../src/web/server.js');
    const { WebAuth } = await import('../src/web/auth.js');
    const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
    const auth = new WebAuth(boundary.origin, boundary.host);
    const creation = createService();
    const server = await buildWebServer({ creation, codexModels: discover } as never, boundary, {
      auth,
    });
    try {
      const { app } = server;
      const exchange = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/exchange',
        headers: { ...boundary, authorization: 'Bootstrap ' + auth.bootstrapSecret },
      });
      expect(exchange.statusCode).toBe(200);
      const cookie = []
        .concat(exchange.headers['set-cookie'] as never)
        .map((v: string) => v.split(';')[0])
        .join('; ');
      const headers = {
        ...boundary,
        cookie,
        'x-csrf-token': exchange.json().csrfToken,
        'idempotency-key': key,
      };
      if (mode === 'invalid') {
        for (const inline of [
          { harness: 'unknown-private-fixture' },
          { harness: 'codex', model, model_chain: [model, model] },
          { harness: 'codex', model, effort: 'unknown-level' },
        ]) {
          const invalid = await app.inject({
            method: 'POST',
            url: '/api/v1/roles/preview',
            payload: { ...request, brain: { inline } },
            headers,
          });
          expect(invalid.statusCode).toBe(400);
          expect(invalid.json().error.code).toBe('invalid_request');
          expect(invalid.body).not.toContain(root);
        }
        expect(identity).not.toHaveBeenCalled();
        const allowed = await app.inject({
          method: 'POST',
          url: '/api/v1/roles/preview',
          payload: { ...request, brain: { inline: { harness: 'codex', model, effort: 'ultra' } } },
          headers,
        });
        expect(allowed.statusCode).toBe(200);
        expect(allowed.json().effective.reasoningEffort).toBe('ultra');
        return;
      }
      const plan = await app.inject({
        method: 'POST',
        url: '/api/v1/roles/preview',
        payload: request,
        headers,
      });
      expect(plan.statusCode).toBe(200);
      expect(plan.json().previewHash).toBeTruthy();
      const send = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/roles',
          payload: { request, previewHash: plan.json().previewHash },
          headers,
        });
      if (mode === 'retry') {
        const accepted = await send();
        expect(accepted.statusCode).toBe(202);
        await vi.waitFor(() =>
          expect(creation.get(accepted.json().actionId)?.state).toBe('session_reachable'),
        );
        await change();
        discover.mockClear();
        const again = await send();
        expect(again.statusCode).toBe(202);
        expect(again.json().actionId).toBe(accepted.json().actionId);
        expect(discover).not.toHaveBeenCalled();
        expect(launch).toHaveBeenCalledOnce();
        return;
      }
      if (mode === 'logout')
        identity.mockImplementationOnce(async () => {
          auth.clearSessions();
          return false;
        });
      else await change();
      expect((await send()).statusCode).toBe(mode === 'logout' ? 401 : 409);
      expect(launch).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  },
  15_000,
);

it('does not replace a role published during permanent identity verification', async () => {
  const file = join(root, 'fleet', 'agents', 'Analyst.yaml');
  const contents = 'brain: { inline: { harness: codex } }\nrole: { inline: { mission: other } }\n';
  vi.mocked(preparePermanentAssignment).mockImplementationOnce(async () => {
    mkdirSync(join(root, 'fleet', 'agents'), { recursive: true });
    writeFileSync(file, contents);
    return 'unverified';
  });
  const service = createService(),
    input = { ...request, lifetime: 'permanent' as const };
  const { previewHash } = await service.preview(input);
  const action = await service.create(input, previewHash, key, 'browser');
  await vi.waitFor(() => expect(service.get(action.actionId)?.state).toBe('failed'));
  expect(readFileSync(file, 'utf8')).toBe(contents);
  expect(install).not.toHaveBeenCalled();
});
it('does not launch or erase a role edited while checking liveness', async () => {
  const file = join(root, 'fleet', 'agents', 'Analyst.yaml');
  const service = createService(),
    input = { ...request, lifetime: 'permanent' as const };
  const { previewHash } = await service.preview(input);
  liveness.mockImplementationOnce(async () => {
    appendFileSync(file, '\n# Operator edit\n');
    return { state: 'stopped' };
  });
  const action = await service.create(input, previewHash, key, 'browser');
  await vi.waitFor(() => expect(service.get(action.actionId)?.state).toBe('rollback_incomplete'));
  expect(readFileSync(file, 'utf8')).toContain('# Operator edit');
  expect(install).not.toHaveBeenCalled();
});
it('checks access after the writing_role notification before any temporary launch record', async () => {
  let current = true;
  const service = createService((action) => {
    if (action.state === 'writing_role') current = false;
  });
  const { previewHash } = await service.preview(request);
  const action = await service.create(request, previewHash, key, 'browser', {
    guard() {
      if (!current) throw new FleetError('forbidden', 'changed');
    },
  });
  await vi.waitFor(() => expect(service.get(action.actionId)?.error?.code).toBe('forbidden'));
  expect(existsSync(join(privateRuntimeRoot(), 'launches'))).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

it('prints the warning in a standalone dry-run JSON report without changing the model', () => {
  const output = execFileSync(
    process.execPath,
    [
      'dist/cli.js',
      'spawn',
      'Preview',
      '--temp',
      '--dry-run',
      '--json',
      '--brain',
      'inline:' + JSON.stringify({ harness: 'claude-code', model: 'opus', effort: 'high' }),
      '--role',
      'inline:{}',
    ],
    {
      encoding: 'utf8',
      env: { HOME: root, OURS_FLEET_HOME: root, PATH: process.env.PATH, TMPDIR: root },
    },
  );
  expect(JSON.parse(output)).toMatchObject({
    warning: expect.stringContaining('cannot verify effort'),
    resolvedRole: { model: 'opus', effort: 'high' },
  });
});
function offlineCreation(log: (line: string) => void = () => {}) {
  return new RoleCreationService({
    configPath,
    binPath: '/bin/true',
    journal: false,
    ops: { backend: { liveness, install }, log, binPath: '/bin/true' } as never,
    tempLauncher: launch,
  });
}
it.each([
  ['claude-code', 'opus'],
  ['claude-code', 'sonnet'],
  ['claude-code', 'haiku'],
  ['claude-code', 'opus[1m]'],
  ['claude-code', 'claude-custom-x'],
  ['codex', 'my-proxy-model'],
  ['codex', undefined],
] as const)('warns only on a direct offline choice and preserves %s %s', async (harness, model) => {
  const log = vi.fn();
  const service = offlineCreation(log);
  const inline = { harness, session: 'acp', ...(model ? { model } : {}), effort: 'high' };
  const options = {
    name: 'Offline',
    temp: true,
    brain: { inline },
    role: { inline: {} },
    configPath,
  };
  const { plan } = await service.reviewSpawn(options);
  expect(plan.preview.warning).toContain('cannot verify effort');
  expect(plan.preview.resolvedRole.model).toBe(model);
  expect(plan.preview.resolvedRole.effort).toBe('high');
  await expect(service.preview({ ...request, brain: options.brain })).rejects.toMatchObject({
    code: 'invalid_request',
  });
  await expect(new SessionCatalog({}).inline(inline)).rejects.toMatchObject({
    code: 'invalid_request',
  });
  await expect(service.reviewSpawn({ ...options, surface: 'agent' })).rejects.toMatchObject({
    code: 'invalid_request',
  });
  const result = await service.createDirect(options);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('cannot verify effort'));
  expect(launch).toHaveBeenCalledOnce();
  const role = parse(readFileSync(join(result.statePath, 'role.yaml'), 'utf8'));
  expect(role.model).toBe(model);
  expect(role.effort).toBe('high');
});
it('keeps known invalid effort and unverified live choices out of direct launches', async () => {
  const options = { name: 'Unsupported', temp: true, role: { inline: {} }, configPath };
  await expect(
    offlineCreation().createDirect({
      ...options,
      brain: {
        inline: {
          harness: 'claude-code',
          model: 'claude-haiku-4-5-20251001',
          effort: 'high',
        },
      },
    }),
  ).rejects.toThrow(/unsupported/);
  await expect(
    createService().createDirect({
      ...options,
      brain: {
        inline: {
          harness: 'codex',
          model: 'my-proxy-model',
          effort: 'high',
        },
      },
    }),
  ).rejects.toThrow();
  expect(launch).not.toHaveBeenCalled();
});

it.each(['temporary', 'permanent'] as const)(
  'rejects managed SDK %s creation before any reservation',
  async (lifetime) => {
    const sdk = await import('../src/index.js');
    const onStage = vi.fn();
    const options = { name: 'Caller', brain: request.brain, role: request.role, configPath };
    const guard = vi.fn(() => {
      throw Error('reached reservation guard');
    });
    const deps = { backend: { liveness, install }, log() {}, binPath: '/bin/true' } as never;
    vi.stubEnv('OURS_FLEET_PROXY_CALLER', 'Managed');
    await expect(
      lifetime === 'temporary'
        ? sdk.spawnTemp(options, '/bin/true', launch, { guard, onStage })
        : sdk.spawnPermanent(options, deps, { guard, onStage }),
    ).rejects.toThrow(/authenticated Fleet mission tools/);
    expect(guard).not.toHaveBeenCalled();
    expect(onStage).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  },
);

it.each(['temporary', 'permanent'] as const)(
  'checks the SDK %s plan before launch and honours input changes',
  async (lifetime) => {
    const sdk = await import('../src/index.js');
    const options = { name: 'LocalSDK', brain: request.brain, role: request.role, configPath };
    const inline = vi.spyOn(SessionCatalog.prototype, 'inline').mockImplementation(async () => {
      appendFileSync(configPath, '\n# changed while reviewing\n');
    });
    const deps = { backend: { liveness, install }, log() {}, binPath: '/bin/true' } as never;
    const onStage = vi.fn(() => {
      throw Error('must not reserve');
    });
    try {
      await expect(
        lifetime === 'temporary'
          ? sdk.spawnTemp(options, '/bin/true', launch, { onStage })
          : sdk.spawnPermanent(options, deps, { onStage }),
      ).rejects.toMatchObject({ code: 'stale_state' });
      expect(inline).toHaveBeenCalledOnce();
      expect(onStage).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(install).not.toHaveBeenCalled();
    } finally {
      inline.mockRestore();
    }
  },
);

it('preserves direct SDK creation callbacks and rechecks admission before starting a temporary worker', async () => {
  const sdk = await import('../src/index.js');
  const inline = vi.spyOn(SessionCatalog.prototype, 'inline').mockResolvedValue(undefined);
  const guard = vi.fn();
  try {
    const options = { name: 'LocalSDK', brain: request.brain, role: request.role, configPath };
    const dir = await sdk.spawnTemp(options, '/bin/true', launch, { guard });
    expect(readFileSync(join(dir, 'role.yaml'), 'utf8')).toContain(model);
    expect(launch).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalled();
    await expect(
      sdk.spawnTemp({ ...options, name: 'Revoked' }, '/bin/true', launch, {
        onStage(stage) {
          if (stage === 'starting_temp') vi.stubEnv('OURS_FLEET_PROXY_STATE_DIR', '/managed');
        },
      }),
    ).rejects.toThrow(/authenticated Fleet mission tools/);
    expect(launch).toHaveBeenCalledOnce();
    expect(inline).toHaveBeenCalledTimes(2);
  } finally {
    inline.mockRestore();
  }
});

it('stops a reviewed launch if identity inventory becomes unavailable', async () => {
  const service = createService();
  identity.mockResolvedValueOnce(false).mockRejectedValueOnce(Error('inventory unavailable'));
  const action = await service.create(request, undefined, key, 'actor');
  await vi.waitFor(() => expect(service.get(action.actionId)).toMatchObject({
    state: 'failed', error: { code: 'prerequisite_unavailable' },
  }));
  expect(launch).not.toHaveBeenCalled();
});

it('refuses a new identity collision inside the permanent role reservation', async () => {
  const service = createService();
  vi.mocked(preparePermanentAssignment).mockImplementationOnce(async (_role, _guard, beforeReuse) => {
    beforeReuse?.();
    return 'verified';
  });
  const action = await service.create({ ...request, lifetime: 'permanent' }, undefined, key, 'actor');
  await vi.waitFor(() => expect(service.get(action.actionId)).toMatchObject({
    state: 'failed', error: { code: 'stale_state' },
  }));
  expect(install).not.toHaveBeenCalled();
  expect(existsSync(join(root, 'fleet', 'agents', 'Analyst.yaml'))).toBe(false);
});

it('rejects a read-only request when the adapter can only approximate it', async () => {
  const { getAdapter } = await import('../src/harness/registry.js');
  const adapter = getAdapter('codex');
  const translated = adapter.translatePermissions({approval:'ask',filesystem:'read-only'});
  const policy = vi.spyOn(adapter,'translatePermissions').mockReturnValue({...translated,exact:false});
  try {
    await expect(createService().preview({...request,permissions:{approval:'ask',filesystem:'read-only'}}))
      .rejects.toMatchObject({code:'invalid_request'});
  } finally { policy.mockRestore(); }
});
