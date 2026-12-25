import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { canonicalJson } from '../canonical-json.js';
import { loadConfig } from '../config.js';
import { verifiedFleetCaller } from '../fleet-command-audit.js';
import { stateRoot } from '../paths.js';
import { providerForHarness } from '../subscriptions/launch.js';
import { readSubscriptionState, type SubscriptionProvider } from '../subscriptions/store.js';
import { activeTeamAccount, subscriptionAccountRef } from './team-account.js';
import { FleetError } from './errors.js';

export const TEAM_PURPOSES = ['development', 'critic', 'coordination'] as const;
export type TeamPurpose = (typeof TEAM_PURPOSES)[number];
export interface TeamInputs {
  workspaceId: string;
  configurationRevision: string;
  profiles: Record<SubscriptionProvider, string>;
  brains: Record<string, Record<string, unknown>>;
}
interface Grant {
  accountRef?: string | null;
  brain: string;
  version: string;
  provider: SubscriptionProvider;
  profileId: string;
}
interface State {
  workspaceId: string;
  revision: string;
  grants: Partial<Record<TeamPurpose, Grant>>;
}
const path = () => join(stateRoot(), 'team-consent.json');
const invalid = () =>
  new FleetError('invalid_request', 'Choose an exact Brain for each listed team purpose.');
const stale = () =>
  new FleetError('stale_state', 'Team choices changed. Reload before continuing.');
const unavailable = () =>
  new FleetError('capability_unavailable', 'Team settings are unavailable.');
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const purpose = (value: unknown): value is TeamPurpose =>
  TEAM_PURPOSES.some((item) => item === value);
const keys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));

/** Use resolved (including variable expansion), unredacted definitions only for
 * comparison. Never send provider options or subscription credentials to a client. */
export function teamInputs(
  workspaceId: string,
  configuration: {
    path: string;
    read(): { revision: string };
  },
): TeamInputs {
  const configurationRevision = configuration.read().revision;
  const brains = loadConfig(configuration.path).brainPresets ?? {};
  const { providers } = readSubscriptionState();
  if (configurationRevision !== configuration.read().revision) throw stale();
  return {
    workspaceId,
    configurationRevision,
    brains,
    profiles: { claude: providers.claude.activeProfileId, codex: providers.codex.activeProfileId },
  };
}

function readState(workspaceId: string): State {
  if (!text(workspaceId)) throw unavailable();
  let bytes: Buffer;
  try {
    bytes = readFileSync(path());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { workspaceId, revision: 'initial', grants: {} };
    throw unavailable();
  }
  const damaged = () =>
    new FleetError('capability_unavailable', 'Team permissions are damaged.', {
      details: {
        resetRevision: createHash('sha256')
          .update(workspaceId)
          .update('\0')
          .update(bytes)
          .digest('hex'),
      },
    });
  let stored: unknown;
  try {
    stored = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw damaged();
  }
  if (
    !record(stored) ||
    !record(stored.grants) ||
    !text(stored.workspaceId) ||
    !text(stored.revision)
  )
    throw damaged();
  for (const [key, grant] of Object.entries(stored.grants)) {
    if (
      !purpose(key) ||
      !record(grant) ||
      !text(grant.brain) ||
      !text(grant.profileId) ||
      (grant.provider !== 'codex' && grant.provider !== 'claude') ||
      !text(grant.version)
    )
      throw damaged();
  }
  // The host may have been re-enrolled. No consent transfers across workspace IDs.
  return {
    workspaceId,
    revision: stored.revision,
    grants: stored.workspaceId === workspaceId ? (stored.grants as State['grants']) : {},
  };
}

function resolveGrant(inputs: TeamInputs, brain: string): Grant | undefined {
  if (!Object.hasOwn(inputs.brains, brain)) return undefined;
  const value = inputs.brains[brain];
  const provider = text(value.harness) && providerForHarness(value.harness);
  if (
    !provider ||
    !text(value.model) ||
    value.model.trim() !== value.model ||
    value.model === 'default' ||
    value.model_chain != null ||
    (value.effort != null && !text(value.effort)) ||
    !(value.session === 'acp' || (provider === 'codex' && value.session === 'codex-app-server'))
  )
    return undefined;
  const profileId = inputs.profiles[provider];
  if (!text(profileId)) return undefined;
  const version = createHash('sha256')
    .update(
      canonicalJson({
        workspaceId: inputs.workspaceId,
        brain,
        value,
        provider,
        profileId,
      }),
    )
    .digest('hex');
  return { brain, provider, profileId, version };
}

function project(inputs: TeamInputs, stored: State) {
  const purposes = TEAM_PURPOSES.map((purpose) => {
    const saved = stored.grants[purpose];
    const current = saved && resolveGrant(inputs, saved.brain);
    const valid =
      current &&
      current.version === saved.version &&
      current.provider === saved.provider &&
      current.profileId === saved.profileId;
    return {
      purpose,
      brain: saved?.brain ?? null,
      ...(valid && saved.accountRef === null ? { accountPending: true } : {}),
      change:
        saved && !valid
          ? inputs.profiles[saved.provider] !== saved.profileId
            ? 'profile'
            : 'brain'
          : undefined,
      version: valid ? current.version : null,
      reason: !saved ? 'missing' : valid ? 'confirmed' : 'changed',
    };
  });
  const brains = Object.keys(inputs.brains).flatMap((brain) => {
    const grant = resolveGrant(inputs, brain);
    if (!grant) return [];
    const { harness, session, model, effort } = inputs.brains[brain];
    const extraOptions = !keys(inputs.brains[brain], ['harness', 'session', 'model', 'effort']);
    return [
      {
        brain,
        extraOptions,
        version: grant.version,
        harness,
        session,
        model,
        effort: effort ?? null,
      },
    ];
  });
  return {
    revision: stored.revision,
    configurationRevision: inputs.configurationRevision,
    purposes,
    brains,
  };
}

/** Approval is not launch readiness. Each launch still needs a fresh account and model check. */
export class TeamConsent {
  constructor(private readonly inputs: () => TeamInputs) {}

  read() {
    const inputs = this.inputs();
    return project(inputs, readState(inputs.workspaceId));
  }

  accountRef(purpose: TeamPurpose, expectedVersion?: string) {
    const inputs = this.inputs();
    const grant = readState(inputs.workspaceId).grants[purpose];
    if (!grant || (expectedVersion && grant.version !== expectedVersion)) return null;
    return grant.accountRef ?? null;
  }

  /** Resolve the account on the host. A client cannot supply an account, profile or fingerprint. */
  async changeChecked(input: unknown, lookup: typeof activeTeamAccount = activeTeamAccount) {
    if (verifiedFleetCaller())
      throw new FleetError('forbidden', 'Only the owner can change team consent.');
    if (
      !record(input) ||
      input.action !== 'confirm' ||
      !Array.isArray(input.choices) ||
      input.choices.length > TEAM_PURPOSES.length
    )
      return this.change(input);
    const inputs = this.inputs(),
      grants = new Map<SubscriptionProvider, string | null>();
    if (
      input.revision !== readState(inputs.workspaceId).revision ||
      input.configurationRevision !== inputs.configurationRevision
    )
      throw stale();
    for (const choice of input.choices) {
      if (!record(choice) || !text(choice.brain) || !purpose(choice.purpose)) throw invalid();
      const grant = resolveGrant(inputs, choice.brain);
      if (!grant || grant.version !== choice.version) throw stale();
      if (grants.has(grant.provider)) continue;
      const account = await lookup(grant.provider, grant.profileId);
      grants.set(grant.provider, subscriptionAccountRef(grant.profileId, account));
    }
    return this.change(input, grants);
  }

  change(input: unknown, accounts?: ReadonlyMap<SubscriptionProvider, string | null>) {
    if (verifiedFleetCaller())
      throw new FleetError('forbidden', 'Only the owner can change team consent.');
    if (record(input) && input.action === 'reset') {
      if (
        !keys(input, ['action', 'confirm', 'resetRevision']) ||
        input.confirm !== true ||
        !text(input.resetRevision)
      )
        throw invalid();
      return withSynchronousFileLock(path() + '.lock', () => {
        const inputs = this.inputs();
        try {
          readState(inputs.workspaceId);
        } catch (e) {
          if (!(e instanceof FleetError) || !e.details?.resetRevision) throw e;
          if (e.details.resetRevision !== input.resetRevision) throw stale();
          const empty = { workspaceId: inputs.workspaceId, grants: {}, revision: randomUUID() };
          replaceFileAtomically(path(), JSON.stringify(empty) + '\n', 0o600, {}, { durable: true });
          return project(inputs, empty);
        }
        throw stale();
      });
    }
    if (
      !record(input) ||
      !keys(input, ['action', 'revision', 'configurationRevision', 'choices']) ||
      (input.action !== 'confirm' && input.action !== 'revoke') ||
      !Array.isArray(input.choices) ||
      !input.choices.length ||
      input.choices.length > TEAM_PURPOSES.length
    )
      throw invalid();
    const { choices, action } = input;
    return withSynchronousFileLock(path() + '.lock', () => {
      const inputs = this.inputs();
      const state = readState(inputs.workspaceId);
      if (
        state.revision !== input.revision ||
        inputs.configurationRevision !== input.configurationRevision
      )
        throw stale();
      const seen = new Set<TeamPurpose>();
      for (const choice of choices) {
        if (!record(choice) || !purpose(choice.purpose) || seen.has(choice.purpose))
          throw invalid();
        seen.add(choice.purpose);
        if (action === 'revoke') {
          if (!keys(choice, ['purpose'])) throw invalid();
          delete state.grants[choice.purpose];
          continue;
        }
        if (
          !keys(choice, ['purpose', 'brain', 'version']) ||
          !text(choice.brain) ||
          !text(choice.version)
        )
          throw invalid();
        const grant = resolveGrant(inputs, choice.brain);
        if (!grant || grant.version !== choice.version) throw stale();
        if (accounts) grant.accountRef = accounts.get(grant.provider) ?? null;
        state.grants[choice.purpose] = grant;
      }
      state.revision = randomUUID();
      replaceFileAtomically(path(), JSON.stringify(state) + '\n', 0o600, {}, { durable: true });
      return project(inputs, state);
    });
  }
}
