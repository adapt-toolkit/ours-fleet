vi.mock('../src/application/team-account.js',async importOriginal=>({
  ...await importOriginal<typeof import('../src/application/team-account.js')>(),
  activeTeamAccount:async()=>({email:'test@example.invalid'}),
}));
import { PassThrough, Writable } from 'node:stream';
import { agentName } from '../src/application/agent-name.js';
import * as caller from '../src/fleet-command-audit.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  askInitQuestions, decodeKey, executeInitAnswers, executeInitWizard, formatSetupSummary, generateSetup,
  isInteractiveTerminal, preflightInitPaths, publishSetup, purposeBrainYaml,
  readInitSettings, TerminalPrompter, updateMultiSelect,
  NAME_SUGGESTIONS, type Choice, type InitAnswers, type InitPrompter, type PurposeChoice,
  type Subscription, type WorkKind,
} from '../src/init-wizard.js';
import { validatePackagedModelCatalog } from '../src/application/model-catalog.js';
import { migratePackagedRoleDefaults } from '../src/preset-migration.js';
import { loadConfig, splitRootFor } from '../src/config.js';
import { validateRoomLayout } from '../src/rooms-tasks/layout-config.js';
import { parse as parseYaml } from 'yaml';
import '../src/harness/claude-code.js';
import '../src/harness/codex.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ours-fleet-init-wizard-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

class ScriptedPrompter implements InitPrompter {
  calls: Array<{ kind: string; message: string; labels?: string[]; detail?: string }> = [];
  /** The name question is answered apart from the script: `naming` is a suggestion, or a typed name after 'Another name…'. */
  constructor(private readonly script: unknown[], private readonly naming: { pick?: string; type?: string } = { pick: 'Max' }) {}
  names: { labels?: string[]; typed?: boolean }[] = [];
  async text(_message: string, check: (value: string) => string): Promise<string | undefined> {
    this.names.push({ typed: true });
    return this.naming.type === undefined ? undefined : check(this.naming.type);
  }
  note(message: string): void { this.calls.push({ kind: 'note', message }); }
  async confirm(message: string, detail: string): Promise<boolean | undefined> {
    this.calls.push({ kind: 'confirm', message, detail });
    return this.script.shift() as boolean | undefined;
  }
  async multiSelect<T>(message: string, choices: Choice<T>[]): Promise<T[] | undefined> {
    this.calls.push({ kind: 'multi', message, labels: choices.map(choice => choice.label) });
    const indexes = this.script.shift() as number[] | undefined;
    return indexes?.map(index => choices[index].value);
  }
  async select<T>(message: string, choices: Choice<T>[]): Promise<T | undefined> {
    if (message === 'What would you like to call your personal agent?') {
      this.names.push({ labels: choices.map(choice => choice.label) });
      return choices.find(choice => choice.label === this.naming.pick)?.value;
    }
    this.calls.push({ kind: 'select', message, labels: choices.map(choice => choice.label) });
    const index = this.script.shift() as number | undefined;
    return index === undefined ? undefined : choices[index].value;
  }
}

const WORK: WorkKind[] = ['development', 'review', 'coordination'];

function model(harness: PurposeChoice['harness'], name: string, effort: string | null = 'medium'): PurposeChoice {
  return { harness, session: 'acp', model: name, effort };
}

/** The Brain a prepared agent of each kind of work references, and that Brain's file. */
const BRAIN_HOLDER: Record<WorkKind, string> = {
  development: 'agent_templates/Developer.yaml', review: 'agent_templates/Critic.yaml', coordination: 'agents/Assistant.yaml',
};
const brainRef = (generated: ReturnType<typeof generateSetup>, work: WorkKind): string =>
  generated.files.get(BRAIN_HOLDER[work])!.match(/^brain: \{ ref: (\S+) \}$/m)![1];
const brainOf = (generated: ReturnType<typeof generateSetup>, work: WorkKind): string =>
  generated.files.get(`brains/${brainRef(generated, work)}.yaml`)!;

function answers(
  subscriptions: Subscription[] = ['codex'],
  effort: string = 'medium',
): InitAnswers {
  const selected = (): PurposeChoice => subscriptions[0] === 'codex'
    ? model('codex', 'gpt-5.6-sol', effort) : model('claude-code', 'claude-opus-5', effort);
  return {
    assistantName: 'Max',
    subscriptions,
    assignmentStrategy: 'one-model',
    models: { development: selected(), review: selected(), coordination: selected() },
  };
}

function treeSnapshot(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (directory: string, prefix = '') => {
    for (const entry of readdirSync(directory).sort()) {
      const absolute = join(directory, entry); const relative = join(prefix, entry);
      if (lstatSync(absolute).isDirectory()) visit(absolute, relative);
      else out[relative] = readFileSync(absolute, 'utf8');
    }
  };
  visit(path);
  return out;
}

describe('interactive questionnaire', () => {
  it('reads a complete strict settings document and rejects malformed, incomplete, extra, and unsupported input', () => {
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify(answers()));
    expect(readInitSettings(path)).toEqual(answers());

    for (const value of [
      '{',
      JSON.stringify({ subscriptions: ['codex'] }),
      JSON.stringify({ ...answers(), extra: true }),
      JSON.stringify({ ...answers(), subscriptions: ['codex', 'invented'] }),
      JSON.stringify({ ...answers(), models: { ...answers().models,
        review: model('codex', 'invented-model') } }),
      // The removed single reasoning field is not accepted alongside the new per-purpose shape.
      JSON.stringify({ ...answers(), reasoning: 'balanced' }),
      JSON.stringify({ ...answers(), models: { ...answers().models,
        review: { ...model('codex', 'gpt-5.6-sol'), efforts: ['medium'] } } }),
      JSON.stringify({ ...answers(), models: { ...answers().models,
        review: model('codex', 'gpt-5.6-sol', 'impossible') } }),
      JSON.stringify({ ...answers(), models: { development: answers().models.development,
        review: answers().models.review } }),
    ]) {
      writeFileSync(path, value);
      expect(() => readInitSettings(path)).toThrow();
    }
  });

  it.each([
    ['quick', 'low'], ['balanced', 'medium'], ['thorough', 'high'],
  ] as const)('converts legacy %s reasoning settings to per-purpose effort %s', (reasoning, effort) => {
    const path = join(root, 'legacy.json');
    const entry = (harness: string, name: string, efforts: string[]) => ({ harness, session: 'acp', model: name, efforts });
    writeFileSync(path, JSON.stringify({
      assistantName: 'Max', subscriptions: ['codex', 'claude'], assignmentStrategy: 'per-job', reasoning,
      models: {
        development: entry('codex', 'gpt-5.6-sol', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
        review: entry('claude-code', 'claude-opus-5', ['low', 'medium', 'high', 'xhigh', 'max']),
        coordination: entry('codex', 'gpt-5.6-terra', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
      },
    }));
    const converted = readInitSettings(path);
    expect(converted).toEqual({
      assistantName: 'Max', subscriptions: ['codex', 'claude'], assignmentStrategy: 'per-job',
      models: {
        development: model('codex', 'gpt-5.6-sol', effort),
        review: model('claude-code', 'claude-opus-5', effort),
        coordination: model('codex', 'gpt-5.6-terra', effort),
      },
    });
    expect(converted).not.toHaveProperty('reasoning');
    const generated = generateSetup(converted);
    for (const work of WORK) expect(brainOf(generated, work)).toContain(`effort: ${effort}\n`);
  });

  it('rejects malformed legacy settings', () => {
    const path = join(root, 'legacy.json');
    const legacyModel = { harness: 'codex', session: 'acp', model: 'gpt-5.6-sol', efforts: ['low', 'medium', 'high'] };
    const legacy = {
      assistantName: 'Max', subscriptions: ['codex'], assignmentStrategy: 'one-model', reasoning: 'balanced',
      models: { development: legacyModel, review: legacyModel, coordination: legacyModel },
    };
    writeFileSync(path, JSON.stringify({ ...legacy, reasoning: 'invented' }));
    expect(() => readInitSettings(path)).toThrow(/unsupported reasoning preference/);
    // Legacy shape requires legacy model entries (efforts arrays), not new per-purpose choices.
    writeFileSync(path, JSON.stringify({ ...legacy, models: answers().models }));
    expect(() => readInitSettings(path)).toThrow(/exactly harness, session, model, and efforts/);
    // A legacy haiku entry has no effort setting, so a converted effort is rejected, not dropped.
    const haiku = { harness: 'claude-code', session: 'acp', model: 'claude-haiku-4-5-20251001', efforts: [] };
    writeFileSync(path, JSON.stringify({ ...legacy, subscriptions: ['claude'],
      models: { development: haiku, review: haiku, coordination: haiku } }));
    expect(() => readInitSettings(path)).toThrow(/has no effort setting/);
  });

  it('validates supplied answers before host setup or publication and shares the mutation path', async () => {
    let hostCalls = 0; let publishCalls = 0;
    const config = join(root, 'fleet.yaml');
    await expect(executeInitAnswers(answers(['codex'], 'invented'), config, {
      async hostSetup() { hostCalls++; },
      async publish() { publishCalls++; throw new Error('must not publish'); },
    })).rejects.toThrow(/does not support effort 'invented'/);
    expect({ hostCalls, publishCalls }).toEqual({ hostCalls: 0, publishCalls: 0 });

    const result = await executeInitAnswers(answers(), config, {
      async hostSetup() { hostCalls++; }, publish: publishSetup,
    });
    expect(result.configPath).toBe(config);
    expect(hostCalls).toBe(1);
  });

  it('begins with the preservation contract and names the complete seed scope', async () => {
    const config = join(root, 'custom.yaml');
    const prompt = new ScriptedPrompter([false]);
    await expect(askInitQuestions(prompt, config)).resolves.toBeUndefined();
    expect(prompt.calls).toEqual([expect.objectContaining({
      kind: 'confirm',
      message: 'Add missing default Fleet configuration while preserving existing files. Continue?',
      detail: expect.stringContaining('existing configuration and templates remain byte-identical'),
    })]);
  });

  it.each([
    { selected: [0], labels: ['Codex'], models: /\(Codex\)/, poolSize: 15, first: 'GPT-6 Astra', id: 'gpt-6-astra' },
    { selected: [1], labels: ['Claude'], models: /\(Claude\)/, poolSize: 11, first: 'Claude Fable 5', id: 'claude-fable-5' },
    { selected: [0, 1], labels: ['Codex', 'Claude'], models: /\((Codex|Claude)\)/, poolSize: 26, first: 'GPT-6 Astra', id: 'gpt-6-astra' },
  ])('supports one-model subscription combination $labels', async ({ selected, models, poolSize, first, id }) => {
    // One model, then a distinct effort for each purpose: medium, high, xhigh.
    const prompt = new ScriptedPrompter([true, selected, 0, 0, 1, 2, 3, true]);
    const result = await askInitQuestions(prompt, join(root, 'fleet.yaml'));
    expect(result?.subscriptions.sort()).toEqual(selected.map(index => index ? 'claude' : 'codex').sort());
    expect(result?.assignmentStrategy).toBe('one-model');
    expect(new Set(Object.values(result!.models).map(entry => entry.model)).size).toBe(1);
    expect(result!.models).toEqual({
      development: { harness: expect.any(String), session: 'acp', model: id, effort: 'medium' },
      review: { harness: expect.any(String), session: 'acp', model: id, effort: 'high' },
      coordination: { harness: expect.any(String), session: 'acp', model: id, effort: 'xhigh' },
    });
    expect(result).not.toHaveProperty('reasoning');
    const selects = prompt.calls.filter(call => call.kind === 'select');
    expect(selects.map(call => call.message)).toEqual([
      'How should models be assigned?',
      'Which model should handle every job?',
      `Which effort should the Development Brain use with ${first}?`,
      `Which effort should the Critic Brain use with ${first}?`,
      `Which effort should the Coordination Brain use with ${first}?`,
    ]);
    expect(prompt.calls.some(call => /How much reasoning/.test(call.message))).toBe(false);
    for (const effortSelect of selects.slice(2))
      expect(effortSelect.labels?.slice(0, 5)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(selects[1].labels?.every(label => models.test(label))).toBe(true);
    expect(selects[1].labels).toHaveLength(poolSize);
    const generated = generateSetup(result!);
    for (const work of WORK) expect(brainOf(generated, work)).toContain(`model: ${id}\n`);
    expect(brainOf(generated, 'review')).toContain('effort: high\n');
    if (selected.includes(0)) {
      expect(selects[1].labels).toEqual(expect.arrayContaining([
        expect.stringContaining('GPT-6 Astra (Codex) — gpt-6-astra;'),
        expect.stringContaining('GPT-6.1 Sol (Codex) — gpt-6.1-sol;'),
      ]));
      expect(selects[2].labels).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    }
    expect(selects[1].labels?.every(label => /— (gpt-|claude-)/.test(label))).toBe(true);
    expect(prompt.calls.filter(call => call.kind === 'note').at(0)?.message).toMatch(/not recommendations.*entitlement/s);
    const final = prompt.calls.filter(call => call.kind === 'confirm').at(-1);
    expect(final).toMatchObject({
      message: 'Create this default Fleet setup?',
      detail: expect.stringContaining('One-agent work: one Developer'),
    });
    expect(final?.detail).toContain(join(root, 'fleet.yaml'));
    expect(final?.detail).toContain(splitRootFor(join(root, 'fleet.yaml')));
    expect(final?.detail).toContain('no model_chain is generated');
    expect(final?.detail).toContain('run ours-fleet doctor for Codex');
    expect(final?.detail).toContain('Claude is validated when a role launches');
    expect(final?.detail).toContain('hard termination');
    expect(final?.detail?.match(/Your default Fleet setup:/g)).toHaveLength(1);
  });

  it.each([
    { provider: 0, index: 11, id: 'gpt-6.2-astra', harness: 'codex', effortIndex: 5, effort: 'ultra' },
    { provider: 0, index: 12, id: 'gpt-6.2-sol', harness: 'codex', effortIndex: 5, effort: 'ultra' },
    { provider: 1, index: 6, id: 'claude-fable-5-2', harness: 'claude-code', effortIndex: 4, effort: 'max' },
  ])('creates the exact new $id Brain through onboarding', async ({ provider, index, id, harness, effortIndex, effort }) => {
    const prompt = new ScriptedPrompter([true, [provider], 0, index, effortIndex, effortIndex, effortIndex, true]);
    const result = await askInitQuestions(prompt, join(root, 'fleet.yaml'));
    const generated = generateSetup(result!);
    for (const work of WORK) {
      expect(result!.models[work]).toEqual(model(harness, id, effort));
      expect(brainOf(generated, work)).toContain(`model: ${id}\n`);
      expect(brainOf(generated, work)).toContain(`effort: ${effort}\n`);
    }
  });

  it('supports a deliberate both-provider per-job mix with an effort per purpose', async () => {
    // gpt-5.6-sol low, claude-opus-5 max, gpt-5.6-terra ultra.
    const prompt = new ScriptedPrompter([true, [0, 1], 1, 1, 0, 9, 4, 2, 5, true]);
    const result = await askInitQuestions(prompt, join(root, 'fleet.yaml'));
    expect(result).toEqual({
      assistantName: 'Max', subscriptions: ['claude', 'codex'], assignmentStrategy: 'per-job',
      models: {
        development: model('codex', 'gpt-5.6-sol', 'low'),
        review: model('claude-code', 'claude-opus-5', 'max'),
        coordination: model('codex', 'gpt-5.6-terra', 'ultra'),
      },
    });
    expect(prompt.calls.filter(call => call.kind === 'select').map(call => call.message)).toEqual([
      'How should models be assigned?',
      'Which model should the Development Brain use?',
      'Which effort should the Development Brain use with GPT-5.6 Sol?',
      'Which model should the Critic Brain use?',
      'Which effort should the Critic Brain use with Claude Opus 5?',
      'Which model should the Coordination Brain use?',
      'Which effort should the Coordination Brain use with GPT-5.6 Terra?',
    ]);
  });

  it('notes instead of asking an effort for a model without effort settings', async () => {
    // Claude only; Claude Haiku 4.5 is the sixth Claude model and has efforts [].
    const prompt = new ScriptedPrompter([true, [1], 0, 5, true]);
    const result = await askInitQuestions(prompt, join(root, 'fleet.yaml'));
    const haiku = model('claude-code', 'claude-haiku-4-5-20251001', null);
    expect(result?.models).toEqual({ development: haiku, review: haiku, coordination: haiku });
    expect(prompt.calls.filter(call => call.kind === 'select').map(call => call.message)).toEqual([
      'How should models be assigned?', 'Which model should handle every job?',
    ]);
    const notes = prompt.calls.filter(call => call.kind === 'note').map(call => call.message);
    for (const purpose of ['Development', 'Critic', 'Coordination'])
      expect(notes).toContain(`Claude Haiku 4.5 has no effort setting; the ${purpose} Brain sets none.`);
    const final = prompt.calls.filter(call => call.kind === 'confirm').at(-1);
    expect(final?.detail).toContain('effort none (model has no effort setting)');
  });

  it('asks for the name of the personal agent: a suggestion or a typed name, never a default', async () => {
    const script = () => [true, [0], 0, 0, 1, 1, 1, true];
    const ask = async (naming: { pick?: string; type?: string }) => {
      const prompt = new ScriptedPrompter(script(), naming);
      return { prompt, result: await askInitQuestions(prompt, join(root, 'fleet.yaml')) };
    };
    const picked = await ask({ pick: 'Brian' });
    expect(picked.result?.assistantName).toBe('Brian');
    expect(picked.prompt.names).toEqual([{ labels: [...NAME_SUGGESTIONS, 'Another name…'] }]);
    expect(NAME_SUGGESTIONS).not.toContain('Ours');
    const typed = await ask({ pick: 'Another name…', type: '  Мила ' });
    expect(typed.result?.assistantName).toBe('Мила');
    expect(parseYaml(generateSetup(typed.result!).files.get('agents/Assistant.yaml')!).identity).toBe('Мила');
    // Leaving either question cancels the setup; nothing is named instead of the person.
    expect((await ask({})).result).toBeUndefined();
    expect((await ask({ pick: 'Another name…' })).result).toBeUndefined();
  });

  it.each([undefined, '', '   ', 'a/b'])('refuses a setup whose agent has no usable name: %j', name => {
    expect(() => generateSetup({ ...answers(), assistantName: name as string })).toThrow(/name/i);
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({ ...answers(), assistantName: name }));
    expect(() => readInitSettings(path)).toThrow(/name/i);
  });

  it('cancels at every stage without asking later questions', async () => {
    const scripts: unknown[][] = [[false], [true, undefined], [true, [0], undefined],
      [true, [0], 0, undefined], [true, [0], 0, 0, undefined],
      [true, [0], 0, 0, 1, undefined], [true, [0], 0, 0, 1, 1, undefined],
      [true, [0], 0, 0, 1, 1, 1, false],
      [true, [0], 1, undefined], [true, [0], 1, 0, undefined],
      [true, [0], 1, 0, 1, undefined], [true, [0], 1, 0, 1, 0, undefined],
      [true, [0], 1, 0, 1, 0, 1, undefined], [true, [0], 1, 0, 1, 0, 1, 0, undefined],
      [true, [0], 1, 0, 1, 0, 1, 0, 1, false]];
    for (const script of scripts) {
      const length = script.length;
      const prompt = new ScriptedPrompter(script);
      await expect(askInitQuestions(prompt, join(root, 'fleet.yaml'))).resolves.toBeUndefined();
      // Every scripted answer was consumed and no later question was asked.
      expect(prompt.calls.filter(call => call.kind !== 'note')).toHaveLength(length);
    }
  });

  it('provides actual arrow/space multi-select navigation with wrapping', () => {
    let state = { cursor: 0, selected: [false, false] };
    state = updateMultiSelect(state, decodeKey('\u001b[A'));
    expect(state.cursor).toBe(1);
    state = updateMultiSelect(state, decodeKey(' '));
    state = updateMultiSelect(state, decodeKey('\u001b[B'));
    state = updateMultiSelect(state, decodeKey(' '));
    expect(state).toEqual({ cursor: 0, selected: [true, true] });
    expect(decodeKey('\r')).toBe('enter');
    expect(decodeKey('\u001b')).toBe('escape');
    expect(decodeKey('\u0003')).toBe('escape');
    expect(decodeKey('\u0004')).toBe('escape');
  });

  it('drives the real multi-select with visible arrow/space/enter state and cleans raw mode', async () => {
    class Input extends EventEmitter {
      isTTY = true; isRaw = false; paused = false;
      setRawMode(value: boolean) { this.isRaw = value; }
      resume() { this.paused = false; return this; }
      pause() { this.paused = true; return this; }
    }
    const input = new Input(); let rendered = '';
    const output = { isTTY: true, write(chunk: string) { rendered += chunk; return true; } };
    const prompt = new TerminalPrompter(input as unknown as import('node:tty').ReadStream,
      output as unknown as import('node:tty').WriteStream);
    const pending = prompt.multiSelect('Which subscriptions?', [
      { label: 'Codex', value: 'codex' }, { label: 'Claude', value: 'claude' },
    ]);
    const key = async (value: string) => {
      while (input.listenerCount('data') === 0) await new Promise(resolve => setImmediate(resolve));
      input.emit('data', Buffer.from(value));
    };
    await key('\r'); // empty selection is refused
    await key(' ');  // Codex
    await key('\u001b[B');
    await key(' ');  // Claude
    await key('\r');
    await expect(pending).resolves.toEqual(['codex', 'claude']);
    expect(rendered).toContain('Select at least one choice.');
    expect(rendered).toContain('[x] Codex');
    expect(rendered).toContain('[x] Claude');
    expect(rendered).toContain('↑/↓ move • Space toggle • Enter continue');
    expect(rendered).not.toMatch(/type.*(Codex|Claude)/i);
    expect(input.isRaw).toBe(false);
    expect(input.paused).toBe(true);
    expect(input.listenerCount('data') + input.listenerCount('end') + input.listenerCount('error')).toBe(0);
  });

  it('labels a single-select cursor as a current highlight until Enter records it', async () => {
    class Input extends EventEmitter {
      isTTY = true; isRaw = false;
      setRawMode(value: boolean) { this.isRaw = value; }
      resume() { return this; }
      pause() { return this; }
    }
    const input = new Input(); let rendered = '';
    const output = { isTTY: true, write(chunk: string) { rendered += chunk; return true; } };
    const prompt = new TerminalPrompter(input as unknown as import('node:tty').ReadStream,
      output as unknown as import('node:tty').WriteStream);
    const pending = prompt.select('Choose explicitly', [
      { label: 'First', value: 'first' }, { label: 'Second', value: 'second' },
    ], 0);
    while (input.listenerCount('data') === 0) await new Promise(resolve => setImmediate(resolve));
    let settled = false; void pending.then(() => { settled = true; });
    input.emit('data', Buffer.from('n'));
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    while (input.listenerCount('data') === 0) await new Promise(resolve => setImmediate(resolve));
    input.emit('data', Buffer.from('\u001b[B'));
    while (input.listenerCount('data') === 0) await new Promise(resolve => setImmediate(resolve));
    input.emit('data', Buffer.from('\r'));
    await expect(pending).resolves.toBe('second');
    expect(rendered).toContain('Current highlight only');
    expect(rendered).toContain('Enter records choice');
  });

  it('keeps entitlement and recommendation notes visible while pickers redraw', async () => {
    class Input extends EventEmitter {
      isTTY = true; isRaw = false;
      setRawMode(value: boolean) { this.isRaw = value; }
      resume() { return this; }
      pause() { return this; }
    }
    const input = new Input(); let rendered = '';
    const output = { isTTY: true, write(chunk: string) { rendered += chunk; return true; } };
    const prompt = new TerminalPrompter(input as unknown as import('node:tty').ReadStream,
      output as unknown as import('node:tty').WriteStream);
    prompt.note('Supported IDs are not recommendations; entitlement is checked later.');
    const pending = prompt.select('Choose explicitly', [{ label: 'Model', value: 'model' }]);
    while (input.listenerCount('data') === 0) await new Promise(resolve => setImmediate(resolve));
    input.emit('data', Buffer.from('\r'));
    await pending;
    expect(rendered.match(/not recommendations/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it.each([
    { name: 'first confirmation', script: [false] },
    { name: 'final confirmation', script: [true, [0], 0, 0, 1, 1, 1, false] },
  ])('does not cross the mutation boundary after cancellation at $name', async ({ script }) => {
    let hostCalls = 0; let publishCalls = 0;
    const result = await executeInitWizard(
      new ScriptedPrompter(script), join(root, 'fleet.yaml'), {
        async hostSetup() { hostCalls++; },
        async publish() { publishCalls++; throw new Error('must not publish'); },
      },
    );
    expect(result).toBeUndefined();
    expect({ hostCalls, publishCalls }).toEqual({ hostCalls: 0, publishCalls: 0 });
  });

  it('resolves the complete setup before host or publication mutation boundaries', async () => {
    let hostCalls = 0; let publishCalls = 0;
    await expect(executeInitWizard(
      new ScriptedPrompter([true, [0], 0, 0, 1, 1, 1, true]), join(root, 'fleet.yaml'), {
        generate() { throw new Error('catalog became invalid'); },
        async hostSetup() { hostCalls++; },
        async publish() { publishCalls++; throw new Error('must not publish'); },
      },
    )).rejects.toThrow('catalog became invalid');
    expect({ hostCalls, publishCalls }).toEqual({ hostCalls: 0, publishCalls: 0 });
  });

  it('warns that host state may have changed when locked publication revalidation fails', async () => {
    let hostCalls = 0;
    await expect(executeInitWizard(
      new ScriptedPrompter([true, [0], 0, 0, 1, 1, 1, true]), join(root, 'fleet.yaml'), {
        async hostSetup() { hostCalls++; },
        async publish() { throw new Error('locked path revalidation refused a symlink'); },
      },
    )).rejects.toThrow(/Host setup completed.*may have changed.*locked path revalidation/s);
    expect(hostCalls).toBe(1);
  });

  it('warns about partial host state and skips publication when host setup fails', async () => {
    let publishCalls = 0;
    await expect(executeInitWizard(
      new ScriptedPrompter([true, [0], 0, 0, 1, 1, 1, true]), join(root, 'fleet.yaml'), {
        async hostSetup() { throw new Error('backend reload failed'); },
        async publish() { publishCalls++; throw new Error('must not publish'); },
      },
    )).rejects.toThrow(/Host setup failed.*may have changed.*configuration was not published.*backend reload failed/s);
    expect(publishCalls).toBe(0);
  });

  it('treats terminal EOF as cancellation and restores raw mode/listeners', async () => {
    class Input extends EventEmitter {
      isTTY = true; isRaw = false; paused = false;
      setRawMode(value: boolean) { this.isRaw = value; }
      resume() { this.paused = false; return this; }
      pause() { this.paused = true; return this; }
    }
    const input = new Input();
    const output = { isTTY: true, write() { return true; } };
    const prompt = new TerminalPrompter(input as unknown as import('node:tty').ReadStream,
      output as unknown as import('node:tty').WriteStream);
    const pending = prompt.confirm('warning', 'scope');
    input.emit('end');
    await expect(pending).resolves.toBeUndefined();
    expect(input.isRaw).toBe(false);
    expect(input.paused).toBe(true);
    expect(input.listenerCount('data') + input.listenerCount('end') + input.listenerCount('error')).toBe(0);
  });

  it('asks again for a typed name that cannot be used, and treats the end of input as cancellation', async () => {
    const run = async (lines: string[], end = false) => {
      const input = new PassThrough(), written: string[] = [];
      const output = new Writable({ write(chunk, _encoding, done) { written.push(String(chunk)); done(); } });
      const pending = new TerminalPrompter(input as never, output as never).text('Name:', agentName);
      for (const line of lines) { input.write(line + '\n'); await new Promise(resolve => setTimeout(resolve, 5)); }
      if (end) input.end();
      return { value: await pending, written: written.join('') };
    };
    expect(await run(['   ', ' Nova '])).toMatchObject({ value: 'Nova', written: expect.stringContaining('Enter a name') });
    expect((await run([], true)).value).toBeUndefined();
  });

  it('rejects terminal errors and restores raw mode/listeners', async () => {
    class Input extends EventEmitter {
      isTTY = true; isRaw = false;
      setRawMode(value: boolean) { this.isRaw = value; }
      resume() { return this; }
      pause() { return this; }
    }
    const input = new Input();
    const output = { isTTY: true, write() { return true; } };
    const prompt = new TerminalPrompter(input as unknown as import('node:tty').ReadStream,
      output as unknown as import('node:tty').WriteStream);
    const pending = prompt.confirm('warning', 'scope');
    input.emit('error', new Error('terminal closed'));
    await expect(pending).rejects.toThrow('terminal closed');
    expect(input.isRaw).toBe(false);
    expect(input.listenerCount('data') + input.listenerCount('end') + input.listenerCount('error')).toBe(0);
  });

  it('detects non-interactive and incomplete terminal streams', () => {
    expect(isInteractiveTerminal({ isTTY: false } as NodeJS.ReadStream, { isTTY: true } as NodeJS.WriteStream)).toBe(false);
    expect(isInteractiveTerminal({ isTTY: true } as NodeJS.ReadStream, { isTTY: true } as NodeJS.WriteStream)).toBe(false);
    expect(isInteractiveTerminal({ isTTY: true, setRawMode() {} } as unknown as NodeJS.ReadStream,
      { isTTY: true } as NodeJS.WriteStream)).toBe(true);
  });
});

describe('deterministic default mapping', () => {
  it('validates the packaged model catalog: schema, labels, duplicate tuples, and effort states', () => {
    const valid = { harness: 'codex', session: 'acp', model: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', efforts: ['low', 'medium'] };
    const catalog = (models: unknown[], extra: Record<string, unknown> = {}) =>
      ({ schema_version: 2, catalog_revision: 1, models, ...extra });
    expect(validatePackagedModelCatalog(catalog([valid])).models).toEqual([valid]);
    // Every effort level is a valid catalog state, and [] means the model has no effort setting.
    expect(() => validatePackagedModelCatalog(catalog([
      { ...valid, efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      { ...valid, harness: 'claude-code', model: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', efforts: [] },
    ]))).not.toThrow();
    expect(() => validatePackagedModelCatalog(catalog([valid, structuredClone(valid)])))
      .toThrow(/duplicate supported model/);
    expect(() => validatePackagedModelCatalog(catalog([{ ...valid, efforts: ['low', 'medium', 'high', 'high'] }])))
      .toThrow(/unsupported model state/);
    expect(() => validatePackagedModelCatalog(catalog([{ ...valid, efforts: ['low', 'impossible'] }])))
      .toThrow(/unsupported model state/);
    expect(() => validatePackagedModelCatalog(catalog([{ ...valid, label: '  ' }]))).toThrow(/unsupported model state/);
    const { label: _label, ...unlabeled } = valid;
    expect(() => validatePackagedModelCatalog(catalog([unlabeled]))).toThrow(/unsupported model state/);
    expect(() => validatePackagedModelCatalog(catalog([valid], { schema_version: 1 }))).toThrow(/invalid/);
    expect(() => validatePackagedModelCatalog(catalog([valid], { catalog_revision: 'x' }))).toThrow(/invalid/);
    expect(() => validatePackagedModelCatalog(catalog([]))).toThrow(/invalid/);
    // The shipped catalog itself is valid.
    expect(() => validatePackagedModelCatalog(JSON.parse(readFileSync(
      new URL('../presets/brain-catalog.json', import.meta.url), 'utf8')))).not.toThrow();
  });

  it('persists a distinct exact effort per purpose, including efforts beyond high', () => {
    const generated = generateSetup({
      assistantName: 'Max', subscriptions: ['codex'], assignmentStrategy: 'one-model',
      models: {
        development: model('codex', 'gpt-6-astra', 'ultra'),
        review: model('codex', 'gpt-6-astra', 'xhigh'),
        coordination: model('codex', 'gpt-6-astra', 'low'),
      },
    });
    expect(brainOf(generated, 'development')).toBe(
      '# Development Brain created by Fleet setup. Edit it in Settings > Brains.\n'
      + 'harness: codex\nsession: acp\nmodel: gpt-6-astra\neffort: ultra\n');
    expect(brainOf(generated, 'review')).toBe(
      '# Critic Brain created by Fleet setup. Edit it in Settings > Brains.\n'
      + 'harness: codex\nsession: acp\nmodel: gpt-6-astra\neffort: xhigh\n');
    expect(brainOf(generated, 'coordination')).toBe(
      '# Coordination Brain created by Fleet setup. Edit it in Settings > Brains.\n'
      + 'harness: codex\nsession: acp\nmodel: gpt-6-astra\neffort: low\n');
    const claude = generateSetup({
      assistantName: 'Max', subscriptions: ['claude'], assignmentStrategy: 'per-job',
      models: {
        development: model('claude-code', 'claude-opus-5-5', 'max'),
        review: model('claude-code', 'claude-fable-5-1', 'high'),
        coordination: model('claude-code', 'claude-sonnet-5', 'medium'),
      },
    });
    expect(parseYaml(brainOf(claude, 'development'))).toEqual({ harness: 'claude-code', session: 'acp', model: 'claude-opus-5-5', effort: 'max' });
    expect(parseYaml(brainOf(claude, 'review'))).toEqual({ harness: 'claude-code', session: 'acp', model: 'claude-fable-5-1', effort: 'high' });
    expect(parseYaml(brainOf(claude, 'coordination'))).toEqual({ harness: 'claude-code', session: 'acp', model: 'claude-sonnet-5', effort: 'medium' });
  });

  it('writes no effort line for a model without effort settings and rejects a non-null effort for it', () => {
    const haiku = (effort: string | null) => model('claude-code', 'claude-haiku-4-5-20251001', effort);
    const generated = generateSetup({
      assistantName: 'Max', subscriptions: ['claude'], assignmentStrategy: 'one-model',
      models: { development: haiku(null), review: haiku(null), coordination: haiku(null) },
    });
    for (const work of WORK) {
      expect(brainOf(generated, work)).toContain('model: claude-haiku-4-5-20251001\n');
      expect(brainOf(generated, work)).not.toMatch(/effort/);
    }
    expect(purposeBrainYaml('review', haiku(null))).not.toContain('effort');
    expect(() => generateSetup({
      assistantName: 'Max', subscriptions: ['claude'], assignmentStrategy: 'one-model',
      models: { development: haiku(null), review: haiku('low'), coordination: haiku(null) },
    })).toThrow(/Claude Haiku 4.5 has no effort setting; review effort must be null/);
    // A null effort is equally rejected for a model that has efforts; nothing is substituted.
    expect(() => generateSetup({ ...answers(), models: { ...answers().models,
      coordination: model('codex', 'gpt-5.6-sol', null) } }))
      .toThrow(/does not support effort 'null' for coordination/);
  });

  it('rejects an effort the chosen model does not support instead of substituting one', () => {
    // gpt-5.5 supports up to xhigh; claude-opus-5 supports up to max (not ultra).
    expect(() => generateSetup({ ...answers(), assignmentStrategy: 'per-job', models: { ...answers().models,
      development: model('codex', 'gpt-5.5', 'max') } }))
      .toThrow(/GPT-5.5 does not support effort 'max' for development; choose one of: low, medium, high, xhigh/);
    expect(() => generateSetup(answers(['claude'], 'ultra')))
      .toThrow(/Claude Opus 5 does not support effort 'ultra'/);
    expect(() => generateSetup(answers(['codex'], 'invented'))).toThrow(/does not support effort 'invented'/);
  });

  it('keeps mission templates unconfigured when only the personal Assistant model is chosen', () => {
    const generated = generateSetup({ ...answers(['codex'], 'high'), models: {
      coordination: model('codex', 'gpt-5.6-sol'),
    } });
    expect([...generated.files.keys()].filter(name => name.startsWith('brains/'))).toEqual(['brains/coordination.yaml']);
    expect(generated.files.get('agents/Assistant.yaml')).toContain('brain: { ref: coordination }');
    for (const id of ['Developer', 'Engineer', 'Critic', 'LocalCoordinator']) {
      expect(generated.files.get(`agent_templates/${id}.yaml`)).toBeDefined();
      expect(generated.files.get(`agent_templates/${id}.yaml`)).not.toContain('brain:');
    }
  });

  it('generates exactly the three purpose Brains and no other Brain (no combinatorial catalog)', () => {
    const generated = generateSetup(answers(['codex'], 'high'));
    expect([...generated.files.keys()].filter(name => name.startsWith('brains/')).sort()).toEqual([
      'brains/coordination.yaml', 'brains/critic.yaml', 'brains/development.yaml',
    ]);
    expect(generated.files.has('brains/claude-default.yaml')).toBe(false);
    // Nothing generated references a Brain other than the three purpose Brains.
    const refs = [...generated.files.values()].flatMap(text => [...text.matchAll(/brain: \{ ref: (\S+) \}/g)].map(match => match[1]));
    expect(refs.length).toBeGreaterThan(0);
    expect(new Set(refs)).toEqual(new Set(['development', 'critic', 'coordination']));
    expect(brainRef(generated, 'development')).toBe('development');
    expect(brainRef(generated, 'review')).toBe('critic');
    expect(brainRef(generated, 'coordination')).toBe('coordination');
    for (const work of WORK) expect(brainOf(generated, work)).toContain('model: gpt-5.6-sol\neffort: high\n');
  });

  it('maps default single/pair/team and coordinator roles to the purpose Brains', () => {
    const generated = generateSetup({
      assistantName: 'Max', subscriptions: ['codex', 'claude'], assignmentStrategy: 'per-job',
      models: {
        development: model('codex', 'gpt-5.6-sol'),
        review: model('claude-code', 'claude-opus-5'),
        coordination: model('codex', 'gpt-5.6-terra'),
      },
    });
    expect(generated.files.get('agent_templates/Developer.yaml')).toContain('brain: { ref: development }');
    expect(generated.files.get('agent_templates/Engineer.yaml')).toContain('brain: { ref: development }');
    expect(generated.files.get('agent_templates/Critic.yaml')).toContain('brain: { ref: critic }');
    expect(generated.files.get('agent_templates/LocalCoordinator.yaml')).toContain('brain: { ref: coordination }');
    for (const role of ['LocalCoordinator', 'Developer', 'Critic'])
      expect(generated.files.get(`agent_templates/${role}.yaml`))
        .toContain('monitor: { mode: fleet, interrupt: after_tool }');
    expect(generated.files.get('agents/Assistant.yaml')).toContain('brain: { ref: coordination }');
    expect(generated.files.get('agents/Assistant.yaml')).not.toContain('claude-default');
    expect(brainOf(generated, 'review')).toContain('harness: claude-code\nsession: acp\nmodel: claude-opus-5\n');
    expect(brainOf(generated, 'coordination')).toContain('model: gpt-5.6-terra\n');
    expect(generated.files.get('room_templates/single.yaml')).toContain('agent_template: Developer');
    expect(generated.files.get('room_templates/pair.yaml')).toContain('agent_template: Developer');
    expect(generated.files.get('room_templates/pair.yaml')).toContain('agent_template: Critic');
    for (const role of ['LocalCoordinator', 'Developer', 'Critic'])
      expect(generated.files.get('room_templates/team.yaml')).toContain(`agent_template: ${role}`);
    // The same experiences ship as ordinary, editable room layouts: one room each, sessions per participant.
    const layout = (name: string) => validateRoomLayout(parseYaml(generated.files.get(`room_layouts/${name}.yaml`)!), name);
    const members = (name: string) => Object.values(layout(name).rooms).map(room => room.members);
    expect(members('single')).toEqual([['developer']]);
    expect(members('pair')).toEqual([['developer', 'critic']]);
    expect(members('team')).toEqual([['local_coordinator', 'developer', 'critic']]);
    expect(members('engineering')).toEqual([['developer', 'critic']]);
    for (const name of ['single', 'pair', 'team', 'engineering'])
      for (const participant of Object.values(layout(name).participants))
        expect(generated.files.has(`agent_templates/${participant.agent_template}.yaml`)).toBe(true);
    expect(layout('pair').rooms.task.contract).toContain('Completion requires Developer evidence and Critic sign-off.');
    for (const obsolete of ['Agent', 'Architect', 'Secretary', 'Tester']) {
      expect(generated.files.has(`roles/${obsolete}.yaml`)).toBe(false);
      expect(generated.files.has(`agent_templates/${obsolete}.yaml`)).toBe(false);
    }
  });

  it('generates a catalog-valid Claude setup without claiming or inventing entitlement fallback', () => {
    const generated = generateSetup(answers(['claude'], 'high'));
    for (const work of WORK) {
      const brain = brainOf(generated, work);
      expect(brain).toContain('harness: claude-code');
      expect(brain).toContain('model: claude-opus-5');
      expect(brain).toContain('effort: high');
      expect(brain).not.toContain('model_chain');
    }
  });

  it('is byte-deterministic and rejects subscription/model mismatches', () => {
    const first = generateSetup(answers());
    const second = generateSetup(answers());
    expect([...first.files]).toEqual([...second.files]);
    expect(() => generateSetup({ ...answers(['claude']), models: answers(['codex']).models }))
      .toThrow(/outside the selected subscriptions/);
    const unknown = model('codex', 'invented-model');
    expect(() => generateSetup({ ...answers(),
      models: { development: unknown, review: unknown, coordination: unknown } }))
      .toThrow(/unknown or ambiguous supported model/);
    const wrongSession = { ...model('codex', 'gpt-5.6-sol'), session: 'other' as 'acp' };
    expect(() => generateSetup({ ...answers(),
      models: { development: wrongSession, review: wrongSession, coordination: wrongSession } }))
      .toThrow(/unknown or ambiguous supported model/);
    expect(() => generateSetup({ ...answers(), subscriptions: ['codex', 'codex'] }))
      .toThrow(/non-empty unique selection/);
    expect(() => generateSetup({ ...answers(), subscriptions: ['codex', 'other' as Subscription] }))
      .toThrow(/non-empty unique selection/);
    expect(() => generateSetup({ ...answers(), assignmentStrategy: 'impossible' as InitAnswers['assignmentStrategy'] }))
      .toThrow(/unsupported model assignment strategy/);
    for (const work of WORK)
      expect(brainOf(generateSetup(answers()), work).match(/^model:/gm)).toHaveLength(1);
  });

  it('blocks an inconsistent one-model answer and allows the same explicit per-job mix', () => {
    const mixed: InitAnswers = {
      assistantName: 'Max', subscriptions: ['codex', 'claude'], assignmentStrategy: 'one-model',
      models: {
        development: model('codex', 'gpt-5.6-sol'),
        review: model('claude-code', 'claude-opus-5'),
        coordination: model('codex', 'gpt-5.6-terra'),
      },
    };
    expect(() => generateSetup(mixed)).toThrow(/one-model assignment requires the same exact model/);
    expect(() => generateSetup({ ...mixed, assignmentStrategy: 'per-job' })).not.toThrow();
    // One model may still use a different effort for each purpose.
    expect(() => generateSetup({ ...answers(), models: { ...answers().models,
      review: model('codex', 'gpt-5.6-sol', 'max') } })).not.toThrow();
  });
});

describe('review and preflight safety', () => {
  it.each([
    { manifest: false, root: false, phrase: 'neither target exists' },
    { manifest: true, root: false, phrase: 'only the manifest exists' },
    { manifest: false, root: true, phrase: 'only the split configuration directory exists' },
    { manifest: true, root: true, phrase: 'both targets exist' },
  ])('summarizes target state $phrase', ({ manifest, root: hasRoot, phrase }) => {
    const config = join(root, 'fleet.yaml');
    if (manifest) writeFileSync(config, 'old\n', { mode: 0o600 });
    if (hasRoot) mkdirSync(splitRootFor(config), { mode: 0o700 });
    const summary = formatSetupSummary(answers(), config);
    expect(summary).toContain(`Manifest: ${config}`);
    expect(summary).toContain(`Split configuration: ${splitRootFor(config)}`);
    expect(summary).toContain(phrase);
    expect(summary).toContain('Development Brain (development): GPT-5.6 Sol (Codex, gpt-5.6-sol), effort medium');
    expect(summary).toContain('Critic Brain (critic): GPT-5.6 Sol (Codex, gpt-5.6-sol), effort medium');
    expect(summary).toContain('Coordination Brain (coordination): GPT-5.6 Sol (Codex, gpt-5.6-sol), effort medium');
    expect(summary).toContain('Personal agent: Max, Coordination Brain');
    expect(summary).toContain('three editable purpose Brains (development, critic, coordination)');
    expect(summary).toContain('catalog support is not a recommendation or entitlement claim');
    expect(summary).toContain('no model_chain is generated');
  });

  it('summarizes per-purpose models and efforts, including a model without effort', () => {
    const summary = formatSetupSummary({
      assistantName: 'Max', subscriptions: ['codex', 'claude'], assignmentStrategy: 'per-job',
      models: {
        development: model('codex', 'gpt-6-astra', 'ultra'),
        review: model('claude-code', 'claude-haiku-4-5-20251001', null),
        coordination: model('claude-code', 'claude-opus-5-5', 'max'),
      },
    }, join(root, 'fleet.yaml'));
    expect(summary).toContain('Model assignment: different models by job');
    expect(summary).toContain('Development Brain (development): GPT-6 Astra (Codex, gpt-6-astra), effort ultra');
    expect(summary).toContain('Critic Brain (critic): Claude Haiku 4.5 (Claude, claude-haiku-4-5-20251001), effort none (model has no effort setting)');
    expect(summary).toContain('Coordination Brain (coordination): Claude Opus 5.5 (Claude, claude-opus-5-5), effort max');
  });

  it('refuses before host setup when an existing purpose Brain differs, keeping it byte-identical', async () => {
    const config = join(root, 'fleet.yaml');
    const brains = join(splitRootFor(config), 'brains');
    mkdirSync(brains, { recursive: true, mode: 0o700 });
    chmodSync(splitRootFor(config), 0o700);
    const critic = join(brains, 'critic.yaml');
    const existing = '# owner Critic\nharness: codex\nsession: acp\nmodel: gpt-5.6-sol\neffort: high\n';
    writeFileSync(critic, existing, { mode: 0o600 });
    let hostCalls = 0; let publishCalls = 0;
    const deps = {
      async hostSetup() { hostCalls++; },
      async publish() { publishCalls++; throw new Error('must not publish'); },
    };
    // The chosen Critic effort (medium) differs from the existing Brain (high).
    await expect(executeInitAnswers(answers(), config, deps))
      .rejects.toThrow(/brains\/critic\.yaml already exists with different settings.*Existing Brains are kept/s);
    expect({ hostCalls, publishCalls }).toEqual({ hostCalls: 0, publishCalls: 0 });
    expect(readFileSync(critic, 'utf8')).toBe(existing);
    // A different model is likewise refused.
    await expect(executeInitAnswers({ ...answers(), assignmentStrategy: 'per-job', models: { ...answers().models,
      review: model('codex', 'gpt-5.6-terra', 'high') } }, config, deps)).rejects.toThrow(/Existing Brains are kept/);
    expect({ hostCalls, publishCalls }).toEqual({ hostCalls: 0, publishCalls: 0 });

    // An identical existing Brain (same harness/session/model/effort) is accepted and kept as-is.
    const matching = { ...answers(), models: { ...answers().models, review: model('codex', 'gpt-5.6-sol', 'high') } };
    const result = await executeInitAnswers(matching, config, { async hostSetup() { hostCalls++; }, publish: publishSetup });
    expect(result.configPath).toBe(config);
    expect(hostCalls).toBe(1);
    expect(readFileSync(critic, 'utf8')).toBe(existing);
    expect(readFileSync(join(brains, 'development.yaml'), 'utf8')).toBe(purposeBrainYaml('development', matching.models.development));
  });

  it('accepts shared-mode parents before host setup begins', async () => {
    chmodSync(root, 0o777);
    let hostCalls = 0;
    await expect(executeInitWizard(
      new ScriptedPrompter([true, [0], 0, 0, 1, 1, 1, true]), join(root, 'fleet.yaml'), {
        async hostSetup() { hostCalls++; },
        async publish() { throw new Error('publication reached'); },
      },
    )).rejects.toThrow(/publication reached/);
    expect(hostCalls).toBe(1);
  });

  it('accepts injected foreign ownership and refuses cross-device targets', () => {
    const config = join(root, 'fleet.yaml');
    writeFileSync(config, 'old\n', { mode: 0o600 });
    expect(() => preflightInitPaths(config, {
      lstat: path => {
        const actual = lstatSync(path);
        if (path === config) return new Proxy(actual, {
          get(target, property) { return property === 'uid' ? Number(target.uid) + 1 : Reflect.get(target, property, target); },
        });
        return actual;
      },
    })).not.toThrow();
    expect(() => preflightInitPaths(config, {
      stat: path => {
        const actual = lstatSync(path);
        if (path === config) return new Proxy(actual, {
          get(target, property) { return property === 'dev' ? Number(target.dev) + 1 : Reflect.get(target, property, target); },
        });
        return actual;
      },
    })).toThrow(/same-filesystem/);
  });

  it('rejects a missing or symlinked configuration parent', () => {
    expect(() => preflightInitPaths(join(root, 'missing', 'fleet.yaml'))).toThrow(/parent does not exist/);
    const real = join(root, 'real-parent');
    const linked = join(root, 'linked-parent');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, linked);
    expect(() => preflightInitPaths(join(linked, 'fleet.yaml'))).toThrow(/directory parent/);
  });
});

describe('locked replacement transaction', () => {
  it('resumes first setup at every publication boundary without a second Assistant after a lost reply', async () => {
    const config = join(root, 'fleet.yaml');
    const chosen = answers();
    const run = (cut?: string) => {
      const checkpoint = (step: string) => {
        if (cut === step) throw Error('interrupted at ' + step);
      };
      return executeInitAnswers(chosen, config, {
        async hostSetup() { checkpoint('host'); },
        async publish(path, setup) {
          const result = await publishSetup(path, setup, {
            beforeStage: () => checkpoint('preflight'),
            beforeArtifact: checkpoint,
            beforePublish: checkpoint,
          });
          checkpoint('reply');
          return result;
        },
      });
    };
    for (const cut of ['host', 'preflight', 'stage', 'recovery', 'root', 'manifest']) {
      await expect(run(cut)).rejects.toThrow('interrupted at ' + cut);
      expect(existsSync(config)).toBe(false);
      expect(existsSync(splitRootFor(config))).toBe(false);
    }
    await expect(run('reply')).rejects.toThrow('interrupted at reply');
    const visible = treeSnapshot(splitRootFor(config));
    await run();
    expect(treeSnapshot(splitRootFor(config))).toEqual(visible);
    const roles = loadConfig(config, { yamlMode: 'strict' }).roles;
    expect(roles.map(role => role.name)).toEqual(['Assistant']);
    expect(roles[0]).toMatchObject({ harness: chosen.models.coordination.harness, model: chosen.models.coordination.model });
  }, 30000);

  it('serializes on the per-setup init lock', async () => {
    const config = join(root, 'fleet.yaml');
    const lock = join(root, '.fleet.init.lock');
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, 'ts'), String(Date.now()));
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ token: 'contender', pid: process.pid }));
    const started = Date.now();
    const release = setTimeout(() => rmSync(lock, { recursive: true, force: true }), 100);
    try {
      await publishSetup(config, generateSetup(answers()));
    } finally { clearTimeout(release); }
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
    expect(readFileSync(config, 'utf8')).toContain('api_version: ours.network/fleet/v2');
  });

  it.each([
    ['traversal', (setup: ReturnType<typeof generateSetup>) => setup.files.set('../victim', 'owned\n')],
    ['absolute', (setup: ReturnType<typeof generateSetup>) => setup.files.set('/tmp/ours-fleet-init-victim', 'owned\n')],
    ['normalized traversal', (setup: ReturnType<typeof generateSetup>) => setup.files.set('brains/../victim', 'owned\n')],
    ['missing', (setup: ReturnType<typeof generateSetup>) => setup.files.delete('fleet.yaml')],
    ['extra', (setup: ReturnType<typeof generateSetup>) => setup.files.set('brains/extra.yaml', 'owned\n')],
  ])('rejects a %s generated-file set before any filesystem mutation', async (_name, mutate) => {
    const config = join(root, 'fleet.yaml');
    writeFileSync(config, 'original\n', { mode: 0o600 });
    const setup = generateSetup(answers());
    mutate(setup);
    await expect(publishSetup(config, setup)).rejects.toThrow(/unexpected, missing, or unsafe file path/);
    expect(readFileSync(config, 'utf8')).toBe('original\n');
    expect(existsSync(splitRootFor(config))).toBe(false);
    expect(readdirSync(root)).toEqual(['fleet.yaml']);
  });

  it('rejects tampered expected-path content before any filesystem mutation', async () => {
    const config = join(root, 'fleet.yaml');
    const setup = generateSetup(answers());
    setup.files.set('fleet.yaml', 'tampered\n');
    await expect(publishSetup(config, setup)).rejects.toThrow(/content does not match/);
    expect(readdirSync(root)).toEqual([]);
  });

  it('publishes only the captured canonical setup if the caller map mutates after validation', async () => {
    const config = join(root, 'fleet.yaml');
    const setup = generateSetup(answers());
    const result = await publishSetup(config, setup, {
      beforeArtifact(entry) {
        if (entry !== 'stage') return;
        setup.files.set('../../victim', 'unsafe\n');
        setup.files.set('fleet.yaml', 'tampered after validation\n');
      },
    });
    expect(existsSync(join(root, 'victim'))).toBe(false);
    expect(readFileSync(config, 'utf8')).toContain('api_version: ours.network/fleet/v2');
    expect(readFileSync(config, 'utf8')).not.toContain('tampered after validation');
    expect(result.replacedExisting).toBe(false);
  });

  it('publishes a complete valid private setup and retains absent markers', async () => {
    const config = join(root, 'fleet.yaml');
    const result = await publishSetup(config, generateSetup(answers()));
    expect(loadConfig(config, { yamlMode: 'strict' }).roles.map(role => role.name)).toEqual(['Assistant']);
    expect(lstatSync(config).mode & 0o777).toBe(0o600);
    expect(lstatSync(splitRootFor(config)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(result.recoveryPath, 'state.json'), 'utf8')))
      .toMatchObject({ manifestExisted: false, rootExisted: false });
  });

  it.each([
    { manifest: true, existingRoot: false },
    { manifest: false, existingRoot: true },
  ])('backs up exactly the partial prior targets $manifest/$existingRoot and publishes a complete pair', async ({ manifest, existingRoot }) => {
    const config = join(root, 'fleet.yaml');
    if (manifest) writeFileSync(config, generateSetup(answers()).files.get('fleet.yaml')!, { mode: 0o600 });
    if (existingRoot) {
      mkdirSync(splitRootFor(config), { mode: 0o700 });
      mkdirSync(join(splitRootFor(config), 'roles'), { mode: 0o700 });
      writeFileSync(join(splitRootFor(config), 'roles/Custom.yaml'),
        'mission: Custom role\npersona: Keep custom bytes.\nbio: Custom.\n', { mode: 0o600 });
    }
    const result = await publishSetup(config, generateSetup(answers()));
    const state = JSON.parse(readFileSync(join(result.recoveryPath, 'state.json'), 'utf8'));
    expect(state).toMatchObject({ manifestExisted: manifest, rootExisted: existingRoot });
    expect(existsSync(join(result.recoveryPath, 'fleet.yaml'))).toBe(manifest);
    expect(existsSync(join(result.recoveryPath, 'fleet'))).toBe(existingRoot);
    expect(existsSync(config)).toBe(true);
    expect(existsSync(splitRootFor(config))).toBe(true);
  });

  it('reruns without overwriting customized role, agent-template, or room-template bytes', async () => {
    const config = join(root, 'fleet.yaml');
    await publishSetup(config, generateSetup(answers(['codex'], 'low')));
    const beforeManifest = readFileSync(config, 'utf8');
    const split = splitRootFor(config);
    writeFileSync(join(split, 'roles/Developer.yaml'), 'mission: custom developer\npersona: custom\nbio: custom\n');
    writeFileSync(join(split, 'agent_templates/Developer.yaml'),
      'role: { ref: Developer }\nbrain: { ref: development }\npermissions: { approval: ask, filesystem: workspace, unattended: deny }\n');
    const single = join(split, 'room_templates/single.yaml');
    writeFileSync(single, readFileSync(single, 'utf8')
      .replace('Solo task: one Developer owns implementation and verification',
        'Customized solo task contract'));
    // A claude-default Brain from an earlier install is no longer generated but is preserved byte-for-byte.
    const legacyBrain = join(split, 'brains/claude-default.yaml');
    expect(existsSync(legacyBrain)).toBe(false);
    const legacyBytes = '# from an earlier install\nharness: claude-code\nsession: acp\nmodel: null\neffort: high\n';
    writeFileSync(legacyBrain, legacyBytes, { mode: 0o600 });
    const beforeRoot = treeSnapshot(split);
    const result = await publishSetup(config, generateSetup(answers(['claude'], 'high')));
    expect(readFileSync(legacyBrain, 'utf8')).toBe(legacyBytes);
    expect(readFileSync(join(result.recoveryPath, 'fleet.yaml'), 'utf8')).toBe(beforeManifest);
    expect(treeSnapshot(join(result.recoveryPath, 'fleet'))).toEqual(beforeRoot);
    expect(readFileSync(config, 'utf8')).toBe(beforeManifest);
    expect(treeSnapshot(split)).toEqual(beforeRoot);
  });

  it('rolls back both targets after an injected second-publication failure', async () => {
    const config = join(root, 'fleet.yaml');
    await publishSetup(config, generateSetup(answers(['codex'], 'low')));
    const beforeManifest = readFileSync(config, 'utf8');
    const beforeRoot = treeSnapshot(splitRootFor(config));
    await expect(publishSetup(config, generateSetup(answers(['claude'], 'high')), {
      beforePublish(entry) { if (entry === 'manifest') throw new Error('injected publication failure'); },
    })).rejects.toThrow(/original configuration restored/);
    expect(readFileSync(config, 'utf8')).toBe(beforeManifest);
    expect(treeSnapshot(splitRootFor(config))).toEqual(beforeRoot);
  });

  it('cleans its own staging artifact when recovery preparation fails', async () => {
    const config = join(root, 'fleet.yaml');
    await expect(publishSetup(config, generateSetup(answers()), {
      beforeArtifact(entry) { if (entry === 'recovery') throw new Error('recovery unavailable'); },
    })).rejects.toThrow(/preparation failed before publication; no configuration was changed/);
    expect(existsSync(config)).toBe(false);
    expect(existsSync(splitRootFor(config))).toBe(false);
    expect(readdirSync(root).filter(name => name.includes('init-stage') || name.includes('init-recovery')))
      .toEqual([]);
  });

  it('never overwrites an unproven path during rollback and retains recovery evidence', async () => {
    const config = join(root, 'fleet.yaml');
    await publishSetup(config, generateSetup(answers(['codex'], 'low')));
    let failure: Error | undefined;
    try {
      await publishSetup(config, generateSetup(answers(['claude'], 'high')), {
        beforePublish(entry) {
          if (entry === 'manifest') writeFileSync(config, 'foreign\n', { mode: 0o600 });
        },
      });
    } catch (error) { failure = error as Error; }
    expect(failure?.message).toMatch(/publication and rollback failed; recovery evidence retained/);
    expect(readFileSync(config, 'utf8')).toBe('foreign\n');
    const match = failure?.message.match(/retained at ([^;]+);/);
    expect(match).toBeTruthy();
    expect(readFileSync(join(match![1], 'fleet.yaml'), 'utf8')).toContain('api_version: ours.network/fleet/v2');
  });

  it('refuses symlinks and validates existing shared-mode content before staging', async () => {
    const real = join(root, 'real.yaml');
    writeFileSync(real, 'old\n', { mode: 0o600 });
    const linked = join(root, 'linked.yaml');
    symlinkSync(real, linked);
    await expect(publishSetup(linked, generateSetup(answers()))).rejects.toThrow(/non-regular file/);
    expect(readdirSync(root).some(name => name.includes('init-stage'))).toBe(false);

    const config = join(root, 'unsafe.yaml');
    writeFileSync(config, 'old\n', { mode: 0o644 });
    mkdirSync(splitRootFor(config), { mode: 0o700 });
    chmodSync(config, 0o644);
    await expect(publishSetup(config, generateSetup(answers()))).rejects.toThrow(/top-level YAML document must be a mapping/);
  });

  it('refuses a symlink anywhere inside the existing split tree', async () => {
    const config = join(root, 'fleet.yaml');
    mkdirSync(splitRootFor(config), { mode: 0o700 });
    writeFileSync(join(root, 'outside'), 'old\n', { mode: 0o600 });
    symlinkSync(join(root, 'outside'), join(splitRootFor(config), 'linked'));
    expect(() => preflightInitPaths(config)).toThrow(/non-regular file/);
  });

  it.skipIf(process.platform === 'win32')('retains inspectable evidence after a hard kill during publication', async () => {
    const config = join(root, 'fleet.yaml');
    await publishSetup(config, generateSetup(answers(['codex'], 'low')));
    const before = new Set(readdirSync(root));
    const child = join(root, 'hard-kill.mjs');
    const moduleUrl = new URL('../dist/init-wizard.js', import.meta.url).href;
    const claudeHarnessUrl = new URL('../dist/harness/claude-code.js', import.meta.url).href;
    const codexHarnessUrl = new URL('../dist/harness/codex.js', import.meta.url).href;
    writeFileSync(child, [
      `import ${JSON.stringify(claudeHarnessUrl)};`,
      `import ${JSON.stringify(codexHarnessUrl)};`,
      `import { generateSetup, publishSetup } from ${JSON.stringify(moduleUrl)};`,
      `const model = { harness: 'claude-code', session: 'acp', model: 'claude-opus-5', effort: 'high' };`,
      `const answers = { assistantName: 'Max', subscriptions: ['claude'], assignmentStrategy: 'one-model', models: { development: model, review: model, coordination: model } };`,
      `await publishSetup(${JSON.stringify(config)}, generateSetup(answers), { beforePublish(entry) { if (entry === 'manifest') process.kill(process.pid, 'SIGKILL'); } });`,
    ].join('\n'), { mode: 0o600 });
    const result = spawnSync(process.execPath, [child], { encoding: 'utf8' });
    expect(result.signal).toBe('SIGKILL');
    expect(existsSync(config)).toBe(false);
    expect(readFileSync(join(splitRootFor(config), 'agent_templates/Developer.yaml'), 'utf8'))
      .toContain('brain: { ref: development }');
    const created = readdirSync(root).filter(name => !before.has(name) && name !== 'hard-kill.mjs');
    expect(created.some(name => name.includes('init-recovery'))).toBe(true);
    expect(created.some(name => name.includes('init-stage'))).toBe(true);
  });
});

it('adds engineering to an existing wizard install with the selected development brain', async () => {
  const config = join(root, 'fleet.yaml');
  await publishSetup(config, generateSetup(answers()));
  const split = splitRootFor(config);
  for (const relative of ['roles/Engineer.yaml', 'agent_templates/Engineer.yaml', 'room_templates/engineering.yaml'])
    rmSync(join(split, relative));
  const before = treeSnapshot(split);
  const result = migratePackagedRoleDefaults(config, { write: true });
  expect(result.removals).toEqual([]);
  expect(result.replacements).toEqual([]);
  const cfg = loadConfig(config, { yamlMode: 'strict' });
  expect(cfg.agentTemplates?.Engineer.brain).toEqual(cfg.agentTemplates?.Developer.brain);
  expect(cfg.agentTemplates?.Engineer.permissions).toEqual({ approval: 'allow', filesystem: 'unrestricted' });
  const after = treeSnapshot(split);
  for (const [path, bytes] of Object.entries(before)) expect(after[path], path).toBe(bytes);
  expect(migratePackagedRoleDefaults(config, { write: true }).additions).toEqual([]);
});

it('preserves literal inline brain data and existing custom Engineer files on migration', async () => {
  const config = join(root, 'fleet.yaml');
  await publishSetup(config, generateSetup(answers()));
  const split = splitRootFor(config);
  const developer = join(split, 'agent_templates/Developer.yaml');
  const brain = { inline: { harness: 'codex', session: 'acp', model: "custom-$&-$`-$'-model" } };
  writeFileSync(developer, readFileSync(developer, 'utf8').replace('brain: { ref: development }',
    () => `brain: ${JSON.stringify(brain)}`));
  const engineer = join(split, 'agent_templates/Engineer.yaml');
  rmSync(engineer);
  migratePackagedRoleDefaults(config, { write: true });
  expect(loadConfig(config).agentTemplates?.Engineer.brain).toEqual(loadConfig(config).agentTemplates?.Developer.brain);
  const custom = readFileSync(engineer, 'utf8') + '# owner customization\n';
  writeFileSync(engineer, custom);
  expect(migratePackagedRoleDefaults(config, { write: true }).preserved).toContain(engineer);
  expect(readFileSync(engineer, 'utf8')).toBe(custom);
});
