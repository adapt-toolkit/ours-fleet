import { sessionLookupFrom } from './session-missions.js';
import {
  profileModel,
  view,
  saveAgentSettings,
  restartAgent,
  type ProfileServices,
  type Input as ProfileInput,
  type Restart,
  type AgentContext,
} from './agent-profile.js';
import { checkProfileAccess } from './profile-model-settings.js';
import { commandArguments, commandName } from '../session/command-arguments.js';
import {
  checkChoice,
  type Change,
  type Configure,
  type Settings,
} from '../session/model-settings.js';
import type { RoleSessionControl, RoleSessionControlAdapter } from './session-control.js';
import { FleetError } from './errors.js';

type Dependencies = ProfileServices & {
  session(
    id: string,
  ): Promise<
    Partial<
      Pick<
        RoleSessionControl,
        | 'conversationPage'
        | 'sendText'
        | 'submitPromptV2'
        | 'submitLocalPrompt'
        | 'sendLocalText'
        | 'interrupt'
        | 'interruptV2'
        | 'interruptPromptV2'
        | 'respondPermission'
        | 'respondPermissionV2'
        | 'applyIntegrationUpdate'
        | 'configureModel'
        | 'changeNativeSettings'
        | 'runNativeCommand'
        | 'nativeSettingsStatus'
        | 'describe'
      >
    >
  >;
};
type Input = Record<string, unknown>;
type Prompt = Parameters<NonNullable<RoleSessionControl['submitPromptV2']>>[0];
const limits = { model: 200, effort: 32, approvals: 64, sandbox: 64, profile: 200 };

export function modelChange(value: unknown): Change {
  const c = value as Change;
  if (
    !c ||
    !['model', 'effort', 'permission'].includes(c.kind) ||
    [c.value, c.generation, c.revision].some(
      (v) => typeof v !== 'string' || !v.trim() || v.length > 256,
    ) ||
    Object.keys(c).some((k) => !['generation', 'revision', 'kind', 'value'].includes(k))
  )
    throw new FleetError('invalid_request', 'Invalid model setting.');
  return c;
}
function token(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new FleetError('invalid_request', 'Invalid session command.');
  return value.trim();
}
function request(input: Input) {
  return {
    commandId: token(input?.commandId, 200),
    sessionGeneration: token(input?.sessionGeneration),
  };
}

/** One authorized target per request. Never pass the authority callback across
 * the control socket. Recheck after lookup and at the final adapter call. */
export class SessionManagement {
  /** A link grants membership only. It never gives a mission control over
   * the session process, so this path needs no session control socket. */
  static associations(
    rooms: Pick<import('./task-room-service.js').TaskRoomApplicationService, 'sessionMissions'>,
    rows: Parameters<typeof sessionLookupFrom>[0],
    guard?: () => void,
  ) {
    return rooms.sessionMissions(sessionLookupFrom(rows), guard);
  }

  constructor(
    private readonly deps: Dependencies,
    private readonly id: string,
    private readonly guard: () => void,
    private readonly beforeProfileResponse?: (verify: () => void) => void,
  ) {}
  /** The Owner channel already holds the supervised session. Use the same
   * settings contract without a socket or prompt fallback. */
  static local(id: string, configure: Configure, guard: () => void) {
    return new SessionManagement(
      {
        session: async () => ({
          configureModel: (change, _deps, verify) => configure(change, verify),
        }),
      },
      id,
      guard,
    );
  }
  /** Pin one local control for the lifetime of send/attach. Only a successful
   * capability read can select the compatibility path. No browser authority
   * or user-supplied origin crosses this boundary. */
  static async console(id: string, adapter: Pick<RoleSessionControlAdapter, 'describe' | 'localControl'>,
    guard: () => void = () => {}) {
    guard();
    const description = await adapter.describe();
    guard();
    const { snapshot, protocolVersion, features } = description;
    const modern = features.includes('local_console_v1');
    const generation = modern ? snapshot?.generation : undefined;
    if (typeof snapshot?.alive !== 'boolean' || ![1, 2, 3].includes(protocolVersion) ||
        (modern && (protocolVersion !== 3 || !generation?.trim())))
      throw new FleetError('capability_unavailable', 'Cannot verify console capabilities.');
    const control = adapter.localControl(generation);
    const service = new SessionManagement({ session: async () => control }, id, guard);
    return {
      generation,
      submit: (commandId: string, text: string, expectedSessionGeneration = generation) =>
        service.submit({ commandId, text, source: 'local_console', expectedSessionGeneration },
          { allowLegacy: !modern }),
      interrupt: (commandId: string) => service.interrupt(modern ? { commandId } : {}, !modern),
      permission: (commandId: string, permissionId: string, optionId: string) =>
        service.permission(permissionId, modern ? { commandId, sessionGeneration: generation, optionId } : { optionId }, !modern),
    };
  }

  async selectModel(value: string): Promise<Settings> {
    const current = await this.model();
    if (current.error) return current;
    const change = modelChange({
      generation: current.generation,
      revision: current.revision,
      kind: 'model',
      value,
    });
    const error = checkChoice(current, change, false);
    if (error) return { ...current, error };
    const result = await this.model(change);
    if (
      !result.error &&
      (result.generation !== current.generation ||
        result.fields.find((f) => f.kind === 'model')?.value !== value)
    )
      return { ...result, error: 'unconfirmed' };
    return result;
  }

  private async resolve() {
    this.guard();
    const control = await this.deps.session(this.id);
    this.guard();
    return control;
  }
  private get context(): AgentContext {
    return { services: this.deps, id: this.id, guard: this.guard, inspect: () => this.inspect() };
  }
  profile() {
    return view(this.context);
  }
  private async editProfile<T>(work: (context: AgentContext) => Promise<T>) {
    const context = this.context;
    try {
      const result = await work(context);
      const verify = context.checkPublished;
      if (verify) {
        verify();
        this.beforeProfileResponse?.(() => {
          try {
            verify();
          } catch (error) {
            this.profileFailure(context, error);
          }
        });
      }
      return result;
    } catch (error) {
      return this.profileFailure(context, error);
    }
  }
  private profileFailure(context: AgentContext, error: unknown): never {
    const write = context.write ?? 'not_written';
    const code = error instanceof FleetError ? error.code : 'internal';
    if (write === 'not_written') {
      if (!(error instanceof FleetError)) throw error;
      throw new FleetError(code, error.message, {
        ...error.options,
        details: { ...error.details, write, submitted: false },
      });
    }
    // Never include a profile or underlying read error in a withheld reply.
    throw new FleetError(
      code,
      write === 'written'
        ? 'Settings saved. Reload to view the current profile.'
        : 'Save could not be verified.',
      {
        retryable: false,
        details: { write, submitted: true, response: 'withheld' },
      },
    );
  }
  save(input: ProfileInput, onPublishing?: () => void) {
    return this.editProfile((context) => saveAgentSettings(context, input, onPublishing));
  }
  apply(body: Restart, key: (id: string) => string) {
    return restartAgent(this.context, body, key);
  }
  async model(
    change?: Change,
    target: { kind: 'live' } | { kind: 'profile'; scope: string } = { kind: 'live' },
  ): Promise<Settings> {
    if (change !== undefined) change = modelChange(change);
    if (target.kind === 'profile' && change?.kind === 'permission')
      return profileModel(this.context, target.scope, change);
    if (target.kind === 'profile')
      return change
        ? this.editProfile((context) => profileModel(context, target.scope, change))
        : profileModel(this.context, target.scope);
    return this.configure(await this.resolve(), change);
  }

  /** Describe and read through the same control. An offline profile is still
   * editable. An expired authorization can never stand in for offline. */
  private async inspect() {
    const control = await this.resolve().catch(checkProfileAccess);
    this.guard();
    const snapshot = await control
      ?.describe?.()
      .then((d) => d.snapshot)
      .catch(checkProfileAccess);
    this.guard();
    return {
      snapshot,
      model: async (change?: Change) => {
        if (!control)
          throw new FleetError('capability_unavailable', 'Model settings are not supported.');
        return this.configure(control, change);
      },
    };
  }
  private async configure(control: Awaited<ReturnType<Dependencies['session']>>, change?: Change) {
    this.guard();
    if (!control.configureModel)
      throw new FleetError('capability_unavailable', 'Model settings are not supported.');
    const { codexModels, claudeModels } = this.deps;
    const result = await control.configureModel(change, { codexModels, claudeModels }, this.guard);
    if (!change) this.guard();
    return result;
  }
  async checkAttachmentGeneration(generation: string) {
    const control = await this.resolve();
    if (!control.conversationPage || !control.submitPromptV2)
      throw new FleetError('capability_unavailable', 'Session-bound attachments are unavailable');
    const page = await control.conversationPage({ limit: 1 });
    this.guard();
    if (page.snapshot.sessionGeneration !== generation)
      throw new FleetError('stale_state', 'Agent session changed. Select the files again.');
  }

  /** A bound prompt never falls back to sending untracked text. */
  async submitBound(input: Prompt, unavailable?: () => never) {
    const result = await this.submit(input, { unavailable });
    if (result.action !== 'session.submit_prompt')
      throw new FleetError('capability_unavailable', 'A receipt is required.');
    return result.receipt;
  }

  /** Bound prompts never fall back to untracked text. */
  async submit(
    input: Prompt | { source: 'local_console'; commandId: string; text: string; expectedSessionGeneration?: string;
      feedReply?: never; expectedIdentityCid?: never; requireIdle?: never },
    options: {
      allowLegacy?: boolean;
      unavailable?: () => never;
      beforeAdmission?: () => void;
    } = {},
  ) {
    const control = await this.resolve();
    if (input.source === 'local_console') {
      if (control.submitLocalPrompt) {
        const commandId = token(input.commandId, 200);
        const expectedSessionGeneration = token(input.expectedSessionGeneration);
        this.guard();
        const receipt = await control.submitLocalPrompt({
          commandId, text: input.text, source: 'local_console', expectedSessionGeneration,
        });
        return { action: 'session.submit_prompt' as const, receipt };
      }
      if (!options.allowLegacy || !control.sendLocalText || input.expectedSessionGeneration !== undefined)
        throw new FleetError('capability_unavailable', 'Local console receipts unavailable.');
      this.guard();
      return { action: 'session.send_text' as const, receipt: await control.sendLocalText(input.text) };
    }
    if (control.submitPromptV2) {
      if (input.expectedIdentityCid !== undefined) {
        this.guard();
        const description = await control.describe?.();
        this.guard();
        if (!description?.features.includes('identity_bound_prompts'))
          throw new FleetError(
            'capability_unavailable',
            'this agent session cannot verify its identity at admission',
          );
      }
      this.guard();
      // Store any attachment presentation at final admission, after capability
      // discovery or native queueing and before the first visible ledger event.
      const receipt = await control.submitPromptV2(input, () => {
        this.guard();
        options.beforeAdmission?.();
      });
      return { action: 'session.submit_prompt' as const, receipt };
    }
    if (
      !options.allowLegacy ||
      !control.sendText ||
      options.beforeAdmission !== undefined ||
      input.expectedSessionGeneration !== undefined ||
      input.requireIdle ||
      input.expectedIdentityCid !== undefined ||
      input.feedReply !== undefined
    ) {
      if (options.unavailable) return options.unavailable();
      throw new FleetError('capability_unavailable', 'This session cannot accept a bound prompt.');
    }
    this.guard();
    return { action: 'session.send_text' as const, receipt: await control.sendText(input.text) };
  }

  /** Control actions can be used without opening a private transcript.
   * Owner commands require a receipt; only older web clients may omit it. */
  async interrupt(input: Input, allowLegacy = false) {
    const commandId =
      typeof input.commandId === 'string' && input.commandId.trim() ? input.commandId : undefined;
    const { expectedSessionGeneration, promptId } = input;
    const control = await this.resolve();
    if (expectedSessionGeneration !== undefined || promptId !== undefined) {
      if (
        !commandId ||
        typeof expectedSessionGeneration !== 'string' ||
        !expectedSessionGeneration.trim() ||
        typeof promptId !== 'string' ||
        !promptId.trim()
      )
        throw new FleetError(
          'invalid_request',
          'Targeted interrupt requires commandId, expectedSessionGeneration and promptId',
        );
      if (!control.interruptPromptV2)
        throw new FleetError('capability_unavailable', 'Targeted voice interrupt is unavailable');
      this.guard();
      const receipt = await control.interruptPromptV2(
        { commandId, expectedSessionGeneration, promptId },
        this.guard,
      );
      return { action: 'session.interrupt_voice', receipt };
    }
    this.guard();
    if (commandId && control.interruptV2)
      return { action: 'session.interrupt', receipt: await control.interruptV2(commandId, this.guard) };
    if (!allowLegacy || !control.interrupt)
      throw new FleetError('capability_unavailable', 'interrupt is unavailable');
    return { action: undefined, receipt: await control.interrupt() };
  }

  async permission(permissionId: string, input: Input, allowLegacy = false) {
    const { feedback } = input;
    if (feedback !== undefined && (typeof feedback !== 'string' || feedback.length > 1000))
      throw new FleetError('invalid_request', 'feedback must be text of at most 1000 characters');
    const commandId = typeof input.commandId === 'string' ? input.commandId.trim() : '';
    const sessionGeneration =
      typeof input.sessionGeneration === 'string' ? input.sessionGeneration.trim() : '';
    const optionId = typeof input.optionId === 'string' ? input.optionId : '';
    const control = await this.resolve();
    if (control.respondPermissionV2) {
      if (!commandId || !sessionGeneration || !optionId)
        throw new FleetError(
          'invalid_request',
          'commandId, sessionGeneration and optionId are required',
        );
      this.guard();
      const receipt = await control.respondPermissionV2({
        commandId,
        permissionId,
        optionId,
        sessionGeneration,
        ...(feedback !== undefined ? { feedback } : {}),
      });
      return { action: 'session.respond_permission', receipt };
    }
    if (
      !allowLegacy ||
      !control.respondPermission ||
      input.sessionGeneration !== undefined ||
      input.commandId !== undefined ||
      feedback !== undefined
    )
      throw new FleetError('capability_unavailable', 'permission response is unavailable');
    if (!optionId) throw new FleetError('invalid_request', 'optionId is required');
    this.guard();
    return {
      action: undefined,
      receipt: await control.respondPermission({ permissionId, optionId }),
    };
  }

  async updateIntegration(input: Input) {
    const command = request(input);
    const control = await this.resolve();
    if (!control.applyIntegrationUpdate)
      throw new FleetError('capability_unavailable', 'This session cannot apply an Ours update.');
    this.guard();
    return control.applyIntegrationUpdate(command, this.guard);
  }

  async nativeStatus(input: Input) {
    const commandId = token(input?.commandId, 200);
    const control = await this.resolve();
    if (!control.nativeSettingsStatus)
      throw new FleetError('capability_unavailable', 'Session settings are unavailable.');
    const result = await control.nativeSettingsStatus(commandId);
    this.guard();
    return result;
  }
  async native(input: Input) {
    const base = request(input);
    const keys = (Object.keys(limits) as Array<keyof typeof limits>).filter(
      (k) => input[k] !== undefined,
    );
    if (
      keys.length !== 1 ||
      Object.keys(input).some(
        (k) => k !== 'commandId' && k !== 'sessionGeneration' && k !== keys[0],
      )
    )
      throw new FleetError('invalid_request', 'Choose one setting to change.');
    const key = keys[0]!;
    const value = token(input[key], limits[key]);
    const control = await this.resolve();
    if (!control.changeNativeSettings)
      throw new FleetError('capability_unavailable', 'Change it in the terminal.');
    return control.changeNativeSettings({ ...base, [key]: value }, this.guard);
  }
  async command(input: Input) {
    const base = request(input);
    const command = commandName(token(input.command));
    const args = input.args === undefined ? '' : input.args;
    if (
      Object.keys(input).some(
        (k) => !['commandId', 'sessionGeneration', 'command', 'args'].includes(k),
      ) ||
      !command ||
      typeof args !== 'string' ||
      args.length > 2000
    )
      throw new FleetError('invalid_request', 'Invalid session command.');
    const control = await this.resolve();
    if (!control.runNativeCommand)
      throw new FleetError('capability_unavailable', `/${command} works only in the terminal.`);
    const { codexModels, claudeModels } = this.deps;
    return control.runNativeCommand(
      { ...base, command, args: commandArguments(command, args) },
      this.guard,
      {
        codexModels,
        claudeModels,
      },
    );
  }
}
