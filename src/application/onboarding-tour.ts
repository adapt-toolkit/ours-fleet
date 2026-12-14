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
 * Account binding: one record per account workspace this host has been bound to (`workspace/binding.json`
 * workspaceId; `local` for a host with no account binding), kept side by side. Another workspace's record never
 * suppresses this account's tour, and relinking never resets one: A completed → B → A is still completed for A.
 * A file from before (one record) is read as that workspace's record.
 *
 * Recoverable enrollment: first-time setup writes the `active` record *before* it runs (`beginOnboardingSetup`) and
 * stamps `setupCompletedAt` after it succeeds, so a crash between setup and the stamp can never leave a fresh account
 * looking like an existing one (no record + configured). Until setup completes, the tour reads as `none`.
 */
/**
 * The checkpoints of the onboarding flow (Designer contract onboarding rev 4.1): the modal's language and brain panels,
 * the Assistant kickoff, then the Assistant-led topics.
 */
export const TOUR_STEPS = ['language', 'brain', 'kickoff', 'feed', 'missions', 'sessions', 'colleagues', 'telegram'] as const;
export type TourCheckpoint = 'none' | typeof TOUR_STEPS[number];
/** The flow a record's checkpoint belongs to: absent on records written before rev 4 (their step names differ). */
const FLOW = 2;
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
  /** 2: `checkpoint` names a rev 4 step. */
  flow?: 2;
}

/**
 * A record from the earlier (rev 3) tour, read in this flow: its state, language and dates are kept exactly (a
 * completed or skipped tour stays ended). An active tour keeps its progress as far as the new flow has it: past the
 * language step it resumes after the language (the brain panel), since rev 3 had no brain or Assistant-led topics.
 */
function current(row: OnboardingTour): OnboardingTour {
  if (row.flow === FLOW) return row;
  const checkpoint: TourCheckpoint = row.checkpoint === 'none' ? 'none' : 'language';
  return { ...row, checkpoint, flow: FLOW };
}

const path = () => join(stateRoot(), 'onboarding-tour.json');
const LANGUAGE = /^[\p{L}\p{M} ()-]{1,40}$/u;

/** The account workspace this host is bound to now. */
export function tourWorkspace(): string {
  return readWorkspaceBinding()?.workspaceId ?? 'local';
}

type TourFile = { version: 2; records: Record<string, OnboardingTour> };
/** At most this many workspaces' records are kept (the oldest by update time go first). */
const MAX_WORKSPACES = 50;
const validRow = (row: OnboardingTour | undefined): row is OnboardingTour =>
  !!row && ['active', 'completed', 'skipped'].includes(row.state) && typeof row.workspace === 'string' && row.workspace.length > 0;

function readAll(): Record<string, OnboardingTour> {
  let raw: string;
  try { raw = readFileSync(path(), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const value = JSON.parse(raw) as TourFile | OnboardingTour;
  // The earlier one-record file: that workspace's record.
  if (value && 'state' in value) {
    if (!validRow(value)) throw new Error('Unreadable onboarding record');
    return { [value.workspace]: current(value) };
  }
  if (!value || value.version !== 2 || !value.records || typeof value.records !== 'object') throw new Error('Unreadable onboarding record');
  for (const [workspace, row] of Object.entries(value.records))
    if (!validRow(row) || row.workspace !== workspace) throw new Error('Unreadable onboarding record');
  return Object.fromEntries(Object.entries(value.records).map(([workspace, row]) => [workspace, current(row)]));
}

/** This account workspace's record (another workspace's records are kept, never returned). */
export function readOnboardingTour(workspace = tourWorkspace()): OnboardingTour | undefined {
  return readAll()[workspace];
}

function write(row: OnboardingTour): OnboardingTour {
  const records = { ...readAll(), [row.workspace]: row };
  const kept = Object.values(records).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_WORKSPACES);
  mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
  atomicPrivateWrite(path(), { version: 2, records: Object.fromEntries(kept.map(r => [r.workspace, r])) } satisfies TourFile);
  return row;
}

/** Before first-time setup runs: this account is fresh, whatever happens next (kept if setup fails and is retried). */
export function beginOnboardingSetup(now = new Date()): void {
  if (readOnboardingTour()) return;
  write({ state: 'active', checkpoint: 'none', workspace: tourWorkspace(), updatedAt: now.toISOString(), flow: FLOW });
}

/** First-time setup completed in this version: the tour starts for this (fresh) account. */
export function startOnboardingTour(now = new Date()): OnboardingTour {
  const workspace = tourWorkspace();
  const base: OnboardingTour = readOnboardingTour(workspace) ?? { state: 'active', checkpoint: 'none', workspace, updatedAt: now.toISOString(), flow: FLOW };
  return write({ ...base, setupCompletedAt: now.toISOString(), updatedAt: now.toISOString() });
}

/**
 * The record as the App acts on it. No record on a configured Fleet: set up before the tour existed, so the tour is
 * completed once, silently. No record and not configured: nothing yet (the tour starts when setup completes).
 */
export function onboardingTour(configured: boolean, now = new Date()): OnboardingTour | { state: 'none' } {
  const workspace = tourWorkspace();
  if (!configured) return { state: 'none' };
  const all = readAll();
  if (all[workspace]) return all[workspace];
  // Only other accounts' records (the host now serves an account new to it): this account starts its own tour.
  if (Object.keys(all).length) return write({ state: 'active', checkpoint: 'none', workspace, reason: 'relinked', updatedAt: now.toISOString(), flow: FLOW });
  return write({ state: 'completed', checkpoint: 'none', workspace, reason: 'existing', updatedAt: now.toISOString(), flow: FLOW });
}

/**
 * One change from the App. A checkpoint only moves forward; `completed` and `skipped` are terminal; `restart` (the
 * explicit replay from Settings › Help) is the only way back to `active`, keeping the chosen language. `workspace`, when
 * given, must be the workspace bound now (conflict otherwise).
 */
export function updateOnboardingTour(change: { checkpoint?: unknown; language?: unknown; state?: unknown; workspace?: unknown }, now = new Date()): OnboardingTour {
  // A change the App captured for one workspace (an ending saved late) is never written into another one's record.
  if (change.workspace !== undefined && change.workspace !== tourWorkspace())
    throw new FleetError('conflict', 'This tour belongs to another workspace.');
  const row = readOnboardingTour();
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
