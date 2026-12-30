import { configuredAgentTemplate } from '../config.js';
import { pinSelection } from './session-catalog.js';
import { layoutSupervisorId } from '../rooms-tasks/layout-control.js';
import { recordedMemberName } from '../rooms-tasks/task-state.js';
import { RoomLayoutService } from '../rooms-tasks/layout-service.js';
import type { TaskSupervisorOwner } from '../temp-lifecycle.js';
import type { SubscriptionPin } from '../subscriptions/store.js';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { loadConfig, type AgentTemplateDefinition, type ResolvedRole } from '../config.js';
import { analyzeRolePermissions } from '../permissions.js';
import { getTask } from '../rooms-tasks/task-state.js';
import { assertWorkspacePresent, assertSafeAncestors } from '../rooms-tasks/workspace.js';
import { memberAddition } from '../rooms-tasks/add-member.js';
import { validLayoutKey } from '../rooms-tasks/layout-config.js';
import { currentRoomSpec, type RoomLayoutState } from '../rooms-tasks/layout.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { CONFLICTING_AUTH_ENV, providerForHarness } from '../subscriptions/launch.js';
import { byProvider } from '../harness/subscription-profiles.js';
import { profileHome } from '../subscriptions/store.js';
import { FleetConfigService } from '../web/fleet-config-service.js';
import { TaskLayouts } from './task-layouts.js';
import { compileTeam, type TeamInput } from './team-plan.js';
import { createTeamReadiness, teamSelection } from './team-probes.js';
import { requireManualLaunch } from './team-authority.js';
import { roles, type TeamPurpose, type TeamBrains, type RetainedModel } from './team-models.js';
import { teamLayout, type TeamPlan } from './team-plan.js';
import { activeTeamAccount } from './team-account.js';

function deny(reason: string): never {
  throw Error('team_launch_' + reason);
}
export function launchInputs(
  configPath?: string,
  plan?: TeamPlan,
  brains: TeamBrains = {},
): TeamInput {
  const configuration = new FleetConfigService({ configPath });
  const revision = configuration.read().revision;
  const cfg = loadConfig(configuration.path);
  return {
    cfg,
    limit: cfg.tasks?.team_limit ?? 4,
    choice(purpose) {
      const seat = plan?.seats.find((s) => s.purpose === purpose);
      const selection = brains[purpose] ?? (seat ? seat.selection : null);
      const s = teamSelection(
        configuration,
        purpose,
        selection,
        selection === undefined ? seat?.version : undefined,
      );
      if ('reason' in s || configuration.read().revision !== revision)
        return deny(purpose + ':changed');
      if (s.choice.model === 'default') return deny(purpose + ':model');
      const { brain, version } = s.choice;
      return { brain, version, value: s.value, selection };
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
  const input = launchInputs(configPath, plan, brains);
  const { seats } = teamLayout(request, input.limit);
  const configuration = new FleetConfigService({ configPath });
  const signedIn = new Set<string>();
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
    if (signedIn.has(key)) continue;
    if (!(await account(s.provider, s.profileId))) return deny(purpose + ':sign_in');
    signedIn.add(key);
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
function assertTeamTask(task: TaskRecord) {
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
  return { plan: task.assistant_team, workspace: task.workspace };
}
function savedModel(template: AgentTemplateDefinition): RetainedModel {
  const brain = template.brain;
  if (!brain || !('inline' in brain)) return deny('snapshot');
  return { value: brain.inline as unknown as Record<string, unknown> };
}
/** Permission and credential checks for one seat that has not launched yet. */
function checkSeat(
  cfg: ReturnType<typeof loadConfig>,
  configPath: string | undefined,
  purpose: TeamPurpose,
  name: string,
  template: AgentTemplateDefinition,
) {
  const role = cfg.resolveAgentDefinition?.('TeamCheck_' + name, configuredAgentTemplate(template, name));
  if (!role) return deny('permissions');
  const analysis = analyzeRolePermissions(role);
  if (
    !analysis.supported ||
    analysis.conflicts?.length ||
    (analysis.floorSeverity === 'fail' && !analysis.floor?.meets)
  )
    return deny('permissions');
  const selected = teamSelection(
    new FleetConfigService({ configPath }),
    purpose,
    undefined,
    undefined,
    undefined,
    savedModel(template),
  );
  if ('reason' in selected) return deny(purpose + ':model');
  checkCredentials(role, selected.profileId);
  return { role, profileId: selected.profileId };
}
/** Build the layout run of a team that has none yet, from its saved choices. */
export function assistantLayout(task: TaskRecord, configPath?: string) {
  const { plan, workspace } = assertTeamTask(task);
  const input = launchInputs(configPath, plan);
  const { source, templates } = compileTeam(task, plan.request, input);
  for (const seat of plan.seats) {
    const name = roles[seat.purpose];
    templates[name].cwd = workspace.path;
    checkSeat(input.cfg, configPath, seat.purpose, name, templates[name]);
  }
  return { source, templates, plan };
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
      retained?: RetainedModel;
      permitted: () => boolean;
      space: () => boolean;
    },
  ): Promise<{ reason: string; checkedAt: number }>;
}
// The saved layout run is the record of what to launch. It is never compared with
// what the current version or configuration would generate. Runtime additions have
// their own launch receipt and review.
function inspect(id: string, state: RoomLayoutState, configPath?: string) {
  const task = getTask(id);
  if (!task.assistant_intent || !task.assistant_team || task.state === 'backlog' ||
      state.closed || state.closing || !state.agent_templates)
    return deny('task');
  const { plan } = assertTeamTask(task);

  const additions = Object.entries(state.additional_members ?? {});
  const layouts = additions.length ? new TaskLayouts(configPath) : undefined;
  for (const [key, added] of additions) {
    if (!validLayoutKey(key) || Object.hasOwn(state.definition.participants, key) ||
        added.room !== 'task' || added.role !== key || added.role === state.owner?.role ||
        added.template !== 'added-' + key || !state.agent_templates[added.template] ||
        state.agent_templates[added.template].cwd !== task.workspace?.path ||
        !state.rooms.task?.native || !/^[a-f0-9]{64}$/.test(added.hash) ||
        !['active', 'review'].includes(task.state)) return deny('snapshot');
    const receipt = memberAddition(id, added.request_id, layouts, added.hash);
    if (receipt.state === 'failed' || !receipt.roleId ||
        receipt.roleId !== recordedMemberName(id, 'layout:task-' + id + ':' + key))
      return deny('snapshot');
  }
  // A removed member keeps its record and history, but no longer has a seat.
  const removed = Object.entries(state.participants).filter(([, p]) => p.removed);
  const room = currentRoomSpec(state, 'task');
  if (
    Object.keys(state.rooms).some((k) => k !== 'task') ||
    state.controller !== layoutSupervisorId() ||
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
  return { task, plan };
}
/** The saved definition of an original seat that is about to launch for the first time. */
function savedSeat(task: TaskRecord, state: RoomLayoutState, key: string) {
  const name = state.definition.participants[key]?.agent_template;
  const saved = name ? state.agent_templates?.[name] : undefined;
  if (!name || !saved) return deny('seat');
  return { name, template: { ...structuredClone(saved), cwd: task.workspace!.path } };
}
// Validate local state before queuing. Each seat checks its own account when
// dispatching. An unrelated pending seat cannot veto this launch.
export async function preflightTeam(id: string, configPath?: string, _probe?: Probe) {
  const task = getTask(id);
  if (!task.assistant_intent) return deny('task');
  if (task.state === 'active' || task.state === 'review') return;
  if (!task.layout || !new TaskLayouts(configPath).runExists(task.layout)) {
    assistantLayout(task, configPath);
    return;
  }
  inspect(id, new RoomLayoutService(configPath).open('task-' + id, true).snapshot(), configPath);
}

// A guard belongs to a single engine instance. Its probe cache cannot cross plans.
export function teamGuard(runId: string, configPath?: string, probe?: Probe) {
  return async (state: RoomLayoutState, effect: string) => {
    requireManualLaunch();
    if (!/^task-[0-9a-z]{9}[0-9a-f]{8}$/.test(runId)) return;
    const id = runId.slice(5);
    const task = getTask(id);
    if (!task.assistant_intent) return;
    inspect(id, state, configPath);
    if (!effect.startsWith('spawn:')) return;
    const key = effect.slice(6);
    // RoomLayout enforces the addition's distinct live review guard. Its
    // account selection and recovery are independent of the original seats.
    if (Object.hasOwn(state.additional_members ?? {}, key)) return;
    const verify = () => {
      const { task, plan } = inspect(id, state, configPath);
      const seat = plan.seats.find((s) => s.key === key);
      if (!seat || state.participants[key].instance) return deny('seat');
      const cfg = loadConfig(configPath);
      const limit = cfg.tasks?.team_limit ?? 4;
      if (plan.seats.length > limit) throw Error('team_plan_capacity');
      const { name, template } = savedSeat(task, state, key);
      const { role } = checkSeat(cfg, configPath, seat.purpose, name, template);
      return { seat, role, template, space: () => plan.seats.length <= limit };
    };
    const { seat, role, template, space } = verify();
    const { assertSelected } = pinSelection([role.harness]);
    const result = await (probe ??= createTeamReadiness(configPath, undefined, undefined, true)).check(seat.purpose, {
      retained: savedModel(template),
      permitted: () => !getTask(id).terminal_intent,
      space,
    });
    if (result.reason !== 'ready') return deny(seat.purpose + ':' + result.reason);
    const recheck = () => {
      requireManualLaunch();
      verify();
      assertSelected();
    };
    recheck();
    return recheck;
  };
}

/** Run inside the supervisor, after launch staggering and subscription pinning.
 * A member that already launched starts with its saved launch settings; only its
 * first boot is checked. */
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
  const seat = current.assistant_team?.seats.find((s) => s.key === key);
  if (seat && (!pin || pin.unmanaged?.length)) return deny('binding');
  const read = () => new RoomLayoutService(configPath).open(runId, true).snapshot();
  const state = read();
  if (state.participants[key]?.instance) return;
  const { task } = inspect(id, state, configPath);
  if (!seat) {
    if (!state.additional_members?.[key]) return deny('seat');
    return;
  }
  const { name, template } = savedSeat(task, state, key);
  const retained = savedModel(template);
  const assertProfile = () => {
    const { profileId } = checkSeat(loadConfig(configPath), configPath, seat.purpose, name, template);
    if (profileId !== pin!.profileId || providerForHarness(role.harness) !== pin!.provider)
      return deny('profile');
  };
  assertProfile();
  const result = await (probe ?? createTeamReadiness(configPath, undefined, undefined, true)).check(seat.purpose, {
    retained,
    permitted: () => !getTask(id).terminal_intent,
    space: () => !!getTask(id).assistant_team,
  });
  if (result.reason !== 'ready') return deny(seat.purpose + ':' + result.reason);
  inspect(id, read(), configPath);
  assertProfile();
}
