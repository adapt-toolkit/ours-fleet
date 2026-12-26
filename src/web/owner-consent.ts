import type { Admission } from '../application/owner-operations.js';
import { mentions } from '../application/owner-source.js';
import { FleetError } from '../application/errors.js';

export function requireTarget(a: Admission) {
  if (a.input.params.confirmation !== a.input.target || !mentions(a.words, a.input.target))
    throw new FleetError('forbidden', 'Confirm the exact target in the Owner request');
}
export function requireChoice(a: Admission, ...values: unknown[]) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (
      typeof value !== 'string' ||
      (!mentions(a.words, value) &&
        !(value.startsWith('claude-') && mentions(a.words, value.slice(7))))
    )
      throw new FleetError('forbidden', 'Confirm the selected option in the Owner request');
  }
}
