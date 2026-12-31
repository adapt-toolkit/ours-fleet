import { agentId } from '../fixtures/agent-id.mjs';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activateChat } from '../../src/assistant-chat/binding.js';
import { agentDir } from '../../src/paths.js';
import { executeOwner } from '../../src/web/owner-runner.js';
import { appOwner } from '../../src/application/owner-operations.js';
import { activeDevices } from '../../src/web/owner-browser.js';
import { type WebServices } from '../../src/web/server.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { SubscriptionService } from '../../src/subscriptions/service.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const fixtures = resolve('test/fixtures/subscriptions');
const headers = { host: '127.0.0.1:49271', origin: 'http://127.0.0.1:49271' };

let root: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ours-fleet-sub-routes-'));
  previousHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = root;
  previousUserHome = process.env.HOME;
  process.env.HOME = root;
  mkdirSync(join(root, '.claude'));
  mkdirSync(join(root, '.codex'));
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME;
  else process.env.OURS_FLEET_HOME = previousHome;
  process.env.HOME = previousUserHome;
  rmSync(root, { recursive: true, force: true });
});

async function authenticated() {
  const dir = mkdtempSync(join(root, 'web-'));
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const audit = new AuditSink(join(dir, 'audit'));
  const subscriptions = new SubscriptionService({
    agents: async () => [],
    binaries: { claude: join(fixtures, 'fake-claude.mjs'), codex: join(fixtures, 'fake-codex.mjs'), script: 'script' },
  });
  const server = await buildWebServer({ audit, subscriptions } as any, boundary, { auth });
  const exchange = await server.app.inject({
    method: 'POST', url: '/api/v1/auth/exchange',
    headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` },
  });
  const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
  return { server, subscriptions, cookie, csrf: exchange.json().csrfToken as string, auditDir: join(dir, 'audit') };
}

describe('subscription routes', () => {
  it('binds the private setup button and its single confirmation to the issuing browser', async () => {
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
    const { server, subscriptions, cookie, csrf } = await authenticated();
    const dir = agentDir('Assistant'), cid = agentId('Assistant') + '@' + 'a'.repeat(64);
    try {
      mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
      writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ role:'Assistant', cid, generation: 2, capability: 'test' }));
      const {scope} = activateChat({role:'Assistant',dir,cid,generation:2,capability:'test',task:false});
      const original = {...headers,cookie,'x-csrf-token':csrf};
      const exchange = await server.app.inject({method:'POST',url:'/api/v1/auth/exchange',
        headers:{...headers,authorization:'Bootstrap ' + server.auth.mintBootstrap()}});
      const other = {...headers, cookie: ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v=>v.split(';')[0]).join('; '),
        'x-csrf-token': exchange.json().csrfToken as string};
      async function post(h:typeof original, key:string) {
        const res = await server.app.inject({method:'POST',url:'/api/v1/assistant-chat/messages',headers:h,
          payload:{key,scopeToken:scope,text:key + ' device'}});
        expect(res.statusCode,res.body).toBe(200);
        return res.json().message_id as string;
      }
      const source = await post(original,'setup.begin');
      const [deviceId] = activeDevices(server.auth,scope);
      expect(await post(other,'setup.begin')).toBe(source);
      const result = await executeOwner({subscriptions} as WebServices, {
        input:{requestId:'setup-device',target:'device',params:{deviceId,kind:'device'},action:'setup.begin'},
        scope,cid,generation:2,owner:appOwner(cid)
      },server.auth);
      expect(result.state).toBe('accepted');
      const path='/api/v1/assistant-chat/';
      const page = async (h:typeof original, suffix='messages') => {
        const res=await server.app.inject({url:path+suffix,headers:h});
        expect(res.statusCode,res.body).toBe(200);
        return res.json().deviceAction;
      };
      expect(await page(other)).toBeUndefined();
      expect(await page(original)).toMatchObject({kind:'device',revision:result.revision});
      expect(await page(original, 'changes?after=0')).toMatchObject({kind:'device',revision:result.revision});
      const confirm=async(h:Record<string,string>,scopeToken=scope) =>
        server.app.inject({method:'POST',url:path+'device-action',headers:h,
          payload:{scopeToken,revision:result.revision}});
      for(const res of [await confirm({...headers,cookie}),await confirm(other),await confirm(original,'changed')])
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
      const ok=await confirm(original);
      expect(ok.statusCode,ok.body).toBe(200);
      expect(ok.json()).toEqual({state:'opened'});
      expect(ok.headers['cache-control']).toContain('no-store');
      expect(await page(original)).toBeUndefined();
      expect((await confirm(original)).statusCode).toBeGreaterThanOrEqual(400);
    } finally {
      vi.unstubAllEnvs();
      await server.close();
    }
  });

  it('delivers delegated sign-in only to the selected authenticated browser', async () => {
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
    const { server, subscriptions, cookie, csrf } = await authenticated();
    const dir = agentDir('Assistant'), cid = agentId('Assistant') + '@' + 'a'.repeat(64);
    try {
      mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
      writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ role:'Assistant', cid, generation: 2, capability: 'test' }));
      const {scope} = activateChat({role:'Assistant',dir,cid,generation:2,capability:'test',task:false});
      const original = {...headers,cookie,'x-csrf-token':csrf};
      const exchange = await server.app.inject({method:'POST',url:'/api/v1/auth/exchange',
        headers:{...headers,authorization:'Bootstrap ' + server.auth.mintBootstrap()}});
      const other = {...headers, cookie: ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v=>v.split(';')[0]).join('; '),
        'x-csrf-token': exchange.json().csrfToken as string};
      async function post(h:typeof original, key:string) {
        const res = await server.app.inject({method:'POST',url:'/api/v1/assistant-chat/messages',headers:h,
          payload:{key,scopeToken:scope,text:key + ' claude'}});
        expect(res.statusCode,res.body).toBe(200);
        return res.json().message_id as string;
      }
      const source = await post(original,'login.start');
      const [deviceId] = activeDevices(server.auth,scope);
      expect(await post(other,'login.start')).toBe(source);
      const run = (source:string,action:'login.start'|'login.status'|'login.cancel',params:Record<string,unknown>) =>
        executeOwner({subscriptions} as WebServices, {input:{requestId:source,target:'claude',params,action},scope,cid,
          generation:2, owner:appOwner(cid)},server.auth);
      const accepted = await run(source,'login.start',{deviceId});
      expect(accepted).toMatchObject({state:'accepted',code:'awaiting_user'});
      const url = '/api/v1/subscriptions/assistant-login';
      expect((await server.app.inject({url,headers})).statusCode).toBe(401);
      expect((await server.app.inject({url,headers:other})).json()).toEqual({login:null});
      const response = await server.app.inject({url,headers:original});
      expect(response.headers['cache-control']).toContain('no-store');
      const login = response.json().login;
      expect(login.url).toMatch(/^https:\/\/claude\.com\//);
      const status = await run(await post(original,'login.status'),'login.status',{deviceId});
      expect(status.code).toBe('awaiting_user');
      expect(JSON.stringify([accepted,status])).not.toContain(login.url);
      expect(JSON.stringify([accepted,status])).not.toContain(login.loginId);
      expect((await run(await post(other,'second'),'login.start',{confirmation:'claude'})).state).toBe('rejected');
      expect((await run(await post(original,'login.cancel'),'login.cancel',{deviceId,revision:status.revision})).state).toBe('succeeded');
      expect((await server.app.inject({url,headers:original})).json()).toEqual({login:null});
    } finally {
      vi.unstubAllEnvs();
      await server.close();
    }
  });

  it('requires a session and CSRF for mutations', async () => {
    const { server, cookie } = await authenticated();
    expect((await server.app.inject({ method: 'GET', url: '/api/v1/subscriptions', headers })).statusCode).toBe(401);
    const noCsrf = await server.app.inject({ method: 'POST', url: '/api/v1/subscriptions/claude/logins', headers: { ...headers, cookie } });
    expect(noCsrf.statusCode).toBeGreaterThanOrEqual(400);
    const probeNoCsrf = await server.app.inject({ method: 'POST', url: '/api/v1/subscriptions/claude/profiles/default/probe', headers: { ...headers, cookie } });
    expect(probeNoCsrf.statusCode).toBeGreaterThanOrEqual(400);
    await server.close();
  });

  it('requires consent to current profile and exact advertised terms before a usage probe', async () => {
    const { server, cookie, csrf } = await authenticated();
    const h = { ...headers, cookie, 'x-csrf-token': csrf };
    try {
      const providers = (await server.app.inject({ url: '/api/v1/subscriptions', headers: h })).json().providers;
      const [claude, codex] = providers;
      expect(claude.usageProbe).toEqual({ model: 'Haiku', currency: 'USD', maxBudget: '0.05' });
      expect(codex).not.toHaveProperty('usageProbe');
      const profile = claude.profiles[0];
      const approved = { ...claude.usageProbe, paid: true, label: profile.label, confirmation: profile.id };
      const post = (payload: object, provider = 'claude') => server.app.inject({
        method: 'POST', url: `/api/v1/subscriptions/${provider}/profiles/default/probe`, headers: h, payload,
      });
      for (const change of [{ paid: false }, { paid: 'true' }, { model: 'Other' }, { currency: 'EUR' },
        { maxBudget: '0.50' }, { confirmation: 'another' }])
        expect((await post({ ...approved, ...change })).statusCode).toBe(403);
      expect((await post({})).statusCode).toBe(403);
      expect((await post({ ...approved, label: 'old' })).statusCode).toBe(409);
      expect((await post(approved, 'codex')).json()).toMatchObject({ error: { code: 'capability_unavailable' } });
      writeFileSync(join(root, '.claude', 'fake-login.json'), '{}');
      expect((await post(approved)).json()).toMatchObject({ usage: { source: 'probe' } });
    } finally { await server.close(); }
  });

  it('runs a Claude login end to end; the code never appears in responses or the audit log', async () => {
    const { server, cookie, csrf, auditDir } = await authenticated();
    const h = { ...headers, cookie, 'x-csrf-token': csrf };
    const start = await server.app.inject({ method: 'POST', url: '/api/v1/subscriptions/claude/logins', headers: h });
    expect(start.statusCode).toBe(201);
    const { loginId, url } = start.json();
    expect(url).toMatch(/^https:\/\/claude\.com\//);
    const wrong = `/api/v1/subscriptions/codex/logins/${loginId}`;
    expect((await server.app.inject({ method: 'GET', url: wrong, headers: h })).statusCode).toBe(404);
    expect((await server.app.inject({ method: 'DELETE', url: wrong, headers: h })).statusCode).toBe(404);
    expect((await server.app.inject({ method: 'POST', url: wrong + '/code', headers: h,
      payload: { code: 'invalid-code' } })).statusCode).toBe(404);
    const code = 'good-code#state123';
    const submitted = await server.app.inject({ method: 'POST', url: `/api/v1/subscriptions/claude/logins/${loginId}/code`, headers: h, payload: { code } });
    expect(submitted.statusCode).toBe(200);
    let view = submitted.json();
    for (let i = 0; i < 100 && view.state === 'verifying'; i++) {
      await new Promise(r => setTimeout(r, 50));
      view = (await server.app.inject({ method: 'GET', url: `/api/v1/subscriptions/claude/logins/${loginId}`, headers: h })).json();
    }
    expect(view.state, view.error).toBe('succeeded');
    const list = await server.app.inject({ method: 'GET', url: '/api/v1/subscriptions', headers: h });
    const bodies = [start.body, submitted.body, JSON.stringify(view), list.body].join('\n');
    expect(bodies).not.toContain(code);
    expect(bodies).not.toMatch(/SECRET/);
    const audit = readdirSync(auditDir).map(f => readFileSync(join(auditDir, f), 'utf8')).join('\n');
    expect(audit).toContain('subscription.login.code.claude');
    expect(audit).not.toContain(code);
    expect(audit).not.toContain(loginId);
    await server.close();
  });

  it('switches the active profile and reports stale agents; rejects unknown providers and foreign logins', async () => {
    const { server, cookie, csrf } = await authenticated();
    const h = { ...headers, cookie, 'x-csrf-token': csrf };
    expect((await server.app.inject({ method: 'GET', url: '/api/v1/subscriptions/nope/logins/x', headers: h })).statusCode).toBe(404);
    expect((await server.app.inject({ method: 'POST', url: '/api/v1/subscriptions/nope/active', headers: h, payload: { profileId: 'default' } })).statusCode).toBe(400);
    const active = await server.app.inject({ method: 'POST', url: '/api/v1/subscriptions/codex/active', headers: h, payload: { profileId: 'default' } });
    expect(active.statusCode).toBe(200);
    expect(active.json()).toMatchObject({ provider: 'codex', activeProfileId: 'default', staleAgents: [] });
    expect((await server.app.inject({ method: 'POST', url: '/api/v1/subscriptions/codex/active', headers: h, payload: { profileId: 'p-missing' } })).statusCode).toBe(404);
    expect((await server.app.inject({ method: 'DELETE', url: '/api/v1/subscriptions/codex/profiles/default', headers: h })).statusCode).toBe(409);
    await server.close();
  });
});
