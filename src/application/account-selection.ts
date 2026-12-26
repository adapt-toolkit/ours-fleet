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
  let state;
  try {
    state = readSubscriptionState().providers;
  } catch {
    throw new FleetError('prerequisite_unavailable','Could not verify the selected accounts.');
  }
  const selected = providers.map((provider) => [
    provider,
    state[provider].activeProfileId,
    state[provider].selectionId,
  ]);
  return createHash('sha256').update(JSON.stringify(selected)).digest('hex');
}
