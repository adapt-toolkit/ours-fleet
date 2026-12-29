import { createHash } from 'node:crypto';
import { token, selection, type TeamBrain } from './team-model-schema.js';
export type { TeamBrains, TeamBrain } from './team-model-schema.js';
import { canonicalJson } from '../canonical-json.js';
import { resolveModelChain, type AgentSelection } from '../config.js';
import {
  profiles,
  supportsProfileSession,
  type ProfileHarness,
} from '../harness/subscription-profiles.js';
import type { SubscriptionProvider } from '../subscriptions/store.js';

export const TEAM_PURPOSES = ['development', 'critic', 'coordination'] as const;
export type TeamPurpose = (typeof TEAM_PURPOSES)[number] | 'research';
export const roles = {
  development: 'Developer',
  critic: 'Critic',
  coordination: 'LocalCoordinator',
  research: 'Researcher',
} as const;
export type RetainedModel = {
  sourceBrain?: string;
  version: string;
  value: Record<string, unknown>;
};
type Config = {
  workspaceId: string;
  profiles: Record<SubscriptionProvider, string>;
  brains: Record<string, Record<string, unknown>>;
  templates: Record<string, { brain?: AgentSelection }>;
};
export const fingerprint = (v: unknown) =>
  createHash('sha256').update(canonicalJson(v)).digest('hex');
export function resolveTeamModel(
  config: Config,
  purpose: TeamPurpose,
  selected?: TeamBrain | null,
  legacyVersion?: string,
  discovery?: ProfileHarness,
  retained?: RetainedModel,
) {
  const { brains, workspaceId, profiles: accounts, templates } = config;
  function resolve(brain: string, value: Record<string, unknown> | undefined) {
    if (!value || typeof value.harness !== 'string') return;
    if (!supportsProfileSession(value.harness, value.session)) return;
    const provider = profiles[value.harness].provider;
    if (value.model_chain != null) {
      // Seal the whole ordered chain, including the primary when only the chain was specified.
      const chain = resolveModelChain(
        (value.model ?? undefined) as string | undefined, value.model_chain as string[],
      )!;
      if (chain.some((model) => !token.safeParse(model).success || model === 'default')) return;
      value = { ...value, model: chain[0], model_chain: chain };
    }
    if (value.model != null && (!token.safeParse(value.model).success || value.model === 'default'))
      return;
    if (value.effort != null && !token.safeParse(value.effort).success) return;
    const profileId = accounts[provider];
    if (!profileId) return;
    const version = fingerprint({ workspaceId, brain, value, provider, profileId });
    return { brain, value, version, provider, profileId };
  }
  const named = (name: string) =>
    Object.hasOwn(brains, name) ? resolve(name, brains[name]) : undefined;
  if (retained) {
    // The sealed layout keeps the exact model definition. Resolve only the
    // profile against live state. Pre-update plans kept a digest without a name.
    const names = retained.sourceBrain ? [retained.sourceBrain] : Object.keys(brains);
    for (const name of names) {
      const match = resolve(name, retained.value);
      if (match?.version === retained.version) return match;
    }
    return;
  }
  // Pre-update plans retained a preset version instead of a selection. Match exactly.
  if (discovery) return resolve('@discovery', { harness: discovery, session: 'acp', model: null });
  if (legacyVersion !== undefined) {
    for (const name of Object.keys(brains)) {
      const candidate = named(name);
      if (candidate?.version === legacyVersion) return candidate;
    }
    return;
  }
  if (selected != null) {
    if (!selection.safeParse(selected).success) return;
    if (typeof selected === 'string') return named(selected);
    const { effort, ...rest } = selected;
    return resolve('@choice:' + purpose, effort ? { ...rest, effort } : rest);
  }
  const template = (templates[roles[purpose]] ?? (purpose === 'research' ? templates.Developer : undefined))?.brain;
  if (!template) return;
  return 'ref' in template ? named(template.ref) : resolve('@template:' + purpose, template.inline);
}
