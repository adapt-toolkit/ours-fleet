import { getAdapter, knownAdapters, productionAdapters } from '../harness/registry.js';
import { FleetError } from './errors.js';
import {
  harnessCapabilities,
  validateBrainChoice,
  type HarnessCapabilityDeps,
} from './harness-capabilities.js';
import { selectionRevision } from './account-selection.js';
import type { SubscriptionService } from '../subscriptions/service.js';
import type { CreateRoleSessionRequest } from './role-creation-service.js';
export type CatalogDependencies = Pick<HarnessCapabilityDeps, 'claudeModels' | 'codexModels'> & {
  subscriptions?: Pick<SubscriptionService, 'list' | 'check'>;
  harnessMissing?(harness: string): Promise<string | undefined>;
};
type ProfileChoice = { harness?: string; model?: string; effort?: string | null };
const invalid = (message: string) => new FleetError('invalid_request', message);
const stale = () =>
  new FleetError('stale_state', 'The selected account changed. Reload the model choices.');

export function selectionGuard(harnesses: string[]) {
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
  if (!providers.length) return () => {};
  const start = selectionRevision(providers);
  return () => {
    if (selectionRevision(providers) !== start) throw stale();
  };
}

/** Host model catalogue. Adapter discovery and account health may both yield.
 * Reject a report collected across a change of active subscriptions. */
export class SessionCatalog {
  constructor(private readonly deps: CatalogDependencies) {}
  async describe(options: Pick<HarnessCapabilityDeps, 'harnesses' | 'checkReadiness'> = {}) {
    const assertSelected = selectionGuard(options.harnesses ?? productionAdapters());
    const { codexModels, claudeModels } = this.deps;
    const report = await harnessCapabilities({ ...options, codexModels, claudeModels });
    assertSelected();
    return report;
  }
  // A new agent's own harness/model/effort must be one its adapter supports; saved Brains are used as they are.
  async inline(brain: object | undefined) {
    const services = this.deps;
    if (!brain || typeof brain !== 'object') return;
    const value = brain as Record<string, unknown>;
    const assertSelected = selectionGuard([String(value.harness)]);
    const check = validateBrainChoice(
      await this.describe({
        harnesses: [String(value.harness)],
        checkReadiness: false,
      }),
      {
        harness: String(value.harness),
        session: value.session as string | undefined,
        model: value.model as string | null | undefined,
        effort: value.effort as string | undefined,
      },
    );
    if (!check.ok) throw new FleetError('invalid_request', `Brain: ${check.message}`);
    const missing = await services.harnessMissing?.(String(value.harness));
    assertSelected();
    if (missing) throw new FleetError('prerequisite_unavailable', `Brain: ${missing}`);
  }
  readonly creation = (creation: CreateRoleSessionRequest | undefined) =>
    this.inline((creation as { brain?: { inline?: object } } | undefined)?.brain?.inline);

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
    if (!available?.ready || available.discovery?.state !== 'known')
      throw invalid('Check the installation and model list for this account, then retry.');
    const choice = validateBrainChoice(report, { harness, session: 'acp', model, effort });
    if (!choice.ok || !choice.model)
      throw invalid('Choose a supported model and effort for this account.');
    assertSelected();
    return { harness, model, effort, assertSelected };
  }
}
