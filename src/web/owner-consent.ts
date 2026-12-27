import type { Admission } from '../application/owner-operations.js';
import { mentions } from '../application/owner-source.js';
import { FleetError } from '../application/errors.js';

export class ConsentMissing extends FleetError {
  constructor(readonly field: 'target' | 'choice' | 'consequence' | 'coordinator' | 'request') {
    super('forbidden', 'Missing explicit Owner consent');
  }
}
export function requireTarget(a: Admission) {
  const { target, params } = a.input;
  if (params.confirmation !== target || (!a.actor && !mentions(a.words, target)))
    throw new ConsentMissing('target');
}
export function requireChoice(a: Admission, ...values: string[]) {
  for (const value of values) if (!mentions(a.words, value)) throw new ConsentMissing('choice');
}
