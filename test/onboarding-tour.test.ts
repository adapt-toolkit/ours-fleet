/** The guided tour's record: existing accounts are never sent through it; fresh ones start when setup completes. */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { onboardingTour, readOnboardingTour, startOnboardingTour, updateOnboardingTour } from '../src/application/onboarding-tour.js';

let root: string, previous: string | undefined;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'tour-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

it('an account not set up yet has no record, and nothing is written', () => {
  expect(onboardingTour(false)).toEqual({ state: 'none' });
  expect(readOnboardingTour()).toBeUndefined();
  expect(() => updateOnboardingTour({ checkpoint: 'language' })).toThrow(/once Fleet setup is complete/);
});

it('an account set up before the tour existed is completed once, silently', () => {
  expect(onboardingTour(true)).toMatchObject({ state: 'completed', reason: 'existing' });
  expect(readOnboardingTour()).toMatchObject({ state: 'completed' });
});

it('a fresh account starts active at setup and is never reclassified as existing', () => {
  startOnboardingTour();
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'none' });
  expect(updateOnboardingTour({ checkpoint: 'kickoff' }).checkpoint).toBe('kickoff');
  expect(updateOnboardingTour({ state: 'completed' }).state).toBe('completed');
  expect(() => updateOnboardingTour({ state: 'skipped' })).toThrow(/already completed/);
});

it('refuses an unreadable record instead of restarting the tour', () => {
  mkdirSync(join(root, '.ours-fleet'), { recursive: true });
  writeFileSync(join(root, '.ours-fleet', 'onboarding-tour.json'), '{"state":"weird"}');
  expect(() => onboardingTour(true)).toThrow(/Unreadable/);
});

const bind = (workspaceId: string) => {
  mkdirSync(join(root, '.ours-fleet', 'workspace'), { recursive: true });
  writeFileSync(join(root, '.ours-fleet', 'workspace', 'binding.json'),
    JSON.stringify({ workspaceId, hostWorkspaceId: 'h'.repeat(43), appOrigin: 'https://app.example.com' }));
};

it('an interrupted first-time setup still reads as a fresh account, never as existing', async () => {
  const { beginOnboardingSetup } = await import('../src/application/onboarding-tour.js');
  beginOnboardingSetup();
  // Setup did not finish: no tour yet.
  expect(onboardingTour(false)).toEqual({ state: 'none' });
  // Setup completed (by a retry), but the stamp was lost: still active, not completed as existing.
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'none' });
});

it('a record for another account\'s workspace never suppresses the new account\'s tour', () => {
  bind('a'.repeat(43));
  startOnboardingTour();
  updateOnboardingTour({ state: 'completed' });
  expect(onboardingTour(true)).toMatchObject({ state: 'completed', workspace: 'a'.repeat(43) });
  bind('b'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', reason: 'relinked', workspace: 'b'.repeat(43) });
  expect(updateOnboardingTour({ checkpoint: 'language' }).workspace).toBe('b'.repeat(43));
  // Back to the first account: its tour is still completed (relinking never resets a terminal state), and B's progress
  // is kept for B.
  bind('a'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'completed', workspace: 'a'.repeat(43) });
  bind('b'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'language', workspace: 'b'.repeat(43) });
});

it('a one-record file from before is read as its workspace\'s record and kept when another account is added', () => {
  bind('a'.repeat(43));
  mkdirSync(join(root, '.ours-fleet'), { recursive: true });
  writeFileSync(join(root, '.ours-fleet', 'onboarding-tour.json'), JSON.stringify({
    state: 'skipped', checkpoint: 'assistant', workspace: 'a'.repeat(43), updatedAt: '2026-12-13T10:00:00.000Z' }));
  // A rev 3 record: its ending stays exactly as it was; its old step reads as this flow's language step.
  expect(onboardingTour(true)).toMatchObject({ state: 'skipped', checkpoint: 'language' });
  bind('b'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', reason: 'relinked' });
  bind('a'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'skipped', checkpoint: 'language' });
});

it('a record from the earlier tour never reopens an ended tour, and an active one keeps its progress past the language', () => {
  bind('a'.repeat(43));
  mkdirSync(join(root, '.ours-fleet'), { recursive: true });
  const row = (workspace: string, state: string, checkpoint: string) =>
    ({ state, checkpoint, language: 'Deutsch', workspace, updatedAt: '2026-12-13T10:00:00.000Z' });
  writeFileSync(join(root, '.ours-fleet', 'onboarding-tour.json'), JSON.stringify({ version: 2, records: {
    ['a'.repeat(43)]: row('a'.repeat(43), 'completed', 'telegram'),
    ['b'.repeat(43)]: row('b'.repeat(43), 'active', 'mission'),
    ['c'.repeat(43)]: row('c'.repeat(43), 'active', 'none'),
    ['d'.repeat(43)]: row('d'.repeat(43), 'active', 'feed'),
  } }));
  // Ended stays ended (a same-named rev 3 step is never read as rev 4 progress).
  expect(onboardingTour(true)).toMatchObject({ state: 'completed', language: 'Deutsch' });
  expect(() => updateOnboardingTour({ checkpoint: 'feed' })).toThrow(/already completed/);
  // Active past the language: resumes at the brain panel with its language; not started: from the beginning.
  bind('b'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'language', language: 'Deutsch' });
  bind('c'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'none' });
  // rev 3's "feed" is not rev 4's feed topic (no kickoff happened): it reads as the language step too.
  bind('d'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'language' });
  // Once written in this flow, a checkpoint is this flow's own and moves forward from there.
  expect(updateOnboardingTour({ checkpoint: 'feed' })).toMatchObject({ checkpoint: 'feed', flow: 2 });
  expect(onboardingTour(true)).toMatchObject({ state: 'active', checkpoint: 'feed' });
});

it('an ending captured for one workspace is refused in another and kept for its own', () => {
  bind('a'.repeat(43));
  startOnboardingTour();
  bind('b'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', workspace: 'b'.repeat(43) });
  // A's late "completed" arrives while B is bound: refused, B stays active.
  expect(() => updateOnboardingTour({ state: 'completed', workspace: 'a'.repeat(43) })).toThrow(expect.objectContaining({ code: 'conflict' }));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', workspace: 'b'.repeat(43) });
  // Back in A, the same ending is written to A.
  bind('a'.repeat(43));
  expect(updateOnboardingTour({ state: 'completed', workspace: 'a'.repeat(43) })).toMatchObject({ state: 'completed', workspace: 'a'.repeat(43) });
  bind('b'.repeat(43));
  expect(onboardingTour(true)).toMatchObject({ state: 'active', workspace: 'b'.repeat(43) });
});
