import type { UsageProbeTerms } from '../harness/subscription-profiles.js';
import type { SubscriptionBinaries, UsageWindow } from './cli.js';
import type { LoginHandle } from './login.js';

export type HealthState = 'ok' | 'expiring' | 'expired' | 'signed_out' | 'error' | 'unknown';

export interface ProfileHealth {
  state: HealthState;
  checkedAt?: string;
  detail?: string;
  /** When the stored login stops refreshing (Claude, observed field). */
  loginExpiresAt?: string;
}

export interface ProfileUsage {
  windows: UsageWindow[];
  observedAt?: string;
  /** `pull`: asked the provider. `agent`: last value an agent session reported. */
  source: 'pull' | 'agent' | 'probe' | 'none';
  /** A probe received an explicit limit error, even if no percentages were sent. */
  exhausted?: boolean;
}

export interface ProfileView {
  id: string;
  label: string;
  active: boolean;
  account?: { email?: string; plan?: string; org?: string };
  health: ProfileHealth;
  usage: ProfileUsage;
  /** Running agents whose session is pinned to this profile. */
  agents: string[];
}

export interface CheckResult {
  health: ProfileHealth;
  account?: ProfileView['account'];
  usage?: ProfileUsage;
}

export interface SubscriptionContext {
  bins: SubscriptionBinaries;
  now(): number;
  checkBudgetMs?: number;
  onChange?: () => void;
}

export type LoginAttempt = {
  handle: LoginHandle & { complete(ok: boolean, error?: string): void };
  verify(): Promise<
    { verified: true; email?: string; check?: CheckResult } | { verified: false; error?: string }
  >;
};

export interface SubscriptionAdapter {
  check(context: SubscriptionContext, profileId: string): Promise<CheckResult>;
  login(context: SubscriptionContext, owner: string, home: string, profileId: string): LoginAttempt;
  existingEmail(context: SubscriptionContext, profileId: string): Promise<string | undefined>;
  usage?: {
    terms: UsageProbeTerms;
    read(stateDir: string, now: number): ProfileUsage | undefined;
    probe(context: SubscriptionContext, profileId: string, dir: string): Promise<ProfileUsage>;
  };
}
