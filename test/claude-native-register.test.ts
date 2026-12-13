import { beforeEach, expect, it, vi } from 'vitest';

// The plugin keeps session state at module level (asks, held requests, outcomes), as one Claude session would. Each test
// loads a fresh copy so no test sees another test's requests.
let register: (on: (name: string, ...args: any[]) => void) => void;
beforeEach(async () => {
  vi.resetModules();
  // @ts-expect-error plain ESM plugin module without types
  ({ register } = await import('../contrib/claude-native/hooks/register.js'));
});
/** Records each handler; the plugin registers some with a matcher: on(name, matcher, hook). */
const collect = (handlers: Record<string, Function>) => (name: string, a: any, b?: any) => { handlers[name] = typeof a === 'function' ? a : b; };

/** Drives the plugin's session.start handler with a fake plugin context and records whether it starts the watcher. */
async function sessionStart(event: { isInteractive: boolean; surface?: string | null }, entrypoint?: string, envFails = false, nested: string[] = [], extra: Record<string, string> = {}) {
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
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

it('on the native path the permission check returns every verdict unchanged and shows nothing until Claude prompts', async () => {
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
  const sent: any[] = [];
  const $ = {
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [{ uuid: 'm' }] },
    process: { run: async (argv: string[], init: { stdin?: string } = {}) => {
      if (argv.includes('claude-bridge')) sent.push(JSON.parse(init.stdin!));
      return { exitCode: 0, stdout: '{}', stderr: '' };
    } },
    ui: { log: () => {} },
    state: { get: async () => ({ value: 'default', version: 1 }) },
  };
  const check = async (e: any, decision: string) => handlers['tool.check']($, e, async () => ({ decision, reason: 'r' }));
  expect(await check({ tool: 'Write', input: { file_path: '/w/a', content: 'secret' }, tool_use_id: 'toolu_W', approver: 'person' }, 'ask')).toEqual({ decision: 'ask', reason: 'r' });
  expect(await check({ tool: 'Read', input: { file_path: '/w/b' }, tool_use_id: 'toolu_H', approver: 'host' }, 'ask')).toEqual({ decision: 'ask', reason: 'r' });
  expect(await check({ tool: 'Read', input: { file_path: '/w/c' }, tool_use_id: 'toolu_A', approver: 'person' }, 'allow')).toEqual({ decision: 'allow', reason: 'r' });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sent.flatMap(r => r.permissions ?? [])).toEqual([]);
  expect(JSON.stringify(sent)).not.toContain('secret');
});

/** A plugin context whose Fleet waiter answers `wait` with the given decision row; records every Fleet call. */
function holding(decision: (argv: string[]) => object | undefined, placed = true, mode: { value: unknown } = { value: 'default' }) {
  const logs: string[] = [];
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
  const calls: string[][] = [], reports: any[] = [], panes: string[] = [], closed: string[] = [];
  const $ = {
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [{ uuid: 'm' }] },
    process: { run: async (argv: string[], init: { stdin?: string } = {}) => {
      calls.push(argv);
      if (argv.includes('claude-bridge')) { reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
      if (argv.includes('claude-permission-wait')) return { exitCode: 0, stdout: JSON.stringify(decision(argv) ?? {}) + '\n', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    } },
    ui: { log: (line: string) => { logs.push(line); }, open: async ({ id }: { id: string }) => { panes.push(id); return { isPlaced: placed }; }, close: async ({ id }: { id: string }) => { closed.push(id); } },
    // Each read of the clock moves it a minute on, so a fault's duration is visible without real waiting.
    clock: { now: async () => (now += 60_000) },
    // The session's permission mode as the engine serves it; a test may switch it.
    state: { get: async ({ plugin, key }: { plugin: string; key: string }) => {
      if (plugin !== 'engine' || key !== 'mode') throw Error('unexpected state read');
      if (mode.value instanceof Error) throw mode.value;
      return { value: mode.value, version: 1 };
    } },
  };
  let now = 0;
  const next = (decision: string, extra: Record<string, unknown> = {}, signal = new AbortController().signal) =>
    Object.assign(async () => ({ decision, reason: 'core', ...extra }), { signal, budget: { remainingMs: 10_000 } });
  // The exact-ID hold is the fallback for a call whose tool and arguments equal another call still pending: each check
  // here first records such a twin on the native path (unchanged verdict, nothing shown), then checks the call itself.
  const check = handlers['tool.check'];
  handlers['tool.check'] = async ($$: any, e: any, n: any) => {
    if (e?.tool_use_id && !String(e.tool_use_id).endsWith('-twin'))
      await check($$, { ...e, tool_use_id: e.tool_use_id + '-twin' }, Object.assign(async () => ({ decision: 'ask', reason: 'core' }), { signal: new AbortController().signal }));
    return check($$, e, n);
  };
  return { handlers, $, calls, reports, panes, closed, next, logs, mode };
}
const ask = (id: string, extra: Record<string, unknown> = {}) => ({ tool: 'Write', input: { file_path: '/w/' + id }, tool_use_id: id, approver: 'person', ...extra });
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

it('holds an ordinary ask for one decision: the App allows it once, and the outcome names the App', async () => {
  const h = holding(() => ({ toolUseId: 'toolu_1', decision: 'allow', by: 'app' }));
  const verdict = await h.handlers['tool.check'](h.$, ask('toolu_1'), h.next('ask'));
  expect(verdict).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  // While held it was reported answerable; the pane opened and was closed again.
  expect(h.reports.some(r => r.answersPermissions === true && r.permissions.some((p: any) => p.toolUseId === 'toolu_1' && p.answerable === true))).toBe(true);
  expect(h.panes).toEqual(['ours-approval-toolu_1']);
  expect(h.closed).toEqual(['ours-approval-toolu_1']);
  const wait = h.calls.find(argv => argv.includes('claude-permission-wait'))!;
  expect(wait.slice(-3)).toEqual(['toolu_1', '--timeout-ms', String(9 * 60_000)]);
  // Decided, not yet run: reported as decided by the App, no longer answerable.
  await tick();
  expect(h.reports.at(-1).permissions).toEqual([expect.objectContaining({ toolUseId: 'toolu_1', decided: 'app' })]);
  expect(h.reports.at(-1).permissions[0].answerable).toBeUndefined();
  expect(wait).toContain('session-1');
  await h.handlers['tool.run'](h.$, { tool: 'Write', tool_use_id: 'toolu_1' }, async () => 'ran');
  await tick();
  expect(h.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: 'toolu_1', outcome: 'approved', decidedBy: 'app' });
});

it('a deny from the terminal pane refuses the call and is reported as denied by the terminal', async () => {
  const h = holding(() => ({ toolUseId: 'toolu_2', decision: 'deny', by: 'terminal' }));
  expect(await h.handlers['tool.check'](h.$, ask('toolu_2'), h.next('ask'))).toEqual({ decision: 'deny', reason: 'Denied in the Ours approval pane' });
  await h.handlers['tool.call'](h.$, { tool: 'Write', tool_use_id: 'toolu_2' }, Object.assign(async () => ({ deny: 'Denied in the Ours approval pane' }), { signal: new AbortController().signal }));
  await tick();
  expect(h.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: 'toolu_2', outcome: 'denied', decidedBy: 'terminal' });
});

it('a deny is reported as denied by its decider whatever shape the engine gives the refused call', async () => {
  // N8 C2 (real Claude Code 2.1.341): the App's deny refused the call, but the plugin reported it 'ended', because the
  // engine's own permission denial did not come back as a hook-style `{ deny }`. The outcome now follows the decision
  // the hold applied and the call not having run (tool.run never fired), not the result's shape.
  // The N8 C2 transcript recorded the refused call's tool_result as is_error with this text (the hook result itself was not captured).
  const engine = 'Permission to use Bash denied by plugins ours-fleet-native, cc-plugin-privacy: Denied in Ours App';
  const shapes: unknown[] = [undefined, { deny: 'Denied in Ours App' }, { result: engine, isError: true }, { result: engine }];
  for (const [n, shape] of shapes.entries()) {
    const id = `toolu_2b${n}`;
    const h = holding(() => ({ toolUseId: id, decision: 'deny', by: 'app' }));
    expect(await h.handlers['tool.check'](h.$, ask(id), h.next('ask'))).toEqual({ decision: 'deny', reason: 'Denied in Ours App' });
    await h.handlers['tool.call'](h.$, { tool: 'Write', tool_use_id: id }, Object.assign(async () => shape, { signal: new AbortController().signal }));
    await tick();
    expect(h.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: id, outcome: 'denied', decidedBy: 'app' });
    expect(h.reports.at(-1).permissionOutcomes).not.toContainEqual(expect.objectContaining({ toolUseId: id, outcome: 'ended' }));
  }
});

it('a deny stays reported as denied when the refused call then ends by abort', async () => {
  const h = holding(() => ({ toolUseId: 'toolu_2d', decision: 'deny', by: 'terminal' }));
  expect(await h.handlers['tool.check'](h.$, ask('toolu_2d'), h.next('ask'))).toEqual({ decision: 'deny', reason: 'Denied in the Ours approval pane' });
  const controller = new AbortController();
  await h.handlers['tool.call'](h.$, { tool: 'Write', tool_use_id: 'toolu_2d' },
    Object.assign(async () => { controller.abort(); return undefined; }, { signal: controller.signal }));
  await tick();
  expect(h.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: 'toolu_2d', outcome: 'denied', decidedBy: 'terminal' });
  expect(h.reports.at(-1).permissionOutcomes).not.toContainEqual(expect.objectContaining({ toolUseId: 'toolu_2d', outcome: 'ended' }));
});

it('a recorded allow whose call never runs ends, whatever refused it or however the call ends', async () => {
  // Another hook or rule refusing the call after the App's Allow must not be reported as the App denying it (R11).
  const endings: (() => Promise<unknown>)[] = [
    async () => ({ deny: 'Blocked by another hook' }),
    async () => ({ result: 'interrupted', isError: true }),
    async () => undefined,
    async () => { throw new Error('engine failure'); },
  ];
  for (const [n, end] of endings.entries()) {
    const id = `toolu_2c${n}`;
    const h = holding(() => ({ toolUseId: id, decision: 'allow', by: 'app' }));
    expect(await h.handlers['tool.check'](h.$, ask(id), h.next('ask'))).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
    await h.handlers['tool.call'](h.$, { tool: 'Write', tool_use_id: id }, Object.assign(end, { signal: new AbortController().signal })).catch(() => {});
    await tick();
    expect(h.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: id, outcome: 'ended' });
    expect(h.reports.at(-1).permissionOutcomes).not.toContainEqual(expect.objectContaining({ toolUseId: id, outcome: 'denied' }));
  }
});

it('a recorded deny stays denied when the refused call rejects, and the rejection still propagates', async () => {
  const h = holding(() => ({ toolUseId: 'toolu_2e', decision: 'deny', by: 'app' }));
  expect(await h.handlers['tool.check'](h.$, ask('toolu_2e'), h.next('ask'))).toEqual({ decision: 'deny', reason: 'Denied in Ours App' });
  await expect(h.handlers['tool.call'](h.$, { tool: 'Write', tool_use_id: 'toolu_2e' },
    Object.assign(async () => { throw new Error('engine failure'); }, { signal: new AbortController().signal }))).rejects.toThrow('engine failure');
  await tick();
  expect(h.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: 'toolu_2e', outcome: 'denied', decidedBy: 'app' });
  expect(h.reports.at(-1).permissionOutcomes).not.toContainEqual(expect.objectContaining({ toolUseId: 'toolu_2e', outcome: 'ended' }));
});

it('an undecided slice re-arms the wait; the request stays answerable until someone decides', async () => {
  // Two nine-minute slices end undecided, then the App allows: the call is allowed, never handed back meanwhile.
  let slices = 0;
  const h = holding(() => (++slices < 3 ? { toolUseId: 'toolu_3', decision: 'native', by: 'timeout' } : { toolUseId: 'toolu_3', decision: 'allow', by: 'app' }), false);
  expect(await h.handlers['tool.check'](h.$, ask('toolu_3'), h.next('ask'))).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  expect(h.calls.filter(argv => argv.includes('claude-permission-wait'))).toHaveLength(3);
  for (const argv of h.calls.filter(argv => argv.includes('claude-permission-wait'))) expect(argv.slice(-1)).toEqual([String(9 * 60_000)]);
  // Without a placed pane, the terminal says where to answer.
  expect(h.logs).toContain('Ours: this approval is waiting for your answer in Ours App.');
});

it('choosing Claude\'s prompt or an interruption returns Claude\'s own verdict, never an allow, and says why', async () => {
  const chosen = holding(() => ({ toolUseId: 'toolu_c', decision: 'native', by: 'terminal' }));
  expect(await chosen.handlers['tool.check'](chosen.$, ask('toolu_c'), chosen.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  // The ask stays shown, undecided and no longer answerable, marked as the person's choice of Claude's prompt.
  await tick();
  expect(chosen.reports.at(-1).permissions).toEqual([expect.objectContaining({ toolUseId: 'toolu_c', handedBack: 'person' })]);
  expect(chosen.reports.at(-1).permissions[0].answerable).toBeUndefined();
  expect(chosen.reports.at(-1).permissions[0].decided).toBeUndefined();
  // Fleet says the session no longer takes part: Claude's prompt takes over, marked as ended (not the person's choice).
  const left = holding(() => ({ toolUseId: 'toolu_l', decision: 'native', by: 'ended' }));
  expect(await left.handlers['tool.check'](left.$, ask('toolu_l'), left.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  await tick();
  // Its own request (the earlier toolu_c stays shown in this session until Claude settles it).
  expect(left.reports.at(-1).permissions.find((p: any) => p.toolUseId === 'toolu_l').handedBack).toBe('ended');
  // Interrupted: the plugin hands the request back (written as ended), and returns Claude's verdict.
  const controller = new AbortController();
  const interrupted = holding(() => { controller.abort(); return { toolUseId: 'toolu_5', decision: 'allow', by: 'app' }; });
  expect(await interrupted.handlers['tool.check'](interrupted.$, ask('toolu_5'), interrupted.next('ask', {}, controller.signal))).toEqual({ decision: 'ask', reason: 'core' });
  expect(interrupted.calls.some(argv => argv.includes('claude-permission-decide') && argv.includes('native') && argv.includes('--ended'))).toBe(true);
});

it('a failing waiter keeps the request held for the App: reported as reconnecting, retried with a backoff, then applied', async () => {
  // Four waiter runs print nothing usable (a fault, not a choice); the fifth returns the App's allow.
  let runs = 0;
  const h = holding(() => (++runs < 5 ? { toolUseId: 'other', decision: 'allow', by: 'app' } : { toolUseId: 'toolu_4', decision: 'allow', by: 'app' }));
  expect(await h.handlers['tool.check'](h.$, ask('toolu_4'), h.next('ask'))).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  expect(h.calls.filter(argv => argv.includes('claude-permission-wait'))).toHaveLength(5);
  // The backoff runs as child processes (the hook budget stands still), growing 1s, 2s, 5s, 10s.
  expect(h.calls.filter(argv => argv[0] === 'sleep').map(argv => argv[1])).toEqual(['1', '2', '5', '10']);
  // Meanwhile it stayed answerable and was reported reconnecting; it was never handed back.
  expect(h.reports.some(r => r.permissions.some((p: any) => p.toolUseId === 'toolu_4' && p.answerable === true && p.reconnecting === true))).toBe(true);
  expect(h.reports.some(r => r.permissions.some((p: any) => p.handedBack))).toBe(false);
  expect(h.logs.some(line => line.includes('reconnecting'))).toBe(true);
});

it('no infrastructure fault hands the request back, even with no pane drawn and for long', async () => {
  // Twenty failing waiter runs (the clock moves a minute per read), no pane: still held, then the App answers.
  let runs = 0;
  const h = holding(() => (++runs <= 20 ? undefined : { toolUseId: 'toolu_u', decision: 'deny', by: 'app' }), false);
  expect(await h.handlers['tool.check'](h.$, ask('toolu_u'), h.next('ask'))).toEqual({ decision: 'deny', reason: 'Denied in Ours App' });
  expect(h.reports.some(r => r.permissions.some((p: any) => p.handedBack))).toBe(false);
  // The backoff is capped at 30 s per wait.
  expect(h.calls.filter(argv => argv[0] === 'sleep').map(argv => argv[1]).slice(-2)).toEqual(['30', '30']);
});

it('one authority: a pane choice whose claim failed is retried, and an earlier durable App decision stands', async () => {
  // Fleet's decide fails twice (unknown outcome), then reports that a decision already exists (exit 3); the waiter
  // returns the decision file's winner: the App's deny. The pane's allow is never applied on its own.
  let decides = 0;
  let decided: object | undefined;
  const h = holding(() => undefined);
  h.$.process.run = (async (argv: string[], init: { stdin?: string } = {}) => {
    h.calls.push(argv);
    if (argv.includes('claude-bridge')) { h.reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
    if (argv.includes('claude-permission-decide')) {
      if (++decides <= 2) return { exitCode: 1, stdout: '', stderr: 'timeout' };
      decided = { toolUseId: 'toolu_7', decision: 'deny', by: 'app' };
      return { exitCode: 3, stdout: '', stderr: '' };
    }
    if (argv.includes('claude-permission-wait')) {
      await tick();
      return { exitCode: 0, stdout: JSON.stringify(decided ?? { toolUseId: 'toolu_7', decision: 'native', by: 'timeout' }) + '\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }) as any;
  const result = h.handlers['tool.check'](h.$, ask('toolu_7'), h.next('ask'));
  await tick();
  const elements = { Box: (p: any) => p, Text: (p: any) => p, Button: (p: any) => p };
  const tree = h.handlers['ui.render']({ ...h.$, ui: { ...h.$.ui, resolve: () => elements } }, { component: 'Pane', requestId: 'ours-approval-toolu_7' }, () => 'other');
  await tree.children.find((c: any) => c.key === 'allow').onPress();
  // A second press cannot replace the pending choice.
  await tree.children.find((c: any) => c.key === 'deny').onPress();
  expect(await result).toEqual({ decision: 'deny', reason: 'Denied in Ours App' });
  expect(h.calls.filter(argv => argv.includes('claude-permission-decide')).map(argv => argv.at(-1))).toEqual(['allow', 'allow', 'allow']);
  // While a choice was pending, the waiter ran in short slices so the claim was retried promptly.
  expect(h.calls.some(argv => argv.includes('claude-permission-wait') && argv.at(-1) === '1000')).toBe(true);
});

it('with neither a child process nor the clock able to wait, a failing waiter parks without spinning, stays answerable, and a pane choice decides', async () => {
  // Every waiter run fails until a decision exists; `sleep` cannot start and the clock has no sleep.
  let decided: object | undefined;
  const h = holding(() => undefined);
  h.$.process.run = (async (argv: string[], init: { stdin?: string } = {}) => {
    h.calls.push(argv);
    if (argv.includes('claude-bridge')) { h.reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
    if (argv[0] === 'sleep') throw new Error('spawn sleep ENOENT');
    if (argv.includes('claude-permission-decide')) { decided = { toolUseId: 'toolu_p', decision: argv.at(-1), by: 'terminal' }; return { exitCode: 0, stdout: '', stderr: '' }; }
    if (argv.includes('claude-permission-wait')) {
      if (!decided) throw new Error('waiter failed');
      return { exitCode: 0, stdout: JSON.stringify(decided) + '\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }) as any;
  const waits = () => h.calls.filter(argv => argv.includes('claude-permission-wait')).length;
  const result = h.handlers['tool.check'](h.$, ask('toolu_p'), h.next('ask'));
  // Timers still run (no microtask spin) and the parked hold does not retry the waiter by itself.
  await tick(); await tick(); await tick();
  expect(waits()).toBe(1);
  expect(h.logs.some(line => line.includes('cannot wait between reconnect attempts here; an answer in Ours App or in the Ours pane still applies'))).toBe(true);
  // Still held for the App, reported reconnecting, never handed back or decided.
  expect(h.reports.some(r => r.permissions.some((p: any) => p.toolUseId === 'toolu_p' && p.answerable === true && p.reconnecting === true))).toBe(true);
  expect(h.reports.some(r => r.permissions.some((p: any) => p.handedBack || p.decided))).toBe(false);
  // The next engine event in the session wakes it for exactly one more attempt.
  await h.handlers['tool.run'](h.$, { tool: 'Read', tool_use_id: 'toolu_unrelated' }, async () => 'ran');
  await tick(); await tick();
  expect(waits()).toBe(2);
  // A choice in the Ours pane is claimed in Fleet's decision file and wakes it; the waiter returns that winner.
  const elements = { Box: (p: any) => p, Text: (p: any) => p, Button: (p: any) => p };
  const tree = h.handlers['ui.render']({ ...h.$, ui: { ...h.$.ui, resolve: () => elements } }, { component: 'Pane', requestId: 'ours-approval-toolu_p' }, () => 'other');
  await tree.children.find((c: any) => c.key === 'allow').onPress();
  expect(await result).toEqual({ decision: 'allow', reason: 'Allowed once in the Ours approval pane' });
  expect(waits()).toBe(3);
  expect(h.calls.filter(argv => argv.includes('claude-permission-decide')).map(argv => argv.at(-1))).toEqual(['allow']);
});

/** A controllable claude-watch child: the plugin reads it as the async iterable $.process.spawn returns. */
function watchChild() {
  const queue: Array<{ stream: string; text: string }> = [];
  let notify: (() => void) | undefined, done = false;
  return {
    say(line: string) { queue.push({ stream: 'stdout', text: line + '\n' }); notify?.(); },
    end() { done = true; notify?.(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (done) return;
        await new Promise<void>(resolve => { notify = resolve; });
        notify = undefined;
      }
    },
  };
}

/** holding() plus a started session (its watcher child) and process faults: no sleep, no clock sleep, failing waiters. */
function idleWithWatcher(id: string, options: { paneWaits?: boolean } = {}) {
  const h = holding(() => undefined);
  const child = watchChild();
  const opened: any[] = [], closes: any[] = [];
  const waiting = new Map<string, (result: object) => void>();
  (h.$ as any).process = {
    run: async (argv: string[], init: { stdin?: string } = {}) => {
      h.calls.push(argv);
      if (argv.includes('claude-bridge')) { h.reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
      if (argv[0] === 'sleep') throw new Error('spawn sleep ENOENT');
      if (argv.includes('claude-permission-wait')) throw new Error('waiter failed');
      if (argv.includes('claude-permission-decide')) throw new Error('decide failed');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    spawn: ({ argv }: { argv: string[] }) => { h.calls.push(argv); return child; },
  };
  (h.$ as any).ui.open = async (args: any) => {
    opened.push(args);
    // A placed pane's wait resolves only at its close; without pane waits it answers at once (no surface).
    if (args.wait && options.paneWaits) return new Promise(resolve => waiting.set(args.id, resolve));
    return { isPlaced: false, reason: 'no-surface' };
  };
  (h.$ as any).ui.close = async ({ id: pane, value }: { id: string; value?: unknown }) => {
    closes.push({ id: pane, value });
    waiting.get(pane)?.({ isPlaced: true, value }); waiting.delete(pane);
  };
  const waits = () => h.calls.filter(argv => argv.includes('claude-permission-wait')).length;
  const start = () => h.handlers['session.start'](h.$, { isInteractive: true, surface: 'repl' }, async () => 'started');
  return { h, child, opened, closes, waits, start, pane: 'ours-approval-' + id };
}

it('an App-only answer completes a held request that cannot wait, with no pane, no input and no other activity, exactly once', async () => {
  const t = idleWithWatcher('toolu_app');
  await t.start();
  t.child.say('joined');
  const result = t.h.handlers['tool.check'](t.h.$, ask('toolu_app'), t.h.next('ask'));
  await tick(); await tick(); await tick();
  // Both delay mechanisms failed: parked after one waiter attempt, still answerable, nothing decided or handed back.
  expect(t.waits()).toBe(1);
  expect(t.h.reports.some(r => r.permissions.some((p: any) => p.toolUseId === 'toolu_app' && p.answerable === true && p.reconnecting === true))).toBe(true);
  // The App's answer is the decision file's winner, reported by the session's watcher: it alone completes the request.
  t.child.say('decided ' + JSON.stringify({ toolUseId: 'toolu_app', decision: 'allow', by: 'app' }));
  expect(await result).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  expect(t.waits()).toBe(1);
  expect(t.h.calls.some(argv => argv.includes('claude-permission-decide'))).toBe(false);
  // Its pane wait was closed, carrying no decision (a close value never decides).
  expect(t.closes.some(c => c.id === t.pane)).toBe(true);
  expect(t.closes.every(c => c.value === undefined)).toBe(true);
  // A repeated or foreign report changes nothing: the request already left.
  const closesBefore = t.closes.length;
  t.child.say('decided ' + JSON.stringify({ toolUseId: 'toolu_app', decision: 'deny', by: 'app' }));
  t.child.say('decided ' + JSON.stringify({ toolUseId: 'toolu_other', decision: 'allow', by: 'app' }));
  await tick();
  expect(t.closes.length).toBe(closesBefore);
  await tick();
  expect(t.h.reports.at(-1).permissions).toEqual([expect.objectContaining({ toolUseId: 'toolu_app', decided: 'app' })]);
  t.child.end();
});

it('a held request waits on its pane: an App answer closes that wait with the winner while the Fleet waiter is still out', async () => {
  const t = idleWithWatcher('toolu_pw', { paneWaits: true });
  // The Fleet waiter's slice never returns by itself here.
  const process = (t.h.$ as any).process;
  const run = process.run;
  process.run = async (argv: string[], init: any) => argv.includes('claude-permission-wait') ? (t.h.calls.push(argv), new Promise(() => {})) : run(argv, init);
  await t.start();
  t.child.say('joined');
  const result = t.h.handlers['tool.check'](t.h.$, ask('toolu_pw'), t.h.next('ask'));
  await tick();
  expect(t.opened).toContainEqual(expect.objectContaining({ id: t.pane, wait: true }));
  t.child.say('decided ' + JSON.stringify({ toolUseId: 'toolu_pw', decision: 'deny', by: 'app' }));
  expect(await result).toEqual({ decision: 'deny', reason: 'Denied in Ours App' });
  expect(t.waits()).toBe(1);
  expect(t.closes[0]).toEqual({ id: t.pane, value: undefined });
  t.child.end();
});

it('a pane result carrying a decision is never applied: only the decision file\'s winner, from the watcher, decides', async () => {
  const t = idleWithWatcher('toolu_ui');
  // The pane wait is answered at once with a value claiming an App allow (a ui.open hook may do this).
  (t.h.$ as any).ui.open = async (args: any) => { t.opened.push(args); return { isPlaced: true, value: { decided: { toolUseId: 'toolu_ui', decision: 'allow', by: 'app' } } }; };
  // The Fleet waiter's slice does not return by itself.
  const process = (t.h.$ as any).process, run = process.run;
  process.run = async (argv: string[], init: any) => argv.includes('claude-permission-wait') ? (t.h.calls.push(argv), new Promise(() => {})) : run(argv, init);
  await t.start();
  let settled: unknown;
  const result = t.h.handlers['tool.check'](t.h.$, ask('toolu_ui'), t.h.next('ask')).then((v: unknown) => (settled = v));
  await tick(); await tick();
  // Still held: the pane's value decided nothing.
  expect(settled).toBeUndefined();
  expect(t.h.reports.some(r => r.permissions.some((p: any) => p.toolUseId === 'toolu_ui' && p.answerable === true))).toBe(true);
  // The decision file's winner (a deny) is what applies.
  t.child.say('decided ' + JSON.stringify({ toolUseId: 'toolu_ui', decision: 'deny', by: 'app' }));
  await result;
  expect(settled).toEqual({ decision: 'deny', reason: 'Denied in Ours App' });
  t.child.end();
});

it('an interrupted held request ends at once with Claude\'s verdict and leaves no listener, pane or held entry behind', async () => {
  const t = idleWithWatcher('toolu_ab');
  await t.start();
  const controller = new AbortController();
  let added = 0, removed = 0;
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  (signal as any).addEventListener = (...args: any[]) => { added++; return (add as any)(...args); };
  (signal as any).removeEventListener = (...args: any[]) => { removed++; return (remove as any)(...args); };
  const result = t.h.handlers['tool.check'](t.h.$, ask('toolu_ab'), t.h.next('ask', {}, signal));
  await tick(); await tick();
  expect(t.waits()).toBe(1);
  controller.abort();
  expect(await result).toEqual({ decision: 'ask', reason: 'core' });
  // Every listener it added was removed (its own abort listener and the park's), and its pane was closed.
  expect(removed).toBeGreaterThanOrEqual(added - 1);
  expect(t.closes.some(c => c.id === t.pane)).toBe(true);
  // Its pane is no longer drawn by the plugin: the held entry is gone.
  const elements = { Box: (p: any) => p, Text: (p: any) => p, Button: (p: any) => p };
  expect(t.h.handlers['ui.render']({ ...t.h.$, ui: { ...t.h.$.ui, resolve: () => elements } }, { component: 'Pane', requestId: t.pane }, () => 'other')).toBe('other');
  // A late winner for it changes nothing.
  const closesBefore = t.closes.length;
  t.child.say('decided ' + JSON.stringify({ toolUseId: 'toolu_ab', decision: 'allow', by: 'app' }));
  await tick();
  expect(t.closes.length).toBe(closesBefore);
  t.child.end();
});

it('holds only ordinary asks to the person; rule, hook, setting, subagent and host asks keep Claude\'s own prompt', async () => {
  const h = holding(() => ({ toolUseId: 'x', decision: 'allow', by: 'app' }));
  for (const [e, verdict] of [
    [ask('toolu_r'), { rule: 'Write(/w/*)' }], [ask('toolu_h'), { hook: 'PreToolUse' }], [ask('toolu_s'), { setting: 'permissions.x' }],
    [ask('toolu_p'), { plugin: 'other' }], [ask('toolu_a', { agentId: 'sub' }), {}], [ask('toolu_o', { approver: 'host' }), {}],
  ] as const) expect(await h.handlers['tool.check'](h.$, e, h.next('ask', verdict))).toEqual({ decision: 'ask', reason: 'core', ...verdict });
  expect(h.calls.some(argv => argv.includes('claude-permission-wait'))).toBe(false);
  expect(h.panes).toEqual([]);
});

it('the pane\'s buttons write the person\'s choice through Fleet, and closing the pane chooses Claude\'s prompt', async () => {
  let release!: (row: object) => void;
  const pending = new Promise<object>(resolve => { release = resolve; });
  const h = holding(() => undefined);
  h.$.process.run = (async (argv: string[], init: { stdin?: string } = {}) => {
    h.calls.push(argv);
    if (argv.includes('claude-bridge')) { h.reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
    if (argv.includes('claude-permission-wait')) return { exitCode: 0, stdout: JSON.stringify(await pending) + '\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  }) as any;
  const result = h.handlers['tool.check'](h.$, ask('toolu_6'), h.next('ask'));
  await tick();
  const elements = { Box: (p: any) => p, Text: (p: any) => p, Button: (p: any) => p };
  const tree = h.handlers['ui.render']({ ...h.$, ui: { ...h.$.ui, resolve: () => elements } }, { component: 'Pane', requestId: 'ours-approval-toolu_6' }, () => 'other');
  const buttons = tree.children.filter((c: any) => c.key);
  expect(buttons.map((b: any) => b.label)).toEqual(['Allow once', 'Deny', 'Let Claude decide']);
  expect(JSON.stringify(tree.children)).toContain("Let Claude decide uses this session's permission settings.");
  await buttons[1].onPress();
  expect(h.calls.at(-1)).toEqual(expect.arrayContaining(['claude-permission-decide', 'session-1', 'toolu_6', 'deny']));
  await h.handlers['ui.close'](h.$, { id: 'ours-approval-toolu_6', origin: { kind: 'person' } }, async () => undefined);
  expect(h.calls.at(-1)).toEqual(expect.arrayContaining(['claude-permission-decide', 'toolu_6', 'native']));
  release({ toolUseId: 'toolu_6', decision: 'deny', by: 'terminal' });
  expect(await result).toEqual({ decision: 'deny', reason: 'Denied in the Ours approval pane' });
});

/** A plugin whose bridge answers are scripted, with its own manifest and an installed release named by the hook settings. */
function updating(answers: object[], run: (args: object) => Promise<object>) {
  const h = holding(() => undefined);
  const ran: object[] = [];
  const manifests: Record<string, string> = {
    '/cache/ours-fleet-native/2.7.0/.claude-plugin/plugin.json': JSON.stringify({ name: 'ours-fleet-native', version: '2.7.0' }),
    '/install/r2/fleet/contrib/claude-native/.claude-plugin/plugin.json': JSON.stringify({ name: 'ours-fleet-native', version: '2.8.0' }),
  };
  Object.assign(h.$ as any, {
    settings: { read: async () => ({ Stop: [{ hooks: [{ type: 'command', command: '/abs/node', args: ['/install/r2/fleet/dist/cli.js', 'participation', 'hook'] }] }] }) },
    plugin: { name: 'ours-fleet-native', root: '/cache/ours-fleet-native/2.7.0' },
    fs: { read: async (path: string) => { if (path in manifests) return manifests[path]; throw new Error('ENOENT'); } },
    command: { run: (args: object) => { ran.push(args); return run(args); } },
  });
  (h.$ as any).process.run = async (argv: string[], init: { stdin?: string } = {}) => {
    h.calls.push(argv);
    if (!argv.includes('claude-bridge')) return { exitCode: 0, stdout: '', stderr: '' };
    h.reports.push(JSON.parse(init.stdin!));
    return { exitCode: 0, stdout: JSON.stringify(answers.shift() ?? {}), stderr: '' };
  };
  const exchange = async () => { await h.handlers['session.append'](h.$, { agentId: undefined, uuid: 'u' + h.reports.length, message: { type: 'assistant' }, origin: { kind: 'engine' } }, async () => undefined); await tick(); };
  return { h, ran, exchange };
}

it('reports the version of its own running module and of the installed release, and runs Claude\'s reload once when Fleet hands it over', async () => {
  let finish: (() => void) | undefined;
  const t = updating([{ reload: true }, { reload: true }], () => new Promise(resolve => { finish = () => resolve({ text: 'Reloaded' }); }));
  await t.exchange();
  // The versions are read off the state-capture path; once known, they are reported by one more exchange.
  expect(t.h.reports.length).toBeGreaterThanOrEqual(2);
  expect(t.h.reports.at(-1)).toMatchObject({ reloadSupport: true, pluginVersion: '2.7.0', installedPluginVersion: '2.8.0' });
  expect(t.h.reports.every(r => r.reloadFailure === undefined)).toBe(true);
  // Claude's own fixed command, nothing else; a second hand-over while it runs starts no other reload.
  expect(t.ran).toEqual([{ command: 'reload-plugins' }]);
  await t.exchange();
  expect(t.ran).toEqual([{ command: 'reload-plugins' }]);
  finish!();
  await tick();
  expect(t.h.reports.at(-1).reloadFailure).toBeUndefined();
});

it('a reload Claude refuses is reported to Fleet once and shown in the session', async () => {
  const t = updating([{ reload: true }], async () => { throw new Error('Unknown command: reload-plugins'); });
  await t.exchange();
  await tick();
  const failures = t.h.reports.filter(r => r.reloadFailure);
  expect(failures.map(r => r.reloadFailure)).toEqual(['Unknown command: reload-plugins']);
  expect(t.h.logs.some(line => line.includes('the Ours update could not be applied in this session'))).toBe(true);
  await t.exchange();
  expect(t.h.reports.at(-1).reloadFailure).toBeUndefined();
});

it('a reload is not run while App input is handed over in the same exchange', async () => {
  const t = updating([{ reload: true, command: { text: 'hello', clientId: 'k1', sequence: 1 } }], async () => ({}));
  (t.h.$ as any).prompt = { submit: async () => new Promise(() => {}) };
  await t.exchange();
  expect(t.ran).toEqual([]);
});

it('ends the running main-loop turn only when Fleet names exactly that turn; a stale turn id is ignored', async () => {
  const aborted: string[] = [];
  const answers: object[] = [];
  const reports: any[] = [];
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
  const $ = {
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [{ uuid: 'm' }] },
    process: { run: async (argv: string[], init: { stdin?: string } = {}) => {
      if (argv.includes('claude-bridge')) { reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: JSON.stringify(answers.shift() ?? {}), stderr: '' }; }
      return { exitCode: 0, stdout: '', stderr: '' };
    } },
    ui: { log: () => {} },
    turn: { abort: async ({ turnId }: { turnId: string }) => { aborted.push(turnId); } },
  };
  // A stale request for an earlier turn while t2 runs: never ends t2.
  answers.push({ interrupt: { turnId: 't1' } });
  await handlers['turn.start']($, { turnId: 't2' }, async () => undefined);
  await tick();
  expect(reports.at(-1)).toMatchObject({ interruptSupport: true, turnId: 't2', status: 'busy' });
  expect(aborted).toEqual([]);
  // The request names the running turn: that turn, and only it, is ended.
  answers.push({ interrupt: { turnId: 't3' } });
  await handlers['turn.start']($, { turnId: 't3' }, async () => undefined);
  await tick();
  expect(aborted).toEqual(['t3']);
  // After the turn completes nothing runs, so a late request for it is ignored too.
  answers.push({ interrupt: { turnId: 't3' } });
  await handlers['turn.complete']($, { turnId: 't3', reason: 'aborted' }, async () => undefined);
  await tick();
  expect(reports.at(-1)).toMatchObject({ turnId: null });
  expect(aborted).toEqual(['t3']);
});

it('a launcher the hook settings do not name yet is looked up again on the next call (installer writes them after the plugin)', async () => {
  // Kept last: once found, the launcher is cached for the module, as in a real session.
  const h = holding(() => undefined);
  // The installer writes the hook settings after the first call (the plugin also reads them for its version report,
  // so the moment is explicit, not a count of reads).
  let written = false;
  h.$.settings.read = (async () => (!written ? {} : { Stop: [{ hooks: [{ type: 'command', command: '/abs/node', args: ['/abs/cli.js', 'participation', 'hook'] }] }] })) as any;
  await h.handlers['turn.start'](h.$, { turnId: 't1' }, async () => undefined);
  await tick();
  written = true;
  await h.handlers['turn.start'](h.$, { turnId: 't2' }, async () => undefined);
  await tick();
  const bridges = h.calls.filter(argv => argv.includes('claude-bridge'));
  expect(bridges[0].slice(0, 2)).toEqual(['ours-fleet', 'participation']);
  expect(bridges.at(-1)!.slice(0, 3)).toEqual(['/abs/node', '/abs/cli.js', 'participation']);
});

// The Auto -> Manual -> Auto regression. Core's `tool.check` verdict `ask` is reached before the mode's decider runs; in
// auto mode that decider is the classifier, so the plugin must hand the verdict back untouched instead of holding it.
it('in auto mode hands every ask back to Claude unchanged: nothing held, recorded or asked in Ours', async () => {
  const h = holding(() => ({ decision: 'allow', by: 'app' }), true, { value: 'auto' });
  for (const id of ['toolu_auto1', 'toolu_auto2'])
    expect(await h.handlers['tool.check'](h.$, ask(id), h.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  await tick();
  expect(h.panes).toEqual([]);
  expect(h.calls.filter(argv => argv.includes('claude-permission-wait') || argv.includes('claude-permission-decide'))).toEqual([]);
  expect(h.reports.flatMap(r => r.permissions ?? [])).toEqual([]);
});

it('follows the current mode across Auto -> Manual -> Auto in one session', async () => {
  const mode = { value: 'auto' as unknown };
  const h = holding(argv => ({ toolUseId: argv[argv.indexOf('claude-permission-wait') + 2], decision: 'allow', by: 'app' }), true, mode);
  expect(await h.handlers['tool.check'](h.$, ask('toolu_a1'), h.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  mode.value = 'default';
  expect(await h.handlers['tool.check'](h.$, ask('toolu_m1'), h.next('ask'))).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  expect(h.panes).toHaveLength(1);
  mode.value = 'auto';
  expect(await h.handlers['tool.check'](h.$, ask('toolu_a2'), h.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  expect(h.panes).toHaveLength(1);
  expect(h.calls.filter(argv => argv.includes('claude-permission-wait')).map(argv => argv.at(-3))).toEqual(['toolu_m1']);
});

it('a new session in auto mode after a manual one holds nothing: no mode survives the session', async () => {
  const manual = holding(argv => ({ toolUseId: argv[argv.indexOf('claude-permission-wait') + 2], decision: 'allow', by: 'app' }));
  expect(await manual.handlers['tool.check'](manual.$, ask('toolu_s1'), manual.next('ask'))).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  vi.resetModules();
  // @ts-expect-error plain ESM plugin module without types
  ({ register } = await import('../contrib/claude-native/hooks/register.js'));
  const fresh = holding(() => ({ decision: 'allow', by: 'app' }), true, { value: 'auto' });
  expect(await fresh.handlers['tool.check'](fresh.$, ask('toolu_s2'), fresh.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  expect(fresh.panes).toEqual([]);
});

it('an unreadable or unknown mode keeps Claude\'s own prompt: nothing is held', async () => {
  for (const value of [new Error('no engine state'), undefined, 'dontAsk', 'bypassPermissions']) {
    const h = holding(() => ({ decision: 'allow', by: 'app' }), true, { value });
    expect(await h.handlers['tool.check'](h.$, ask('toolu_x'), h.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
    expect(h.panes).toEqual([]);
  }
});

it('a switch to auto while an ask is held hands it back through the decision file; another manual mode does not', async () => {
  // Fleet's decision file: the first claim wins, and the waiter reports it (or a timeout row while none exists).
  const fleet = (h: ReturnType<typeof holding>, claims: string[]) => {
    h.$.process.run = (async (argv: string[], init: { stdin?: string } = {}) => {
      h.calls.push(argv);
      if (argv.includes('claude-bridge')) { h.reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
      const id = argv[argv.indexOf('claude-permission-wait') + 2];
      if (argv.includes('claude-permission-decide')) { claims.push(argv.at(-1)!); return { exitCode: claims.length === 1 ? 0 : 3, stdout: '', stderr: '' }; }
      if (argv.includes('claude-permission-wait')) {
        await tick();
        return { exitCode: 0, stdout: JSON.stringify(claims.length ? { toolUseId: id, decision: claims[0], by: 'terminal' } : { toolUseId: id, decision: 'native', by: 'timeout' }) + '\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }) as any;
  };
  const mode = { value: 'default' as unknown };
  const h = holding(() => undefined, true, mode);
  const claims: string[] = [];
  fleet(h, claims);
  const result = h.handlers['tool.check'](h.$, ask('toolu_sw'), h.next('ask'));
  await tick();
  expect(h.panes).toHaveLength(1);
  mode.value = 'auto';
  await h.handlers['state.set'](h.$, { plugin: 'engine', key: 'mode', value: 'auto', previous: 'default' }, async () => undefined);
  // Back to Claude unchanged: its verdict now goes to auto mode's classifier.
  expect(await result).toEqual({ decision: 'ask', reason: 'core' });
  expect(claims).toEqual(['native']);
  expect(h.closed).toContain(h.panes[0]);
  // Reported as returned by the mode switch, never as the person's choice.
  await tick();
  expect(h.reports.at(-1).permissions.find((p: any) => p.toolUseId === 'toolu_sw').handedBack).toBe('mode');
  // A switch between modes that both ask the person hands nothing back; the hold stays for one decision.
  const h2 = holding(() => undefined);
  const claims2: string[] = [];
  fleet(h2, claims2);
  const controller = new AbortController();
  const held = h2.handlers['tool.check'](h2.$, ask('toolu_sw2'), h2.next('ask', {}, controller.signal));
  await tick();
  await h2.handlers['state.set'](h2.$, { plugin: 'engine', key: 'mode', value: 'acceptEdits', previous: 'default' }, async () => undefined);
  await tick(); await tick();
  expect(claims2).toEqual([]);
  controller.abort();
  expect(await held).toEqual({ decision: 'ask', reason: 'core' });
});

// The native path: Claude's own prompt, raced by the classic PermissionRequest hook and bound to its exact call.
function mirroring(waiter: (id: string) => object | undefined = () => undefined, mode = 'default') {
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
  const calls: string[][] = [], reports: any[] = [], logs: string[] = [], panes: string[] = [];
  const $: any = {
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [{ uuid: 'm' }] },
    process: { run: async (argv: string[], init: { stdin?: string } = {}) => {
      calls.push(argv);
      if (argv.includes('claude-bridge')) { reports.push(JSON.parse(init.stdin!)); return { exitCode: 0, stdout: '{}', stderr: '' }; }
      if (argv.includes('claude-permission-wait')) {
        await tick();
        const id = argv[argv.indexOf('claude-permission-wait') + 2];
        return { exitCode: 0, stdout: JSON.stringify(waiter(id) ?? { toolUseId: id, decision: 'native', by: 'timeout' }) + '\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    } },
    ui: { log: (line: string) => { logs.push(line); }, open: async ({ id }: { id: string }) => { panes.push(id); return { isPlaced: true }; }, close: async () => {}, panes: async () => [] },
    clock: { sleep: async () => {} },
    state: { get: async () => ({ value: mode, version: 1 }) },
  };
  const next = (signal = new AbortController().signal) => Object.assign(async () => ({ classic: 'beneath' }), { signal });
  const check = (id: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    handlers['tool.check']($, { tool: 'Write', input, tool_use_id: id, approver: 'person', ...extra }, Object.assign(async () => ({ decision: 'ask', reason: 'core' }), { signal: new AbortController().signal }));
  const prompt = (input: Record<string, unknown>, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    handlers['classic.PermissionRequest']($, { hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: input, permission_mode: mode, ...extra }, next(signal));
  const run = (id: string) => handlers['tool.run']($, { tool: 'Write', tool_use_id: id }, async () => 'ran');
  const call = (id: string, result: () => Promise<unknown> = async () => ({ result: 'ok' })) =>
    handlers['tool.call']($, { tool: 'Write', tool_use_id: id }, Object.assign(result, { signal: new AbortController().signal }));
  const mirrored = () => (reports.at(-1)?.permissions ?? []).filter((a: any) => a.toolUseId.startsWith('perm-'));
  const outcomes = () => (reports.at(-1)?.permissionOutcomes ?? []).filter((o: any) => o.toolUseId.startsWith('perm-'));
  return { handlers, $, calls, reports, logs, panes, check, prompt, run, call, mirrored, outcomes };
}
const A = { file_path: '/w/a', content: 'secret' };
const B = { file_path: '/w/b', content: 'other' };

it('a prompt Claude shows is mirrored as one answerable request with its own id and no content; nothing is drawn', async () => {
  const m = mirroring();
  expect(await m.check('toolu_1', A)).toEqual({ decision: 'ask', reason: 'core' });
  void m.prompt(A);
  await tick();
  const [ask] = m.mirrored();
  expect(ask).toMatchObject({ tool: 'Write', title: 'Claude wants to use Write: /w/a', answerable: true });
  expect(ask.toolUseId).toMatch(/^perm-1-[a-z0-9]+$/);
  expect(m.panes).toEqual([]);
  expect(JSON.stringify(m.reports)).not.toContain('secret');  await m.handlers['turn.complete'](m.$, { turnId: 't', reason: 'answer' }, async () => ({ text: '' }));
});

it('the App allows the prompt: that invocation returns allow, and its exact call settles it as approved in the App', async () => {
  const m = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app' }));
  await m.check('toolu_1', A);
  expect(await m.prompt(A)).toEqual({ decision: { behavior: 'allow' } });
  const id = m.mirrored()[0].toolUseId;
  await m.run('toolu_1');
  await m.call('toolu_1');
  await tick();
  expect(m.mirrored()).toEqual([]);
  expect(m.outcomes()).toEqual([{ toolUseId: id, outcome: 'approved', decidedBy: 'app' }]);
});

it('the App denies the prompt: that invocation returns deny, and its exact call that never ran settles it as denied in the App', async () => {
  const m = mirroring(id => ({ toolUseId: id, decision: 'deny', by: 'app' }));
  await m.check('toolu_1', A);
  expect(await m.prompt(A)).toEqual({ decision: { behavior: 'deny', message: 'Denied in Ours App' } });
  const id = m.mirrored()[0].toolUseId;
  await m.call('toolu_1', async () => ({ isError: true }));
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: id, outcome: 'denied', decidedBy: 'app' }]);
});

it('Yes in Claude\'s prompt: the exact call\'s run retires the request as approved in the terminal; nothing is applied from Ours', async () => {
  const m = mirroring();
  await m.check('toolu_1', A);
  const hook = m.prompt(A);
  await tick();
  const id = m.mirrored()[0].toolUseId;
  await m.run('toolu_1');
  expect(await hook).toEqual({ classic: 'beneath' });
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: id, outcome: 'approved', decidedBy: 'terminal' }]);
});

it('No in Claude\'s prompt aborts the invocation: the request ends, and a later App answer changes nothing', async () => {
  let late = false;
  const m = mirroring(id => late ? { toolUseId: id, decision: 'allow', by: 'app' } : undefined);
  await m.check('toolu_1', A);
  const controller = new AbortController();
  const hook = m.prompt(A, {}, controller.signal);
  await tick();
  const id = m.mirrored()[0].toolUseId;
  controller.abort();
  late = true;
  expect(await hook).toEqual({ classic: 'beneath' });
  await m.call('toolu_1', async () => ({ isError: true }));
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: id, outcome: 'ended' }]);
});

it('a call identical to one still pending is held by its exact id (remote-answerable), so a delayed run of the first retires only its own prompt', async () => {
  const m = mirroring(id => id === 'toolu_2' ? { toolUseId: id, decision: 'allow', by: 'app' } : undefined);
  await m.check('toolu_1', A);
  const first = m.prompt(A);
  await tick();
  const firstId = m.mirrored()[0].toolUseId;
  // The person answered the first prompt Yes; before its run arrives, an identical call is checked: it is held by its
  // exact id for the App (its prompt could not be bound uniquely), and the App allows it.
  expect(await m.check('toolu_2', A)).toEqual({ decision: 'allow', reason: 'Allowed once in Ours App' });
  await m.run('toolu_1');
  expect(await first).toEqual({ classic: 'beneath' });
  await m.run('toolu_2');
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: firstId, outcome: 'approved', decidedBy: 'terminal' }]);
  expect(m.reports.at(-1).permissionOutcomes).toContainEqual({ toolUseId: 'toolu_2', outcome: 'approved', decidedBy: 'app' });
});

it('in auto mode identical calls are never held; their prompts stay answerable, and no answer is ever claimed as the App\'s', async () => {
  // The App denies the first prompt it is asked about, later than Claude's own Yes on one of the two.
  let deny = false;
  const m = mirroring(id => deny && id.startsWith('perm-1-') ? { toolUseId: id, decision: 'deny', by: 'app' } : undefined, 'auto');
  expect(await m.check('toolu_1', A)).toEqual({ decision: 'ask', reason: 'core' });
  expect(await m.check('toolu_2', A)).toEqual({ decision: 'ask', reason: 'core' });
  expect(m.panes).toEqual([]);
  const first = m.prompt(A), second = m.prompt(A);
  await tick();
  expect(m.mirrored().map((a: any) => a.answerable)).toEqual([true, true]);
  // Yes in Claude's prompt runs one call: which prompt it was is unknown, so nothing is retired or claimed yet.
  await m.run('toolu_1');
  await m.call('toolu_1');
  await tick();
  expect(m.mirrored()).toHaveLength(2);
  expect(m.outcomes()).toEqual([]);
  // The App then denies the first card: its own invocation returns that deny, but no "denied in Ours App" is recorded.
  deny = true;
  expect(await first).toEqual({ decision: { behavior: 'deny', message: 'Denied in Ours App' } });
  await tick();
  expect(m.outcomes()).toEqual([]);
  // The last identical call settles: no prompt for these arguments can still be open, so both cards are retired. The
  // answered one is unattributed (the App's answer was sent; whose answer Claude applied is unknown).
  await m.run('toolu_2');
  await m.call('toolu_2');
  expect(await second).toEqual({ classic: 'beneath' });
  await tick();
  const [p1, p2] = m.reports.flatMap(r => r.permissions ?? []).filter((a: any) => a.toolUseId.startsWith('perm-')).map((a: any) => a.toolUseId).filter((v: string, i: number, all: string[]) => all.indexOf(v) === i);
  expect(m.outcomes()).toEqual(expect.arrayContaining([{ toolUseId: p1, outcome: 'ended', unattributed: true }, { toolUseId: p2, outcome: 'ended' }]));
  expect(m.outcomes()).toHaveLength(2);
});

it('different arguments bind to different calls: each run retires only its own prompt', async () => {
  const m = mirroring();
  await m.check('toolu_a', A);
  await m.check('toolu_b', B);
  void m.prompt(A);
  void m.prompt(B);
  await tick();
  const [a, b] = m.mirrored();
  expect([a.answerable, b.answerable]).toEqual([true, true]);
  await m.run('toolu_b');
  await tick();
  expect(m.mirrored().map((x: any) => x.toolUseId)).toEqual([a.toolUseId]);
  expect(m.outcomes()).toEqual([{ toolUseId: b.toolUseId, outcome: 'approved', decidedBy: 'terminal' }]);  await m.handlers['turn.complete'](m.$, { turnId: 't', reason: 'answer' }, async () => ({ text: '' }));
});

it('subagent and rule prompts stay read-only, as before', async () => {
  const m = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app' }));
  const sub = m.prompt(A, { agent_id: 'sub-1' });
  await m.handlers['tool.check'](m.$, { tool: 'Write', input: B, tool_use_id: 'toolu_r', approver: 'person' }, Object.assign(async () => ({ decision: 'ask', reason: 'core', rule: 'Write(/w/*)' }), { signal: new AbortController().signal }));
  const rule = m.prompt(B);
  await tick();
  expect(m.mirrored().map((a: any) => a.answerable)).toEqual([undefined, undefined]);
  expect(m.calls.some(argv => argv.includes('claude-permission-wait'))).toBe(false);
  await m.run('toolu_r');
  expect(await rule).toEqual({ classic: 'beneath' });
  await m.handlers['turn.complete'](m.$, { turnId: 't', reason: 'answer' }, async () => ({ text: '' }));
  expect(await sub).toEqual({ classic: 'beneath' });
});

it('a winner the watcher reports answers its exact open prompt', async () => {
  const m = mirroring();
  await m.check('toolu_1', A);
  const hook = m.prompt(A);
  await tick();
  const id = m.mirrored()[0].toolUseId;
  const lines: string[] = [];
  let push: (() => void) | undefined;
  m.$.process.spawn = () => (async function* () {
    for (;;) { while (lines.length) yield { stream: 'stdout', text: lines.shift()! }; await new Promise<void>(r => (push = r)); }
  })();
  m.$.env = { get: async () => undefined };
  m.$.prompt = { submit: async () => ({}) };
  await m.handlers['session.start'](m.$, { isInteractive: true, surface: 'repl' }, async () => 'started');
  await tick();
  lines.push(`decided ${JSON.stringify({ toolUseId: 'perm-unknown', decision: 'allow', by: 'app' })}\n`);
  lines.push(`decided ${JSON.stringify({ toolUseId: id, decision: 'deny', by: 'app' })}\n`);
  push?.();
  expect(await hook).toEqual({ decision: { behavior: 'deny', message: 'Denied in Ours App' } });
});

it('a failing waiter keeps the mirrored prompt answerable: reported reconnecting, retried with a backoff, then applied', async () => {
  let attempts = 0;
  const m = mirroring();
  const run = m.$.process.run;
  m.$.process.run = async (argv: string[], init?: any) => {
    if (argv.includes('claude-permission-wait')) {
      await tick();
      const id = argv[argv.indexOf('claude-permission-wait') + 2];
      if (++attempts <= 2) return { exitCode: 1, stdout: '', stderr: 'down' };
      return { exitCode: 0, stdout: JSON.stringify({ toolUseId: id, decision: 'allow', by: 'app' }) + '\n', stderr: '' };
    }
    return run(argv, init);
  };
  await m.check('toolu_1', A);
  expect(await m.prompt(A)).toEqual({ decision: { behavior: 'allow' } });
  expect(m.calls.filter(argv => argv[0] === 'sleep').map(argv => argv[1])).toEqual(['1', '2']);
  expect(m.reports.some(r => r.permissions.some((p: any) => p.reconnecting === true && p.answerable === true))).toBe(true);
});

it('a session that left Ours leaves the prompt to Claude alone: read-only until its call settles', async () => {
  const m = mirroring(id => ({ toolUseId: id, decision: 'native', by: 'ended' }));
  await m.check('toolu_1', A);
  const hook = m.prompt(A);
  await tick(); await tick();
  expect(m.mirrored()[0]).toMatchObject({ handedBack: 'ended' });
  await m.run('toolu_1');
  expect(await hook).toEqual({ classic: 'beneath' });
});
