/** The guided tour's record: existing accounts are never sent through it; fresh ones start when setup completes. */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { applyTourTransition, onboardingTour, readOnboardingTour, reservedTourTransition, reserveTourTransition, startOnboardingTour, updateOnboardingTour } from '../src/application/onboarding-tour.js';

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

it('a tour message is reserved in its workspace before it is sent: resumed by id from any device, never admitted twice, applied once', () => {
  startOnboardingTour();
  updateOnboardingTour({ checkpoint: 'brain' });
  const kickoff = { workspace: 'local', commandId: 'tour-kickoff-1', kind: 'kickoff', text: '[Ours onboarding tour · Deutsch]', language: 'Deutsch' };
  // Captured for another workspace: refused, nothing reserved.
  expect(() => reserveTourTransition({ ...kickoff, workspace: 'other' })).toThrow(/another workspace/);
  expect(() => reserveTourTransition({ ...kickoff, workspace: undefined })).toThrow(/another workspace/);
  const first = reserveTourTransition(kickoff);
  expect('transition' in first && first.transition).toMatchObject({ commandId: 'tour-kickoff-1', kind: 'kickoff', language: 'Deutsch' });
  expect(readOnboardingTour()).toMatchObject({ checkpoint: 'brain', transition: { commandId: 'tour-kickoff-1' } });
  // Another device (its send was not confirmed): the same id resumes the stored text; a new kickoff is refused.
  const resumed = reserveTourTransition({ ...kickoff, text: 'different' });
  expect('transition' in resumed && resumed.transition.text).toBe('[Ours onboarding tour · Deutsch]');
  expect(() => reserveTourTransition({ ...kickoff, commandId: 'tour-kickoff-2' })).toThrow(/being sent/);
  // Admitted: applied once; a late retry of the same id changes nothing.
  expect(applyTourTransition('tour-kickoff-1')).toMatchObject({ checkpoint: 'kickoff', language: 'Deutsch', lastCommandId: 'tour-kickoff-1' });
  expect(readOnboardingTour()?.transition).toBeUndefined();
  expect(reserveTourTransition(kickoff)).toMatchObject({ applied: true });
  expect(applyTourTransition('tour-kickoff-1').checkpoint).toBe('kickoff');
  expect(() => reserveTourTransition({ ...kickoff, commandId: 'tour-kickoff-3' })).toThrow(/already started/);
  // Choices: only for the current topic; Show me is underway; Skip finishes the topic.
  const choice = (commandId: string, value: string, topic: number) => ({ workspace: 'local', commandId, kind: 'choice', text: value, choice: value, topic });
  expect(() => reserveTourTransition(choice('choice-0001', 'skip', 1))).toThrow(/moved on/);
  expect(() => reserveTourTransition(choice('choice-0000', 'next', 0))).toThrow(/not underway yet/);
  reserveTourTransition(choice('choice-0001', 'show', 0));
  expect(applyTourTransition('choice-0001')).toMatchObject({ checkpoint: 'kickoff', underway: 0 });
  // A second device still showing the chips: its Show me / Let me try / Skip for the topic underway is refused.
  for (const value of ['show', 'try', 'skip'])
    expect(() => reserveTourTransition(choice(`choice-dup-${value}`, value, 0))).toThrow(/already underway/);
  reserveTourTransition(choice('choice-0002', 'next', 0));
  expect(applyTourTransition('choice-0002')).toMatchObject({ checkpoint: 'feed' });
  expect(readOnboardingTour()?.underway).toBeUndefined();
  // An ending drops a reserved message; its late retry or apply never revives the tour.
  reserveTourTransition(choice('choice-0003', 'skip', 1));
  expect(updateOnboardingTour({ state: 'completed' })).toMatchObject({ state: 'completed' });
  expect(readOnboardingTour()?.transition).toBeUndefined();
  expect(applyTourTransition('choice-0003')).toMatchObject({ state: 'completed', checkpoint: 'feed' });
  expect(() => reserveTourTransition(choice('choice-0003', 'skip', 1))).toThrow(/already completed/);
  expect(() => updateOnboardingTour({ checkpoint: 'missions' })).toThrow(/already completed/);
  // Restart clears it all.
  expect(updateOnboardingTour({ state: 'restart' })).toMatchObject({ state: 'active', checkpoint: 'none' });
  expect(readOnboardingTour()).not.toHaveProperty('underway');
});

it('the last topic completes the tour, and a brain change waiting for its restart is kept until cleared', () => {
  startOnboardingTour();
  const brain = { harness: 'codex', model: 'gpt-6.1-sol', effort: 'high', session: 'acp' };
  // Prepared with its one action id (no mark before it), then saved with the same id by its owner.
  expect(updateOnboardingTour({ brainApply: { action: 'restart_resume', brain, phase: 'saving', actionId: 'brain-action-1', extra: 1 }, brainApplyOwner: null }).brainApply)
    .toEqual({ action: 'restart_resume', brain, phase: 'saving', actionId: 'brain-action-1' });
  const saved = { action: 'restart_resume', brain, phase: 'saved', actionId: 'brain-action-1' };
  updateOnboardingTour({ brainApply: saved, brainApplyOwner: 'brain-action-1' });
  expect(readOnboardingTour()?.brainApply).toEqual(saved);
  for (const bad of ['restart_resume', { action: 'reboot', brain, phase: 'saving' }, { action: 'start', phase: 'saving' },
    { action: 'start', brain: { model: 'x', effort: '' }, phase: 'saving' }, { action: 'start', brain }, { action: 'start', brain, phase: 'saved' },
    { action: 'start', brain, phase: 'saving', actionId: 'bad id!' }])
    expect(() => updateOnboardingTour({ brainApply: bad, brainApplyOwner: 'brain-action-1' })).toThrow(/Unknown brain action/);
  // Every write or clear names the mark it replaces.
  for (const owner of [undefined, 'bad id!', 7])
    expect(() => updateOnboardingTour({ brainApply: null, brainApplyOwner: owner })).toThrow(/Name the brain change/);
  expect(updateOnboardingTour({ checkpoint: 'brain', brainApply: null, brainApplyOwner: 'brain-action-1' }).brainApply).toBeUndefined();
  expect(readOnboardingTour()).not.toHaveProperty('brainApply');
  // After Skip the mark alone can still be written and cleared (a change already running keeps its outcome); nothing
  // else reopens or moves the ended tour.
  updateOnboardingTour({ state: 'skipped' });
  expect(updateOnboardingTour({ brainApply: saved, brainApplyOwner: null }).brainApply).toEqual(saved);
  expect(() => updateOnboardingTour({ brainApply: null, brainApplyOwner: 'brain-action-1', checkpoint: 'kickoff' })).toThrow(/already skipped/);
  expect(updateOnboardingTour({ brainApply: null, brainApplyOwner: 'brain-action-1' })).toMatchObject({ state: 'skipped' });
  expect(readOnboardingTour()).not.toHaveProperty('brainApply');
  updateOnboardingTour({ state: 'restart' });
  updateOnboardingTour({ checkpoint: 'colleagues' });
  reserveTourTransition({ workspace: 'local', commandId: 'choice-last', kind: 'choice', text: 'Skip Telegram', choice: 'skip', topic: 4 });
  expect(applyTourTransition('choice-last')).toMatchObject({ state: 'completed' });
});

it('the brain-change mark has one owner at a time: a stale finalizer or phase update never replaces or erases a newer change', () => {
  startOnboardingTour();
  const brain = (effort: string) => ({ harness: 'codex', model: 'gpt-6.1-sol', effort, session: 'acp' });
  const mark = (actionId: string, phase: 'saving' | 'saved', effort = 'high') => ({ action: 'restart_resume', brain: brain(effort), phase, actionId });
  // Device A prepares and saves X; device B, having read X, replaces it with Y.
  updateOnboardingTour({ brainApply: mark('change-x-0001', 'saving'), brainApplyOwner: null });
  updateOnboardingTour({ brainApply: mark('change-x-0001', 'saved'), brainApplyOwner: 'change-x-0001' });
  updateOnboardingTour({ brainApply: mark('change-y-0002', 'saving', 'low'), brainApplyOwner: 'change-x-0001' });
  // A's late finalizer (it read X before Y existed) and its stale phase update are refused; Y survives both.
  expect(() => updateOnboardingTour({ brainApply: null, brainApplyOwner: 'change-x-0001' })).toThrow(/changed on another device/);
  expect(() => updateOnboardingTour({ brainApply: mark('change-x-0001', 'saved'), brainApplyOwner: 'change-x-0001' })).toThrow(/changed on another device/);
  // A device that believes there is no mark cannot install over Y either.
  expect(() => updateOnboardingTour({ brainApply: mark('change-z-0003', 'saving'), brainApplyOwner: null })).toThrow(/changed on another device/);
  expect(readOnboardingTour()?.brainApply).toEqual(mark('change-y-0002', 'saving', 'low'));
  // Y's owner retires it.
  expect(updateOnboardingTour({ brainApply: null, brainApplyOwner: 'change-y-0002' }).brainApply).toBeUndefined();
});

it('a reserved message stays fenced to its workspace: not sent once another is bound, applied only to its own record', () => {
  bind('a'.repeat(43));
  startOnboardingTour();
  updateOnboardingTour({ checkpoint: 'brain' });
  const a = 'a'.repeat(43);
  reserveTourTransition({ workspace: a, commandId: 'tour-kickoff-ws', kind: 'kickoff', text: 'k', language: 'English' });
  expect(reservedTourTransition('tour-kickoff-ws', a)).toMatchObject({ commandId: 'tour-kickoff-ws' });
  bind('b'.repeat(43));
  startOnboardingTour();
  expect(reservedTourTransition('tour-kickoff-ws', a)).toBeUndefined();
  expect(applyTourTransition('tour-kickoff-ws', a)).toMatchObject({ workspace: a, checkpoint: 'kickoff' });
  expect(readOnboardingTour()).toMatchObject({ workspace: 'b'.repeat(43), checkpoint: 'none' });
  expect(readOnboardingTour(a)).toMatchObject({ checkpoint: 'kickoff', lastCommandId: 'tour-kickoff-ws' });
});

