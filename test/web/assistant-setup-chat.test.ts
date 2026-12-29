import '../../src/harness/codex.js';
import '../../src/harness/claude-code.js';
import '../../src/harness/hermes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentId } from '../fixtures/agent-id.mjs';
import { ensureMinimalSetup } from '../../src/minimal-setup.js';
import { executeInitAnswers, publishSetup } from '../../src/init-wizard.js';
import { loadConfig } from '../../src/config.js';
import { agentDir, defaultConfigPath, stateRoot } from '../../src/paths.js';
import { activateChat, chatConfig } from '../../src/assistant-chat/binding.js';
import { drainOwner } from '../../src/assistant-chat/delivery.js';
import { openChat } from '../../src/assistant-chat/store.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { FleetConfigService } from '../../src/web/fleet-config-service.js';
import { AuditSink } from '../../src/web/audit.js';
import { buildWebServer } from '../../src/web/server.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const base = '/api/v1/assistant-chat';
const brain = { harness: 'codex', model: 'gpt-6.1-sol', effort: 'medium' };
const cid = agentId('Assistant') + '@' + 'a'.repeat(64);
const opened: (() => Promise<void>)[] = [];

/** A computer with its own Fleet home, as the App reaches it. */
async function computer() {
  const own = mkdtempSync(join(tmpdir(), 'setup-chat-'));
  vi.stubEnv('OURS_FLEET_HOME', own);
  await ensureMinimalSetup(defaultConfigPath());
  let online = false;
  const start = vi.fn();
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(own, 'web')));
  const server = await buildWebServer({
    audit: new AuditSink(join(own, 'audit')),
    configuration: new FleetConfigService({ configPath: defaultConfigPath() }),
    commands: { execute: start, executeBatch: start },
    session: async () => ({ submitPromptV2: start, describe: async () => ({ features: online ? ['identity_bound_prompts'] : [] }) }),
    onboardingSetup: async (answers: any) => {
      await executeInitAnswers(answers, defaultConfigPath(), { async hostSetup() {}, publish: publishSetup });
    },
  } as any, boundary, { auth });
  const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange',
    headers: { ...boundary, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
  const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
  const headers = { ...boundary, cookie, 'x-csrf-token': exchange.json().csrfToken as string };
  opened.push(async () => { await server.close(); rmSync(own, { recursive: true, force: true }); });
  return {
    home: own, start,
    online(value: boolean) { online = value; },
    get: async (path: string) => (await server.app.inject({ method: 'GET', url: base + path, headers })).json(),
    post: (path: string, payload: object) => server.app.inject({ method: 'POST', url: base + path, headers, payload }),
    save: () => server.app.inject({ method: 'POST', url: '/api/v1/onboarding/setup', headers,
      payload: { welcomeFeed: true, assistantPermissions: { approval: 'auto', filesystem: 'workspace' },
        models: { coordination: brain, development: brain, review: brain } } }),
  };
}
/** What the supervised Assistant does on launch, before its model runs. */
function launch(generation = 1) {
  const dir = agentDir('Assistant');
  const runtime = { role: 'Assistant', dir, cid, generation, capability: 'c' + generation, task: false };
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify(runtime));
  return activateChat(runtime);
}
const lines = (page: any) => page.items.map((row: any) => [row.side, row.text]);
beforeEach(() => { vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', undefined); });
afterEach(async () => { for (const close of opened.splice(0)) await close(); vi.unstubAllEnvs(); });

describe('the first conversation with Assistant', () => {
  it('keeps every setup line and answer in one history from the first visit through start', async () => {
    const host = await computer();
    expect(await host.get('/capabilities')).toEqual({ mode: 'setup', canSend: false, canUpload: false });
    // Two tabs open the page together, and one retries.
    const visits = await Promise.all([1, 2, 3].map(() => host.post('/setup', { action: 'open' })));
    const { scopeToken } = visits[0].json();
    expect(visits.map(v => v.json().scopeToken)).toEqual([scopeToken, scopeToken, scopeToken]);
    const messages = '/messages?scopeToken=' + scopeToken;
    expect((await host.get(messages)).items).toHaveLength(3);
    expect(await host.get('/capabilities')).toMatchObject({ mode: 'personal', scopeToken, canSend: true, online: false, setup: { guideSteps: 3 } });

    const answer = (body: object) => host.post('/setup', { scopeToken, ...body });
    expect((await answer({ action: 'brain', key: 'k0', brain, text: 'Codex' })).statusCode).toBe(400);
    for (const bad of ['  ', 'a/b', 'x'.repeat(65)])
      expect((await answer({ action: 'name', key: 'n0', name: bad })).statusCode).toBe(400);
    await answer({ action: 'name', key: 'n1', name: '  Мила  ' });
    await answer({ action: 'name', key: 'n1', name: 'Мила' });
    const chosen = { action: 'brain', key: 'k1', brain, text: 'Codex · GPT-6.1 Sol · Medium' };
    expect((await answer(chosen)).json().setup).toMatchObject({ name: 'Мила', brain, brainText: chosen.text });
    await answer(chosen); // the first reply was lost
    await answer({ ...chosen, key: 'k2' }); // the same choice on another device
    expect((await answer({ action: 'access', key: 'k3', access: 'read-only' })).statusCode).toBe(400);
    await answer({ action: 'access', key: 'k3', access: 'auto' });
    await answer({ action: 'access', key: 'k3', access: 'auto' });
    // A message written before the start waits for the Assistant.
    expect((await host.post('/messages', { scopeToken, key: 'early', text: 'Remind me about the report' })).statusCode).toBe(200);
    expect((await answer({ action: 'ready' })).statusCode).toBe(409);
    expect((await host.save()).statusCode).toBe(200);
    expect((await answer({ ...chosen, key: 'k9', brain: { ...brain, effort: 'high' } })).statusCode).toBe(409);
    // Nothing up to here started an agent or gave a model anything to read.
    expect(host.start).not.toHaveBeenCalled();
    const before = await host.get(messages);
    expect(lines(before).slice(3)).toEqual([
      ['owner', 'Мила'], ['assistant', expect.stringContaining('Мила')],
      ['owner', 'Codex · GPT-6.1 Sol · Medium'], ['assistant', expect.stringContaining('check with you')],
      ['owner', 'Auto'], ['owner', 'Remind me about the report'], ['assistant', expect.stringContaining('saved')],
    ]);
    expect(before.unread).toBe(0);

    // The chosen name is only the first label of the identity. The agent itself stays Assistant.
    expect(loadConfig(defaultConfigPath()).roles).toEqual([expect.objectContaining({ name: 'Assistant', identity: 'Мила' })]);
    // The launch takes over the same conversation.
    expect(launch()).toMatchObject({ scope: scopeToken, cid });
    host.online(true);
    expect((await host.get(messages)).items).toEqual(before.items);
    await Promise.all([answer({ action: 'ready' }), answer({ action: 'ready' })]);
    for (const step of [1, 1, 2, 3]) expect((await answer({ action: 'guide', step })).statusCode).toBe(200);
    expect((await host.get(messages)).setup).toMatchObject({ ready: true, guide: 3 });
    await answer({ action: 'finish' });
    // Restarting the Assistant changes neither the conversation nor its lines.
    expect(launch(2).scope).toBe(scopeToken);
    const after = await host.get(messages);
    expect(after.setup).toBeUndefined();
    expect(after.items.slice(0, before.items.length)).toEqual(before.items);
    expect(after.items).toHaveLength(before.items.length + 1 + 6 + 1);
    expect(new Set(after.items.map((row: any) => row.id)).size).toBe(after.items.length);

    // Only the owner's real message reaches the model, and only once. Setup lines notify nobody.
    const s = openChat(stateRoot());
    try {
      expect(s.pending(scopeToken, 'push')).toEqual([]);
      const sent: string[] = [];
      const port = { generation: () => 'g1', lookup: () => undefined,
        submit: async ({ text }: any) => { sent.push(text); return { promptId: 'p1' }; } };
      await drainOwner(s, chatConfig()!, port);
      expect(sent).toEqual(['Remind me about the report']);
    } finally { s.close(); }
  });

  it('answers a changed mind again and refuses what is out of order', async () => {
    const host = await computer();
    const { scopeToken } = (await host.post('/setup', { action: 'open' })).json();
    const answer = (body: object) => host.post('/setup', { scopeToken, ...body });
    expect((await answer({ action: 'access', key: 'a', access: 'ask' })).statusCode).toBe(400);
    expect((await answer({ action: 'guide', step: 1 })).statusCode).toBe(400);
    await answer({ action: 'name', key: '0', name: 'Assistant' });
    await answer({ action: 'brain', key: '1', brain, text: 'One' });
    await answer({ action: 'access', key: '2', access: 'allow' });
    const changed = await answer({ action: 'brain', key: '3', brain: { ...brain, effort: 'high' }, text: 'Two' });
    expect(changed.json().setup.access).toBeUndefined();
    const page = await host.get('/messages?scopeToken=' + scopeToken);
    expect(page.items.filter((row: any) => row.side === 'owner').map((row: any) => row.text)).toEqual(['Assistant', 'One', 'Allow', 'Two']);
    expect((await host.post('/setup', { scopeToken: 'ap_other', action: 'finish' })).statusCode).toBe(409);
  });

  it('keeps two computers apart', async () => {
    const first = await computer();
    const a = (await first.post('/setup', { action: 'open' })).json().scopeToken;
    const second = await computer();
    expect(await second.get('/capabilities')).toMatchObject({ mode: 'setup' });
    const b = (await second.post('/setup', { action: 'open' })).json().scopeToken;
    expect(b).not.toBe(a);
    expect((await second.get('/messages?scopeToken=' + a)).error.code).toBe('conflict');
  });

  it('continues in the older history when the Assistant kept its address', async () => {
    const host = await computer();
    const { scopeToken } = (await host.post('/setup', { action: 'open' })).json();
    await host.save();
    launch();
    host.online(true);
    await host.post('/setup', { scopeToken, action: 'ready' });
    // Its configuration is removed, and the owner sets it up again.
    rmSync(join(host.home, 'fleet', 'agents', 'Assistant.yaml'));
    const next = (await host.post('/setup', { action: 'open' })).json().scopeToken;
    expect(next).not.toBe(scopeToken);
    expect((await host.get('/messages?scopeToken=' + next)).items).toHaveLength(3);
    expect(launch(2).scope).toBe(scopeToken);
    const page = await host.get('/messages?scopeToken=' + scopeToken);
    expect(page.items).toHaveLength(3 + 2 + 3);
    expect(page.setup).toBeDefined();
  });
});
