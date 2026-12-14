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
  return { handlers, $, calls, reports, panes, closed, next, logs, mode };
}
const ask = (id: string, extra: Record<string, unknown> = {}) => ({ tool: 'Write', input: { file_path: '/w/' + id }, tool_use_id: id, approver: 'person', ...extra });
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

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

// The Auto -> Manual -> Auto regression. Core's `tool.check` verdict `ask` is reached before the mode's decider runs (in
// auto mode, the classifier). The plugin never holds or answers it, in any mode: the verdict goes back untouched, and
// the mode decides as it would without Ours. Nothing reads or keeps the mode, so no mode can survive a switch or session.
it('in every mode, and across Auto -> Manual -> Auto, the check hands each ask back unchanged: nothing held, drawn or asked in Ours', async () => {
  const mode = { value: 'auto' as unknown };
  const h = holding(() => ({ decision: 'allow', by: 'app' }), true, mode);
  for (const value of ['auto', 'default', 'auto', 'acceptEdits', 'plan', 'auto', new Error('no engine state'), undefined, 'dontAsk', 'bypassPermissions']) {
    mode.value = value;
    const id = `toolu_${String(value)}`.replace(/\W/g, '_');
    expect(await h.handlers['tool.check'](h.$, ask(id), h.next('ask'))).toEqual({ decision: 'ask', reason: 'core' });
  }
  await tick();
  expect(h.panes).toEqual([]);
  expect(h.calls.filter(argv => argv.includes('claude-permission-wait') || argv.includes('claude-permission-decide'))).toEqual([]);
  expect(h.reports.flatMap(r => r.permissions ?? [])).toEqual([]);
  // The plugin registers nothing that could hold a call for a person or draw its own prompt.
  expect(Object.keys(h.handlers).filter(name => ['tool.judge', 'state.set', 'ui.render', 'ui.close'].includes(name))).toEqual([]);
});

it('a new session in auto mode after a manual one asks nothing in Ours before Claude prompts', async () => {
  const manual = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app' }));
  await manual.check('toolu_s1', A);
  expect(await manual.prompt(A)).toEqual({ decision: { behavior: 'allow' } });
  vi.resetModules();
  // @ts-expect-error plain ESM plugin module without types
  ({ register } = await import('../contrib/claude-native/hooks/register.js'));
  const fresh = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app' }), 'auto');
  expect(await fresh.check('toolu_s2', A)).toEqual({ decision: 'ask', reason: 'core' });
  await tick();
  expect(fresh.calls.filter(argv => argv.includes('claude-permission-wait'))).toEqual([]);
  expect(fresh.mirrored()).toEqual([]);
});

// The native path: Claude's own prompt, raced by the classic PermissionRequest hook and bound to its exact call.
// `check(id, input)` starts that call as the engine does: `tool.call` first, its `tool.check` inside it; the call then
// stays in flight until `call(id)` ends it (after `run(id)` when Claude ran it).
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
      if (argv[0] === 'sleep') await tick();
      return { exitCode: 0, stdout: '', stderr: '' };
    } },
    ui: { log: (line: string) => { logs.push(line); }, open: async ({ id }: { id: string }) => { panes.push(id); return { isPlaced: true }; }, close: async () => {}, panes: async () => [] },
    clock: { sleep: async () => {} },
    state: { get: async () => ({ value: mode, version: 1 }) },
  };
  const next = (signal = new AbortController().signal) => Object.assign(async () => ({ classic: 'beneath' }), { signal });
  // Each call in flight: how to end it, its settled `tool.call`, and how often its check reached the engine's verdict.
  const flights = new Map<string, { end: (result: () => Promise<unknown>) => void; done: Promise<unknown>; checked: () => boolean }>();
  const check = (id: string, input: Record<string, unknown>, extra: Record<string, unknown> = {},
    options: { signal?: AbortSignal; core?: Record<string, unknown>; tool?: string } = {}) => {
    const signal = options.signal ?? new AbortController().signal;
    let verdict!: (v: unknown) => void, end!: (result: () => Promise<unknown>) => void, checked = false;
    const result = new Promise(resolve => { verdict = resolve; });
    const ending = new Promise<() => Promise<unknown>>(resolve => { end = resolve; });
    const tool = options.tool ?? 'Write';
    const done = handlers['tool.call']($, { tool, input, tool_use_id: id }, Object.assign(async () => {
      verdict(await handlers['tool.check']($, { tool, input, tool_use_id: id, approver: 'person', ...extra },
        Object.assign(async () => { checked = true; return options.core ?? { decision: 'ask', reason: 'core' }; }, { signal })));
      return (await ending)();
    }, { signal }));
    flights.set(id, { end, done, checked: () => checked });
    return result;
  };
  const checked = (id: string) => flights.get(id)!.checked();
  const prompt = (input: Record<string, unknown>, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    handlers['classic.PermissionRequest']($, { hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: input, permission_mode: mode, ...extra }, next(signal));
  const run = (id: string) => handlers['tool.run']($, { tool: 'Write', tool_use_id: id }, async () => 'ran');
  const call = (id: string, result: () => Promise<unknown> = async () => ({ result: 'ok' })) => {
    const flight = flights.get(id)!;
    flight.end(result);
    return flight.done;
  };
  const mirrored = () => (reports.at(-1)?.permissions ?? []).filter((a: any) => a.toolUseId.startsWith('perm-'));
  const outcomes = () => (reports.at(-1)?.permissionOutcomes ?? []).filter((o: any) => o.toolUseId.startsWith('perm-'));
  return { handlers, $, calls, reports, logs, panes, check, checked, prompt, run, call, mirrored, outcomes };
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

// Admission: identical calls are admitted one at a time by their exact tool_use_ids, so at most one prompt for given
// arguments is ever open and each prompt binds to exactly one call. Waiting is scheduling only: nothing is asked.
it('an identical call waits before its check until the first settles; each prompt then binds to its own call, never a stale card', async () => {
  const m = mirroring(id => id.startsWith('perm-2-') ? { toolUseId: id, decision: 'allow', by: 'app' } : undefined);
  expect(await m.check('toolu_1', A)).toEqual({ decision: 'ask', reason: 'core' });
  const first = m.prompt(A);
  await tick();
  const firstId = m.mirrored()[0].toolUseId;
  // The identical call is not checked (so not classified or prompted) while the first is in flight.
  const second = m.check('toolu_2', A);
  await tick(); await tick();
  expect(m.checked('toolu_2')).toBe(false);
  // Waiting asks nobody: no request, waiter or pane for it.
  expect(m.mirrored().map((a: any) => a.toolUseId)).toEqual([firstId]);
  expect(m.panes).toEqual([]);
  // Yes in Claude's prompt: the exact first call runs and retires its own request; the second is still waiting.
  await m.run('toolu_1');
  expect(await first).toEqual({ classic: 'beneath' });
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: firstId, outcome: 'approved', decidedBy: 'terminal' }]);
  expect(m.checked('toolu_2')).toBe(false);
  // The first call settles: the second is admitted, checked as usual, and its prompt binds to it alone.
  await m.call('toolu_1');
  expect(await second).toEqual({ decision: 'ask', reason: 'core' });
  expect(await m.prompt(A)).toEqual({ decision: { behavior: 'allow' } });
  await tick();
  const [card] = m.mirrored();
  expect(card).toMatchObject({ decided: 'app' });
  expect(card.toolUseId).toMatch(/^perm-2-/);
  await m.run('toolu_2');
  await m.call('toolu_2');
  await tick();
  expect(m.mirrored()).toEqual([]);
  expect(m.outcomes()).toEqual([
    { toolUseId: firstId, outcome: 'approved', decidedBy: 'terminal' },
    { toolUseId: card.toolUseId, outcome: 'approved', decidedBy: 'app' },
  ]);
  expect(JSON.stringify(m.reports)).not.toContain('unattributed');
});

it('in auto mode identical calls are admitted in turn and each reaches its own check: the classifier decides each, untouched', async () => {
  const m = mirroring(id => ({ toolUseId: id, decision: 'deny', by: 'app' }), 'auto');
  // The first is put to the person; the App's deny binds to that exact call.
  expect(await m.check('toolu_1', A)).toEqual({ decision: 'ask', reason: 'core' });
  const second = m.check('toolu_2', A, {}, { core: { decision: 'ask', reason: 'core-2' } });
  await tick();
  expect(m.checked('toolu_2')).toBe(false);
  expect(await m.prompt(A)).toEqual({ decision: { behavior: 'deny', message: 'Denied in Ours App' } });
  const id = m.mirrored()[0].toolUseId;
  await m.call('toolu_1', async () => ({ isError: true }));
  // The second gets the engine's own verdict for it, unchanged; the classifier then settles it with no prompt.
  expect(await second).toEqual({ decision: 'ask', reason: 'core-2' });
  expect(m.checked('toolu_2')).toBe(true);
  await m.run('toolu_2');
  await m.call('toolu_2');
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: id, outcome: 'denied', decidedBy: 'app' }]);
  expect(m.panes).toEqual([]);
});

it('identical calls queue in order: each waits for the one before it, and a refused call releases the next', async () => {
  const m = mirroring();
  await m.check('toolu_1', A);
  const second = m.check('toolu_2', A);
  const third = m.check('toolu_3', A);
  await tick();
  expect([m.checked('toolu_2'), m.checked('toolu_3')]).toEqual([false, false]);
  // Refused (No in Claude's prompt): the call ends without running, and its admission is released all the same.
  await m.call('toolu_1', async () => ({ isError: true }));
  await second;
  await tick();
  expect([m.checked('toolu_2'), m.checked('toolu_3')]).toEqual([true, false]);
  await m.call('toolu_2', async () => { throw new Error('tool failed'); }).catch(() => undefined);
  await third;
  expect(m.checked('toolu_3')).toBe(true);
  await m.call('toolu_3');
});

it('an interruption ends the wait: the waiting call records nothing, and the first call\'s prompt stays bound and answerable', async () => {
  const m = mirroring();
  await m.check('toolu_1', A);
  const first = m.prompt(A);
  await tick();
  const controller = new AbortController();
  const second = m.check('toolu_2', A, {}, { signal: controller.signal });
  await tick();
  expect(m.checked('toolu_2')).toBe(false);
  controller.abort();
  await second;
  await m.call('toolu_2', async () => ({ isError: true }));
  await tick();
  expect(m.mirrored()).toEqual([expect.objectContaining({ answerable: true })]);
  await m.run('toolu_1');
  expect(await first).toEqual({ classic: 'beneath' });
  await tick();
  expect(m.outcomes()).toEqual([expect.objectContaining({ outcome: 'approved', decidedBy: 'terminal' })]);
  await m.call('toolu_1');
});

it('only identical calls wait: other arguments or another tool are admitted at once, and a dry-run check is never held or recorded', async () => {
  const m = mirroring();
  await m.check('toolu_1', A);
  expect(await m.check('toolu_b', B)).toEqual({ decision: 'ask', reason: 'core' });
  expect(await m.check('toolu_e', A, {}, { tool: 'Edit' })).toEqual({ decision: 'ask', reason: 'core' });
  // `$.tool.check` runs the check chain with no call around it: answered at once, and no row is left behind for it.
  expect(await m.handlers['tool.check'](m.$, { tool: 'Write', input: A, tool_use_id: 'toolu_dry', approver: 'person' },
    Object.assign(async () => ({ decision: 'ask', reason: 'dry' }), { signal: new AbortController().signal }))).toEqual({ decision: 'ask', reason: 'dry' });
  // So the prompt for A still binds to toolu_1 alone.
  void m.prompt(A);
  await tick();
  expect(m.mirrored()).toEqual([expect.objectContaining({ answerable: true })]);
  await m.run('toolu_1');
  await tick();
  expect(m.outcomes()).toEqual([expect.objectContaining({ outcome: 'approved', decidedBy: 'terminal' })]);
  for (const id of ['toolu_1', 'toolu_b', 'toolu_e']) await m.call(id);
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
  await m.check('toolu_r', B, {}, { core: { decision: 'ask', reason: 'core', rule: 'Write(/w/*)' } });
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

it('with neither a child process nor the clock able to wait, a failing waiter parks without spinning, stays answerable, and the next event retries it', async () => {
  let decided: object | undefined;
  const m = mirroring();
  const run = m.$.process.run;
  m.$.process.run = async (argv: string[], init?: any) => {
    if (argv[0] === 'sleep') { m.calls.push(argv); throw new Error('spawn sleep ENOENT'); }
    if (argv.includes('claude-permission-wait')) {
      m.calls.push(argv);
      if (!decided) throw new Error('waiter failed');
      return { exitCode: 0, stdout: JSON.stringify(decided) + '\n', stderr: '' };
    }
    return run(argv, init);
  };
  m.$.clock = {};
  const waits = () => m.calls.filter(argv => argv.includes('claude-permission-wait')).length;
  await m.check('toolu_p', A);
  const hook = m.prompt(A);
  await tick(); await tick(); await tick();
  // Timers still run (no microtask spin) and the parked wait does not retry the waiter by itself.
  expect(waits()).toBe(1);
  expect(m.reports.some(r => r.permissions.some((p: any) => p.answerable === true && p.reconnecting === true))).toBe(true);
  expect(m.reports.some(r => r.permissions.some((p: any) => p.handedBack || p.decided))).toBe(false);
  // The next engine event in the session wakes it for exactly one more attempt, which finds the App's answer.
  decided = { toolUseId: m.mirrored()[0].toolUseId, decision: 'allow', by: 'app' };
  await m.handlers['tool.run'](m.$, { tool: 'Read', tool_use_id: 'toolu_unrelated' }, async () => 'ran');
  expect(await hook).toEqual({ decision: { behavior: 'allow' } });
  expect(waits()).toBe(2);
  await m.run('toolu_p');
  await m.call('toolu_p');
});

it('an App-only answer reported by the watcher completes a mirrored prompt that cannot wait, exactly once', async () => {
  const m = mirroring();
  const lines: string[] = [];
  let push: (() => void) | undefined;
  m.$.process.spawn = () => (async function* () {
    for (;;) { while (lines.length) yield { stream: 'stdout', text: lines.shift()! }; await new Promise<void>(r => (push = r)); }
  })();
  m.$.env = { get: async () => undefined };
  m.$.prompt = { submit: async () => ({}) };
  const run = m.$.process.run;
  m.$.process.run = async (argv: string[], init?: any) => {
    if (argv[0] === 'sleep') throw new Error('spawn sleep ENOENT');
    if (argv.includes('claude-permission-wait')) { m.calls.push(argv); throw new Error('waiter failed'); }
    return run(argv, init);
  };
  m.$.clock = {};
  await m.handlers['session.start'](m.$, { isInteractive: true, surface: 'repl' }, async () => 'started');
  await m.check('toolu_app', A);
  const hook = m.prompt(A);
  await tick(); await tick();
  const id = m.mirrored()[0].toolUseId;
  lines.push(`decided ${JSON.stringify({ toolUseId: id, decision: 'allow', by: 'app' })}\n`);
  push?.();
  expect(await hook).toEqual({ decision: { behavior: 'allow' } });
  expect(m.calls.filter(argv => argv.includes('claude-permission-wait'))).toHaveLength(1);
  expect(m.calls.some(argv => argv.includes('claude-permission-decide'))).toBe(false);
  // A repeated or foreign report changes nothing: the request was already answered.
  lines.push(`decided ${JSON.stringify({ toolUseId: id, decision: 'deny', by: 'app' })}\n`);
  lines.push(`decided ${JSON.stringify({ toolUseId: 'perm-other', decision: 'allow', by: 'app' })}\n`);
  push?.();
  await m.run('toolu_app');
  await m.call('toolu_app');
  await tick();
  expect(m.outcomes()).toEqual([{ toolUseId: id, outcome: 'approved', decidedBy: 'app' }]);
});

// Parity with Claude's own choices: each received suggestion is offered on its own and echoed exactly when chosen.
it('Claude\'s suggestions are offered one by one; the chosen entry is echoed exactly as updatedPermissions', async () => {
  const rules = { type: 'addRules', rules: [{ toolName: 'Write', ruleContent: '/w/**' }], behavior: 'allow', destination: 'localSettings' };
  const folder = { type: 'addDirectories', directories: ['/w/lib'], destination: 'session' };
  const block = { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'session' };
  const bypass = { type: 'setMode', mode: 'bypassPermissions', destination: 'session' };
  const m = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app', suggestion: 1 }));
  await m.check('toolu_1', A);
  const hook = m.prompt(A, { permission_suggestions: [rules, folder, block, bypass] });
  await tick();
  const [ask] = m.mirrored();
  expect(ask).toMatchObject({ answerable: true, feedback: true, stop: true, more: true, suggestions: [
    { type: 'addRules', items: ['Write(/w/**)'], destination: 'localSettings' },
    { type: 'addDirectories', items: ['/w/lib'], destination: 'session' }] });
  // Index 1 of the offered list is the folder entry: exactly it is applied, never the rules or the others.
  expect(await hook).toEqual({ decision: { behavior: 'allow', updatedPermissions: [folder] } });
  await m.run('toolu_1');
  await m.call('toolu_1');
});

it('Deny with a note sends the note to Claude; Deny and stop interrupts; an unoffered index applies nothing', async () => {
  const note = mirroring(id => ({ toolUseId: id, decision: 'deny', by: 'app', message: 'Run the tests with pnpm instead' }));
  await note.check('toolu_1', A);
  expect(await note.prompt(A)).toEqual({ decision: { behavior: 'deny', message: 'Run the tests with pnpm instead' } });
  await note.call('toolu_1', async () => ({ isError: true }));
  const stop = mirroring(id => ({ toolUseId: id, decision: 'deny', by: 'app', stop: true }));
  await stop.check('toolu_1', A);
  expect(await stop.prompt(A)).toEqual({ decision: { behavior: 'deny', interrupt: true, message: 'Denied in Ours App' } });
  await stop.call('toolu_1', async () => ({ isError: true }));
  const stray = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app', suggestion: 4 }));
  await stray.check('toolu_1', A);
  expect(await stray.prompt(A, { permission_suggestions: [{ type: 'addDirectories', directories: ['/w'], destination: 'session' }] }))
    .toEqual({ decision: { behavior: 'allow' } });
  await stray.run('toolu_1');
  await stray.call('toolu_1');
});

// Saved-effect readback: what the chosen suggestion's destination file holds after the call, never the request alone.
it('an App-chosen durable suggestion settles with what its settings file holds afterwards', async () => {
  const rules = { type: 'addRules', rules: [{ toolName: 'Write', ruleContent: '/w/**' }], behavior: 'allow', destination: 'localSettings' };
  for (const [file, saved] of [[{ permissions: { allow: ['Write(/w/**)'] } }, 'confirmed'], [{ permissions: { allow: [] } }, 'unchanged']] as const) {
    const m = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app', suggestion: 0 }));
    const reads: string[] = [];
    m.$.settings.read = async ({ source }: { source?: string } = {}) => { reads.push(String(source)); return source === 'local' ? file : {}; };
    await m.check('toolu_1', A);
    expect(await m.prompt(A, { permission_suggestions: [rules] })).toEqual({ decision: { behavior: 'allow', updatedPermissions: [rules] } });
    const id = m.mirrored()[0].toolUseId;
    await m.run('toolu_1');
    await m.call('toolu_1');
    await tick(); await tick();
    expect(reads).toContain('local');
    // The plugin's outcome list is module-wide: this request's own row.
    expect(m.outcomes().filter((o: any) => o.toolUseId === id)).toEqual([{ toolUseId: id, outcome: 'approved', decidedBy: 'app', saved, where: 'localSettings' }]);
  }
});

it('a session suggestion is reported as kept for the session only, with no settings read', async () => {
  const folder = { type: 'addDirectories', directories: ['/w/lib'], destination: 'session' };
  const m = mirroring(id => ({ toolUseId: id, decision: 'allow', by: 'app', suggestion: 0 }));
  let reads = 0;
  m.$.settings.read = async (args: { source?: string } = {}) => { if (args.source) reads++; return {}; };
  await m.check('toolu_1', A);
  await m.prompt(A, { permission_suggestions: [folder] });
  const id = m.mirrored()[0].toolUseId;
  await m.run('toolu_1');
  await m.call('toolu_1');
  await tick(); await tick();
  expect(m.outcomes().filter((o: any) => o.toolUseId === id)).toEqual([{ toolUseId: id, outcome: 'approved', decidedBy: 'app', saved: 'session', where: 'session' }]);
  expect(reads).toBe(0);
});

// R10: a saved default is confirmed only by the exact value under the command's key, never a substring or another model's.
it('a saved default is confirmed by the exact value only: high is not xhigh, another model\'s effort is not this one\'s', async () => {
  const { savedDefault } = await import('../contrib/claude-native/hooks/register.js') as any;
  const files = (user: object) => ({ user, project: {}, local: {} });
  const fake = (user: object) => ({ settings: { read: async ({ source }: { source: string }) => (files(user) as any)[source] }, clock: { sleep: async () => {} } });
  // high requested; the file holds xhigh before and after: nothing holds high.
  expect(await savedDefault(fake({ effortLevel: 'xhigh' }), 'effort', 'high', files({ effortLevel: 'xhigh' }), 'claude-sonnet-5-5')).toEqual({ state: 'unchanged' });
  // Exactly the same value, held before and after: already the default.
  expect(await savedDefault(fake({ effortLevel: 'high' }), 'effort', 'high', files({ effortLevel: 'high' }), 'claude-sonnet-5-5'))
    .toEqual({ state: 'confirmed', already: true, source: 'user', key: 'effortLevel' });
  // Changed by the run to exactly the value.
  expect(await savedDefault(fake({ effortLevel: 'high' }), 'effort', 'high', files({ effortLevel: 'low' }), 'claude-sonnet-5-5'))
    .toEqual({ state: 'confirmed', source: 'user', key: 'effortLevel' });
  // Kept per model: only this session's model entry counts.
  const perModel = { effort: { 'claude-opus-5-5': 'high', 'claude-sonnet-5-5': 'medium' } };
  expect(await savedDefault(fake(perModel), 'effort', 'high', files(perModel), 'claude-sonnet-5-5')).toEqual({ state: 'unchanged' });
  expect(await savedDefault(fake(perModel), 'effort', 'high', files(perModel), 'claude-opus-5-5'))
    .toEqual({ state: 'confirmed', already: true, source: 'user', key: 'effort' });
  // A per-model entry with no known session model proves nothing.
  expect(await savedDefault(fake(perModel), 'effort', 'high', files(perModel), undefined)).toEqual({ state: 'unchanged' });
  // /model: the exact name only; a longer name containing it is not it.
  expect(await savedDefault(fake({ model: 'claude-sonnet-5-5' }), 'model', 'sonnet', files({ model: 'claude-sonnet-5-5' }))).toEqual({ state: 'unchanged' });
  expect(await savedDefault(fake({ model: 'sonnet' }), 'model', 'sonnet', files({}))).toEqual({ state: 'confirmed', source: 'user', key: 'model' });
});

it('hooks each streaming event with an async generator, which Claude Code requires to load the plugin at all', async () => {
  // Claude Code refuses the whole plugin when a turn.step or process.spawn hook is a plain function (nightly.12).
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
  const streaming = ['turn.step', 'process.spawn'].filter(name => handlers[name]);
  expect(streaming).toContain('turn.step');
  for (const name of streaming) expect(handlers[name].constructor.name, name).toBe('AsyncGeneratorFunction');
});

it('passes every turn.step chunk and the result through unchanged while it observes the main loop effort', async () => {
  const handlers: Record<string, Function> = {};
  register(collect(handlers));
  const next = async function* () { yield { text: 'a' }; yield { text: 'b' }; return { done: true }; };
  const seen: unknown[] = [];
  const stream = handlers['turn.step']({}, { effort: 'high' }, next);
  let step = await stream.next();
  while (!step.done) { seen.push(step.value); step = await stream.next(); }
  expect(seen).toEqual([{ text: 'a' }, { text: 'b' }]);
  expect(step.value).toEqual({ done: true });
});

it('reports the transcript watermark only once Claude has stored the appended row, passing its result or rejection through', async () => {
  const h = holding(() => undefined);
  // The session as stored: the appended row joins it only when Claude's own append (next) completes.
  const stored = [{ uuid: 'earlier' }];
  (h.$ as any).session.messages = async () => stored.slice(-1);
  const deferred = () => { let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
    const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  const append = (uuid: string, next: () => Promise<unknown>, agentId?: string) =>
    h.handlers['session.append'](h.$, { agentId, uuid, message: { type: 'assistant', content: [] }, origin: { kind: 'model' } }, next);

  const pending = deferred();
  const appended = append('row-1', () => pending.promise.then(value => { stored.push({ uuid: 'row-1' }); return value; }));
  await tick();
  // Nothing is reported while the row is not stored: a report now could only name the row before it.
  expect(h.reports).toEqual([]);
  const result = { uuid: 'row-1', message: { type: 'assistant', content: [] } };
  pending.resolve(result);
  expect(await appended).toBe(result);
  await tick();
  expect(h.reports.at(-1)?.lastMessageId).toBe('row-1');
  expect(h.reports.map(r => r.lastMessageId)).not.toContain('earlier');

  // A refused append is passed through unchanged and reports nothing.
  const count = h.reports.length;
  const refused = Error('append refused');
  await expect(append('row-2', async () => { throw refused; })).rejects.toBe(refused);
  await tick();
  expect(h.reports).toHaveLength(count);

  // A denied append stores nothing: its answer is passed through and reports nothing.
  const denied = { deny: 'not kept' };
  expect(await append('row-3', async () => denied)).toBe(denied);
  await tick();
  expect(h.reports).toHaveLength(count);

  // A subagent's row is passed through and reports nothing, as before.
  const sub = { uuid: 'sub-1' };
  expect(await append('sub-1', async () => sub, 'agent-7')).toBe(sub);
  await tick();
  expect(h.reports).toHaveLength(count);
});
