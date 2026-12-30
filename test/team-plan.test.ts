import '../src/harness/codex.js';
import { it, expect } from 'vitest';
import {
  teamLayout,
  compileTeam,
  sameTeam,
  type TeamInput,
} from '../src/application/team-plan.js';
import type { FleetConfig } from '../src/config.js';
const seats = [
  { key: 'web', purpose: 'development', work: 'Write interface', after: [] },
  { key: 'api', purpose: 'development', work: 'Implement routes', after: [] },
  { key: 'qa', purpose: 'critic', work: 'Verify both', after: ['web', 'api'] },
];
const custom = { kind: 'custom', seats } as const;
it.each([
  ['single', 1],
  ['pair', 2],
  ['team', 3],
] as const)('builds a bounded %s layout', (kind, count) => {
  const { source, seats } = teamLayout({ kind }, 4);
  expect(Object.keys(source.participants)).toHaveLength(count);
  expect(source.rooms.task.members).toEqual(seats.map((s) => s.key));
  expect(seats.map((s) => s.purpose)).toEqual(
    ['development', 'critic', 'coordination'].slice(0, count),
  );
});
it('binds distinct roles, work areas and review handoffs in the task room', () => {
  const { source } = teamLayout(custom, 4);
  expect(source.rooms.task.contract).toContain('work/web');
  expect(source.rooms.task.contract).toContain('after web, api');
  expect(source.rooms.task.roles).toMatchObject({ web: 'Developer', qa: 'Critic' });
});
it.each([0, -1, 1.5, NaN, 2])(
  'rejects invalid or exceeded limit %s including coordinator',
  (limit) => {
    expect(() => teamLayout({ kind: 'team' }, limit)).toThrow();
  },
);
it.each([
  { kind: 'single', model: 'other' },
  { kind: 'pair', seats: [] },
  { kind: 'external' },
  ...[
    { key: '../web' },
    { purpose: 'owner' },
    { key: 'api' },
    { after: ['unknown'] },
    { after: ['qa'] },
    { brain: 'other' },
    { work: '' },
  ].map((change) => ({ kind: 'custom', seats: [{ ...seats[0], ...change }, ...seats.slice(1)] })),
])('rejects external seats, overrides and unsafe plans %#', (input) =>
  expect(() => teamLayout(input, 4)).toThrow(),
);
function fixture() {
  const role = { mission: 'write' };
  const cfg = {
    agentTemplates: {
      Developer: {
        role: { inline: role },
        brain: { inline: { model: 'old' } },
        coordinator: 'Assistant',
      },
    },
    agentTemplateRoleRefs: { Developer: 'Developer' },
    brainPresets: { mine: { model: 'gpt-5.4', harness: 'codex', session: 'acp' } },
    rolePresets: { Developer: role },
  } as unknown as FleetConfig;
  const input: TeamInput = {
    cfg,
    limit: 4,
    choice: () => ({ brain: 'mine', version: 'v1' }),
  };
  return input;
}
const task = { task_id: 'abc', idempotency_key: 'assistant-' + '0'.repeat(64) };
it('uses only explicitly chosen brain and records choices without settings', () => {
  const input = fixture();
  const { plan, templates } = compileTeam(task, { kind: 'single' }, input);
  expect(templates.Developer.brain).toEqual({ inline: input.cfg.brainPresets!.mine });
  expect(plan).toEqual({
    request: { kind: 'single' },
    seats: [{ key: 'developer', purpose: 'development', version: 'v1' }],
  });
});
it('compares requested seats and choices, not recorded versions or older fields', () => {
  const { plan } = compileTeam(task, { kind: 'single' }, fixture());
  const older = {
    ...plan,
    seats: plan.seats.map((s) => ({ ...s, version: 'other', grant: 'old' })),
    seal: 'old',
  };
  expect(sameTeam(older, plan)).toBe(true);
  const chosen = { ...plan, seats: plan.seats.map((s) => ({ ...s, selection: 'mine' })) };
  expect(sameTeam(chosen, plan)).toBe(false);
  const two = { kind: 'custom', seats: seats.slice(0, 2) };
  expect(sameTeam(compileTeam(task, two, fixture()).plan, plan)).toBe(false);
});
it.each([
  { env: { X: 'x' } },
  { owner_channel: {} },
  { auth_proxy: {} },
  { oversee: [] },
  { managed_cli: ['gh'] },
])('rejects unsafe template %#', (change) => {
  const input = fixture();
  Object.assign(input.cfg.agentTemplates!.Developer, change);
  expect(() => compileTeam(task, { kind: 'single' }, input)).toThrow();
});
import { validateTasksConfig } from '../src/rooms-tasks/config.js';
it('persists a positive integer task cap from the Fleet manifest', () => {
  expect(validateTasksConfig({ team_limit: 5 }, 'fixture').team_limit).toBe(5);
  for (const team_limit of [0, 1.5, -1, '4', null])
    expect(() => validateTasksConfig({ team_limit }, 'fixture')).toThrow();
});

it('accepts a single researcher and workspace defaults without imposing a coordinator or critic', () => {
  const input = fixture();
  input.cfg.agentTemplates!.Developer.coordinator = 'Other';
  input.cfg.defaults = { env: { EXAMPLE: 'value' }, auth_proxy: {} } as never;
  const seat = { key: 'analysis', purpose: 'research', work: 'Compare options', after: [] };
  const compiled = compileTeam(task, { kind: 'custom', seats: [seat] }, input);
  expect(compiled.source.rooms.task.members).toEqual(['analysis']);
  expect(compiled.templates.Researcher.coordinator).toBe('Other');
  expect(teamLayout({ kind: 'custom', seats: seats.slice(0, 2) }).seats).toHaveLength(2);
  expect(() => teamLayout({ kind: 'custom', seats: [{ ...seat, env: {} }] })).toThrow();
});
