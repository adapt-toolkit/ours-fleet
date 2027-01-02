import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
  statSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { migrateLegacyStarterPresets, migratePackagedRoleDefaults } from '../src/preset-migration.js';
import { splitRootFor } from '../src/config.js';
import { bootstrapPresets, packagedPresetRoot } from '../src/preset-bootstrap.js';
import '../src/harness/claude-code.js';
import '../src/harness/codex.js';

const names = ['Agent', 'Architect', 'Critic', 'Developer', 'Secretary', 'Tester'];
let dir: string;
let configPath: string;
let split: string;

function fixture(): void {
  configPath = join(dir, 'fleet.yaml');
  split = splitRootFor(configPath);
  mkdirSync(join(split, 'agents'), { recursive: true, mode: 0o700 });
  chmodSync(split, 0o700); chmodSync(join(split, 'agents'), 0o700);
  writeFileSync(configPath, 'api_version: ours.network/fleet/v2\n', { mode: 0o600 });
  for (const name of names) writeFileSync(join(split, 'agents', `${name}.yaml`),
    `role: { ref: ${name} }\nbrain: { ref: claude-default }\npermissions: { approval: ask, filesystem: workspace, unattended: deny }\n`,
    { mode: 0o600 });
}

function snapshot(path: string): unknown {
  const stat = lstatSync(path);
  return stat.isDirectory()
    ? { mode: stat.mode & 0o777, entries: Object.fromEntries(readdirSync(path).sort()
      .map(name => [name, snapshot(join(path, name))])) }
    : { mode: stat.mode & 0o777, body: readFileSync(path, 'hex') };
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fleet-migration-')); fixture(); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('legacy starter Agent migration', () => {
  it('is a zero-write dry run by default', () => {
    const before = snapshot(dir);
    const result = migrateLegacyStarterPresets(configPath, {}, { nonce: 'dry' });
    expect(result.write).toBe(false);
    expect(result.moves).toHaveLength(6);
    expect(snapshot(dir)).toEqual(before);
  });

  it('atomically moves only exact starters, preserves custom Agents, and retains backup', () => {
    const custom = join(split, 'agents', 'Custom.yaml');
    writeFileSync(custom, 'role: { inline: { bio: custom } }\n', { mode: 0o600 });
    const timestamp = new Date('2024-01-02T03:04:05.000Z'); utimesSync(custom, timestamp, timestamp);
    const result = migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'success' });
    expect(existsSync(result.backupPath)).toBe(true);
    expect(readFileSync(custom, 'utf8')).toBe('role: { inline: { bio: custom } }\n');
    expect(statSync(custom).mode & 0o777).toBe(0o600);
    expect(statSync(custom).mtime.toISOString()).toBe(timestamp.toISOString());
    expect(existsSync(join(split, 'agents', 'Assistant.yaml'))).toBe(true);
    for (const name of names) {
      expect(existsSync(join(split, 'agents', `${name}.yaml`))).toBe(false);
      expect(existsSync(join(split, 'agent_templates', `${name}.yaml`))).toBe(true);
    }
  });

  it('accepts semantically exact starters with reordered YAML keys', () => {
    writeFileSync(join(split, 'agents', 'Agent.yaml'),
      'permissions: { unattended: deny, filesystem: workspace, approval: ask }\nrole: { ref: Agent }\nbrain: { ref: claude-default }\n',
      { mode: 0o600 });
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'reordered' }))
      .not.toThrow();
  });

  it('succeeds beneath an owner-controlled 0750 home-style parent', () => {
    chmodSync(dir, 0o750);
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'parent-0750' }))
      .not.toThrow();
  });

  it('refuses customized known starters without changing a byte', () => {
    writeFileSync(join(split, 'agents', 'Critic.yaml'), 'role: { ref: Critic }\nbrain: { ref: custom }\n', { mode: 0o600 });
    const before = snapshot(dir);
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'custom' }))
      .toThrow(/customized known starter/);
    expect(snapshot(dir)).toEqual(before);
  });

  it('refuses destination collisions and unsafe links without changing a byte', () => {
    mkdirSync(join(split, 'agent_templates'), { mode: 0o700 });
    writeFileSync(join(split, 'agent_templates', 'Agent.yaml'), 'collision\n', { mode: 0o600 });
    const collision = snapshot(dir);
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'collision' }))
      .toThrow(/destination collides/);
    expect(snapshot(dir)).toEqual(collision);
    rmSync(join(split, 'agent_templates'), { recursive: true });
    symlinkSync(join(split, 'agents', 'Agent.yaml'), join(split, 'unsafe-link'));
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'link' }))
      .toThrow(/symlink or special file/);
  });

  it('migrates existing shared-mode inputs without a permission gate', () => {
    chmodSync(join(split, 'agents', 'Tester.yaml'), 0o640);
    chmodSync(configPath, 0o664); chmodSync(split, 0o775);
    expect(migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'mode' }).moves).toHaveLength(6);
    expect(statSync(join(split, 'agent_templates', 'Tester.yaml')).mode & 0o777).toBe(0o640);
  });

  it('refuses special files before creating transaction artifacts', () => {
    const fifo = join(split, 'unsafe-fifo');
    const made = spawnSync('mkfifo', [fifo]);
    expect(made.status).toBe(0);
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'fifo' }))
      .toThrow(/symlink or special file/);
    expect(existsSync(join(dir, '.fleet.agent-templates-stage-fifo'))).toBe(false);
    expect(existsSync(join(dir, '.fleet.legacy-backup-fifo'))).toBe(false);
    expect(lstatSync(fifo).isFIFO()).toBe(true);
  });

  it('refuses lock contention without mutation', () => {
    const lock = join(dir, '.fleet.agent-templates-migration.lock');
    writeFileSync(lock, 'busy\n', { mode: 0o600 });
    const before = snapshot(dir);
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, { nonce: 'locked' }))
      .toThrow(/existing staging, backup, or lock/);
    expect(snapshot(dir)).toEqual(before);
  });

  it('leaves the original published when first publication rename fails', () => {
    const before = snapshot(split);
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, {
      nonce: 'first-fail', rename: () => { throw new Error('first rename failed'); },
    })).toThrow(/first rename failed/);
    expect(snapshot(split)).toEqual(before);
    expect(existsSync(join(dir, '.fleet.agent-templates-stage-first-fail'))).toBe(true);
  });

  it('rolls back the original when the second publication rename fails', () => {
    const before = snapshot(split); let calls = 0;
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, {
      nonce: 'second-fail', rename: (from, to) => {
        calls += 1;
        if (calls === 2) throw new Error('second rename failed');
        renameSync(from, to);
      },
    })).toThrow(/second rename failed/);
    expect(snapshot(split)).toEqual(before);
    expect(existsSync(join(dir, '.fleet.agent-templates-stage-second-fail'))).toBe(true);
  });

  it('names manual recovery when publication and rollback both fail', () => {
    let calls = 0;
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, {
      nonce: 'rollback-fail', rename: (from, to) => {
        calls += 1;
        if (calls >= 2) throw new Error(`rename ${calls} failed`);
        renameSync(from, to);
      },
    })).toThrow(/manually recover .*legacy-backup-rollback-fail.* to .*fleet/);
    expect(existsSync(join(dir, '.fleet.legacy-backup-rollback-fail'))).toBe(true);
  });

  it('never removes a replaced foreign lock token', () => {
    const lock = join(dir, '.fleet.agent-templates-migration.lock');
    expect(() => migrateLegacyStarterPresets(configPath, { write: true }, {
      nonce: 'foreign-lock', beforeLockClaim: () => {
        rmSync(lock); writeFileSync(lock, 'foreign-token\n', { mode: 0o600 });
      },
    })).toThrow(/lock changed during atomic release; foreign lock preserved/);
    expect(readFileSync(lock, 'utf8')).toBe('foreign-token\n');
  });
});

describe('packaged role-default adoption', () => {
  it.each([
    ['packaged', { LocalCoordinator: 'claude-default', Developer: 'claude-default', Critic: 'claude-default' }],
    ['generated', { LocalCoordinator: 'coordination', Developer: 'development', Critic: 'review' }],
  ] as const)('adopts exact revision-5 %s Agent Templates into fleet/after_tool', (_form, brains) => {
    const config = join(dir, `adopt-v5-${_form}.yaml`);
    bootstrapPresets(config);
    const root = splitRootFor(config);
    for (const [role, brain] of Object.entries(brains)) {
      const path = join(root, 'agent_templates', `${role}.yaml`);
      const previous = _form === 'generated' ? [
        `role: { ref: ${role} }`,
        `brain: { ref: ${brain} }`,
        'coordinator: Assistant',
        'permissions: { approval: ask, filesystem: workspace, unattended: deny }',
        '',
      // The revision-5 continuity loop is the one revision 10 still shipped.
      ].join('\n') : readFileSync(role === 'LocalCoordinator'
        ? new URL('./fixtures/presets/LocalCoordinator.revision-10.yaml', import.meta.url) : path, 'utf8')
        .replace('monitor: { mode: fleet, interrupt: after_tool }\n', '')
        // Revision 5 asked before acting; the packaged files have since been given the testing default.
        // (the revision-10 LocalCoordinator fixture still carries the key retired in revision 14; the others do not)
        .replace('permissions: { approval: allow, filesystem: unrestricted, unattended: deny }',
          'permissions: { approval: ask, filesystem: workspace, unattended: deny }')
        .replace('permissions: { approval: allow, filesystem: unrestricted }',
          'permissions: { approval: ask, filesystem: workspace, unattended: deny }');
      writeFileSync(path, previous, { mode: 0o600 });
    }
    const dry = migratePackagedRoleDefaults(config);
    for (const role of Object.keys(brains))
      expect(dry.replacements).toContain(join(root, 'agent_templates', `${role}.yaml`));
    migratePackagedRoleDefaults(config, { write: true }, { nonce: `v5-${_form}` });
    for (const role of Object.keys(brains))
      expect(readFileSync(join(root, 'agent_templates', `${role}.yaml`), 'utf8'))
        .toContain('monitor: { mode: fleet, interrupt: after_tool }');
    const rerun = migratePackagedRoleDefaults(config, { write: true }, { nonce: `v6-${_form}` });
    expect(rerun.replacements).toEqual([]);
  });

  it('updates the old repeated introduction only on a pristine revision-15 Coordinator', () => {
    const config = join(dir, 'coordinator-15.yaml');
    bootstrapPresets(config);
    const path = join(splitRootFor(config), 'roles', 'Coordinator.yaml');
    const current = readFileSync(path, 'utf8');
    const old = readFileSync(new URL('./fixtures/presets/Coordinator.revision-16.yaml',import.meta.url),'utf8').replace(/  The App handles[^]*?(?=  Out of scope:)/, "  Each time your session starts, before anything else, introduce yourself in your first reply in\n  this conversation, in two or three plain sentences: you are the Assistant, you have\n  started and are ready, and the owner can ask you anything about the fleet: how the app works, and\n  how to set up new agents, tasks and rooms. Do this once per start; it is not a permission request\n  and needs no reply. The owner reads this conversation: do not send the introduction, or any other\n  notice, to a separate contact or channel, and never report a missing contact or channel as a blocker.\n\n");
    expect(old).toContain('introduce yourself in your first reply');
    writeFileSync(path, old.replace('You are the Assistant', 'You are my Assistant'));
    expect(migratePackagedRoleDefaults(config).replacements).not.toContain(path);
    writeFileSync(path, old);
    expect(migratePackagedRoleDefaults(config, { write: true }).replacements).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(current);
  });

  it.each(['8', '9'])('adopts the untouched revision-%s Coordinator role, which addressed a named owner channel', revision => {
    const config = join(dir, `coordinator-${revision}.yaml`);
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const path = join(root, 'roles', 'Coordinator.yaml');
    const previous = readFileSync(new URL(`./fixtures/presets/Coordinator.revision-${revision}.yaml`, import.meta.url), 'utf8');
    expect(previous).toContain('Coordinator Owner Channel');
    writeFileSync(path, previous, { mode: 0o600 });
    expect(migratePackagedRoleDefaults(config).replacements).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(previous);
    migratePackagedRoleDefaults(config, { write: true }, { nonce: `coordinator-${revision}` });
    const current = readFileSync(path, 'utf8');
    expect(current).toBe(readFileSync(join(packagedPresetRoot(), 'fleet', 'roles', 'Coordinator.yaml'), 'utf8'));
    expect(current).not.toMatch(/owner channel/i);
    expect(current).not.toContain('send_message` to');
    expect(current).not.toContain('If delivery fails');
    expect(current).toContain('Do not repeat a greeting');
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: `coordinator-${revision}-again` }).replacements).toEqual([]);
  });

  it('adopts the untouched revision-10 LocalCoordinator template, whose continuity loop reread state files every pass', () => {
    const config = join(dir, 'local-coordinator-10.yaml');
    bootstrapPresets(config);
    const path = join(splitRootFor(config), 'agent_templates', 'LocalCoordinator.yaml');
    const previous = readFileSync(new URL('./fixtures/presets/LocalCoordinator.revision-10.yaml', import.meta.url), 'utf8');
    expect(previous).toContain('Re-read ROUTINES.md');
    writeFileSync(path, previous, { mode: 0o600 });
    expect(migratePackagedRoleDefaults(config).replacements).toContain(path);
    migratePackagedRoleDefaults(config, { write: true }, { nonce: 'local-coordinator-10' });
    const current = readFileSync(path, 'utf8');
    expect(current).toBe(readFileSync(join(packagedPresetRoot(), 'fleet', 'agent_templates', 'LocalCoordinator.yaml'), 'utf8'));
    expect(current).not.toContain('Re-read');
    expect(current).toContain('suppress a semantic duplicate');
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'local-coordinator-10-again' }).replacements).toEqual([]);
  });

  it('preserves an edited revision-10 LocalCoordinator template byte-for-byte', () => {
    const config = join(dir, 'local-coordinator-custom.yaml');
    bootstrapPresets(config);
    const path = join(splitRootFor(config), 'agent_templates', 'LocalCoordinator.yaml');
    const custom = readFileSync(new URL('./fixtures/presets/LocalCoordinator.revision-10.yaml', import.meta.url), 'utf8')
      .replace('interval: 15m', 'interval: 20m');
    writeFileSync(path, custom, { mode: 0o600 });
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'local-coordinator-custom' }).replacements).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(custom);
  });

  it('adopts untouched revision-11 charters, which predate task Progress and the To review handoff', () => {
    const config = join(dir, 'review-package-11.yaml');
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const files = {
      'roles/Developer.yaml': 'Developer.revision-11.yaml', 'roles/Critic.yaml': 'Critic.revision-11.yaml',
      'roles/Engineer.yaml': 'Engineer.revision-11.yaml', 'roles/LocalCoordinator.yaml': 'LocalCoordinator.revision-11.yaml',
      'roles/Coordinator.yaml': 'Coordinator.revision-11.yaml',
      'agent_templates/LocalCoordinator.yaml': 'LocalCoordinator-template.revision-11.yaml',
    };
    for (const [relative, fixture] of Object.entries(files)) {
      const previous = readFileSync(new URL(`./fixtures/presets/${fixture}`, import.meta.url), 'utf8');
      expect(previous).not.toMatch(/To review|task Progress/);
      writeFileSync(join(root, relative), previous, { mode: 0o600 });
    }
    expect(migratePackagedRoleDefaults(config).replacements).toEqual(Object.keys(files).map(relative => join(root, relative)).sort());
    migratePackagedRoleDefaults(config, { write: true }, { nonce: 'review-package-11' });
    for (const relative of Object.keys(files))
      expect(readFileSync(join(root, relative), 'utf8')).toBe(readFileSync(join(packagedPresetRoot(), 'fleet', relative), 'utf8'));
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'review-package-11-again' }).replacements).toEqual([]);
  });

  it('adopts untouched revision-12 charters, which predate the Progress limit and the To review clear lifecycle', () => {
    const config = join(dir, 'current-request-12.yaml');
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const roles = ['Developer', 'Critic', 'Engineer', 'LocalCoordinator', 'Coordinator'];
    for (const role of roles) {
      const previous = readFileSync(new URL(`./fixtures/presets/${role}.revision-12.yaml`, import.meta.url), 'utf8');
      expect(previous).not.toContain('fleet_task_review_clear');
      writeFileSync(join(root, 'roles', `${role}.yaml`), previous, { mode: 0o600 });
    }
    // An edited copy among them stays byte-for-byte.
    const edited = readFileSync(new URL('./fixtures/presets/Critic.revision-12.yaml', import.meta.url), 'utf8')
      .replace('Audit assumptions', 'Audit every assumption');
    writeFileSync(join(root, 'roles', 'Critic.yaml'), edited, { mode: 0o600 });
    const changed = roles.filter(role => role !== 'Critic').map(role => join(root, 'roles', `${role}.yaml`)).sort();
    expect(migratePackagedRoleDefaults(config).replacements).toEqual(changed);
    migratePackagedRoleDefaults(config, { write: true }, { nonce: 'current-request-12' });
    for (const role of roles.filter(role => role !== 'Critic')) {
      const current = readFileSync(join(root, 'roles', `${role}.yaml`), 'utf8');
      expect(current).toBe(readFileSync(join(packagedPresetRoot(), 'fleet', 'roles', `${role}.yaml`), 'utf8'));
    }
    expect(readFileSync(join(root, 'roles', 'LocalCoordinator.yaml'), 'utf8')).toContain('fleet_task_review_clear');
    expect(readFileSync(join(root, 'roles', 'Critic.yaml'), 'utf8')).toBe(edited);
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'current-request-12-again' }).replacements).toEqual([]);
  });

  it('adopts the untouched revision-14 Coordinator, which asked for the room template in plain text', () => {
    const config = join(dir, 'status-first-14.yaml');
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const previous = readFileSync(new URL('./fixtures/presets/Coordinator.revision-14.yaml', import.meta.url), 'utf8');
    expect(previous).not.toContain('fleet_status_publish');
    const path = join(root, 'roles', 'Coordinator.yaml');
    writeFileSync(path, previous, { mode: 0o600 });
    expect(migratePackagedRoleDefaults(config).replacements).toEqual([path]);
    migratePackagedRoleDefaults(config, { write: true }, { nonce: 'status-first-14' });
    expect(readFileSync(path, 'utf8')).toBe(readFileSync(join(packagedPresetRoot(), 'fleet', 'roles', 'Coordinator.yaml'), 'utf8'));
    expect(readFileSync(path, 'utf8')).toContain('fleet_assistant_task');
    // An edited copy stays byte-for-byte.
    const edited = previous.replace('Keep fleet development moving', 'Keep our fleet development moving');
    writeFileSync(path, edited, { mode: 0o600 });
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'status-first-14-edited' }).replacements).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(edited);
  });

  it('adopts untouched revision-13 Agent Templates and Assistant, which still carried the retired unattended key (D6)', () => {
    const config = join(dir, 'unattended-13.yaml');
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const files: Record<string, string> = {
      'agent_templates/LocalCoordinator.yaml': 'LocalCoordinator-template.revision-13.yaml',
      'agent_templates/Developer.yaml': 'Developer-template.revision-13.yaml',
      'agent_templates/Critic.yaml': 'Critic-template.revision-13.yaml',
      'agent_templates/Engineer.yaml': 'Engineer-template.revision-13.yaml',
      'agents/Assistant.yaml': 'FleetCoordinator.revision-13.yaml',
    };
    for (const [relative, fixture] of Object.entries(files)) {
      const previous = readFileSync(new URL(`./fixtures/presets/${fixture}`, import.meta.url), 'utf8');
      expect(previous).toContain('unattended: deny');
      writeFileSync(join(root, relative), previous, { mode: 0o600 });
    }
    // An edited copy stays byte-for-byte, its retired key accepted and ignored at load.
    const edited = readFileSync(new URL('./fixtures/presets/Critic-template.revision-13.yaml', import.meta.url), 'utf8')
      .replace('unattended: deny', 'unattended: wait');
    expect(edited).not.toBe(readFileSync(new URL('./fixtures/presets/Critic-template.revision-13.yaml', import.meta.url), 'utf8'));
    writeFileSync(join(root, 'agent_templates/Critic.yaml'), edited, { mode: 0o600 });
    const adopted = Object.keys(files).filter(relative => relative !== 'agent_templates/Critic.yaml');
    expect(migratePackagedRoleDefaults(config).replacements).toEqual(adopted.map(relative => join(root, relative)).sort());
    migratePackagedRoleDefaults(config, { write: true }, { nonce: 'unattended-13' });
    for (const relative of adopted) {
      const current = readFileSync(join(root, relative), 'utf8');
      expect(current).toBe(readFileSync(join(packagedPresetRoot(), 'fleet', relative), 'utf8'));
      expect(current).not.toContain('unattended');
    }
    expect(readFileSync(join(root, 'agent_templates/Critic.yaml'), 'utf8')).toBe(edited);
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'unattended-13-again' }).replacements).toEqual([]);
  });

  it('preserves an edited revision-11 Developer charter byte-for-byte', () => {
    const config = join(dir, 'developer-custom-11.yaml');
    bootstrapPresets(config);
    const path = join(splitRootFor(config), 'roles', 'Developer.yaml');
    const custom = readFileSync(new URL('./fixtures/presets/Developer.revision-11.yaml', import.meta.url), 'utf8')
      .replace('Make the smallest coherent change', 'Make the smallest reviewed change');
    writeFileSync(path, custom, { mode: 0o600 });
    expect(migratePackagedRoleDefaults(config, { write: true }, { nonce: 'developer-custom-11' }).replacements).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(custom);
  });

  it('preserves an edited Coordinator role byte-for-byte', () => {
    const config = join(dir, 'coordinator-custom.yaml');
    bootstrapPresets(config);
    const path = join(splitRootFor(config), 'roles', 'Coordinator.yaml');
    const custom = readFileSync(new URL('./fixtures/presets/Coordinator.revision-9.yaml', import.meta.url), 'utf8')
      .replace('Keep fleet development moving', 'Keep my fleet moving');
    writeFileSync(path, custom, { mode: 0o600 });
    const result = migratePackagedRoleDefaults(config, { write: true }, { nonce: 'coordinator-custom' });
    expect(result.preserved).toContain(path);
    expect(result.replacements).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(custom);
  });

  it('preserves a customized revision-5 Agent Template byte-for-byte', () => {
    const config = join(dir, 'custom-v5-template.yaml');
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const path = join(root, 'agent_templates', 'Developer.yaml');
    const custom = readFileSync(path, 'utf8')
      .replace('coordinator: Assistant', 'coordinator: MyCoordinator')
      .replace('monitor: { mode: fleet, interrupt: after_tool }\n', '');
    writeFileSync(path, custom, { mode: 0o600 });
    const result = migratePackagedRoleDefaults(config);
    expect(result.preserved).toContain(path);
    expect(result.replacements).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(custom);
  });

  it.each([
    ['packaged', 'claude-default'],
    ['generated', 'coordination'],
  ] as const)('adopts the exact revision-4 %s LocalCoordinator and team defaults', (_form, brain) => {
    const config = join(dir, `adopt-v4-${brain}.yaml`);
    bootstrapPresets(config);
    const root = splitRootFor(config);
    writeFileSync(join(root, 'agent_templates', 'LocalCoordinator.yaml'), [
      'role: { ref: LocalCoordinator }',
      `brain: { ref: ${brain} }`,
      'coordinator: Assistant',
      'permissions: { approval: ask, filesystem: workspace, unattended: deny }',
      '',
    ].join('\n'), { mode: 0o600 });
    writeFileSync(join(root, 'room_templates', 'team.yaml'), [
      'version: 1',
      'description: "Locally coordinated team: LocalCoordinator sequences, Developer executes, Critic reviews"',
      'room: { quiet_membership: false, anonymous: false }',
      'contract: |',
      '  LocalCoordinator coordinates sequencing, handoffs, context, and blockers among existing members.',
      '  Developer owns implementation and verification evidence.',
      '  Critic independently reviews and withholds sign-off on material failures.',
      '  LocalCoordinator has no Fleet lifecycle or agent-management authority.',
      'members:',
      '  - { slot: local_coordinator, role: LocalCoordinator, count: 1, agent_template: LocalCoordinator }',
      '  - { slot: developer, role: Developer, count: 1, agent_template: Developer }',
      '  - { slot: critic, role: Critic, count: 1, agent_template: Critic }',
      '',
    ].join('\n'), { mode: 0o600 });

    const dry = migratePackagedRoleDefaults(config);
    expect(dry.replacements).toContain(join(root, 'agent_templates', 'LocalCoordinator.yaml'));
    expect(dry.replacements).toContain(join(root, 'room_templates', 'team.yaml'));

    const applied = migratePackagedRoleDefaults(config, { write: true }, { nonce: `v4-${brain}` });
    expect(applied.replacements).toEqual(dry.replacements);
    expect(readFileSync(join(root, 'agent_templates', 'LocalCoordinator.yaml'), 'utf8'))
      .toContain('continuity:');
    expect(readFileSync(join(root, 'room_templates', 'team.yaml'), 'utf8'))
      .toMatch(/15-minute continuity/i);
    const rerun = migratePackagedRoleDefaults(config, { write: true }, { nonce: `v5-${brain}` });
    expect(rerun.replacements).toEqual([]);
    expect(existsSync(rerun.backupPath)).toBe(false);
  });

  it('preserves a nearby customized revision-4 LocalCoordinator Agent Template', () => {
    const config = join(dir, 'custom-v4-local.yaml');
    bootstrapPresets(config);
    const root = splitRootFor(config);
    const custom = [
      'role: { ref: LocalCoordinator }',
      'brain: { ref: claude-default }',
      'coordinator: MyCoordinator',
      'permissions: { approval: ask, filesystem: workspace, unattended: deny }',
      '',
    ].join('\n');
    writeFileSync(join(root, 'agent_templates', 'LocalCoordinator.yaml'), custom, { mode: 0o600 });
    const result = migratePackagedRoleDefaults(config);
    expect(result.preserved).toContain(join(root, 'agent_templates', 'LocalCoordinator.yaml'));
    expect(result.replacements).not.toContain(join(root, 'agent_templates', 'LocalCoordinator.yaml'));
    expect(readFileSync(join(root, 'agent_templates', 'LocalCoordinator.yaml'), 'utf8')).toBe(custom);
  });

  it('recognizes the exact generated-v3 brain selections without matching nearby customization', () => {
    const config = join(dir, 'generated-v3.yaml');
    const root = splitRootFor(config);
    mkdirSync(join(root, 'agent_templates'), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, 'agents'), { mode: 0o700 });
    writeFileSync(config, 'api_version: ours.network/fleet/v2\n', { mode: 0o600 });
    const brains: Record<string, string> = {
      Agent: 'development', Architect: 'coordination', Critic: 'review',
      Developer: 'development', Secretary: 'development', Tester: 'review',
    };
    for (const [role, brain] of Object.entries(brains)) writeFileSync(
      join(root, 'agent_templates', `${role}.yaml`),
      `role: { ref: ${role} }\nbrain: { ref: ${brain} }\npermissions: { approval: ask, filesystem: workspace, unattended: deny }\n`,
      { mode: 0o600 },
    );
    writeFileSync(join(root, 'agents', 'Assistant.yaml'),
      'template: Agent\noverrides: { role: Agent, brain: coordination, coordinator: Assistant }\n',
      { mode: 0o600 });

    let result = migratePackagedRoleDefaults(config);
    for (const role of ['Agent', 'Architect', 'Secretary', 'Tester'])
      expect(result.removals).toContain(join(root, 'agent_templates', `${role}.yaml`));
    for (const role of ['Critic', 'Developer'])
      expect(result.replacements).toContain(join(root, 'agent_templates', `${role}.yaml`));
    expect(result.replacements).toContain(join(root, 'agents', 'Assistant.yaml'));

    writeFileSync(join(root, 'agent_templates', 'Critic.yaml'),
      'role: { ref: Critic }\nbrain: { ref: review }\ncoordinator: MyCoordinator\npermissions: { approval: ask, filesystem: workspace, unattended: deny }\n',
      { mode: 0o600 });
    result = migratePackagedRoleDefaults(config);
    expect(result.preserved).toContain(join(root, 'agent_templates', 'Critic.yaml'));
    expect(result.replacements).not.toContain(join(root, 'agent_templates', 'Critic.yaml'));
  });

  it('dry-runs exact defaults while preserving customized same-name files byte-for-byte', () => {
    const config = join(dir, 'adopt.yaml');
    const root = splitRootFor(config);
    mkdirSync(join(root, 'roles'), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, 'agent_templates'), { mode: 0o700 });
    mkdirSync(join(root, 'room_templates'), { mode: 0o700 });
    writeFileSync(config, 'api_version: ours.network/fleet/v2\n', { mode: 0o600 });
    writeFileSync(join(root, 'roles', 'Secretary.yaml'),
      'mission: Implement the agreed solution and maintain the task\'s shared record.\npersona: |\n  Turn agreed decisions into focused code, documentation, and tests. Keep collaborators\n  informed with compact evidence and preserve unrelated state. Pause material work for\n  required review; do not merge, publish, or widen scope without owner authorization.\nbio: Implementing partner and record keeper; engage to deliver reviewed changes.\n', { mode: 0o600 });
    writeFileSync(join(root, 'agent_templates', 'Secretary.yaml'),
      'role: { ref: Secretary }\nbrain: { ref: claude-default }\npermissions: { approval: ask, filesystem: workspace, unattended: deny }\n', { mode: 0o600 });
    const custom = 'version: 7\ndescription: my pair\nroom: {}\nmembers: []\n';
    writeFileSync(join(root, 'room_templates', 'pair.yaml'), custom, { mode: 0o600 });
    const before = snapshot(root);
    const result = migratePackagedRoleDefaults(config, {}, { nonce: 'role-dry' });
    expect(result.write).toBe(false);
    expect(result.removals).toContain(join(root, 'roles', 'Secretary.yaml'));
    expect(result.removals).toContain(join(root, 'agent_templates', 'Secretary.yaml'));
    expect(result.preserved).toContain(join(root, 'room_templates', 'pair.yaml'));
    expect(snapshot(root)).toEqual(before);
  });

  it('atomically removes exact obsolete files, preserves v4/custom files, and reruns as a no-op', () => {
    const config = join(dir, 'write.yaml'); bootstrapPresets(config); const root = splitRootFor(config);
    writeFileSync(join(root, 'roles', 'Secretary.yaml'),
      'mission: Implement the agreed solution and maintain the task\'s shared record.\npersona: |\n  Turn agreed decisions into focused code, documentation, and tests. Keep collaborators\n  informed with compact evidence and preserve unrelated state. Pause material work for\n  required review; do not merge, publish, or widen scope without owner authorization.\nbio: Implementing partner and record keeper; engage to deliver reviewed changes.\n', { mode: 0o600 });
    const custom = 'mission: my local coordinator\n';
    writeFileSync(join(root, 'roles', 'LocalCoordinator.yaml'), custom, { mode: 0o600 });
    const result = migratePackagedRoleDefaults(config, { write: true }, { nonce: 'role-write' });
    expect(existsSync(result.backupPath)).toBe(true);
    expect(existsSync(join(root, 'roles', 'Secretary.yaml'))).toBe(false);
    expect(readFileSync(join(root, 'roles', 'LocalCoordinator.yaml'), 'utf8')).toBe(custom);
    const rerun = migratePackagedRoleDefaults(config, { write: true }, { nonce: 'role-rerun' });
    expect(rerun.removals).toEqual([]); expect(rerun.replacements).toEqual([]);
    expect(rerun.additions).toEqual([]); expect(existsSync(rerun.backupPath)).toBe(false);
  });

  it('delivers the engineering starter to an existing install as pure additions', () => {
    const config = join(dir, 'engineering-adopt.yaml'); bootstrapPresets(config); const root = splitRootFor(config);
    const added = ['roles/Engineer.yaml', 'agent_templates/Engineer.yaml', 'room_templates/engineering.yaml'];
    for (const relative of added) rmSync(join(root, relative));
    const dry = migratePackagedRoleDefaults(config, {}, { nonce: 'eng-dry' });
    for (const relative of added) expect(dry.additions).toContain(join(root, relative));
    const result = migratePackagedRoleDefaults(config, { write: true }, { nonce: 'eng-write' });
    for (const relative of added) {
      expect(existsSync(join(root, relative))).toBe(true);
      expect(readFileSync(join(root, relative), 'utf8'))
        .toBe(readFileSync(join(packagedPresetRoot(), 'fleet', relative), 'utf8'));
    }
    expect(result.removals).toEqual([]);
    const rerun = migratePackagedRoleDefaults(config, { write: true }, { nonce: 'eng-rerun' });
    expect(rerun.additions).toEqual([]);
  });

  it('refuses publication when a preserved custom template would dangle after removal', () => {
    const config = join(dir, 'dangling.yaml'); bootstrapPresets(config); const root = splitRootFor(config);
    writeFileSync(join(root, 'roles', 'Secretary.yaml'),
      'mission: Implement the agreed solution and maintain the task\'s shared record.\npersona: |\n  Turn agreed decisions into focused code, documentation, and tests. Keep collaborators\n  informed with compact evidence and preserve unrelated state. Pause material work for\n  required review; do not merge, publish, or widen scope without owner authorization.\nbio: Implementing partner and record keeper; engage to deliver reviewed changes.\n', { mode: 0o600 });
    writeFileSync(join(root, 'agent_templates', 'Secretary.yaml'),
      'role: { ref: Secretary }\nbrain: { ref: claude-default }\npermissions: { approval: ask, filesystem: workspace, unattended: deny }\n', { mode: 0o600 });
    writeFileSync(join(root, 'room_templates', 'custom.yaml'),
      'version: 1\ndescription: custom\nroom: {}\nmembers:\n  - { slot: secretary, role: Secretary, count: 1, agent_template: Secretary }\n', { mode: 0o600 });
    const before = snapshot(root);
    expect(() => migratePackagedRoleDefaults(config, { write: true }, { nonce: 'role-dangle' }))
      .toThrow(/staged configuration.*invalid|Agent Template|Role/i);
    expect(snapshot(root)).toEqual(before);
  });

  it('retains named recovery evidence when second publication rename and rollback fail', () => {
    const config = join(dir, 'rollback.yaml'); bootstrapPresets(config); const root = splitRootFor(config);
    writeFileSync(join(root, 'roles', 'Secretary.yaml'),
      'mission: Implement the agreed solution and maintain the task\'s shared record.\npersona: |\n  Turn agreed decisions into focused code, documentation, and tests. Keep collaborators\n  informed with compact evidence and preserve unrelated state. Pause material work for\n  required review; do not merge, publish, or widen scope without owner authorization.\nbio: Implementing partner and record keeper; engage to deliver reviewed changes.\n', { mode: 0o600 });
    let calls = 0;
    expect(() => migratePackagedRoleDefaults(config, { write: true }, {
      nonce: 'role-rollback', rename: (from, to) => {
        calls++; if (calls >= 2) throw new Error(`rename ${calls} failed`); renameSync(from, to);
      },
    })).toThrow(/rollback failed.*role-defaults-backup-role-rollback/i);
    expect(existsSync(join(dir, '.rollback.role-defaults-backup-role-rollback'))).toBe(true);
  });

  it.each(['custom-tree', 'manifest'] as const)(
    'refuses publication and preserves a concurrent %s edit', target => {
    const config = join(dir, `concurrent-${target}.yaml`); bootstrapPresets(config); const root = splitRootFor(config);
    writeFileSync(join(root, 'roles', 'Secretary.yaml'),
      'mission: Implement the agreed solution and maintain the task\'s shared record.\npersona: |\n  Turn agreed decisions into focused code, documentation, and tests. Keep collaborators\n  informed with compact evidence and preserve unrelated state. Pause material work for\n  required review; do not merge, publish, or widen scope without owner authorization.\nbio: Implementing partner and record keeper; engage to deliver reviewed changes.\n',
      { mode: 0o600 });
    const custom = join(root, 'roles', 'MyCustomRole.yaml');
    const originalRole = 'mission: before concurrent edit\n';
    writeFileSync(custom, originalRole, { mode: 0o600 });
    const originalManifest = readFileSync(config, 'utf8');
    const newerRole = 'mission: newer concurrent edit\n';
    const newerManifest = 'api_version: ours.network/fleet/v2\nvars: { concurrent: newer }\n';
    const nonce = `role-concurrent-${target}`;

    expect(() => migratePackagedRoleDefaults(config, { write: true }, {
      nonce, beforeRoleDefaultPublish: () => {
        if (target === 'custom-tree') writeFileSync(custom, newerRole, { mode: 0o600 });
        else writeFileSync(config, newerManifest, { mode: 0o600 });
      },
    })).toThrow(/post-rename verification failed.*live root restored.*staged recovery retained/i);
    expect(readFileSync(custom, 'utf8')).toBe(target === 'custom-tree' ? newerRole : originalRole);
    expect(readFileSync(config, 'utf8')).toBe(target === 'manifest' ? newerManifest : originalManifest);
    expect(existsSync(join(dir, `.concurrent-${target}.role-defaults-stage-${nonce}`))).toBe(true);
    expect(existsSync(join(dir, `.concurrent-${target}.role-defaults-backup-${nonce}`))).toBe(false);
  });

  it('restores the live root when post-rename verification encounters a concurrent symlink', () => {
    const config = join(dir, 'verification-error.yaml'); bootstrapPresets(config); const root = splitRootFor(config);
    writeFileSync(join(root, 'roles', 'Secretary.yaml'),
      'mission: Implement the agreed solution and maintain the task\'s shared record.\npersona: |\n  Turn agreed decisions into focused code, documentation, and tests. Keep collaborators\n  informed with compact evidence and preserve unrelated state. Pause material work for\n  required review; do not merge, publish, or widen scope without owner authorization.\nbio: Implementing partner and record keeper; engage to deliver reviewed changes.\n',
      { mode: 0o600 });
    const custom = join(root, 'roles', 'MyCustomRole.yaml');
    const external = join(dir, 'newer-external-role.yaml');
    writeFileSync(custom, 'mission: old\n', { mode: 0o600 });
    writeFileSync(external, 'mission: newer external\n', { mode: 0o600 });

    expect(() => migratePackagedRoleDefaults(config, { write: true }, {
      nonce: 'role-proof-error', beforeRoleDefaultPublish: () => {
        rmSync(custom); symlinkSync(external, custom);
      },
    })).toThrow(/post-rename verification failed.*live root restored.*symlink or special file/i);
    expect(existsSync(root)).toBe(true);
    expect(lstatSync(custom).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, '.verification-error.role-defaults-stage-role-proof-error'))).toBe(true);
    expect(existsSync(join(dir, '.verification-error.role-defaults-backup-role-proof-error'))).toBe(false);
  });
});

it('packaged role migration accepts linked shared-mode config and role files', () => {
  const config = join(dir, 'shared-role-defaults.yaml');
  bootstrapPresets(config);
  const root = splitRootFor(config), role = join(root, 'roles', 'Coordinator.yaml');
  const previous = readFileSync(new URL('./fixtures/presets/Coordinator.revision-9.yaml', import.meta.url), 'utf8');
  writeFileSync(role, previous); chmodSync(role, 0o664); chmodSync(config, 0o664); chmodSync(root, 0o775);
  const alias = join(dir, 'role-alias'); linkSync(role, alias); linkSync(config, join(dir, 'config-alias'));
  expect(migratePackagedRoleDefaults(config).replacements).toContain(role);
  migratePackagedRoleDefaults(config, { write: true }, { nonce: 'linked-shared-role-defaults' });
  expect(readFileSync(role, 'utf8')).toBe(readFileSync(join(packagedPresetRoot(), 'fleet/roles/Coordinator.yaml'), 'utf8'));
  expect(readFileSync(alias, 'utf8')).toBe(previous);
  expect(statSync(alias).mode & 0o777).toBe(0o664);
});

it('upgrades the stock coordinator from revision 16 and reports customized instructions without rewriting them',()=>{
  const config=join(dir,'team-upgrade.yaml');
  bootstrapPresets(config);
  const role=join(splitRootFor(config),'roles','Coordinator.yaml');
  const packaged=readFileSync(role,'utf8');
  expect(packaged).toContain('fleet_assistant_task');
  expect(packaged).not.toContain('about a minute');
  expect(packaged).not.toContain('Ask the owner which room template');
  const old=readFileSync(new URL('./fixtures/presets/Coordinator.revision-16.yaml',import.meta.url),'utf8');
  const custom=old.replace('Keep fleet development moving','Coordinate my projects');
  writeFileSync(role,custom);
  const result=migratePackagedRoleDefaults(config,{write:true});
  expect(result.conflicts).toContain(role);
  const preview = (value?: string) => {
    const env = { ...process.env, OURS_FLEET_HOME: dir } as NodeJS.ProcessEnv;
    if (value) env.OURS_FLEET_ASSISTANT_CHAT = value;
    else delete env.OURS_FLEET_ASSISTANT_CHAT;
    const run = spawnSync(process.execPath, ['dist/cli.js', 'migrate-role-defaults', '--configuration', config], { env, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return run.stdout;
  };
  expect(preview()).not.toContain('Personal Assistant chat');
  const report = preview('pause');
  expect(report).toContain('Preserve customized ' + role);
  expect(report).toContain('Customized Coordinator kept at ' + role);
  expect(report).toContain('Personal chat is paused.');
  expect(report).toContain('ours-fleet assistant-chat on');
  expect(report).toContain('ours-fleet restart Assistant');
  expect(preview('1')).not.toContain('requires personal chat');
  expect(preview('legacy')).not.toContain('Personal Assistant chat');
  expect(readFileSync(role,'utf8')).toBe(custom);
  writeFileSync(role,old);
  expect(migratePackagedRoleDefaults(config).replacements).toContain(role);
  expect(readFileSync(role,'utf8')).toBe(old);
  migratePackagedRoleDefaults(config,{write:true});
  expect(readFileSync(role,'utf8')).toBe(packaged);
  expect(migratePackagedRoleDefaults(config).conflicts).toEqual([]);
  expect(preview('1')).not.toContain('Preserve customized ' + role);
});

it('upgrades the stock Assistant role from .42 and preserves edits', () => {
  const config = join(dir, 'assistant-upgrade.yaml');
  bootstrapPresets(config);
  const role = join(splitRootFor(config), 'roles', 'Coordinator.yaml');
  const current = readFileSync(role, 'utf8');
  const old = readFileSync(new URL('./fixtures/presets/Coordinator.0.42.yaml', import.meta.url), 'utf8');
  expect(old).not.toEqual(current);
  writeFileSync(role, old);
  migratePackagedRoleDefaults(config, { write: true });
  expect(readFileSync(role, 'utf8')).toEqual(current);
  const customized = old.replace('fleet_assistant_task', 'custom tool');
  expect(customized).not.toEqual(old);
  writeFileSync(role, customized);
  migratePackagedRoleDefaults(config, { write: true });
  expect(readFileSync(role, 'utf8')).toEqual(customized);
});

it('gives untouched revision-17 charters the once-per-event reporting rules and preserves edited ones', () => {
  const config = join(dir, 'timed-updates-upgrade.yaml');
  bootstrapPresets(config);
  const root = splitRootFor(config);
  const files = [...['Coordinator', 'Critic', 'Developer', 'Engineer', 'LocalCoordinator'].map(name => [`roles/${name}.yaml`, `${name}.revision-17.yaml`]),
    ['agent_templates/LocalCoordinator.yaml', 'LocalCoordinator-template.revision-17.yaml'],
    ['room_templates/pair.yaml', 'pair-room-template.revision-17.yaml'], ['room_layouts/pair.yaml', 'pair-room-layout.revision-17.yaml']] as [string, string][];
  const current = new Map(files.map(([path]) => [path, readFileSync(join(root, path), 'utf8')]));
  for (const [path, fixture] of files) writeFileSync(join(root, path), readFileSync(new URL(`./fixtures/presets/${fixture}`, import.meta.url)));
  const edited = join(root, 'roles/Critic.yaml');
  const custom = readFileSync(edited, 'utf8').replace('do not edit the implementation', 'never edit anything');
  writeFileSync(edited, custom);
  const deleted = join(root, 'room_layouts/single.yaml');
  rmSync(deleted);
  const result = migratePackagedRoleDefaults(config, { write: true });
  expect(result.customized).toContain(edited);
  expect(result.removals).toEqual([]);
  expect(existsSync(deleted)).toBe(false);
  for (const [path] of files) expect(readFileSync(join(root, path), 'utf8'), path).toBe(path === 'roles/Critic.yaml' ? custom : current.get(path));
});

it('gives untouched revision-18 defaults the Progress rules and preserves an edited one', () => {
  const config = join(dir, 'silent-progress-upgrade.yaml');
  bootstrapPresets(config);
  const root = splitRootFor(config);
  const files = [
    ...['Coordinator', 'Critic', 'Developer', 'Engineer', 'LocalCoordinator'].map(name => [`roles/${name}.yaml`, name]),
    ['agent_templates/LocalCoordinator.yaml', 'LocalCoordinator-template'],
    ...['single', 'pair', 'engineering', 'team'].flatMap(name => [[`room_layouts/${name}.yaml`, `${name}-room-layout`], [`room_templates/${name}.yaml`, `${name}-room-template`]]),
  ] as [string, string][];
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const current = new Map(files.map(([path]) => [path, read(path)]));
  for (const [path, text] of current)
    expect(text.replace(/\s+/g, ' '), path).toMatch(/never the Owner's commands, corrections (or|and) clarifications|Owner's commands, corrections and clarifications to the team by direct message/);
  for (const [path, fixture] of files) writeFileSync(join(root, path), readFileSync(new URL(`./fixtures/presets/${fixture}.revision-18.yaml`, import.meta.url)));
  const edited = 'roles/Engineer.yaml';
  const custom = read(edited).replace('stable `request_key`', 'stable `request_key` of mine');
  writeFileSync(join(root, edited), custom);
  const result = migratePackagedRoleDefaults(config, { write: true });
  expect(result.customized).toContain(join(root, edited));
  expect(result.removals).toEqual([]);
  for (const [path] of files) expect(read(path), path).toBe(path === edited ? custom : current.get(path));
});

it('gives untouched revision-19 charters the question rules and preserves an edited one', () => {
  const config = join(dir, 'hidden-question-upgrade.yaml');
  bootstrapPresets(config);
  const root = splitRootFor(config), names = ['Coordinator', 'Critic', 'Developer', 'Engineer', 'LocalCoordinator'];
  const read = (name: string) => readFileSync(join(root, `roles/${name}.yaml`), 'utf8');
  const current = new Map(names.map(name => [name, read(name)]));
  for (const [name, text] of current) {
    expect(text.replace(/\s+/g, ' '), name).toMatch(/question` status|question status/);
    expect(text.replace(/\s+/g, ' '), name).not.toMatch(/is (already )?the Owner's card/);
  }
  for (const name of names) writeFileSync(join(root, `roles/${name}.yaml`), readFileSync(new URL(`./fixtures/presets/${name}.revision-19.yaml`, import.meta.url)));
  const custom = read('Engineer').replace('stable `request_key`', 'stable `request_key` of mine');
  writeFileSync(join(root, 'roles/Engineer.yaml'), custom);
  const result = migratePackagedRoleDefaults(config, { write: true });
  expect(result.customized).toContain(join(root, 'roles/Engineer.yaml'));
  for (const name of names) expect(read(name), name).toBe(name === 'Engineer' ? custom : current.get(name));
});
