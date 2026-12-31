import { it, expect, vi } from 'vitest';
import { acpSettings } from '../src/harness/acp-settings.js';
import { appServerSettings } from '../src/harness/codex-app-server-settings.js';
import {
  changeSettings,
  settingsSnapshot,
} from '../src/session/model-settings.js';

for (const effortId of ['reasoning_effort', 'effort']) {
  it(
    'normalizes and refreshes ACP ' +
      effortId +
      ' options, rejects stale, busy or arbitrary changes',
    async () => {
      const options = (model: string) => [
        {
          id: 'model',
          type: 'select',
          category: 'model',
          currentValue: model,
          options: [
            {
              group: 'test',
              options: [
                { value: 'a', name: 'A' },
                { value: 'b', name: 'B' },
              ],
            },
          ],
        },
        {
          id: effortId,
          type: 'select',
          category: 'thought_level',
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            ...(model === 'a' ? [{ value: 'high', name: 'High' }] : []),
          ],
        },
        {
          id: 'mode',
          type: 'select',
          category: 'mode',
          currentValue: 'restricted',
          options: [{ value: 'full' }],
        },
      ];
      let current = options('a');
      const apply = vi.fn(async (id: string, value: string) => {
        expect(id).toBe('model');
        current = options(value);
        return current;
      });
      const adapter = () => acpSettings(current, apply);
      const read = () => settingsSnapshot('g', adapter());
      const before = read();
      expect(before.fields.map((f) => f.kind)).toEqual(['model', 'effort']);
      expect(before.fields[0].options[0]).toEqual({ value: 'a', label: 'A' });
      const change = {
        generation: 'g',
        revision: before.revision,
        kind: 'model' as const,
        value: 'b',
      };
      for (const patch of [
        { generation: 'old' },
        { revision: 'bad' },
        { kind: 'mode', value: 'full' },
        { value: 'unknown' },
      ]) {
        expect(
          (await changeSettings('g', adapter(), { ...change, ...patch } as any, false)).error,
        ).toBeDefined();
      }
      expect((await changeSettings('g', adapter(), change, true)).error).toBe('busy');
      expect(apply).not.toHaveBeenCalled();
      const after = await changeSettings('g', adapter(), change, false);
      expect(after.fields[0].value).toBe('b');
      expect(after.fields[1].options.map((x) => x.value)).toEqual(['low']);
      expect(after.revision).not.toBe(before.revision);
      expect((await changeSettings('g', adapter(), change, false)).error).toBe('stale');
      expect(apply).toHaveBeenCalledTimes(1);
    },
  );
}
it('never returns raw adapter failures or confirms a refused change', async () => {
  const adapter = acpSettings(
    [
      {
        type: 'select',
        id: 'effort',
        category: 'thought_level',
        currentValue: 'low',
        options: [{ value: 'high', name: 'High' }],
      },
    ],
    async () => {
      throw Object.assign(Error('private data'), { code: -32602 });
    },
  );
  const { generation, revision } = settingsSnapshot('g', adapter);
  const result = await changeSettings(
    'g',
    adapter,
    { generation, revision, kind: 'effort', value: 'high' },
    false,
  );
  expect(result.error).toBe('rejected');
  expect(JSON.stringify(result)).not.toContain('private');
  expect(result.fields[0].value).toBe('low');
});
it('app server lists only offered models, no silent replacement when effort changes', async () => {
  const write = vi.fn();
  const adapter = appServerSettings(
    [
      { id: 'a', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { id: 'b', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      { id: 'private', hidden: true },
    ],
    { model: 'a', effort: 'high' },
    write,
  );
  const { generation, revision, fields } = settingsSnapshot('g', adapter);
  expect(fields[0].options.map((o) => o.value)).toEqual(['a', 'b']);
  expect(fields[1].options.map((o) => o.value)).toEqual(['high']);
  const result = await changeSettings(
    'g',
    adapter,
    { generation, revision, kind: 'model', value: 'b' },
    false,
  );
  expect(result.fields[1].value).toBeUndefined();
  expect(result.fields[1].options.map((o) => o.value)).toEqual(['low']);
  expect(write).toHaveBeenCalledWith({ model: 'b', effort: undefined });
});

it('offers native session settings through the same contract with separate scopes and no speculative acknowledgement', async () => {
  const { nativeModelSettings } = await import('../src/harness/native-model-settings.js');
  const command = vi.fn(),
    write = vi.fn();
  const target = {
    generation: 'g',
    busy: () => false,
    run: command,
    write,
    read: () => ({
      status: 'idle' as const,
      messages: [],
      queued: [],
      settings: { model: 'a', effort: 'low' },
      settingsOptions: { model: [{ value: 'a' }], effort: { a: [{ value: 'high' }] } },
      commands: [
        {
          name: 'effort',
          description: '',
          source: 'builtin',
          scope: 'session_and_default' as const,
        },
      ],
    }),
  };
  for (const harness of ['claude', 'codex'] as const) {
    const deps = {
      claudeModels: async () => ({
        state: 'known' as const,
        models: [{ id: 'a', label: 'A', efforts: ['high'] }],
      }),
    };
    const current = await nativeModelSettings(harness, target, deps);
    expect(current.fields[1].scope).toBe(harness === 'claude' ? 'model' : 'session');
    const after = await nativeModelSettings(harness, target, deps, {
      generation: 'g',
      revision: current.revision,
      kind: 'effort',
      value: 'high',
    });
    expect(after.error).toBe('unconfirmed');
    expect(after.fields[1].value).toBe('low');
  }
  expect(command).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
});
