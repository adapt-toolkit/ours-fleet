import { getAdapter, startsNewConversation } from '../harness/registry.js';
import { currentPermission, savedPermission } from '../permission-status.js';
import { SessionCatalog, type CatalogDependencies } from './session-catalog.js';
import { checkChoice, type Change, type Settings } from '../session/model-settings.js';
import { ConfigurationPolicyError } from './configuration-policy.js';
import { FleetError } from './errors.js';
import { digest } from '../assistant-chat/store.js';
import { instructionsPending, pendingReplacement } from '../assistant-chat/session-binding.js';
import { agentDir } from '../paths.js';
import { continuation, ContinuationError } from './continuation.js';
import { findRole, loadConfig, type AgentSelection } from '../config.js';
import { setupPermissions, permissionChoices } from './permission-choices.js';
import type { CommonPermissions } from '../config.js';

import type { SessionSnapshot } from '../session/types.js';
import { selectionRevision } from './account-selection.js';
import type { RoleCommandService } from './role-command-service.js';
import type { ProfileConfiguration } from './profile-configuration.js';
import { personalModelSettings } from './profile-model-settings.js';

export type ProfileServices = CatalogDependencies & {
  configuration?: ProfileConfiguration;
  commands?: Pick<RoleCommandService, 'execute'>;
};
export interface AgentContext {
  write?: 'not_written' | 'uncertain' | 'written';
  checkPublished?: () => void;
  services: ProfileServices;
  id: string;
  guard(): void;
  inspect(): Promise<{ snapshot?: SessionSnapshot; model(change?: Change): Promise<Settings> }>;
}
const invalid = (message: string) => new FleetError('invalid_request', message);
const stale = () => new FleetError('stale_state', 'Settings changed. Reload before continuing.');
const unavailable = () =>
  new FleetError('capability_unavailable', 'Chat settings are unavailable on this host.');
export type Input = { permissions?: CommonPermissions; harness?: string; model?: string; effort?: string | null; revision?: string };

function read(services: ProfileServices, id: string, revision?: string) {
  const configuration = services.configuration;
  if (!configuration) throw unavailable();
  const document = configuration.read(true);
  // One form may also switch harnesses. Bind both the current and possible
  // destination accounts, while keeping their identifiers out of the API.
  const accounts = selectionRevision();
  const current = { model: document.model, revision: digest([id, document.revision, accounts]) };
  if (revision !== undefined && current.revision !== revision) throw stale();
  const agent = current.model.agents[id];
  if (!agent) throw unavailable();
  const selection = agent.brain as AgentSelection;
  const brain = 'ref' in selection ? current.model.brains?.[selection.ref] : selection.inline;
  if (!brain) throw unavailable();
  const role = findRole(loadConfig(configuration.path), id);
  return { configuration, current, agent, brain, role, baseRevision: document.revision, accounts };
}

export async function view(context: AgentContext) {
  const { services, id, guard, inspect } = context;
  // The actual session can predate a save. Whitelist live metadata, never a
  // transcript, prompt, error, identity, login or local storage path.
  const { snapshot } = await inspect();
  guard();
  const { current, role } = read(services, id);
  const reported = snapshot?.runtimeModel?.value;
  const running = snapshot?.alive
    ? {
        harness: snapshot.runningHarness,
        model: reported,
        launchModel: snapshot.launchModel,
        effort: snapshot.reasoningEffort?.value,
        readiness: snapshot.readiness,
      }
    : null;
  const saved = { permissions: role.permissions, harness: role.harness, model: role.model ?? null, effort: role.effort ?? null };
  const pendingFresh = pendingReplacement(agentDir(id));
  let fresh = !!pendingFresh || !!(running?.harness && running.harness !== role.harness);
  try {
    continuation(role);
  } catch (error) {
    if (!(error instanceof ContinuationError)) throw error;
    fresh = true;
  }
  const access = { current: currentPermission(snapshot), saved: savedPermission(role) };
  return {
    revision: current.revision,
    running,
    saved,
    access,
    fresh,
    pendingFresh,
    ...(startsNewConversation(role.harness) ? {contextResume:false as const} : {}),
    instructionsPending: !startsNewConversation(role.harness) && instructionsPending(agentDir(id), role),
  };
}

export async function profileModel(
  context: AgentContext,
  scope: string,
  change?: Change,
): Promise<Settings> {
  const { services, id, guard } = context;
  guard();
  const { role, current } = read(services, id);
  const { harness } = role;
  let applyMode: ((value:string) => Promise<Settings>) | undefined;
  const before = await personalModelSettings(context, scope, current.revision, role, apply => {applyMode = apply;});
  guard();
  read(services, id, current.revision);
  if (!change || (before.error && !(change.kind === 'permission' && before.error === 'account_unavailable'))) return before;
  const error = checkChoice(before, change, false);
  if (error) return { ...before, error };
  if (change.kind === 'permission') {
    if (!applyMode) return {...before, error:'unsupported'};
    const applied = await applyMode(change.value);
    const after = await personalModelSettings(context, scope, current.revision, role);
    guard();
    read(services, id, current.revision);
    const confirmed = after.fields.find(f => f.kind === 'permission')?.value === change.value;
    return {...after, error:applied.error ?? (confirmed ? undefined : 'unconfirmed')};
  }
  const selected = (kind: Change['kind']) => before.fields.find((f) => f.kind === kind)?.value;
  const model = change.kind === 'model' ? change.value : selected('model');
  if (!model) return { ...before, error: 'unsupported' };
  const reset = before.fields
    .find((field) => field.kind === 'model')
    ?.options.find((option) => option.value === model)?.resetEffort;
  const effort = change.kind === 'effort' ? change.value : reset ? undefined : selected('effort');
  const next = await saveAgentSettings(
    context,
    { harness, revision: current.revision, model, effort },
    undefined,
    { scope, snapshot: before },
  );
  const after = read(services, id, next.revision);
  const response = await personalModelSettings(context, scope, next.revision, after.role);
  guard();
  read(services, id, next.revision);
  return response;
}
export async function saveAgentSettings(
  context: AgentContext,
  input: Input,
  onPublishing?: () => void,
  live?: { scope: string; snapshot: Settings },
) {
  const { services, id, guard } = context;
  guard();
  if (!input.revision) throw stale();
  const {
    configuration,
    current: document,
    baseRevision,
    accounts,
    agent,
    role,
    brain,
  } = read(services, id, input.revision);
  const { harness, model, effort } = await new SessionCatalog(services).verify(
    input,
    !(live && input.harness === role.harness && role.session === 'acp'),
    guard,
  );
  if (live) {
    guard();
    const latest = await personalModelSettings(context, live.scope, input.revision, role);
    if (
      latest.error ||
      latest.generation !== live.snapshot.generation ||
      latest.revision !== live.snapshot.revision
    )
      throw stale();
  }
  const changing = role.harness !== harness || role.session !== 'acp';
  if (changing || input.permissions !== undefined) {
    let policy: CommonPermissions | undefined;
    try {
      policy = setupPermissions(input.permissions === undefined ? role.permissions : input.permissions, harness);
    } catch {
      throw invalid('The selected permissions are incompatible with this harness. Choose one of ' +
        permissionChoices(harness).map(c => c.label).join(', ') + '.');
    }
    if (input.permissions !== undefined && policy) {
      // A replacement Brain has no native options. A retained Brain may
      // override a portable choice even when the configuration is valid.
      if (!changing && Object.keys(getAdapter(harness).nativePermissionOverrides(role.harness_options)).length)
        throw invalid('Remove the native permission override before choosing a permission policy.');
      agent.permissions = policy;
    }
  }
  // A permission-only save must keep following the shared Brain.
  const permissionsOnly = input.permissions !== undefined && !changing &&
    role.model === model && (role.effort ?? null) === (effort ?? null);
  if (!permissionsOnly) {
    const inline: Record<string, unknown> = changing ? {} : { ...brain };
    if (role.model !== model) delete inline.model_chain;
    Object.assign(inline, { harness, session: 'acp', model });
    if (effort) inline.effort = effort;
    else delete inline.effort;
    agent.brain = { inline };
  }
  guard();
  if (configuration.read().revision !== baseRevision || selectionRevision() !== accounts)
    throw stale();
  try {
    const result = await configuration.write(
      baseRevision,
      document.model,
      () => {
        guard();
        if (selectionRevision() !== accounts) throw stale();
        onPublishing?.();
        context.write = 'uncertain';
      },
      () => {
        context.write = 'written';
      },
    );
    context.write = 'written';
    context.checkPublished = () => {
      guard();
      if (selectionRevision() !== accounts || configuration.read().revision !== result.newRevision)
        throw stale();
    };
    context.checkPublished();
  } catch (error) {
    if (error instanceof ConfigurationPolicyError) throw error;
    if (error instanceof FleetError && ['unauthorized', 'forbidden'].includes(error.code))
      throw error;
    if (error instanceof FleetError && ['stale_state', 'conflict'].includes(error.code))
      throw stale();
    throw invalid('Could not save this choice. Check agent configuration and reload.');
  }
  return view(context);
}

export type Restart = {
  actionId?: string;
  confirmation?: string;
  revision?: string;
  fresh?: boolean;
};
export async function restartAgent(
  context: AgentContext,
  body: Restart,
  key: (s: string) => string,
) {
  const { services, id, guard: checkScope } = context;
  checkScope();
  if (!services.commands) throw unavailable();
  if (
    (body.confirmation !== undefined && body.confirmation !== id) ||
    typeof body.actionId !== 'string' ||
    !/^[A-Za-z0-9_-]{8,200}$/.test(body.actionId)
  )
    throw invalid('Invalid restart action ID or conflicting agent name.');
  const data = await view(context);
  if (data.pendingFresh || data.revision !== body.revision || body.fresh !== data.fresh)
    throw stale();
  const { actionId, confirmation } = body;
  await new SessionCatalog(services).verify(
    { ...data.saved, model: data.saved.model ?? undefined },
    data.fresh ? true : data.running?.harness === data.saved.harness ? false : 'existing',
    checkScope,
  );
  const guard = () => {
    checkScope();
    read(services, id, body.revision);
  };
  guard();
  return await services.commands.execute({
    roleId: id,
    actionId: key(actionId),
    confirmation,
    guard,
    action: data.fresh ? 'restart_fresh' : 'restart_resume',
  });
}
