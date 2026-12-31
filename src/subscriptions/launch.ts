import { byProvider, CONFLICTING_AUTH_ENV, HOME_ENV, providerForHarness } from '../harness/subscription-profiles.js';
export { CONFLICTING_AUTH_ENV, HOME_ENV, providerForHarness, claudeSettingsAuthSources, CLAUDE_MANAGED_SETTINGS } from '../harness/subscription-profiles.js';
import { FleetError } from '../application/errors.js';
import {
  DEFAULT_PROFILE_ID, profileHome, readSubscriptionState, writePin,
  type SubscriptionPin, type SubscriptionProvider,
} from './store.js';

export interface LaunchPin {
  pin: SubscriptionPin;
  /** Added to the harness child env last. Empty for the adopted default. */
  env: Record<string, string>;
  /** Host path the sandbox must mount read-write, if any. */
  writablePath?: string;
}

/**
 * Resolve the provider's active profile for a launch and record it in the
 * agent's state dir. Resolution happens once, here: a later switch never
 * changes what this session uses.
 */
export function pinSubscriptionForLaunch(
  role: { name: string; harness: string; env?: Record<string, string>; auth_proxy?: unknown },
  stateDir: string,
  inherited: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): LaunchPin | undefined {
  const provider = providerForHarness(role.harness);
  // A loopback auth proxy supplies credentials itself; it is not managed here.
  if (!provider || role.auth_proxy) return undefined;
  const profileId = readSubscriptionState().providers[provider].activeProfileId;
  const pin: SubscriptionPin = { provider, profileId, pinnedAt: now().toISOString() };
  if (profileId === DEFAULT_PROFILE_ID) {
    // The adopted default launches exactly as before; credential env that points
    // elsewhere is recorded so the panel can say this session is not managed.
    const unmanaged = CONFLICTING_AUTH_ENV[provider].filter(key => role.env?.[key] !== undefined || inherited[key]);
    if (unmanaged.length) pin.unmanaged = unmanaged;
    writePin(stateDir, pin);
    return { pin, env: {} };
  }
  const conflicts = CONFLICTING_AUTH_ENV[provider].filter(key =>
    role.env?.[key] !== undefined || (key !== HOME_ENV[provider] && inherited[key]));
  if (conflicts.length) {
    throw new FleetError('invalid_request',
      `role '${role.name}': ${conflicts.join(', ')} would bypass the active ${provider} subscription profile; ` +
      'remove it from the role env / supervisor environment or switch back to the default profile');
  }
  const home = profileHome(provider, profileId);
  const settings = byProvider[provider].settingsAuth(home);
  if (settings.length) {
      throw new FleetError('invalid_request',
        `role '${role.name}': ${byProvider[provider].label} settings declare ${settings.join(', ')}, which would bypass the active subscription profile`);
  }
  pin.home = home;
  writePin(stateDir, pin);
  return { pin, env: { [HOME_ENV[provider]]: home }, writablePath: home };
}
