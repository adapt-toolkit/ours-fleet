import { mkdtempSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Exec } from '../src/exec.js';
import {
  clearPendingTunnelSetup, readPendingTunnelSetup, requiredPortAfterExpiry, savePendingTunnelSetup, setupTunnelPreflight, type PendingTunnelSetup,
} from '../src/setup-tunnel-preflight.js';

const answers = (overrides: Record<string, { code: number; stdout?: string; stderr?: string }> = {}) => {
  const calls: string[] = [];
  const exec: Exec = async (command, args) => {
    calls.push([command, ...args].join(' '));
    const answer = overrides[[command, ...args].join(' ')] ?? overrides[command] ?? (command === 'cloudflared' ? { code: 0, stdout: args[0] === '--version' ? 'cloudflared version 2026.10.2 (built fixture)' : 'OPTIONS:\n   --token-file value\n' } : { code: 0 });
    return { code: answer.code, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
  };
  return { exec, calls };
};

describe('tunnel setup preflight', () => {
  it('accepts a host with a reachable user service manager and a current cloudflared', async () => {
    const { exec, calls } = answers();
    await setupTunnelPreflight({ exec, platform: 'linux', node: '22.23.4' });
    expect(calls).toEqual(['systemctl --user show-environment', 'cloudflared --version', 'cloudflared tunnel run --help']);
  });
  it('refuses an old Node.js before asking the host anything', async () => {
    const { exec, calls } = answers();
    await expect(setupTunnelPreflight({ exec, platform: 'linux', node: '22.12.0' })).rejects.toThrow(/Node\.js 22\.12\.0 is not permitted.*not bound/);
    expect(calls).toEqual([]);
  });
  it('explains an unreachable user service manager', async () => {
    const { exec } = answers({ systemctl: { code: 1, stderr: 'Failed to connect to bus: No medium found\n' } });
    await expect(setupTunnelPreflight({ exec, platform: 'linux', node: '24.22.1' })).rejects.toThrow(/user service manager is not reachable.*Failed to connect to bus: No medium found.*enable-linger.*not bound/s);
  });
  it('does not require systemd on macOS', async () => {
    const { exec, calls } = answers({ systemctl: { code: 127 } });
    await setupTunnelPreflight({ exec, platform: 'darwin', node: '22.23.4' });
    expect(calls).toEqual(['cloudflared --version', 'cloudflared tunnel run --help']);
  });
  it('refuses a missing or too old cloudflared', async () => {
    await expect(setupTunnelPreflight({ ...answers({ cloudflared: { code: 127 } }), platform: 'darwin', node: '22.23.4' })).rejects.toThrow(/cloudflared could not be verified \(not found\).*2026\.10\.2 or later.*emudhra-certificate-compromise.*update-cloudflared.*not bound/);
    await expect(setupTunnelPreflight({ ...answers({ 'cloudflared tunnel run --help': { code: 0, stdout: 'OPTIONS:\n   --token value\n' } }), platform: 'darwin', node: '22.23.4' })).rejects.toThrow(/too old.*--token-file/);
    await expect(setupTunnelPreflight({ ...answers({ 'cloudflared tunnel run --help': { code: 1, stderr: 'unknown command; see --token-file' } }), platform: 'darwin', node: '22.23.4' })).rejects.toThrow(/too old/);
  });
  it.each([
    ['cloudflared version 2026.10.1', /cloudflared version 2026\.10\.1 is not permitted/],
    ['cloudflared version 2026.7.2 (built 2026-07-15-1200 UTC)\n', /cloudflared version 2026\.7\.2 is not permitted/],
    ['cloudflared version 2026.9.10', /cloudflared version 2026\.9\.10 is not permitted/],
    ['cloudflared version 2026.10.2-rc.1', /cloudflared with an unrecognized version is not permitted/],
    ['garbage', /cloudflared with an unrecognized version is not permitted/],
  ])('refuses unsafe or unverified connector %j before checking features', async (stdout, found) => {
    const {exec,calls}=answers({'cloudflared --version':{code:0,stdout}});
    const refusal = setupTunnelPreflight({exec,platform:'darwin',node:'22.23.4'});
    await expect(refusal).rejects.toThrow(found);
    await expect(refusal).rejects.toThrow(/2026\.10\.2 or later.*cloudflare\.com\/emudhra-certificate-compromise.*update-cloudflared.*not bound/);
    expect(calls).toEqual(['cloudflared --version']);
  });
  it('refuses a failing or timed-out version check before checking features', async () => {
    const {exec,calls}=answers({'cloudflared --version':{code:1,stderr:'killed'}});
    await expect(setupTunnelPreflight({exec,platform:'darwin',node:'22.23.4'})).rejects.toThrow(/cloudflared could not be verified \(version check failed\).*not bound/);
    expect(calls).toEqual(['cloudflared --version']);
  });
  it.each(['22.23.3', '24.22.0', '26.12.0', '25.9.0', '27.0.0-pre'])('refuses unpatched or unsupported Node.js %s before asking the host anything', async node => {
    const { exec, calls } = answers();
    await expect(setupTunnelPreflight({ exec, platform: 'linux', node })).rejects.toThrow(new RegExp(`Node\\.js ${node.replace(/\./g, '\\.')} is not permitted.*CVE-2026-111497.*not bound`));
    expect(calls).toEqual([]);
  });

});

describe('unfinished tunnel setup record', () => {
  const pending: PendingTunnelSetup = {
    appOrigin: 'https://app.ours-tunnel.com', origin: 'https://alex-home.ours-tunnel.com', hostWorkspaceId: 'h'.repeat(43),
    challenge: { nonce: 'n'.repeat(43), workspaceId: 'w'.repeat(43), accountId: 'a'.repeat(43), expiresAt: 1_800_000_000_000 },
    configuration: '/home/alex/fleet.yaml',
  };
  let previousHome: string | undefined;
  beforeEach(() => { previousHome = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = mkdtempSync(join(tmpdir(), 'ours-fleet-pending-')); });
  afterEach(() => { if (previousHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previousHome; });

  it('only assumes the default tunnel target after expiry when no other port was ever requested', () => {
    expect(requiredPortAfterExpiry(pending)).toBe(49_271);
    expect(requiredPortAfterExpiry({ ...pending, requestedPorts: [49_271, 49_271] })).toBe(49_271);
    expect(() => requiredPortAfterExpiry({ ...pending, requestedPorts: [51_000] })).toThrow(/unknown whether the tunnel points at port 51000 or 49271/);
    // A later default request does not prove an earlier lost one was replaced.
    expect(() => requiredPortAfterExpiry({ ...pending, requestedPorts: [51_000, 49_271] })).toThrow(/unknown whether the tunnel points at port 51000 or 49271/);
  });
  it('reports that there is nothing to finish', () => {
    expect(() => readPendingTunnelSetup()).toThrow(/No unfinished tunnel setup/);
  });
  it('keeps a private record until setup is finished and holds no connector credential', async () => {
    const { stateRoot } = await import('../src/paths.js');
    const { mkdirSync, readFileSync } = await import('node:fs');
    mkdirSync(join(stateRoot(), 'workspace'), { recursive: true, mode: 0o700 });
    savePendingTunnelSetup(pending);
    const path = join(stateRoot(), 'workspace', 'pending-setup.json');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8'))).sort()).toEqual(['appOrigin', 'challenge', 'configuration', 'hostWorkspaceId', 'origin']);
    expect(readPendingTunnelSetup()).toEqual(pending);
    for (const mode of [0o644, 0o664]) { chmodSync(path, mode); expect(readPendingTunnelSetup()).toEqual(pending); } // M1
    writeFileSync(path, '{}\n', { mode: 0o600 }); chmodSync(path, 0o600);
    expect(() => readPendingTunnelSetup()).toThrow(/invalid/);
    clearPendingTunnelSetup();
    expect(() => readPendingTunnelSetup()).toThrow(/No unfinished tunnel setup/);
  });
  it('keeps the isolated account deployment path for resume and refuses any other path', async () => {
    const { stateRoot } = await import('../src/paths.js');
    const { mkdirSync, readFileSync } = await import('node:fs');
    mkdirSync(join(stateRoot(), 'workspace'), { recursive: true, mode: 0o700 });
    const nightly: PendingTunnelSetup = { ...pending, accountBasePath: '/nightly' };
    savePendingTunnelSetup(nightly);
    const path = join(stateRoot(), 'workspace', 'pending-setup.json');
    expect(JSON.parse(readFileSync(path, 'utf8')).accountBasePath).toBe('/nightly');
    expect(readPendingTunnelSetup()).toEqual(nightly);
    for (const accountBasePath of ['', '/nightly/', '/stable', null, 1]) {
      writeFileSync(path, JSON.stringify({ ...pending, accountBasePath }) + '\n', { mode: 0o600 });
      expect(() => readPendingTunnelSetup(), String(accountBasePath)).toThrow(/invalid/);
    }
    clearPendingTunnelSetup();
  });
});

it('resumes confirmed nondefault target after code issuance failure and expiry',()=>{
  expect(requiredPortAfterExpiry({appOrigin:'https://app.ours.network',origin:'https://host.ours-tunnel.com',hostWorkspaceId:'host',configuration:'/private/fleet.yaml',challenge:{nonce:'n'.repeat(43),workspaceId:'w'.repeat(43),accountId:'a'.repeat(43),expiresAt:0},requestedPorts:[49272],confirmedPort:49272})).toBe(49272);
});
