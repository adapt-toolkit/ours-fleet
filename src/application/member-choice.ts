import { FleetError } from './errors.js';

// Safe, stable reasons for both Assistant and the HTTP client. Never echo
// member definitions, provider diagnostics, environment or instruction text.
export const memberProblems = {
  fixed_membership: 'The membership of this team is fixed. Choose a room that allows new members.',
  room_unavailable: 'Adding an agent requires an active task room.',
  role_unavailable: 'The selected Role is unavailable. Choose a current Role.',
  template_unavailable: 'The selected Agent Template is unavailable. Choose a current template.',
  brain_unavailable: 'The saved Brain is unavailable. Choose a current Brain.',
  permission_conflict: 'The selected template has conflicting permissions.',
  unattended_floor: 'The selected template lacks permissions required for unattended work.',
  invalid_member_settings: 'Check the settings of the selected Role, Agent Template and Brain.',
} as const;
export type MemberProblem = keyof typeof memberProblems;
export function isMemberProblem(value: unknown): value is MemberProblem {
  return typeof value === 'string' && Object.hasOwn(memberProblems, value);
}

// Only a refusal before a launch receipt is published permits correction.
export class MemberAdditionRejected extends FleetError {
  readonly accepted = false;
  constructor(
    message: string,
    readonly reason: 'stale_state' | 'invalid_request' = 'invalid_request',
    readonly problem?: MemberProblem,
  ) {
    super(reason, message, { details: problem ? { reason: problem } : undefined });
  }
}
