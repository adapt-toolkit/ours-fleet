import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const script = resolve('.github/workflows/scripts/set-nightly-versions.sh');
const manifests = [
  'package.json',
  'integrations/claude-code/package.json',
  'integrations/claude-code/.claude-plugin/plugin.json',
  'integrations/codex/ours-fleet/package.json',
  'integrations/codex/ours-fleet/.codex-plugin/plugin.json',
  'contrib/claude-native/.claude-plugin/plugin.json',
];
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Run the nightly version step in a scratch repository with a fake npm registry. */
function run(options: { latest: string; versions: string[]; baseMajor?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-nightly-version-'));
  dirs.push(dir);
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const file of manifests) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    const json = JSON.parse(readFileSync(resolve(file), 'utf8'));
    json.version = '2.6.4';
    writeFileSync(join(repo, file), JSON.stringify(json, null, 2) + '\n');
  }
  mkdirSync(join(repo, '.github/workflows/scripts'), { recursive: true });
  cpSync(script, join(repo, '.github/workflows/scripts/set-nightly-versions.sh'));
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash
case "$*" in
  *dist-tags.latest*) echo '${options.latest}' ;;
  *versions*) echo '${JSON.stringify(options.versions)}' ;;
  *) exit 90 ;;
esac
`);
  chmodSync(join(bin, 'npm'), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: '' };
  delete env.NIGHTLY_BASE_MAJOR;
  if (options.baseMajor !== undefined) env.NIGHTLY_BASE_MAJOR = options.baseMajor;
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const result = spawnSync('bash', ['.github/workflows/scripts/set-nightly-versions.sh'], { cwd: repo, env, encoding: 'utf8' });
  const versions = new Set(manifests.map(file => JSON.parse(readFileSync(join(repo, file), 'utf8')).version));
  return { status: result.status, output: result.stdout + result.stderr, versions: [...versions] };
}

describe('set-nightly-versions.sh', () => {
  it('targets the next patch above the published stable', () => {
    const r = run({ latest: '3.0.1', versions: ['3.0.0-nightly.74', '3.0.0', '3.0.1'] });
    expect(r.status, r.output).toBe(0);
    expect(r.versions).toEqual(['3.0.2-nightly.1']);
  });

  it('continues the index of that patch', () => {
    const r = run({ latest: '3.0.1', versions: ['3.0.1', '3.0.1-nightly.7', '3.0.2-nightly.9', '3.0.2-nightly.10'] });
    expect(r.status, r.output).toBe(0);
    expect(r.versions).toEqual(['3.0.2-nightly.11']);
  });

  it('never falls below a committed version that npm does not serve yet', () => {
    const r = run({ latest: '2.6.3', versions: [] });
    expect(r.status, r.output).toBe(0);
    expect(r.versions).toEqual(['2.6.5-nightly.1']);
  });

  it('a breaking line left set after its stable release still sorts above that release', () => {
    const r = run({ latest: '3.0.0', versions: ['3.0.0-nightly.74', '3.0.0'], baseMajor: '3' });
    expect(r.status, r.output).toBe(0);
    expect(r.versions).toEqual(['3.0.1-nightly.1']);
  });

  it('the release workflow starts no breaking line', () => {
    expect(readFileSync(resolve('.github/workflows/publish.yml'), 'utf8')).not.toContain('NIGHTLY_BASE_MAJOR');
  });

  it('starts the 3.0.0-nightly.N line over latest 2.6.4 with NIGHTLY_BASE_MAJOR=3', () => {
    const r = run({ latest: '2.6.4', versions: ['2.6.4', '2.7.0-nightly.9'], baseMajor: '3' });
    expect(r.status, r.output).toBe(0);
    expect(r.versions).toEqual(['3.0.0-nightly.1']);
  });

  it('continues an existing 3.0.0-nightly index', () => {
    const r = run({ latest: '2.6.4', versions: ['3.0.0-nightly.2'], baseMajor: '3' });
    expect(r.status, r.output).toBe(0);
    expect(r.versions).toEqual(['3.0.0-nightly.3']);
  });

  it('the native Claude plugin carries the CLI version, so each release is a distinct plugin version', () => {
    const cli = JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version;
    expect(JSON.parse(readFileSync(resolve('contrib/claude-native/.claude-plugin/plugin.json'), 'utf8')).version).toBe(cli);
    const bump = readFileSync(resolve('.github/workflows/scripts/bump-versions.sh'), 'utf8');
    expect(bump).toContain('patch_version "$NATIVE_MANIFEST" "$cli_old" "$cli_new"');
    expect(bump).toMatch(/git add [^\n]*"\$NATIVE_MANIFEST"/);
  });

  it('rejects a malformed NIGHTLY_BASE_MAJOR', () => {
    const r = run({ latest: '2.6.4', versions: [], baseMajor: '3.0' });
    expect(r.status).not.toBe(0);
    expect(r.output).toMatch(/NIGHTLY_BASE_MAJOR/);
  });
});
