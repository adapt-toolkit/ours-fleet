import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import '../../src/harness/claude-code.js';
import { getAdapter } from '../../src/harness/registry.js';
import { defaultConfigPath } from '../../src/paths.js';
import { SessionCatalog } from '../../src/application/session-catalog.js';
import { FleetConfigService } from '../../src/web/fleet-config-service.js';

it('isolates personal choices and restart receipts by agent and incarnation', async () => {
  const { home } = await provision();
  const brain = {
    harness: 'codex',
    session: 'acp',
    model: 'gpt-6.1-sol',
    effort: 'medium',
  } as const;
  const discovery = {
    codexModels: async () => ({ state: 'known' as const, models: [brain.model] }),
    claudeModels: async () => ({
      state: 'known' as const,
      models: [{ id: 'claude-test', label: 'Claude Test', efforts: ['high'] }],
    }),
  };
  const configuration = new FleetConfigService({ configPath: defaultConfigPath(), catalog: new SessionCatalog(discovery) });
  const initial = configuration.read(true);
  initial.model.brains = { ...initial.model.brains, shared: brain };
  for (const role of ['Analyst', 'Reader']) initial.model.agents[role].brain = { ref: 'shared' };
  for (const harness of ['codex', 'claude-code'])
    vi.spyOn(getAdapter(harness), 'checkPrereqs').mockResolvedValue({ ok: true, checks: [] });
  await configuration.write(initial.revision, initial.model, () => {});
  const before = configuration.read(true);
  const check = vi.fn(async () => ({ health: { state: 'ok' } }));
  const receipts = new Map();
  const execute = vi.fn(async ({ roleId, actionId, action }) => {
    const receipt = { roleId, actionId, action, state: 'accepted', detail: 'private' };
    receipts.set(actionId, receipt);
    return receipt;
  });
  let mode = 'default';
  const configureModel = vi.fn(async (change?: {value:string}) => {
    if (change) mode = change.value;
    return { generation:'session-a', revision:mode, fields:[
      {kind:'permission',scope:'session',value:mode,options:[{value:'default'},{value:'plan'}]},
    ]};
  });
  const services = {
    configuration,
    commands: { execute, get: (id: string) => receipts.get(id) },
    ...discovery,
    subscriptions: {
      check,
      list: async () =>
        ['codex', 'claude'].map((provider) => ({ provider, activeProfileId: 'private' })),
    },
    session: async (id: string) => ({
      configureModel,
      describe: async () => ({
        features: [],
        snapshot: {
          alive: true,
          readiness: 'idle',
          runningHarness: 'codex',
          runtimeModel: { value: id + ' test' },
          lastError: 'private',
        },
      }),
    }),
  } as any;
  const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
  const dir = join(home, 'auth');
  mkdirSync(dir);
  const server = await buildWebServer(services, boundary, {
    auth: new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir)),
  });
  try {
    const app = server.app;
    const exchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: {
        host: boundary.host,
        origin: boundary.origin,
        authorization: 'Bootstrap ' + server.auth.bootstrapSecret,
      },
    });
    const cookie = []
      .concat(exchange.headers['set-cookie'] as never)
      .map((v: string) => v.split(';')[0])
      .join('; ');
    const headers = {
      host: boundary.host,
      origin: boundary.origin,
      cookie,
      'x-csrf-token': exchange.json().csrfToken,
    };

    const path = (role: string) => '/api/v1/agents/' + role + '/personal';
    const a = path('Analyst'),
      b = path('Reader');
    const get = (url: string) => app.inject({ method: 'GET', url, headers });
    const post = (url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers, payload });
    const target = async (base: string) => {
      const response = await get(base + '/capabilities');
      expect(response.statusCode).toBe(200);
      const { mode, instance, scopeToken, generation, canSend } = response.json();
      expect(mode).toBe('personal');
      expect(canSend).toBe(true);
      expect(instance).toBeTruthy();
      expect(scopeToken).toBeTruthy();
      expect(generation).toBe(1);
      return { instance, scopeToken, generation };
    };

    const one = await target(a),
      two = await target(b);
    const settings = (base: string, proof: typeof one, part = '') =>
      get(
        base +
          '/settings' +
          part +
          '?' +
          new URLSearchParams({ ...proof, generation: String(proof.generation) }),
      );
    const read = await settings(a, one);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().running.model).toBe('Analyst test');
    expect(read.body).not.toContain('private');
    expect((await settings(a, two)).statusCode).toBe(409);
    const report = (await settings(a,one,'/model-settings')).json();
    expect(report.fields).toContainEqual(expect.objectContaining({kind:'permission',value:'default'}));
    const change = {generation:report.generation,revision:report.revision,kind:'permission',value:'plan'};
    const apply = (confirmation:string) => post(a+'/settings/model-settings',
      {...one,change,confirmation,confirmValue:'plan'});
    expect((await apply('Reader')).statusCode).toBe(403);
    expect(mode).toBe('default');
    expect((await post(a+'/settings/model-settings',{...one,change})).json().fields).toContainEqual(expect.objectContaining({kind:'permission',value:'plan'}));
    expect((await apply('Analyst')).json().error).toBe('stale');
    expect(configureModel.mock.calls.filter(([edit]) => edit).map(([edit])=>edit)).toEqual([
      {...change,generation:'session-a',revision:'default'}]);
    expect(configuration.read(true).revision).toBe(before.revision);
    const submit = (props: object) =>
      post(a + '/settings', { ...one, revision: read.json().revision, ...props });
    const choice = { harness: 'claude-code', model: 'claude-test', effort: 'high' };
    check.mockResolvedValueOnce({ health: { state: 'signed_out' } });
    expect((await submit(choice)).statusCode).toBe(400);
    expect((await submit({ ...choice, generation: 2 })).statusCode).toBe(409);
    const result = await submit(choice);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ fresh: true, saved: choice });
    expect((await submit(choice)).statusCode).toBe(409);
    const reset = await submit({ ...choice, revision: result.json().revision, effort: null });
    expect(reset.statusCode, reset.body).toBe(200);
    const after = configuration.read(true);
    expect(after.model.agents.Analyst.brain).toEqual({
      inline: { session: 'acp', harness: choice.harness, model: choice.model },
    });
    expect({
      ...after.model,
      agents: { ...after.model.agents, Analyst: before.model.agents.Analyst },
    }).toEqual(before.model);
    expect(execute).not.toHaveBeenCalled();
    const restart = { ...one, revision: reset.json().revision, actionId: 'restart-test', fresh: true };
    expect(
      (await post(a + '/settings/restart', { ...restart, confirmation: 'Reader' })).statusCode,
    ).toBe(400);
    const started = await post(a + '/settings/restart', restart);
    expect(started.statusCode, started.body).toBe(202);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ roleId: 'Analyst', action: 'restart_fresh' }),
    );
    const receipt = await settings(a, one, '/actions/restart-test');
    expect(receipt.statusCode).toBe(200);
    expect(receipt.body).not.toContain('private');
    expect((await settings(b, two, '/actions/restart-test')).statusCode).toBe(404);
  } finally {
    await server.close();
    vi.restoreAllMocks();
  }
}, 20000);
