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
  /** The Assistant message being sent for the tour, reserved here before it is sent (see `reserveTourTransition`). */
  transition?: TourTransition;
  /** The topic (0-based) whose Show me / Let me try is underway: the App offers Next topic for it. */
  underway?: number;
  /** The command id of the last transition applied: a late retry of it changes nothing and sends nothing. */
  lastCommandId?: string;
  /**
   * A brain change in onboarding not yet applied: the Assistant must be restarted (or started) with `brain`. Set before
   * the configuration is saved and cleared once the action succeeded. A device that finds it compares `brain` with the
   * Assistant's saved Brain: equal, the save happened and only the action is retried; different, the save never
   * happened and the mark is dropped.
   */
  brainApply?: BrainApply;
}
export interface BrainApply {
  action: 'start' | 'restart_resume';
  brain: { harness: string; model: string | null; effort: string; session?: string };
  /** `saving`: marked before the configuration save; `saved`: the save succeeded. */
  phase: 'saving' | 'saved';
  /** The one action id for this change, chosen when it is prepared (every device resumes it). */
  actionId?: string;
}

/** The Assistant-led topics, in order: topic `n` is done at checkpoint TOUR_STEPS[3 + n] (feed … telegram). */
export const TOUR_TOPIC_COUNT = 5;
const TOPIC_BASE = TOUR_STEPS.indexOf('kickoff') + 1;
export type TourChoice = 'show' | 'try' | 'skip' | 'next' | 'end';
/**
 * A tour message to the Assistant (the kickoff, or a choice for one topic), kept in the workspace's record from before
 * it is sent until it is admitted and applied: any device resumes it with the same command id and text (the Assistant
 * admits a command id once), and no other kickoff or choice is admitted meanwhile.
 */
export interface TourTransition {
  commandId: string;
  kind: 'kickoff' | 'choice';
  text: string;
  language?: string;
  choice?: TourChoice;
  topic?: number;
  at: string;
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

export function setupTourLanguage(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !LANGUAGE.test(value.trim())) throw new FleetError('invalid_request', 'Choose a language');
  return value.trim();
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
export function startOnboardingTour(now = new Date(), chosenLanguage?: string, slidesOnly = false): OnboardingTour {
  const workspace = tourWorkspace();
  const base: OnboardingTour = readOnboardingTour(workspace) ?? { state: 'active', checkpoint: 'none', workspace, updatedAt: now.toISOString(), flow: FLOW };
  // New clients already introduced the Assistant and confirmed the model during setup.
  const confirmed = chosenLanguage && base.state === 'active' && base.checkpoint === 'none'
    ? { checkpoint: 'brain' as const, language: chosenLanguage } : {};
  return write({ ...base, ...confirmed, ...(slidesOnly ? { state: 'completed' as const } : {}), setupCompletedAt: now.toISOString(), updatedAt: now.toISOString() });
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
export function updateOnboardingTour(change: { checkpoint?: unknown; language?: unknown; state?: unknown; workspace?: unknown; brainApply?: unknown; brainApplyOwner?: unknown }, now = new Date()): OnboardingTour {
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
  const { brainApply } = change;
  if (brainApply !== undefined && brainApply !== null && !validBrainApply(brainApply))
    throw new FleetError('invalid_request', 'Unknown brain action');
  // The brain-change mark is owned by one change at a time: a write or clear names the action id of the mark it
  // replaces or retires (null: none), compared here against the record read for this same synchronous write. A device
  // holding a stale view is refused (and reconciles from the host) instead of replacing or erasing a newer change.
  if (brainApply !== undefined) {
    const owner = change.brainApplyOwner;
    if (!(owner === null || (typeof owner === 'string' && ACTION_ID.test(owner))))
      throw new FleetError('invalid_request', 'Name the brain change this replaces');
    if (state !== 'restart' && (row.brainApply?.actionId ?? null) !== owner)
      throw new FleetError('stale_state', 'Your Assistant’s brain was changed on another device.');
  }
  if (state === 'restart')
    return write({ ...row, state: 'active', checkpoint: 'none', reason: undefined, transition: undefined, underway: undefined, brainApply: undefined, updatedAt: now.toISOString() });
  // A brain change outlives the tour visit that began it (Skip doesn't cancel an admitted restart): its mark alone can
  // still be recorded or cleared on an ended tour, so its outcome stays recoverable.
  if (row.state !== 'active') {
    if (brainApply !== undefined && checkpoint === undefined && language === undefined && state === undefined)
      return write({ ...row, brainApply: brainApply === null ? undefined : brainApplyOf(brainApply as BrainApply), updatedAt: now.toISOString() });
    throw new FleetError('stale_state', `The tour was already ${row.state}.`);
  }
  const advances = checkpoint !== undefined && order(checkpoint as TourCheckpoint) > order(row.checkpoint);
  const next: OnboardingTour = {
    ...row,
    ...(advances ? { checkpoint: checkpoint as TourCheckpoint, underway: undefined } : {}),
    ...(language !== undefined && (checkpoint === undefined || order(checkpoint as TourCheckpoint) >= order(row.checkpoint)) ? { language: (language as string).trim() } : {}),
    ...(brainApply !== undefined ? { brainApply: brainApply === null ? undefined : brainApplyOf(brainApply as BrainApply) } : {}),
    // An ending drops whatever was reserved: a later retry of it finds the tour ended and sends nothing.
    ...(state !== undefined ? { state: state as 'completed' | 'skipped', transition: undefined, underway: undefined } : {}),
    updatedAt: now.toISOString(),
  };
  return write(next);
}

const order = (step: TourCheckpoint) => step === 'none' ? -1 : TOUR_STEPS.indexOf(step);
const SHORT = (v: unknown, max = 200) => typeof v === 'string' && v.length <= max;
function validBrainApply(v: unknown): v is BrainApply {
  const b = (v as BrainApply | null)?.brain;
  const a = v as BrainApply;
  return !!v && typeof v === 'object' && ['start', 'restart_resume'].includes(a.action)
    && (a.phase === 'saving' || a.phase === 'saved')
    && (a.actionId === undefined ? a.phase === 'saving' : typeof a.actionId === 'string' && ACTION_ID.test(a.actionId))
    && !!b && typeof b === 'object' && SHORT(b.harness) && !!b.harness && (b.model === null || SHORT(b.model)) && SHORT(b.effort, 40)
    && (b.session === undefined || SHORT(b.session));
}
const brainApplyOf = (v: BrainApply): BrainApply => ({
  action: v.action,
  phase: v.phase,
  ...(v.actionId !== undefined ? { actionId: v.actionId } : {}),
  brain: { harness: v.brain.harness, model: v.brain.model, effort: v.brain.effort, ...(v.brain.session !== undefined ? { session: v.brain.session } : {}) },
});
const ACTION_ID = /^[A-Za-z0-9_-]{8,200}$/;
const COMMAND_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const CHOICES: readonly TourChoice[] = ['show', 'try', 'skip', 'next', 'end'];

/**
 * Reserve a tour message in the bound workspace's record before it is sent. The same command id again resumes the
 * reserved message (its stored text, whichever device asks) or, once applied, reports it done; any other message is
 * refused while one is reserved, a kickoff once the tour has started, and a choice for any topic but the current one.
 */
export function reserveTourTransition(input: { workspace?: unknown; commandId?: unknown; kind?: unknown; text?: unknown; language?: unknown; choice?: unknown; topic?: unknown }, now = new Date()):
  { row: OnboardingTour; applied: true } | { row: OnboardingTour; transition: TourTransition } {
  if (typeof input.workspace !== 'string' || input.workspace !== tourWorkspace())
    throw new FleetError('conflict', 'This tour belongs to another workspace.');
  const row = readOnboardingTour();
  if (!row) throw new FleetError('stale_state', 'The tour starts once Fleet setup is complete.');
  const { commandId, kind, text, language, choice, topic } = input;
  if (typeof commandId !== 'string' || !COMMAND_ID.test(commandId)) throw new FleetError('invalid_request', 'A tour message needs its command id');
  if (row.lastCommandId === commandId) return { row, applied: true };
  if (row.state !== 'active') throw new FleetError('stale_state', `The tour was already ${row.state}.`);
  if (row.transition) {
    if (row.transition.commandId === commandId) return { row, transition: row.transition };
    throw new FleetError('stale_state', 'Another tour message is being sent.');
  }
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16_384) throw new FleetError('invalid_request', 'A tour message needs its text');
  let transition: TourTransition;
  if (kind === 'kickoff') {
    if (!(typeof language === 'string' && LANGUAGE.test(language.trim()))) throw new FleetError('invalid_request', 'Choose a language');
    if (order(row.checkpoint) >= order('kickoff')) throw new FleetError('stale_state', 'The tour has already started.');
    transition = { commandId, kind, text, language: language.trim(), at: now.toISOString() };
  } else if (kind === 'choice') {
    if (!CHOICES.includes(choice as TourChoice)) throw new FleetError('invalid_request', 'Unknown tour choice');
    const at = order(row.checkpoint) - order('kickoff');
    if (!(Number.isInteger(topic) && at >= 0 && topic === at && at < TOUR_TOPIC_COUNT))
      throw new FleetError('stale_state', 'The tour has moved on from that topic.');
    // Show me / Let me try / Skip are offered before a topic is underway, Next topic only while it is: a second device
    // repeating the first one's choice is refused.
    const underway = row.underway === topic;
    if (choice !== 'end' && (choice === 'next') !== underway)
      throw new FleetError('stale_state', underway ? 'That topic is already underway.' : 'That topic is not underway yet.');
    transition = { commandId, kind, text, choice: choice as TourChoice, topic: topic as number, at: now.toISOString() };
  } else throw new FleetError('invalid_request', 'Unknown tour message');
  return { row: write({ ...row, transition, updatedAt: now.toISOString() }), transition };
}

/**
 * The message reserved with this command id, while it still is (the tour active, the reservation not dropped by an
 * ending or applied meanwhile): checked again right before it is sent.
 */
export function reservedTourTransition(commandId: string, workspace: string): TourTransition | undefined {
  if (tourWorkspace() !== workspace) return undefined;
  const row = readOnboardingTour(workspace);
  return row?.state === 'active' && row.transition?.commandId === commandId ? row.transition : undefined;
}

/**
 * The reserved message was admitted by the Assistant: its effect is applied once (the kickoff checkpoint and language;
 * a topic underway; a topic done; the tour completed after the last topic or End) and the reservation cleared.
 */
export function applyTourTransition(commandId: string, workspace = tourWorkspace(), now = new Date()): OnboardingTour {
  // Applied only to the record of the workspace it was reserved in, whatever is bound by now.
  const row = readOnboardingTour(workspace);
  if (!row) throw new FleetError('stale_state', 'The tour starts once Fleet setup is complete.');
  const t = row.transition;
  if (!t || t.commandId !== commandId) return row;
  const base: OnboardingTour = { ...row, transition: undefined, lastCommandId: commandId, updatedAt: now.toISOString() };
  if (t.kind === 'kickoff') return write({ ...base, checkpoint: 'kickoff', language: t.language ?? row.language, underway: undefined });
  const topic = t.topic!;
  if (t.choice === 'show' || t.choice === 'try') return write({ ...base, underway: topic });
  if (t.choice === 'end' || topic === TOUR_TOPIC_COUNT - 1) return write({ ...base, state: 'completed', underway: undefined });
  return write({ ...base, checkpoint: TOUR_STEPS[TOPIC_BASE + topic]!, underway: undefined });
}
