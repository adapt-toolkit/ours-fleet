import type { SubscriptionProvider } from '../subscriptions/store.js';
import type { SubscriptionAdapter } from '../subscriptions/adapter.js';
import { claudeSubscription } from './claude-subscription.js';
import { codexSubscription } from './codex-subscription.js';

export const subscriptionAdapters: Readonly<Record<SubscriptionProvider, SubscriptionAdapter>> = {
  claude: claudeSubscription,
  codex: codexSubscription,
};
