import { verifiedFleetCaller } from '../fleet-caller.js';

/** Only the trusted team worker may turn an agent request into new sessions.
 * Neither a task label nor a CLI-supplied actor establishes owner authority. */
export function requireManualLaunch(managed = false): void {
  if (managed || verifiedFleetCaller())
    throw new Error('Agent launches require an approved Assistant team. Use the Assistant task tools.');
}
