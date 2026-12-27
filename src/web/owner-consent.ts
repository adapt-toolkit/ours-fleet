import type { Admission } from '../application/owner-operations.js';
import { FleetError } from '../application/errors.js';

// Older clients sometimes repeat a choice. Reject contradictory parameters,
// but a structured target and value are sufficient on their own.
export function checkTarget(a: Admission) {
  const {params, target} = a.input;
  if (params.confirmation !== undefined && params.confirmation !== target)
    throw new FleetError('invalid_request', 'Conflicting targets.');
}
