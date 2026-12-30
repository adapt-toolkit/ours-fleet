import { getAdapter, knownAdapters, productionAdapters } from '../harness/registry.js';
import { FleetError, LaunchPrerequisiteError } from './errors.js';
import {
  harnessCapabilities,
  installation,
  validateBrainChoice,
  type HarnessCapabilityDeps,
  type BrainChoice,
} from './harness-capabilities.js';
import { selectionRevision, selectionSnapshot } from './account-selection.js';
import type { SubscriptionService } from '../subscriptions/service.js';
import { PURPOSE_BRAINS, type InitAnswers, type PurposeChoice } from '../init-wizard.js';
import { resolveModelChain } from '../config.js';
export type CatalogDependencies = Pick<HarnessCapabilityDeps, 'claudeModels' | 'codexModels'> & {
  subscriptions?: Pick<SubscriptionService, 'list' | 'check'>;
  harnessMissing?(harness: string): Promise<string | undefined>;
};
type ChoiceSource =
  'explicit' | 'resolved' | { kind: 'direct-cli'; warn: (message: string) => void };
type ProfileChoice = { harness?: string; session?: string; model?: string; effort?: string | null };
const invalid = (message: string) => new FleetError('invalid_request', message);
const stale = () =>
  new FleetError('stale_state', 'The selected account changed. Reload the model choices.');

export function selectionGuard(harnesses: string[]) {
  return pinSelection(harnesses).assertSelected;
}

export function pinSelection(
  harnesses: string[],
  capture: ReturnType<typeof selectionSnapshot> = selectionRevision,
) {
  const providers = [
    ...new Set(
      harnesses.flatMap((harness) => {
        const provider = knownAdapters().includes(harness)
          ? getAdapter(harness).modelSettings?.profile.provider
          : undefined;
        return provider ? [provider] : [];
      }),
    ),
  ];
  const revision = providers.length ? capture(providers) : undefined;
  return {
    revision,
    assertSelected() {
      if (providers.length && selectionRevision(providers) !== revision) throw stale();
    },
  };
}

export const ONBOARDING_WORK = ['coordination', 'development', 'review'] as const;

/** Host model catalogue. Adapter discovery and account health may both yield.
 * Reject a report collected across a change of active subscriptions. */
export class SessionCatalog {
  constructor(private readonly deps: CatalogDependencies) {}
  async describe(
    options: Pick<HarnessCapabilityDeps, 'harnesses' | 'checkReadiness' | 'onboarding'> = {},
  ) {
    const assertSelected = selectionGuard(options.harnesses ?? productionAdapters());
    const { codexModels, claudeModels } = this.deps;
    const report = await harnessCapabilities({ ...options, codexModels, claudeModels });
    assertSelected();
    return report;
  }

  async validateChanges(
    choices: (BrainChoice & { target: string })[],
    capture: ReturnType<typeof selectionSnapshot>,
    source: ChoiceSource = 'resolved',
  ) {
    if (!choices.length) return () => {};
    const harnesses = [...new Set(choices.map((c) => c.harness))];
    const { assertSelected } = pinSelection(harnesses, capture);
    assertSelected();
    const catalogue = await this.describe({ harnesses, checkReadiness: false });
    assertSelected();
    for (const choice of choices) {
      const harness = catalogue.harnesses.find((h) => h.harness === choice.harness);
      if (choice.model != null && harness?.discovery?.state === 'unknown')
        throw new FleetError(
          'prerequisite_unavailable',
          choice.target + ' could not load the model list. Check the active profile and retry.',
        );
      const checked = validateBrainChoice(catalogue, choice);
      if (checked.ok) continue;
      // Missing packaged metadata is different from a failed live lookup.
      // Only a direct operator can explicitly ask to pass through that choice.
      if (
        checked.code === 'effort_unknown' &&
        typeof source === 'object' &&
        source.kind === 'direct-cli' &&
        harness &&
        !harness.discovery &&
        getAdapter(choice.harness).modelSettings?.forwardsExplicitEffort
      ) {
        source.warn(
          'Fleet cannot verify effort support from the packaged model list. The harness will receive the requested settings unchanged.',
        );
        continue;
      }
      // Preserve the manual-entry diagnostic, never echo a resolved configuration value.
      if (source === 'explicit') throw invalid(`${choice.target}: ${checked.message}`);
      // Do not echo variable expansions or private provider diagnostics.
      const reason: Record<string, string> = {
        model_unavailable: 'the selected model is unavailable for this profile.',
        model_required: 'a model is required.',
        effort_unknown: 'effort support is unknown for this choice.',
        harness_unsupported: 'the harness is unavailable.',
        session_unsupported: 'this session type is unsupported.',
      };
      throw invalid(
        choice.target +
          ' — ' +
          (reason[checked.code] ??
            (checked.code.startsWith('effort_')
              ? 'the selected effort is unsupported.'
              : 'the selected model is unsupported.')),
      );
    }
    return assertSelected;
  }

  private setupAdapters() {
    return productionAdapters()
      .flatMap((harness) => {
        const policy = getAdapter(harness).modelSettings;
        if (!policy?.onboarding) return [];
        return [{ harness, provider: policy.profile.provider, ...policy.onboarding }];
      })
      .sort((a, b) => a.order - b.order);
  }

  async setupReport(guard: () => void) {
    const adapters = this.setupAdapters();
    const ids = adapters.map((a) => a.harness);
    const revision = selectionRevision();
    // Uninstalled tools still need their installation instructions and packaged choices.
    const [harnesses, capabilities, providers] = await Promise.all([
      Promise.all(
        ids.map(async (harness) => {
          const result = await installation(harness);
          return typeof result === 'string'
            ? { harness, ok: false, checks: [{ name: 'availability', ok: false, detail: result }] }
            : { harness, ...result };
        }),
      ),
      this.describe({ harnesses: ids, checkReadiness: false, onboarding: true }),
      this.deps.subscriptions?.list() ?? [],
    ]);
    guard();
    if (selectionRevision() !== revision) throw stale();
    const legacy: Record<string, unknown> = {};
    const catalog = capabilities.harnesses.flatMap((item) => {
      const field = adapters.find((a) => a.harness === item.harness)?.discoveryField;
      if (field && item.discovery) legacy[field] = item.discovery;
      return item.models
        .filter((model) => model.available && model.source === 'adapter' && model.efforts !== null)
        .map((model) => ({
          harness: item.harness,
          session: 'acp',
          model: model.id,
          label: model.label,
          efforts: model.efforts,
        }));
    });
    return { harnesses: harnesses.map(h => ({ ...h, permissionChoices: capabilities.harnesses.find(c => c.harness === h.harness)?.permissionChoices })), catalog, ...legacy, providers, selectionRevision: revision };
  }
  setupCurrent(revision: unknown) {
    return revision === selectionRevision();
  }

  async setupChoices(body: unknown, guard: () => void) {
    const adapters = this.setupAdapters();
    const request = body as
      { selectionRevision?: unknown; models?: Record<string, unknown> } | undefined;
    const requested = request?.models;
    if (!!requested?.development !== !!requested?.review)
      throw new FleetError('invalid_request', 'Choose both Developer and Critic models, or leave mission models for later');
    // Older clients have no revision. Pin their selection from request admission.
    const revision =
      request?.selectionRevision === undefined ? selectionRevision() : request.selectionRevision;
    const assertCurrent = () => {
      guard();
      if (!this.setupCurrent(revision)) throw stale();
    };
    assertCurrent();
    const capabilities = await this.describe({
      harnesses: adapters.map((a) => a.harness),
      onboarding: true,
      checkReadiness: false,
    });
    assertCurrent();
    const models = {} as InitAnswers['models'];
    for (const work of ONBOARDING_WORK) {
      const choice = requested?.[work];
      if (work !== 'coordination' && choice === undefined) continue;
      const label = PURPOSE_BRAINS[work].label;
      if (!choice || typeof choice !== 'object' || !('effort' in choice))
        throw new FleetError(
          'invalid_request',
          `choose a harness, model and effort for the ${label} Brain`,
        );
      const { harness, model, effort } = choice as {
        harness?: unknown;
        model?: unknown;
        effort?: unknown;
      };
      if (
        typeof harness !== 'string' ||
        typeof model !== 'string' ||
        (effort !== null && typeof effort !== 'string')
      )
        throw new FleetError(
          'invalid_request',
          `choose a harness, model and effort for the ${label} Brain`,
        );
      const check = validateBrainChoice(capabilities, { harness, session: 'acp', model, effort });
      // Setup offers the adapters' maintained models only, each with an explicit effort when it has one.
      if (!check.ok) throw new FleetError('invalid_request', `${label} Brain: ${check.message}`);
      if (!check.model || check.model.source !== 'adapter')
        throw new FleetError('invalid_request', `${label} Brain: choose a supported model`);
      if (check.model.efforts?.length && effort === null)
        throw new FleetError(
          'invalid_request',
          `${label} Brain: choose an effort for ${check.model.label} (${check.model.efforts.join(', ')})`,
        );
      models[work] = {
        harness: harness as PurposeChoice['harness'],
        session: 'acp',
        model,
        effort: effort as string | null,
      };
    }

    const chosen = Object.values(models);
    const subscriptions = [
      ...new Set(
        chosen.map((model) => adapters.find((a) => a.harness === model.harness)!.provider),
      ),
    ];
    const oneModel =
      new Set(chosen.map((model) => JSON.stringify([model.harness, model.model]))).size === 1;
    const answers: Omit<InitAnswers, 'assistantName'> = {
      models,
      subscriptions,
      assignmentStrategy: oneModel ? 'one-model' : 'per-job',
    };
    return { answers, assertCurrent };
  }

  // A new agent's own harness/model/effort must be one its adapter supports; saved Brains are used as they are.
  async inline(brain: object | undefined, source: ChoiceSource = 'explicit') {
    if (!brain || typeof brain !== 'object') return;
    const value = brain as BrainChoice & { model_chain?: string[] };
    const harness = String(value.harness);
    const models = resolveModelChain(value.model ?? undefined, value.model_chain) ?? [value.model];
    const assertSelected = await this.validateChanges(
      models.map((model) => ({
        target: 'Brain',
        harness,
        session: value.session,
        effort: value.effort,
        model,
      })),
      selectionSnapshot(),
      source,
    );
    const missing = await this.deps.harnessMissing?.(harness);
    assertSelected();
    if (missing) throw new FleetError('prerequisite_unavailable', `Brain: ${missing}`);
  }

  async verify(
    input: ProfileChoice,
    checkReadiness: boolean | 'existing' = true,
    guard?: () => void,
  ) {
    const services = this.deps;
    guard?.();
    const { harness, model, effort } = input;
    if (
      !harness ||
      !knownAdapters().includes(harness) ||
      typeof model !== 'string' ||
      !model.trim() ||
      (effort != null && typeof effort !== 'string')
    )
      throw invalid('Choose a supported harness, model and effort.');
    const provider = getAdapter(harness).modelSettings?.profile.provider;
    if (!provider)
      throw new FleetError(
        'capability_unavailable',
        'Account settings are unavailable on this host.',
      );
    const subscriptions = services.subscriptions;
    if (!subscriptions)
      throw new FleetError(
        'capability_unavailable',
        'Account settings are unavailable on this host.',
      );
    const active = async () =>
      (await subscriptions.list(true)).find((p) => p.provider === provider)?.activeProfileId;
    const assertSelected = selectionGuard([harness]);
    const id = await active();
    guard?.();
    if (!id) throw invalid('Connect the selected subscription in Settings.');
    const [account, report] = await Promise.all([
      subscriptions.check(provider, id),
      this.describe({
        harnesses: [harness],
        checkReadiness,
      }),
    ]);
    guard?.();
    if (id !== (await active())) throw stale();
    guard?.();
    if (!['ok', 'expiring'].includes(account.health.state))
      throw invalid('Sign in to the selected subscription in Settings.');
    const available = report.harnesses[0];
    if (!available?.ready) {
      const problem = available?.checks.find(check => !check.ok && check.reason)?.reason;
      throw new LaunchPrerequisiteError(problem ?? 'harness_unavailable');
    }
    if (available.discovery?.state !== 'known')
      throw new LaunchPrerequisiteError('catalog_unavailable');
    const choice = validateBrainChoice(report, {
      harness,
      session: input.session ?? 'acp',
      model,
      effort,
    });
    if (!choice.ok || !choice.model)
      throw invalid('Choose a supported model and effort for this account.');
    assertSelected();
    return { harness, model, effort, assertSelected };
  }
}
