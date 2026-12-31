import { it, expect, vi } from 'vitest';
import { TeamReadiness, type ReadinessDeps } from '../src/application/team-readiness.js';

it.each([
  ['claude-code', 'codex-app-server'],
  ['codex', 'unknown'],
  ['__proto__', 'acp'],
])(
  'rejects unsupported %s/%s before contacting any account or executable',
  async (harness, session) => {
    const called = vi.fn(async () => {
      throw Error('must never be called');
    });
    const readiness = new TeamReadiness({
      snapshot: () => ({
        profileId: 'one',
        stamp: 'auth',
        choice: { brain: 'x', version: 'v', model: 'sol', harness, session, effort: null },
      }),
      account: called,
      installation: called,
      offers: called,
    } satisfies ReadinessDeps);
    const result = await readiness.check('development');
    expect(called).not.toHaveBeenCalled();
    expect(result.reason).toBe('model');
  },
);

import { claudeTeamOffers } from '../src/harness/claude-models.js';
import { codexTeamOffers } from '../src/harness/codex-models.js';
import { teamOffers } from '../src/harness/team-offers.js';
import { profileHome } from '../src/subscriptions/store.js';

it('uses the reviewed profile for each fresh Claude model check', async () => {
  const runtime = vi.fn((profileId?: string) => ({
    executable: 'mock',
    env: { PROFILE: profileId },
    stamp: 'a',
  }));
  const ask = vi.fn(async (_bin: string, env: NodeJS.ProcessEnv) => [
    {
      value: 'opus',
      displayName: 'O',
      resolvedModel: 'claude-opus-' + env.PROFILE,
      supportedEffortLevels: ['high'],
    },
  ]);
  for (let i = 0; i < 2; i++) {
    const offers = await claudeTeamOffers('reviewed', 'acp', runtime, ask);
    expect(offers).toMatchObject([{ id: 'claude-opus-reviewed', efforts: ['high'] }]);
  }
  expect(ask).toHaveBeenCalledTimes(2);
});
it.each([
  ['acp', 'bundled'],
  ['codex-app-server', 'local'],
])('uses the reviewed account and %s runtime', async (session, expected) => {
  const result = await codexTeamOffers('reviewed', session, {
    acp: async () => ({
      source: 'bundled' as const,
      entry: 'entry',
      version: '1',
      executable: 'bundled',
    }),
    installed: () => 'local',
    models: async (bin, env, ms) => {
      expect(bin).toBe(expected);
      expect(env.CODEX_HOME).toBe(profileHome('codex', 'reviewed'));
      expect(ms).toBe(5000);
      return [{ id: 'sol', efforts: ['high'] }];
    },
  });
  expect(result).toEqual([{ id: 'sol', efforts: ['high'] }]);
});
it('does not fallback to a different provider for an unsupported request', () => {
  expect(() =>
    teamOffers({ profileId: 'one', choice: { harness: '__proto__', session: 'acp' } }),
  ).toThrow('Unsupported');
});
