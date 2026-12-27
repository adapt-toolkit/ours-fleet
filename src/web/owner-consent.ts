import type { Admission } from '../application/owner-operations.js';
import { mentions } from '../application/owner-source.js';
import { FleetError } from '../application/errors.js';

export class ConsentMissing extends FleetError {
  constructor(readonly field: 'target' | 'choice' | 'consequence' | 'coordinator' | 'request') {
    super('forbidden', 'Missing explicit Owner consent');
  }
}
// Repeating a destructive target is a mechanical check. It requires no
// interpretation of the conversation or proof of a particular wording.
export function requireExactTarget(a: Admission) {
  if (a.input.params.confirmation !== a.input.target)
    throw new FleetError('forbidden', 'Repeat the exact target in params.confirmation.');
}
export function requireTarget(a: Admission) {
  const { target, params } = a.input;
  if (params.confirmation !== target || !mentions(a.words, target))
    throw new ConsentMissing('target');
}
export function requireChoice(a: Admission, ...values: string[]) {
  for (const value of values) if (!mentions(a.words, value)) throw new ConsentMissing('choice');
}
