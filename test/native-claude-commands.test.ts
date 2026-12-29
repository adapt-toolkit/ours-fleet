/**
 * A native Claude session's own settings (shown read-only) and its slash commands run from the App through the session
 * plugin's `$.command.run`: only listed, App-runnable commands; handed to the plugin once; the outcome is the plugin's
 * report, never the acceptance (LC #1235, Designer contract 2c).
 */
import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  NativeClaudeConversation, RUN_HANDOFF_MS, claudeCommandReport, claudeRemoteCommands, validCommandReport,
} from '../src/application/native-claude-conversation.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'claude-commands-')); });
afterEach(() => { vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });

const SESSION = '11111111-1111-4111-8111-111111111111';
const COMMANDS = [
  { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
  { name: 'model', description: 'Set the model', source: 'builtin' },
  { name: 'effort', description: 'Set effort', source: 'builtin' },
  { name: 'permissions', description: 'Manage permissions', source: 'builtin' },
  { name: 'plan', description: 'Plan mode', source: 'builtin' },
  { name: 'deploy-notes', description: 'Write deploy notes', source: 'user' },
  { name: 'ours-status', description: 'Ours', source: 'plugin', plugin: 'ours-fleet-native' },
  { name: 'lint:fix', description: 'Fix lint', source: 'plugin', plugin: 'tools' },
];
const state = (extra: object = {}) => ({ transcriptPath: `/x/${SESSION}.jsonl`, lastMessageId: null, status: 'idle',
  correlations: {}, finished: [], ready: true, at: Date.now(), commandSupport: true, commands: COMMANDS, commandResults: [],
  settings: { model: 'claude-opus-5-5', mode: 'acceptEdits', effort: 'high' }, ...extra });
const report = (extra: object = {}) => writeFileSync(join(directory, 'state.json'), JSON.stringify(state(extra)));
const bridge = () => new NativeClaudeConversation(directory, SESSION, () => {}, join(directory, 'projects'));

it('lists only App-runnable commands: /model and /effort marked as also saving the default; never panel or mode commands, nor Ours\' own', () => {
  expect(claudeRemoteCommands(COMMANDS).map(c => [c.name, c.scope])).toEqual([['compact', undefined], ['model', 'session_and_default'],
    ['effort', 'session_and_default'], ['deploy-notes', undefined], ['lint:fix', undefined]]);
});

it('reports the session\'s settings and runnable commands, read-only', async () => {
  report();
  const read = await bridge().read();
  expect(read.settings).toEqual({ model: 'claude-opus-5-5', mode: 'acceptEdits', effort: 'high' });
  expect(read.commands?.map(c => c.name)).toEqual(['compact', 'model', 'effort', 'deploy-notes', 'lint:fix']);
  expect(read.commandRuns).toEqual([]);
});

it('hands one run to the plugin once and settles it only from the plugin\'s report', async () => {
  report();
  expect(await bridge().runCommand('run-compact-1', 'compact', ' focus on tests ')).toMatchObject({ state: 'waiting', args: 'focus on tests' });
  // Idempotent per id; a different command under the same id is refused.
  expect(await bridge().runCommand('run-compact-1', 'compact', 'focus on tests')).toMatchObject({ state: 'waiting' });
  await expect(bridge().runCommand('run-compact-1', 'deploy-notes')).rejects.toMatchObject({ code: 'idempotency_conflict' });
  expect((await bridge().pulse(state() as any) as any).run).toEqual({ id: 'run-compact-1', command: 'compact', args: 'focus on tests' });
  expect((await bridge().pulse(state() as any) as any).run).toBeUndefined();
  expect((await bridge().read()).commandRuns).toMatchObject([{ runId: 'run-compact-1', state: 'running' }]);
  await bridge().pulse(state({ commandResults: [{ id: 'run-compact-1', state: 'done', text: 'Compacted.' }] }) as any);
  // A later report without it keeps the recorded outcome.
  await bridge().pulse(state() as any);
  expect((await bridge().read()).commandRuns).toMatchObject([{ runId: 'run-compact-1', state: 'done', text: 'Compacted.' }]);
});

it('refuses unlisted and terminal-only commands, /model or /effort without a value, and stale or old plugins, with nothing written', async () => {
  report();
  for (const name of ['permissions', 'plan', 'ours-status', 'unknown'])
    await expect(bridge().runCommand(`run-${name}-1`, name)).rejects.toMatchObject({ code: 'capability_unavailable', message: `/${name} works only in the terminal.` });
  for (const name of ['model', 'effort'])
    await expect(bridge().runCommand(`run-${name}-1`, name, '  ')).rejects.toMatchObject({ code: 'invalid_request', message: `Add a value to /${name} here. Its picker works only in the terminal.` });
  report({ commandSupport: undefined });
  await expect(bridge().runCommand('run-compact-2', 'compact')).rejects.toMatchObject({ code: 'capability_unavailable' });
  report({ at: Date.now() - 60_000 });
  await expect(bridge().runCommand('run-compact-3', 'compact')).rejects.toMatchObject({ code: 'capability_unavailable' });
  report();
  expect((await bridge().read()).commandRuns).toEqual([]);
  // With a value, on the person's explicit action: run like any other command.
  expect(await bridge().runCommand('run-model-2', 'model', 'sonnet')).toMatchObject({ command: 'model', args: 'sonnet', state: 'waiting', before: 'claude-opus-5-5' });
  expect((await bridge().runCommand('run-compact-9', 'compact')).before).toBeUndefined();
});

it('a run the plugin never takes expires instead of running late', async () => {
  report();
  await bridge().runCommand('run-compact-4', 'compact');
  vi.useFakeTimers({ now: Date.now() + RUN_HANDOFF_MS + 1_000, toFake: ['Date'] });
  expect((await bridge().pulse(state({ at: Date.now() }) as any) as any).run).toBeUndefined();
  report({ at: Date.now() });
  expect((await bridge().read()).commandRuns).toMatchObject([{ runId: 'run-compact-4', state: 'expired' }]);
});

it('a /model run carries the plugin\'s readback: the model right after it and what the settings file holds', async () => {
  report();
  await bridge().runCommand('run-model-7', 'model', 'sonnet');
  await bridge().pulse(state() as any);
  await bridge().pulse(state({ commandResults: [{ id: 'run-model-7', state: 'done', after: 'claude-sonnet-5-5',
    saved: { state: 'confirmed', source: 'user', key: 'model' } }] }) as any);
  expect((await bridge().read()).commandRuns).toMatchObject([{ runId: 'run-model-7', state: 'done', after: 'claude-sonnet-5-5',
    saved: { state: 'confirmed', source: 'user', key: 'model' } }]);
  // A readback that claims more than it read is not a report at all.
  expect(validCommandReport({ commandResults: [{ id: 'run-1-xxxx', state: 'done', saved: { state: 'confirmed' } }] } as any)).toBe(false);
  expect(validCommandReport({ commandResults: [{ id: 'run-1-xxxx', state: 'done', saved: { state: 'unchanged', source: 'user', key: 'model' } }] } as any)).toBe(false);
  expect(validCommandReport({ commandResults: [{ id: 'run-1-xxxx', state: 'failed', after: 'x' }] } as any)).toBe(false);
});

it('a malformed listed command is left out alone: the settings, the other commands and runs still show, and it is counted', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    // One odd user or MCP command once blanked the model, effort and mode and every command (Owner #1442).
    report({ commands: [...COMMANDS, { name: 'bad name', description: 'x', source: 'mcp' }, { name: 'tidy', description: 'x', source: 'plugin', plugin: '' }] });
    const read = await bridge().read();
    expect(read.settings).toEqual({ model: 'claude-opus-5-5', mode: 'acceptEdits', effort: 'high' });
    expect(read.commands?.map(c => c.name)).toEqual(['compact', 'model', 'effort', 'deploy-notes', 'lint:fix']);
    expect(read.commandsOmitted).toBe(2);
    expect(await bridge().runCommand('run-compact-5', 'compact')).toMatchObject({ state: 'waiting' });
    await expect(bridge().runCommand('run-tidy-5', 'tidy')).rejects.toMatchObject({ code: 'capability_unavailable' });
    // Named once for diagnosis, however often the session is read.
    await bridge().read();
    expect(errors.mock.calls.filter(([line]) => String(line).includes('left out as malformed'))).toHaveLength(1);
    expect(String(errors.mock.calls.find(([line]) => String(line).includes('left out'))?.[0])).toContain('"bad name", "tidy"');
  } finally { errors.mockRestore(); }
});

it('malformed settings are left out alone: the commands still show; a well-formed report omits nothing', async () => {
  report({ settings: { model: '', mode: 'default' } });
  const read = await bridge().read();
  expect(read.settings).toBeUndefined();
  expect(read.commands?.map(c => c.name)).toEqual(['compact', 'model', 'effort', 'deploy-notes', 'lint:fix']);
  report();
  expect((await bridge().read()).commandsOmitted).toBeUndefined();
  expect(claudeCommandReport({ settings: { model: 'm' }, commandSupport: true, commands: [], commandResults: [{ id: 'run-1-xxxx', state: 'applied' as never }] }))
    .toEqual({ settings: { model: 'm' }, commands: [], omittedNames: [], runs: false });
});

it('validates the plugin report', () => {
  expect(validCommandReport({})).toBe(true);
  expect(validCommandReport(state() as any)).toBe(true);
  expect(validCommandReport({ settings: { model: '' } })).toBe(false);
  expect(validCommandReport({ commands: [{ name: 'bad name', description: '', source: 'user' }] })).toBe(false);
  expect(validCommandReport({ commandResults: [{ id: 'run-1-xxxx', state: 'applied' as never }] })).toBe(false);
});

it('the conversation shows the reported settings read-only and the runnable commands as native ones', async () => {
  const { NativeConversation } = await import('../src/application/native-conversation.js');
  const previous = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = directory;
  const runs: Array<[string, string, string | undefined]> = [];
  const c = new NativeConversation({ id: 'session-abc', cid: agentId('session-abc') + '@' + 'f'.repeat(64), harness: 'claude', directory, connected: () => true,
    native: { submit: async () => {},
      read: async () => ({ status: 'idle', messages: [], queued: [], finished: [], settings: { model: 'claude-opus-5-5', mode: 'default', effort: 'high' },
        commands: [{ name: 'compact', description: 'Compact the conversation', source: 'builtin' }], commandRuns: [], commandsOmitted: 2 }),
      runCommand: async (runId, command, args) => { runs.push([runId, command, args]); return { runId, command, state: 'waiting', at: 1 }; } } });
  try {
    const { snapshot } = await c.conversationPage({ limit: 10 });
    expect(snapshot.nativeSettings).toEqual({ model: { value: 'claude-opus-5-5' }, effort: { value: 'high', observed: true }, mode: { value: 'default' } });
    expect(snapshot.commands).toEqual([{ name: 'compact', description: { type: 'text', text: 'Compact the conversation', bytes: 24 }, native: true, source: 'builtin' }]);
    expect(snapshot.nativeCommandsOmitted).toBe(2);
    await expect(c.runNativeCommand({ commandId: 'run-c-0001', sessionGeneration: 'other', command: 'compact' })).rejects.toMatchObject({ code: 'stale_state' });
    expect(await c.runNativeCommand({ commandId: 'run-c-0001', sessionGeneration: snapshot.sessionGeneration, command: 'compact', args: 'x' })).toMatchObject({ state: 'waiting' });
    expect(runs).toEqual([['run-c-0001', 'compact', 'x']]);
    expect(c.conversationSnapshot().nativeCommandRuns).toMatchObject([{ runId: 'run-c-0001', state: 'waiting' }]);
  } finally {
    c.close();
    if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
  }
});

it('checks authority inside the command lock before writing a Claude request',async()=>{
  const {FleetError}=await import('../src/application/errors.js');
  report();
  const guard=()=>{throw new FleetError('forbidden','revoked')};
  await expect(bridge().runCommand('run-compact-1','compact','',guard)).rejects.toMatchObject({code:'forbidden'});
  expect((await bridge().read()).commandRuns).toEqual([]);
  expect((await bridge().pulse(state() as any) as any).run).toBeUndefined();
});
