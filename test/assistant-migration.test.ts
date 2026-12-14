import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { currentAgentId } from '../src/agent-renames.js';
import { join } from 'node:path';
import { bootstrapPresets } from '../src/preset-bootstrap.js';
import { findRole, loadConfig, splitRootFor } from '../src/config.js';
import { binderKey } from '../src/agent-ours/state.js';
import { migrateToAssistant, type AssistantMigrationHooks } from '../src/assistant-migration.js';
import { migratePackagedRoleDefaults } from '../src/preset-migration.js';
import { acquireWebServerLock } from '../src/web/lock.js';
import { acquireOwnerBinderLease } from '../src/owner-channel/binder.js';
import { assertFleetAdmission, enterExternalWorker, ExternalWorkerFencedError, fenceExternalWorkers } from '../src/external-worker-fence.js';
import { registerMember } from '../src/supervisor/catalog.js';
import { runSupervised } from '../src/runner.js';
import { spawn, spawnSync } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import '../src/harness/claude-code.js';

const DAEMON = '11111111-1111-1111-1111-111111111111';
const P = 'a'.repeat(64);
const OLD = `FleetCoordinator@${P}`, NEW = `Assistant@${P}`;
let root: string, config: string, home: string;
const previousHome = process.env.OURS_FLEET_HOME;

/** The daemon side, as the SDK's renameStableIdentity behaves. */
function daemon(names = ['FleetCoordinator', 'Worker']) {
  const state = { names: new Set(names), renames: 0, closed: 0 };
  const client = async () => ({
    listIdentities: async () => [...state.names].map(name => ({ name, principalCid: P })),
    renameStableIdentity: async ({ name, newName }: { name?: string; newName: string }) => {
      if (!state.names.has(name!)) throw Object.assign(new Error('no such identity'), { code: 'NO_SUCH_IDENTITY' });
      state.names.delete(name!); state.names.add(newName); state.renames += 1;
      return { name: newName, principalCid: P, address: `${newName}@${P}`, renamed: true };
    },
    close: async () => { state.closed += 1; },
  });
  return { state, hooks: { client, lockTimeoutMs: 50 } satisfies AssistantMigrationHooks };
}

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

/** A host as the previous release left it: config, runtime, agent state, statuses, member, participation. */
function previousHost() {
  bootstrapPresets(config);
  const split = splitRootFor(config);
  const profile = join(root, 'profile.json');
  writeFileSync(profile, JSON.stringify({ serverUrl: 'http://127.0.0.1:1', endpoint: 'http://127.0.0.1:1/daemon', expectedInstanceId: DAEMON, credentialPath: join(root, 'token') }), { mode: 0o600 });
  renameSync(join(split, 'agents', 'Assistant.yaml'), join(split, 'agents', 'FleetCoordinator.yaml'));
  writeFileSync(join(split, 'agents', 'FleetCoordinator.yaml'),
    readFileSync(join(split, 'agents', 'FleetCoordinator.yaml'), 'utf8') + `env: { OURS_CONFIG: ${profile} }\n`, { mode: 0o600 });
  for (const name of readdirSync(join(split, 'agent_templates'))) {
    const file = join(split, 'agent_templates', name);
    writeFileSync(file, readFileSync(file, 'utf8').replace('coordinator: Assistant', 'coordinator: FleetCoordinator'), { mode: 0o600 });
  }
  writeFileSync(join(split, 'agents', 'Docs.yaml'), 'template: Developer\noverrides: { coordinator: FleetCoordinator } # keep this comment\n', { mode: 0o600 });
  writeFileSync(config, readFileSync(config, 'utf8')
    + 'watchdogs:\n  nightwatch:\n    coordinator: FleetCoordinator\n    watch: [Docs, FleetCoordinator]\n    agent: { ref: FleetCoordinator }\n'
    + 'loops:\n  pass:\n    roles: [FleetCoordinator]\n    interval: 10m\n    prompt: check\n', { mode: 0o600 });

  const fleet = join(home, '.ours-fleet');
  const runtime = join(fleet, 'private-ours', binderKey(DAEMON, 'FleetCoordinator'));
  writeJson(join(runtime, 'instance.json'), { instance: 'i-1', role: 'FleetCoordinator', temporary: false });
  writeJson(join(runtime, 'owner.json'), { instance: 'i-1', token: 'secret-token' });
  writeJson(join(runtime, 'identity-pin.json'), { daemon: DAEMON, name: 'FleetCoordinator', cid: OLD });
  writeJson(join(runtime, 'state.json'), { version: 1, instance: 'i-1', generation: 3, daemon: DAEMON, name: 'FleetCoordinator', cid: OLD, lifetime: 'permanent', action: 'a', phase: 'RELEASED', revision: 7, updatedAt: 'x', room: { id: 'r', cid: 'c', seat: 's', agentCid: OLD, action: 'a' } });
  const agent = join(fleet, 'agents', 'FleetCoordinator');
  mkdirSync(join(agent, '.ours-bridge'), { recursive: true });
  writeFileSync(join(agent, '.identity'), 'FleetCoordinator\n', { mode: 0o600 });
  writeJson(join(agent, '.ours-bridge', 'descriptor.json'), { role: 'FleetCoordinator', identity: 'FleetCoordinator', cid: OLD, address: OLD, principalCid: P });
  writeJson(join(agent, '.self-reminders.json'), { version: 1, owner: { role: 'FleetCoordinator', lifetime: 'permanent', cid: OLD }, reminders: { r1: { due: 1 } }, events: {} });
  writeJson(join(agent, '.permission-bindings.json'), { g1: { identityCid: OLD, role: 'FleetCoordinator', displayName: 'FleetCoordinator', at: 'x' } });
  writeJson(join(agent, '.scheduled-loops.json'), { role: 'FleetCoordinator', loops: {} });
  mkdirSync(join(agent, '.conversation'));
  const session = '0f0f0f0f-1111-2222-3333-444444444444';
  writeFileSync(join(agent, '.session-id'), session + '\n', { mode: 0o600 });
  const store = join(fleet, 'private-file-delivery', sha(JSON.stringify([agent, session])));
  mkdirSync(store, { recursive: true, mode: 0o700 });
  writeFileSync(join(store, 'f1.data'), 'delivered bytes', { mode: 0o400 });
  const claude = join(fleet, 'subscriptions', 'claude', 'p-1', 'projects', agent.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, `${session}.jsonl`), '{"type":"user"}\n');
  writeJson(join(fleet, 'layouts', 'run-1.json'), { participants: { coordinator: { owned: false, instance: { supervisor: 'sv', launch: 'l1', cid: OLD, session: 's', agent: 'FleetCoordinator' } } }, agent_templates: { x: { coordinator: 'FleetCoordinator' } } });
  writeJson(join(fleet, 'layout-bindings', 'b1.json'), { version: 1, digest: 'd', instance: { supervisor: 'sv', launch: 'l1', cid: OLD, session: 's', agent: 'FleetCoordinator' }, daemonInstanceId: DAEMON });
  writeJson(join(fleet, 'web', 'notification-outboxes', `${sha(agent)}.json`), { queue: [] });
  writeFileSync(join(agent, '.conversation', 'events-000001.jsonl'),
    '{"schemaVersion":1,"roleId":"FleetCoordinator","eventId":"e1","seq":1,"kind":"prompt.admitted","text":"hello"}\n', { mode: 0o600 });
  writeJson(join(fleet, 'statuses', OLD, 'st_1.json'), { status_id: 'st_1', author: { identity_cid: OLD, role: 'FleetCoordinator', display_name: 'FleetCoordinator' }, body: 'kept' });
  writeJson(join(fleet, 'supervisor', 'members', 'permanent-FleetCoordinator.json'), { version: 1, key: 'permanent-FleetCoordinator', name: 'FleetCoordinator', kind: 'permanent', dir: agent, desired: 'running', incarnation: '0123456789abcdef0123456789abcdef0123', pid: 4242 });
  writeJson(join(fleet, 'native-participation', 'p1', 'coordinator.json'), { agent: 'FleetCoordinator' });
  writeJson(join(fleet, 'managed-cli', 'registry.json'), { files: { '/x': { holders: ['FleetCoordinator', 'Docs'] } } });
  writeJson(join(fleet, 'tmp', 'Member-1', 'unused.json'), {});
  writeFileSync(join(fleet, 'tmp', 'Member-1', 'role.yaml'), 'name: Member-1\ncoordinator: FleetCoordinator\n', { mode: 0o600 });
  return { fleet, runtime, agent, split };
}

function expectMigrated(fleet: string, split: string) {
  const runtime = join(fleet, 'private-ours', binderKey(DAEMON, 'Assistant'));
  expect(existsSync(join(fleet, 'private-ours', binderKey(DAEMON, 'FleetCoordinator')))).toBe(false);
  expect(json(join(runtime, 'instance.json'))).toEqual({ instance: 'i-1', role: 'Assistant', temporary: false });
  expect(json(join(runtime, 'owner.json'))).toEqual({ instance: 'i-1', token: 'secret-token' });
  expect(json(join(runtime, 'identity-pin.json'))).toEqual({ daemon: DAEMON, name: 'Assistant', cid: NEW });
  expect(json(join(runtime, 'state.json'))).toMatchObject({ name: 'Assistant', cid: NEW, generation: 3, revision: 7, room: { agentCid: NEW } });
  const agent = join(fleet, 'agents', 'Assistant');
  expect(existsSync(join(fleet, 'agents', 'FleetCoordinator'))).toBe(false);
  expect(readFileSync(join(agent, '.identity'), 'utf8')).toBe('Assistant\n');
  expect(json(join(agent, '.ours-bridge', 'descriptor.json'))).toEqual({ role: 'Assistant', identity: 'Assistant', cid: NEW, address: NEW, principalCid: P });
  expect(json(join(agent, '.self-reminders.json'))).toMatchObject({ owner: { role: 'Assistant', cid: NEW }, reminders: { r1: { due: 1 } } });
  expect(json(join(agent, '.permission-bindings.json')).g1).toMatchObject({ identityCid: NEW, role: 'Assistant' });
  expect(json(join(agent, '.scheduled-loops.json')).role).toBe('Assistant');
  // The chat ledger is historical and byte-identical.
  expect(readFileSync(join(agent, '.conversation', 'events-000001.jsonl'), 'utf8')).toContain('"roleId":"FleetCoordinator","eventId":"e1"');
  // Path-keyed continuity: the current delivered-file store and Claude transcripts exist under both keys.
  const session = readFileSync(join(agent, '.session-id'), 'utf8').trim();
  const oldAgent = join(fleet, 'agents', 'FleetCoordinator');
  for (const dir of [oldAgent, agent])
    expect(readFileSync(join(fleet, 'private-file-delivery', sha(JSON.stringify([dir, session])), 'f1.data'), 'utf8')).toBe('delivered bytes');
  const projects = join(fleet, 'subscriptions', 'claude', 'p-1', 'projects');
  for (const dir of [oldAgent, agent])
    expect(readFileSync(join(projects, dir.replace(/[^a-zA-Z0-9]/g, '-'), `${session}.jsonl`), 'utf8')).toBe('{"type":"user"}\n');
  expect(json(join(fleet, 'layouts', 'run-1.json'))).toEqual({ participants: { coordinator: { owned: false, instance: { supervisor: 'sv', launch: 'l1', cid: NEW, session: 's', agent: 'Assistant' } } }, agent_templates: { x: { coordinator: 'FleetCoordinator' } } });
  expect(json(join(fleet, 'layout-bindings', 'b1.json')).instance).toMatchObject({ cid: NEW, agent: 'Assistant' });
  expect(json(join(fleet, 'agent-renames.json'))).toEqual({ version: 1, renames: { FleetCoordinator: 'Assistant' } });
  expect(currentAgentId('FleetCoordinator')).toBe('Assistant');
  expect(currentAgentId('Docs')).toBe('Docs');
  expect(existsSync(join(fleet, 'web', 'notification-outboxes', `${sha(oldAgent)}.json`))).toBe(true); // retired, kept
  expect(json(join(fleet, 'statuses', NEW, 'st_1.json'))).toMatchObject({ author: { identity_cid: NEW, role: 'Assistant' }, body: 'kept' });
  expect(existsSync(join(fleet, 'statuses', OLD))).toBe(false);
  expect(json(join(fleet, 'supervisor', 'members', 'permanent-Assistant.json'))).toMatchObject({ key: 'permanent-Assistant', name: 'Assistant', dir: agent, desired: 'running' });
  expect(json(join(fleet, 'supervisor', 'members', 'permanent-Assistant.json')).pid).toBeUndefined();
  expect(existsSync(join(fleet, 'supervisor', 'members', 'permanent-FleetCoordinator.json'))).toBe(false);
  expect(json(join(fleet, 'native-participation', 'p1', 'coordinator.json'))).toEqual({ agent: 'Assistant' });
  expect(json(join(fleet, 'managed-cli', 'registry.json')).files['/x'].holders).toEqual(['Assistant', 'Docs']);
  expect(readFileSync(join(fleet, 'tmp', 'Member-1', 'role.yaml'), 'utf8')).toBe('name: Member-1\ncoordinator: Assistant\n');
  // Configuration: the Agent file moved, every reference renamed, comments kept, and it loads.
  expect(existsSync(join(split, 'agents', 'FleetCoordinator.yaml'))).toBe(false);
  expect(readFileSync(join(split, 'agents', 'Docs.yaml'), 'utf8')).toBe('template: Developer\noverrides: { coordinator: Assistant } # keep this comment\n');
  const all = [config, ...['agents', 'agent_templates'].flatMap(k => readdirSync(join(split, k)).map(n => join(split, k, n)))];
  for (const file of all) expect(readFileSync(file, 'utf8'), file).not.toContain('FleetCoordinator');
  const loaded = loadConfig(config);
  expect(findRole(loaded, 'Assistant').identity).toBe('Assistant');
  expect(loaded.watchdogs[0]).toMatchObject({ coordinator: 'Assistant' });
  expect(findRole(loaded, 'Docs').coordinator).toBe('Assistant');
  expect(existsSync(join(fleet, 'assistant-migration.json'))).toBe(false);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'assistant-migration-'));
  home = root; config = join(root, 'fleet.yaml');
  process.env.OURS_FLEET_HOME = home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('migrate-assistant', () => {
  it('dry-runs without changing anything, then migrates every Fleet store and the identity', async () => {
    const { fleet, split } = previousHost();
    const { state, hooks } = daemon();
    const before = readFileSync(join(split, 'agents', 'FleetCoordinator.yaml'), 'utf8');
    const dry = await migrateToAssistant(config, {}, hooks);
    expect(dry.state).toBe('planned');
    expect(state.renames).toBe(0);
    expect(readFileSync(join(split, 'agents', 'FleetCoordinator.yaml'), 'utf8')).toBe(before);

    const done = await migrateToAssistant(config, { write: true }, hooks);
    expect(done).toMatchObject({ state: 'migrated', address: NEW });
    expect(done.notes!.join('\n')).toMatch(/Copied the delivered-file store[\s\S]*Copied Claude transcripts[\s\S]*Retired the notification outbox/);
    expect(state.names).toEqual(new Set(['Assistant', 'Worker']));
    expectMigrated(fleet, split);
    // The recovery backup holds the pre-migration copies.
    expect(readFileSync(join(done.backupPath!, 'configuration', 'fleet', 'agents', 'FleetCoordinator.yaml'), 'utf8')).toBe(before);
    expect(json(join(done.backupPath!, 'state', 'private-ours', binderKey(DAEMON, 'FleetCoordinator'), 'identity-pin.json')).name).toBe('FleetCoordinator');
    // Idempotent.
    expect((await migrateToAssistant(config, { write: true }, hooks)).state).toBe('current');
    expect(state.renames).toBe(1);
    // Role defaults then adopt the renamed packaged text.
    expect(() => migratePackagedRoleDefaults(config)).not.toThrow();
  });

  it.each(['identity', 'runtime', 'agent-state', 'fleet-state', 'configuration'] as const)(
    'an interruption after the %s step is finished by running it again', async step => {
      const { fleet, split } = previousHost();
      const { state, hooks } = daemon();
      await expect(migrateToAssistant(config, { write: true }, {
        ...hooks, afterStep: s => { if (s === step) throw new Error('crash'); },
      })).rejects.toThrow('crash');
      expect(existsSync(join(fleet, 'assistant-migration.json'))).toBe(true);
      // The crash released the fence, but admission stays closed until the migration finishes.
      expect(existsSync(join(fleet, 'supervisor', 'external-workers.fence'))).toBe(false);
      expect(() => assertFleetAdmission('test')).toThrow(/FLEET_MAINTENANCE_FENCED: test did not start: .*unfinished Assistant migration/);
      await expect(registerMember({ name: 'Late', kind: 'temporary', dir: join(fleet, 'tmp', 'Late') })).rejects.toThrow(/FLEET_MAINTENANCE_FENCED/);
      expect(existsSync(join(fleet, 'supervisor', 'members', 'temporary-Late.json'))).toBe(false);
      await expect(runSupervised('Late', { temp: true })).rejects.toThrow(/FLEET_MAINTENANCE_FENCED/);
      expect(() => enterExternalWorker('room-settle')).toThrow(ExternalWorkerFencedError);
      const done = await migrateToAssistant(config, { write: true }, hooks);
      expect(() => assertFleetAdmission('test')).not.toThrow();
      expect(done.state).toBe('migrated');
      expect(state.renames).toBe(1);
      expectMigrated(fleet, split);
    });

  it('keeps the stored form of each address, changing only the name', async () => {
    const { fleet, runtime, agent } = previousHost();
    const { hooks } = daemon();
    const U = P.toUpperCase(), OLD_U = `FleetCoordinator@${U}`;
    writeJson(join(runtime, 'identity-pin.json'), { daemon: DAEMON, name: 'FleetCoordinator', cid: OLD_U });
    writeJson(join(agent, '.ours-bridge', 'descriptor.json'), { role: 'FleetCoordinator', identity: 'FleetCoordinator', cid: OLD_U, address: OLD, principalCid: U });
    renameSync(join(fleet, 'statuses', OLD), join(fleet, 'statuses', OLD_U));
    writeJson(join(fleet, 'statuses', OLD_U, 'st_1.json'), { status_id: 'st_1', author: { identity_cid: OLD_U, role: 'FleetCoordinator' }, body: 'kept' });
    writeJson(join(fleet, 'layout-bindings', 'b1.json'), { version: 1, digest: 'd', instance: { supervisor: 'sv', launch: 'l1', cid: OLD_U, session: 's', agent: 'FleetCoordinator' }, daemonInstanceId: DAEMON });
    await migrateToAssistant(config, { write: true }, hooks);
    expect(json(join(fleet, 'private-ours', binderKey(DAEMON, 'Assistant'), 'identity-pin.json')).cid).toBe(`Assistant@${U}`);
    expect(json(join(fleet, 'agents', 'Assistant', '.ours-bridge', 'descriptor.json'))).toMatchObject({ cid: `Assistant@${U}`, address: NEW });
    expect(readdirSync(join(fleet, 'statuses'))).toEqual([`Assistant@${U}`]);
    expect(json(join(fleet, 'statuses', `Assistant@${U}`, 'st_1.json')).author).toEqual({ identity_cid: `Assistant@${U}`, role: 'Assistant' });
    expect(json(join(fleet, 'layout-bindings', 'b1.json')).instance.cid).toBe(`Assistant@${U}`);
  });

  it('an interruption after publishing the Assistant member record, before retiring the old one, is finished by running it again', async () => {
    const { fleet, split, agent } = previousHost();
    const { state, hooks } = daemon();
    const members = join(fleet, 'supervisor', 'members');
    await expect(migrateToAssistant(config, { write: true }, {
      ...hooks, midStep: point => { if (point === 'member-published') throw new Error('crash'); },
    })).rejects.toThrow('crash');
    // The exact window: both records exist, the journal is unfinished, admission is closed.
    expect(readdirSync(members).sort()).toEqual(['permanent-Assistant.json', 'permanent-FleetCoordinator.json']);
    expect(existsSync(join(fleet, 'assistant-migration.json'))).toBe(true);
    expect(() => assertFleetAdmission('test')).toThrow(/FLEET_MAINTENANCE_FENCED/);
    const done = await migrateToAssistant(config, { write: true }, hooks);
    expect(done.state).toBe('migrated');
    expect(state.renames).toBe(1);
    expect(readdirSync(members)).toEqual(['permanent-Assistant.json']);
    expect(json(join(members, 'permanent-Assistant.json'))).toEqual({ version: 1, key: 'permanent-Assistant', name: 'Assistant', kind: 'permanent', dir: join(fleet, 'agents', 'Assistant'), desired: 'running', incarnation: '0123456789abcdef0123456789abcdef0123' });
    expectMigrated(fleet, split);
    expect(agent).toBe(join(fleet, 'agents', 'FleetCoordinator'));
    expect(() => assertFleetAdmission('test')).not.toThrow();
  });

  it('a resumed run still refuses an Assistant member record that is not its own', async () => {
    const { fleet } = previousHost();
    const { hooks } = daemon();
    const members = join(fleet, 'supervisor', 'members');
    await expect(migrateToAssistant(config, { write: true }, {
      ...hooks, midStep: point => { if (point === 'member-published') throw new Error('crash'); },
    })).rejects.toThrow('crash');
    const other = { ...json(join(members, 'permanent-Assistant.json')), incarnation: 'ffffffffffffffffffffffffffffffffffff', desired: 'stopped' };
    writeJson(join(members, 'permanent-Assistant.json'), other);
    await expect(migrateToAssistant(config, { write: true }, hooks)).rejects.toThrow(/ASSISTANT_COLLISION: .*permanent-Assistant\.json already exists and is not this migration's record/);
    expect(json(join(members, 'permanent-Assistant.json'))).toEqual(other);
    expect(existsSync(join(members, 'permanent-FleetCoordinator.json'))).toBe(true);
    expect(existsSync(join(fleet, 'assistant-migration.json'))).toBe(true);
  });

  it('finishes when the daemon renamed the identity but the journal did not record it', async () => {
    const { fleet, split } = previousHost();
    const { state, hooks } = daemon(['Assistant', 'Worker']); // the rename committed, then Fleet crashed
    writeJson(join(fleet, 'assistant-migration.json'), { version: 1, configPath: config, daemon: DAEMON, done: [], backup: join(fleet, 'b'), notes: [] });
    expect((await migrateToAssistant(config, { write: true }, hooks)).state).toBe('migrated');
    expect(state.renames).toBe(0);
    expectMigrated(fleet, split);
  });

  it('refuses while Fleet runs, on collisions and for a custom identity, changing nothing', async () => {
    const { fleet, split } = previousHost();
    const { state, hooks } = daemon();
    const web = acquireWebServerLock(join(fleet, 'web'));
    await expect(migrateToAssistant(config, { write: true }, hooks)).rejects.toThrow(/ASSISTANT_MIGRATION_SERVICES_RUNNING: the Fleet web service/);
    web.release();
    expect(existsSync(join(fleet, 'assistant-migration.json'))).toBe(false);
    expect(state.renames).toBe(0);

    const other = daemon(['FleetCoordinator', 'Assistant']);
    await expect(migrateToAssistant(config, { write: true }, other.hooks)).rejects.toThrow(/ASSISTANT_COLLISION/);
    expect(other.state.renames).toBe(0);
    rmSync(join(fleet, 'assistant-migration.json'));

    mkdirSync(join(fleet, 'agents', 'Assistant'));
    await expect(migrateToAssistant(config, {}, hooks)).rejects.toThrow(/ASSISTANT_COLLISION: .*agents\/Assistant already exists/);
    rmSync(join(fleet, 'agents', 'Assistant'), { recursive: true });

    writeFileSync(join(split, 'agents', 'Assistant.yaml'), 'template: Developer\n', { mode: 0o600 });
    await expect(migrateToAssistant(config, {}, hooks)).rejects.toThrow(/ASSISTANT_COLLISION/);
    rmSync(join(split, 'agents', 'Assistant.yaml'));

    const file = join(split, 'agents', 'FleetCoordinator.yaml');
    writeFileSync(file, readFileSync(file, 'utf8') + 'identity: MyCoordinator\n', { mode: 0o600 });
    await expect(migrateToAssistant(config, {}, hooks)).rejects.toThrow(/ASSISTANT_CUSTOM_IDENTITY/);
    expect(state.renames).toBe(0);
    expect(existsSync(join(fleet, 'agents', 'FleetCoordinator'))).toBe(true);
  });

  it('refuses while a temporary member or a detached worker runs, and fences new workers out while it writes', async () => {
    const { fleet } = previousHost();
    const { state, hooks } = daemon();
    const unchanged = () => {
      expect(state.renames).toBe(0);
      expect(existsSync(join(fleet, 'assistant-migration.json'))).toBe(false);
      expect(existsSync(join(fleet, 'agents', 'FleetCoordinator'))).toBe(true);
      expect(existsSync(join(fleet, 'supervisor', 'external-workers.fence'))).toBe(false);
    };
    // A temporary member's own worker lease (separate from the permanent member's).
    const member = await acquireOwnerBinderLease(join(fleet, 'supervisor', 'workers', 'temporary-Scratch'), 'fleet-member', 'temporary-Scratch');
    await expect(migrateToAssistant(config, { write: true }, hooks)).rejects.toThrow(/ASSISTANT_MIGRATION_SERVICES_RUNNING: Fleet member temporary-Scratch is running/);
    member.release();
    unchanged();
    // A detached room worker (another live process) registered for its run.
    const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    try {
      mkdirSync(join(fleet, 'supervisor', 'external-workers'), { recursive: true });
      writeFileSync(join(fleet, 'supervisor', 'external-workers', `${worker.pid}-x.json`), JSON.stringify({ pid: worker.pid, operation: 'room-settle', startedAt: 1 }));
      await expect(migrateToAssistant(config, { write: true }, hooks)).rejects.toThrow(new RegExp(`detached Fleet worker room-settle \\(pid ${worker.pid}\\) still running`));
      unchanged();
      // A live fence holder (a migration in another process) keeps new workers out.
      writeFileSync(join(fleet, 'supervisor', 'external-workers.fence'), JSON.stringify({ pid: worker.pid, reason: 'the Assistant migration', since: 1 }));
      expect(() => enterExternalWorker('room-delete')).toThrow(ExternalWorkerFencedError);
      expect(() => assertFleetAdmission('Agent Docs')).toThrow(/FLEET_MAINTENANCE_FENCED: Agent Docs did not start: Fleet is fenced for the Assistant migration/);
      expect(readdirSync(join(fleet, 'supervisor', 'external-workers')).filter(n => !n.startsWith(`${worker.pid}-`))).toEqual([]);
      expect(fenceExternalWorkers('second')).toMatchObject({ running: [{ pid: worker.pid }] });
    } finally { worker.kill('SIGKILL'); }
    await new Promise(resolve => worker.once('exit', resolve));
    // Once the worker and the fence holder are gone, both are stale.
    const leave = enterExternalWorker('room-provision');
    leave();
    rmSync(join(fleet, 'supervisor', 'external-workers.fence'));
    await migrateToAssistant(config, { write: true }, hooks);
    expect(state.renames).toBe(1);
    expect(existsSync(join(fleet, 'supervisor', 'external-workers.fence'))).toBe(false);
    expect(readdirSync(join(fleet, 'supervisor', 'external-workers'))).toEqual([]);
  });

  it('the CLI admits only the migration and read-only help while a migration is unfinished', () => {
    const fleet = join(home, '.ours-fleet');
    writeJson(join(fleet, 'assistant-migration.json'), { version: 1, configPath: config, daemon: DAEMON, done: [], backup: join(fleet, 'b'), notes: [] });
    const cli = (...args: string[]) => spawnSync(process.execPath, [resolvePath('dist/cli.js'), ...args], { env: { ...process.env, OURS_FLEET_HOME: home }, encoding: 'utf8' });
    for (const args of [['ls'], ['spawn', 'Docs'], ['task', 'list'], ['service', 'check'], ['-c', config, 'up']]) {
      const result = cli(...args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr).toMatch(/FLEET_MAINTENANCE_FENCED: ours-fleet \S+ did not start: Fleet is fenced for an unfinished Assistant migration/);
    }
    expect(cli('version').status).toBe(0);
    expect(cli('docs').status).toBe(0);
    expect(cli('migrate-assistant', '--help').stdout).toMatch(/migrate-assistant/);
    rmSync(join(fleet, 'assistant-migration.json'));
    expect(cli('ls').stderr).not.toMatch(/FLEET_MAINTENANCE_FENCED/);
  });

  it('reports a configuration without the previous coordinator as current or absent', async () => {
    bootstrapPresets(config);
    expect((await migrateToAssistant(config, { write: true }, daemon().hooks)).state).toBe('current');
    rmSync(join(splitRootFor(config), 'agents', 'Assistant.yaml'));
    expect((await migrateToAssistant(config, { write: true }, daemon().hooks)).state).toBe('absent');
  });

  it('role-default adoption refuses to add an empty Assistant beside the previous coordinator', () => {
    previousHost();
    expect(() => migratePackagedRoleDefaults(config)).toThrow(/ASSISTANT_MIGRATION_PENDING/);
  });
});

it('keeps the feed and bindings of a distinct identity differing only by name case', async () => {
  const { fleet, agent } = previousHost();
  const other = 'fleetcoordinator@' + P.toUpperCase();
  const { hooks } = daemon(['FleetCoordinator', 'fleetcoordinator']);
  const statuses = join(fleet, 'statuses');
  renameSync(join(statuses, OLD), join(statuses, other));
  const file = join(statuses, other, 'st_1.json');
  const status = { author: { role: 'fleetcoordinator', identity_cid: other }, body: 'separate' };
  writeJson(file, status);
  const binding = { role: 'fleetcoordinator', identityCid: other };
  writeJson(join(agent, '.permission-bindings.json'), { other: binding });
  await migrateToAssistant(config, { write: true }, hooks);
  expect(existsSync(file)).toBe(true);
  expect(json(file)).toEqual(status);
  expect(json(join(fleet, 'agents', 'Assistant', '.permission-bindings.json')).other).toEqual(binding);
});
