import { configuredAgentTemplate } from '../config.js';
import { pinSelection } from './session-catalog.js';
import { layoutSupervisorId } from '../rooms-tasks/layout-control.js';
import { recordedMemberName } from '../rooms-tasks/task-state.js';
import { RoomLayoutService } from '../rooms-tasks/layout-service.js';
import type { TaskSupervisorOwner } from '../temp-lifecycle.js';
import type { SubscriptionPin } from '../subscriptions/store.js';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { canonicalJson } from '../canonical-json.js';
import { loadConfig, type AgentTemplateDefinition, type ResolvedRole } from '../config.js';
import { analyzeRolePermissions } from '../permissions.js';
import { getTask } from '../rooms-tasks/task-state.js';
import { assertWorkspacePresent, assertSafeAncestors } from '../rooms-tasks/workspace.js';
import { memberAddition } from '../rooms-tasks/add-member.js';
import { layoutDefinitionHash, validLayoutKey } from '../rooms-tasks/layout-config.js';
import { currentRoomSpec, type RoomLayoutState } from '../rooms-tasks/layout.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { CONFLICTING_AUTH_ENV, providerForHarness } from '../subscriptions/launch.js';
import { byProvider } from '../harness/subscription-profiles.js';
import { profileHome } from '../subscriptions/store.js';
import { FleetConfigService } from '../web/fleet-config-service.js';
import { TaskLayouts, taskScopedDefinition } from './task-layouts.js';
import { pinnedTeam, verifyReturningSeat, verifyTeam, type TeamInput } from './team-plan.js';
import { createTeamReadiness, teamSelection } from './team-probes.js';
import { requireManualLaunch } from './team-authority.js';
import { type TeamPurpose, type TeamBrains, type RetainedModel } from './team-models.js';
import { teamLayout, type TeamPlan } from './team-plan.js';
import { activeTeamAccount, subscriptionAccountRef } from './team-account.js';

function deny(reason: string): never {
  throw Error('team_launch_' + reason);
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export function launchInputs(
  configPath?: string,
  plan?: TeamPlan,
  brains: TeamBrains = {},
  accounts?: Map<string, string>,
): TeamInput {
  const configuration = new FleetConfigService({ configPath });
  const revision = configuration.read().revision;
  const cfg = loadConfig(configuration.path);
  return {
    cfg,
    limit: cfg.tasks?.team_limit ?? 4,
    choice(purpose, retained) {
      const seat = plan?.seats.find((s) => s.purpose === purpose);
      const explicit = brains[purpose];
      const selection = explicit ?? (seat ? seat.selection : null);
      const s = teamSelection(
        configuration,
        purpose,
        selection,
        selection === undefined ? seat?.version : undefined,
        undefined,
        retained,
      );
      if (
        'reason' in s ||
        configuration.read().revision !== revision ||
        ((!accounts || explicit === undefined) && seat && seat.version !== s.choice.version)
      )
        return deny(purpose + ':changed');
      if (s.choice.model === 'default') return deny(purpose + ':model');
      const { brain, version } = s.choice;
      const base = { brain, version, value: s.value, selection };
      // Verification reuses only the sealed digest. Live account identity is checked again by every readiness probe.
      if (!accounts && seat) return { ...base, pinnedGrant: seat.grant };
      const accountRef = accounts?.get(s.provider + '/' + s.profileId);
      if (!accountRef) return deny(purpose + ':account_unknown');
      return { ...base, accountRef };
    },
  };
}
export async function prepareTeamInputs(
  configPath: string | undefined,
  request: unknown,
  brains: TeamBrains = {},
  plan?: TeamPlan,
  account = activeTeamAccount,
) {
  const accounts = new Map<string, string>();
  const input = launchInputs(configPath, plan, brains, accounts);
  const { seats } = teamLayout(request, input.limit);
  const configuration = new FleetConfigService({ configPath });
  for (const purpose of new Set(seats.map((s) => s.purpose))) {
    const prior = plan?.seats.find((s) => s.purpose === purpose);
    const selection = brains[purpose] ?? (prior ? prior.selection : null);
    const s = teamSelection(
      configuration,
      purpose,
      selection,
      selection === undefined ? prior?.version : undefined,
    );
    if ('reason' in s) return deny(purpose + ':changed');
    if (s.choice.model === 'default') return deny(purpose + ':model');
    const key = s.provider + '/' + s.profileId;
    if (accounts.has(key)) continue;
    const identity = await account(s.provider, s.profileId);
    if (!identity) return deny(purpose + ':sign_in');
    const ref = subscriptionAccountRef(s.profileId, identity);
    if (!ref) return deny(purpose + ':account_unknown');
    accounts.set(key, ref);
  }
  return input;
}
export function taskTeamInputs(
  configPath: string | undefined,
  taskId: string,
  request: unknown,
  brains?: TeamBrains,
) {
  return prepareTeamInputs(configPath, request, brains, getTask(taskId).assistant_team);
}
function checkCredentials(role: ResolvedRole, profileId: string) {
  const provider = providerForHarness(role.harness);
  if (
    !provider ||
    CONFLICTING_AUTH_ENV[provider].some((k) => role.env?.[k] || process.env[k]) ||
    byProvider[provider].settingsAuth(profileHome(provider, profileId)).length
  )
    return deny('credentials');
}
export function assistantLayout(task: TaskRecord, configPath?: string) {
  return validateLayout(task, configPath);
}
function validateLayout(
  task: TaskRecord,
  configPath?: string,
  returning?: { key?: string; templates: Record<string, AgentTemplateDefinition> },
) {
  const link = task.layout;
  if (
    !link ||
    !task.assistant_intent ||
    !task.assistant_team ||
    !task.workspace ||
    task.deletion ||
    task.terminal_intent ||
    task.workspace_removal ||
    task.room_id ||
    task.template ||
    task.execution_plan ||
    task.no_room ||
    task.member_roles.length ||
    !['backlog', 'provisioning', 'active', 'review'].includes(task.state) ||
    link.run_id !== 'task-' + task.task_id
  )
    return deny('task');
  assertWorkspacePresent(task.workspace, 'task', task.task_id);
  const input = launchInputs(configPath, task.assistant_team);
  const { source, templates, plan, retained } = returning
    ? returning.key
      ? verifyReturningSeat(task, task.assistant_team, input, returning.key, returning.templates)
      : { ...pinnedTeam(task, task.assistant_team, returning.templates), retained: undefined }
    : { ...verifyTeam(task, task.assistant_team, input), retained: undefined };
  if (
    link.name !== 'assistant-' + plan.request.kind ||
    layoutDefinitionHash(source) !== link.definition_hash
  )
    return deny('source');
  const resolved = new Map<string, ResolvedRole>();
  const configuration = new FleetConfigService({ configPath });
  for (const [name, template] of Object.entries(templates)) {
    template.cwd = task.workspace.path;
    if (returning && (!returning.key || source.participants[returning.key].agent_template !== name)) continue;
    const role = input.cfg.resolveAgentDefinition?.('TeamCheck_' + name, configuredAgentTemplate(template, name));
    if (!role) return deny('permissions');
    const analysis = analyzeRolePermissions(role);
    if (
      !analysis.supported ||
      analysis.conflicts?.length ||
      (analysis.floorSeverity === 'fail' && !analysis.floor?.meets)
    )
      return deny('permissions');
    const seat = plan.seats.find((s) => source.participants[s.key].agent_template === name)!;
    const selected = teamSelection(
      configuration,
      seat.purpose,
      seat.selection,
      seat.selection === undefined ? seat.version : undefined,
      undefined,
      retained,
    );
    if ('reason' in selected || selected.choice.version !== seat.version) return deny('changed');
    checkCredentials(role, selected.profileId);
    resolved.set(name, role);
  }
  return { source, templates, plan, resolved, retained };
}
export function seatTemplate(
  task: TaskRecord,
  key: string,
  template: AgentTemplateDefinition,
  create = false,
) {
  if (task.assistant_team?.request.kind !== 'custom') return template;
  if (!task.workspace || !task.assistant_team.seats.some((s) => s.key === key))
    return deny('workspace');
  assertWorkspacePresent(task.workspace, 'task', task.task_id);
  const cwd = join(task.workspace.path, 'work', key);
  assertSafeAncestors(cwd);
  if (create) {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    assertSafeAncestors(cwd);
  }
  return { ...template, cwd };
}
interface Probe {
  check(
    purpose: TeamPurpose,
    seat: {
      version: string;
      grant?: string;
      selection?: import('./team-models.js').TeamBrain | null;
      retained?: RetainedModel;
      permitted: () => boolean;
      space: () => boolean;
    },
  ): Promise<{ reason: string; checkedAt: number }>;
}
// Runtime additions have their own launch receipt and review. The original
// team seal continues to cover exactly the initial templates and room source.
function inspect(id: string, state: RoomLayoutState, configPath?: string, returningKey?: string) {
  const task = getTask(id);
  if (!task.assistant_intent || !task.assistant_team || task.state === 'backlog' ||
      state.closed || state.closing || !state.agent_templates)
    return deny('task');

  const additions = Object.entries(state.additional_members ?? {});
  const templates = { ...state.agent_templates };
  const layouts = additions.length ? new TaskLayouts(configPath) : undefined;
  for (const [key, added] of additions) {
    if (!validLayoutKey(key) || Object.hasOwn(state.definition.participants, key) ||
        added.room !== 'task' || added.role !== key || added.role === state.owner?.role ||
        added.template !== 'added-' + key || !templates[added.template] ||
        templates[added.template].cwd !== task.workspace?.path ||
        !state.rooms.task?.native || !/^[a-f0-9]{64}$/.test(added.hash) ||
        !['active', 'review'].includes(task.state)) return deny('snapshot');
    const receipt = memberAddition(id, added.request_id, layouts, added.hash);
    if (receipt.state === 'failed' || !receipt.roleId ||
        receipt.roleId !== recordedMemberName(id, 'layout:task-' + id + ':' + key))
      return deny('snapshot');
    delete templates[added.template];
  }
  const returning = returningKey && state.participants[returningKey]?.instance &&
      task.assistant_team.seats.some(s => s.key === returningKey)
    ? { key: returningKey, templates }
    : additions.length ? { templates } : undefined;
  const compiled = validateLayout(task, configPath, returning);
  const expected = taskScopedDefinition(compiled.source, task);
  // A removed member keeps its record and history, but no longer has a seat.
  const removed = Object.entries(state.participants).filter(([, p]) => p.removed);
  const room = additions.length || removed.length ? currentRoomSpec(state, 'task') : expected.rooms.task;
  if (
    !same(expected, state.definition) ||
    Object.keys(state.rooms).some((k) => k !== 'task' || !same(state.rooms[k].spec, room)) ||
    state.controller !== layoutSupervisorId() ||
    !same(templates, compiled.templates) ||
    Object.keys(state.participants).length !== room.members.length + removed.length ||
    removed.some(([key, p]) => !p.instance || room.members.includes(key)) ||
    Object.keys(state.participants).some((key) => {
      const p = state.participants[key];
      return (
        !p?.owned ||
        (additions.length > 0 && !p.instance && Object.hasOwn(state.definition.participants, key)) ||
        (p.retired && !p.removed) ||
        p.instance?.remote ||
        (p.instance &&
          (p.instance.temporary !== true ||
            p.instance.supervisor !== state.controller ||
            !p.instance.agent ||
            p.instance.agent !== recordedMemberName(id, 'layout:task-' + id + ':' + key)))
      );
    })
  )
    return deny('snapshot');
  return { task, ...compiled };
}
// Validate local state before queuing. Each seat checks its own account when
// dispatching. An unrelated pending seat cannot veto this launch.
export async function preflightTeam(id: string, configPath?: string, _probe?: Probe) {
  const task = getTask(id);
  if (!task.assistant_intent) return deny('task');
  if (task.state === 'active' || task.state === 'review') return;
  const { plan } = assistantLayout(task, configPath);
  const runId = 'task-' + id;
  const current = () => {
    const latest = getTask(id);
    if (!latest.layout || !new TaskLayouts(configPath).runExists(latest.layout))
      return { ...assistantLayout(latest, configPath), state: undefined };
    const state = new RoomLayoutService(configPath).open(runId, true).snapshot();
    return { ...inspect(id, state, configPath), state };
  };
  const { plan: latest } = current();
  if (latest.seal !== plan.seal) return deny('changed');
}

// A guard belongs to a single engine instance. Its probe cache cannot cross plans.
export function teamGuard(runId: string, configPath?: string, probe?: Probe) {
  return async (state: RoomLayoutState, effect: string) => {
    requireManualLaunch();
    if (!/^task-[0-9a-z]{9}[0-9a-f]{8}$/.test(runId)) return;
    const id = runId.slice(5);
    const task = getTask(id);
    if (!task.assistant_intent) return;
    const { plan, resolved } = inspect(id, state, configPath);
    if (!effect.startsWith('spawn:')) return;
    const key = effect.slice(6);
    // RoomLayout enforces the addition's distinct live review guard. Its
    // account selection and recovery are independent of the original seats.
    if (Object.hasOwn(state.additional_members ?? {}, key)) return;
    const { assertSelected } = pinSelection([...resolved.values()].map((role) => role.harness));
    const seat = plan.seats.find((s) => s.key === key);
    if (!seat || state.participants[key].instance) return deny('seat');
    const result = await (probe ??= createTeamReadiness(configPath, undefined, undefined, true)).check(seat.purpose, {
      version: seat.version,
      grant: seat.grant,
      selection: seat.selection,
      permitted: () => !getTask(id).terminal_intent,
      space: () => plan.seats.length <= (loadConfig(configPath).tasks?.team_limit ?? 4),
    });
    if (result.reason !== 'ready') return deny(seat.purpose + ':' + result.reason);
    const recheck = () => {
      requireManualLaunch();
      if (
        state.participants[key]?.instance ||
        inspect(id, state, configPath).plan.seal !== plan.seal
      )
        return deny('changed');
      assertSelected();
    };
    recheck();
    return recheck;
  };
}
function runtimeFields(role: ResolvedRole) {
  const fields = [
    'harness',
    'session',
    'session_options',
    'model',
    'model_chain',
    'max_tokens',
    'autocompact_pct',
    'effort',
    'permissions',
    'harness_options',
    'auth_proxy',
    'env',
    'cwd',
    'coordinator',
    'isolation',
    'oversee',
    'owner_channel',
    'managed_cli',
    'mission',
    'persona',
    'briefing_file',
    'bio',
  ] as const;
  return JSON.parse(JSON.stringify(Object.fromEntries(fields.map((k) => [k, role[k]]))));
}

/** Run inside the supervisor, after launch staggering and subscription pinning.
 * Reconstruct the seat from trusted local state for both first boot and recovery. */
export async function checkTeamSession(
  owner: TaskSupervisorOwner,
  role: ResolvedRole,
  pin: SubscriptionPin | undefined,
  configPath?: string,
  probe?: Probe,
) {
  const id = owner.taskId;
  const current = getTask(id);
  if (!current.assistant_intent) return;
  if (!owner.layout) return deny('binding');
  const { participant: key, runId } = owner.layout;
  if (
    runId !== 'task-' + id ||
    owner.creationActionId !== runId + ':' + key ||
    role.name !== role.identity ||
    role.name !== recordedMemberName(id, 'layout:' + runId + ':' + key)
  )
    return deny('binding');
  if (!current.assistant_team?.seats.some((s) => s.key === key)) {
    const state = new RoomLayoutService(configPath).open(runId, true).snapshot();
    inspect(id, state, configPath, key);
    const added = state.additional_members?.[key];
    const template = added && state.agent_templates?.[added.template];
    if (!template) return deny('seat');
    const expected = loadConfig(configPath).resolveAgentDefinition?.(role.name, configuredAgentTemplate(template, role.name));
    if (!expected || !same(runtimeFields(expected), runtimeFields(role))) return deny('role');
    return;
  }
  if (!pin || pin.unmanaged?.length) return deny('binding');
  const read = () => {
    const state = new RoomLayoutService(configPath).open(runId, true).snapshot();
    const { task, templates, plan, source, retained } = inspect(id, state, configPath, key);
    const seat = plan.seats.find((s) => s.key === key);
    if (!seat) return deny('seat');
    const template = templates[source.participants[key].agent_template!];
    const actual = seatTemplate(task, key, template);
    const expected = loadConfig(configPath).resolveAgentDefinition?.(role.name, configuredAgentTemplate(actual, role.name));
    if (!expected || !same(runtimeFields(expected), runtimeFields(role))) return deny('role');
    const choice = teamSelection(
      new FleetConfigService({ configPath }),
      seat.purpose,
      seat.selection,
      seat.selection === undefined ? seat.version : undefined,
      undefined,
      retained,
    );
    if (
      'reason' in choice ||
      choice.choice.version !== seat.version ||
      choice.profileId !== pin.profileId ||
      providerForHarness(role.harness) !== pin.provider
    )
      return deny('profile');
    return { seat, seal: plan.seal, retained };
  };
  const { seat, seal, retained } = read();
  const result = await (probe ?? createTeamReadiness(configPath, undefined, undefined, true)).check(seat.purpose, {
    version: seat.version,
    grant: seat.grant,
    selection: seat.selection,
    retained,
    permitted: () => !getTask(id).terminal_intent,
    space: () => !!getTask(id).assistant_team,
  });
  if (result.reason !== 'ready') return deny(seat.purpose + ':' + result.reason);
  if (read().seal !== seal) return deny('changed');
}
