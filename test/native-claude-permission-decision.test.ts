/**
 * One decision per held native Claude request: the first written (App or terminal pane) stands, the App may answer only
 * a request the plugin currently holds for it, and a decision file outlives its request only until the report drops it.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { NativeClaudeConversation, claimClaudeDecision, claudeDecisionLine, claudeDecisionPath, readClaudeDecision, unreportedClaudeDecisions, validPermissionReport } from '../src/application/native-claude-conversation.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'claude-decision-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

const SESSION = '11111111-1111-4111-8111-111111111111';
const state = (permissions: object[], extra: object = {}) => ({ transcriptPath: `/x/${SESSION}.jsonl`, lastMessageId: null, status: 'waiting',
  correlations: {}, finished: [], ready: false, at: Date.now(), observesPermissions: true, answersPermissions: true, permissions, permissionOutcomes: [], ...extra });
const report = (permissions: object[], extra: object = {}) => writeFileSync(join(directory, 'state.json'), JSON.stringify(state(permissions, extra)));
const bridge = () => new NativeClaudeConversation(directory, SESSION, () => {}, join(directory, 'projects'));
const held = { toolUseId: 'toolu_1', tool: 'Write', title: 'Claude wants to use Write: /w/a', at: 1, answerable: true };

it('the first decision stands; later ones (any source) are refused', () => {
  expect(claimClaudeDecision(directory, { toolUseId: 'toolu_1', decision: 'deny', by: 'terminal' })).toBe(true);
  expect(claimClaudeDecision(directory, { toolUseId: 'toolu_1', decision: 'allow', by: 'app' })).toBe(false);
  expect(readClaudeDecision(directory, 'toolu_1')).toMatchObject({ toolUseId: 'toolu_1', decision: 'deny', by: 'terminal' });
  expect(readdirSync(directory).filter(name => name.endsWith('.tmp'))).toEqual([]);
  expect(() => claimClaudeDecision(directory, { toolUseId: '../x', decision: 'allow', by: 'app' })).toThrow();
});

it('the App decides only a request the plugin holds for it now, once', async () => {
  report([held, { ...held, toolUseId: 'toolu_2', answerable: undefined }]);
  await expect(bridge().decide('toolu_2', 'allow')).rejects.toMatchObject({ code: 'stale_state' });
  await expect(bridge().decide('toolu_9', 'allow')).rejects.toMatchObject({ code: 'stale_state' });
  await bridge().decide('toolu_1', 'allow');
  expect(readClaudeDecision(directory, 'toolu_1')).toMatchObject({ decision: 'allow', by: 'app' });
  await expect(bridge().decide('toolu_1', 'deny')).rejects.toMatchObject({ code: 'stale_state' });
  // A plugin that stopped refreshing holds nothing.
  for (const name of readdirSync(directory)) if (name.startsWith('decision-')) rmSync(join(directory, name));
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ ...state([held]), at: Date.now() - 60_000 }));
  await expect(bridge().decide('toolu_1', 'allow')).rejects.toMatchObject({ code: 'stale_state' });
});

it('a decision file is dropped once the plugin no longer reports its request', async () => {
  report([held]);
  await bridge().decide('toolu_1', 'deny');
  await bridge().pulse(state([held]) as any);
  expect(readClaudeDecision(directory, 'toolu_1')).toBeDefined();
  await bridge().pulse(state([]) as any);
  expect(readdirSync(directory).some(name => name.startsWith('decision-'))).toBe(false);
  expect(existsSync(join(directory, 'state.json'))).toBe(true);
});

it('validates the answerable report: answerable needs the plugin capability, outcomes name who decided', () => {
  expect(validPermissionReport(state([held]) as any)).toBe(true);
  expect(validPermissionReport(state([held], { answersPermissions: undefined }) as any)).toBe(false);
  expect(validPermissionReport(state([], { permissionOutcomes: [{ toolUseId: 'toolu_1', outcome: 'denied', decidedBy: 'app' }] }) as any)).toBe(true);
  expect(validPermissionReport(state([], { permissionOutcomes: [{ toolUseId: 'toolu_1', outcome: 'denied', decidedBy: 'someone' }] }) as any)).toBe(false);
  expect(validPermissionReport(state([{ ...held, answerable: 'yes' }]) as any)).toBe(false);
});

it('the session watcher reports each request\'s first-wins winner exactly once, read back through that request\'s own path', () => {
  const reported = new Set<string>();
  expect(unreportedClaudeDecisions(directory, reported)).toEqual([]);
  // The App answers one request; a later pane choice for it is refused by the file, so the App's row is the winner.
  expect(claimClaudeDecision(directory, { toolUseId: 'toolu_a', decision: 'allow', by: 'app' })).toBe(true);
  expect(claimClaudeDecision(directory, { toolUseId: 'toolu_a', decision: 'deny', by: 'terminal' })).toBe(false);
  const first = unreportedClaudeDecisions(directory, reported);
  expect(first).toEqual([expect.objectContaining({ toolUseId: 'toolu_a', decision: 'allow', by: 'app' })]);
  expect(first.map(claudeDecisionLine)).toEqual(['decided ' + JSON.stringify({ toolUseId: 'toolu_a', decision: 'allow', by: 'app' })]);
  // Reported once: a rescan does not repeat it; a new request's winner is reported on its own.
  expect(unreportedClaudeDecisions(directory, reported)).toEqual([]);
  claimClaudeDecision(directory, { toolUseId: 'toolu_b', decision: 'native', by: 'ended' });
  expect(unreportedClaudeDecisions(directory, reported).map(row => [row.toolUseId, row.decision, row.by])).toEqual([['toolu_b', 'native', 'ended']]);
  // Never reported: a file whose name is not its request's own path, an invalid decision, unreadable content.
  const forged = claudeDecisionPath(directory, 'toolu_c').replace(/[0-9a-f]{64}/, 'f'.repeat(64));
  writeFileSync(forged, JSON.stringify({ toolUseId: 'toolu_a', decision: 'deny', by: 'app', at: 1 }));
  writeFileSync(claudeDecisionPath(directory, 'toolu_d'), JSON.stringify({ toolUseId: 'toolu_d', decision: 'maybe', by: 'app', at: 1 }));
  writeFileSync(claudeDecisionPath(directory, 'toolu_e'), '{"toolUseId":');
  expect(unreportedClaudeDecisions(directory, reported)).toEqual([]);
  // A missing directory reports nothing rather than failing the watcher.
  expect(unreportedClaudeDecisions(join(directory, 'gone'), new Set())).toEqual([]);
});
