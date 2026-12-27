import { z } from 'zod';
import { subscriptionAdapters } from '../harness/subscription-adapters.js';
import { isProvider } from '../subscriptions/store.js';
import { type Admission, type Outcome } from '../application/owner-operations.js';
import { FleetError } from '../application/errors.js';
import { requireChoice, requireTarget } from './owner-consent.js';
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

// A human-readable label is enough only when it selects exactly one resource.
// On collisions the owner must name the id. Never expose a device credential.
function confirm(a: Admission, rows: { id: string; label: string }[], label: string) {
  if (a.input.params.confirmation !== a.input.target || a.input.params.label !== label) deny();
  if (
    rows.filter(
      (row) => row.label.normalize('NFKC').toLowerCase() === label.normalize('NFKC').toLowerCase(),
    ).length !== 1
  )
    requireTarget(a);
  else requireChoice(a, label);
}
export async function accounts(s: WebServices, a: Admission, auth?: WebAuth): Promise<Outcome> {
  const { action, target, params: p, source } = a.input;
  if (action === 'devices' || action === 'device.revoke') {
    if (!auth || !source.startsWith('ap1_')) return deny();
    const devices = auth.listWorkspaceDevices().filter((d) => d.revokedAt === null);
    if (action === 'devices')
      return {
        ...done,
        devices: devices.map(({ id, label, lastUsedAt, createdAt }) => ({
          id,
          label,
          lastUsedAt,
          createdAt,
        })),
      };
    const device = devices.find((d) => d.id === target);
    if (!device || p.createdAt !== device.createdAt) return stale();
    confirm(a, devices, device.label);
    auth.revokeWorkspaceDevice(target);
    return done;
  }
  const subscriptions = s.subscriptions ?? unavailable();
  const providers = await subscriptions.list(true);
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
  confirm(a, profiles, profile.label);
  requireChoice(a, selected);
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
      requireChoice(a, label);
      await subscriptions.rename(selected, target, label);
      break;
    }
    case 'profile.delete':
      await subscriptions.remove(selected, target);
      break;
    case 'profile.probe': {
      const capability = subscriptionAdapters[selected].usage;
      if (!capability || p.paid !== true) return deny();
      const { model, currency, maxBudget } = capability.terms;
      requireChoice(a, model, currency, maxBudget);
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
