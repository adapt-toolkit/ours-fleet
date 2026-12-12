import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV } from '../fleet-proxy.js';
import type { FleetAuditPresentation } from '../fleet-command-audit.js';
import { controlRequest } from '../session/control.js';
import { FLEET_EXTERNAL_WORKER_ENV } from '../external-worker-fence.js';
import { SessionControlError } from '../session/types.js';

/** Lifecycle-only return path for a trusted worker; never authorizes a fresh Fleet attempt. */
export const FLEET_WORKER_LIFECYCLE_STATE_DIR_ENV = 'OURS_FLEET_WORKER_LIFECYCLE_STATE_DIR';
const LIFECYCLE_ACCEPT_TIMEOUT_MS = 10 * 60_000;
const LIFECYCLE_RETRY_MS = 250;

export function fleetWorkerEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const inheritedKeys = [
    'HOME', 'PATH', 'XDG_RUNTIME_DIR', 'OURS_FLEET_HOME', 'OURS_FLEET_SOCKET_ROOT', 'OURS_CONFIG',
  ];
  const env = Object.fromEntries(inheritedKeys.flatMap(key =>
    source[key] === undefined ? [] : [[key, source[key]!] as const]));
  const lifecycleStateDir = source[FLEET_WORKER_LIFECYCLE_STATE_DIR_ENV]
    ?? source[FLEET_PROXY_STATE_DIR_ENV];
  if (lifecycleStateDir) env[FLEET_WORKER_LIFECYCLE_STATE_DIR_ENV] = lifecycleStateDir;
  // Explicit defense: trusted settle/recover/delete/close workers are effects
  // nested inside the outer audited command, never fresh agent attempts.
  delete env[FLEET_PROXY_STATE_DIR_ENV];
  delete env[FLEET_PROXY_CALLER_ENV];
  return env;
}

/** Present a detached worker's durable outcome through the authenticated Owner sink. */
export async function presentFleetWorkerLifecycle(
  presentations: FleetAuditPresentation[],
  deps: { now(): number; sleep(ms: number): Promise<void> } = {
    now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  },
): Promise<void> {
  const stateDir = process.env[FLEET_WORKER_LIFECYCLE_STATE_DIR_ENV];
  if (!stateDir || !presentations.length) return;
  const deadline = deps.now() + LIFECYCLE_ACCEPT_TIMEOUT_MS;
  for (;;) {
    try {
      const response = await controlRequest(stateDir, {
        command: 'fleet_audit_present', audit: { presentations },
      }, 15_000);
      if (!response.ok) throw new SessionControlError(
        response.kind ?? 'backend', response.error ?? 'detached Fleet lifecycle delivery failed');
      return;
    } catch (error) {
      // Missing token/socket and refused connect are classified before any
      // request can cross the server boundary, so only this class is safe to
      // retry. Timeout/backend/response failures may be uncertain and stop.
      if (!(error instanceof SessionControlError)
          || error.kind !== 'control-unavailable' || deps.now() >= deadline) throw error;
      await deps.sleep(LIFECYCLE_RETRY_MS);
    }
  }
}

/** Launch a Fleet CLI operation outside the caller's supervisor/session lifecycle. */
export function launchFleetWorker(
  args: string[], operation: string, configPath?: string, binPath = process.argv[1],
): Promise<void> {
  const cli = [binPath, ...args, ...(configPath ? ['-c', configPath] : [])];
  const env = fleetWorkerEnv();
  const safeOperation = operation.replace(/[^A-Za-z0-9_.-]/g, '-');
  env[FLEET_EXTERNAL_WORKER_ENV] = safeOperation; // registers the run; see external-worker-fence.ts
  const inherited = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  const suffix = randomUUID().slice(0, 8);
  return new Promise((resolve, reject) => {
    if (process.env.OURS_FLEET_SUPERVISOR !== 'none' && process.platform === 'linux') {
      execFile('systemd-run', [
        '--user', '--quiet', '--collect',
        `--unit=ours-fleet-${safeOperation}-${suffix}`,
        '--property=Type=exec', '--property=KillMode=control-group',
        ...inherited.map(value => `--setenv=${value}`),
        process.execPath, ...cli,
      ], { timeout: 15_000 }, error => error ? reject(error) : resolve());
      return;
    }
    if (process.env.OURS_FLEET_SUPERVISOR !== 'none' && process.platform === 'darwin') {
      execFile('launchctl', [
        'submit', '-l', `network.ours.fleet.${safeOperation}.${suffix}`, '--',
        '/usr/bin/env', ...inherited, process.execPath, ...cli,
      ], { timeout: 15_000 }, error => error ? reject(error) : resolve());
      return;
    }
    const child = spawn(process.execPath, cli, { detached: true, stdio: 'ignore', env });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
