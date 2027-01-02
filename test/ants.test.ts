import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { antsConfigPath, antsRoot, CONFIG_TEMPLATE, ITSELF, parseAntsConfig, type AntsConfig } from '../src/ants/config.js';
import { registerAntsCommands } from '../src/ants/cli.js';
import { launchClaude, roundEnvironment, type Launch, type LaunchRequest, type LaunchResult } from '../src/ants/launch.js';
import { AntsManager } from '../src/ants/manager.js';
import { deliveryText, parseOutcomes, roundPrompt, roundSystem, roundTools } from '../src/ants/prompts.js';
import { buildReport, renderReport } from '../src/ants/report.js';
import { MAX_KNOWN, accept, dueAt, runRound, similar } from '../src/ants/rounds.js';
import { claimRound, readJournal, readState, updateState, type Finding } from '../src/ants/state.js';
import { readUsage, recordUsage, usageGate } from '../src/ants/usage.js';
import type { ReminderAttempt } from '../src/session/arbiter.js';
import { turnResult, type PromptOrigin, type TurnResult } from '../src/session/types.js';

const MIN = 60_000, HOUR = 60 * MIN;
const START = Date.parse('2027-01-10T12:00:00Z');
const RESET = '2027-01-10T15:00:00.000Z', WEEK_RESET = '2027-01-14T00:00:00.000Z';
let root: string, now: number;
const saved = { home: process.env.OURS_FLEET_HOME, claude: process.env.OURS_FLEET_CLAUDE_BIN };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ours-ants-'));
  process.env.OURS_FLEET_HOME = root;
  now = START;
});
afterEach(() => {
  for (const [name, value] of [['OURS_FLEET_HOME', saved.home], ['OURS_FLEET_CLAUDE_BIN', saved.claude]] as const)
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  rmSync(root, { recursive: true, force: true });
});

const configure = (text: string) => { mkdirSync(antsRoot(), { recursive: true }); writeFileSync(antsConfigPath(), text); return parseAntsConfig(text); };
const ON = 'enabled: true\nants:\n  memory: {interval: 1h}\n';
const raw = (over: Record<string, unknown> = {}) => ({
  key: 'promise:report', severity: 'high', title: 'The weekly report was promised and never sent',
  detail: 'Promised on Monday.', evidence: 'message of 2027-01-04', why: 'The Owner waits for it.', ...over,
});
const USAGE = { fiveHour: 10, weekly: 20 };
const launched = (findings: unknown[] = [], over: Partial<LaunchResult> = {}): LaunchResult => ({
  status: 'ok', findings, tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }, costUsd: 0.01, turns: 2, usageStart: USAGE, usage: USAGE, ...over,
});
const collected = (digest?: string) => async () => ({ text: 'data', ...(digest ? { digest } : {}) });

/** An agent session that records what reaches it and answers when told to. */
function recipient() {
  const turns: Array<{ text: string; origin: PromptOrigin; finish(result: TurnResult): Promise<void> }> = [];
  let busy = false;
  return {
    turns, setBusy(value: boolean) { busy = value; },
    async tryReminder(text: string, origin: PromptOrigin, beforeQueue: () => boolean, releaseGuard: () => boolean): Promise<ReminderAttempt> {
      if (busy) return { state: 'busy' };
      if (!beforeQueue() || !releaseGuard()) return { state: 'unavailable', error: 'declined', admitted: false };
      let settle!: (result: TurnResult) => void;
      const completion = new Promise<TurnResult>(resolve => { settle = resolve; });
      turns.push({ text, origin, async finish(result) { settle(result); await new Promise(resolve => setImmediate(resolve)); } });
      return { state: 'admitted', queued: { promptId: `p${turns.length}`, queuedBehind: 0, completion } };
    },
  };
}
function manager(agent: ReturnType<typeof recipient>, launch: Launch = async () => launched([raw()]), role = 'Assistant', log: string[] = []) {
  const created = new AntsManager(role, agent, {
    now: () => now, log: line => log.push(line), setTimer: () => 1, clearTimer: () => {}, launch, collect: collected(),
  });
  return { tick: async () => { await created.tick(); await created.idle(); }, manager: created, log };
}
const answer = (text: string, over: Record<string, unknown> = {}) => {
  const ids = [...text.matchAll(/^### (n-[0-9a-f]{8}) /gm)].map(match => match[1]!);
  return turnResult(true, 'completed', undefined, `Checked.\n\`\`\`json\n${JSON.stringify({ notes: ids.map(id => ({ id, result: 'told_owner', critical: false, comment: 'sent a message', ...over })) })}\n\`\`\``);
};

describe('configuration', () => {
  it('ships switched off and valid, with the documented defaults', () => {
    const config = parseAntsConfig(CONFIG_TEMPLATE);
    expect(config.enabled).toBe(false);
    expect(config.ants.map(ant => [ant.name, ant.recipient])).toEqual([
      ...['agent', 'context', 'memory-files', 'corrections', 'questions'].map(name => [name, ITSELF]),
      ...['mission', 'waiting', 'fleet', 'ours', 'memory', 'health', 'scout'].map(name => [name, 'Assistant'])]);
    expect(new Set(config.ants.map(ant => `${ant.model} ${ant.effort}`))).toEqual(new Set(['claude-haiku-5-5 low']));
    expect(config.limits).toMatchObject({ roundsPerDay: 150, findingsPerDay: 20, handoverIntervalMs: HOUR });
    expect(parseAntsConfig('enabled: false\nbuilt_in: all\n')).toEqual(config);
  });

  it('leaves a file written for 3.2 as it was: the same ants, limits and pace, and its own names', () => {
    const config = parseAntsConfig('enabled: true\n');
    expect(config.ants.map(ant => [ant.name, ant.intervalMs, ant.recipient])).toEqual([['memory', HOUR, 'Assistant'], ['health', 30 * MIN, 'Assistant'], ['scout', 6 * HOUR, 'Assistant']]);
    expect(config.limits).toMatchObject({ roundsPerDay: 80, findingsPerDay: 10, handoverIntervalMs: MIN });
    const own = parseAntsConfig('ants:\n  context: {task: Measure it, interval: 3h}\n  questions: {}\n').ants;
    expect(own).toMatchObject([{ kind: 'custom', name: 'context', recipient: 'Assistant', task: 'Measure it' }, { kind: 'questions', recipient: ITSELF }]);
    expect(roundTools(own[0]!)).toContain('Bash');
    expect(() => parseAntsConfig('built_in: all\nants: {context: {task: x}}')).toThrow(/no model is asked/);
    expect(() => parseAntsConfig('built_in: some')).toThrow(/all or listed/);
  });

  it('lets one ant differ from the defaults and accepts custom ones with a task', () => {
    const config = parseAntsConfig('model: claude-sonnet-5-6\nants:\n  memory: {recipient: Other, effort: high}\n  docs: {interval: 2h, task: Look at the docs}\n');
    expect(config.ants[0]).toMatchObject({ model: 'claude-sonnet-5-6', recipient: 'Other', effort: 'high' });
    expect(config.ants[1]).toMatchObject({ name: 'docs', task: 'Look at the docs', intervalMs: 2 * HOUR, recipient: 'Assistant' });
  });

  it.each([
    ['enabled: yes please', /true or false/], ['modle: x', /unknown key/], ['model: --help', /invalid model/], ['effort: huge', /must be one of/],
    ['ants: {memory: {interval: 1m}}', /below the minimum/], ['ants: {docs: {}}', /needs 'task'/], ['ants: {"../x": {task: t}}', /lower-case/],
    ['ants: {health: {repositories: ["--repo"]}}', /owner\/name/], ['limits: {rounds_per_day: 0}', /whole number/], ['a: [', /not valid YAML/],
  ])('refuses %s', (text, message) => { expect(() => parseAntsConfig(text)).toThrow(message); });
});

describe('switched off', () => {
  it.each([['no file', undefined], ['enabled: false', 'enabled: false\n'], ['a broken file', 'enabled: true\nnonsense: 1\n']])(
    'starts nothing and writes nothing with %s', async (_name, text) => {
      if (text) configureRaw(text);
      const agent = recipient();
      let launches = 0;
      const { tick, log } = manager(agent, async () => { launches++; return launched([raw()]); });
      for (let i = 0; i < 5; i++) { await tick(); now += HOUR; }
      expect([launches, agent.turns.length]).toEqual([0, 0]);
      expect(existsSync(antsRoot()) ? readdirSync(antsRoot()) : []).toEqual(text ? ['config.yaml'] : []);
      expect(log).toHaveLength(text?.includes('nonsense') ? 1 : 0);
    });
  const configureRaw = (text: string) => { mkdirSync(antsRoot(), { recursive: true }); writeFileSync(antsConfigPath(), text); };

  it('ends the running round and hands over nothing more once it is disabled', async () => {
    configure(ON);
    const agent = recipient();
    let aborted = false;
    const { manager: ants } = manager(agent, request => new Promise(resolve => {
      request.signal!.addEventListener('abort', () => { aborted = true; resolve({ status: 'stopped', findings: [] }); });
    }));
    await ants.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    configure('enabled: false\n');
    await ants.tick(); await ants.idle();
    expect(aborted).toBe(true);
    expect(claimRound('x', now)).toBeTypeOf('function');
  });
});

describe('rounds', () => {
  const only = (text = ON) => { const config = configure(text); return { config, ant: config.ants[0]! }; };

  it('launches with the configured model and records tokens, time and usage', async () => {
    const { config, ant } = only();
    const requests: LaunchRequest[] = [];
    const outcome = await runRound(ant, config, { now: () => now, log: () => {}, collect: collected('a'), launch: async request => { requests.push(request); now += 9_000; return launched([raw()]); } });
    expect(outcome).toMatchObject({ state: 'done', accepted: [{ title: raw().title, recipient: 'Assistant' }] });
    expect(requests[0]).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low', timeoutMs: 10 * MIN });
    expect(existsSync(requests[0]!.cwd)).toBe(false);
    expect(readJournal().entries).toMatchObject([
      { type: 'start', ant: 'memory' },
      { type: 'round', ant: 'memory', status: 'ok', durationMs: 9_000, tokens: { output: 20 }, usageBefore: USAGE, usageAfter: USAGE, findings: 1 },
      { type: 'finding', finding: { severity: 'high', key: 'promise-report' } },
    ]);
    expect(statSync(join(antsRoot(), 'state.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(antsRoot(), 'journal-2027-01.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('does not ask the model again while nothing changed, but looks once a day', async () => {
    const { config, ant } = only();
    let launches = 0;
    const go = () => runRound(ant, config, { now: () => now, log: () => {}, collect: collected('same'), launch: async () => { launches++; return launched(); } });
    await go(); now += HOUR;
    expect(await go()).toEqual({ state: 'unchanged' });
    now += 24 * HOUR;
    await go();
    expect(launches).toBe(2);
  });

  it('keeps the daily cap in a rolling day and across restarts', async () => {
    const { config, ant } = only('enabled: true\nlimits: {rounds_per_day: 2}\nants: {memory: {interval: 5m}}\n');
    let launches = 0;
    const agent = recipient();
    for (let i = 0; i < 40; i++) { await manager(agent, async () => { launches++; return launched(); }).tick(); now += 10 * MIN; }
    expect(launches).toBe(2);
    expect(await runRound(ant, config, { now: () => now, log: () => {} })).toMatchObject({ state: 'skipped', reason: 'rounds_per_day' });
    expect(readJournal().entries.filter(entry => entry.type === 'skip')).toHaveLength(1);
    now = START + 24 * HOUR + MIN;
    await manager(agent, async () => { launches++; return launched(); }).tick();
    expect(launches).toBe(3);
  });

  it('never overlaps, whoever starts the second round, and takes over from a dead process', async () => {
    const { config, ant } = only();
    let end!: () => void;
    const first = runRound(ant, config, { now: () => now, log: () => {}, collect: collected(), launch: () => new Promise(resolve => { end = () => resolve(launched()); }) });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await runRound(ant, config, { now: () => now, log: () => {} })).toEqual({ state: 'busy' });
    end(); await first;
    writeFileSync(join(antsRoot(), 'round.json'), JSON.stringify({ pid: 2 ** 22 + 12345, token: 'x', ant: 'memory', at: '' }));
    const release = claimRound('memory', now);
    expect(release).toBeTypeOf('function');
    release!();
  });

  it('waits longer after each failure, never more than a day, and recovers', async () => {
    const { ant } = only();
    const at = (failures: number) => dueAt(ant, { version: 1, rounds: [], sent: [], known: [], pending: [], ants: { memory: { lastAt: new Date(START).toISOString(), failures } } }) - START;
    expect([0, 1, 2, 3, 20].map(at)).toEqual([HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 24 * HOUR]);
    let launches = 0;
    const { tick } = manager(recipient(), async () => { launches++; return { status: 'error', findings: [], usage: USAGE, error: 'claude: token=abcdef failed' }; });
    for (let i = 0; i < 7 * 4; i++) { await tick(); now += 15 * MIN; }
    expect(launches).toBe(3);
    expect(readState().ants.memory).toMatchObject({ failures: 3, lastError: 'claude: token=[REDACTED] failed' });
  });
});

describe('subscription usage', () => {
  const pauseAt = { fiveHour: 70, weekly: 85 }, profile = { id: 'default', selection: 'initial' };
  const agentUsage = (name: string, windows: Array<[string, number, string]>, over: { age?: number; pin?: Record<string, unknown> } = {}) => {
    const dir = join(root, '.ours-fleet', 'agents', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.subscription-pin.json'), JSON.stringify({ claude: { provider: 'claude', profileId: 'default', pinnedAt: new Date(START - 48 * HOUR).toISOString(), ...over.pin } }));
    writeFileSync(join(dir, '.subscription-usage.json'), JSON.stringify({
      windows: windows.map(([id, usedPercent, resetsAt]) => ({ id, label: id, usedPercent, resetsAt })), observedAt: new Date(now - (over.age ?? MIN)).toISOString() }));
  };
  const gate = () => usageGate(readUsage(profile, now), pauseAt, now);

  it('merges partial snapshots per window and pauses when either one is nearly used', () => {
    expect(gate()).toEqual({ state: 'unknown' });
    agentUsage('A', [['five_hour', 10, RESET]]);
    expect(gate()).toEqual({ state: 'unknown' });
    agentUsage('B', [['seven_day', 20, WEEK_RESET]], { age: HOUR });
    expect(gate()).toEqual({ state: 'ok' });
    agentUsage('C', [['seven_day', 86, WEEK_RESET]]);
    expect(gate()).toMatchObject({ state: 'over', detail: 'weekly window at 86%' });
  });

  it('believes an old high value until its window resets, and no old low value', () => {
    agentUsage('A', [['five_hour', 71, RESET], ['seven_day', 20, WEEK_RESET]], { age: 2 * HOUR });
    expect(gate().state).toBe('over');
    now = Date.parse(RESET) + MIN;
    expect(gate().state).toBe('unknown');
    now = START;
    agentUsage('A', [['five_hour', 5, RESET], ['seven_day', 20, WEEK_RESET]], { age: 2 * HOUR });
    expect(gate().state).toBe('unknown');
  });

  it('keeps the value of a window that later events leave out, counts a refusal, and reads the check of the App', () => {
    const event = (windows: Record<string, { utilization: number; resetsAt: number }>, status = 'allowed', resetsAt?: number) => ({ status, unifiedWindows: windows, ...(resetsAt ? { resetsAt } : {}) });
    recordUsage(profile, event({ seven_day: { utilization: 0.98, resetsAt: Date.parse(WEEK_RESET) / 1000 } }), now);
    now += MIN;
    recordUsage(profile, event({ five_hour: { utilization: 0.1, resetsAt: Date.parse(RESET) / 1000 } }), now);
    expect(gate()).toMatchObject({ state: 'over', detail: 'weekly window at 98%' });
    const other = { id: 'default', selection: 'second' };
    recordUsage(other, event({}, 'rejected', (now + 2 * HOUR) / 1000), now);
    expect(usageGate(readUsage(other, now + HOUR), pauseAt, now + HOUR)).toMatchObject({ state: 'over' });
    expect(usageGate(readUsage(other, now + 3 * HOUR), pauseAt, now + 3 * HOUR).state).toBe('unknown');
    const dir = join(root, '.ours-fleet', 'subscriptions', 'observed', 'claude', 'default');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.subscription-usage.json'), JSON.stringify({ windows: [{ id: 'five_hour', label: '5h', usedPercent: 91, resetsAt: RESET }], observedAt: new Date(now).toISOString() }));
    expect(usageGate(readUsage({ id: 'default', selection: 'third' }, now), pauseAt, now)).toMatchObject({ detail: '5h window at 91%' });
  });

  it('waits as long when rounds keep reporting only one of the windows', async () => {
    configure('enabled: true\nants: {memory: {interval: 5m}}\n');
    let launches = 0;
    const { tick } = manager(recipient(), async () => { launches++; return launched([], { usage: { fiveHour: 10 }, usageStart: undefined }); });
    for (let i = 0; i < 20; i++) { await tick(); now += 15 * MIN; }
    expect(launches).toBe(1);
  });

  it('ignores agents on another account, with their own credentials, or sampled before the switch', () => {
    const full: Array<[string, number, string]> = [['five_hour', 99, RESET], ['seven_day', 99, WEEK_RESET]];
    agentUsage('A', full, { pin: { profileId: 'p-other' } });
    agentUsage('B', full, { pin: { unmanaged: ['ANTHROPIC_API_KEY'] } });
    agentUsage('C', full, { pin: { pinnedAt: new Date(now).toISOString() } });
    expect(gate().state).toBe('unknown');
  });

  it('skips without a launch when nearly used, and says so once', async () => {
    configure(ON);
    agentUsage('A', [['five_hour', 90, RESET], ['seven_day', 20, WEEK_RESET]]);
    let launches = 0;
    const { tick } = manager(recipient(), async () => { launches++; return launched(); });
    for (let i = 0; i < 4; i++) { await tick(); now += 31 * MIN; }
    expect(launches).toBe(0);
    expect(readJournal().entries).toMatchObject([{ type: 'skip', reason: 'usage', detail: '5h window at 90%' }]);
  });

  it('gives an account that reports no usage one round per six hours', async () => {
    configure('enabled: true\nants: {memory: {interval: 5m}}\n');
    let launches = 0;
    const { tick } = manager(recipient(), async () => { launches++; return launched([], { usage: undefined, usageStart: undefined }); });
    for (let i = 0; i < 48; i++) { await tick(); now += 30 * MIN; }
    expect(launches).toBeGreaterThanOrEqual(3);
    expect(launches).toBeLessThanOrEqual(4);
  });
});

describe('findings', () => {
  const config = (text = ON): AntsConfig => parseAntsConfig(text);

  it('raises the same thing once: same key, or other words for the same title, until it gets worse or time passes', () => {
    const c = config(), ant = c.ants[0]!;
    expect(accept([raw()], ant, c, now).accepted).toHaveLength(1);
    expect(accept([raw({ title: 'Entirely different wording here' })], ant, c, now).held).toMatchObject([{ reason: 'duplicate' }]);
    expect(accept([raw({ key: 'other', title: 'The weekly report was promised but never sent' })], ant, c, now).held).toMatchObject([{ reason: 'duplicate' }]);
    expect(accept([raw({ severity: 'critical' })], ant, c, now).accepted).toHaveLength(1);
    expect(accept([raw({ severity: 'critical' })], ant, c, now).accepted).toHaveLength(0);
    expect(accept([raw({ severity: 'critical' })], ant, c, now + 8 * 24 * HOUR).accepted).toHaveLength(1);
    expect(similar('Disk is almost full on host', 'CI is red on main')).toBe(false);
  });

  it('journals weak ones without sending, caps a round, and survives nonsense from the model', () => {
    const c = config(), ant = c.ants[0]!;
    expect(accept([raw({ severity: 'low' })], ant, c, now)).toMatchObject({ accepted: [], held: [{ reason: 'below_severity' }] });
    expect(accept([raw({ severity: 'urgent!!', key: 'x', title: 'Some unrelated words entirely' })], ant, c, now).held).toMatchObject([{ finding: { severity: 'low' } }]);
    expect(accept([null, 7, {}, { title: '' }, 'text'], ant, c, now)).toEqual({ accepted: [], held: [] });
    const many = Array.from({ length: 9 }, (_, i) => raw({ key: `k${i}`, title: `alpha${i} beta${i} gamma${i}` }));
    expect(accept(many, ant, c, now).accepted).toHaveLength(3);
  });

  it('removes credentials before anything is stored or sent', () => {
    const c = config();
    const { accepted } = accept([raw({ detail: 'config has password=hunter2secret inside' })], c.ants[0]!, c, now);
    expect(accepted[0]!.detail).toBe('config has password=[REDACTED] inside');
    expect(readFileSync(join(antsRoot(), 'state.json'), 'utf8')).not.toContain('hunter2');
  });
});

describe('handing over', () => {
  const finding = (over: Partial<Finding> = {}): Finding => ({
    id: 'n-00000001', ant: 'memory', recipient: 'Assistant', key: 'k', severity: 'high', title: 'T', detail: 'D', evidence: 'E', at: new Date(now).toISOString(), ...over,
  });

  it('gives the agent an internal turn that never names an observer, and records its answer', async () => {
    configure(ON);
    const agent = recipient(), { tick } = manager(agent);
    await tick(); await tick();
    expect(agent.turns).toHaveLength(1);
    const { text, origin, finish } = agent.turns[0]!;
    expect(origin).toMatchObject({ kind: 'self-reminder', internal: true });
    expect(text).toContain(raw().title);
    expect(text).toContain('Not an owner message');
    expect(text).not.toMatch(/\bants?\b|муравь|haiku|memory/i);
    await finish(answer(text, { critical: true }));
    for (let i = 0; i < 5; i++) { now += HOUR; await tick(); }
    expect(agent.turns).toHaveLength(1);
    expect(readJournal().entries.filter(entry => entry.type === 'outcome')).toMatchObject([{ result: 'told_owner', critical: true, note: 'sent a message', recipient: 'Assistant' }]);
    expect(readState().known[0]!.result).toBe('told_owner');
  });

  it('waits for an idle agent without losing or multiplying the note', async () => {
    configure(ON);
    const agent = recipient(), { tick } = manager(agent);
    agent.setBusy(true);
    for (let i = 0; i < 6; i++) { await tick(); now += MIN; }
    expect(agent.turns).toHaveLength(0);
    agent.setBusy(false);
    await tick(); await tick();
    expect(agent.turns).toHaveLength(1);
    expect(readState().sent).toHaveLength(1);
  });

  it('does not repeat a completed turn whose answer is missing', async () => {
    configure(ON);
    const agent = recipient(), { tick } = manager(agent);
    await tick(); await tick();
    await agent.turns[0]!.finish(turnResult(true, 'completed', undefined, 'Told the Owner.'));
    for (let i = 0; i < 10; i++) { now += HOUR; await tick(); }
    expect(agent.turns).toHaveLength(1);
    expect(readJournal().entries.filter(entry => entry.type === 'outcome')).toMatchObject([{ result: 'unanswered' }]);
  });

  it('repeats a failed turn once, with a warning, and then gives up', async () => {
    configure(ON);
    const agent = recipient(), { tick } = manager(agent);
    await tick(); await tick();
    await agent.turns[0]!.finish(turnResult(true, 'cancelled'));
    await tick();
    expect(agent.turns).toHaveLength(1);
    now += 11 * MIN; await tick();
    expect(agent.turns).toHaveLength(2);
    expect(agent.turns[0]!.text).not.toContain('ended early');
    expect(agent.turns[1]!.text).toContain('First check what you already did');
    await agent.turns[1]!.finish(turnResult(false, 'failed'));
    for (let i = 0; i < 10; i++) { now += HOUR; await tick(); }
    expect(agent.turns).toHaveLength(2);
    expect(readState().sent).toHaveLength(1);
    expect(readState().pending).toHaveLength(0);
  });

  it('repeats at most once after the runner died in the middle of the turn', async () => {
    configure(ON);
    const agent = recipient();
    await manager(agent).tick();
    for (let restart = 0; restart < 4; restart++) { const { tick } = manager(agent); await tick(); await tick(); now += MIN; }
    expect(agent.turns).toHaveLength(2);
    expect(readJournal().entries.filter(entry => entry.type === 'held')).toMatchObject([{ reason: 'undelivered' }]);
  });

  it('holds to the daily number, keeps places for critical notes, and lets old ones expire', async () => {
    configure('enabled: true\nlimits: {findings_per_day: 2}\nants: {memory: {interval: 30d}}\n');
    const agent = recipient(), { tick } = manager(agent, async () => launched());
    updateState(now, state => {
      for (let i = 0; i < 6; i++) state.pending.push({ finding: finding({ id: `n-0000000${i}`, severity: i > 3 ? 'critical' : 'high' }), attempts: 0 });
    });
    await tick();
    const ids = [...agent.turns[0]!.text.matchAll(/^### (n-\d+)/gm)].map(match => match[1]);
    expect(ids).toEqual(['n-00000004', 'n-00000005', 'n-00000000', 'n-00000001']);
    await agent.turns[0]!.finish(answer(agent.turns[0]!.text));
    for (let i = 0; i < 26; i++) { now += HOUR; await tick(); }
    expect(agent.turns).toHaveLength(1);
    expect(readJournal().entries.filter(entry => entry.type === 'held')).toMatchObject([{ reason: 'expired' }, { reason: 'expired' }]);
  });

  it('lets two agents share one daily number without going over it', async () => {
    configure('enabled: true\nlimits: {findings_per_day: 1}\nants:\n  a: {task: x, recipient: A, interval: 30d}\n  b: {task: x, recipient: B, interval: 30d}\n');
    updateState(now, state => {
      state.pending.push({ finding: finding({ id: 'n-0000000a', ant: 'a', recipient: 'A' }), attempts: 0 }, { finding: finding({ id: 'n-0000000b', ant: 'b', recipient: 'B' }), attempts: 0 });
    });
    // Both choose before either is released to its model.
    const seen: string[] = [], release: Array<() => void> = [];
    const gate = new Promise<void>(resolve => { release.push(resolve); });
    const slow = (name: string) => ({
      async tryReminder(_text: string, _origin: PromptOrigin, before: () => boolean, guard: () => boolean): Promise<ReminderAttempt> {
        before(); await gate;
        if (!guard()) return { state: 'unavailable', error: 'declined', admitted: false };
        seen.push(name);
        return { state: 'admitted', queued: { promptId: name, queuedBehind: 0, completion: new Promise(() => {}) } };
      },
    });
    const ticks = ['A', 'B'].map(name => manager(slow(name) as never, async () => launched(), name).tick());
    await new Promise(resolve => setTimeout(resolve, 50));
    release[0]!();
    await Promise.all(ticks);
    expect(seen).toHaveLength(1);
    expect(readState().sent).toHaveLength(1);
  });

  it.each([['switched off', 'enabled: true\nants: {memory: {enabled: false}}\n'], ['given to another agent', 'enabled: true\nants: {memory: {recipient: C, interval: 30d}}\n']])(
    'withdraws a waiting note once its ant is %s, and ends its round', async (_name, next) => {
      configure(ON);
      const agent = recipient(), other = recipient();
      agent.setBusy(true);
      const mine = manager(agent);
      await mine.tick(); await mine.tick();
      expect(readState().pending).toHaveLength(1);
      configure(next);
      agent.setBusy(false);
      await manager(other, async () => launched(), 'C').tick(); await mine.tick(); await manager(other, async () => launched(), 'C').tick();
      expect([agent.turns.length, other.turns.length, readState().pending.length]).toEqual([0, 0, 0]);
      expect(readJournal().entries.filter(entry => entry.type === 'held')).toMatchObject([{ reason: 'withdrawn' }]);
      configure(ON);
      now += 2 * HOUR;
      let aborted = false;
      const { manager: ants } = manager(agent, request => new Promise(resolve => { request.signal!.addEventListener('abort', () => { aborted = true; resolve({ status: 'stopped', findings: [] }); }); }));
      await ants.tick(); await new Promise(resolve => setTimeout(resolve, 30));
      configure(next);
      await ants.tick(); await ants.idle();
      expect(aborted).toBe(true);
    });

  it('leaves the ants and notes of another agent alone', async () => {
    configure('enabled: true\nants: {memory: {recipient: Other}}\n');
    const agent = recipient();
    let launches = 0;
    const { tick } = manager(agent, async () => { launches++; return launched([raw()]); });
    await tick(); await tick();
    expect(launches).toBe(0);
    const other = recipient(), theirs = manager(other, async () => launched([raw()]), 'Other');
    await theirs.tick(); await tick(); await theirs.tick();
    expect([agent.turns.length, other.turns.length]).toEqual([0, 1]);
  });

  it('refuses to continue on a damaged state file instead of forgetting its limits', async () => {
    configure(ON);
    writeFileSync(join(antsRoot(), 'state.json'), '{');
    const agent = recipient(), log: string[] = [];
    let launches = 0;
    const { tick } = manager(agent, async () => { launches++; return launched([raw()]); }, 'Assistant', log);
    for (let i = 0; i < 3; i++) await tick();
    expect([launches, agent.turns.length, log.length]).toEqual([0, 0, 1]);
    expect(log[0]).toMatch(/damaged/);
  });

  it('reads the answer only from a valid final block and only for the notes it gave', () => {
    const ids = ['n-1', 'n-2'];
    expect(parseOutcomes(undefined, ids).size).toBe(0);
    expect(parseOutcomes('I did {"notes": something', ids).size).toBe(0);
    const parsed = parseOutcomes('{"notes":[{"id":"n-1","result":"acted"}]} then\n{ "notes": [{"id":"n-1","result":"dismissed","reason":"known"},{"id":"n-9","result":"acted"},{"id":"n-2","result":"nonsense"}] } done}', ids);
    expect([...parsed]).toEqual([['n-1', { result: 'dismissed', reason: 'known', critical: false }]]);
  });

  it('tells the model what was raised before and keeps the web away from private data', () => {
    const config = parseAntsConfig('ants:\n  memory: {}\n  scout: {interests: AI}\n');
    const [memory, scout] = config.ants as [AntsConfig['ants'][number], AntsConfig['ants'][number]];
    expect(roundTools(memory)).not.toContain('WebSearch');
    expect(roundTools(scout)).toEqual(['WebSearch', 'WebFetch']);
    expect(roundSystem(memory, config.limits)).toMatch(/Only look\. Do not change/);
    expect(roundPrompt(memory, 'x', [{ ...finding(), result: 'acted' }], now)).toContain('- key k [high] T (acted)');
    expect(deliveryText([{ finding: finding(), attempts: 0 }])).toContain('Check it yourself at the source');
  });

  it('remembers every finding for the whole repeat time, however many came since', () => {
    const config = configure('enabled: true\nants: {memory: {}}\n'), ant = config.ants[0]!;
    const fresh = (index: number, over = {}) => raw({ key: `k${index}`, title: `a${index}x b${index}x c${index}x`, ...over });
    accept([fresh(-1)], ant, config, now);
    for (let round = 0; round < 134; round++) {
      now += 18 * MIN;
      const found = accept([0, 1, 2].map(item => fresh(round * 3 + item, item ? {} : { severity: 'low' })), ant, config, now);
      expect(found.accepted).toHaveLength(2);
      if (round % 20 === 0) updateState(now, state => { state.known.at(-1)!.result = 'dismissed'; });
    }
    for (const index of [-1, 0, 1, 200]) expect(accept([fresh(index, index ? {} : { severity: 'low' })], ant, config, now).held).toMatchObject([{ reason: 'duplicate' }]);
    now = START + 7 * 24 * HOUR + MIN;
    expect(accept([fresh(-1)], ant, config, now).accepted).toHaveLength(1);
  });

  it('only journals new findings once its memory is full, and forgets what may repeat anyway first', () => {
    const config = configure('enabled: true\nants: {memory: {}}\n'), ant = config.ants[0]!;
    const fill = (at: number) => updateState(now, state => {
      state.known = Array.from({ length: MAX_KNOWN }, (_, index) => ({ id: `n${index}`, ant: 'memory', recipient: 'Assistant', key: `k${index}`, title: `t${index}`, severity: 'high' as const, at: new Date(at).toISOString() }));
    });
    fill(now - HOUR);
    const full = accept([raw({ key: 'new' }), raw({ key: 'k0', title: 'zero' })], ant, config, now);
    expect(full).toMatchObject({ accepted: [], held: [{ reason: 'memory_full' }, { reason: 'duplicate', duplicateOf: 'n0' }] });
    expect(readState().known).toHaveLength(MAX_KNOWN);
    fill(now - 8 * 24 * HOUR);
    expect(accept([raw({ key: 'new' })], ant, config, now).accepted).toHaveLength(1);
  });

  it('shows an ant with web tools only what it raised itself', async () => {
    const config = configure('enabled: true\nants:\n  memory: {}\n  scout: {interests: AI}\n');
    const prompts: string[] = [];
    const go = (index: number, found: unknown[]) => runRound(config.ants[index]!, config, { now: () => now, log: () => {}, collect: collected(), launch: async request => { prompts.push(request.prompt); return launched(found); } });
    await go(0, [raw({ title: 'private-canary about the Owner', key: 'private-key' })]);
    await go(1, [raw({ title: 'A public database conference', key: 'event' })]);
    await go(1, []);
    await go(0, []);
    expect(prompts[1]).not.toMatch(/private|Assistant/);
    expect(prompts[2]).toContain('A public database conference');
    expect(prompts[2]).not.toContain('private');
    expect(prompts[3]).toContain('A public database conference');
  });
});

describe('launching claude', () => {
  /** A stand-in for the CLI that writes down how it was called and prints the given events. */
  const fake = (events: unknown[], tail = '', login: unknown = { loggedIn: true, authMethod: 'claude.ai' }) => {
    const bin = join(root, 'claude');
    writeFileSync(bin, `#!${process.execPath}\nconst fs=require('fs');\n`
      + `if(process.argv[2]==='auth'){console.log(${JSON.stringify(JSON.stringify(login))});process.exit(0);}\n`
      + `fs.writeFileSync(${JSON.stringify(join(root, 'call.json'))},JSON.stringify({argv:process.argv.slice(2),env:process.env,cwd:process.cwd(),input:fs.readFileSync(0,'utf8')}));\n`
      + `for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e));\n${tail}\n`);
    chmodSync(bin, 0o700);
    process.env.OURS_FLEET_CLAUDE_BIN = bin;
  };
  const call = () => JSON.parse(readFileSync(join(root, 'call.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; input: string };
  const request = (over: Partial<LaunchRequest> = {}): LaunchRequest => ({
    model: 'claude-haiku-5-5', effort: 'low', tools: ['Read'], system: 'SYSTEM', prompt: 'PROMPT', cwd: root,
    profile: { id: 'default', selection: 'initial' }, timeoutMs: 10_000, pauseAt: { fiveHour: 70, weekly: 85 }, now: () => now, ...over,
  });
  const rate = (five: number, seven: number) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: {
    five_hour: { utilization: five, resetsAt: Date.parse(RESET) / 1000 }, seven_day: { utilization: seven, resetsAt: Date.parse(WEEK_RESET) / 1000 } } } });
  const success = { type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 0.002, structured_output: { findings: [raw()] },
    modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } } };

  it('starts a fresh session without transcript, plugins or connectors, and without the agent\'s secrets', async () => {
    fake([rate(0.1, 0.2), rate(0.12, 0.2), success]);
    process.env.OURS_TEST_TOKEN = 'secret-canary'; process.env.ANTHROPIC_API_KEY = 'secret-canary';
    try {
      expect(await launchClaude(request())).toMatchObject({
        status: 'ok', findings: [raw()], turns: 3, costUsd: 0.002, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
        usageStart: { fiveHour: 10, weekly: 20 }, usage: { fiveHour: 12, weekly: 20 },
      });
      const { argv, env, input } = call();
      for (const flag of ['-p', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--dangerously-skip-permissions']) expect(argv).toContain(flag);
      expect(argv[argv.indexOf('--model') + 1]).toBe('claude-haiku-5-5');
      expect(input).toBe('PROMPT');
      expect(env.FLEET_OURS_MANAGED).toBe('1');
      expect(JSON.stringify(env)).not.toContain('secret-canary');
      expect(roundEnvironment({ id: 'default', selection: 'x' }, { CLAUDECODE: '1', PATH: '/bin' })).not.toHaveProperty('CLAUDECODE');
      expect(usageGate(readUsage({ id: 'default', selection: 'initial' }, now), { fiveHour: 70, weekly: 85 }, now).state).toBe('ok');
      expect(readUsage({ id: 'default', selection: 'another-login' }, now).windows).toEqual({});
    } finally { delete process.env.OURS_TEST_TOKEN; delete process.env.ANTHROPIC_API_KEY; }
  });

  it('ends the round as soon as the first usage event is over the limit, with its children', async () => {
    fake([{ type: 'assistant', message: { id: 'a', usage: { input_tokens: 5, output_tokens: 1 } } }, rate(0.75, 0.2)],
      `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(join(root, 'child'))},String(c.pid));setInterval(()=>{},1000);`);
    const result = await launchClaude(request());
    expect(result).toMatchObject({ status: 'paused', findings: [], error: '5h window at 75%', tokens: { input: 5, output: 1 } });
    const pid = existsSync(join(root, 'child')) ? Number(readFileSync(join(root, 'child'), 'utf8')) : undefined;
    if (pid) { await new Promise(resolve => setTimeout(resolve, 50)); expect(() => process.kill(pid, 0)).toThrow(); }
  });

  it('survives whatever claude prints', async () => {
    fake([null, 7, 'text', [], { type: 'assistant', message: null }, { type: 'rate_limit_event', rate_limit_info: null }, rate(0.1, 0.2),
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: 1e300 }, seven_day: null } } },
      { ...success, modelUsage: { m: null, n: { inputTokens: 'many', outputTokens: 2 } } }]);
    expect(await launchClaude(request())).toMatchObject({ status: 'ok', findings: [raw()], usage: { fiveHour: 30, weekly: 20 }, tokens: { input: 0, output: 2 } });
    // Something nobody thought of ends the round, not the agent that hosts it.
    fake([{ type: 'assistant', message: { id: 'a', usage: {} } }, rate(0.1, 0.2)], 'setInterval(()=>{},1000)');
    const broken = { get fiveHour(): number { throw new Error('boom'); }, weekly: 85 };
    expect(await launchClaude(request({ pauseAt: broken }))).toMatchObject({ status: 'error', findings: [], error: expect.stringContaining('boom') });
    for (const findings of [[null], ['x'], [7], [{ key: {}, title: [] }], [{ title: 5 }]]) {
      const c = configure(ON);
      expect(accept(findings, c.ants[0]!, c, now)).toEqual({ accepted: [], held: [] });
    }
  });

  it('does not let a far reset time block rounds for good', () => {
    const profile = { id: 'default', selection: 'initial' }, limits = { fiveHour: 70, weekly: 85 };
    recordUsage(profile, { status: 'rejected', resetsAt: 9e9, unifiedWindows: { seven_day: { utilization: 1, resetsAt: 9e9 } } }, now);
    expect(usageGate(readUsage(profile, now + 6 * 24 * HOUR), limits, now + 6 * 24 * HOUR).state).toBe('over');
    expect(usageGate(readUsage(profile, now + 8 * 24 * HOUR), limits, now + 8 * 24 * HOUR).state).toBe('unknown');
  });

  it('reports a timeout, a stop, a missing program and an unusable answer', async () => {
    fake([], 'setInterval(()=>{},1000)');
    expect(await launchClaude(request({ timeoutMs: 300 }))).toMatchObject({ status: 'timeout' });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    expect(await launchClaude(request({ signal: abort.signal }))).toMatchObject({ status: 'stopped' });
    fake([{ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key' }]);
    expect(await launchClaude(request())).toMatchObject({ status: 'error', error: 'Invalid API key' });
    fake([{ type: 'result', subtype: 'success', is_error: false, result: 'prose' }]);
    expect(await launchClaude(request())).toMatchObject({ status: 'error', findings: [] });
    process.env.OURS_FLEET_CLAUDE_BIN = join(root, 'missing');
    expect(await launchClaude(request())).toMatchObject({ status: 'error', error: expect.stringContaining('ENOENT'), unpaid: true });
  });

  it.each([['an API key', { loggedIn: true, authMethod: 'api_key_helper' }], ['no sign-in', { loggedIn: false, authMethod: 'none' }], ['an unknown login', {}]])(
    'asks no model with %s', async (_name, login) => {
      fake([success], '', login);
      expect(await launchClaude(request())).toMatchObject({ status: 'error', findings: [], unpaid: true, error: expect.stringMatching(/not signed in|subscription login/) });
      expect(existsSync(join(root, 'call.json'))).toBe(false);
    });

  it('takes the round down when the process that started it is killed, and reports it as lost', async () => {
    fake([], 'setInterval(()=>{},1000)');
    configure('enabled: true\nants: {t: {task: x}}\n');
    const parent = spawn(process.execPath, [join(process.cwd(), 'dist', 'cli.js'), 'ants', 'run', 't'], {
      env: { PATH: process.env.PATH, HOME: root, OURS_FLEET_HOME: root, OURS_FLEET_CLAUDE_BIN: process.env.OURS_FLEET_CLAUDE_BIN }, stdio: 'ignore' });
    const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 50)); expect(done()).toBe(true); };
    const alive = () => { try { return execFileSync('pgrep', ['-f', join(root, 'claude')], { encoding: 'utf8' }).trim() !== ''; } catch { return false; } };
    await until(() => existsSync(join(root, 'call.json')));
    expect(alive()).toBe(true);
    expect(claimRound('second', now)).toBeUndefined();
    // Its lock is free once the killed process is reaped, not merely dead.
    const exited = new Promise(resolve => parent.once('exit', resolve));
    parent.kill('SIGKILL');
    await exited;
    await until(() => !alive());
    const release = claimRound('second', now);
    expect(release).toBeTypeOf('function');
    release!();
    expect(buildReport(Date.now() - HOUR, Date.now() + HOUR).ants).toMatchObject([{ ant: 't', rounds: 1, interrupted: 1 }]);
  }, 20_000);
});

describe('report and commands', () => {
  it('counts rounds, findings, hand-overs, results and critical ones', async () => {
    configure('enabled: true\nmin_severity: medium\nants: {memory: {interval: 1h}}\n');
    const agent = recipient();
    const queue = [[raw({ severity: 'critical' })], [raw({ key: 'b', title: 'Backups stopped two days ago', severity: 'medium' })], [raw({ severity: 'critical' })], [raw({ key: 'c', title: 'Small thing nobody needs', severity: 'low' })]];
    const { tick } = manager(agent, async () => launched(queue.shift() ?? [], { usageStart: { fiveHour: 10, weekly: 20 }, usage: { fiveHour: 11, weekly: 20 } }));
    await tick(); await tick(); await agent.turns[0]!.finish(answer(agent.turns[0]!.text, { critical: true }));
    now += HOUR; await tick(); await tick(); await agent.turns[1]!.finish(answer(agent.turns[1]!.text, { result: 'dismissed', reason: 'known' }));
    now += HOUR; await tick(); now += HOUR; await tick();
    const report = buildReport(START - MIN, now + MIN);
    expect(report.ants).toMatchObject([{ ant: 'memory', rounds: 4, failed: 0, findings: 4, tokens: { output: 80 }, models: ['claude-haiku-5-5'] }]);
    expect(report.recipients).toEqual([{ recipient: 'Assistant', findings: 2, turns: 2, toldOwner: 1, read: 0, measured: 0 }]);
    expect(report.findings.map(item => item.state)).toEqual(['told_owner', 'dismissed', 'duplicate', 'below_severity']);
    expect(report.usageMoved).toEqual({ fiveHour: { points: 4, rounds: 4 }, weekly: { points: 0, rounds: 4 } });
    const text = renderReport(report);
    expect(text).toContain('New findings: 4; handed to agents: 2; reached the Owner: 1');
    expect(text).toContain('Useful (handled, told or planned): 1 of 2 answered (50%)');
    expect(text).toContain('Critical: 2 reported, 1 confirmed by the agent');
    expect(text).toContain('1 dismissed (known)');
  });

  it('counts a hand-over and its answer when they happened, and movement only where it was seen', () => {
    mkdirSync(antsRoot(), { recursive: true });
    const line = (at: number, entry: object) => `${JSON.stringify({ at: new Date(at).toISOString(), ...entry })}\n`;
    const round = (id: string, over: object) => ({ type: 'round', round: id, ant: 'memory', recipient: 'A', status: 'ok', model: 'm', effort: 'low', durationMs: 1000, findings: 0, ...over });
    writeFileSync(join(antsRoot(), 'journal-2027-01.jsonl'), line(START - 2 * HOUR, { type: 'finding', round: 'r', finding: { id: 'n-1', ant: 'memory', recipient: 'A', key: 'k', severity: 'high', title: 'T', detail: '', evidence: 'E' } })
      + line(START, { type: 'delivery', findings: ['n-1'], recipient: 'A', attempt: 1 }) + line(START + MIN, { type: 'outcome', finding: 'n-1', recipient: 'A', result: 'told_owner', critical: false })
      + line(START, round('a', { usageAfter: { fiveHour: 10, weekly: 20 } })) + line(START, round('b', { usageBefore: { fiveHour: 10 }, usageAfter: { fiveHour: 12, weekly: 20 } })) + line(START, round('c', { usageBefore: { fiveHour: 60 }, usageAfter: { fiveHour: 1 } })));
    const report = buildReport(START - HOUR, START + HOUR);
    expect(report.recipients).toEqual([{ recipient: 'A', findings: 1, turns: 1, toldOwner: 1, read: 0, measured: 0 }]);
    expect(report.findings).toMatchObject([{ isNew: false, answered: true }]);
    expect(report.usageMoved).toEqual({ fiveHour: { points: 2, rounds: 1 }, weekly: { points: 0, rounds: 0 } });
    expect(renderReport(report)).toContain('5h window +2 points (seen in 1 of 3 rounds); weekly window not seen');
    expect(renderReport(report)).toContain('New findings: 0; handed to agents: 1; reached the Owner: 1');
    expect(buildReport(START - HOUR, START + 1).findings).toMatchObject([{ state: 'handed_over', turns: 1 }]);
    expect(buildReport(START - 3 * HOUR, START - HOUR).recipients).toEqual([]);
  });

  it('leaves out other periods and damaged lines', () => {
    mkdirSync(antsRoot(), { recursive: true });
    const line = (at: number, entry: object) => `${JSON.stringify({ at: new Date(at).toISOString(), ...entry })}\n`;
    const item = (id: string) => ({ type: 'finding', round: 'r', finding: { id, ant: 'memory', recipient: 'A', key: id, severity: 'high', title: id, detail: '', evidence: '' } });
    writeFileSync(join(antsRoot(), 'journal-2027-01.jsonl'), line(START - 3 * HOUR, item('old')) + line(START, item('in')) + 'half a li\n'
      + line(START + MIN, { type: 'delivery', findings: ['in'], recipient: 'A', attempt: 1 }) + line(START + 2 * MIN, { type: 'outcome', finding: 'in', recipient: 'A', result: 'acted', critical: false }));
    const report = buildReport(START - HOUR, START + HOUR);
    expect(report.findings).toMatchObject([{ id: 'in', state: 'acted', turns: 1 }]);
    expect(report.damagedLines).toBe(1);
  });

  it('sets up switched off, keeps comments when switched on and off, and refuses an unknown agent', async () => {
    writeFileSync(join(root, 'fleet.yaml'), 'api_version: ours.network/fleet/v2\n');
    for (const dir of ['agents', 'agent_templates', 'brains', 'roles', 'room_layouts', 'room_templates']) mkdirSync(join(root, 'fleet', dir), { recursive: true });
    const output: string[] = [], log = console.log;
    console.log = (line: string) => { output.push(line); };
    const run = async (...argv: string[]) => {
      const program = new Command().exitOverride();
      registerAntsCommands(program, error => { throw error; });
      output.length = 0;
      await program.parseAsync(['ants', ...argv], { from: 'user' });
      return output.join('\n');
    };
    try {
      expect(await run('status')).toContain('off (not set up)');
      await run('init');
      expect(readFileSync(antsConfigPath(), 'utf8')).toBe(CONFIG_TEMPLATE);
      await expect(run('enable', '-c', join(root, 'fleet.yaml'))).rejects.toThrow(/not a configured agent: Assistant/);
      expect(readFileSync(antsConfigPath(), 'utf8')).toBe(CONFIG_TEMPLATE);
      writeFileSync(antsConfigPath(), CONFIG_TEMPLATE.replace('enabled: false\n', 'enabled: true\n'));
      await run('disable');
      const off = readFileSync(antsConfigPath(), 'utf8');
      expect(parseAntsConfig(off).enabled).toBe(false);
      expect(off).toContain('# forgotten promises');
      await expect(run('run', 'memory')).rejects.toThrow(/ants are off/);
      writeFileSync(antsConfigPath(), 'enabled: true\nants: {memory: {enabled: false}}\n');
      await expect(run('run', 'memory')).rejects.toThrow(/switched off/);
      expect(await run('report')).toContain('No rounds in this period.');
      expect(JSON.parse(await run('report', '--json', '--since', '24h'))).toMatchObject({ findings: [], ants: [] });
    } finally { console.log = log; }
  });
});
