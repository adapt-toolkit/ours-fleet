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

/** Only the trusted team worker may turn an agent request into new sessions.
 * Neither a task label nor a CLI-supplied actor establishes owner authority. */
export function requireManualLaunch(managed = false): void {
  if (managed || verifiedFleetCaller()) denyManagedLaunch();
}
