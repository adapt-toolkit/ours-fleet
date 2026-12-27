import { subscriptionAccountRef } from './team-account.js';
import {
  fingerprint,
  type RetainedModel,
  type TeamPurpose,
  type TeamBrain,
} from './team-models.js';
import { validateBrainChoice, type HarnessCapabilitiesReport } from './harness-capabilities.js';
import type { SubscriptionService } from '../subscriptions/service.js';
import type { SubscriptionProvider } from '../subscriptions/store.js';
import { profiles, supportsProfileSession } from '../harness/subscription-profiles.js';

export interface Selection {
  accountRef?: string | null;
  profileId: string;
  stamp: string;
  choice: {
    brain: string;
    version: string;
    model: string;
    harness: string;
    session: string;
    effort: string | null;
  };
}
export interface ReadinessDeps {
  snapshot(purpose: TeamPurpose, seat?: Seat): Selection | { reason: 'changed' | 'missing' };
  installation(selection: Selection): Promise<HarnessCapabilitiesReport>;
  account(
    provider: SubscriptionProvider,
    profileId: string,
  ): ReturnType<SubscriptionService['check']>;
  offers(selection: Selection): Promise<Array<{ id: string; efforts: string[] }>>;
}
interface Seat {
  retained?: RetainedModel;
  selection?: TeamBrain | null;
  grant?: string;
  version: string;
  permitted(): boolean;
  space(): boolean;
}
type Source = 'installation' | 'account' | 'offers';
class Unavailable extends Error {
  constructor(readonly source: Source) {
    super(source);
  }
}
async function bounded<T>(source: Source, work: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 2; i++) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Unavailable(source)), 5000);
        }),
        work(),
      ]);
    } catch {
      if (i === 1) throw new Unavailable(source);
    } finally {
      clearTimeout(timeout);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Unavailable(source);
}
const safe = (s: string) => /^[a-zA-Z0-9._\[\]-]{1,128}$/.test(s);
const identity = (s: Selection) =>
  JSON.stringify([s.choice.harness, s.choice.session, s.profileId, s.stamp]);
const expired = (at: number, ttl: number) => Date.now() < at || Date.now() - at >= ttl;
async function probe(deps: ReadinessDeps, selection: Selection, provider: SubscriptionProvider) {
  const at = Date.now();
  const [installation, account, offers] = await Promise.all([
    bounded('installation', async () => {
      const value = await deps.installation(selection);
      if (!value.harnesses.some((h) => h.harness === selection.choice.harness && h.ready))
        throw Error();
      return value;
    }),
    bounded('account', async () => {
      const value = await deps.account(provider, selection.profileId);
      if (['error', 'unknown'].includes(value.health.state)) throw Error();
      return {
        accountRef: subscriptionAccountRef(selection.profileId, value.account),
        state: value.health.state,
        expiry: value.health.loginExpiresAt,
        exhausted: value.usage?.exhausted || value.usage?.windows.some((w) => w.usedPercent >= 100),
      };
    }),
    bounded('offers', () => deps.offers(selection)),
  ]);
  return { at, installation, account, offers };
}
type Check = Awaited<ReturnType<typeof probe>>;

/** One instance per server-created plan. Display checks always use a separate cache. */
export class TeamReadiness {
  private revision = 0;
  private readonly cache = new Map<string, Check>();
  // A display request visits several purposes sequentially. Do not retry the same
  // unavailable source for each role. Launch checks never use these failures.
  private readonly unavailable = new Map<string, Source>();
  private readonly good = new Map<string, number>();
  constructor(private readonly deps: ReadinessDeps) {}
  invalidate() {
    this.revision++;
    this.cache.clear();
    this.unavailable.clear();
  }
  async check(purpose: TeamPurpose, seat?: Seat) {
    const basic = { purpose, checkedAt: Date.now() };
    try {
      let before = structuredClone(this.deps.snapshot(purpose, seat));
      if ('reason' in before) {
        this.invalidate();
        return { ...basic, reason: before.reason };
      }
      const epoch = this.revision;
      for (let refresh = 0; ; refresh++) {
        const c = before.choice;
        if (
          !supportsProfileSession(c.harness, c.session) ||
          !safe(c.model) ||
          (c.effort != null && !safe(c.effort))
        )
          return { ...basic, reason: 'model' };
        const provider = profiles[c.harness].provider;
        if (seat && seat.version !== c.version) return { ...basic, reason: 'changed' };
        const ttl = 60000;
        const key = JSON.stringify([!!seat, identity(before)]);
        const details = {
          ...basic,
          harness: c.harness,
          session: c.session,
          model: c.model === 'default' ? null : c.model,
          effort: c.effort,
          lastSuccess: this.good.get(key) ?? null,
        };
        const fail = (reason: string) => {
          this.cache.delete(key);
          return { ...details, reason };
        };
        const unavailable = !seat && this.unavailable.get(key);
        if (unavailable) return fail(unavailable);
        let result = refresh ? undefined : this.cache.get(key);
        if (!result || expired(result.at, ttl)) {
          try {
            result = await probe(this.deps, before, provider);
          } catch (e) {
            if (!seat && e instanceof Unavailable && epoch === this.revision)
              this.unavailable.set(key, e.source);
            return fail(e instanceof Unavailable ? e.source : 'settings');
          }
        }
        const current = this.deps.snapshot(purpose, seat);
        if (
          epoch !== this.revision ||
          'reason' in current ||
          current.choice.version !== c.version ||
          current.accountRef !== before.accountRef ||
          identity({ ...current, stamp: before.stamp }) !== identity(before)
        )
          return fail('changed');
        if (current.stamp !== before.stamp) {
          this.cache.delete(key);
          if (refresh) return fail('changed');
          // A provider may refresh its own sign-in file in the first probe.
          // Re-probe from scratch, still bound to the same approved account.
          before = structuredClone(current);
          continue;
        }
        const { installation, account, offers, at } = result;
        const available = seat
          ? undefined
          : offers
              .flatMap(({ id, efforts }) => {
                if (
                  !safe(id) ||
                  !validateBrainChoice(installation, { ...c, model: id, effort: null }).ok
                )
                  return [];
                return [
                  {
                    model: id,
                    efforts: efforts.filter(
                      (effort) =>
                        safe(effort) &&
                        validateBrainChoice(installation, { ...c, model: id, effort }).ok,
                    ),
                  },
                ];
              })
              .slice(0, 100);
        if (
          !['ok', 'expiring'].includes(account.state) ||
          (account.expiry && !(Date.parse(account.expiry) > Date.now()))
        )
          return { ...fail('sign_in'), login: account.state };
        if (
          before.accountRef !== undefined &&
          (!before.accountRef || account.accountRef !== before.accountRef)
        )
          return fail('account_changed');
        if (
          seat?.grant &&
          (!account.accountRef ||
            fingerprint({ brain: c.brain, accountRef: account.accountRef, version: c.version }) !==
              seat.grant)
        )
          return fail('account_changed');
        if (account.exhausted) return fail('quota');
        if (!seat) {
          if (c.model === 'default') return { ...fail('model'), available };
          const offered = offers.find((m) => m.id === c.model);
          if (!offered) return { ...fail('model'), available };
          if (c.effort && !offered.efforts.includes(c.effort))
            return { ...fail('effort'), available };
          const check = validateBrainChoice(installation, c);
          if (!check.ok) return fail(check.code.startsWith('effort') ? 'effort' : 'model');
        }
        if (seat && !seat.permitted()) return fail('permission');
        if (seat && !seat.space()) return fail('capacity');
        if (!seat && expired(at, ttl)) return fail('expired');
        this.cache.set(key, result);
        this.good.set(key, at);
        return {
          ...details,
          available,
          reason: 'ready',
          login: account.state,
          checkedAt: at,
          lastSuccess: at,
        };
      }
    } catch {
      this.invalidate();
      return { ...basic, reason: 'settings' };
    }
  }
}
