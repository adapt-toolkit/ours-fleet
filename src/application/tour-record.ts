import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { readWorkspaceBinding } from '../workspace-binding.js';
import type { OnboardingTour, TourCheckpoint } from './onboarding-tour.js';

export const FLOW = 2;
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

export const path = () => join(stateRoot(), 'onboarding-tour.json');
/** The account workspace this host is bound to now. */
export function tourWorkspace(): string {
  return readWorkspaceBinding()?.workspaceId ?? 'local';
}

export type TourFile = { version: 2; records: Record<string, OnboardingTour> };
const validRow = (row: OnboardingTour | undefined): row is OnboardingTour =>
  !!row && ['active', 'completed', 'skipped'].includes(row.state) && typeof row.workspace === 'string' && row.workspace.length > 0;

export function readAll(): Record<string, OnboardingTour> {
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
