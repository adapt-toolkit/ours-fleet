import { codexUsageWindows, withCodex } from './codex-subscription-cli.js';
import { HOME_ENV } from './subscription-profiles.js';
import { profileHome } from '../subscriptions/store.js';
import { CodexDeviceLogin } from './codex-login.js';
import { profileEnv } from '../subscriptions/cli.js';
import type {
  CheckResult,
  SubscriptionAdapter,
  SubscriptionContext,
} from '../subscriptions/adapter.js';

async function check(ctx: SubscriptionContext, profileId: string): Promise<CheckResult> {
  const home = profileHome('codex', profileId);
  const deadline = ctx.checkBudgetMs === undefined ? undefined : Date.now() + ctx.checkBudgetMs;
  const left = () => (deadline === undefined ? undefined : Math.max(1, deadline - Date.now()));
  return withCodex(
    ctx.bins.codex,
    profileEnv(HOME_ENV.codex, profileId, home),
    async (server) => {
      const checkedAt = new Date(ctx.now()).toISOString();
      // refreshToken:false — a health check must not rotate a token agents use.
      const read = await server.call<{
        account: null | { type: string; email?: string | null; planType?: string };
      }>('account/read', { refreshToken: false }, left());
      if (!read.account) return { health: { state: 'signed_out', checkedAt } };
      if (read.account.type !== 'chatgpt') {
        return {
          health: { state: 'error', checkedAt, detail: 'not a ChatGPT subscription login' },
          account: { plan: read.account.type === 'apiKey' ? 'API key' : read.account.type },
        };
      }
      const account = {
        email: read.account.email ?? undefined,
        plan: read.account.planType ?? 'chatgpt',
      };
      try {
        const limits = await server.call<Parameters<typeof codexUsageWindows>[0]>(
          'account/rateLimits/read',
          {},
          left(),
        );
        return {
          health: { state: 'ok', checkedAt },
          account,
          usage: { windows: codexUsageWindows(limits), observedAt: checkedAt, source: 'pull' },
        };
      } catch (error) {
        const expired = /401|unauthori[sz]ed|expired|sign in again|log in again/i.test(
          String((error as Error).message),
        );
        return {
          health: {
            state: expired ? 'expired' : 'error',
            checkedAt,
            detail: expired ? 'login expired: sign in again' : 'usage limits unavailable',
          },
          account,
        };
      }
    },
    left(),
  );
}

export const codexSubscription: SubscriptionAdapter = {
  check,
  async existingEmail(ctx, profileId) {
    const home = profileHome('codex', profileId);
    return withCodex(
      ctx.bins.codex,
      profileEnv(HOME_ENV.codex, profileId, home),
      async (server) => {
        const read = await server.call<{ account: null | { type: string; email?: string | null } }>(
          'account/read',
          { refreshToken: false },
        );
        return read.account?.type === 'chatgpt' ? (read.account.email ?? undefined) : undefined;
      },
    );
  },
  login(ctx, owner, home, profileId) {
    const handle = new CodexDeviceLogin(owner, ctx.bins, home, profileId, ctx.onChange);
    return {
      handle,
      async verify() {
        if (!(await handle.completed)) return { verified: false };
        const result = await check(ctx, profileId);
        return result.health.state === 'ok'
          ? { verified: true, email: result.account?.email, check: result }
          : { verified: false };
      },
    };
  },
};
