import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { FleetError } from '../../src/application/errors.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const headers = (cookie: string, csrf?: string) => ({
  host: boundary.host, origin: boundary.origin, cookie,
  ...(csrf ? { 'x-csrf-token': csrf, 'content-type': 'application/json' } : {}),
});

const conversationControl = (onSubmit?: (request: any) => void) => {
  const receipts = new Map<string, { receipt: unknown; body: string }>();
  return {
    async describe() { return { backend: 'acp', protocolVersion: 3, features: ['conversation_v3'] }; },
    async snapshot() { return { backend: 'acp', alive: true, readiness: 'idle' }; },
    async recentOutput() { return { events: [], truncated: false }; },
    async sendText() {
      return {
        accepted: true, promptId: 'legacy', queuedBehind: 0,
        terminalOutcomeKnown: false, detail: 'legacy path',
      };
    },
    async conversationPage() {
      return {
        events: [{
          schemaVersion: 1, roleId: 'Alpha', eventId: 'e1', seq: 1,
          at: new Date().toISOString(), sessionGeneration: 'gen',
          kind: 'prompt.admitted', payload: { queuedBehind: 0 },
        }],
        hasMore: false,
        snapshot: {
          sessionGeneration: 'gen', readiness: 'idle',
          queueDepth: 0, pendingPermissionIds: [],
        },
      };
    },
    async submitPromptV2(request: { commandId: string; text: string }) {
      onSubmit?.(request);
      const existing = receipts.get(request.commandId);
      if (existing) {
        if (existing.body !== request.text)
          throw new FleetError('idempotency_conflict', 'command id reuse with a different body');
        return existing.receipt;
      }
      const receipt = {
        commandId: request.commandId, promptId: `p-${request.commandId}`,
        state: 'starting', queuedBehind: 0,
        acceptedAt: new Date().toISOString(), eventCursor: '1',
      };
      receipts.set(request.commandId, { receipt, body: request.text });
      return receipt;
    },
    async interruptV2(commandId: string) { return { accepted: true, commandId }; },
    async applyIntegrationUpdate(request: { commandId: string; sessionGeneration: string }) {
      if (request.sessionGeneration !== 'gen') throw new FleetError('stale_state', 'Agent session changed.');
      return { state: 'waiting', loaded: '2.7.0', installed: '2.8.0', commandId: request.commandId };
    },
    async changeNativeSettings(request: { commandId: string; sessionGeneration: string; model?: string; effort?: string }) {
      if (request.sessionGeneration !== 'gen') throw new FleetError('stale_state', 'Agent session changed.');
      return { commandId: request.commandId, fields: { ...(request.model ? { model: request.model } : {}), ...(request.effort ? { effort: request.effort } : {}) }, state: 'applying' };
    },
    async runNativeCommand(request: { commandId: string; sessionGeneration: string; command: string; args?: string }) {
      if (request.sessionGeneration !== 'gen') throw new FleetError('stale_state', 'Agent session changed.');
      if (request.command !== 'compact') throw new FleetError('capability_unavailable', `/${request.command} works only in the terminal.`);
      return { runId: request.commandId, command: request.command, ...(request.args ? { args: request.args } : {}), state: 'waiting', at: 1 };
    },
    async respondPermissionV2(request: {
      commandId: string; permissionId: string; optionId: string; sessionGeneration: string;
    }) {
      if (request.sessionGeneration !== 'gen' || request.permissionId !== 'pending')
        throw new FleetError('stale_state', 'permission no longer belongs to this session');
      return { accepted: true as const, commandId: request.commandId };
    },
  };
};

async function authenticated(control: unknown = conversationControl(), onLookup?: (auth:WebAuth)=>void) {
  const dir = mkdtempSync(join(tmpdir(), 'ours-conv-web-'));
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const role = {
    id: 'Alpha', lifetime: 'permanent', configured: true, stateHealth: 'present',
    configuredBackend: 'acp', detectedBackend: 'acp',
    compatibility: { compatible: true }, problems: [],
  };
  const server = await buildWebServer({
    query: {
      async list() { return []; },
      async detail() { return { role, status: {}, capabilities: {} }; },
    },
    repository: { async get() { return role; }, stateDir: () => dir },
    async session() { onLookup?.(auth); return control; },
    logs: { source: () => ({ tail: async () => ({ records: [], truncated: false }) }) },
    commands: { async execute() { return {}; }, get() { return undefined; } },
    creation: {
      async capabilities() { return {}; },
      async preview() { return {}; },
      async create() { return {}; },
      get() { return undefined; },
    },
    audit: new AuditSink(join(dir, 'audit')),
  } as never, boundary, { auth });
  const exchange = await server.app.inject({
    method: 'POST', url: '/api/v1/auth/exchange',
    headers: {
      host: boundary.host, origin: boundary.origin,
      authorization: `Bootstrap ${server.auth.bootstrapSecret}`,
    },
  });
  const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? [])
    .map(value => value.split(';')[0]).join('; ');
  const csrf = exchange.json().csrfToken as string;
  return { server, cookie, csrf, dir };
}

describe('conversation web routes', () => {
  it('cancels a pending backward history read when the browser disconnects', async () => {
    let entered!: () => void, cancelled!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const aborted = new Promise<void>(resolve => { cancelled = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const control = { ...conversationControl(), async conversationTail(request: { signal: AbortSignal }) {
      request.signal.addEventListener('abort', cancelled, { once: true });
      entered();
      await gate;
      request.signal.throwIfAborted();
      throw Error('A retired read must not publish');
    } };
    const { server, cookie } = await authenticated(control);
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (server.app.server.address() as { port: number }).port;
    server.auth.setBoundary(boundary.origin, boundary.host, { hosts: [`127.0.0.1:${port}`] });
    const owner = new AbortController();
    const response = fetch(`http://127.0.0.1:${port}/api/v1/roles/Alpha/conversation?latest=1&limit=200`,
      { headers: headers(cookie), signal: owner.signal }).catch(error => error);
    try {
      await started;
      owner.abort();
      await aborted;
      expect((await response).name).toBe('AbortError');
    } finally { release(); owner.abort(); await server.close(); }
  });
  it('requires authentication, CSRF and generation before Live controller attachment', async () => {
    let attached = 0;
    const control = { ...conversationControl(), followConversation: async () => { attached++; return { close() {} }; } };
    const { server, cookie, csrf } = await authenticated(control);
    const url = '/api/v1/roles/Alpha/live-presence';
    const denied = await server.app.inject({ method: 'POST', url, headers: { host: boundary.host, origin: boundary.origin }, payload: { expectedSessionGeneration: 'gen' } });
    expect(denied.statusCode).toBe(401);
    expect((await server.app.inject({ method: 'POST', url, headers: headers(cookie), payload: { expectedSessionGeneration: 'gen' } })).statusCode).toBe(403);
    expect((await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: {} })).statusCode).toBe(400);
    expect((await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { expectedSessionGeneration: 'old' } })).statusCode).toBe(409);
    expect(attached).toBe(0);
    await server.close();
  });

  it.each(['logout', 'revoke', 'abort-before-follow-return', 'revoke-before-follow-return', 'changed-during-attach'] as const)('detaches Live presence on %s', async mode => {
    let attached = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const control = { ...conversationControl(), followConversation: async (request: any) => {
      attached++;
      request.onPage({ snapshot: { sessionGeneration: mode === 'changed-during-attach' ? 'replacement' : 'gen' } });
      if (['abort-before-follow-return','revoke-before-follow-return'].includes(mode)) await gate;
      let closed = false;
      return { close() { if (!closed) { closed = true; attached--; request.onClose(); } } };
    } };
    const { server, cookie, csrf } = await authenticated(control);
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (server.app.server.address() as { port: number }).port;
    server.auth.setBoundary(boundary.origin, boundary.host, { hosts: [`127.0.0.1:${port}`] });
    const abort = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/roles/Alpha/live-presence`, { method: 'POST', headers: headers(cookie, csrf), body: JSON.stringify({ expectedSessionGeneration: 'gen' }), signal: abort.signal });
      expect(response.status).toBe(200); reader = response.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      if (mode === 'changed-during-attach') {
        expect(first).toContain('Agent session changed');
      } else {
        expect(first).toContain('"ready":true'); expect(attached).toBe(1);
        if (mode === 'logout') expect((await server.app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: headers(cookie, csrf), payload: {} })).statusCode).toBe(200);
        if (mode === 'revoke') server.auth.clearSessions();
        if (mode === 'revoke-before-follow-return') { server.auth.clearSessions(); release(); }
        if (mode === 'abort-before-follow-return') { abort.abort(); await new Promise(r => setTimeout(r, 50)); release(); }
      }
      await expect.poll(() => attached, { timeout: 1000 }).toBe(0);
      if (mode !== 'abort-before-follow-return') expect((await reader.read()).done).toBe(true);
    } finally { release(); abort.abort(); await reader?.cancel().catch(() => {}); await server.close(); }
  });

  it.each(['revoked', 'aborted'] as const)('does not attach after discovery is %s', async mode => {
    let attached = 0;
    let entered!: () => void, release!: () => void;
    const seen = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const control = { ...conversationControl(), conversationPage: async () => { entered(); await gate; return { snapshot: { sessionGeneration: 'gen' } }; }, followConversation: async () => { attached++; return { close() { attached--; } }; } };
    const { server, cookie, csrf } = await authenticated(control);
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (server.app.server.address() as { port: number }).port;
    server.auth.setBoundary(boundary.origin, boundary.host, { hosts: [`127.0.0.1:${port}`] });
    const abort = new AbortController();
    try {
      const pending = fetch(`http://127.0.0.1:${port}/api/v1/roles/Alpha/live-presence`, { method: 'POST', headers: headers(cookie, csrf), body: JSON.stringify({ expectedSessionGeneration: 'gen' }), signal: abort.signal }).catch(() => undefined);
      await seen;
      if (mode === 'revoked') server.auth.clearSessions();
      else { abort.abort(); await new Promise(r => setTimeout(r, 50)); }
      release(); const response = await pending;
      if (mode === 'revoked') expect(response?.status).toBe(401);
      await new Promise(r => setTimeout(r, 50)); expect(attached).toBe(0);
    } finally { release(); abort.abort(); await server.close(); }
  });

  it('serves conversation history to an authenticated browser only', async () => {
    const { server, cookie } = await authenticated();
    const denied = await server.app.inject({
      method: 'GET', url: '/api/v1/roles/Alpha/conversation',
      headers: { host: boundary.host },
    });
    expect(denied.statusCode).toBe(401);
    const page = await server.app.inject({
      method: 'GET', url: '/api/v1/roles/Alpha/conversation?limit=50',
      headers: headers(cookie),
    });
    expect(page.statusCode).toBe(200);
    expect(page.json().events).toHaveLength(1);
    expect(page.json().snapshot.readiness).toBe('idle');
    await server.close();
  });

  it('pages backwards with latest/before and keeps after for forward paging', async () => {
    const calls: unknown[] = [];
    const control = conversationControl() as Record<string, unknown>;
    control.conversationTail = async (request: unknown) => {
      calls.push(request);
      return {
        events: [{ schemaVersion: 1, roleId: 'Alpha', eventId: 'e9', seq: 9, at: new Date().toISOString(), sessionGeneration: 'gen', kind: 'prompt.admitted', payload: {} }],
        context: [], hasOlder: true, olderCursor: '9', nextCursor: '12', hasMore: false,
        snapshot: { sessionGeneration: 'gen', readiness: 'idle', queueDepth: 0, pendingPermissionIds: [] },
      };
    };
    const { server, cookie } = await authenticated(control);
    const latest = await server.app.inject({ method: 'GET', url: '/api/v1/roles/Alpha/conversation?latest=1&limit=100', headers: headers(cookie) });
    expect(latest.statusCode).toBe(200);
    expect(latest.json()).toMatchObject({ hasOlder: true, olderCursor: '9', nextCursor: '12', context: [] });
    const older = await server.app.inject({ method: 'GET', url: '/api/v1/roles/Alpha/conversation?before=9&limit=100', headers: headers(cookie) });
    expect(older.statusCode).toBe(200);
    expect(calls).toEqual([
      { before: undefined, limit: 100, signal: expect.any(AbortSignal) },
      { before: '9', limit: 100, signal: expect.any(AbortSignal) },
    ]);
    const mixed = await server.app.inject({ method: 'GET', url: '/api/v1/roles/Alpha/conversation?latest=1&after=3', headers: headers(cookie) });
    expect(mixed.statusCode).toBe(400);
    const forward = await server.app.inject({ method: 'GET', url: '/api/v1/roles/Alpha/conversation?after=3', headers: headers(cookie) });
    expect(forward.statusCode).toBe(200);
    expect(calls).toHaveLength(2);
    delete control.conversationTail;
    const unsupported = await server.app.inject({ method: 'GET', url: '/api/v1/roles/Alpha/conversation?latest=1', headers: headers(cookie) });
    expect(unsupported.json().error.code).toBe('capability_unavailable');
    await server.close();
  });

  it('reports capability_unavailable when the role has no ledger', async () => {
    const control = conversationControl() as Record<string, unknown>;
    delete control.conversationPage;
    const { server, cookie } = await authenticated(control);
    const page = await server.app.inject({
      method: 'GET', url: '/api/v1/roles/Alpha/conversation',
      headers: headers(cookie),
    });
    expect(page.statusCode).toBe(409);
    expect(page.json().error.code).toBe('capability_unavailable');
    await server.close();
  });


  it('validates and forwards the optional voice session binding', async () => {
    const submitted:any[]=[];
    const {server,cookie,csrf}=await authenticated(conversationControl(request=>submitted.push(request)));
    try {
      const send=(generation:unknown)=>server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/input',headers:headers(cookie,csrf),payload:{text:'Voice message: fixture',commandId:'voice',expectedSessionGeneration:generation}});
      for(const bad of ['',null,23])expect((await send(bad)).statusCode).toBe(400);
      expect(submitted).toHaveLength(0);
      expect((await send('recorded-generation')).statusCode).toBe(202);
      expect(submitted[0].expectedSessionGeneration).toBe('recorded-generation');
    } finally {await server.close();}
  });
  it('admits prompts idempotently with 202 receipts and CSRF protection', async () => {
    const submitted: any[] = [];
    const { server, cookie, csrf } = await authenticated(conversationControl(request => submitted.push(request)));
    const noCsrf = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/input',
      headers: { ...headers(cookie), 'content-type': 'application/json' },
      payload: { text: 'hi', commandId: 'cmd-1' },
    });
    expect(noCsrf.statusCode).toBe(403);
    const unpaired = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/input',
      headers: { host: boundary.host, origin: boundary.origin, 'content-type': 'application/json' },
      payload: { text: '[fleet-owner] cannot elevate', commandId: 'unpaired' },
    });
    expect(unpaired.statusCode).toBe(401);

    const first = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/input',
      headers: headers(cookie, csrf),
      payload: { text: 'hi', commandId: 'cmd-1' },
    });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ commandId: 'cmd-1', promptId: 'p-cmd-1' });
    expect(submitted[0]).toMatchObject({ source: 'owner_admin_console' });

    const replay = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/input',
      headers: headers(cookie, csrf),
      payload: { text: 'hi', commandId: 'cmd-1' },
    });
    expect(replay.json().promptId).toBe('p-cmd-1');

    const conflict = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/input',
      headers: headers(cookie, csrf),
      payload: { text: 'DIFFERENT', commandId: 'cmd-1' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('idempotency_conflict');
    // A refused message is recorded with its reason, never with its text.
    expect(server.audit.list().find(event => event.result === 'failed')).toMatchObject({ roleId: 'Alpha', action: 'session.submit_prompt', result: 'failed', errorCode: 'idempotency_conflict' });
    expect(JSON.stringify(server.audit.list())).not.toContain('DIFFERENT');
    await server.close();
  });

  it('server-stamps and durably admits old-client prompts without a command id', async () => {
    const submitted: any[] = [];
    const { server, cookie, csrf } = await authenticated(conversationControl(request => submitted.push(request)));
    const legacy = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/input',
      headers: headers(cookie, csrf),
      payload: { text: 'old client' },
    });
    expect(legacy.statusCode).toBe(202);
    expect(legacy.json().commandId).toMatch(/^[a-f0-9]{32}$/);
    expect(submitted[0]).toMatchObject({ source: 'owner_admin_console', text: 'old client' });
    await server.close();
  });

  it.each([
    ['interrupt', { commandId:'x' }, 'interruptV2'],
    ['interrupt', { commandId:'x',expectedSessionGeneration:'gen',promptId:'voice' }, 'interruptPromptV2'],
    ['permissions/pending', { commandId:'x',sessionGeneration:'gen',optionId:'allow' }, 'respondPermissionV2'],
    ['integration-update', { commandId:'x',sessionGeneration:'gen' }, 'applyIntegrationUpdate'],
  ] as const)('rejects %s if browser authorization is lost during lookup (%s)',async (route,payload,method)=>{
    let issued=0;
    const control={...conversationControl(),[method]:async()=>{++issued;return {accepted:true,state:'waiting'};}};
    const {server,cookie,csrf}=await authenticated(control,auth=>auth.clearSessions());
    try{
      const answer=await server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/'+route,headers:headers(cookie,csrf),payload});
      expect(issued).toBe(0);
      expect(answer.statusCode).toBe(401);
      expect(answer.json().error.details?.submitted).toBe(false);
      expect(answer.json().error.message).toContain('command was not submitted');
    }finally{await server.close();}
  });

  it('retains the old permission endpoint only for unbound requests',async()=>{
    let attempted=0;
    const {server,cookie,csrf}=await authenticated({respondPermission:async()=>{attempted++;return {accepted:true};}});
    const submit=(payload:Record<string,string>)=>server.app.inject({
      method:'POST',url:'/api/v1/roles/Alpha/permissions/pending',headers:headers(cookie,csrf),payload,
    });
    try{
      expect((await submit({optionId:'deny',sessionGeneration:'gen',commandId:'p'})).statusCode).toBe(409);
      expect(attempted).toBe(0);
      expect((await submit({optionId:'deny'})).statusCode).toBe(200);
      expect(attempted).toBe(1);
    }finally{await server.close();}
  });

  it('records a submitted interrupt without showing its receipt after browser logout',async()=>{
    let issued=0;
    const {server,cookie,csrf}=await authenticated({interruptV2:async()=>{
      ++issued;
      server.auth.clearSessions();
      return {accepted:true,commandId:'private-receipt'};
    }});
    try{
      const answer=await server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/interrupt',headers:headers(cookie,csrf),payload:{commandId:'id'}});
      expect(issued).toBe(1);
      expect(answer.statusCode).toBe(401);
      expect(answer.body).not.toContain('private-receipt');
      expect(answer.json().error.details?.submitted).toBe(true);
    }finally{await server.close();}
  });

  it.each(['legacy','v2'] as const)('checks browser authorization after finding the %s input target', async mode => {
    let calls=0;
    const accept=async()=>{ calls++;return {accepted:true,state:'queued'}; };
    const {server,cookie,csrf}=await authenticated(mode==='legacy'?{sendText:accept}:{submitPromptV2:accept},
      auth=>auth.clearSessions());
    try{
      const answer=await server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/input',
        headers:headers(cookie,csrf),payload:{text:'example'}});
      expect(calls).toBe(0);
      expect(answer.statusCode).toBe(401);
      expect(answer.json().error.details?.submitted).toBe(false);
    }finally{await server.close();}
  });
  it('does not store a small attachment after revocation during generation lookup',async()=>{
    const control=conversationControl();
    const {server,cookie,csrf,dir}=await authenticated({...control,conversationPage:async()=>{
      server.auth.clearSessions();
      return control.conversationPage();
    }});
    try{
      const answer=await server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/attachments',
        headers:headers(cookie,csrf),payload:{expectedSessionGeneration:'gen',name:'test.txt',mimeType:'text/plain',data:'YQ=='}});
      expect(answer.statusCode).toBe(401);
      expect(answer.json().error.details?.submitted).toBe(false);
      expect(existsSync(join(dir,'web-attachments'))).toBe(false);
    }finally{await server.close();}
  });
  it('does not prepare attachment metadata until authorized admission and permits the same command after login',async()=>{
    const control=conversationControl();
    let calls=0;
    const {server,cookie,csrf,dir}=await authenticated({...control,submitPromptV2:async(input:Parameters<typeof control.submitPromptV2>[0],admit:()=>void)=>{
      if(!calls++)server.auth.clearSessions();
      admit();
      return control.submitPromptV2(input);
    }});
    try{
      const upload=await server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/attachments',
        headers:headers(cookie,csrf),payload:{expectedSessionGeneration:'gen',name:'test.txt',mimeType:'text/plain',data:'YQ=='}});
      const send=(cookie:string,csrf:string)=>server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/input',
        headers:headers(cookie,csrf),payload:{commandId:'same-command',text:'Hi',expectedSessionGeneration:'gen',attachments:[upload.json().id]}});
      const answer=await send(cookie,csrf);
      expect(answer.statusCode).toBe(401);
      expect(existsSync(join(dir,'web-attachment-messages'))).toBe(false);
      const login=await server.app.inject({method:'POST',url:'/api/v1/auth/exchange',
        headers:{...boundary,authorization:`Bootstrap ${server.auth.mintBootstrap()}`}});
      const again=await send(([] as string[]).concat(login.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; '),login.json().csrfToken);
      expect(again.statusCode).toBe(202);
      expect(existsSync(join(dir,'web-attachment-messages'))).toBe(true);
    }finally{await server.close();}
  });
  it('distinguishes an input accepted before logout from a rejected submission',async()=>{
    let calls=0;
    const {server,cookie,csrf}=await authenticated({
      submitPromptV2:async()=>{calls++;server.auth.clearSessions();return {state:'queued',promptId:'private-id'};},
    });
    try{
      const answer=await server.app.inject({method:'POST',url:'/api/v1/roles/Alpha/input',
        headers:headers(cookie,csrf),payload:{text:'example'}});
      expect(calls).toBe(1);
      expect(answer.statusCode).toBe(401);
      expect(answer.json().error.details?.submitted).toBe(true);
      expect(answer.body).not.toContain('private-id');
    }finally{await server.close();}
  });
  it('accepts idempotent interrupts with 202', async () => {
    const { server, cookie, csrf } = await authenticated();
    const receipt = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/interrupt',
      headers: headers(cookie, csrf),
      payload: { commandId: 'int-1' },
    });
    expect(receipt.statusCode).toBe(202);
    expect(receipt.json()).toMatchObject({ accepted: true, commandId: 'int-1' });
    await server.close();
  });

  it('authenticates generation-bound permission decisions and returns deterministic 409 stale_state', async () => {
    const { server, cookie, csrf } = await authenticated();
    const accepted = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/permissions/pending',
      headers: headers(cookie, csrf),
      payload: { commandId: 'perm-1', sessionGeneration: 'gen', optionId: 'allow' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ accepted: true, commandId: 'perm-1' });

    const stale = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/permissions/settled',
      headers: headers(cookie, csrf),
      payload: { commandId: 'perm-2', sessionGeneration: 'gen', optionId: 'allow' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('stale_state');

    const incomplete = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/permissions/pending',
      headers: headers(cookie, csrf), payload: { optionId: 'allow' },
    });
    expect(incomplete.statusCode).toBe(400);
    expect(incomplete.json().error.code).toBe('invalid_request');
    await server.close();
  });

  it('applies the Ours update only as the fixed, authenticated, generation-bound action', async () => {
    const { server, cookie, csrf } = await authenticated();
    const withoutCsrf = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/integration-update',
      headers: headers(cookie), payload: { commandId: 'upd-1', sessionGeneration: 'gen' },
    });
    expect(withoutCsrf.statusCode).toBe(403);
    const accepted = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/integration-update',
      headers: headers(cookie, csrf), payload: { commandId: 'upd-1', sessionGeneration: 'gen', command: 'compact' },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ state: 'waiting', loaded: '2.7.0', installed: '2.8.0', commandId: 'upd-1' });
    const stale = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/integration-update',
      headers: headers(cookie, csrf), payload: { commandId: 'upd-2', sessionGeneration: 'old' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('stale_state');
    const incomplete = await server.app.inject({
      method: 'POST', url: '/api/v1/roles/Alpha/integration-update',
      headers: headers(cookie, csrf), payload: { sessionGeneration: 'gen' },
    });
    expect(incomplete.statusCode).toBe(400);
    await server.close();
  });

  it('runs a native session command only as the authenticated, generation-bound command route', async () => {
    const { server, cookie, csrf } = await authenticated();
    const url = '/api/v1/roles/Alpha/native-commands';
    const withoutCsrf = await server.app.inject({ method: 'POST', url, headers: headers(cookie), payload: { commandId: 'run-0001', sessionGeneration: 'gen', command: 'compact' } });
    expect(withoutCsrf.statusCode).toBe(403);
    const accepted = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf),
      payload: { commandId: 'run-0001', sessionGeneration: 'gen', command: '/compact', args: 'keep tests' } });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ runId: 'run-0001', command: 'compact', args: 'keep tests', state: 'waiting', at: 1 });
    const terminal = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { commandId: 'run-0002', sessionGeneration: 'gen', command: 'model' } });
    expect(terminal.json().error).toMatchObject({ code: 'capability_unavailable', message: '/model works only in the terminal.' });
    const stale = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { commandId: 'run-0003', sessionGeneration: 'old', command: 'compact' } });
    expect(stale.json().error.code).toBe('stale_state');
    const invalid = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { commandId: 'run-0004', sessionGeneration: 'gen', command: 'compact', args: 7 } });
    expect(invalid.statusCode).toBe(400);
    await server.close();
  });

  it('changes a native session\'s settings only as the authenticated, generation-bound settings route', async () => {
    const { server, cookie, csrf } = await authenticated();
    const url = '/api/v1/roles/Alpha/native-settings';
    const withoutCsrf = await server.app.inject({ method: 'POST', url, headers: headers(cookie), payload: { commandId: 'set-1', sessionGeneration: 'gen', effort: 'high' } });
    expect(withoutCsrf.statusCode).toBe(403);
    const accepted = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { commandId: 'set-1', sessionGeneration: 'gen', effort: 'high' } });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ commandId: 'set-1', fields: { effort: 'high' }, state: 'applying' });
    const empty = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { commandId: 'set-2', sessionGeneration: 'gen' } });
    expect(empty.statusCode).toBe(400);
    const stale = await server.app.inject({ method: 'POST', url, headers: headers(cookie, csrf), payload: { commandId: 'set-3', sessionGeneration: 'old', model: 'm' } });
    expect(stale.json().error.code).toBe('stale_state');
    await server.close();
  });

  it('mints conversation tickets only when bound to a role', async () => {
    const { server, cookie, csrf } = await authenticated();
    const unbound = await server.app.inject({
      method: 'POST', url: '/api/v1/ws-tickets',
      headers: headers(cookie, csrf),
      payload: { purpose: 'conversation' },
    });
    expect(unbound.statusCode).toBe(400);
    const bound = await server.app.inject({
      method: 'POST', url: '/api/v1/ws-tickets',
      headers: headers(cookie, csrf),
      payload: { purpose: 'conversation', roleId: 'Alpha' },
    });
    expect(bound.statusCode).toBe(200);
    expect(bound.json().ticket).toBeTruthy();
    await server.close();
  });
});

it('compresses large negotiated pages losslessly and respects gzip opt-out', async () => {
  const { gunzipSync } = await import('node:zlib');
  const page = await conversationControl().conversationPage();
  const response = { ...page, events: Array.from({ length: 200 }, (_, i) => ({
    ...page.events[0], seq: i + 1, payload: { text: 'пример'.repeat(200) },
  })) };
  const { server, cookie } = await authenticated({ ...conversationControl(), conversationPage: async () => response });
  try {
    const read = (encoding: string) => server.app.inject({ method: 'GET', url: '/api/v1/roles/Alpha/conversation',
      headers: { ...headers(cookie), 'accept-encoding': encoding } });
    const plain = await read('gzip;q=0, br');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.json()).toEqual(response);
    const zipped = await read('br, gzip;q=0.8');
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(zipped.headers.vary).toContain('Accept-Encoding');
    expect(zipped.rawPayload.length).toBeLessThan(plain.rawPayload.length);
    expect(gunzipSync(zipped.rawPayload).equals(plain.rawPayload)).toBe(true);
  } finally { await server.app.close(); }
});
