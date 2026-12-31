import { cloudflaredUnavailableError, cloudflaredVersionError, CLOUDFLARED_VERSION_TIMEOUT_MS, isSecureCloudflaredVersion, isSecureNodeVersion, nodeVersionError } from './security-versions.js';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { replaceFileAtomically } from './atomic-file.js';
import { realExec, type Exec } from './exec.js';
import { stateRoot } from './paths.js';
import type { WorkspacePayload } from './workspace-enrollment.js';
import { validateAccountBasePath } from './account-origin.js';

const UNCHANGED = 'Nothing was changed and this host was not bound.';

/**
 * Check what the steps after the one-time setup grant depend on, before it is
 * redeemed: a failure afterwards cannot be retried with a fresh command.
 */
export async function setupTunnelPreflight(
  { exec = realExec, platform = process.platform, node = process.versions.node }: { exec?: Exec; platform?: NodeJS.Platform; node?: string } = {},
): Promise<void> {
  if (!isSecureNodeVersion(node)) throw Error(`${nodeVersionError(node)} ${UNCHANGED}`);
  if (platform === 'linux') {
    const manager = await exec('systemctl', ['--user', 'show-environment'], { timeout: 10_000 });
    if (manager.code !== 0)
      throw Error(`The user service manager is not reachable from this shell (${manager.stderr.trim().split('\n')[0] || `systemctl --user exited ${manager.code}`}). `
        + `Log in directly as ${userInfo().username} (not through su or sudo), or run: sudo loginctl enable-linger ${userInfo().username} && export XDG_RUNTIME_DIR=/run/user/${process.getuid?.()} `
        + `Then run a fresh tunnel setup command. ${UNCHANGED}`);
  }
  // Refuse an unsafe connector before anything is redeemed; the service checks its own
  // PATH-selected cloudflared again before every tunnel start.
  const version = await exec('cloudflared', ['--version'], { timeout: CLOUDFLARED_VERSION_TIMEOUT_MS });
  if (version.code !== 0) throw Error(`${cloudflaredUnavailableError(version.code === 127 ? 'not found' : 'version check failed')} ${UNCHANGED}`);
  if (!isSecureCloudflaredVersion(version.stdout)) throw Error(`${cloudflaredVersionError(version.stdout)} ${UNCHANGED}`);
  const help = await exec('cloudflared', ['tunnel', 'run', '--help'], { timeout: 10_000 });
  if (help.code === 127) throw Error(`cloudflared is not installed or not on PATH. Install it, then run a fresh tunnel setup command. ${UNCHANGED}`);
  if (help.code !== 0 || !`${help.stdout}\n${help.stderr}`.includes('--token-file'))
    throw Error(`This cloudflared is too old for tunnel setup (no --token-file support). Update cloudflared, then run a fresh tunnel setup command. ${UNCHANGED}`);
}

/** What the steps after enrollment need, kept so they can be finished without a new command. */
export interface PendingTunnelSetup {
  appOrigin: string; origin: string; hostWorkspaceId: string;
  /** The isolated account deployment's path on appOrigin; absent for the root deployment. */
  accountBasePath?: '/nightly';
  challenge: WorkspacePayload['challenge'];
  /** Fleet configuration the setup started with; a resume must use the same one. */
  configuration: string;
  /** Every port sent to the account as the tunnel target. Without confirmedPort, the remote target may be any of these or the default. */
  requestedPorts?: number[];
  /** Last positively confirmed target; cleared before any new retarget request. */
  confirmedPort?: number;
}
const pendingPath = (): string => join(stateRoot(), 'workspace', 'pending-setup.json');

export function savePendingTunnelSetup(pending: PendingTunnelSetup): void {
  replaceFileAtomically(pendingPath(), JSON.stringify(pending) + '\n', 0o600);
}
export function clearPendingTunnelSetup(): void { rmSync(pendingPath(), { force: true }); }
export function readPendingTunnelSetup(): PendingTunnelSetup {
  const path = pendingPath();
  if (!existsSync(path)) throw Error('No unfinished tunnel setup on this host. Run the tunnel setup command from the App.');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw Error('Unfinished tunnel setup record must be an owned regular file');
  const pending = JSON.parse(readFileSync(path, 'utf8')) as PendingTunnelSetup;
  if (typeof pending?.appOrigin !== 'string' || typeof pending.origin !== 'string' || typeof pending.hostWorkspaceId !== 'string'
    || !pending.challenge || !Number.isSafeInteger(pending.challenge.expiresAt) || typeof pending.configuration !== 'string'
    || (pending.requestedPorts !== undefined && (!Array.isArray(pending.requestedPorts) || !pending.requestedPorts.every(Number.isInteger)))) throw Error('Unfinished tunnel setup record is invalid');
  if ('accountBasePath' in pending && pending.accountBasePath !== '/nightly') throw Error('Unfinished tunnel setup record is invalid');
  validateAccountBasePath(pending.accountBasePath);
  if (pending.confirmedPort !== undefined && (!Number.isInteger(pending.confirmedPort) || pending.confirmedPort < 1024 || pending.confirmedPort > 65535)) throw Error('Unfinished tunnel setup record is invalid');
  return pending;
}

export const DEFAULT_TUNNEL_PORT = 49_271;
/**
 * The port the web service must bind when the account can no longer retarget
 * the tunnel. Unknown when a different port was requested and never confirmed.
 */
export function requiredPortAfterExpiry(pending: PendingTunnelSetup): number {
  if (pending.confirmedPort !== undefined) return pending.confirmedPort;
  const other = [...new Set(pending.requestedPorts ?? [])].filter(port => port !== DEFAULT_TUNNEL_PORT);
  if (!other.length) return DEFAULT_TUNNEL_PORT;
  throw Error(`The setup window has expired and it is unknown whether the tunnel points at port ${[...other, DEFAULT_TUNNEL_PORT].join(' or ')}: the account's answer to a port request was not received. This setup cannot be finished automatically`);
}
