import { describe, expect, it, vi } from 'vitest';
import { createClaudeModelDiscovery, offeredClaudeModels } from '../src/harness/claude-models.js';
import { harnessCapabilities, validateBrainChoice } from '../src/application/harness-capabilities.js';
import { registerAdapter } from '../src/harness/registry.js';
import { makeClaudeCodeAdapter } from '../src/harness/claude-code.js';
import { makeCodexAdapter } from '../src/harness/codex.js';
import { makeHermesAdapter } from '../src/harness/hermes.js';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Rows as Claude Code 2.1.354 returned them. */
const rows = [
  { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', supportedEffortLevels: efforts },
  { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: efforts },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
  { value: 'mystery', displayName: 'Unresolved alias' },
];

describe('Claude model discovery', () => {
  it('uses only unambiguous resolved aliases from a current account, without querying on restart',async()=>{
    let stamp='a', now=1;
    const ask=vi.fn(async()=>rows);
    const catalog=createClaudeModelDiscovery({runtime:()=>({stamp,executable:'claude',env:{}}),ask,now:()=>now});
    const same=()=>catalog.matches('opus','claude-opus-5-6');
    expect(same()).toBe(false);
    await catalog();
    expect(same()).toBe(true);
    expect(catalog.matchesRole({model:'opus'} as never,'claude-opus-5-6')).toBe(true);
    expect(catalog.matchesRole({model:'opus',session_options:{acp:{command:['other']}}} as never,'claude-opus-5-6')).toBe(false);
    expect(catalog.matches('claude-opus-5-6','opus')).toBe(true);
    expect(catalog.matches('opus','claude-opus-4-6')).toBe(false);
    expect(catalog.matches('default','claude-opus-5-6')).toBe(false);
    now+=310000;
    expect(same()).toBe(false);
    await catalog();
    stamp='b';
    expect(same()).toBe(false);
    ask.mockResolvedValueOnce([...rows,{...rows[1],resolvedModel:'claude-opus-4-6'}]);
    await catalog();
    expect(same()).toBe(false);
    expect(ask).toHaveBeenCalledTimes(3);
  });
  it('keeps exact IDs once, with the efforts Claude reports', () => {
    expect(offeredClaudeModels(rows)).toEqual([
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', efforts },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', efforts: [] },
    ]);
  });

  it('asks once per executable and sign-in, and asks again after a failure or an update', async () => {
    let stamp = 'a', now = 0;
    const ask = vi.fn(async () => rows);
    const discover = createClaudeModelDiscovery({ runtime: () => ({ executable: 'claude', env: {}, stamp }), ask, now: () => now });
    await Promise.all([discover(), discover()]);
    await discover();
    expect(ask).toHaveBeenCalledTimes(1);
    stamp = 'b'; ask.mockRejectedValueOnce(new Error('not signed in'));
    expect(await discover()).toEqual({ state: 'unknown', reason: 'not signed in' });
    now += 11_000;
    expect(await discover()).toMatchObject({ state: 'known' });
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('offers a model Claude reports before Fleet maintains it, and keeps the maintained list when Claude cannot answer', async () => {
    const report = (claudeModels: any) => harnessCapabilities({ harnesses: ['claude-code'], claudeModels, checkReadiness: false });
    registerAdapter(makeClaudeCodeAdapter());
    const known = await report(async () => ({ state: 'known', models: offeredClaudeModels(rows) }));
    expect(known.harnesses[0].models[0]).toMatchObject({ id: 'claude-opus-5-6', available: true, efforts });
    expect(known.harnesses[0].models.find(model => model.id === 'claude-opus-4-6')).toMatchObject({ source: 'runtime-discovery' });
    expect(validateBrainChoice(known, { harness: 'claude-code', model: 'claude-opus-4-6', effort: 'xhigh' })).toMatchObject({ ok: false });
    const unknown = await report(async () => ({ state: 'unknown', reason: 'timeout' }));
    expect(unknown.harnesses[0].discovery).toEqual({ state: 'unknown', reason: 'timeout' });
    expect(unknown.harnesses[0].models.find(model => model.id === 'claude-opus-5-6')).toMatchObject({ available: true, efforts });
  });
});

it('offers only installed harnesses and reports the missing ones with their reason', async () => {
  // This host: Claude and Codex installed, Codex without its optional Ours plugin, no Hermes.
  const exec = (async (command: string, args: string[] = []) => command === 'hermes-acp' || args[0] === 'plugin'
    ? { code: 127, stdout: '', stderr: 'not found' } : { code: 0, stdout: '1.0.0', stderr: '' }) as any;
  for (const adapter of [makeClaudeCodeAdapter(exec), makeCodexAdapter(exec), makeHermesAdapter(exec)]) registerAdapter(adapter);
  try {
    const report = await harnessCapabilities({ harnesses: ['claude-code', 'codex', 'hermes'] });
    expect(report.harnesses.map(item => [item.harness, item.ready])).toEqual([['claude-code', true], ['codex', false]]);
    expect(report.unavailable).toEqual([expect.objectContaining({ harness: 'hermes', reason: expect.stringContaining('hermes-acp unavailable') })]);
  } finally {
    for (const adapter of [makeClaudeCodeAdapter(), makeCodexAdapter(), makeHermesAdapter()]) registerAdapter(adapter);
  }
});

describe('native permission modes', () => {
  const role = (permissions: object, extra: object = {}) => ({ name: 'R', session: 'acp', permissions, ...extra }) as any;
  it('sends the requests of a Codex role that asks to the Owner, not to Auto review', () => {
    const codex = makeCodexAdapter();
    const mode = (value: any) => codex.effectivePermissionMode!(value).nativeMode;
    expect(mode(role({ approval: 'ask', filesystem: 'workspace' }))).toBe('workspace-write');
    expect(mode(role({ approval: 'deny', filesystem: 'workspace' }))).toBe('workspace-write');
    expect(mode(role({ approval: 'ask', filesystem: 'workspace' }, { harness_options: { sandbox: 'workspace-write' } }))).toBe('workspace-write');
    expect(mode(role({ approval: 'ask', filesystem: 'read-only' }))).toBe('read-only');
    expect(mode(role({ approval: 'auto', filesystem: 'workspace' }))).toBe('agent');
    expect(mode(role({ approval: 'allow', filesystem: 'workspace' }))).toBe('agent-full-access');
    // An unverified custom adapter may not have the preset.
    expect(mode(role({ approval: 'ask', filesystem: 'workspace' }, { session_options: { acp: { command: 'custom' } } }))).toBe('agent');
  });
  it('maps ask, auto and allow to Claude\'s Manual, Auto and bypass modes, on launch and in the report', () => {
    const claude = makeClaudeCodeAdapter();
    for (const [approval, native] of [['ask', 'default'], ['auto', 'auto'], ['allow', 'bypassPermissions']] as const) {
      const configured = role({ approval, filesystem: 'workspace' });
      expect(claude.effectivePermissionMode!(configured)).toEqual({ fleetMode: approval, nativeMode: native });
      expect(claude.translatePermissions(configured.permissions)).toMatchObject({ native: { permission_mode: native } });
    }
  });
});
