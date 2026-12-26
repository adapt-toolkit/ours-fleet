import { verifiedFleetCaller } from '../fleet-caller.js';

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
