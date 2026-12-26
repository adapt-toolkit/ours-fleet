import { commandArguments, commandName } from '../session/command-arguments.js';
import {
  checkChoice,
  type Change,
  type Configure,
  type Settings,
} from '../session/model-settings.js';
import type { HarnessCapabilityDeps } from './harness-capabilities.js';
import type { RoleSessionControl } from './session-control.js';
import { FleetError } from './errors.js';

type Dependencies = Pick<HarnessCapabilityDeps, 'claudeModels' | 'codexModels'> & {
  session(
    id: string,
  ): Promise<
    Pick<
      RoleSessionControl,
      'configureModel' | 'changeNativeSettings' | 'runNativeCommand' | 'nativeSettingsStatus'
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

/** One live target per request. Never pass the authority callback across
 * the control socket. Recheck after lookup and at the final adapter call. */
export class LiveSessionService {
  constructor(
    private readonly deps: Dependencies,
    private readonly id: string,
    private readonly guard: () => void,
  ) {}
  /** The Owner channel already holds the supervised session. Use the same
   * settings contract without a socket or prompt fallback. */
  static local(id: string, configure: Configure, guard: () => void) {
    return new LiveSessionService(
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
  async model(change?: Change) {
    const control = await this.resolve();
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
