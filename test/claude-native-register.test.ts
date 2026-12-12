import { expect, it } from 'vitest';
// @ts-expect-error plain ESM plugin module without types
import { register } from '../contrib/claude-native/hooks/register.js';

/** Drives the plugin's session.start handler with a fake plugin context and records whether it starts the watcher. */
async function sessionStart(event: { isInteractive: boolean; surface?: string | null }, entrypoint?: string, envFails = false, nested: string[] = [], extra: Record<string, string> = {}) {
  const handlers: Record<string, Function> = {};
  register((name: string, handler: Function) => { handlers[name] = handler; });
  const spawned: string[][] = [];
  const $ = {
    env: { get: async (name: string) => { if (envFails) throw Error('no env api'); return name === 'CLAUDE_CODE_ENTRYPOINT' ? entrypoint : nested.includes(name) ? '1' : extra[name]; } },
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [] },
    process: {
      run: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
      spawn: ({ argv }: { argv: string[] }) => { spawned.push(argv); return (async function* () {})(); },
    },
    ui: { log: () => {} },
    prompt: { submit: async () => ({}) },
  };
  await handlers['session.start']($, event, async () => 'started');
  await new Promise(resolve => setTimeout(resolve, 0));
  return spawned.filter(argv => argv.includes('claude-watch'));
}

it('starts the Fleet watcher in the terminal REPL and the Claude desktop app, not in other or nested non-interactive runs', async () => {
  expect(await sessionStart({ isInteractive: true, surface: 'repl' })).toHaveLength(1);
  // Claude desktop: a long-lived stream-json session that reports isInteractive false.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop')).toHaveLength(1);
  // A one-shot `claude -p` started from a desktop session's commands inherits the entrypoint, but also its markers.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', false, ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'])).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', false, ['CLAUDECODE'])).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', false, ['CLAUDE_CODE_CHILD_SESSION'])).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts')).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'cli')).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null })).toHaveLength(0);
  // A host without the env API keeps the previous interactive-only behaviour.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', true)).toHaveLength(0);
});

it('admits only the exact runtime Fleet hosts for an App resume, never other SDK or nested runs', async () => {
  const hosted = { OURS_FLEET_HOSTED_SESSION: 'session-1', OURS_NATIVE_ACTIVATION: '3f1f8a52-4c1d-4c55-9a3e-6c9f2f7b8a10' };
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts', false, [], hosted)).toHaveLength(1);
  // Marked for another session (a nested run inherited the marker), or without Fleet's activation.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts', false, [], { ...hosted, OURS_FLEET_HOSTED_SESSION: 'session-2' })).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts', false, [], { OURS_FLEET_HOSTED_SESSION: 'session-1' })).toHaveLength(0);
  // Started from a command inside a Claude session.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts', false, ['CLAUDECODE'], hosted)).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts', false, ['CLAUDE_CODE_CHILD_SESSION'], hosted)).toHaveLength(0);
  // No env API: unchanged interactive-only behaviour.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts', true, [], hosted)).toHaveLength(0);
});

it('reports the exact tool approvals Claude asks the person, without changing them, and how each ask left', async () => {
  const handlers: Record<string, Function> = {};
  register((name: string, handler: Function) => { handlers[name] = handler; });
  const sent: any[] = [];
  const $ = {
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [{ uuid: 'm' }] },
    process: { run: async (_argv: string[], { stdin }: { stdin: string }) => { sent.push(JSON.parse(stdin)); return { exitCode: 0, stdout: '{}', stderr: '' }; } },
    ui: { log: () => {} },
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const last = () => sent.at(-1);
  const check = async (e: any, decision: string) => handlers['tool.check']($, e, async () => ({ decision, reason: 'r' }));
  // Verdicts pass through unchanged; only an ask put to the person, with an exact id, is reported.
  expect(await check({ tool: 'Write', input: { file_path: '/w/a', content: 'secret' }, tool_use_id: 'toolu_W', approver: 'person' }, 'ask')).toEqual({ decision: 'ask', reason: 'r' });
  expect(await check({ tool: 'Read', input: { file_path: '/w/b' }, tool_use_id: 'toolu_H', approver: 'host' }, 'ask')).toEqual({ decision: 'ask', reason: 'r' });
  expect(await check({ tool: 'Read', input: { file_path: '/w/c' }, tool_use_id: 'toolu_A', approver: 'person' }, 'allow')).toEqual({ decision: 'allow', reason: 'r' });
  expect(await check({ tool: 'Read', input: { file_path: '/w/d' }, approver: 'person' }, 'ask')).toEqual({ decision: 'ask', reason: 'r' });
  await check({ tool: 'Read', input: { file_path: '/w/e' }, tool_use_id: 'toolu_R', approver: 'person' }, 'ask');
  await settle();
  expect(last()).toMatchObject({ status: 'waiting', observesPermissions: true,
    permissions: [{ toolUseId: 'toolu_W', tool: 'Write', title: 'Claude wants to use Write: /w/a' }, { toolUseId: 'toolu_R', tool: 'Read', title: 'Claude wants to use Read: /w/e' }] });
  expect(JSON.stringify(sent)).not.toContain('secret');
  // Approved in the terminal: Claude runs the exact call.
  expect(await handlers['tool.run']($, { tool: 'Write', tool_use_id: 'toolu_W' }, async () => 'ran')).toBe('ran');
  // Refused in the terminal: the call is aborted and never settles.
  const aborted = new AbortController();
  const next = Object.assign(() => new Promise(() => {}), { signal: aborted.signal });
  void handlers['tool.call']($, { tool: 'Read', tool_use_id: 'toolu_R' }, next);
  aborted.abort();
  await settle();
  expect(last().permissions).toEqual([]);
  expect(last().status).not.toBe('waiting');
  expect(last().permissionOutcomes).toEqual(expect.arrayContaining([{ toolUseId: 'toolu_W', outcome: 'approved' }, { toolUseId: 'toolu_R', outcome: 'ended' }]));
  // A call that settles normally after its run keeps the approved outcome (reported once).
  const done = Object.assign(async () => ({ result: 'ok' }), { signal: new AbortController().signal });
  expect(await handlers['tool.call']($, { tool: 'Write', tool_use_id: 'toolu_W' }, done)).toEqual({ result: 'ok' });
  expect(last().permissionOutcomes.filter((o: any) => o.toolUseId === 'toolu_W')).toEqual([{ toolUseId: 'toolu_W', outcome: 'approved' }]);
});
