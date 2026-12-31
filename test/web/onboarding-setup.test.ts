import { openChat } from '../../src/assistant-chat/store.js';
import { answerSetup, openFirstSetup } from '../../src/assistant-chat/setup.js';
import { stateRoot } from '../../src/paths.js';
import { chatPreference } from '../../src/assistant-chat/mode.js';
import { welcomeFeed } from '../../src/statuses/welcome-feed.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateSubscriptionState } from '../../src/subscriptions/store.js';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { readOnboardingTour, startOnboardingTour, updateOnboardingTour } from '../../src/application/onboarding-tour.js';
import { FleetError } from '../../src/application/errors.js';
import { FleetConfigService } from '../../src/web/fleet-config-service.js';
import { ensureMinimalSetup } from '../../src/minimal-setup.js';
import { splitRootFor } from '../../src/config.js';
import { WorkspaceDeviceStore } from '../../src/web/workspace-devices.js';
import { pair } from './device-fixture.js';
import { executeInitAnswers, publishSetup } from '../../src/init-wizard.js';
import '../../src/harness/claude-code.js';
import '../../src/harness/codex.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const headers = { host: '127.0.0.1:49271', origin: 'http://127.0.0.1:49271' };
const sol = { harness: 'codex', model: 'gpt-6.1-sol', effort: 'medium' };

/** The one answer setup cannot do without: what the person calls their agent. */
function nameAgent(name: string) {
  const chat = openChat(stateRoot());
  try { answerSetup(chat, openFirstSetup(chat), { action: 'name', key: 'name', name }); }
  finally { chat.close(); }
}

let root: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ours-fleet-onboarding-'));
  previousHome = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = root;
  previousUserHome = process.env.HOME; process.env.HOME = root;
  nameAgent('Max');
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previousHome;
  process.env.HOME = previousUserHome;
  rmSync(root, { recursive: true, force: true });
});

describe('first-time setup through the API', () => {
  it('publishes a usable personal Assistant without choosing future mission models', async () => {
    const configPath = join(mkdtempSync(join(root, 'personal-only-')), 'fleet.yaml');
    await ensureMinimalSetup(configPath);
    const dir = join(root, 'personal-web');
    const configuration = new FleetConfigService({ configPath });
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const server = await buildWebServer({ audit: new AuditSink(join(dir, 'audit')), configuration,
      onboardingSetup: async (answers: Parameters<typeof executeInitAnswers>[0]) => {
        await executeInitAnswers(answers, configPath, { async hostSetup() {}, publish: (path, setup) => publishSetup(path, setup) });
      },
    } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const response = await server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers: { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken, 'content-type': 'application/json' }, payload: { models: { coordination: sol } } });
      expect(response.statusCode, response.body).toBe(200);
      const saved = configuration.read(true).model;
      expect(Object.keys(saved.brains)).toEqual(['coordination']);
      expect(saved.agents.Assistant.brain).toEqual({ ref: 'coordination' });
      for (const id of ['Developer', 'Critic', 'LocalCoordinator', 'Engineer'])
        expect(saved.agent_templates[id].brain).toBeUndefined();
    } finally { await server.close(); }
  });

  it('turns the minimal tunnel setup into a configured Fleet from the chosen models, once', async () => {
    const configPath = join(mkdtempSync(join(root, 'config-')), 'fleet.yaml');
    await ensureMinimalSetup(configPath);
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const configuration = new FleetConfigService({ configPath });
    let hostSetups = 0;
    const server = await buildWebServer({
      audit: new AuditSink(join(dir, 'audit')), configuration,
      onboardingSetup: async (answers: Parameters<typeof executeInitAnswers>[0]) => {
        await executeInitAnswers(answers, configPath, { async hostSetup() { hostSetups++; }, publish: (path, setup) => publishSetup(path, setup) });
      },
    } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string };
      const setup = (models: unknown, extra: Record<string, string> = session, tourLanguage?: string) =>
        server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers: { ...extra, 'content-type': 'application/json' }, payload: { models, tourLanguage } });

      expect((await server.app.inject({ method: 'GET', url: '/api/v1/onboarding', headers: session })).json().configured).toBe(false);
      expect((await setup({ coordination: sol, development: sol, review: sol }, headers)).statusCode).toBe(401);
      expect((await setup({ coordination: sol, development: sol })).statusCode).toBe(400);
      expect((await setup({ coordination: sol, development: sol, review: { harness: 'codex', model: 'not-a-model', effort: 'medium' } })).statusCode).toBe(400);
      // Effort is part of each choice: omitted, unsupported, or set on a model without effort is refused, never replaced.
      const noEffort = await setup({ coordination: sol, development: sol, review: { harness: 'codex', model: 'gpt-6-astra' } });
      expect(noEffort.statusCode).toBe(400);
      expect(noEffort.json().error.message).toMatch(/Critic Brain/);
      expect((await setup({ coordination: sol, development: { harness: 'codex', model: 'gpt-6-luna', effort: 'ultra' }, review: sol })).json().error.message)
        .toMatch(/does not support effort 'ultra'/);
      expect((await setup({ coordination: sol, development: { harness: 'codex', model: 'gpt-6.1-sol', effort: null }, review: sol })).statusCode).toBe(400);
      expect((await setup({ coordination: sol, development: sol, review: { harness: 'claude-code', model: 'claude-haiku-4-5-20251001', effort: 'low' } })).json().error.message)
        .toMatch(/has no effort setting/);
      expect(hostSetups).toBe(0);
      expect(configuration.read(false).model.agents.Assistant).toBeUndefined();

      expect((await setup({ coordination: sol, development: sol, review: sol }, session, 'bad!')).statusCode).toBe(400);
      expect(hostSetups).toBe(0);
      const done = await setup({ coordination: { ...sol, effort: 'low' }, development: { ...sol, effort: 'ultra' }, review: { harness: 'codex', model: 'gpt-6-astra', effort: 'xhigh' } }, session, 'Deutsch');
      expect(done.json()).toEqual({ configured: true });
      expect(done.statusCode).toBe(200);
      expect(hostSetups).toBe(1);
      expect(chatPreference()).toEqual({mode:'on',source:'default'});
      // A fresh account: the guided tour starts when setup completes, kept on the host; only forward, CSRF-bound.
      const tour = (payload?: object, extra: Record<string, string> = session) => payload
        ? server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour', headers: { ...extra, 'content-type': 'application/json' }, payload })
        : server.app.inject({ method: 'GET', url: '/api/v1/onboarding/tour', headers: session });
      expect((await tour()).json()).toMatchObject({ state: 'active', checkpoint: 'brain', language: 'Deutsch' });
      expect((await tour({ checkpoint: 'language', language: 'Русский' }, headers)).statusCode).toBe(401);
      expect((await tour({ checkpoint: 'brain', language: 'Русский' })).json()).toMatchObject({ state: 'active', checkpoint: 'brain', language: 'Русский' });
      expect((await tour({ checkpoint: 'language', language: 'English' })).json()).toMatchObject({ checkpoint: 'brain', language: 'Русский' });
      expect((await tour({ checkpoint: 'demo-agent' })).statusCode).toBe(400);
      expect((await tour({ state: 'skipped' })).json().state).toBe('skipped');
      expect((await tour({ checkpoint: 'sessions' })).json().error.code).toBe('stale_state');
      expect((await tour({ state: 'restart' })).json()).toMatchObject({ state: 'active', checkpoint: 'none', language: 'Русский' });
      const model = configuration.read(true).model;
      // Exactly three editable purpose Brains hold the chosen triples; no model/effort combination catalog is installed.
      expect(model.agents.Assistant.brain).toEqual({ ref: 'coordination' });
      expect(model.agent_templates.Developer.brain).toEqual({ ref: 'development' });
      expect(model.agent_templates.Engineer.brain).toEqual({ ref: 'development' });
      expect(model.agent_templates.Critic.brain).toEqual({ ref: 'critic' });
      expect(model.agent_templates.LocalCoordinator.brain).toEqual({ ref: 'coordination' });
      expect(model.brains).toEqual({
        development: { harness: 'codex', session: 'acp', model: 'gpt-6.1-sol', effort: 'ultra' },
        critic: { harness: 'codex', session: 'acp', model: 'gpt-6-astra', effort: 'xhigh' },
        coordination: { harness: 'codex', session: 'acp', model: 'gpt-6.1-sol', effort: 'low' },
      });
      expect(Object.keys(model.agent_templates).sort()).toEqual(['Critic', 'Developer', 'Engineer', 'LocalCoordinator']);
      expect((await server.app.inject({ method: 'GET', url: '/api/v1/onboarding', headers: session })).json().configured).toBe(true);

      expect((await setup({ coordination: sol, development: sol, review: sol })).statusCode).toBe(409);
      expect(hostSetups).toBe(1);
    } finally { await server.close(); }
  });

  it.each([
    ['another effort', 'harness: codex\nsession: acp\nmodel: gpt-6.1-sol\neffort: high\n'],
    ['another session', 'harness: codex\nsession: codex-app-server\nmodel: gpt-6.1-sol\neffort: medium\n'],
  ])('keeps an existing purpose Brain with %s and refuses setup before any change', async (_name, customized) => {
    const configPath = join(mkdtempSync(join(root, 'config-')), 'fleet.yaml');
    await ensureMinimalSetup(configPath);
    const kept = join(splitRootFor(configPath), 'brains', 'critic.yaml');
    mkdirSync(join(splitRootFor(configPath), 'brains'), { recursive: true, mode: 0o700 });
    writeFileSync(kept, customized, { mode: 0o600 });
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    let hostSetups = 0;
    const server = await buildWebServer({
      audit: new AuditSink(join(dir, 'audit')), configuration: new FleetConfigService({ configPath }),
      onboardingSetup: async (answers: Parameters<typeof executeInitAnswers>[0]) => {
        await executeInitAnswers(answers, configPath, { async hostSetup() { hostSetups++; }, publish: publishSetup });
      },
    } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const done = await server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers: { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' }, payload: { models: { coordination: sol, development: sol, review: sol } } });
      expect(done.statusCode).toBe(409);
      expect(done.json().error.code).toBe('conflict');
      expect(done.json().error.message).toMatch(/brains\/critic\.yaml already exists with different settings.*Existing Brains are kept/);
      expect(done.json().configured).toBeUndefined();
      expect(hostSetups).toBe(0);
      expect(readFileSync(kept, 'utf8')).toBe(customized);
    } finally { await server.close(); }
  });

  it.each(['prepared', 'restored', 'rollback-failed'])('checks the selected profile during setup (%s)', async phase => {
    const configPath = join(mkdtempSync(join(root, 'config-')), 'fleet.yaml');
    await ensureMinimalSetup(configPath);
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const configuration = new FleetConfigService({ configPath });
    const original = readFileSync(configPath);
    let prepared = 0;
    const server = await buildWebServer({
      audit: new AuditSink(join(dir, 'audit')), configuration,
      onboardingSetup: async (answers: Parameters<typeof executeInitAnswers>[0], assertCurrent: () => void) => {
        await executeInitAnswers(answers, configPath, {
          async hostSetup() {
            prepared++;
            if(phase!=='prepared')return;
            await updateSubscriptionState(s => {
              s.providers.codex.profiles.push({ id: 'new', label: 'New', createdAt: '' });
              s.providers.codex.activeProfileId = 'new';
            });
          },
          publish: (path, setup) => publishSetup(path, setup, {
            beforeStage: assertCurrent,
            beforePublish(entry) {
              assertCurrent();
              if(entry!=='manifest') return;
              if(phase==='rollback-failed')writeFileSync(configPath,'unexpected writer');
              throw new FleetError('stale_state','Active profile changed.');
            },
          }),
        });
      },
    } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
      const response = await server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers: session,
        payload: { welcomeFeed: true, models: { coordination: sol, development: sol, review: sol } } });
      expect(prepared).toBe(1);
      if(phase==='rollback-failed'){
        expect(response.statusCode).toBe(500);
        expect(response.json().error.code).toBe('backend_failure');
        expect(readFileSync(configPath,'utf8')).toBe('unexpected writer');
        return;
      }
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('stale_state');
      expect(readFileSync(configPath)).toEqual(original);
      expect(configuration.read(true).model.agents.Assistant).toBeUndefined();
      expect(welcomeFeed()).toHaveLength(0);
    } finally { await server.close(); }
  });

  it('lets exactly one of two concurrent setups with different choices win', async () => {
    const configPath = join(mkdtempSync(join(root, 'config-')), 'fleet.yaml');
    await ensureMinimalSetup(configPath);
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const configuration = new FleetConfigService({ configPath });
    const server = await buildWebServer({
      audit: new AuditSink(join(dir, 'audit')), configuration,
      onboardingSetup: async (answers: Parameters<typeof executeInitAnswers>[0]) => {
        await executeInitAnswers(answers, configPath, { async hostSetup() { await new Promise(resolve => setTimeout(resolve, 50)); }, publish: (path, setup) => publishSetup(path, setup) });
      },
    } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
      const astra = { harness: 'codex', model: 'gpt-6-astra', effort: 'medium' };
      const assistantPermissions = { approval: 'ask', filesystem: 'workspace' };
      const bad = await server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers: session,
        payload: { assistantPermissions: { approval: 'allow', filesystem: 'read-only' }, models: { coordination: sol, development: sol, review: sol } } });
      expect(bad.statusCode).toBe(400);
      expect(configuration.read(true).model.agents.Assistant).toBeUndefined();
      const [first, second] = await Promise.all([sol, astra].map(model =>
        server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers: session, payload: { welcomeFeed: true, assistantPermissions, models: { coordination: model, development: model, review: model } } })));
      expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
      expect(welcomeFeed()).toHaveLength(2);
      expect(chatPreference().mode).toBe('on');
      const winner = first.statusCode === 200 ? 'gpt-6.1-sol' : 'gpt-6-astra';
      const published = configuration.read(true).model;
      expect(published.agents.Assistant.permissions).toEqual(assistantPermissions);
      for (const holder of [published.agents.Assistant, published.agent_templates.Developer, published.agent_templates.Critic])
        expect(published.brains![(holder.brain as { ref: string }).ref].model).toBe(winner);
    } finally { await server.close(); }
  });

  it('accepts setup only from a device whose link still stands', async () => {
    const configPath = join(mkdtempSync(join(root, 'config-')), 'fleet.yaml');
    await ensureMinimalSetup(configPath);
    const dir = mkdtempSync(join(root, 'web-'));
    const appOrigin = 'https://app.ours-tunnel.com';
    const store = new WorkspaceDeviceStore(mkdtempSync(join(root, 'devices-')));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, undefined, undefined, store, appOrigin);
    const configuration = new FleetConfigService({ configPath });
    let hostSetups = 0;
    const server = await buildWebServer({
      audit: new AuditSink(join(dir, 'audit')), configuration,
      onboardingSetup: async (answers: Parameters<typeof executeInitAnswers>[0]) => {
        await executeInitAnswers(answers, configPath, { async hostSetup() { hostSetups++; }, publish: publishSetup });
      },
    } as any, boundary, { auth });
    try {
      const device = auth.deviceToken(pair(store).device.id), removed = pair(store).device.id, revoked = auth.deviceToken(removed);
      auth.revokeWorkspaceDevice(removed);
      const setup = (extra: Record<string, string>) => server.app.inject({
        method: 'POST', url: '/api/v1/onboarding/setup',
        headers: { host: boundary.host, 'content-type': 'application/json', ...extra },
        payload: { models: { coordination: sol, development: sol, review: sol } },
      });
      expect((await setup({ origin: appOrigin })).statusCode).toBeGreaterThanOrEqual(401);
      expect((await setup({ origin: appOrigin, authorization: `Bearer ${revoked}` })).statusCode).toBe(401);
      expect((await setup({ origin: appOrigin, authorization: `Bearer ${device}`, 'cf-ray': '1' })).statusCode).toBe(403);
      expect(hostSetups).toBe(0);
      expect(configuration.read(false).model.agents.Assistant).toBeUndefined();
      const done = await setup({ origin: appOrigin, authorization: `Bearer ${device}` });
      expect(done.statusCode).toBe(200);
      expect(hostSetups).toBe(1);
      expect(configuration.read(false).model.agents.Assistant).toBeDefined();
    } finally { await server.close(); }
  });

  it('keeps the reserved tour step without sending after browser logout during lookup',async()=>{
    startOnboardingTour();
    updateOnboardingTour({ checkpoint: 'brain' });
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    let calls=0;
    const sessionLookup=async()=>{
      auth.clearSessions();
      return {submitPromptV2:async()=>{calls++;return {state:'queued'};}};
    };
    const server=await buildWebServer({audit:new AuditSink(join(dir,'audit')),session:sessionLookup} as any,boundary,{auth});
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
      const send = (payload: object) => server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour/transition', headers: session, payload });
      const kickoff = { workspace: 'local', commandId: 'tour-kickoff-a', kind: 'kickoff', text: 'kickoff text', language: 'English' };
      const answer=await send(kickoff);
      expect(answer.statusCode).toBe(401);
      expect(calls).toBe(0);
      expect(readOnboardingTour()?.transition?.commandId).toBe(kickoff.commandId);
    } finally {await server.close();}
  });

  it('sends a tour message once per command id, only into the workspace it was captured for, and tells the Assistant an ending', async () => {
    startOnboardingTour();
    updateOnboardingTour({ checkpoint: 'brain' });
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const admitted = new Map<string, string>();
    let down = true;
    const prompts: string[] = [];
    const control = {
      submitPromptV2: async (request: { commandId: string; text: string }) => {
        if (down) throw new FleetError('offline', 'Assistant offline');
        prompts.push(request.text);
        if (!admitted.has(request.commandId)) admitted.set(request.commandId, request.text);
        return { commandId: request.commandId, promptId: 'p', state: 'queued', queuedBehind: 0, acceptedAt: new Date().toISOString(), eventCursor: 'c' };
      },
    };
    const server = await buildWebServer({ audit: new AuditSink(join(dir, 'audit')), session: async () => control } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
      const send = (payload: object) => server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour/transition', headers: session, payload });
      const kickoff = { workspace: 'local', commandId: 'tour-kickoff-a', kind: 'kickoff', text: 'kickoff text', language: 'English' };
      expect((await send({ ...kickoff, workspace: 'other' })).json().error.code).toBe('conflict');
      // Reserved, then the send fails: kept for any device to resume with the same id.
      expect((await send(kickoff)).statusCode).toBeGreaterThanOrEqual(500);
      expect(readOnboardingTour()?.transition?.commandId).toBe('tour-kickoff-a');
      expect((await send({ ...kickoff, commandId: 'tour-kickoff-b' })).json().error.code).toBe('stale_state');
      down = false;
      expect((await send(kickoff)).json()).toMatchObject({ checkpoint: 'kickoff', language: 'English' });
      expect((await send(kickoff)).json()).toMatchObject({ checkpoint: 'kickoff' });
      expect([...admitted.keys()]).toEqual(['tour-kickoff-a']);
      expect(prompts).toEqual(['kickoff text']);
      // End tour: written first, then the Assistant is told once; a repeat is refused and tells nothing.
      const end = (payload: object) => server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour', headers: session, payload });
      expect((await end({ state: 'completed', workspace: 'local', notify: true })).json().state).toBe('completed');
      expect((await end({ state: 'completed', workspace: 'local', notify: true })).json().error.code).toBe('stale_state');
      expect(prompts).toEqual(['kickoff text', 'End the tour.']);
      expect((await send({ ...kickoff, commandId: 'tour-choice-a', kind: 'choice', choice: 'skip', topic: 0 })).json().error.code).toBe('stale_state');
    } finally { await server.close(); }
  });

  it('keeps a newer brain change when a stale device finalizes or updates its older one at the host', async () => {
    startOnboardingTour();
    updateOnboardingTour({ checkpoint: 'language' });
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const server = await buildWebServer({ audit: new AuditSink(join(dir, 'audit')), session: async () => ({}) } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
      const post = (payload: object) => server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour', headers: session, payload });
      const read = async () => readOnboardingTour() as any;
      const mark = (actionId: string, phase: string, effort = 'high') =>
        ({ action: 'restart_resume', brain: { harness: 'codex', model: 'gpt-6.1-sol', effort, session: 'acp' }, phase, actionId });
      // Device A: X prepared, then saved by its owner.
      expect((await post({ workspace: 'local', brainApply: mark('change-x-0001', 'saving'), brainApplyOwner: null })).statusCode).toBe(200);
      expect((await post({ workspace: 'local', brainApply: mark('change-x-0001', 'saved'), brainApplyOwner: 'change-x-0001' })).statusCode).toBe(200);
      // A's finalizer holds its read of X ...
      const held = await read();
      expect(held.brainApply.actionId).toBe('change-x-0001');
      // ... device B establishes Y over X ...
      expect((await post({ workspace: 'local', brainApply: mark('change-y-0002', 'saving', 'low'), brainApplyOwner: 'change-x-0001' })).statusCode).toBe(200);
      // ... then A's clear for X is released: refused, Y survives.
      const stale = await post({ workspace: 'local', brainApply: null, brainApplyOwner: held.brainApply.actionId });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('stale_state');
      // A stale phase update for X is refused the same way.
      const phase = await post({ workspace: 'local', brainApply: mark('change-x-0001', 'saved'), brainApplyOwner: 'change-x-0001' });
      expect(phase.statusCode).toBe(409);
      expect((await read()).brainApply).toEqual(mark('change-y-0002', 'saving', 'low'));
      // A write that names no owner is not accepted.
      expect((await post({ workspace: 'local', brainApply: null })).json().error.code).toBe('invalid_request');
      // Y's owner finalizes it.
      expect((await post({ workspace: 'local', brainApply: null, brainApplyOwner: 'change-y-0002' })).json()).not.toHaveProperty('brainApply');
    } finally { await server.close(); }
  });

  it('sends nothing when the tour ended while the message waited for the Assistant', async () => {
    startOnboardingTour();
    updateOnboardingTour({ checkpoint: 'brain' });
    const dir = mkdtempSync(join(root, 'web-'));
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
    const prompts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const control = {
      submitPromptV2: async (request: { commandId: string; text: string }) => {
        prompts.push(request.text);
        return { commandId: request.commandId, promptId: 'p', state: 'queued', queuedBehind: 0, acceptedAt: new Date().toISOString(), eventCursor: 'c' };
      },
    };
    // The kickoff's request waits for the Assistant's session; the ending's notice does not.
    const session = async () => { if (first) { first = false; await gate; } return control; };
    const server = await buildWebServer({ audit: new AuditSink(join(dir, 'audit')), session } as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const headersWithSession = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
      const kickoff = server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour/transition', headers: headersWithSession,
        payload: { workspace: 'local', commandId: 'tour-kickoff-race', kind: 'kickoff', text: 'kickoff text', language: 'English' } });
      for (let i = 0; i < 50 && !readOnboardingTour()?.transition; i++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(readOnboardingTour()?.transition?.commandId).toBe('tour-kickoff-race');
      const ended = await server.app.inject({ method: 'POST', url: '/api/v1/onboarding/tour', headers: headersWithSession, payload: { state: 'completed', workspace: 'local', notify: true } });
      expect(ended.json().state).toBe('completed');
      release();
      expect((await kickoff).json().error.code).toBe('stale_state');
      expect(prompts).toEqual(['End the tour.']);
      expect(readOnboardingTour()).toMatchObject({ state: 'completed', checkpoint: 'brain' });
    } finally { await server.close(); }
  });
});
