import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import '../src/harness/codex.js';
import { getAdapter, registerAdapter } from '../src/harness/registry.js';
import { updateSubscriptionState } from '../src/subscriptions/store.js';
import { SessionCatalog } from '../src/application/session-catalog.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'catalog-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('catalog-before-launch validates an additional harness without any bundled model probe', async () => {
  const checkPrereqs = vi.fn(async () => ({ ok: true, checks: [] }));
  const codexModels = vi.fn(),
    claudeModels = vi.fn();
  const harness = 'other-catalog';
  registerAdapter({
    ...getAdapter('codex'),
    id: harness,
    modelSettings: undefined,
    checkPrereqs,
    modelCapabilities: () => ({
      sessions: ['acp'],
      modelRequired: true,
      customModels: false,
      models: [{ id: 'choice', label: 'Choice', efforts: ['max'] }],
    }),
  });
  const catalog = new SessionCatalog({ codexModels, claudeModels });
  const brain = { harness, session: 'acp', model: 'choice', effort: 'max' };
  expect((await catalog.describe({ harnesses: [harness] })).harnesses[0].models[0].id).toBe(
    'choice',
  );
  await catalog.inline(brain);
  await expect(catalog.inline({ ...brain, effort: 'unknown' })).rejects.toMatchObject({
    code: 'invalid_request',
  });
  expect(checkPrereqs).toHaveBeenCalledOnce();
  expect(codexModels).not.toHaveBeenCalled();
  expect(claudeModels).not.toHaveBeenCalled();
});

it('account-change-race discards catalogue results from an account that changed while discovery was in flight', async () => {
  const catalog = new SessionCatalog({
    codexModels: async () => {
      await updateSubscriptionState((s) => {
        s.providers.codex.profiles.push({ id: 'another', label: 'other', createdAt: '' });
        s.providers.codex.activeProfileId = 'another';
      });
      return { state: 'known', models: ['former-model'] };
    },
  });
  await expect(
    catalog.describe({ harnesses: ['codex'], checkReadiness: false }),
  ).rejects.toMatchObject({ code: 'stale_state' });
});
