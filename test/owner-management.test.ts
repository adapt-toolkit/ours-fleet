import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { agentDir } from '../src/paths.js';
import { activateChat } from '../src/assistant-chat/binding.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../src/harness/codex.js';
import { getAdapter } from '../src/harness/registry.js';
import { updateSubscriptionState } from '../src/subscriptions/store.js';
import { writeV2Fixture } from './v2-fixture.js';
import { FleetConfigService } from '../src/web/fleet-config-service.js';
import { TopologyDraftStore } from '../src/web/topology-draft-store.js';
import { TopologyPromoteService } from '../src/web/topology-promote.js';
import { mergeTopology } from '../src/web/topology-model.js';
import { loadConfig } from '../src/config.js';
import { executeOwner } from '../src/web/owner-runner.js';
import type { WebServices } from '../src/web/server.js';
import { directWords } from '../src/application/owner-source.js';
import { operation } from '../src/application/owner-operations.js';

let scope: string;
let revokeAtWrite: boolean;
let offline: boolean;
let root: string,
  file: string,
  s: WebServices,
  seq = 0;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-management-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  file = join(root, 'fleet.yaml');
  writeV2Fixture(file, 'roles:\n  Alice:\n    mission: PRIVATE-MARKER\n');
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  const dir = agentDir('Assistant'), cid = 'Assistant@' + 'a'.repeat(64);
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid, generation: 1, capability: 'local' }));
  scope = activateChat({ role: 'Assistant', dir, cid, generation: 1, task: false, capability: 'local' }).scope;
  revokeAtWrite = false;
  offline = false;
  let checks = 0;
  const configuration = new FleetConfigService({ configPath: file, preflight: async () => {
    // Revoke during the final staged validation, after the save's own preview.
    if (revokeAtWrite && ++checks === 2) rmSync(join(dir, '.personal-chat.json'));
    if (offline) return { ok: false, checks: [
      { name: 'ours daemon', ok: false, detail: 'PRIVATE-MARKER' },
      { name: 'codex ACP runtime: PRIVATE-MARKER', ok: false, detail: 'PRIVATE-MARKER' },
      { name: 'acp: PRIVATE-MARKER', ok: false, detail: 'PRIVATE-MARKER' },
      { name: 'PRIVATE-MARKER', ok: false, detail: 'PRIVATE-MARKER' },
      { name: 'install', ok: true, detail: 'PRIVATE-MARKER' },
    ] };
    return { ok: true, checks: [] };
  } });
  const drafts = new TopologyDraftStore({ dir: root });
  const topology = async () =>
    mergeTopology(
      loadConfig(file),
      [{ role: { id: 'Alice', lifetime: 'permanent' }, status: { overall: 'ready' } }] as never,
      drafts.read(),
    );
  const topologyPromote = new TopologyPromoteService({ configuration, drafts, topology });
  s = { configuration, topologyDrafts: drafts, topologyPromote, topology } as WebServices;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
async function call(
  action: string,
  target: string,
  params: Record<string, unknown> = {},
  words = target,
) {
  const input = operation.parse({
    source: 'ap1_' + String(++seq).padStart(32, '0'),
    action,
    target,
    params,
  });
  const result = await executeOwner(s, {
    input,
    owner: '9'.repeat(64),
    generation: 1,
    cid: 'Assistant@' + 'a'.repeat(64),
    scope,
    words: directWords(words),
  });
  expect(JSON.stringify(result)).not.toContain('PRIVATE-MARKER');
  return result;
}
it('rejects config.save if the Owner binding disappears during staged validation', async () => {
  const { revision } = await call('config.get', 'fleet');
  const edit = { revision, changes: { team_limit: 7 } };
  const { previewHash } = await call('config.preview', 'tasks', edit);
  revokeAtWrite = true;
  const result = await call('config.save', 'tasks', { ...edit, previewHash, confirmation: 'tasks' }, 'tasks 7');
  expect(result.state).toBe('rejected');
  expect(s.configuration!.read().revision).toBe(revision);
});

it('rejects topology.promote if the Owner binding disappears during staged validation', async () => {
  const id = 'loop:morning';
  const initial = await call('topology.get', 'fleet');
  const draft = await call('topology.draft', id, {
    revision: initial.revision, fields: { interval: '1h', prompt: 'Report, now!' },
    edges: [{ kind: 'targets', to: 'agent:Alice' }],
  });
  const base = { configRevision: initial.configRevision, draftRevision: draft.revision };
  const review = await call('topology.preview', id, base);
  expect(review.valid).toBe(true);
  revokeAtWrite = true;
  const result = await call('topology.promote', id, { ...base, confirmation: id, previewHash: review.previewHash },
    id + ' Alice 1h\nИнструкция: Report, now!');
  expect(result.state).toBe('rejected');
  expect(s.configuration!.read().revision).toBe(initial.configRevision);
  expect(s.topologyDrafts!.read().revision).toBe(draft.revision);
});

it('distinguishes preview policy blocks from safe host warnings in both Assistant commands', async () => {
  offline = true;
  const { revision } = await call('config.get', 'fleet');
  const denied = await call('config.preview', 'tasks', { revision, changes: { default_room_template: 'missing' } });
  const warnings = ['ours daemon', 'codex ACP runtime', 'acp', 'other'];
  expect(denied).toMatchObject({ preflight: false, canSave: false, reason: 'default_template', warnings });

  const id = 'watchdog:health';
  const initial = await call('topology.get', 'fleet');
  const draft = await call('topology.draft', id, { revision: initial.revision, fields: { coordinator: 'Alice' } });
  const review = await call('topology.preview', id, { configRevision: initial.configRevision, draftRevision: draft.revision });
  const allowed = { preflight: false, canSave: true, warnings };
  expect(review).toMatchObject(allowed);
  const edit = { revision, changes: { team_limit: 7 } };
  const preview = await call('config.preview', 'tasks', edit);
  expect(preview).toMatchObject(allowed);
  const saved = await call('config.save', 'tasks', { ...edit, previewHash: preview.previewHash, confirmation: 'tasks' }, 'tasks 7');
  // Mutation receipts keep the resulting revision, not diagnostics from the host.
  expect(saved).toMatchObject({ state: 'succeeded', revision: s.configuration!.read().revision });
  expect(saved).not.toHaveProperty('warnings');
  expect((await call('config.get', 'fleet')).tasks).toMatchObject({ team_limit: 7 });
});

it('rejects the same new missing default template through config.save', async () => {
  const { revision } = await call('config.get', 'fleet');
  const edit = { revision, changes: { default_room_template: 'missing' } };
  const { previewHash } = await call('config.preview', 'tasks', edit);
  const result = await call('config.save', 'tasks', { ...edit, previewHash, confirmation: 'tasks' }, 'tasks missing');
  expect(result).toMatchObject({ state: 'rejected', reason: 'default_template' });
  expect(s.configuration!.read().revision).toBe(revision);
});

it('pins config changes to exact allowed values, target and preview without exposing source documents', async () => {
  const { revision, agents } = await call('config.get', 'fleet');
  expect(agents).toContain('Alice');
  const edit = { revision, changes: { team_limit: 7 } };
  const preview = await call('config.preview', 'tasks', edit);
  expect(preview).toMatchObject({ state: 'succeeded', valid: true });
  const params = { ...edit, previewHash: preview.previewHash, confirmation: 'tasks' };
  for (const patch of [
    { previewHash: 'bad' },
    { changes: { team_limit: 8 } },
    { changes: { env: { KEY: 'bad' } } },
  ]) {
    expect((await call('config.save', 'tasks', { ...params, ...patch }, 'tasks 7 8')).state).toBe(
      'rejected',
    );
  }
  expect((await call('config.save', 'tasks', params)).state).toBe('rejected');
  expect((await call('config.save', 'tasks', params, 'tasks 7')).state).toBe('succeeded');
  expect(loadConfig(file).tasks?.team_limit).toBe(7);
  expect((await call('config.save', 'tasks', params, 'tasks 7')).state).toBe('rejected');
});
it('patches just one topology sketch, binds the revision and promotes only the reviewed target', async () => {
  const id = 'loop:morning';
  const initial = await call('topology.get', 'fleet');
  const params = {
    revision: initial.revision,
    fields: { interval: '1h', prompt: 'Report, now!' },
    edges: [{ kind: 'targets', to: 'agent:Alice' }],
    position: { x: 1, y: 2 },
  };
  expect((await call('topology.draft', id, params)).state).toBe('succeeded');
  expect((await call('topology.draft', id, params)).state).toBe('rejected');
  const next = await call('topology.get', 'fleet');
  const base = { configRevision: next.configRevision, draftRevision: next.revision };
  const review = await call('topology.preview', id, base);
  expect(review).toMatchObject({ valid: true, preflight: true, affected: ['Alice'], schedule: {
    interval: '1h', agents: ['Alice'], allIncludingFuture: false, instruction: 'Report, now!', enabled: true
  } });
  const apply = { ...base, confirmation: id, previewHash: review.previewHash };
  expect((await call('topology.promote', id, { ...apply, previewHash: 'bad' })).state).toBe(
    'rejected',
  );
  expect((await call('topology.promote', id, apply, 'different')).state).toBe('rejected');
  for (const directive of [id, id+' Alice 1h', id+' Alice 1h\nИнструкция: Report now!', id+' Alice 2h\nИнструкция: Report, now!', id+' Bob 1h\nИнструкция: Report, now!']) {
    expect((await call('topology.promote', id, apply, directive)).state).toBe('rejected');
  }
  expect((await call('topology.promote', id, apply, id+' Alice 1h\nИнструкция: Report, now!')).state).toBe('succeeded');
  expect(loadConfig(file).roles.find((r) => r.name === 'Alice')?.loops?.[0]?.name).toBe('morning');
  expect(s.topologyDrafts?.read().draft.drafts.nodes).toEqual([]);
});
it('shows implicit coverage of future agents and the default watchdog interval', async () => {
  const id = 'watchdog:health';
  const initial = await call('topology.get', 'fleet');
  const draft = await call('topology.draft', id, { revision: initial.revision, fields: { coordinator: 'Alice' } });
  const result = await call('topology.preview', id, { configRevision: initial.configRevision, draftRevision: draft.revision });
  expect(result).toMatchObject({ affected: ['Alice'], schedule: {
    interval: '10m', allIncludingFuture: true, agents: ['Alice'], instruction: null, coordinator:'Alice'
  } });
});
it('rejects unknown fields and a stale drawing before writing configuration', async () => {
  const id = 'agent:Bob';
  const { revision } = await call('topology.get', 'fleet');
  expect((await call('topology.draft', id, { revision, fields: { env: 'bad' } })).state).toEqual(
    'rejected',
  );
  const draft = await call('topology.draft', id, { revision, fields: { mission: 'Review', bio:'Bio', persona:'Persona', coordinator:'Alice' } });
  const base = { configRevision: s.configuration!.read().revision, draftRevision: draft.revision };
  const preview = await call('topology.preview', id, base);
  expect(preview.valid).toBe(true);
  expect(preview.agent).toMatchObject({mission:'Review',bio:'Bio',persona:'Persona',coordinator:'Alice',harness:'claude-code'});
  expect(
    (await call('topology.draft', id, { revision: draft.revision, fields: { mission: 'New' } }))
      .state,
  ).toBe('succeeded');
  expect(
    (
      await call('topology.promote', id, {
        ...base,
        previewHash: preview.previewHash,
        confirmation: id,
      })
    ).state,
  ).toBe('rejected');
  expect(loadConfig(file).roles.some((r) => r.name === 'Bob')).toBe(false);
});

it.each(['preview', 'publish', 'unchanged'])('configuration-diff-admission checks the selected profile at %s', async phase => {
  const id = 'agent:Bob';
  const harness = 'codex', model = 'gpt-6.1-sol';
  vi.spyOn(getAdapter(harness), 'checkPrereqs').mockResolvedValue({ ok: true, checks: [] });
  s.subscriptions = {
    list: async () => [{ provider: 'codex', activeProfileId: 'default' }],
    check: async () => ({ health: { state: 'ok' } }),
  } as any;
  s.codexModels = async () => ({ state: 'known', models: [model] });
  const switchProfile = () => updateSubscriptionState(state => {
    state.providers.codex.profiles.push({ id: 'new', label: 'New', createdAt: '' });
    state.providers.codex.activeProfileId = 'new';
  });
  const initial = await call('topology.get', 'fleet');
  const draft = await call('topology.draft', id, { revision: initial.revision, fields: { mission: 'Review', harness, model } });
  const base = { configRevision: initial.configRevision, draftRevision: draft.revision };
  const preview = await call('topology.preview', id, base);
  expect(preview.valid).toBe(true);
  if (phase === 'preview') await switchProfile();
  const publish = s.topologyPromote!.promote.bind(s.topologyPromote);
  const spy = vi.spyOn(s.topologyPromote!, 'promote').mockImplementation(async (request, fence) => {
    if (phase === 'publish') await switchProfile();
    return publish(request, fence);
  });
  const outcome = await call('topology.promote', id, { ...base, confirmation: id, previewHash: preview.previewHash }, [id, harness, model].join(' '));
  expect(spy).toHaveBeenCalledTimes(phase === 'preview' ? 0 : 1);
  expect(outcome.state).toBe(phase === 'unchanged' ? 'succeeded' : 'rejected');
  expect(loadConfig(file).roles.some(r => r.name === 'Bob')).toBe(phase === 'unchanged');
  if (phase !== 'unchanged') expect(s.topologyDrafts!.read().revision).toBe(draft.revision);
});

it('exposes only the named role of each template when choosing an existing mission member', async () => {
  const {mkdirSync,writeFileSync}=await import('node:fs');
  mkdirSync(join(root,'fleet','roles'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'fleet','roles','Reviewer.yaml'),'mission: PRIVATE-MARKER\n',{mode:0o600});
  writeFileSync(join(root,'fleet','agent_templates','Check.yaml'),
    'role: { ref: Reviewer }\nbrain: { inline: { harness: codex } }\n',{mode:0o600});
  const result = await call('config.get','fleet');
  expect(result.templateRoles).toEqual({Check:'Reviewer'});
  expect(result.agentTemplates).toContain('Agent');
});
