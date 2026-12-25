import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Home root for config + state. OURS_FLEET_HOME overrides (tests, exotic setups). */
export const home = () => process.env.OURS_FLEET_HOME ?? homedir();

/**
 * systemctl/journalctl --user locate the user bus via $XDG_RUNTIME_DIR/bus.
 * sudo/su shells run inside the CALLING user's logind session, so the target
 * user's shell gets no XDG_RUNTIME_DIR even when linger keeps the user manager
 * (and the bus socket) alive at /run/user/<uid>. Derive the standard path once
 * at CLI startup: never override an existing value, and only fire when the dir
 * actually exists — when it doesn't, the real problem is missing linger and the
 * systemctl error (plus its hint) is the right signal. (#9)
 */
export function deriveXdgRuntimeDir(
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  if (!env.XDG_RUNTIME_DIR && uid !== undefined) {
    const runDir = `/run/user/${uid}`;
    if (exists(runDir)) env.XDG_RUNTIME_DIR = runDir;
  }
  return env.XDG_RUNTIME_DIR;
}
export const stateRoot = () => join(home(), '.ours-fleet');
/** The Owner invitation file that tunnel setup writes itself after enrollment. */
/** Serializes writers of the workspace binding and of its unfinished replacement record. */
export const workspaceBindingLock = () => join(stateRoot(), 'workspace', '.binding.lock');
export const agentsRoot = () => join(stateRoot(), 'agents');
export const tmpRoot = () => join(stateRoot(), 'tmp');
export const logsRoot = () => join(stateRoot(), 'logs');
export const watchdogsRoot = () => join(stateRoot(), 'watchdogs');
export const agentDir = (name: string, temp = false) => join(temp ? tmpRoot() : agentsRoot(), name);
export const defaultConfigPath = () => join(home(), 'fleet.yaml');
export const fleetDDir = () => join(home(), 'fleet.d');

/**
 * Fall back to the config path applyRole() recorded at the last up/restart/spawn
 * for this role. systemd's shared unit template (`ours-fleet-agent@.service`)
 * execs `_run <name>` with no -c on every restart, so a role brought up from a
 * non-default config (`ours-fleet up -c custom.yaml`) would otherwise silently
 * resolve against the default ~/fleet.yaml on its very first restart and fail
 * with "no such role". An empty/missing marker means "use the default", same as
 * no -c was ever given.
 */
export function resolveConfigPath(dir: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const marker = join(dir, '.config-path');
  if (!existsSync(marker)) return undefined;
  return readFileSync(marker, 'utf8').trim() || undefined;
}
