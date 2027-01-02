import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { doctor } from '../src/doctor.js';
import type { Exec } from '../src/exec.js';
import { makeLaunchdBackend } from '../src/supervisor/launchd.js';
import {
  describeRegistration, refreshServiceRegistrations, registrationDrift, serviceRestartHints,
} from '../src/supervisor/registration-refresh.js';
import { WatchdogServiceManager } from '../src/watchdog/service.js';
import { launchdPlist, WebServiceManager } from '../src/web/service.js';

const answer = (code: number, stdout = '', stderr = ''): Exec => async () => ({ code, stdout, stderr });
/** The three services' status text and the supervisor's liveness for one launchctl answer. */
async function views(exec: Exec) {
  const host = makeLaunchdBackend(exec);
  return {
    texts: [await host.status('fleet'), await new WebServiceManager({ platform: 'darwin', exec }).status(),
      await new WatchdogServiceManager(exec, 'darwin').status()],
    liveness: (await host.liveness('fleet')).state,
  };
}

describe('launchd service status', () => {
  it('reports a denied probe as unknown, never as not loaded', async () => {
    const { texts, liveness } = await views(answer(1, '', 'Operation not permitted'));
    expect(liveness).toBe('unknown');
    for (const text of texts) {
      expect(text).toMatch(/^unknown: .*Operation not permitted/);
      expect(text).not.toContain('not loaded');
    }
  });

  it('reports a job launchd does not know as not loaded', async () => {
    const { texts, liveness } = await views(answer(113, '', 'Could not find service "x" in domain for port'));
    expect(liveness).toBe('stopped');
    for (const text of texts) expect(text).toMatch(/^not loaded \(network\.ours\.fleet/);
  });

  it('shows a loaded job that waits for its restart', async () => {
    const { texts, liveness } = await views(answer(0, 'gui/501/x = {\n\tstate = waiting\n}\n'));
    expect(liveness).toBe('running');
    for (const text of texts) expect(text).toContain('state = waiting');
  });
});

describe('the release a launchd service runs', () => {
  let root: string, oldCli: string, newCli: string;
  const cli = (release: string) => join(root, release, 'node_modules', '@ours.network', 'fleet', 'dist', 'cli.js');
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'launchd-release-'));
    oldCli = cli('old release'); newCli = cli('new release');
    for (const path of [oldCli, newCli]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); }
    const agents = join(root, 'Library', 'LaunchAgents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'network.ours.fleet.web.plist'), launchdPlist('/usr/local/bin/node', newCli, 49_271, undefined, {}, {}));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const loaded = (script: string) => answer(0, 'gui/501/network.ours.fleet.web = {\n\tstate = running\n'
    + `\targuments = {\n\t\t/usr/local/bin/node\n\t\t${script}\n\t\tweb\n\t}\n\n\tpid = 4711\n}\n`);
  const web = async (exec: Exec) => (await refreshServiceRegistrations({
    binPath: newCli, write: false, platform: 'darwin', homeDir: root, exec })).find(row => row.service === 'web')!;

  it('confirms the current release from the loaded job', async () => {
    const row = await web(loaded(newCli));
    expect(row).toMatchObject({ state: 'current', running: 'current' });
    expect(describeRegistration(row)).not.toMatch(/could not be verified|until restarted/);
  });

  it('reports drift when the definition is new but the loaded job still runs the old release', async () => {
    const row = await web(loaded(oldCli));
    expect(row).toMatchObject({ state: 'current', running: 'stale' });
    expect(registrationDrift([row])).toEqual([row]);
  });

  it.each([
    ['launchd does not know the job', answer(113, '', 'Could not find service'), 'stopped'],
    ['the job has no process', answer(0, '\tstate = waiting\n'), 'stopped'],
    ['the probe is denied', answer(1, '', 'Operation not permitted'), 'unknown'],
    ['launchd prints no arguments', answer(0, '\tstate = running\n\tpid = 4711\n'), 'unknown'],
  ] as Array<[string, Exec, string]>)('when %s', async (_when, exec, running) => {
    expect((await web(exec)).running).toBe(running);
  });

  it('says that an unverified release is unverified, without calling it drift', async () => {
    const exec = answer(1, '', 'Operation not permitted');
    const row = await web(exec);
    expect(describeRegistration(row)).toContain('the running release could not be verified');
    expect(registrationDrift([row])).toEqual([]);
    const unreachable = async () => { throw new Error('no daemon in this test'); };
    const check = (await doctor({ serviceRegistration: { binPath: newCli, homeDir: root } }, exec, 'darwin', unreachable, unreachable))
      .checks.find(item => item.name === 'service: web');
    expect(check?.detail).toContain('the running release could not be verified');
  });

  it('names only the services that still run another release', () => {
    const row = (service: 'supervisor' | 'web', path: string, running: 'stale' | 'current' | 'unknown') =>
      ({ service, path, state: 'current' as const, running });
    // A plain restart keeps the definition launchd loaded, so a Mac needs the job reloaded.
    expect(serviceRestartHints([
      row('supervisor', '/Users/a b/Library/LaunchAgents/network.ours.fleet.plist', 'unknown'),
      row('web', '/Users/a b/Library/LaunchAgents/network.ours.fleet.web.plist', 'stale'),
    ], 'darwin')).toEqual([
      'launchctl bootout gui/$(id -u)/network.ours.fleet.web; launchctl bootstrap gui/$(id -u) '
        + '"/Users/a b/Library/LaunchAgents/network.ours.fleet.web.plist"',
    ]);
    expect(serviceRestartHints([
      row('supervisor', '/home/a/.config/systemd/user/ours-fleet.service', 'current'),
      row('web', '/home/a/.config/systemd/user/ours-fleet-web.service', 'stale'),
    ], 'linux')).toEqual(['systemctl --user restart ours-fleet-web.service']);
  });
});
