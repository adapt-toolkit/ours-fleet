import { AsyncLocalStorage } from 'node:async_hooks';
import type { ManagedRuntime } from '../assistant-chat/binding.js';
import { agentActor } from './agent-actor.js';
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
    super('Use fleet_owner agent.create for a separate agent. Use the authenticated Fleet mission tools to launch agents.');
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

const launch = new AsyncLocalStorage<() => ReturnType<typeof agentActor>>();

/** Provenance is derived from the redeemed ticket, never from creation parameters. */
export function launchCallerRole(): string | undefined {
  return launch.getStore()?.().role;
}

/** Carry the verified MCP runtime through nested application and launcher
 * checks. A caller argument or CLI environment variable is never a credential. */
export function withAgentLaunch<T>(runtime: ManagedRuntime, work: () => Promise<T>): Promise<T> {
  const check = () => agentActor(runtime);
  check();
  return launch.run(check, work);
}

export function requireManualLaunch(managed = false): void {
  const check = launch.getStore();
  if (check) { check(); return; }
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
