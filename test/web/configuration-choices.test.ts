import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFileLock } from '../../src/atomic-file.js';
import { splitRootFor } from '../../src/config.js';
import { writeV2Fixture } from '../v2-fixture.js';
import { FleetConfigService } from '../../src/web/fleet-config-service.js';
import { SessionCatalog } from '../../src/application/session-catalog.js';
import { updateSubscriptionState } from '../../src/subscriptions/store.js';
import '../../src/harness/codex.js';
import '../../src/harness/claude-code.js';

let dir: string, configPath: string;
const offered = 'gpt-6.1-sol';
const codexModels = vi.fn(async () => ({ state: 'known' as const, models: [offered] }));
const claudeModels = vi.fn();
const catalog = new SessionCatalog({ codexModels, claudeModels });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'config-choice-'));
  vi.stubEnv('OURS_FLEET_HOME', dir);
  configPath = join(dir, 'fleet.yaml');
  writeV2Fixture(configPath, {
    roles: { Alpha: { harness: 'codex', session: 'acp', model: 'gpt-5.5' } },
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('configuration-diff-admission keeps old models on unrelated edits without discovery', async () => {
  const service = new FleetConfigService({ configPath, catalog });
  const { revision, model } = service.read(true);
  model.agents.Alpha.coordinator = 'Alpha';
  await service.preview(revision, model);
  await service.write(revision, model, () => {});
  expect(codexModels).not.toHaveBeenCalled();
  expect(claudeModels).not.toHaveBeenCalled();
});

it.each(['agent', 'template', 'preset'])(
  'configuration-diff-admission rejects a changed unavailable %s model in preview and write',
  async (kind) => {
    const service = new FleetConfigService({ configPath, catalog });
    const { revision, model } = service.read(true);
    const brain = { harness: 'codex', session: 'acp', model: 'gpt-6-astra', effort: 'medium' };
    if (kind === 'agent') model.agents.Alpha.brain = { inline: brain };
    if (kind === 'template') model.agent_templates.Agent.brain = { inline: brain };
    if (kind === 'preset') model.brains!.New = brain;
    await expect(service.preview(revision, model)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(service.write(revision, model, () => {})).rejects.toMatchObject({ code: 'invalid_request' });
    expect(service.read().revision).toBe(revision);
    expect(codexModels).toHaveBeenCalledTimes(2);
    expect(claudeModels).not.toHaveBeenCalled();
  },
);

it('configuration-diff-admission refuses a change of active profile during preflight before writing', async () => {
  const service = new FleetConfigService({
    configPath,
    catalog,
    preflight: async () => {
      await updateSubscriptionState((s) => {
        s.providers.codex.profiles.push({ id: 'new', label: 'New', createdAt: '' });
        s.providers.codex.activeProfileId = 'new';
      });
      return { ok: true, checks: [] };
    },
  });
  const { revision, model } = service.read(true);
  model.agents.Alpha.brain = { inline: { harness: 'codex', model: offered, effort: 'medium' } };
  const admitted = vi.fn();
  await expect(service.write(revision, model, admitted)).rejects.toMatchObject({
    code: 'stale_state',
  });
  expect(service.read().revision).toBe(revision);
  expect(admitted).not.toHaveBeenCalled();
});

it('configuration-diff-admission binds the selected profile before waiting for the edit lock', async () => {
  const service = new FleetConfigService({ configPath, catalog });
  const { revision, model } = service.read(true);
  model.agents.Alpha.brain = { inline: { harness: 'codex', model: offered, effort: 'high' } };
  let pending!: Promise<unknown>;
  await withFileLock(splitRootFor(configPath) + '.web-edit.lock', async () => {
    pending = service.write(revision, model, () => {});
    await updateSubscriptionState((s) => {
      s.providers.codex.profiles.push({ id: 'new', label: 'New', createdAt: '' });
      s.providers.codex.activeProfileId = 'new';
    });
  });
  await expect(pending).rejects.toMatchObject({ code: 'stale_state' });
  expect(service.read().revision).toBe(revision);
  expect(codexModels).not.toHaveBeenCalled();
});

it('configuration-diff-admission checks effort and every fallback on changed presets', async () => {
  const service = new FleetConfigService({ configPath, catalog });
  const { revision, model } = service.read(true);
  for (const patch of [
    { effort: 'unknown' },
    { model_chain: [offered, 'gpt-6-astra'] },
    { model: 'gpt-6-astra', model_chain: [offered] },
  ]) {
    model.brains!.New = { harness: 'codex', model: offered, ...patch };
    await expect(service.write(revision, model, () => {})).rejects.toMatchObject({ code: 'invalid_request' });
    expect(service.read().revision).toBe(revision);
  }
});

it('configuration-diff-admission approves the same valid choice once per harness without checking an unrelated profile', async () => {
  const service = new FleetConfigService({
    configPath,
    catalog,
    preflight: async () => {
      await updateSubscriptionState((s) => {
        s.providers.claude.profiles.push({ id: 'new', label: 'New', createdAt: '' });
        s.providers.claude.activeProfileId = 'new';
      });
      return { ok: true, checks: [] };
    },
  });
  const { revision, model } = service.read(true);
  model.brains!.New = { harness: 'codex', model: offered, effort: 'high' };
  model.agents.Alpha.brain = { ref: 'New' };
  model.agent_templates.Agent.brain = { ref: 'New' };
  await service.write(revision, model, () => {});
  expect(service.read(true).model.brains!.New).toMatchObject({ model: offered, effort: 'high' });
  expect(codexModels).toHaveBeenCalledOnce();
  expect(claudeModels).not.toHaveBeenCalled();
});

it.each([
  'reference',
  'switch',
  'unavailable',
  'rename',
  'watchdog',
  'watchdog-agent',
  'rename-brain',
])('keeps saved choices on %s without querying providers', async (mode) => {
  const folder = join(dir, 'fleet', 'brains');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, 'Default.yaml'),
    'harness: claude-code\nsession: acp\nmodel: null\neffort: high\n',
  );
  writeFileSync(
    join(folder, 'Old.yaml'),
    'harness: codex\nsession: acp\nmodel: gpt-5.5\neffort: medium\n',
  );
  const service = new FleetConfigService({ configPath, catalog });
  if (mode === 'rename-brain') {
    const prior = service.read(true);
    prior.model.agents.Alpha.brain = { ref: 'Old' };
    await service.write(prior.revision, prior.model, () => {});
  }
  const { revision, model } = service.read(true);
  if (mode === 'rename-brain') {
    model.brains!.Moved = model.brains!.Old;
    delete model.brains!.Old;
    model.agents.Alpha.brain = { ref: 'Moved' };
  } else if (mode.startsWith('watchdog')) {
    model.manifest.watchdogs = {
      W: {
        coordinator: 'Alpha',
        watch: ['Alpha'],
        agent:
          mode === 'watchdog-agent'
            ? { ref: 'Alpha' }
            : { role: { inline: { mission: 'Watch' } }, brain: { ref: 'Old' } },
      },
    };
  } else if (mode === 'switch') model.agents.Alpha.brain = { ref: 'Default' };
  else if (mode === 'rename') {
    model.agents.Beta = model.agents.Alpha;
    delete model.agents.Alpha;
  } else
    model.agents.Beta = {
      role: { inline: { mission: 'Review' } },
      brain: { ref: mode === 'reference' ? 'Default' : 'Old' },
    };
  await service.preview(revision, model);
  await service.write(revision, model, () => {});
  expect(codexModels).not.toHaveBeenCalled();
  expect(claudeModels).not.toHaveBeenCalled();
});

it('does not exempt a changed Brain under a new name or a watchdog that unlinks it', async () => {
  const service = new FleetConfigService({ configPath, catalog });
  const first = service.read(true);
  first.model.brains!.Existing = { harness: 'codex', session: 'acp', model: offered };
  first.model.manifest.watchdogs = {
    W: {
      coordinator: 'Alpha',
      watch: ['Alpha'],
      agent: {
        role: { inline: { mission: 'Watch' } },
        brain: { ref: 'Existing' },
      },
    },
  };
  await service.write(first.revision, first.model, () => {});
  const { revision, model } = service.read(true);
  const update = (model.manifest.watchdogs as any).W.agent;
  update.brain = { inline: model.brains!.Existing };
  codexModels.mockResolvedValueOnce({ state: 'known', models: [] });
  await expect(service.preview(revision, model)).rejects.toMatchObject({
    code: 'invalid_request',
    message: expect.stringMatching(/watchdog:W/),
  });
  update.brain = { ref: 'Moved' };
  model.brains!.Moved = { ...model.brains!.Existing, model: 'gpt-5.5' };
  delete model.brains!.Existing;
  await expect(service.write(revision, model, () => {})).rejects.toMatchObject({
    code: 'invalid_request',
    message: expect.stringMatching(/brain:Moved/),
  });
  expect(service.read().revision).toBe(revision);
});

it('does not authorize an explicit inline copy just because a different role uses that model', async () => {
  const service = new FleetConfigService({ configPath, catalog });
  const { revision, model } = service.read(true);
  model.agents.Beta = {
    role: { inline: { mission: 'Review' } },
    brain: { inline: { harness: 'codex', session: 'acp', model: 'gpt-5.5' } },
  };
  await expect(service.write(revision, model, () => {})).rejects.toMatchObject({
    code: 'invalid_request',
    message: expect.stringMatching(/agent:Beta.*unavailable/),
  });
  expect(service.read().revision).toBe(revision);
});

it('allows adapter-managed defaults with declared efforts and rejects unknown effort without revealing values', async () => {
  const service = new FleetConfigService({ configPath, catalog: new SessionCatalog({}) });
  const { revision, model } = service.read(true);
  model.brains!.Automatic = { harness: 'claude-code', model: null, effort: 'high' };
  await service.write(revision, model, () => {});
  const updated = service.read(true);
  updated.model.brains!.Automatic.effort = 'DO-NOT-PRINT';
  const failure = await service.write(updated.revision, updated.model, () => {}).catch((e) => e);
  expect(failure).toMatchObject({
    code: 'invalid_request',
    message: expect.stringMatching(/brain:Automatic.*effort/),
  });
  expect(failure.message).not.toContain('DO-NOT-PRINT');
});

it('reports discovery failure separately from an unsupported choice and omits the private diagnostic', async () => {
  const service = new FleetConfigService({
    configPath,
    catalog: new SessionCatalog({
      codexModels: async () => ({ state: 'unknown', reason: 'DO-NOT-PRINT' }),
    }),
  });
  const { revision, model } = service.read(true);
  model.brains!.New = { harness: 'codex', model: offered, effort: 'medium' };
  const failure = await service.write(revision, model, () => {}).catch((e) => e);
  expect(failure).toMatchObject({
    code: 'prerequisite_unavailable',
    message: expect.stringMatching(/brain:New.*retry/i),
  });
  expect(failure.message).not.toContain('DO-NOT-PRINT');
  expect(service.read().revision).toBe(revision);
});

it('rechecks a new explicit choice after unlinking a saved Brain', async () => {
  const service = new FleetConfigService({ configPath, catalog });
  const first = service.read(true);
  first.model.brains!.Existing = {
    harness: 'codex',
    session: 'acp',
    model: offered,
    effort: 'medium',
  };
  first.model.agents.Alpha.brain = { ref: 'Existing' };
  await service.write(first.revision, first.model, () => {});
  const next = service.read(true);
  next.model.agents.Alpha.brain = { inline: next.model.brains!.Existing };
  codexModels.mockResolvedValueOnce({ state: 'known', models: [] });
  await expect(service.write(next.revision, next.model, () => {})).rejects.toMatchObject({
    code: 'invalid_request',
  });
  expect(service.read().revision).toBe(next.revision);
});
