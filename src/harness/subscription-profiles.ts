import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SubscriptionProvider } from '../subscriptions/store.js';
import type { SessionBackendId } from '../config.js';
/** Env var that selects the CLI home for each provider. */
export const HOME_ENV: Record<SubscriptionProvider, string> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
};

/**
 * Credential sources that would silently outrank the fleet-wide active profile
 * (see Claude Code's documented authentication precedence and Codex's
 * API-key login). While a non-default profile is active they are refused.
 */
export const CONFLICTING_AUTH_ENV: Record<SubscriptionProvider, string[]> = {
  claude: [
    'CLAUDE_CONFIG_DIR',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'ANTHROPIC_PROFILE',
    'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_ORGANIZATION_ID',
    'ANTHROPIC_IDENTITY_TOKEN_FILE',
  ],
  codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY'],
};

/** Claude managed-settings file (Linux), which outranks user settings. */
export const CLAUDE_MANAGED_SETTINGS = '/etc/claude-code/managed-settings.json';

/**
 * Competing Claude credential sources declared in settings files: an `env`
 * block entry from CONFLICTING_AUTH_ENV, or an `apiKeyHelper`. Settings are
 * shared into profiles, so they can silently outrank a profile's login.
 */
export function claudeSettingsAuthSources(
  home: string,
  managed = CLAUDE_MANAGED_SETTINGS,
): string[] {
  const found: string[] = [];
  for (const file of [join(home, 'settings.json'), managed]) {
    let settings: { env?: Record<string, unknown>; apiKeyHelper?: unknown };
    try {
      settings = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    for (const key of CONFLICTING_AUTH_ENV.claude)
      if (settings?.env && typeof settings.env === 'object' && key in settings.env)
        found.push(`${key} (${file})`);
    if (settings?.apiKeyHelper) found.push(`apiKeyHelper (${file})`);
  }
  return found;
}

/** Shared before runtime registration, including config and recovery. No provider is inferred for an unknown harness. */
export const profileHarnesses = ['codex', 'claude-code'] as const;
export type ProfileHarness = (typeof profileHarnesses)[number];
export const profiles = {
  'claude-code': {
    provider: 'claude',
    home: '.claude',
    loginHosts: ['claude.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com'],
    sharedConfig: ['settings.json', 'CLAUDE.md', 'plugins', 'skills', 'agents', 'commands'],
    credentials: '.credentials.json',
    sessions: ['acp'],
    settingsAuth: claudeSettingsAuthSources,
    label: 'Claude',
  },
  codex: {
    provider: 'codex',
    home: '.codex',
    loginHosts: ['auth.openai.com'],
    sharedConfig: ['config.toml', 'AGENTS.md', 'plugins', 'skills', 'rules'],
    credentials: 'auth.json',
    sessions: ['acp', 'codex-app-server'],
    settingsAuth: (_home: string): string[] => [],
    label: 'Codex',
  },
} as const satisfies Record<
  ProfileHarness,
  {
    provider: SubscriptionProvider;
    home: string;
    loginHosts: readonly string[];
    sharedConfig: readonly string[];
    credentials: string;
    sessions: readonly SessionBackendId[];
    settingsAuth: (home: string) => string[];
    label: string;
  }
>;
export const byProvider = {
  claude: profiles['claude-code'],
  codex: profiles.codex,
} as const satisfies Record<SubscriptionProvider, (typeof profiles)[ProfileHarness]>;
export function isProfileHarness(value: unknown): value is ProfileHarness {
  return typeof value === 'string' && Object.hasOwn(profiles, value);
}
export function providerForHarness(harness: string) {
  return isProfileHarness(harness) ? profiles[harness].provider : undefined;
}
export function supportsProfileSession(
  harness: string,
  session: unknown,
): harness is ProfileHarness {
  return isProfileHarness(harness) && profiles[harness].sessions.some((value) => value === session);
}

/** Display, authorization and execution must use the same terms. */
export interface UsageProbeTerms {
  readonly model: string;
  readonly currency: 'USD';
  readonly maxBudget: string;
}
export const usageProbes = {
  claude: Object.freeze({ model: 'Haiku', currency: 'USD', maxBudget: '0.05' }),
} as const satisfies Partial<Record<SubscriptionProvider, UsageProbeTerms>>;
