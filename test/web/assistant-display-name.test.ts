import { agentId } from '../fixtures/agent-id.mjs';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { agentProofPath } from '../../src/assistant-chat/agent-policy.js';
import { defaultConfigPath } from '../../src/paths.js';

it('ignores preserved Assistant aliases and retires read and write routes', async () => {
  const { home, ready } = await provision();
  const agent = await ready('Assistant', agentId('Assistant') + '@' + 'c'.repeat(64));
  const path = agentProofPath(agent.member) + '.display';
  const config = readFileSync(defaultConfigPath(), 'utf8');
  const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
  const dir = join(home, 'auth');
  mkdirSync(dir);
  const server = await buildWebServer(
    { query: { list: async () => [{ role: { id: 'Assistant' } }] } } as any,
    boundary,
    {
      auth: new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir)),
    },
  );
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

    const url = '/api/v1/agents/Assistant/profile/display-name';
    const get = () => app.inject({ method: 'GET', url, headers });
    const post = (payload: object) => app.inject({ method: 'POST', url, headers, payload });
    const saved = JSON.stringify({
      instance: agent.state.instance,
      revision: 'r1',
      name: 'Old alias',
    });
    writeFileSync(path, saved);
    expect((await get()).statusCode).toBe(404);
    expect((await post({ name: 'Other' })).statusCode).toBe(404);
    const roles = await app.inject({ method: 'GET', url: '/api/v1/roles', headers });
    expect(roles.statusCode).toBe(200);
    expect(roles.body).not.toContain('Old alias');
    expect(readFileSync(path, 'utf8')).toBe(saved);
    expect(readFileSync(defaultConfigPath(), 'utf8')).toBe(config);
  } finally {
    await server.close();
  }
}, 20000);
