import type { UsageProbeTerms } from '../harness/subscription-profiles.js';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FleetError } from '../application/errors.js';
import { subscriptionAdapters } from '../harness/subscription-adapters.js';
import { defaultBinaries, type SubscriptionBinaries } from './cli.js';
import type { LoginHandle, LoginView } from './login.js';
import type { CheckResult, LoginAttempt, ProfileUsage, ProfileView, SubscriptionContext } from './adapter.js';
export type { HealthState, ProfileHealth, ProfileUsage, ProfileView } from './adapter.js';
import {
  DEFAULT_PROFILE_ID, SUBSCRIPTION_PROVIDERS, createProfileHome, profileHome,
  readPin, readSubscriptionState, removeProfileHome, subscriptionsRoot, updateSubscriptionState,
  type SubscriptionProvider,
} from './store.js';

export interface ProviderView {
  provider: SubscriptionProvider;
  activeProfileId: string;
  profiles: ProfileView[];
  usageProbe?: UsageProbeTerms;
  /** Running agents still on a profile other than the active one: restart to switch. */
  staleAgents: Array<{ roleId: string; profileId: string }>;
  /** Running agents whose credentials come from env, not a Fleet profile. */
  unmanagedAgents: Array<{ roleId: string; via: string[] }>;
}

export interface AgentRef { roleId: string; stateDir?: string; running: boolean }

export interface SubscriptionServiceOptions {
  agents(): Promise<AgentRef[]>;
  binaries?: SubscriptionBinaries;
  /** Optional end-to-end budget for a single launch-readiness probe. */
  checkBudgetMs?: number;
  now?: () => number;
  onChange?: () => void;
}

const STALE_CHECK_MS = 10 * 60_000;

export class SubscriptionService {
  private readonly context: SubscriptionContext;
  private readonly now: () => number;
  private readonly checks = new Map<string, CheckResult>();
  private readonly running = new Map<string, Promise<CheckResult>>();
  private readonly logins = new Map<string, LoginHandle>();
  private readonly probes = new Map<string, Promise<ProfileUsage>>();

  constructor(private readonly options: SubscriptionServiceOptions) {
    this.now = options.now ?? Date.now;
    this.context = { bins: options.binaries ?? defaultBinaries(), now: this.now,
      checkBudgetMs: options.checkBudgetMs, onChange: options.onChange };
  }

  async list(observeOnly = false): Promise<ProviderView[]> {
    const state = readSubscriptionState();
    const pins = await this.pins();
    return SUBSCRIPTION_PROVIDERS.map(provider => {
      const p = state.providers[provider];
      const profiles = p.profiles.map(profile => {
        const key = `${provider}/${profile.id}`;
        const cached = this.checks.get(key);
        if (!observeOnly && (!cached || this.now() - Date.parse(cached.health.checkedAt ?? '0') > STALE_CHECK_MS))
          void this.check(provider, profile.id).catch(() => {});
        const read = subscriptionAdapters[provider].usage?.read;
        const now = this.now();
        const observed = read && this.observedUsage(pins, provider, profile.id, read, now);
        const snapshot = read?.(this.probeUsageDir(provider,profile.id), now);
        const probed = snapshot && (snapshot.windows.length || snapshot.exhausted)
          ? { ...snapshot, source: 'probe' as const } : undefined;
        const usage = observed && probed
          ? (observed.observedAt ?? '') >= (probed.observedAt ?? '') ? observed : probed
          : observed ?? probed;
        return {
          id: profile.id, label: profile.label, active: profile.id === p.activeProfileId,
          account: cached?.account,
          health: cached?.health ?? { state: 'unknown' as const },
          usage: usage ?? cached?.usage ?? { windows: [], source: 'none' as const },
          agents: pins.filter(x => x.running && x.provider === provider && x.profileId === profile.id).map(x => x.roleId),
        };
      });
      return {
        provider, activeProfileId: p.activeProfileId, profiles,
        usageProbe: subscriptionAdapters[provider].usage?.terms,
        staleAgents: pins.filter(x => x.running && x.provider === provider && x.profileId !== p.activeProfileId)
          .map(x => ({ roleId: x.roleId, profileId: x.profileId })),
        unmanagedAgents: pins.filter(x => x.running && x.provider === provider && x.unmanaged?.length)
          .map(x => ({ roleId: x.roleId, via: x.unmanaged! })),
      };
    });
  }

  /** Health + account + optional usage for one profile. Concurrent calls share one run. */
  check(provider: SubscriptionProvider, profileId: string): Promise<CheckResult> {
    this.profile(provider, profileId);
    const key = `${provider}/${profileId}`;
    const inflight = this.running.get(key);
    if (inflight) return inflight;
    const run = subscriptionAdapters[provider].check(this.context,profileId)
      .catch((error): CheckResult => ({
        health: { state: 'error', checkedAt: new Date(this.now()).toISOString(), detail: (error as Error)?.message?.includes('prerequisite') ? 'subscription state unreadable' : 'health check failed' },
      }))
      .then(result => { this.checks.set(key, result); this.options.onChange?.(); return result; })
      .finally(() => this.running.delete(key));
    this.running.set(key, run);
    return run;
  }

  private readonly delegated = new WeakSet<LoginHandle>();

  delegatedLogin(owner:string,provider?:SubscriptionProvider):LoginHandle|undefined {
    return [...this.logins.values()].find(login=>login.owner===owner&&this.delegated.has(login)&&
      (provider ? login.view().provider===provider : ['starting','awaiting_user','verifying'].includes(login.view().state)));
  }

  async startLogin(provider: SubscriptionProvider, owner: string, delegated=false): Promise<LoginView> {
    if(delegated&&[...this.logins.values()].some(login=>
      (login.owner===owner||login.view().provider===provider)&&
      ['starting','awaiting_user','verifying'].includes(login.view().state)))
      throw new FleetError('conflict','A sign-in is already active');
    for (const [id, login] of this.logins) {
      const view = login.view();
      if (view.provider !== provider) continue;
      if (view.state === 'starting' || view.state === 'awaiting_user' || view.state === 'verifying')
        login.cancel();
      this.logins.delete(id);
    }
    const { id: profileId, home } = createProfileHome(provider);
    const attempt = subscriptionAdapters[provider].login(this.context,owner,home,profileId);
    const login = attempt.handle;
    const loginId = login.view().loginId;
    this.logins.set(loginId, login);
    if(delegated)this.delegated.add(login);
    void this.completeLogin(provider, profileId, attempt);
    // Give the CLI a moment to print its URL so the first response is useful.
    const deadline = this.now() + 8_000;
    while (login.view().state === 'starting' && this.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 100));
    return login.view();
  }

  private async completeLogin(provider: SubscriptionProvider, profileId: string, attempt: LoginAttempt): Promise<void> {
    const login = attempt.handle;
    let label: string | undefined;
    let email: string | undefined;
    let error = 'sign-in did not complete';
    try {
      const result = await attempt.verify();
      if (!result.verified) error = result.error ?? error;
      else {
        email = result.email;
        if (!email?.trim()) error = 'the CLI did not provide an account email';
        else if (await this.accountAlreadyAdded(provider, email)) error = 'this account is already added';
        else {
          label = email;
          if (result.check) this.checks.set(provider + '/' + profileId, result.check);
        }
      }
    } catch { label = undefined; error = 'sign-in could not be verified'; }
    let registered = false;
    if (label !== undefined) {
      try {
        // Registration and the login's terminal state change together inside the
        // lock callback (synchronous), so a cancel or timeout that ran during the
        // verification awaits wins and nothing is registered.
        await updateSubscriptionState(state => {
          if (login.view().state !== 'verifying' || !existsSync(profileHome(provider, profileId))) return;
          state.providers[provider].profiles.push({ id: profileId, label: label!.slice(0, 80), createdAt: new Date(this.now()).toISOString() });
          login.complete(true);
          registered = true;
        });
      } catch { error = 'sign-in could not be saved'; }
    }
    if (!registered) {
      login.complete(false, error);
      removeProfileHome(provider, profileId);
      this.checks.delete(`${provider}/${profileId}`);
    }
    this.options.onChange?.();
  }

  /** Query the official CLI for each existing profile, including the adopted default. */
  private async accountAlreadyAdded(provider: SubscriptionProvider, email: string): Promise<boolean> {
    const wanted = email.trim().toLowerCase();
    for (const profile of readSubscriptionState().providers[provider].profiles) {
      const existing = await subscriptionAdapters[provider].existingEmail(this.context,profile.id);
      if (existing?.trim().toLowerCase() === wanted) return true;
    }
    return false;
  }

  login(loginId: string, owner: string, provider?: string): LoginHandle {
    const login = this.logins.get(loginId);
    // Unknown and foreign logins look the same: no probing of other sessions' logins.
    if (!login || login.owner !== owner || (provider !== undefined && login.view().provider !== provider))
      throw new FleetError('resource_not_found', 'login not found');
    return login;
  }

  async setActive(provider: SubscriptionProvider, profileId: string): Promise<ProviderView> {
    this.profile(provider, profileId);
    await updateSubscriptionState(state => {
      if (!state.providers[provider].profiles.some(p => p.id === profileId))
        throw new FleetError('resource_not_found', 'profile not found');
      state.providers[provider].activeProfileId = profileId;
    });
    this.options.onChange?.();
    return (await this.list()).find(p => p.provider === provider)!;
  }

  async rename(provider: SubscriptionProvider, profileId: string, label: string): Promise<void> {
    const clean = label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
    if (!clean) throw new FleetError('invalid_request', 'label is required');
    await updateSubscriptionState(state => {
      const profile = state.providers[provider].profiles.find(p => p.id === profileId);
      if (!profile) throw new FleetError('resource_not_found', 'profile not found');
      profile.label = clean;
    });
    this.options.onChange?.();
  }

  /**
   * Remove a profile and its login. Refused while it is active or while any
   * running agent is still pinned to it; the adopted default is never removed.
   */
  async remove(provider: SubscriptionProvider, profileId: string): Promise<void> {
    if (profileId === DEFAULT_PROFILE_ID)
      throw new FleetError('conflict', 'the default profile is your existing CLI login and cannot be removed here');
    const pinned = (await this.pins()).filter(x => x.running && x.provider === provider && x.profileId === profileId);
    if (pinned.length)
      throw new FleetError('conflict', `profile is in use by running agents: ${pinned.map(x => x.roleId).join(', ')}; restart or stop them first`);
    await updateSubscriptionState(state => {
      const p = state.providers[provider];
      if (!p.profiles.some(x => x.id === profileId)) throw new FleetError('resource_not_found', 'profile not found');
      if (p.activeProfileId === profileId) throw new FleetError('conflict', 'switch to another profile before removing the active one');
      p.profiles = p.profiles.filter(x => x.id !== profileId);
    });
    removeProfileHome(provider, profileId);
    if (subscriptionAdapters[provider].usage) rmSync(this.probeUsageDir(provider,profileId), { recursive: true, force: true });
    this.checks.delete(`${provider}/${profileId}`);
    this.options.onChange?.();
  }

  private profile(provider: SubscriptionProvider, profileId: string) {
    const profile = readSubscriptionState().providers[provider].profiles.find(p => p.id === profileId);
    if (!profile) throw new FleetError('resource_not_found', 'profile not found');
    return profile;
  }

  /** Explicit, separately authorised requests only. A health check never spends this budget. */
  probeUsage(provider: SubscriptionProvider, profileId: string, consent: unknown): Promise<ProfileUsage> {
    const profile = this.profile(provider, profileId);
    const usage = subscriptionAdapters[provider].usage;
    if (!usage) throw new FleetError('capability_unavailable','This provider does not offer a usage probe.');
    // Check before joining an in-flight call as well. A request to a named
    // profile never follows a later change to the active account.
    const approved = consent as Record<string, unknown> | null;
    const { model, currency, maxBudget } = usage.terms;
    if (approved?.paid !== true || approved.confirmation !== profileId ||
        approved.model !== model || approved.currency !== currency || approved.maxBudget !== maxBudget)
      throw new FleetError('forbidden', 'Explicit approval of the current probe terms is required');
    if (approved.label !== profile.label)
      throw new FleetError('stale_state', 'The profile changed. Review it again.');
    const key = provider + '/' + profileId;
    const inFlight = this.probes.get(key);
    if (inFlight) return inFlight;
    const run = usage.probe(this.context,profileId,this.probeUsageDir(provider,profileId))
      .then(result => { this.options.onChange?.(); return result; })
      .catch((): ProfileUsage => ({ windows: [], source: 'none' }))
      .finally(() => this.probes.delete(key));
    this.probes.set(key, run);
    return run;
  }

  private probeUsageDir(provider:SubscriptionProvider, profileId: string): string {
    return join(subscriptionsRoot(), 'observed', provider, profileId);
  }

  private async pins(): Promise<Array<{ roleId: string; stateDir: string; running: boolean; provider: SubscriptionProvider; profileId: string; unmanaged?: string[] }>> {
    const result = [];
    for (const agent of await this.options.agents()) {
      if (!agent.stateDir) continue;
      const pin = readPin(agent.stateDir);
      if (pin) result.push({ roleId: agent.roleId, stateDir: agent.stateDir, running: agent.running, provider: pin.provider, profileId: pin.profileId, unmanaged: pin.unmanaged });
    }
    return result;
  }

  /** Latest rate-limit snapshot any agent on this profile reported. */
  private observedUsage(pins: Awaited<ReturnType<SubscriptionService['pins']>>, provider: SubscriptionProvider,
    profileId: string, read: (dir:string, now:number) => ProfileUsage | undefined, now: number): ProfileUsage | undefined {
    let best: ProfileUsage | undefined;
    for (const pin of pins) {
      if (pin.provider !== provider || pin.profileId !== profileId) continue;
      const observed = read(pin.stateDir, now);
      if (observed && (!best || (observed.observedAt ?? '') > (best.observedAt ?? ''))) best = observed;
    }
    return best;
  }
}
