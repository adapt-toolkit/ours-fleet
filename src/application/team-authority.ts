import { FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV } from '../fleet-proxy.js';
import { verifiedFleetCaller } from '../fleet-caller.js';

// Only a synchronous admission veto before entering the launcher can prove
// there is no remote result to reconcile. Never infer this from an error code.
export class PreLaunchRefusal extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class AgentLaunchDenied extends Error {
  constructor() {
    super('Agent launches require an approved Assistant team. Use the Assistant task tools.');
  }
}

export function denyManagedLaunch():never {
  throw new AgentLaunchDenied();
}

/** Proxy markers can veto a local launch even outside the CLI, but they
 * cannot authenticate an agent or grant any authority. */
export function inManagedEnvironment(): boolean {
  return !!process.env[FLEET_PROXY_STATE_DIR_ENV] || !!process.env[FLEET_PROXY_CALLER_ENV];
}

/** Only the trusted team worker may turn an agent request into new sessions.
 * Neither a task label nor a CLI-supplied actor establishes owner authority. */
export function requireManualLaunch(managed = false): void {
  if (managed || verifiedFleetCaller()) denyManagedLaunch();
}

/** SDK callers may have no CLI audit context. Recheck local authority after
 * asynchronous preparation as well as at the public entry point. */
export function requireLocalLaunch(managed = false): void {
  requireManualLaunch(managed || inManagedEnvironment());
}

export function localLaunchGuard(guard?: () => void, managed = false): () => void {
  return () => {
    requireLocalLaunch(managed);
    guard?.();
  };
}
