import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TeamReadiness, type ReadinessDeps } from '../src/application/team-readiness.js';
import type { TeamPurpose } from '../src/application/team-models.js';

const purposes: TeamPurpose[] = ['development', 'critic', 'coordination'];
const choice = {
  brain: 'work',
  version: 'v',
  model: 'sol',
  harness: 'codex',
  session: 'acp',
  effort: 'high',
};
const capabilities = {
  harnesses: [
    {
      harness: 'codex',
      sessions: ['acp'],
      ready: true,
      checks: [],
      modelRequired: true,
      customModels: false,
      models: [
        { id: 'sol', label: 'Sol', efforts: ['high'], available: true, source: 'adapter' as const },
      ],
    },
  ],
};
const launch = { version: 'v', permitted: () => true, space: () => true };
function fixture() {
  const state = { profileId: 'private-id', stamp: 'auth1', choice: { ...choice } };
  const health = vi.fn(async () => ({
    health: { state: 'ok' as const, detail: 'secret' },
    account: { email: 'sensitive@example.org' },
  }));
  const offers = vi.fn(async () => [{ id: 'sol', efforts: ['high'] }]);
  const deps: ReadinessDeps = {
    snapshot: () => state,
    account: health,
    offers,
    installation: async () => capabilities,
  };
  return { state, health, offers, deps, plan: new TeamReadiness(deps) };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100000);
});
afterEach(() => vi.useRealTimers());

it('shares a profile across four seats for <15 s and never across plans or a sign-in', async () => {
  const { plan, health, offers, state, deps } = fixture();
  for (const [index, purpose] of [...purposes, 'development' as const].entries()) {
    const out = await plan.check(purpose, launch);
    expect(out.reason).toBe('ready');
    expect(JSON.stringify(out)).not.toMatch(/secret|sensitive|private-id|auth1/);
    expect(health).toHaveBeenCalledTimes(index === 3 ? 2 : 1);
    await vi.advanceTimersByTimeAsync(5000);
  }
  expect(offers).toHaveBeenCalledTimes(2);
  await new TeamReadiness(deps).check('critic', launch);
  expect(offers).toHaveBeenCalledTimes(3);
  state.stamp = 'auth2';
  await plan.check('critic', launch);
  expect(offers).toHaveBeenCalledTimes(4);
});
it('display results live under 60 s and do not authorize a new plan', async () => {
  const { plan, health } = fixture();
  await plan.check('critic');
  await vi.advanceTimersByTimeAsync(59999);
  await plan.check('critic');
  expect(health).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await plan.check('critic');
  expect(health).toHaveBeenCalledTimes(2);
  await plan.check('critic', launch);
  expect(health).toHaveBeenCalledTimes(3);
});
it('rechecks version, permissions, capacity, and revocation on every seat', async () => {
  const { plan, deps } = fixture();
  expect((await plan.check('development', { ...launch, version: 'old' })).reason).toBe('changed');
  expect((await plan.check('development', launch)).reason).toBe('ready');
  expect((await plan.check('development', { ...launch, permitted: () => false })).reason).toBe(
    'permission',
  );
  expect((await plan.check('critic', { ...launch, space: () => false })).reason).toBe('capacity');
  deps.snapshot = () => ({ reason: 'missing' });
  expect((await plan.check('critic', launch)).reason).toBe('missing');
});
it('blocks a profile change during discovery even if the provider responded successfully', async () => {
  const { state, deps, plan } = fixture();
  deps.offers = async () => {
    state.profileId = 'replacement';
    return [{ id: 'sol', efforts: ['high'] }];
  };
  expect((await plan.check('critic', launch)).reason).toBe('changed');
});
it('checks actual effort and model availability independently of the adapter', async () => {
  const { offers, plan } = fixture();
  offers.mockResolvedValueOnce([{ id: 'sol', efforts: ['low'] }]).mockResolvedValueOnce([]);
  expect((await plan.check('critic', launch)).reason).toBe('effort');
  expect((await plan.check('critic', launch)).reason).toBe('model');
  expect((await plan.check('critic', launch)).reason).toBe('ready');
});
it('blocks logout and exhausted quota, then recovers with fresh data', async () => {
  const { deps, plan } = fixture();
  deps.account = async () => ({ health: { state: 'signed_out' } });
  expect((await plan.check('critic', launch)).reason).toBe('sign_in');
  deps.account = async () => ({
    health: { state: 'ok' },
    usage: { windows: [], source: 'probe', exhausted: true },
  });
  expect((await plan.check('critic', launch)).reason).toBe('quota');
  deps.account = async () => ({ health: { state: 'ok' } });
  expect((await plan.check('critic', launch)).reason).toBe('ready');
});
it('bounds each attempt to 5s with one retry after 2s and reports only the source and last success', async () => {
  const { plan, offers } = fixture();
  await plan.check('critic', launch);
  await vi.advanceTimersByTimeAsync(15001);
  offers.mockImplementation(() => new Promise(() => {}));
  const pending = plan.check('critic', launch);
  await vi.advanceTimersByTimeAsync(6999);
  expect(offers).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5001);
  expect(offers).toHaveBeenCalledTimes(3);
  expect(await pending).toMatchObject({ reason: 'offers', lastSuccess: 100000 });
});
it('strips raw provider failures and refuses unreadable configuration', async () => {
  const { deps, plan } = fixture();
  deps.account = async () => {
    throw Error('private-error@example.org');
  };
  const pending = plan.check('coordination', launch);
  await vi.advanceTimersByTimeAsync(2000);
  const result = await pending;
  expect(result.reason).toBe('account');
  expect(JSON.stringify(result)).not.toContain('private-error');
  deps.snapshot = () => {
    throw Error('/home/secret');
  };
  expect((await plan.check('coordination', launch)).reason).toBe('settings');
});

it('rejects a cached approval after a refusal or a different active profile', async () => {
  const { plan, health, deps, state } = fixture();
  await plan.check('critic', launch);
  deps.snapshot = () => ({ reason: 'changed' });
  await plan.check('critic', launch);
  deps.snapshot = () => state;
  await plan.check('critic', launch);
  expect(health).toHaveBeenCalledTimes(2);
});
it('shows only offered model IDs and effort values the adapter can use, never arbitrary strings', async () => {
  const { plan, offers } = fixture();
  offers.mockResolvedValue([
    { id: 'sol', efforts: ['high', 'low', '/home/user'] },
    { id: 'private@example.org', efforts: [] },
  ]);
  const result = await plan.check('development');
  expect(result).toMatchObject({ available: [{ model: 'sol', efforts: ['high'] }] });
  expect(JSON.stringify(result)).not.toMatch(/@|home/);
});
it('invalidating while checking cannot let a cancelled plan regain admission', async () => {
  const { plan, deps } = fixture();
  deps.offers = async () => {
    plan.invalidate();
    return [{ id: 'sol', efforts: ['high'] }];
  };
  expect((await plan.check('development', launch)).reason).toBe('changed');
});

it('refuses another account within the same active profile, including when a previously seen profile is cached', async () => {
  const { plan, state } = fixture();
  const { subscriptionAccountRef } = await import('../src/application/team-account.js');
  Object.assign(state, {
    accountRef: subscriptionAccountRef('private-id', { email: 'sensitive@example.org' }),
  });
  expect((await plan.check('development', launch)).reason).toBe('ready');
  Object.assign(state, {
    accountRef: subscriptionAccountRef('private-id', { email: 'another@example.org' }),
  });
  expect((await plan.check('critic', launch)).reason).toBe('account_changed');
  Object.assign(state, { accountRef: null });
  expect((await plan.check('development', launch)).reason).toBe('account_changed');
});
it('rechecks once after credential rotation, never after changed profile or approval', async () => {
  const { plan, state, offers, health } = fixture();
  offers.mockImplementationOnce(async () => {
    state.stamp = 'auth2';
    return [{ id: 'sol', efforts: ['high'] }];
  });
  expect((await plan.check('development', launch)).reason).toBe('ready');
  expect(health).toHaveBeenCalledTimes(2);
  expect((await plan.check('critic', launch)).reason).toBe('ready');
  expect(health).toHaveBeenCalledTimes(2);
  plan.invalidate();
  offers.mockImplementation(async () => {
    state.stamp += 'x';
    return [{ id: 'sol', efforts: ['high'] }];
  });
  expect((await plan.check('critic', launch)).reason).toBe('changed');
  expect(health).toHaveBeenCalledTimes(4);
});
it('does not reapprove a different account during a file refresh', async () => {
  const { plan, state, offers, health } = fixture();
  const { subscriptionAccountRef } = await import('../src/application/team-account.js');
  Object.assign(state, {
    accountRef: subscriptionAccountRef('private-id', { email: 'sensitive@example.org' }),
  });
  offers.mockImplementationOnce(async () => {
    state.stamp = 'new';
    health.mockResolvedValue({
      health: { state: 'ok', detail: '' },
      account: { email: 'other@example.org' },
    });
    return [{ id: 'sol', efforts: ['high'] }];
  });
  expect((await plan.check('critic', launch)).reason).toBe('account_changed');
});
it('reuses an unavailable provider only in the same display request and account context', async () => {
  const { plan, offers, deps, state } = fixture();
  offers.mockRejectedValue(Error('unavailable'));
  const pending = plan.check('development');
  await vi.advanceTimersByTimeAsync(2000);
  expect((await pending).reason).toBe('offers');
  const next = plan.check('critic');
  await vi.advanceTimersByTimeAsync(2000);
  expect((await next).reason).toBe('offers');
  expect(offers).toHaveBeenCalledTimes(2);
  offers.mockResolvedValue([{ id: 'sol', efforts: ['high'] }]);
  expect((await new TeamReadiness(deps).check('critic')).reason).toBe('ready');
  expect((await plan.check('development', launch)).reason).toBe('ready');
  state.stamp = 'new';
  expect((await plan.check('coordination')).reason).toBe('ready');
});

it('reports actual choices when no model was selected and rejects drift from a sealed account', async () => {
  const { plan, state } = fixture();
  state.choice.model = 'default';
  expect(await plan.check('critic')).toMatchObject({
    reason: 'model',
    available: [{ model: 'sol', efforts: ['high'] }],
  });
  state.choice.model = 'sol';
  const { fingerprint } = await import('../src/application/team-models.js');
  const { subscriptionAccountRef } = await import('../src/application/team-account.js');
  const grant = fingerprint({
    version: 'v',
    brain: 'work',
    accountRef: subscriptionAccountRef('private-id', { email: 'sensitive@example.org' }),
  });
  expect((await plan.check('critic', { ...launch, grant })).reason).toBe('ready');
  expect((await plan.check('critic', { ...launch, grant: 'different' })).reason).toBe(
    'account_changed',
  );
});

it('offers the other subscription without replacing a signed-out template', async () => {
  const { listTeamChoices } = await import('../src/application/team-probes.js');
  const rows = await listTeamChoices((harness) => {
    const { deps, state, plan } = fixture();
    if (!harness) {
      state.choice.harness = 'claude-code';
      deps.account = async () => ({ health: { state: 'signed_out' } });
      deps.installation = async () => ({
        harnesses: capabilities.harnesses.map((h) => ({ ...h, harness: 'claude-code' })),
      });
    } else state.choice.model = 'default';
    return plan;
  });
  expect(rows.slice(0, 3).map((r) => r.reason)).toEqual(['sign_in', 'sign_in', 'sign_in']);
  expect(rows[3]).toMatchObject({
    purpose: 'discovery',
    reason: 'available',
    harness: 'codex',
    available: [{ model: 'sol', efforts: ['high'] }],
  });
});
