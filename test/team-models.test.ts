import { it, expect } from 'vitest';
import { resolveTeamModel } from '../src/application/team-models.js';
const inline = { harness: 'claude-code', session: 'acp', model: 'opus', effort: 'medium' } as const;
const preset = { harness: 'codex', session: 'acp', model: 'sol', effort: 'high' } as const;
const config = {
  workspaceId: 'w',
  profiles: { codex: 'one', claude: 'two' },
  brains: { critic: preset },
  templates: { Critic: { brain: { inline } } },
};
it('respects inline templates independently of the similarly named preset', () => {
  const choice = resolveTeamModel(config, 'critic');
  expect(choice?.value).toEqual(inline);
  expect(resolveTeamModel(config, 'critic', 'critic')?.value).toEqual(preset);
  expect(resolveTeamModel(config, 'critic', 'missing')).toBeUndefined();
  expect(resolveTeamModel(config, 'critic', { ...inline, model: 'other' })?.value.model).toBe(
    'other',
  );
  expect(resolveTeamModel(config, 'critic', { ...inline, env: {} } as any)).toBeUndefined();
});
it('allows discovery for unconfigured templates, never selects a default implicitly', () => {
  const empty = {
    ...config,
    templates: { Critic: { brain: { inline: { ...inline, model: null } } } },
  };
  expect(resolveTeamModel(empty, 'critic')?.value.model).toBeNull();
  expect(resolveTeamModel(empty, 'critic', preset)?.value.model).toBe('sol');
});
it('can reconstruct old named plans by exact version, not by the new template', () => {
  const old = resolveTeamModel(config, 'critic', 'critic')!;
  expect(resolveTeamModel(config, 'critic', undefined, old.version)?.value).toEqual(preset);
  expect(
    resolveTeamModel(
      { ...config, profiles: { ...config.profiles, codex: 'changed' } },
      'critic',
      undefined,
      old.version,
    )?.value,
  ).toEqual(
    resolveTeamModel(
      { ...config, profiles: { ...config.profiles, codex: 'changed' } },
      'critic',
    )?.value,
  );
});
it('restores the saved model definition whatever the presets, profile or workspace are now', () => {
  const prior = resolveTeamModel(config, 'critic', 'critic')!;
  const recover = (state: Parameters<typeof resolveTeamModel>[0]) =>
    resolveTeamModel(state, 'critic', undefined, undefined, undefined, { value: prior.value });
  for (const state of [
    { ...config, brains: { critic: inline } },
    { ...config, brains: {} },
    { ...config, profiles: { ...config.profiles, codex: 'other' } },
    { ...config, workspaceId: 'other' },
  ])
    expect(recover(state)?.value).toEqual(prior.value);
});

it('does not borrow the personal Brain for a mission role with no model yet', () => {
  const pending = { ...config, brains: { coordination: preset }, templates: { Developer: {}, Critic: {}, LocalCoordinator: {} } };
  expect(resolveTeamModel(pending, 'development')).toBeUndefined();
  expect(resolveTeamModel(pending, 'critic')).toBeUndefined();
  expect(resolveTeamModel(pending, 'coordination')).toBeUndefined();
  expect(resolveTeamModel(pending, 'development', preset)?.value).toEqual(preset);
});
