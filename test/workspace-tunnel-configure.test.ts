import { describe, expect, it } from 'vitest';
import { configureWorkspacePort } from '../src/workspace-enrollment.js';

// D-4: the workspace is bound by configuring the tunnel target with the single-use setup challenge.
const challenge = { nonce: 'n'.repeat(43), workspaceId: 'w'.repeat(43), accountId: 'a'.repeat(43), expiresAt: Date.now() + 600_000 };
const payload = { appOrigin: 'https://app.ours.network', challenge };

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, request };
}

describe('configureWorkspacePort', () => {
  it('posts exactly {workspaceId, accountId, nonce, hostWorkspaceId, port} and accepts {configured, status: bound}', async () => {
    const f = fake(200, { configured: true, status: 'bound' });
    await configureWorkspacePort(payload, 'h'.repeat(43), 49_271, f.request);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe('https://app.ours.network/account-api/workspace-tunnel-configure');
    expect(f.calls[0].init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({
      workspaceId: challenge.workspaceId, accountId: challenge.accountId, nonce: challenge.nonce,
      hostWorkspaceId: 'h'.repeat(43), port: 49_271,
    });
  });

  it('refuses an unconfirmed binding', async () => {
    await expect(configureWorkspacePort(payload, 'h', 1, fake(200, { configured: true }).request)).rejects.toThrow(/did not confirm/);
    await expect(configureWorkspacePort(payload, 'h', 1, fake(200, { configured: false, status: 'bound' }).request)).rejects.toThrow(/did not confirm/);
  });

  it('names invalid_challenge (401) and workspace_already_bound (409)', async () => {
    await expect(configureWorkspacePort(payload, 'h', 1, fake(401, { error: 'invalid_challenge' }).request)).rejects.toThrow(/invalid_challenge/);
    await expect(configureWorkspacePort(payload, 'h', 1, fake(409, { error: 'workspace_already_bound' }).request)).rejects.toThrow(/workspace_already_bound/);
    await expect(configureWorkspacePort(payload, 'h', 1, fake(503, {}).request)).rejects.toThrow(/HTTP 503/);
  });

  it('reports invalid_enrollment_receipt (401) as an incompatible account App, not an expired code', async () => {
    const error = await configureWorkspacePort(payload, 'h', 1, fake(401, { error: 'invalid_enrollment_receipt' }).request).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/invalid_enrollment_receipt/);
    expect(error.message).toMatch(/account App .*(older|incompatible)/i);
    expect(error.message).toMatch(/Update and restart the account App backend to a version compatible with this Fleet before retrying setup/);
    expect(error.message).not.toMatch(/consumed|not used/i);
    expect(error.message).not.toMatch(/expired|already used|fresh setup command/i);
  });

  it('keeps the expired-or-used guidance only for invalid_challenge (401)', async () => {
    await expect(configureWorkspacePort(payload, 'h', 1, fake(401, { error: 'invalid_challenge' }).request)).rejects.toThrow(/expired or was already used/);
  });

  it('reports any other 401 without asserting expiry and without echoing the response', async () => {
    const secret = 'tok_SECRET_value_123';
    const bodies: Array<() => Response> = [
      () => new Response(JSON.stringify({ error: secret, token: secret }), { status: 401 }),
      () => new Response(JSON.stringify({ error: { secret } }), { status: 401 }),
      () => new Response('<html>' + secret + '</html>', { status: 401 }),
      () => new Response(JSON.stringify({ error: 'invalid_challenge', pad: 'x'.repeat(100_000) }), { status: 401 }),
      () => new Response(null, { status: 401 }),
    ];
    for (const make of bodies) {
      const request = (async () => make()) as unknown as typeof fetch;
      const error = await configureWorkspacePort(payload, 'h', 1, request).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/HTTP 401/);
      expect(error.message).not.toMatch(/expired|already used|invalid_challenge|invalid_enrollment_receipt/i);
      expect(error.message).not.toContain(secret);
    }
  });
});
