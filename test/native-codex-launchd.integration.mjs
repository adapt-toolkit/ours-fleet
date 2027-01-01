// Run after npm run build, on a Mac used for CI only, with codex on PATH. Real launchd and the real Codex daemon in an
// isolated CODEX_HOME, without signing in: discovery starts a missing daemon, the daemon outlives the job, and a job
// without a grant stops instead of being restarted.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

assert.equal(process.platform, 'darwin');
const run = promisify(execFile);
const root = mkdtempSync('/private/tmp/ours-launchd-');
const codexHome = join(root, 'codex'), profile = join(root, 'profile.json'), log = join(root, 'log');
const label = `network.ours.test.${randomUUID()}`, plist = join(root, `${label}.plist`), domain = `gui/${process.getuid()}`;
mkdirSync(codexHome, { mode: 0o700 });
writeFileSync(join(root, 'token'), 'unused\n', { mode: 0o600 });
writeFileSync(profile, JSON.stringify({ serverUrl: 'http://127.0.0.1:9', endpoint: 'http://127.0.0.1:9/daemon', expectedInstanceId: randomUUID(), credentialPath: join(root, 'token') }), { mode: 0o600 });
const env = { PATH: process.env.PATH, HOME: process.env.HOME, OURS_FLEET_HOME: root, OURS_CONFIG: profile, CODEX_HOME: codexHome };
const cli = (...args) => run(process.execPath, [resolve('dist/cli.js'), 'participation', ...args], { env, timeout: 60_000 });
const daemon = (...args) => run('codex', ['app-server', 'daemon', ...args], { env, timeout: 90_000 });
const answers = () => daemon('version').then(() => true, () => false);
const print = () => run('launchctl', ['print', `${domain}/${label}`]).then(r => r.stdout, () => '');
async function until(check, message, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) if (await check()) return;
  throw new Error(`${message}\n${await print()}\n${existsSync(log) ? readFileSync(log, 'utf8') : 'no log'}`);
}
const load = async () => {
  await run('launchctl', ['bootstrap', domain, plist]);
};
const unload = async () => {
  await run('launchctl', ['bootout', `${domain}/${label}`]).catch(() => {});
  await until(async () => await print() === '', 'launchd did not unload the job', 30);
};
// The same keys as the installer's LaunchAgent, with a short ThrottleInterval.
writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[process.execPath, resolve('dist/cli.js'), 'participation', 'serve-codex'].map(v => `<string>${v}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>${Object.entries({ ...env, OURS_FLEET_LAUNCH_AGENT: '1' }).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>5</integer>
<key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string></dict></plist>
`, { mode: 0o600 });
try {
  await cli('enable', '--authorize-registration-and-wake', '--codex');
  assert.equal(await answers(), false);
  await load();
  await until(answers, 'discovery did not start the missing Codex daemon', 90);
  console.log('ok: discovery under launchd started the missing daemon');
  await unload();
  await sleep(3000);
  assert.equal(await answers(), true, 'the daemon must outlive the job that started it');
  console.log('ok: the daemon outlived the job');
  await daemon('stop');
  await until(async () => !await answers(), 'the daemon did not stop', 90);
  await cli('start-codex');
  assert.equal(await answers(), true);
  console.log('ok: start-codex started the daemon');
  await cli('disable');
  await load();
  await until(async () => /last exit code = 0/.test(await print()), 'the job without a grant did not stop cleanly', 30);
  await sleep(12_000); // more than two ThrottleIntervals
  assert.match(await print(), /^\s*runs = 1$/m);
  console.log('ok: a job without a grant stops and is not restarted');
} finally {
  await unload().catch(() => {});
  await daemon('stop').catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
