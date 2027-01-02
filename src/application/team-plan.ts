import { PROGRESS_RULE } from '../owner-attention.js';
import { canonicalJson } from '../canonical-json.js';
import {
  validateEffectiveAgentTemplate,
  type AgentTemplateDefinition,
  type FleetConfig,
} from '../config.js';
import { validLayoutKey, validateRoomLayout } from '../rooms-tasks/layout-config.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { roles, type TeamPurpose, type TeamBrain } from './team-models.js';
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
  choice(purpose: TeamPurpose): {
    version: string;
    brain: string;
    value?: Record<string, unknown>;
    selection?: TeamBrain | null;
  };
}
type Origin = Pick<TaskRecord, 'idempotency_key'>;
/** The approved team. Records written by older versions carry more fields; they are ignored. */
export interface TeamPlan {
  request: Request;
  seats: Array<{
    key: string;
    purpose: TeamPurpose;
    /** Finds the chosen preset for a seat saved without a selection. Never a reason to refuse. */
    version: string;
    selection?: TeamBrain | null;
  }>;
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
      work: 'Implement and verify the requested outcome. Record the result as a Progress entry.',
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
    description: 'Planned ' + kind,
    participants: Object.fromEntries(
      seats.map((s) => [s.key, { agent_template: roles[s.purpose] }]),
    ),
    rooms: {
      task: {
        goal: 'Deliver the assigned task and record its result as a Progress entry for the Owner.',
        members: seats.map((s) => s.key),
        roles: Object.fromEntries(seats.map((s) => [s.key, roles[s.purpose]])),
        contract: [
          'Keep routine reports and handoffs here. The Owner accepts the result. No new publishing or deployment authority.',
          PROGRESS_RULE,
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
    if (!grant.version || !brain) return fail(purpose);
    versions.set(purpose, grant);
    templates[name] = validateEffectiveAgentTemplate(
      { ...template, brain: { inline: brain } },
      name,
    );
  }
  const plan: TeamPlan = {
    request,
    seats: seats.map(({ key, purpose }) => {
      const { version, selection } = versions.get(purpose)!;
      return { key, purpose, version, ...(selection !== undefined ? { selection } : {}) };
    }),
  };
  return { plan, source, templates };
}

/** Whether two plans ask for the same seats and model choices. Recorded versions are not compared. */
export function sameTeam(a: TeamPlan, b: TeamPlan): boolean {
  const asked = ({ request, seats }: TeamPlan) => canonicalJson({
    request,
    seats: seats.map(({ key, purpose, selection }) => ({ key, purpose, selection: selection ?? null })),
  });
  return asked(a) === asked(b);
}
