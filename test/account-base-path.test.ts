import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountApiUrl, configuredAccountBasePath, sameAccountRealm, validateAccountBasePath, validateConfiguredAccountRealm } from '../src/account-origin.js';
import { inspectTunnelSetup, readTunnelSetupArgument, redeemTunnelSetup, verifyTunnelSetupTarget } from '../src/tunnel-setup-input.js';
import { configureWorkspacePort, decodeWorkspacePayload } from '../src/workspace-enrollment.js';
import { CAPABILITIES } from '../src/capabilities.js';

// Two account deployments share https://app.ours.network: root ('') and isolated nightly ('/nightly').
const appOrigin = 'https://app.ours.network';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const challenge = { nonce: 'n'.repeat(43), workspaceId: 'w'.repeat(43), accountId: 'a'.repeat(43), expiresAt: Date.now() + 600_000 };
const rootPayload = { version: 1, appOrigin, hostname: 'home.ours-tunnel.com', connectorToken: 'connector-secret', challenge };
const nightlyPayload = { ...rootPayload, accountBasePath: '/nightly' };
const v2 = { version: 2, appOrigin, code: 'c'.repeat(43), expiresAt: Date.now() + 600_000 };
const v3 = { version: 3, appOrigin, accountBasePath: '/nightly', code: 'c'.repeat(43), expiresAt: Date.now() + 600_000 };
const noNetwork = (async () => { throw Error('NETWORK MUST NOT RUN'); }) as unknown as typeof fetch;
function recorder(answer: (url: string) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const request = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url); }) as unknown as typeof fetch;
  return { calls, request };
}
function asNightly() { vi.stubEnv('OURS_ACCOUNT_BASE_PATH', '/nightly'); }

beforeEach(() => { vi.stubEnv('OURS_ACCOUNT_ORIGIN', appOrigin); vi.stubEnv('OURS_WORKSPACE_HOST', rootPayload.hostname); vi.stubEnv('OURS_ACCOUNT_BASE_PATH', undefined); });
afterEach(() => vi.unstubAllEnvs());

describe('account base path', () => {
  it('declares the account-base-path-v1 capability', () => {
    expect(CAPABILITIES).toContain('account-base-path-v1');
  });

  it('accepts only the root and /nightly deployments, from records and from the trusted environment', () => {
    expect(validateAccountBasePath(undefined)).toBe('');
    expect(validateAccountBasePath('')).toBe('');
    expect(validateAccountBasePath('/nightly')).toBe('/nightly');
    for (const value of ['/nightly/', 'nightly', '/Nightly', '/stable', '/nightly/..', '/./nightly', '/%2Fnightly', '/nightly%2F', '//nightly', '/nightly?x', '/nightly#x', 'https://app.ours.network/nightly', 0, null, ['/nightly']])
      expect(() => validateAccountBasePath(value), String(value)).toThrow('Unsupported account base path');
    expect(configuredAccountBasePath()).toBe('');
    vi.stubEnv('OURS_ACCOUNT_BASE_PATH', ''); expect(configuredAccountBasePath()).toBe('');
    asNightly(); expect(configuredAccountBasePath()).toBe('/nightly');
    vi.stubEnv('OURS_ACCOUNT_BASE_PATH', '/nightly/'); expect(() => configuredAccountBasePath()).toThrow();
  });

  it('requires origin AND base path to match the trusted environment', () => {
    expect(validateConfiguredAccountRealm(appOrigin, undefined)).toEqual({ appOrigin, accountBasePath: '' });
    expect(() => validateConfiguredAccountRealm(appOrigin, '/nightly')).toThrow();
    asNightly();
    expect(validateConfiguredAccountRealm(appOrigin, '/nightly')).toEqual({ appOrigin, accountBasePath: '/nightly' });
    expect(() => validateConfiguredAccountRealm(appOrigin, undefined)).toThrow();
    expect(() => validateConfiguredAccountRealm('https://other.example', '/nightly')).toThrow();
  });

  it('builds account API URLs from origin plus path and compares realms on both', () => {
    expect(accountApiUrl({ appOrigin }, 'workspace-install-redeem')).toBe('https://app.ours.network/account-api/workspace-install-redeem');
    expect(accountApiUrl({ appOrigin, accountBasePath: '/nightly' }, 'workspace-install-redeem')).toBe('https://app.ours.network/nightly/account-api/workspace-install-redeem');
    expect(() => accountApiUrl({ appOrigin, accountBasePath: '/x' }, 'r')).toThrow();
    expect(sameAccountRealm({ appOrigin }, { appOrigin, accountBasePath: '' } as never)).toBe(true);
    expect(sameAccountRealm({ appOrigin }, { appOrigin, accountBasePath: '/nightly' })).toBe(false);
  });

  it('keeps the root v2 grant exact and accepts v3 only for /nightly with the matching environment', () => {
    expect(readTunnelSetupArgument(encode(v2))).toBe(encode(v2));
    expect(() => readTunnelSetupArgument(encode(v3))).toThrow(/different account deployment/);
    asNightly();
    expect(readTunnelSetupArgument(encode(v3))).toBe(encode(v3));
    expect(() => readTunnelSetupArgument(encode(v2))).toThrow(/different account deployment/);
    for (const bad of [
      { ...v3, accountBasePath: '/nightly/' }, { ...v3, accountBasePath: '' }, { ...v3, accountBasePath: '/stable' }, { ...v3, accountBasePath: '/%2e%2e' },
      { ...v2, accountBasePath: '/nightly' }, { ...v3, version: 4 }, { ...v3, extra: 1 }, (({ accountBasePath, ...rest }) => rest)(v3),
    ]) expect(() => readTunnelSetupArgument(encode(bad)), JSON.stringify(bad)).toThrow(/invalid or expired/);
  });

  it('refuses a cross-deployment grant before any network request', async () => {
    await expect(redeemTunnelSetup(encode(v3), noNetwork)).rejects.toThrow(/different account deployment/);
    await expect(inspectTunnelSetup(encode(v3), noNetwork)).rejects.toThrow(/different account deployment/);
    asNightly();
    await expect(redeemTunnelSetup(encode(v2), noNetwork)).rejects.toThrow(/different account deployment/);
    await expect(inspectTunnelSetup(encode(v2), noNetwork)).rejects.toThrow(/different account deployment/);
  });

  it('inspects and redeems a v3 grant under /nightly with an origin-only Origin header', async () => {
    asNightly();
    const inspect = recorder(() => new Response(JSON.stringify({ workspaceId: challenge.workspaceId })));
    const target = await inspectTunnelSetup(encode(v3), inspect.request);
    expect(inspect.calls.map(c => c.url)).toEqual(['https://app.ours.network/nightly/account-api/workspace-install-inspect']);
    expect((inspect.calls[0].init.headers as Record<string, string>).Origin).toBe(appOrigin);
    expect(target).toEqual({ workspaceId: challenge.workspaceId, appOrigin, accountBasePath: '/nightly' });

    const redeem = recorder(() => new Response(JSON.stringify({ payload: encode(nightlyPayload) })));
    const payload = await redeemTunnelSetup(encode(v3), redeem.request);
    expect(redeem.calls.map(c => c.url)).toEqual(['https://app.ours.network/nightly/account-api/workspace-install-redeem']);
    expect((redeem.calls[0].init.headers as Record<string, string>).Origin).toBe(appOrigin);
    expect(JSON.parse(String(redeem.calls[0].init.body))).toEqual({ code: v3.code });
    expect(payload.accountBasePath).toBe('/nightly');
    expect(() => verifyTunnelSetupTarget(target, payload)).not.toThrow();
    expect(() => verifyTunnelSetupTarget({ workspaceId: challenge.workspaceId, appOrigin }, payload)).toThrow('differs');
  });

  it('refuses a redeemed payload whose deployment differs from the grant', async () => {
    asNightly();
    await expect(redeemTunnelSetup(encode(v3), recorder(() => new Response(JSON.stringify({ payload: encode(rootPayload) }))).request)).rejects.toThrow(/invalid or expired|mismatch/);
    vi.stubEnv('OURS_ACCOUNT_BASE_PATH', undefined);
    await expect(redeemTunnelSetup(encode(v2), recorder(() => new Response(JSON.stringify({ payload: encode(nightlyPayload) }))).request)).rejects.toThrow(/invalid or expired|mismatch/);
  });

  it('decodes the inner payload: field omitted for root, exactly /nightly otherwise, matching the environment', () => {
    expect('accountBasePath' in decodeWorkspacePayload(encode(rootPayload))).toBe(false);
    expect(() => decodeWorkspacePayload(encode(nightlyPayload))).toThrow();
    expect(() => decodeWorkspacePayload(encode({ ...rootPayload, accountBasePath: '' }))).toThrow();
    asNightly();
    expect(decodeWorkspacePayload(encode(nightlyPayload)).accountBasePath).toBe('/nightly');
    expect(() => decodeWorkspacePayload(encode(rootPayload))).toThrow();
    expect(() => decodeWorkspacePayload(encode({ ...nightlyPayload, accountBasePath: '/nightly/..' }))).toThrow();
  });

  it('configures the tunnel target under the recorded deployment path', async () => {
    for (const [realm, url] of [[{}, 'https://app.ours.network/account-api/workspace-tunnel-configure'], [{ accountBasePath: '/nightly' as const }, 'https://app.ours.network/nightly/account-api/workspace-tunnel-configure']] as const) {
      const configure = recorder(() => new Response(JSON.stringify({ configured: true, status: 'bound' })));
      await configureWorkspacePort({ appOrigin, challenge, ...realm }, 'h'.repeat(43), 49_271, configure.request);
      expect(configure.calls.map(c => c.url)).toEqual([url]);
      expect((configure.calls[0].init.headers as Record<string, string>).Origin).toBe(appOrigin);
      expect(JSON.parse(String(configure.calls[0].init.body))).toEqual({ workspaceId: challenge.workspaceId, accountId: challenge.accountId, nonce: challenge.nonce, hostWorkspaceId: 'h'.repeat(43), port: 49_271 });
    }
  });
});
