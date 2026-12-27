import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.js';
import {
  validateEffectiveAgentTemplate,
  type AgentTemplateDefinition,
  type FleetConfig,
} from '../config.js';
import { validLayoutKey, validateRoomLayout } from '../rooms-tasks/layout-config.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { roles, type RetainedModel, type TeamPurpose, type TeamBrain } from './team-models.js';
interface Seat {
  key: string;
  purpose: TeamPurpose;
  work: string;
  after: string[];
}
type Request = { kind: 'single' | 'pair' | 'team' } | { kind: 'custom'; seats: Seat[] };
export interface TeamInput {
  cfg: FleetConfig;
  limit: number;
  choice(
    purpose: TeamPurpose,
    retained?: RetainedModel,
  ): {
    version: string;
    brain: string;
    accountRef?: string | null;
    value?: Record<string, unknown>;
    selection?: TeamBrain | null;
    pinnedGrant?: string;
  };
}
type Origin = Pick<TaskRecord, 'task_id' | 'idempotency_key'>;
export interface TeamPlan {
  request: Request;
  seats: Array<{
    key: string;
    purpose: TeamPurpose;
    version: string;
    grant: string;
    sourceBrain?: string;
    selection?: TeamBrain | null;
  }>;
  defaultsHash: string;
  seal: string;
}
const fail = (reason = 'invalid'): never => {
  throw Error('team_plan_' + reason);
};
const fields = (x: unknown, keys: string[]): x is Record<string, unknown> =>
  !!x &&
  typeof x === 'object' &&
  !Array.isArray(x) &&
  Object.keys(x).every((k) => keys.includes(k));
const key = (x: unknown): x is string =>
  typeof x === 'string' && validLayoutKey(x) && x.length <= 48;
const hash = (x: unknown) => createHash('sha256').update(canonicalJson(x)).digest('hex');
function customSeats(items: unknown, limit: number): Seat[] {
  if (!Array.isArray(items) || !items.length || items.length > limit) return fail('capacity');
  const seats: Seat[] = [];
  const known = new Set<string>();
  for (const item of items) {
    if (
      !fields(item, ['key', 'purpose', 'work', 'after']) ||
      !key(item.key) ||
      known.has(item.key.toLowerCase()) ||
      typeof item.purpose !== 'string' ||
      !Object.hasOwn(roles, item.purpose) ||
      typeof item.work !== 'string' ||
      !item.work.trim() ||
      item.work.length > 2000 ||
      !Array.isArray(item.after) ||
      item.after.length > items.length ||
      !item.after.every(key) ||
      new Set(item.after).size !== item.after.length
    )
      return fail();
    seats.push({
      key: item.key,
      purpose: item.purpose as TeamPurpose,
      work: item.work,
      after: item.after,
    });
    known.add(item.key.toLowerCase());
  }
  // Resolve each node only once. Unresolved nodes include both cycles and missing links.
  const predecessors = new Set<string>();
  while (predecessors.size < seats.length) {
    const old = predecessors.size;
    for (const seat of seats) {
      if (predecessors.has(seat.key) || seat.after.some((k) => !predecessors.has(k))) continue;
      predecessors.add(seat.key);
    }
    if (predecessors.size === old) return fail('dependencies');
  }
  return seats;
}
export function teamLayout(raw: unknown, limit = 4) {
  if (!Number.isSafeInteger(limit) || limit <= 0) return fail('capacity');
  if (!fields(raw, ['kind', 'seats'])) return fail();
  const { kind } = raw;
  const seats: Seat[] = [];
  let request: Request;
  if (kind === 'custom') {
    seats.push(...customSeats(raw.seats, limit));
    request = { kind, seats };
  } else {
    if (!fields(raw, ['kind']) || (kind !== 'single' && kind !== 'pair' && kind !== 'team'))
      return fail();
    request = { kind };
    seats.push({
      key: 'developer',
      purpose: 'development',
      work: 'Implement and verify the requested outcome. Prepare one review package.',
      after: [],
    });
    if (kind !== 'single')
      seats.push({
        key: 'critic',
        purpose: 'critic',
        work: 'Independently review evidence and report blockers before sign-off.',
        after: ['developer'],
      });
    if (kind === 'team')
      seats.push({
        key: 'local_coordinator',
        purpose: 'coordination',
        work: 'Coordinate stages, dependencies and handoffs inside this room. No lifecycle authority.',
        after: [],
      });
  }
  if (seats.length > limit) return fail('capacity');
  const source = validateRoomLayout({
    version: 1,
    description: 'Assistant ' + kind,
    participants: Object.fromEntries(
      seats.map((s) => [s.key, { agent_template: roles[s.purpose] }]),
    ),
    rooms: {
      task: {
        goal: 'Deliver the assigned task and one review package for the Owner.',
        members: seats.map((s) => s.key),
        roles: Object.fromEntries(seats.map((s) => [s.key, roles[s.purpose]])),
        contract: [
          'Keep routine reports and handoffs here. The Owner accepts the result. No new publishing or deployment authority.',
          ...seats.map(
            (s) =>
              s.key +
              ' (' +
              roles[s.purpose] +
              (kind === 'custom' ? ', work/' + s.key : '') +
              (s.after.length ? ', after ' + s.after.join(', ') : '') +
              ') ' +
              s.work,
          ),
        ].join('\n'),
      },
    },
  });
  return { seats, source, request };
}
function pinChoice({
  brain,
  version,
  accountRef,
  selection,
  pinnedGrant,
}: ReturnType<TeamInput['choice']>) {
  return {
    grant: pinnedGrant ?? hash({ brain, accountRef, version }),
    ...(selection !== undefined ? { selection, sourceBrain: brain } : {}),
  };
}
export function compileTeam(task: Origin, raw: unknown, { cfg, limit, choice }: TeamInput) {
  if (!/^assistant-[a-f0-9]{64}$/.test(task.idempotency_key ?? '')) return fail('origin');
  const { request, source, seats } = teamLayout(raw, limit);
  const templates: Record<string, AgentTemplateDefinition> = {};
  const versions = new Map<TeamPurpose, ReturnType<TeamInput['choice']>>();
  for (const { purpose } of seats) {
    const name = roles[purpose];
    if (templates[name]) continue;
    // Templates and effective permission defaults come only from the host.
    // A custom research seat can reuse the workspace's execution settings
    // when it has no dedicated Researcher template.
    const fallback = cfg.agentTemplates?.Developer;
    const template = cfg.agentTemplates?.[name] ?? (purpose === 'research' && fallback
      ? { ...fallback, role: { inline: { mission: 'Research the assigned question and report findings with evidence.' } } }
      : undefined);
    if (!template || !fields(template, [
      'role', 'brain', 'coordinator', 'permissions', 'monitor', 'loops', 'worklog', 'isolation',
    ])) return fail('permissions');
    const grant = choice(purpose);
    const brain = grant.value ?? cfg.brainPresets?.[grant.brain];
    if (
      !grant.version ||
      (!grant.accountRef && !grant.pinnedGrant) ||
      !brain ||
      brain.model_chain != null
    )
      return fail(purpose);
    versions.set(purpose, grant);
    templates[name] = validateEffectiveAgentTemplate(
      { ...template, brain: { inline: brain } },
      name,
    );
  }
  const pinned = seats.map(({ key, purpose }) => ({
    key,
    purpose,
    version: versions.get(purpose)!.version,
    ...pinChoice(versions.get(purpose)!),
  }));
  // Retain the old seal shape without pinning unrelated workspace settings.
  const defaultsHash = hash({});
  const plan: TeamPlan = {
    request,
    seats: pinned,
    defaultsHash,
    seal: sealTeam(task, request, pinned, templates, source, defaultsHash),
  };
  return { plan, source, templates };
}
function sealTeam(
  task: Origin,
  request: Request,
  seats: TeamPlan['seats'],
  templates: Record<string, AgentTemplateDefinition>,
  source: ReturnType<typeof teamLayout>['source'],
  defaultsHash: string,
) {
  return hash({
    id: task.task_id,
    origin: task.idempotency_key,
    request,
    seats,
    templates,
    source,
    defaultsHash,
  });
}
export function pinnedTeam(
  task: Origin,
  plan: TeamPlan,
  snapshot: Record<string, AgentTemplateDefinition>,
) {
  const { source } = teamLayout(plan.request, plan.seats.length);
  const templates = structuredClone(snapshot);
  for (const template of Object.values(templates)) delete template.cwd;
  // The returning role's effective runtime fields are rechecked against its
  // retained launch. Other changes to current defaults only govern new seats.
  if (sealTeam(task, plan.request, plan.seats, templates, source, plan.defaultsHash) !== plan.seal)
    return fail('changed');
  return { source, templates, plan };
}

/** Reuse the exact saved definitions. Only the returning member needs a live grant.
 * Account identity is checked live against the digest sealed in the plan. */
export function verifyReturningSeat(
  task: Origin,
  plan: TeamPlan,
  input: TeamInput,
  key: string,
  snapshot: Record<string, AgentTemplateDefinition>,
) {
  const seat = plan.seats.find((s) => s.key === key);
  if (!seat) return fail('seat');
  const { source, templates } = pinnedTeam(task, plan, snapshot);
  const brain = templates[roles[seat.purpose]]?.brain;
  if (!brain || !('inline' in brain)) return fail('changed');
  const retained = { sourceBrain: seat.sourceBrain, value: brain.inline, version: seat.version };
  const grant = input.choice(seat.purpose, retained);
  if (
    (!grant.accountRef && !grant.pinnedGrant) ||
    grant.version !== seat.version ||
    pinChoice(grant).grant !== seat.grant
  )
    throw Error('team_launch_' + seat.purpose + ':changed');
  return { plan, source, templates, retained };
}
export function verifyTeam(task: Origin, plan: TeamPlan, input: TeamInput) {
  const compiled = compileTeam(task, plan.request, input);
  if (compiled.plan.defaultsHash !== plan.defaultsHash) {
    compiled.plan.defaultsHash = plan.defaultsHash;
    compiled.plan.seal = sealTeam(task, compiled.plan.request, compiled.plan.seats,
      compiled.templates, compiled.source, plan.defaultsHash);
  }
  if (canonicalJson(compiled.plan) !== canonicalJson(plan)) return fail('changed');
  return compiled;
}
