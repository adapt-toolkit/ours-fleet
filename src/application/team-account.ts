import { createHash } from 'node:crypto';
import { SubscriptionService, type ProfileView } from '../subscriptions/service.js';
import type { SubscriptionProvider } from '../subscriptions/store.js';

export function subscriptionAccountRef(profileId: string, account: ProfileView['account']) {
  const email = account?.email?.trim().toLowerCase();
  if (!email) return null;
  return createHash('sha256')
    .update(JSON.stringify([profileId, email, account?.org ?? null]))
    .digest('hex');
}
export async function activeTeamAccount(provider: SubscriptionProvider, profileId: string) {
  const check = await new SubscriptionService({
    agents: async () => [],
    checkBudgetMs: 5000,
  }).check(provider, profileId);
  return ['ok', 'expiring'].includes(check.health.state) ? check.account : undefined;
}
