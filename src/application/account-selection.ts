import { FleetError } from './errors.js';
import { createHash } from 'node:crypto';
import {
  readSubscriptionState,
  SUBSCRIPTION_PROVIDERS,
  type SubscriptionProvider,
} from '../subscriptions/store.js';

/** Opaque revision of the selected accounts. Renames, new inactive profiles
 * and health refreshes leave the same selection in force. */
export function selectionRevision(
  providers: readonly SubscriptionProvider[] = SUBSCRIPTION_PROVIDERS,
): string {
  return selectionSnapshot()(providers);
}

// Capture before a configuration lock can queue the request. A broken store
// only blocks edits which actually depend on a subscription.
export function selectionSnapshot() {
  let state: ReturnType<typeof readSubscriptionState>['providers'] | undefined;
  try {
    state = readSubscriptionState().providers;
  } catch {
    state = undefined;
  }
  return (providers: readonly SubscriptionProvider[]) => {
    if (!state)
      throw new FleetError('prerequisite_unavailable', 'Could not verify the selected accounts.');
    const selected = providers.map((provider) => [
      provider,
      state[provider].activeProfileId,
      state[provider].selectionId,
    ]);
    return createHash('sha256').update(JSON.stringify(selected)).digest('hex');
  };
}
