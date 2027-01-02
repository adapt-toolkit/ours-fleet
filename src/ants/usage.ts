import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically } from '../atomic-file.js';
import { readObservedClaudeUsage } from '../harness/claude-subscription.js';
import { agentsRoot, tmpRoot } from '../paths.js';
import type { UsageWindow } from '../subscriptions/cli.js';
import { claudeRateWindows } from '../subscriptions/observed.js';
import { readPin, readSubscriptionState, subscriptionsRoot } from '../subscriptions/store.js';
import { antsRoot, type AntLimits } from './config.js';
import type { UsageSample } from './state.js';

/** The two windows that bound the Owner's own work. Model-specific ones are not ours to judge. */
const WINDOWS = { fiveHour: 'five_hour', weekly: 'seven_day' } as const;
type WindowName = keyof typeof WINDOWS;
/** Older than this, a low value says nothing about now. A high one still does until the window resets. */
const FRESH_MS: Record<WindowName, number> = { fiveHour: 60 * 60_000, weekly: 6 * 60 * 60_000 };
const LENGTH_MS: Record<WindowName, number> = { fiveHour: 5 * 60 * 60_000, weekly: 7 * 24 * 60 * 60_000 };

export interface ActiveProfile { id: string; /** Changes with the account, also on a switch back. */ selection: string }
export function activeClaudeProfile(): ActiveProfile {
  const claude = readSubscriptionState().providers.claude;
  return { id: claude.activeProfileId, selection: claude.selectionId ?? 'initial' };
}
const ownSamples = (profile: ActiveProfile) => join(antsRoot(), 'usage', `${profile.id}-${profile.selection}`);

interface Observed { percent: number; at: number; /** Valid until then; unknown for some accounts. */ resetsAt?: number }
/** Our own samples. Each window keeps its own value and age: one event may carry only one of them. */
interface OwnSamples { windows: Partial<Record<WindowName, Observed>>; rejectedUntil?: number }
function readOwn(profile: ActiveProfile): OwnSamples {
  try {
    const value = JSON.parse(readFileSync(join(ownSamples(profile), 'samples.json'), 'utf8')) as OwnSamples;
    return value.windows && typeof value.windows === 'object' ? value : { windows: {} };
  } catch { return { windows: {} }; }
}
/** A Claude rate-limit event of a round. Only one round runs at a time, so nobody else writes this file. */
export function recordUsage(profile: ActiveProfile, info: unknown, now: number): void {
  const own = readOwn(profile), seen = claudeRateWindows(info);
  for (const [name, id] of Object.entries(WINDOWS) as Array<[WindowName, string]>) {
    const window = seen.find(item => item.id === id);
    const resetsAt = Date.parse(window?.resetsAt ?? '');
    if (window) own.windows[name] = { percent: window.usedPercent, at: now, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) };
  }
  const raw = info as { resetsAt?: unknown } | null | undefined;
  if (rejected(info)) own.rejectedUntil = typeof raw?.resetsAt === 'number' && raw.resetsAt * 1000 > now
    ? Math.min(raw.resetsAt * 1000, now + LENGTH_MS.weekly) : now + FRESH_MS.fiveHour;
  else delete own.rejectedUntil;
  mkdirSync(ownSamples(profile), { recursive: true, mode: 0o700 });
  replaceFileAtomically(join(ownSamples(profile), 'samples.json'), `${JSON.stringify(own)}\n`, 0o600);
}
export const rejected = (info: unknown) => (info as { status?: unknown } | null | undefined)?.status === 'rejected';

export interface UsageView { windows: Partial<Record<WindowName, Observed>>; exhausted: boolean }

/**
 * The newest value of each window that has not been reset since: from our own
 * rounds, from the check in the App's subscription settings, and from agents on
 * the same account. Agents with their own credentials, or whose sample predates
 * their current account, are left out.
 */
export function readUsage(profile: ActiveProfile, now: number): UsageView {
  const own = readOwn(profile);
  const view: UsageView = { windows: {}, exhausted: (own.rejectedUntil ?? 0) > now };
  const offer = (name: WindowName, value: Observed) => {
    if (!Number.isFinite(value.percent) || (value.resetsAt !== undefined && value.resetsAt <= now) || value.at > now + 60_000) return;
    // A value is good for one length of its window at most, whatever reset time came with it.
    if (now - value.at > LENGTH_MS[name]) return;
    if (!view.windows[name] || value.at > view.windows[name]!.at) view.windows[name] = value;
  };
  for (const name of Object.keys(WINDOWS) as WindowName[]) if (own.windows[name]) offer(name, own.windows[name]!);
  const add = (dir: string, since = 0) => {
    const usage = readObservedClaudeUsage(dir, now);
    const at = Date.parse(usage?.observedAt ?? '');
    if (!usage || !Number.isFinite(at) || at < since) return;
    if (usage.exhausted && now - at < FRESH_MS.fiveHour) view.exhausted = true;
    for (const [name, id] of Object.entries(WINDOWS) as Array<[WindowName, string]>) {
      const window = usage.windows.find(item => item.id === id), resetsAt = Date.parse(window?.resetsAt ?? '');
      if (window) offer(name, { percent: window.usedPercent, at, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) });
    }
  };
  add(join(subscriptionsRoot(), 'observed', 'claude', profile.id));
  for (const root of [agentsRoot(), tmpRoot()]) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      const dir = join(root, name);
      const pin = readPin(dir, 'claude');
      if (!pin || pin.profileId !== profile.id || pin.unmanaged?.length) continue;
      add(dir, Date.parse(pin.pinnedAt) || Number.POSITIVE_INFINITY);
    }
  }
  return view;
}

export const sampleOf = (view: UsageView): UsageSample => ({
  ...(view.windows.fiveHour ? { fiveHour: view.windows.fiveHour.percent } : {}),
  ...(view.windows.weekly ? { weekly: view.windows.weekly.percent } : {}),
});
/** Recent enough to be the value a round started from. */
export const recentSample = (view: UsageView, now: number): UsageSample => sampleOf({
  exhausted: false, windows: Object.fromEntries(Object.entries(view.windows).filter(([, value]) => now - value.at <= 15 * 60_000)),
});
/** Both windows are needed to judge an account; with one of them it is as good as silent. */
export const completeSample = (sample: UsageSample | undefined): boolean => sample?.fiveHour !== undefined && sample.weekly !== undefined;
export function sampleOfWindows(windows: readonly UsageWindow[]): UsageSample {
  const percent = (name: WindowName) => windows.find(item => item.id === WINDOWS[name])?.usedPercent;
  const fiveHour = percent('fiveHour'), weekly = percent('weekly');
  return { ...(fiveHour !== undefined ? { fiveHour } : {}), ...(weekly !== undefined ? { weekly } : {}) };
}

/** Undefined when neither window is at its limit. */
export function overLimit(sample: UsageSample, pauseAt: AntLimits['pauseAt']): string | undefined {
  if (sample.fiveHour !== undefined && sample.fiveHour >= pauseAt.fiveHour) return `5h window at ${sample.fiveHour}%`;
  if (sample.weekly !== undefined && sample.weekly >= pauseAt.weekly) return `weekly window at ${sample.weekly}%`;
  return undefined;
}

export type UsageGate = { state: 'ok' | 'unknown' } | { state: 'over'; detail: string };
export function usageGate(view: UsageView, pauseAt: AntLimits['pauseAt'], now: number): UsageGate {
  const detail = overLimit(sampleOf(view), pauseAt) ?? (view.exhausted ? 'subscription limit reached' : undefined);
  if (detail) return { state: 'over', detail };
  const fresh = (Object.keys(WINDOWS) as WindowName[])
    .every(name => view.windows[name] && now - view.windows[name]!.at <= FRESH_MS[name]);
  return { state: fresh ? 'ok' : 'unknown' };
}
