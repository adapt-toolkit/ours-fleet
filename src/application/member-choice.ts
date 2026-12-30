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
  brain_unsupported: 'The active account does not offer this harness, model or effort. Choose one listed by choices.',
  slot_taken: 'This slot is already used in the mission. Choose a new slot. The slot of a removed agent is not reused.',
  owner_role_reserved: 'A member cannot use the Owner role. Choose another slot.',
  mission_unsettled: 'An earlier operation on this mission has an unknown outcome. Inspect its room before changing its agents.',
  mission_inactive: 'Agents can be removed only while the mission is active or in review.',
  legacy_mission: 'This mission predates managed membership. Its agents stop when the mission finishes.',
  member_not_found: 'This mission has no such participant. Use a key or agent listed by task.rooms.',
  member_ambiguous: 'This name matches more than one participant. Use the other name of the one you mean: its key or its agent from task.rooms.',
  member_attached: 'This is an attached session, not an agent the mission created. Add the new agent without replaces, then use member.remove to detach the session.',
  replace_not_allowed: "Only the Owner's personal agent or the agent that created the mission can remove a participant. Add the agent without replaces.",
  member_already_removed: 'This agent was already removed from the mission.',
  member_not_started: 'This participant has no confirmed agent yet. Check its addition receipt first.',
  mission_member: 'This agent belongs to a mission. Target the mission with member.remove to stop and remove it.',
} as const;
export type MemberProblem = keyof typeof memberProblems;
export function isMemberProblem(value: unknown): value is MemberProblem {
  return typeof value === 'string' && Object.hasOwn(memberProblems, value);
}

// Only a refusal before a receipt is published permits correction. `field`
// names the caller's own input. Its message is static and never quotes a value.
export class MemberRequestRejected extends FleetError {
  readonly accepted = false;
  constructor(
    message: string,
    readonly reason: 'stale_state' | 'invalid_request' = 'invalid_request',
    readonly problem?: MemberProblem,
    readonly field?: string,
  ) {
    super(reason, message, {
      details: problem || field ? { ...(problem ? { reason: problem } : {}), ...(field ? { field } : {}) } : undefined,
    });
  }
}
export class MemberAdditionRejected extends MemberRequestRejected {}
export function memberProblem(problem: MemberProblem): MemberRequestRejected {
  return new MemberRequestRejected(memberProblems[problem], 'invalid_request', problem);
}

const BRAIN_KEYS = ['harness', 'session', 'model', 'effort'];
const BRAIN_SHAPE = 'Use {"ref":"<saved Brain>"} or {"inline":{"harness","session","model","effort"}}, or omit it for the template default.';
const text = (v: unknown, max = 128): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
type FieldProblem = { field: string; message: string };

/** No Brain, a saved Brain name, or exactly one manual harness/model/effort. */
export function brainProblem(brain: unknown): FieldProblem | undefined {
  if (brain === undefined || text(brain)) return;
  const at = (field: string, message: string) => ({ field, message });
  if (!brain || typeof brain !== 'object' || Array.isArray(brain)) return at('brain', 'brain is invalid. ' + BRAIN_SHAPE);
  const keys = Object.keys(brain);
  if (keys.some(key => BRAIN_KEYS.includes(key)))
    return at('brain', 'brain settings must be inside brain.inline. ' + BRAIN_SHAPE);
  if (keys.join() === 'ref')
    return text((brain as { ref: unknown }).ref) ? undefined : at('brain.ref', 'brain.ref must name a saved Brain.');
  if (keys.join() !== 'inline') return at('brain', 'brain must have exactly one of ref or inline. ' + BRAIN_SHAPE);
  const inline = (brain as { inline: unknown }).inline as Record<string, unknown>;
  if (!inline || typeof inline !== 'object' || Array.isArray(inline))
    return at('brain.inline', 'brain.inline must contain harness and optional session, model and effort.');
  if (Object.keys(inline).some(key => !BRAIN_KEYS.includes(key)))
    return at('brain.inline', 'brain.inline accepts only harness, session, model and effort.');
  if (!text(inline.harness)) return at('brain.inline.harness', 'brain.inline.harness is required.');
  const bad = BRAIN_KEYS.find(key => inline[key] !== undefined && !text(inline[key]));
  if (bad) return at('brain.inline.' + bad, `brain.inline.${bad} must be text of at most 128 characters. Omit it for the default.`);
}

export const SLOT = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** The first invalid field of an addition or preview, for the caller to correct. */
export function selectionProblem(value: unknown): FieldProblem | undefined {
  const r = (value ?? {}) as Record<string, unknown>;
  if (typeof r.slot !== 'string' || !SLOT.test(r.slot))
    return { field: 'slot', message: 'slot is required: a letter, then up to 31 letters, digits, - or _.' };
  if (!text(r.role)) return { field: 'role', message: 'role is required. Name a saved Role from choices.' };
  if (!text(r.agentTemplate))
    return { field: 'agentTemplate', message: 'agentTemplate is required. Name an Agent Template from choices.' };
  if (r.replaces !== undefined && !text(r.replaces, 200))
    return { field: 'replaces', message: 'replaces must be the participant key or agent to remove after this one joins.' };
  return brainProblem(r.brain);
}
export function assertSelection(value: unknown): void {
  const problem = selectionProblem(value);
  if (problem) throw new MemberAdditionRejected(problem.message, 'invalid_request', undefined, problem.field);
}
