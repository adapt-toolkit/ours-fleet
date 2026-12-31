/**
 * The Assistant's default skills: vendored unchanged from ours-skills, installed where its harness discovers project
 * skills, only in its own Fleet directory, and never over a copy someone else made or changed.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_ROLE_SKILLS, FLEET_ROLE_SKILLS, SKILL_MARKER, installDefaultRoleSkills, skillTreeHash } from '../src/role-skills.js';
import { packagedPresetRoot } from '../src/preset-bootstrap.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'role-skills-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const SKILLS = join(packagedPresetRoot(), 'skills');
const files = (root: string): string[] => readdirSync(root, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(join(root, e.name)).map(f => join(e.name, f)) : [e.name]).sort();
const logs: string[] = [];
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
/** An older package: both skills with one file each, its source record and license. */
const olderPackage = (root: string) => {
  const record: Record<string, string> = {};
  for (const skill of ['personal-assistant', 'self-reminders']) {
    mkdirSync(join(root, skill), { recursive: true });
    writeFileSync(join(root, skill, 'SKILL.md'), `---\nname: ${skill}\n---\nolder\n`);
    record[`${skill}/SKILL.md`] = sha(join(root, skill, 'SKILL.md'));
  }
  writeFileSync(join(root, 'SOURCE.json'), JSON.stringify({ repository: 'https://github.com/adapt-toolkit/ours-skills', commit: 'older', files: record }));
  writeFileSync(join(root, 'LICENSE'), readFileSync(join(SKILLS, 'LICENSE')));
};
const log = (line: string) => logs.push(line);

it('ships both skills based on ours-skills 3c92a514 with exact packaged file checksums', () => {
  const source = JSON.parse(readFileSync(join(SKILLS, 'SOURCE.json'), 'utf8'));
  expect(source).toMatchObject({ repository: 'https://github.com/adapt-toolkit/ours-skills', commit: '3c92a5144e05f6ee3e0d539f76fa3aa49f082648' });
  const shipped = [...files(join(SKILLS, 'personal-assistant')).map(f => join('personal-assistant', f)),
    ...files(join(SKILLS, 'self-reminders')).map(f => join('self-reminders', f))].sort();
  expect(shipped).toEqual(Object.keys(source.files).sort());
  expect(shipped).toHaveLength(49);
  for (const [path, hash] of Object.entries(source.files as Record<string, string>))
    expect(createHash('sha256').update(readFileSync(join(SKILLS, path))).digest('hex'), path).toBe(hash);
  // The personal assistant is unchanged. The reminder guide points to the native setup instructions.
  expect(createHash('sha256').update(readFileSync(join(SKILLS, 'personal-assistant/SKILL.md'))).digest('hex')).toMatch(/^e8d38e2a/);
  expect(createHash('sha256').update(readFileSync(join(SKILLS, 'self-reminders/SKILL.md'))).digest('hex')).toMatch(/^a8fff7d7/);
  expect(shipped.some(f => f.includes('__pycache__') || f.endsWith('.pyc'))).toBe(false);
  expect(existsSync(join(SKILLS, 'LICENSE'))).toBe(true);
  expect(DEFAULT_ROLE_SKILLS).toEqual({ Assistant: ['personal-assistant', 'self-reminders'] });
});

it('installs both for the Assistant where Claude Code and Codex discover project skills, and is idempotent', () => {
  for (const [harness, base] of [['claude', '.claude/skills'], ['codex', '.agents/skills']] as const) {
    const home = join(dir, harness);
    mkdirSync(home);
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home, home, log)).toEqual(['personal-assistant', 'self-reminders']);
    const pkg = JSON.parse(readFileSync(join(SKILLS, 'SOURCE.json'), 'utf8'));
    let listed = 0;
    for (const skill of ['personal-assistant', 'self-reminders']) {
      const installed = join(home, base, skill);
      // The packaged files byte for byte, plus the skill's own LICENSE and SOURCE.json.
      expect(files(installed).filter(f => f !== SKILL_MARKER)).toEqual([...files(join(SKILLS, skill)), 'LICENSE', 'SOURCE.json'].sort());
      for (const f of files(join(SKILLS, skill))) expect(sha(join(installed, f)), f).toBe(sha(join(SKILLS, skill, f)));
      expect(readFileSync(join(installed, 'LICENSE'))).toEqual(readFileSync(join(SKILLS, 'LICENSE')));
      const own = JSON.parse(readFileSync(join(installed, 'SOURCE.json'), 'utf8'));
      expect(own).toMatchObject({ repository: 'https://github.com/adapt-toolkit/ours-skills', commit: '3c92a5144e05f6ee3e0d539f76fa3aa49f082648', path: `skills/${skill}` });
      expect(own.license).toMatch(/^FSL-1\.1-Apache-2\.0 /);
      expect(Object.keys(own.files).sort()).toEqual(files(join(SKILLS, skill)));
      for (const [f, hash] of Object.entries(own.files as Record<string, string>)) {
        expect(sha(join(installed, f)), f).toBe(hash);
        expect(pkg.files[`${skill}/${f}`], f).toBe(hash);
      }
      listed += Object.keys(own.files).length;
      const marker = JSON.parse(readFileSync(join(installed, SKILL_MARKER), 'utf8'));
      expect(marker).toMatchObject({ skill, commit: '3c92a5144e05f6ee3e0d539f76fa3aa49f082648' });
      expect(skillTreeHash(installed)).toBe(marker.hash);
    }
    expect(listed).toBe(49);
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home, home, log)).toEqual([]);
    expect(readdirSync(join(home, base)).sort()).toEqual(['personal-assistant', 'self-reminders']);
  }
});

it('installs nothing for other Agents, other harnesses, or an Agent that runs in another working directory', () => {
  expect(installDefaultRoleSkills({ name: 'Developer', harness: 'claude' }, dir, dir, log)).toEqual([]);
  expect(installDefaultRoleSkills({ name: 'Assistant', harness: 'hermes' }, dir, dir, log)).toEqual([]);
  const project = join(dir, 'project');
  mkdirSync(project);
  expect(installDefaultRoleSkills({ name: 'Assistant', harness: 'claude' }, project, join(dir, 'state'), log)).toEqual([]);
  expect(readdirSync(dir).sort()).toEqual(['project']);
  expect(logs.some(l => l.includes('runs in its own working directory'))).toBe(true);
});

it('updates an unchanged older copy it installed, and keeps a changed, foreign or linked copy', () => {
  const old = join(dir, 'old-source');
  olderPackage(old);
  installDefaultRoleSkills({ name: 'Assistant', harness: 'claude' }, dir, dir, log, old);
  const pa = join(dir, '.claude/skills/personal-assistant'), sr = join(dir, '.claude/skills/self-reminders');
  // self-reminders changed locally: kept. A run's Python cache alone is not a change.
  writeFileSync(join(sr, 'SKILL.md'), 'my own edits\n');
  mkdirSync(join(pa, '__pycache__'));
  writeFileSync(join(pa, '__pycache__', 'x.pyc'), 'cache');
  expect(installDefaultRoleSkills({ name: 'Assistant', harness: 'claude' }, dir, dir, log)).toEqual(['personal-assistant']);
  expect(skillTreeHash(pa)).toBe(JSON.parse(readFileSync(join(pa, SKILL_MARKER), 'utf8')).hash);
  expect(JSON.parse(readFileSync(join(pa, 'SOURCE.json'), 'utf8')).commit).toBe('3c92a5144e05f6ee3e0d539f76fa3aa49f082648');
  for (const f of files(join(SKILLS, 'personal-assistant'))) expect(sha(join(pa, f)), f).toBe(sha(join(SKILLS, 'personal-assistant', f)));
  expect(existsSync(join(pa, '__pycache__'))).toBe(false);
  expect(readFileSync(join(sr, 'SKILL.md'), 'utf8')).toBe('my own edits\n');
  expect(logs.some(l => l.includes('self-reminders not updated') && l.includes('changed locally'))).toBe(true);
  expect(readdirSync(join(dir, '.claude/skills')).sort()).toEqual(['personal-assistant', 'self-reminders']);
  // A copy without Fleet's marker, or a link, is someone else's.
  const codex = join(dir, 'codex');
  mkdirSync(join(codex, '.agents/skills/personal-assistant'), { recursive: true });
  writeFileSync(join(codex, '.agents/skills/personal-assistant/SKILL.md'), 'installed by hand\n');
  symlinkSync(join(SKILLS, 'self-reminders'), join(codex, '.agents/skills/self-reminders'));
  expect(installDefaultRoleSkills({ name: 'Assistant', harness: 'codex' }, codex, codex, log)).toEqual([]);
  expect(readFileSync(join(codex, '.agents/skills/personal-assistant/SKILL.md'), 'utf8')).toBe('installed by hand\n');
  expect(logs.filter(l => l.includes('was not installed by Fleet; kept'))).toHaveLength(2);
  expect(relative(dir, codex)).toBe('codex');
});

it('writes nothing through a linked .claude/.agents or skills parent, for both harnesses, and keeps what it points at', () => {
  const older = join(dir, 'older-source');
  olderPackage(older);
  const snapshot = (root: string) => files(root).map(f => [f, readFileSync(join(root, f), 'utf8')]);
  for (const [harness, top] of [['claude', '.claude'], ['codex', '.agents']] as const) {
    // The harness directory itself is a link to a directory outside the Agent's.
    const outside = join(dir, `${harness}-outside`), home = join(dir, `${harness}-home`);
    mkdirSync(outside);
    mkdirSync(home);
    symlinkSync(outside, join(home, top));
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home, home, log)).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
    expect(logs.filter(l => l.includes(`${top} is a link`))).toHaveLength(2);

    // The skills directory is a link to someone else's skills, holding an unchanged older copy Fleet once installed:
    // neither updated nor removed, byte for byte.
    const theirs = join(dir, `${harness}-theirs`), home2 = join(dir, `${harness}-home2`);
    mkdirSync(home2);
    installDefaultRoleSkills({ name: 'Assistant', harness }, home2, home2, log, older);
    const installedAt = join(home2, top, 'skills');
    expect(readdirSync(installedAt).sort()).toEqual(['personal-assistant', 'self-reminders']);
    mkdirSync(theirs);
    for (const skill of ['personal-assistant', 'self-reminders']) cpSync(join(installedAt, skill), join(theirs, skill), { recursive: true });
    rmSync(installedAt, { recursive: true });
    symlinkSync(theirs, installedAt);
    const before = snapshot(theirs);
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home2, home2, log)).toEqual([]);
    expect(snapshot(theirs)).toEqual(before);
    expect(readdirSync(theirs).sort()).toEqual(['personal-assistant', 'self-reminders']);
    expect(logs.filter(l => l.includes(`${top}/skills is a link`))).toHaveLength(2);

    // A file where the skills directory belongs is kept as well.
    const home3 = join(dir, `${harness}-home3`);
    mkdirSync(join(home3, top), { recursive: true });
    writeFileSync(join(home3, top, 'skills'), 'not a directory\n');
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home3, home3, log)).toEqual([]);
    expect(readFileSync(join(home3, top, 'skills'), 'utf8')).toBe('not a directory\n');
  }
});

it('installs nothing from a package without its source record or license, and keeps a locally changed LICENSE', () => {
  const pkg = join(dir, 'pkg');
  olderPackage(pkg);
  rmSync(join(pkg, 'LICENSE'));
  const home = join(dir, 'home');
  mkdirSync(home);
  expect(installDefaultRoleSkills({ name: 'Assistant', harness: 'claude' }, home, home, log, pkg)).toEqual([]);
  expect(existsSync(join(home, '.claude/skills/personal-assistant'))).toBe(false);
  expect(logs.filter(l => l.includes('source record or license is missing'))).toHaveLength(2);
  // An edited LICENSE is a local change like any other: the copy is kept, not updated.
  olderPackage(pkg);
  installDefaultRoleSkills({ name: 'Assistant', harness: 'claude' }, home, home, log, pkg);
  writeFileSync(join(home, '.claude/skills/self-reminders/LICENSE'), 'edited\n');
  expect(installDefaultRoleSkills({ name: 'Assistant', harness: 'claude' }, home, home, log)).toEqual(['personal-assistant']);
  expect(readFileSync(join(home, '.claude/skills/self-reminders/LICENSE'), 'utf8')).toBe('edited\n');
});

it('installs Fleet\'s own onboarding guide for the Assistant from its own preset folder, with that folder\'s provenance', () => {
  const FLEET = join(packagedPresetRoot(), 'fleet-skills');
  const record = JSON.parse(readFileSync(join(FLEET, 'SOURCE.json'), 'utf8'));
  expect(record).toMatchObject({ repository: 'https://github.com/adapt-toolkit/ours-fleet', pathPrefix: 'presets/fleet-skills' });
  // The shipped guide is exactly what its record lists, and the vendored folder's record names none of it.
  expect(files(join(FLEET, 'ours-onboarding-tour')).map(f => join('ours-onboarding-tour', f))).toEqual(Object.keys(record.files));
  for (const [path, hash] of Object.entries(record.files as Record<string, string>)) expect(sha(join(FLEET, path)), path).toBe(hash);
  expect(Object.keys(JSON.parse(readFileSync(join(SKILLS, 'SOURCE.json'), 'utf8')).files).some(f => f.startsWith('ours-onboarding-tour/'))).toBe(false);
  expect(FLEET_ROLE_SKILLS).toEqual({ Assistant: ['ours-onboarding-tour'] });
  const guide = readFileSync(join(FLEET, 'ours-onboarding-tour', 'SKILL.md'), 'utf8');
  // It is found for plain questions in any language, and still answers the lines older apps send.
  const description = /^description: (.*)$/m.exec(guide)![1];
  for (const words of ['what you or Ours can do', 'where to find it', 'as often as they ask', 'in any language']) expect(description).toContain(words);
  for (const line of ['[Ours onboarding tour · <language>]', 'Show me:', 'Next topic:', 'End the tour.']) expect(guide).toContain(line);
  // The retired guide: examples owned by the app, and missions created through the CLI.
  expect(guide).not.toMatch(/ours-fleet task create|Never post the example|the app owns/);
  for (const [harness, base] of [['claude', '.claude/skills'], ['codex', '.agents/skills']] as const) {
    const home = join(dir, harness);
    mkdirSync(home);
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home, home, log, FLEET, FLEET_ROLE_SKILLS)).toEqual(['ours-onboarding-tour']);
    const installed = join(home, base, 'ours-onboarding-tour');
    expect(readFileSync(join(installed, 'SKILL.md'))).toEqual(readFileSync(join(FLEET, 'ours-onboarding-tour', 'SKILL.md')));
    expect(JSON.parse(readFileSync(join(installed, 'SOURCE.json'), 'utf8'))).toMatchObject({
      repository: 'https://github.com/adapt-toolkit/ours-fleet', path: 'presets/fleet-skills/ours-onboarding-tour' });
    expect(installDefaultRoleSkills({ name: 'Assistant', harness }, home, home, log, FLEET, FLEET_ROLE_SKILLS)).toEqual([]);
    // Only the Assistant gets it.
    expect(installDefaultRoleSkills({ name: 'Developer', harness }, home, home, log, FLEET, FLEET_ROLE_SKILLS)).toEqual([]);
  }
});
