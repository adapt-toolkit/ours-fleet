import { requireBoundOwner } from './owner-agents.js';
import { activeDevices } from './owner-browser.js';
import { z } from 'zod';
import { subscriptionAdapters } from '../harness/subscription-adapters.js';
import { isProvider } from '../subscriptions/store.js';
import { type Admission, type Outcome } from '../application/owner-operations.js';
import { FleetError } from '../application/errors.js';
import { checkTarget } from './owner-consent.js';
import type { WebServices } from './server.js';
import type { WebAuth } from './auth.js';

const done = { state: 'succeeded' };
const stale = (): never => {
  throw new FleetError('stale_state', 'Check the latest revision');
};
const deny = (): never => {
  throw new FleetError('forbidden', 'Explicit authority required');
};
const unavailable = (): never => {
  throw new FleetError('capability_unavailable', 'Feature unavailable');
};

function checkLabel(a: Admission, label: string) {
  checkTarget(a);
  if (a.input.params.label !== undefined && a.input.params.label !== label) return stale();
}
export async function accounts(s: WebServices, a: Admission, auth?: WebAuth): Promise<Outcome> {
  const { action, target, params: p } = a.input;
  if (action === 'devices' || action === 'device.revoke') {
    if (!auth || a.actor) return deny();
    const devices = auth.listWorkspaceDevices().filter((d) => d.revokedAt === null);
    if (action === 'devices')
      return {
        ...done,
        activeDeviceIds: activeDevices(auth,a.scope),
        devices: devices.map(({ id, label, lastUsedAt, createdAt }) => ({
          id,
          label,
          lastUsedAt,
          createdAt,
        })),
      };
    const device = devices.find((d) => d.id === target);
    if (!device || p.createdAt !== device.createdAt) return stale();
    checkLabel(a, device.label);
    auth.revokeWorkspaceDevice(target);
    return done;
  }
  const subscriptions = s.subscriptions ?? unavailable();
  const providers = await subscriptions.list(true);
  requireBoundOwner(a);
  if (action === 'profiles')
    return {
      ...done,
      providers: providers.map(({ provider, profiles }) => ({
        provider,
        profiles: profiles.map(({ id, label, active, health, usage }) => ({
          id,
          label,
          active,
          health: health.state,
          exhausted: usage.exhausted,
        })),
      })),
    };
  const selected = z
    .custom<import('../subscriptions/store.js').SubscriptionProvider>(isProvider)
    .parse(p.provider);
  const profiles = providers.find((x) => x.provider === selected)?.profiles ?? [];
  const profile = profiles.find((x) => x.id === target);
  if (!profile) return stale();
  if (action === 'profile.check') {
    const report = await subscriptions.check(selected, target);
    return {
      state: report.health.state === 'error' ? 'failed' : 'succeeded',
      code: report.health.state,
    };
  }
  checkLabel(a, profile.label);
  switch (action) {
    case 'profile.use':
      await subscriptions.setActive(selected, target);
      break;
    case 'profile.rename': {
      const label = z
        .string()
        .min(1)
        .max(80)
        .refine((v) => v.trim() === v && !/[\x00-\x1f\x7f]/.test(v))
        .parse(p.newLabel);
      await subscriptions.rename(selected, target, label);
      break;
    }
    case 'profile.delete':
      await subscriptions.remove(selected, target);
      break;
    case 'profile.probe': {
      const capability = subscriptionAdapters[selected].usage;
      if (!capability || (p.paid !== undefined && p.paid !== true)) return deny();
      const { model, currency, maxBudget } = capability.terms;
      if ((p.model !== undefined && p.model !== model) || (p.currency !== undefined && p.currency !== currency)
          || (p.maxBudget !== undefined && p.maxBudget !== maxBudget)) return stale();
      const usage = await subscriptions.probeUsage(selected, target, {
        paid: true, label: profile.label, confirmation: target, ...capability.terms,
      });
      if (usage.source !== 'probe') return { state: 'failed', code: 'usage_unavailable' };
      return { ...done, code: usage.exhausted ? 'exhausted' : 'observed' };
    }
    default:
      return unavailable();
  }
  s.events?.publish('subscription.changed', {});
  return done;
}
