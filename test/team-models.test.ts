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
    ),
  ).toBeUndefined();
});
