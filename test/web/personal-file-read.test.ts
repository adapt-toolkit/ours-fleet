import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { SessionControlError } from '../../src/session/types.js';
import { agentChatSettings, activateAgentChat, changeChatSettings } from '../../src/assistant-chat/agent-scope.js';

const boundary = { origin: 'http://127.0.0.1:49274', host: '127.0.0.1:49274' };
const marker = 'PRIVATE-FILE';
const path = '/home/agent/report.md';

async function open() {
  const fixture = await provision();
  const bytes = {
    name: 'report.md',
    mime: 'text/markdown',
    size: marker.length,
    data: Buffer.from(marker).toString('base64'),
  };
  const read = vi.fn(async (_request: unknown, _signal?: AbortSignal) => bytes);
  const running = {
    alive: true, readiness: 'running', backend: 'acp', sessionId: 'session-now', generation: 'generation-now',
  };
  const describe = vi.fn(async () => ({ features: ['file_references_v1'], snapshot: running }));
  const transcript = vi.fn(async () => ({ text: marker }));
  const dir = join(fixture.home, 'auth');
  mkdirSync(dir);
  const server = await buildWebServer(
    {
      repository: {
        list: async () => [],
        get: async (id: string) => ({ id }),
        stateDir: () => fixture.first.runtime.dir,
      },
      session: async () => ({
        describe, readFileReference: read, conversationPage: transcript, recentOutput: transcript,
      }),
      logs: { source: () => ({ tail: transcript }) },
    } as any,
    boundary,
    { auth: new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir)) },
  );
  const exchange = await server.app.inject({
    method: 'POST',
    url: '/api/v1/auth/exchange',
    headers: { ...boundary, authorization: 'Bootstrap ' + server.auth.bootstrapSecret },
  });
  const headers: Record<string, string> = {
    ...boundary,
    cookie: ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map((v) => v.split(';')[0]).join('; '),
    'x-csrf-token': exchange.json().csrfToken,
  };
  const request = (role: string, payload: object, custom = headers, route = 'files/read') =>
    server.app.inject({ method: 'POST', url: `/api/v1/roles/${role}/${route}`, headers: custom, payload });
  const get = (url: string) => server.app.inject({ method: 'GET', url: '/api/v1' + url, headers });
  const capabilities = async (role: string) => (await get(`/agents/${role}/personal/capabilities`)).json();
  return { ...fixture, server, read, describe, running, transcript, headers, request, get, capabilities };
}

it('opens one host file for the live personal scope and resolves the session on the host', async () => {
  const t = await open();
  try {
    const shown = await t.capabilities('Analyst');
    expect(shown).toMatchObject({ mode: 'personal', canOpenFiles: true });
    expect(JSON.stringify(shown)).not.toMatch(/session-now|generation-now/);
    const payload = { path, scopeToken: shown.scopeToken, maxBytes: 1024 };
    const reply = await t.request('Analyst', payload);
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.body).toBe(marker);
    expect(reply.headers['content-disposition']).toContain('attachment');
    expect(reply.headers['cache-control']).toBe('private, no-store');
    expect(t.read.mock.calls[0][0]).toEqual({
      path, maxBytes: 1024, sourceBackend: 'acp',
      sourceSessionId: 'session-now', expectedSessionGeneration: 'generation-now',
    });
    // The conversation continues after a restart, so an old message still opens its file.
    const next = await t.ready('Analyst', t.first.runtime.cid, 2, t.first.state.instance);
    activateAgentChat(next.runtime, next.member);
    Object.assign(t.running, { backend: 'codex-app-server', sessionId: 'session-next', generation: 'generation-next' });
    expect((await t.request('Analyst', payload)).body).toBe(marker);
    expect(t.read.mock.calls[1][0]).toMatchObject({
      sourceBackend: 'codex-app-server', sourceSessionId: 'session-next', expectedSessionGeneration: 'generation-next',
    });
  } finally {
    await t.server.close();
  }
});

it('refuses a read without the exact live scope, the Owner session or CSRF', async () => {
  const t = await open();
  try {
    const { scopeToken } = await t.capabilities('Analyst');
    const other = (await t.capabilities('Reader')).scopeToken;
    const session = { sourceBackend: 'acp', sourceSessionId: 'session-now', expectedSessionGeneration: 'generation-now' };
    for (const payload of [
      { path, ...session },
      { path, ...session, scopeToken: other },
      { path, scopeToken: '' },
      { path, scopeToken: [scopeToken] },
    ]) {
      const reply = await t.request('Analyst', payload);
      expect(reply.statusCode, JSON.stringify(payload)).toBe(403);
      expect(reply.body).not.toContain(marker);
    }
    expect((await t.request('Analyst', { scopeToken })).statusCode).toBe(400);
    expect((await t.request('Analyst', { path, scopeToken }, boundary as any)).statusCode).toBe(401);
    expect((await t.request('Analyst', { path, scopeToken }, { ...t.headers, 'x-csrf-token': 'bad' })).statusCode).toBe(403);
    // A mission agent has no personal scope to prove.
    expect((await t.request('Mission', { path, scopeToken })).statusCode).toBe(409);
    expect(t.read).not.toHaveBeenCalled();
  } finally {
    await t.server.close();
  }
});

it('keeps every other transcript route closed to a caller with the scope token', async () => {
  const t = await open();
  try {
    const { scopeToken } = await t.capabilities('Analyst');
    for (const route of ['input', 'model-settings', 'native-settings', 'native-commands'])
      expect((await t.request('Analyst', { scopeToken }, t.headers, route)).statusCode, route).toBe(403);
    for (const route of ['conversation', 'output', 'logs', 'attachments/old', 'artifacts/old']) {
      const reply = await t.get(`/roles/Analyst/${route}?scopeToken=${scopeToken}`);
      expect(reply.statusCode, route).toBe(403);
      expect(reply.body).not.toContain(marker);
    }
    expect(t.transcript).not.toHaveBeenCalled();
  } finally {
    await t.server.close();
  }
});

it('withholds a file when the chat closes during the read', async () => {
  const t = await open();
  try {
    const { scopeToken } = await t.capabilities('Analyst');
    const result = await t.read({});
    t.read.mockImplementationOnce(async () => {
      changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
      return result;
    });
    const reply = await t.request('Analyst', { path, scopeToken });
    expect(reply.statusCode).toBe(403);
    expect(reply.body).not.toContain(marker);
    expect(reply.headers['content-disposition']).toBeUndefined();
    expect(await t.capabilities('Analyst')).toMatchObject({ mode: 'paused', canOpenFiles: false });
    expect((await t.request('Analyst', { path, scopeToken })).statusCode).toBe(403);
  } finally {
    await t.server.close();
  }
});

it('says that the agent is not running before, at the start of and during a read', async () => {
  const t = await open();
  try {
    const { scopeToken } = await t.capabilities('Analyst');
    const gone = () => Promise.reject(new SessionControlError('control-unavailable', 'cannot read the role control token'));
    const stopped = async () => {
      const reply = await t.request('Analyst', { path, scopeToken });
      expect(reply.statusCode).toBe(409);
      expect(reply.json().error.message).toBe('This agent is not running. Open the file again when it is online.');
    };
    t.describe.mockImplementationOnce(gone);
    await stopped();
    t.running.readiness = 'starting';
    await stopped();
    expect(t.read).not.toHaveBeenCalled();
    t.running.readiness = 'idle';
    t.read.mockImplementationOnce(gone);
    await stopped();
  } finally {
    await t.server.close();
  }
});
