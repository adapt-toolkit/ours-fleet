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
  expect(updateOnboardingTour({ checkpoint: 'native-session' }).checkpoint).toBe('native-session');
  expect(updateOnboardingTour({ state: 'completed' }).state).toBe('completed');
  expect(() => updateOnboardingTour({ state: 'skipped' })).toThrow(/already completed/);
});

it('refuses an unreadable record instead of restarting the tour', () => {
  mkdirSync(join(root, '.ours-fleet'), { recursive: true });
  writeFileSync(join(root, '.ours-fleet', 'onboarding-tour.json'), '{"state":"weird"}');
  expect(() => onboardingTour(true)).toThrow(/Unreadable/);
});
