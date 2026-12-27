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
import type { RoleSessionControl } from './session-control.js';
import { FleetError } from './errors.js';

type Dependencies = ProfileServices & {
  session(
    id: string,
  ): Promise<
    Partial<
      Pick<
        RoleSessionControl,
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
const limits = { model: 200, effort: 32, approvals: 64, sandbox: 64, profile: 200 };

export function modelChange(value: unknown): Change {
  const c = value as Change;
  if (
    !c ||
    !['model', 'effort'].includes(c.kind) ||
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
      model: async () => {
        if (!control)
          throw new FleetError('capability_unavailable', 'Model settings are not supported.');
        return this.configure(control);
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
