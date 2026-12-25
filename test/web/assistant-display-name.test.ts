import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { agentProofPath } from '../../src/assistant-chat/agent-policy.js';
import { defaultConfigPath } from '../../src/paths.js';
import * as caller from '../../src/fleet-caller.js';
it('personalizes only the current Assistant with CSRF, revision and retry checks', async () => {
  const { home, ready } = await provision();
  const agent = await ready('Assistant', 'Assistant@' + 'c'.repeat(64));
  const path = agentProofPath(agent.member) + '.display';
  const config = readFileSync(defaultConfigPath(), 'utf8');
  const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
  const dir = join(home, 'auth');
  mkdirSync(dir);
  const server = await buildWebServer({} as any, boundary, {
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

    const url = '/api/v1/agents/Assistant/profile/display-name';
    const get = () => app.inject({ method: 'GET', url, headers });
    const post = (payload: object) => app.inject({ method: 'POST', url, headers, payload });
    const first = await get();
    expect(first.statusCode, first.body).toBe(200);
    expect(existsSync(path)).toBe(false);
    const input = { ...first.json(), name: '  O\u0301ri 🤖  ' };
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { cookie, host: boundary.host, origin: boundary.origin },
          payload: input,
        })
      ).statusCode,
    ).toBe(403);
    for (const name of ['bad\nline', 'abc\u202e', 'x'.repeat(100)])
      expect((await post({ ...input, name })).statusCode).toBe(400);
    const result = await post(input);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().name).toBe('Óri 🤖');
    expect((await post(input)).json()).toEqual(result.json());
    expect((await post({ ...input, name: 'Other' })).statusCode).toBe(409);
    const reset = await post({ ...result.json(), name: '' });
    expect(reset.json().name).toBe('');
    const next = await post({ ...reset.json(), name: 'مساعد' });
    expect(next.json().name).toBe('مساعد');
    const deny = vi
      .spyOn(caller, 'verifiedFleetCaller')
      .mockReturnValue({ caller: 'Reader', stateDir: 'test' });
    try {
      expect((await post({ ...next.json(), name: 'Other' })).statusCode).toBe(403);
    } finally {
      deny.mockRestore();
    }
    writeFileSync(
      join(agent.vault, 'instance.json'),
      JSON.stringify({ role: 'Assistant', instance: 'new', temporary: false }),
    );
    writeFileSync(
      join(agent.vault, 'state.json'),
      JSON.stringify({ ...agent.state, instance: 'new' }),
    );
    expect((await get()).json().name).toBe('');
    expect((await post({ ...next.json(), name: 'Old' })).statusCode).toBe(409);
    expect(readFileSync(defaultConfigPath(), 'utf8')).toBe(config);
  } finally {
    await server.close();
  }
}, 20000);
