import { claudeAuthStatus, claudeLoginExpiry } from './claude-subscription-cli.js';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically } from '../atomic-file.js';
import { HOME_ENV, usageProbes } from './subscription-profiles.js';
import { profileHome, OBSERVED_USAGE_FILE } from '../subscriptions/store.js';
import { ClaudeLogin } from './claude-login.js';
import { profileEnv } from '../subscriptions/cli.js';
import { recordClaudeRateLimit } from '../subscriptions/observed.js';
import { probeClaudeRateLimit } from './claude-probe.js';
import type {
  CheckResult,
  HealthState,
  ProfileUsage,
  SubscriptionAdapter,
  SubscriptionContext,
} from '../subscriptions/adapter.js';

const EXPIRING_MS = 3 * 24 * 3600_000;

async function check(ctx: SubscriptionContext, profileId: string): Promise<CheckResult> {
  const home = profileHome('claude', profileId);
  const status = await claudeAuthStatus(
    ctx.bins.claude,
    profileEnv(HOME_ENV.claude, profileId, home),
    ctx.checkBudgetMs,
  );
  const checkedAt = new Date(ctx.now()).toISOString();
  const { refreshExpiresAt } = claudeLoginExpiry(home);
  const loginExpiresAt = refreshExpiresAt ? new Date(refreshExpiresAt).toISOString() : undefined;
  let state: HealthState = status.loggedIn ? 'ok' : 'signed_out';
  // The CLI reports the credential it would actually use (env, settings, helper…).
  if (status.loggedIn && status.authMethod && status.authMethod !== 'claude.ai') {
    return {
      health: {
        state: 'error',
        checkedAt,
        detail: `not using a Claude subscription login (${status.authMethod.slice(0, 40)})`,
      },
      account: { email: status.email, plan: status.authMethod, org: status.org },
    };
  }
  if (status.loggedIn && refreshExpiresAt !== undefined) {
    if (refreshExpiresAt <= ctx.now()) state = 'expired';
    else if (refreshExpiresAt - ctx.now() < EXPIRING_MS) state = 'expiring';
  }
  return {
    health: { state, checkedAt, loginExpiresAt },
    account: status.loggedIn
      ? { email: status.email, plan: status.plan, org: status.org }
      : undefined,
  };
}

/** Read what `recordClaudeRateLimit` stored, dropping windows that already reset. */
export function readObservedClaudeUsage(
  stateDir: string,
  now = Date.now(),
): ProfileUsage | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(stateDir, OBSERVED_USAGE_FILE), 'utf8'),
    ) as ProfileUsage;
    const windows = (raw.windows ?? []).filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
    return {
      windows,
      observedAt: raw.observedAt,
      source: 'agent',
      ...(raw.exhausted === true ? { exhausted: true } : {}),
    };
  } catch {
    return undefined;
  }
}

async function probe(
  ctx: SubscriptionContext,
  profileId: string,
  dir: string,
): Promise<ProfileUsage> {
  const result = await probeClaudeRateLimit(ctx.bins.claude, profileId);
  if (result) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const observedAt = new Date(ctx.now()).toISOString();
    const windows =
      result.rateLimit && recordClaudeRateLimit(dir, result.rateLimit, new Date(ctx.now()))
        ? (readObservedClaudeUsage(dir, ctx.now())?.windows ?? [])
        : [];
    if (windows.length || result.exhausted) {
      const usage: ProfileUsage = {
        windows,
        observedAt,
        source: 'probe',
        ...(result.exhausted ? { exhausted: true } : {}),
      };
      replaceFileAtomically(join(dir, OBSERVED_USAGE_FILE), `${JSON.stringify(usage)}\n`, 0o600);

      return usage;
    }
  }
  rmSync(join(dir, OBSERVED_USAGE_FILE), { force: true });

  return { windows: [], source: 'none' };
}

export const claudeSubscription: SubscriptionAdapter = {
  check,
  usage: { terms: usageProbes.claude, read: readObservedClaudeUsage, probe },
  async existingEmail(ctx, profileId) {
    const status = await claudeAuthStatus(
      ctx.bins.claude,
      profileEnv(HOME_ENV.claude, profileId, profileHome('claude', profileId)),
    );
    return status.loggedIn ? status.email : undefined;
  },
  login(ctx, owner, home, profileId) {
    const handle = new ClaudeLogin(owner, ctx.bins, home, profileId, ctx.onChange);
    return {
      handle,
      async verify() {
        const code = await handle.exited;
        if (handle.view().state !== 'verifying') return { verified: false };
        if (code !== 0) return { verified: false, error: 'the sign-in code was not accepted' };
        const status = await claudeAuthStatus(
          ctx.bins.claude,
          profileEnv(HOME_ENV.claude, profileId, home),
        );
        return status.loggedIn ? { verified: true, email: status.email } : { verified: false };
      },
    };
  },
};
