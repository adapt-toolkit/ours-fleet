import { assertNativeFleetScope } from './scope.js';
import { clientConfigPath } from '../client-profile.js';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { home, logsRoot } from '../paths.js';
import { realExec, type Exec } from '../exec.js';
import { launchdStatus, readLaunchdJob, type LaunchdJob } from './launchd-job.js';
import type { SupervisorBackend } from './types.js';

export const labelFor = (_name: string) => 'network.ours.fleet';

const agentsDir = () => join(home(), 'Library', 'LaunchAgents');
const plistPath = (name: string) => join(agentsDir(), `${labelFor(name)}.plist`);

const xml = (value: string) => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;');

function plist(name: string, binPath: string): string {
  const log = join(logsRoot(), 'fleet.log');
  const config = clientConfigPath(process.env);
  const env = { OURS_CONFIG: config, ...Object.fromEntries(['PATH', 'OURS_FLEET_HOME', 'OURS_FLEET_SOCKET_ROOT', 'CODEX_HOME', 'CODEX_PATH'].flatMap(key => process.env[key] !== undefined ? [[key, process.env[key]!]] : [])) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${labelFor(name)}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(process.execPath)}</string><string>${xml(binPath)}</string><string>_run-fleet</string></array>
${`  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key,value]) => `<key>${key}</key><string>${xml(value)}</string>`).join('')}</dict>\n`}  <!-- The runner owns the child-session restart loop. launchd must only
       recover the runner PROCESS crashing: a bare KeepAlive would resume the
       uncounted relaunch loop and restart a deliberately held-down agent. -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

/**
 * Did the job we just bootstrapped actually start?
 *
 * `launchctl bootstrap` exits 0 once the job is LOADED. With `RunAtLoad` the
 * program then starts asynchronously, so a zero exit is a statement about the
 * load, not about the program — the same shape of lie that `systemctl enable
 * --now` tells on systemd 255, where the exit code is 0 and the unit is dead.
 *
 * Only a DEFINITE stop counts as a failed start, exactly as on systemd:
 *
 * - not loaded at all, though bootstrap said it worked → definite;
 * - loaded, `state` is not running, AND launchd already has an exit status for
 *   it → it ran and died → definite;
 * - loaded and running, or waiting for a KeepAlive restart, or not running with
 *   nothing exited yet (it simply has not been spawned yet — the asynchrony
 *   RunAtLoad introduces) → NOT a failure;
 * - an unreadable probe → `unknown`, never a failure. launchd may be fine
 *   and the tool merely unable to answer.
 */
export function classifyStart(job: LaunchdJob): { started: 'yes' | 'no' | 'unknown'; detail: string } {
  if (job.notFound)
    return { started: 'no', detail: 'the service is not loaded in the domain' };
  if (!job.loaded)
    return { started: 'unknown', detail: job.failure ?? 'launchctl print could not be read' };
  // Deliberately narrow: only launchd's own `not running` is read as stopped.
  // Any state this does not recognise falls through to "started", because a
  // wrong guess here rolls back a role that is in fact fine.
  const stopped = job.state !== undefined && /^not running$/i.test(job.state.trim());
  if (stopped && job.lastExit !== undefined)
    return { started: 'no', detail: `state = ${job.state}, last exit = ${job.lastExit}` };
  if (stopped)
    return { started: 'unknown', detail: `state = ${job.state}, but nothing has exited yet` };
  return { started: 'yes', detail: job.state ? `state = ${job.state}` : 'loaded' };
}

export function makeLaunchdBackend(exec: Exec = realExec, uid: number = process.getuid?.() ?? 501): SupervisorBackend {
  const domain = `gui/${uid}`;

  /** Read the job once; each caller classifies it for its own question. */
  const printJob = async (name: string): Promise<LaunchdJob> => {
    assertNativeFleetScope(exec);
    return readLaunchdJob(exec, `${domain}/${labelFor(name)}`);
  };

  return {
    id: 'launchd',

    async init(binPath) {
      assertNativeFleetScope(exec);
      mkdirSync(agentsDir(), { recursive: true });
      mkdirSync(logsRoot(), { recursive: true });
      writeFileSync(plistPath('fleet'), plist('fleet', binPath));
      return [
        `LaunchAgents dir ready: ${agentsDir()}`,
        'note: launchd agents start at login (macOS has no linger equivalent)',
      ];
    },

    async install(name, binPath) {
      assertNativeFleetScope(exec);
      if (!existsSync(plistPath(name))) throw Error('FLEET_SERVICE_NOT_INSTALLED: run ours-fleet init');
      const existed = true;
      const loaded = await printJob(name);
      if (loaded.loaded) return { created: !existed, detail: 'Fleet service already loaded' };
      if (!loaded.notFound) throw new Error('Fleet launchd liveness unknown');
      // Undo only what WE wrote. A plist that was already there belongs to
      // whoever put it there, and rollback may never remove it.
      const undo = async () => {
        if (existed) return;
        await exec('launchctl', ['bootout', `${domain}/${labelFor(name)}`]);
        rmSync(plistPath(name), { force: true });
      };
      const r = await exec('launchctl', ['bootstrap', domain, plistPath(name)]);
      if (r.code !== 0) {
        // The plist is already on disk, carrying RunAtLoad. Throwing here means
        // `install` never returns `{created: true}`, so the creation transaction
        // records nothing and its rollback removes nothing — and a spawn that
        // failed at registration leaves a launch artifact behind. Undo our
        // own partial write before throwing, and only when WE wrote it.
        await undo();
        throw new Error(`launchctl bootstrap ${labelFor(name)} failed: ${r.stderr.trim()}`);
      }

      // THE EXIT CODE IS NOT THE SIGNAL — the launchd half of the same fix made
      // for systemd in 4023e72.
      //
      // `bootstrap` exits 0 when the job is LOADED. `RunAtLoad` then starts the
      // program asynchronously, so a zero exit says nothing about whether the
      // program ran: "bootstrap exits 0, job immediately dead" is available on
      // macOS for the same reason "enable --now exits 0, unit dead" is on
      // systemd 255. Trusting it means `ours-fleet spawn` reports a created role
      // whose job is loaded and not running.
      //
      // A failed start takes the SAME rollback path as a failed bootstrap, so
      // nothing is left behind either way.
      const start = classifyStart(await printJob(name));
      if (start.started === 'no') {
        await undo();
        throw new Error(
          `launchctl bootstrap ${labelFor(name)} reported success but the job is not running `
          + `(${start.detail}); bootstrap exits 0 once the job is loaded, which does not report a `
          + `failed start. Check: launchctl print ${domain}/${labelFor(name)}`);
      }
      return existed
        ? { created: false, detail: `${labelFor(name)} was already installed (${start.detail})` }
        : { created: true, detail: `installed ${labelFor(name)} (${start.detail})` };
    },
    async start(name) {
      assertNativeFleetScope(exec);
      const r = await exec('launchctl', ['bootstrap', domain, plistPath(name)]);
      if (r.code !== 0) await exec('launchctl', ['kickstart', `${domain}/${labelFor(name)}`]);
    },
    async stop(name) {
      assertNativeFleetScope(exec);
      const r = await exec('launchctl', ['bootout', `${domain}/${labelFor(name)}`]);
      if (r.code !== 0) throw new Error(`launchctl bootout ${labelFor(name)} failed: ${r.stderr.trim()}`);
    },
    async restart(name) {
      assertNativeFleetScope(exec);
      const r = await exec('launchctl', ['kickstart', '-k', `${domain}/${labelFor(name)}`]);
      if (r.code !== 0) throw new Error(`launchctl kickstart ${labelFor(name)} failed: ${r.stderr.trim()}`);
    },
    async status(name) {
      return (await launchdStatus(exec, `${domain}/${labelFor(name)}`)).split('\n').slice(0, 12).join('\n');
    },
    async liveness(name) {
      const job = await printJob(name);
      // Loaded. `state = waiting` is a KeepAlive service between restarts —
      // still supervised, so its context stands. Unchanged by the install-time
      // start check above, which asks a different question of the same output.
      if (job.loaded)
        return { state: 'running', detail: job.state ? `loaded (state = ${job.state})` : 'loaded' };
      if (job.notFound) return { state: 'stopped', detail: `not loaded (${labelFor(name)})` };
      return { state: 'unknown', detail: job.failure ?? `launchctl print ${labelFor(name)} failed` };
    },
    async inspect(name) {
      const job = await printJob(name);
      if (job.loaded) return {
        backend: 'launchd' as const, state: 'running' as const,
        nativeState: job.state, detail: job.state ? `loaded (state = ${job.state})` : 'loaded',
      };
      if (job.notFound) return {
        backend: 'launchd' as const, state: 'stopped' as const,
        nativeState: 'not-loaded', detail: `not loaded (${labelFor(name)})`,
      };
      return {
        backend: 'launchd' as const, state: 'unknown' as const,
        detail: job.failure ?? `launchctl print ${labelFor(name)} failed`,
      };
    },
    async uninstall(name) {
      assertNativeFleetScope(exec);
      const existed = existsSync(plistPath(name));
      await exec('launchctl', ['bootout', `${domain}/${labelFor(name)}`]);   // idempotent
      rmSync(plistPath(name), { force: true });
      return existed
        ? { removed: true, detail: `removed ${labelFor(name)}` }
        : { removed: false, detail: `${labelFor(name)} was not installed` };
    },
    logsArgs(name, follow) {
      const log = join(logsRoot(), 'fleet.log');
      return { cmd: 'tail', args: follow ? ['-f', log] : ['-n', '200', log] };
    },
  };
}
