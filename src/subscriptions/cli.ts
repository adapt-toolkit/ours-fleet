import { CONFLICTING_AUTH_ENV } from '../harness/subscription-profiles.js';
import { DEFAULT_PROFILE_ID } from './store.js';

/**
 * Thin adapters over the official CLIs. Nothing here reads or returns a token
 * value: credentials stay in files the CLIs own, and secrets typed by the user
 * (a Claude paste code) travel only over a child's stdin, never argv or logs.
 */
export interface SubscriptionBinaries {
  claude: string;
  codex: string;
  /** `script(1)`, used to give `claude auth login` the terminal it expects. */
  script: string;
}

export const defaultBinaries = (): SubscriptionBinaries => ({
  claude: process.env.OURS_FLEET_CLAUDE_BIN ?? 'claude',
  codex: process.env.OURS_FLEET_CODEX_BIN ?? 'codex',
  script: 'script',
});

/**
 * Child env for a profile helper: explicit home for added profiles, the CLI
 * default otherwise. Every credential selector either CLI honours is removed,
 * so a helper can only ever see the profile's own login.
 */
export function profileEnv(homeVar: string, profileId: string, home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, BROWSER: 'true', NO_COLOR: '1' };
  for (const key of [...Object.values(CONFLICTING_AUTH_ENV).flat(), 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'])
    delete env[key];
  if (profileId !== DEFAULT_PROFILE_ID) env[homeVar] = home;
  return env;
}

/** What a Codex runtime offers the account it is signed in to. An empty list is an answer; unknown is not. */
export type OfferedModels = { state: 'known'; models: string[] } | { state: 'unknown'; reason: string; problem?: ModelListProblem };

/** Why there is no list: the program cannot run, it was too slow, it ended early, or it refused the question. */
export type ModelListProblem = 'program' | 'timeout' | 'stopped' | 'refused';

/**
 * What Fleet reports for each problem. The runtime's own words stay inside: an error from a provider
 * can repeat credentials or private paths, and no pattern recognises all of them.
 */
export const MODEL_LIST_REASONS: Record<ModelListProblem, string> = {
  program: 'the Codex program is missing or cannot start',
  timeout: 'Codex did not answer in time',
  stopped: 'Codex stopped before it answered',
  refused: 'Codex refused the request; check that it is signed in',
};

export interface UsageWindow {
  id: string;
  label: string;
  usedPercent: number;
  windowMins?: number;
  resetsAt?: string;
}
