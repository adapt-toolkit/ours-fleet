/**
 * Default skills of a configured Agent, shipped with Fleet (`presets/skills`, vendored unchanged from the ours-skills
 * repository; see presets/skills/SOURCE.json) and installed where the Agent's own harness discovers project skills:
 * Claude Code `<run dir>/.claude/skills/<name>`, Codex `<run dir>/.agents/skills/<name>`.
 *
 * Only in the Agent's own Fleet directory (an Agent configured to run in another `cwd` gets nothing written there), and
 * never over someone else's copy: Fleet replaces only a copy it installed and nobody changed since (a marker records
 * its content hash). A changed or foreign copy is kept and reported. Installing a skill installs instructions and helper
 * scripts, not a configured assistant: no private data, setting, service or worker is created. Each installed folder
 * also carries LICENSE and SOURCE.json (repository, commit, per-file hashes), so its origin is found where it is used.
 */
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { packagedPresetRoot } from './preset-bootstrap.js';

/** The default product Assistant: personal-assistant requires its companion self-reminders (Fleet's native reminder tools). */
export const DEFAULT_ROLE_SKILLS: Readonly<Record<string, readonly string[]>> = {
  Assistant: ['personal-assistant', 'self-reminders'],
};
/**
 * Default skills written in this repository (`presets/fleet-skills`, with its own SOURCE.json and LICENSE; the vendored
 * folder's record stays exactly its upstream's), installed the same way: ours-onboarding-tour is the guide the App's
 * onboarding kickoff names.
 */
export const FLEET_ROLE_SKILLS: Readonly<Record<string, readonly string[]>> = {
  Assistant: ['ours-onboarding-tour'],
};
const SKILL_DIRS: Readonly<Record<string, readonly string[]>> = { claude: ['.claude', 'skills'], codex: ['.agents', 'skills'] };
export const SKILL_MARKER = '.ours-fleet-skill.json';
type Marker = { skill: string; commit: string; hash: string };

/** Provenance files Fleet adds to each installed skill folder, so its origin and license are found where it is used. */
export const SKILL_PROVENANCE = ['LICENSE', 'SOURCE.json'] as const;

/**
 * Content identity of a skill folder: relative paths and bytes, with `extra` top-level files counted as if present;
 * caches a run writes and Fleet's marker excluded.
 */
export function skillTreeHash(root: string, extra: Readonly<Record<string, string>> = {}): string {
  const entries: [string, Buffer | null][] = Object.entries(extra).map(([name, text]) => [name, Buffer.from(text)]);
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name === '__pycache__' || entry.name === SKILL_MARKER || entry.name.endsWith('.pyc')) continue;
      if (entry.isDirectory()) walk(path);
      else entries.push([relative(root, path), entry.isFile() ? readFileSync(path) : null]);
    }
  };
  walk(root);
  const hash = createHash('sha256');
  for (const [path, bytes] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(path).update('\0');
    if (bytes) hash.update(bytes).update('\0'); else hash.update('link\0');
  }
  return hash.digest('hex');
}

type Source = { repository?: string; commit?: string; license?: string; pathPrefix?: string; files?: Record<string, string> };

/** The provenance files of one skill, from the package's SOURCE.json and LICENSE; undefined when either is missing. */
function provenance(source: string, skill: string): Record<string, string> | undefined {
  let record: Source, license: string;
  try {
    record = JSON.parse(readFileSync(join(source, 'SOURCE.json'), 'utf8')) as Source;
    license = readFileSync(join(source, 'LICENSE'), 'utf8');
  } catch { return undefined; }
  if (typeof record.repository !== 'string' || typeof record.commit !== 'string' || !record.files) return undefined;
  const files = Object.fromEntries(Object.entries(record.files)
    .filter(([path]) => path.startsWith(`${skill}/`)).map(([path, sha]) => [path.slice(skill.length + 1), sha]).sort());
  const own = {
    description: `The ${skill} skill, installed by Ours Fleet as a default skill of the Assistant, with checksums of the packaged files.`,
    repository: record.repository, commit: record.commit, path: `${record.pathPrefix ?? 'skills'}/${skill}`,
    license: record.license ?? 'FSL-1.1-Apache-2.0 (LICENSE in this directory, from the same commit)', files,
  };
  return { LICENSE: license, 'SOURCE.json': JSON.stringify(own, null, 2) + '\n' };
}

/**
 * The skills directory inside the Agent's own directory, created if missing, or why it cannot be used: each of its
 * parents (`.claude`, `.claude/skills`; `.agents`, `.agents/skills`) must be a real directory, not a link or a file, so
 * nothing Fleet copies, renames or removes lands outside the Agent's directory. A linked or foreign parent is kept.
 */
function ownSkillsDir(runCwd: string, base: readonly string[]): { dir: string } | { refused: string } {
  let dir = runCwd;
  for (const part of base) {
    dir = join(dir, part);
    let stat;
    try { stat = lstatSync(dir); } catch { stat = undefined; }
    if (!stat) {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
      stat = lstatSync(dir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { refused: `${join(...base.slice(0, base.indexOf(part) + 1))} is ${stat.isSymbolicLink() ? 'a link' : 'not a directory'}` };
  }
  if (realpathSync(dir) !== join(realpathSync(runCwd), ...base)) return { refused: `${join(...base)} resolves outside this Agent's directory` };
  return { dir };
}

const readMarker = (dir: string): Marker | undefined => {
  try {
    const marker = JSON.parse(readFileSync(join(dir, SKILL_MARKER), 'utf8')) as Marker;
    return typeof marker?.hash === 'string' && typeof marker.skill === 'string' ? marker : undefined;
  } catch { return undefined; }
};

/**
 * Installs or updates this Agent's default skills before its session starts. Returns what changed; every decision is
 * logged. Throws only on an unexpected filesystem failure (the caller reports it and starts the Agent anyway).
 */
export function installDefaultRoleSkills(
  role: { name: string; harness: string }, runCwd: string, stateDir: string, log: (line: string) => void,
  source = join(packagedPresetRoot(), 'skills'),
  table: Readonly<Record<string, readonly string[]>> = DEFAULT_ROLE_SKILLS,
): string[] {
  const skills = table[role.name];
  if (!skills?.length) return [];
  const base = SKILL_DIRS[role.harness];
  if (!base) { log(`default skills (${skills.join(', ')}) are not installed: the ${role.harness} harness has no supported skill directory`); return []; }
  if (resolve(runCwd) !== resolve(stateDir)) {
    log(`default skills (${skills.join(', ')}) are not installed: this Agent runs in its own working directory ${runCwd}`);
    return [];
  }
  const changed: string[] = [];
  for (const skill of skills) {
    const shown = join(...base, skill), from = join(source, skill);
    if (!existsSync(join(from, 'SKILL.md'))) { log(`default skill ${skill} is missing from this Fleet package`); continue; }
    const extra = provenance(source, skill);
    if (!extra || SKILL_PROVENANCE.some(name => existsSync(join(from, name)))) {
      log(`default skill ${skill} not installed: its source record or license is missing from this Fleet package`);
      continue;
    }
    const commit = JSON.parse(extra['SOURCE.json']).commit as string;
    // Checked again for every skill, right before anything in it is written.
    const own = ownSkillsDir(runCwd, base);
    if ('refused' in own) { log(`default skill ${skill} not installed: ${own.refused}; kept`); continue; }
    const to = join(own.dir, skill);
    const want = skillTreeHash(from, extra);
    const write = (target: string) => {
      cpSync(from, target, { recursive: true, errorOnExist: true, force: false });
      for (const [name, text] of Object.entries(extra)) writeFileSync(join(target, name), text, { flag: 'wx' });
      writeFileSync(join(target, SKILL_MARKER), JSON.stringify({ skill, commit, hash: want } satisfies Marker, null, 2) + '\n', { mode: 0o600 });
    };
    let stat;
    try { stat = lstatSync(to); } catch { stat = undefined; }
    if (!stat) {
      const tmp = `${to}.installing-${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      write(tmp);
      renameSync(tmp, to);
      log(`default skill ${skill} installed in ${shown}`);
      changed.push(skill);
      continue;
    }
    const marker = stat.isDirectory() && !stat.isSymbolicLink() ? readMarker(to) : undefined;
    if (!marker || marker.skill !== skill) { log(`default skill ${skill} not installed: ${shown} already exists and was not installed by Fleet; kept`); continue; }
    if (skillTreeHash(to) !== marker.hash) { log(`default skill ${skill} not updated: ${shown} was changed locally; kept`); continue; }
    if (marker.hash === want) continue;
    const tmp = `${to}.updating-${process.pid}`, old = `${to}.replaced-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    write(tmp);
    renameSync(to, old);
    renameSync(tmp, to);
    rmSync(old, { recursive: true, force: true });
    log(`default skill ${skill} updated in ${shown}`);
    changed.push(skill);
  }
  return changed;
}
