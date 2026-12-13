import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { stateRoot } from '../paths.js';
import { readWorkspaceBinding } from '../workspace-enrollment.js';
import { FleetError } from './errors.js';

/**
 * The guided tour's one record for this account's Fleet (Designer contract ASSISTANT-GUIDED-ONBOARDING rev 3): kept on
 * the host, so reloads, other devices and App updates never restart it.
 *
 * - `active`: the tour runs; `checkpoint` is the last completed step (the flow reopens at the next one).
 * - `completed` / `skipped`: terminal; only an explicit restart (Settings › Help) makes it active again.
 *
 * Fresh accounts get `active` when first-time setup completes in this version; an account set up before this version
 * (configured, no record) is `completed` once, silently (`existing`), so no tour is forced on existing work.
 *
 * Account binding: the record names the account workspace this host is bound to (`workspace/binding.json`
 * workspaceId; `local` for a host with no account binding). A record for another workspace (the host was moved to a
 * different account) is not this account's: its completion never suppresses the new account's tour.
 *
 * Recoverable enrollment: first-time setup writes the `active` record *before* it runs (`beginOnboardingSetup`) and
 * stamps `setupCompletedAt` after it succeeds, so a crash between setup and the stamp can never leave a fresh account
 * looking like an existing one (no record + configured). Until setup completes, the tour reads as `none`.
 */
export const TOUR_STEPS = ['language', 'assistant', 'native-session', 'remote', 'feed', 'mission', 'telegram'] as const;
export type TourCheckpoint = 'none' | typeof TOUR_STEPS[number];
export interface OnboardingTour {
  state: 'active' | 'completed' | 'skipped';
  checkpoint: TourCheckpoint;
  /** The person's chosen conversation language (a preference for the Assistant's replies only). */
  language?: string;
  /** When first-time setup completed in a version that has the tour. */
  setupCompletedAt?: string;
  /** `existing`: completed silently for an account set up before the tour existed; `relinked`: started for a new account. */
  reason?: 'existing' | 'relinked';
  /** The account workspace the record belongs to (`local` without an account binding). */
  workspace: string;
  updatedAt: string;
}

const path = () => join(stateRoot(), 'onboarding-tour.json');
const LANGUAGE = /^[\p{L}\p{M} ()-]{1,40}$/u;

/** The account workspace this host is bound to now. */
export function tourWorkspace(): string {
  return readWorkspaceBinding()?.workspaceId ?? 'local';
}

export function readOnboardingTour(): OnboardingTour | undefined {
  let raw: string;
  try { raw = readFileSync(path(), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const row = JSON.parse(raw) as OnboardingTour;
  if (!['active', 'completed', 'skipped'].includes(row?.state)) throw new Error('Unreadable onboarding record');
  return row;
}

function write(row: OnboardingTour): OnboardingTour {
  mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
  atomicPrivateWrite(path(), row);
  return row;
}

/** Before first-time setup runs: this account is fresh, whatever happens next (kept if setup fails and is retried). */
export function beginOnboardingSetup(now = new Date()): void {
  const row = readOnboardingTour();
  if (row && row.workspace === tourWorkspace()) return;
  write({ state: 'active', checkpoint: 'none', workspace: tourWorkspace(), updatedAt: now.toISOString() });
}

/** First-time setup completed in this version: the tour starts for this (fresh) account. */
export function startOnboardingTour(now = new Date()): OnboardingTour {
  const row = readOnboardingTour();
  const workspace = tourWorkspace();
  const base: OnboardingTour = row && row.workspace === workspace ? row : { state: 'active', checkpoint: 'none', workspace, updatedAt: now.toISOString() };
  return write({ ...base, setupCompletedAt: now.toISOString(), updatedAt: now.toISOString() });
}

/**
 * The record as the App acts on it. No record on a configured Fleet: set up before the tour existed, so the tour is
 * completed once, silently. No record and not configured: nothing yet (the tour starts when setup completes).
 */
export function onboardingTour(configured: boolean, now = new Date()): OnboardingTour | { state: 'none' } {
  const row = readOnboardingTour();
  const workspace = tourWorkspace();
  if (!configured) return { state: 'none' };
  if (row && row.workspace === workspace) return row;
  // Another account's record (the host now serves a different account): this account starts its own tour.
  if (row) return write({ state: 'active', checkpoint: 'none', workspace, reason: 'relinked', updatedAt: now.toISOString() });
  return write({ state: 'completed', checkpoint: 'none', workspace, reason: 'existing', updatedAt: now.toISOString() });
}

/**
 * One change from the App. A checkpoint only moves forward; `completed` and `skipped` are terminal; `restart` (the
 * explicit replay from Settings › Help) is the only way back to `active`, keeping the chosen language.
 */
export function updateOnboardingTour(change: { checkpoint?: unknown; language?: unknown; state?: unknown }, now = new Date()): OnboardingTour {
  const found = readOnboardingTour();
  const row = found && found.workspace === tourWorkspace() ? found : undefined;
  if (!row) throw new FleetError('stale_state', 'The tour starts once Fleet setup is complete.');
  const { checkpoint, language, state } = change;
  if (checkpoint !== undefined && !(typeof checkpoint === 'string' && (TOUR_STEPS as readonly string[]).includes(checkpoint)))
    throw new FleetError('invalid_request', 'Unknown tour step');
  if (language !== undefined && !(typeof language === 'string' && LANGUAGE.test(language.trim())))
    throw new FleetError('invalid_request', 'Choose a language');
  if (state !== undefined && !['completed', 'skipped', 'restart'].includes(state as string))
    throw new FleetError('invalid_request', 'Unknown tour state');
  if (state === 'restart') return write({ ...row, state: 'active', checkpoint: 'none', reason: undefined, updatedAt: now.toISOString() });
  if (row.state !== 'active') throw new FleetError('stale_state', `The tour was already ${row.state}.`);
  const order = (step: TourCheckpoint) => step === 'none' ? -1 : TOUR_STEPS.indexOf(step);
  const next: OnboardingTour = {
    ...row,
    ...(checkpoint !== undefined && order(checkpoint as TourCheckpoint) > order(row.checkpoint) ? { checkpoint: checkpoint as TourCheckpoint } : {}),
    ...(language !== undefined ? { language: (language as string).trim() } : {}),
    ...(state !== undefined ? { state: state as 'completed' | 'skipped' } : {}),
    updatedAt: now.toISOString(),
  };
  return write(next);
}
