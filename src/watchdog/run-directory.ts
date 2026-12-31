import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { parse } from 'yaml';
import { controlSocketPath } from '../session/control.js';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { ROLE_NAME_RE } from '../config.js';
import { withCreationTransaction } from '../creation.js';
import { agentDir, tmpRoot } from '../paths.js';
import { incarnationEnded, processIncarnation, type ProcessIncarnation } from '../process-incarnation.js';
import { DURABLE_SESSION_FILE, isDurableSession, TEMP_SUPERVISOR_FILE } from '../temp-lifecycle.js';
import type { WatchManifestRole } from './briefing.js';
import { readRunLockOwner, RUN_LOCK_OWNER_GRACE_MS, watchdogDir } from './store.js';

interface InspectionTarget {
  name: string;
  temporary: boolean;
  instance?: string;
}

interface RunOwner extends ProcessIncarnation {
  pid: number;
  identity: string;
  generation: string;
  inspection?: InspectionTarget[];
}

const ownerFile = (name: string) => join(watchdogDir(name), '.run-directory.json');
const marker = (dir: string) => join(dir, '.watchdog-run');
const conflict = () => Error('Watchdog temporary directory ownership could not be verified');

// A scheduler can die while its child is taking over. Serialize the
// handoff with reclamation even after the scheduler's run lock is stale.
function withOwnerLock<T>(name: string, work: () => T) {
  return withSynchronousFileLock(join(watchdogDir(name), '.run-directory.lock'), work);
}

function owned(name: string, identity: string, generation?: string) {
  const dir = agentDir(identity, true);
  if (!lstatSync(dir).isDirectory() || isDurableSession(dir) || existsSync(join(dir, TEMP_SUPERVISOR_FILE)))
    throw conflict();
  if (!existsSync(ownerFile(name)) || !existsSync(marker(dir))) throw conflict();
  const owner = JSON.parse(readFileSync(ownerFile(name), 'utf8')) as RunOwner;
  if (owner?.identity !== identity || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      typeof owner.generation !== 'string' || !owner.generation || (generation && owner.generation !== generation) ||
      readFileSync(marker(dir), 'utf8') !== JSON.stringify([name, owner.generation])) throw conflict();
  return owner;
}

function ended(owner: ProcessIncarnation & { pid: number }) {
  try { process.kill(owner.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return incarnationEnded(owner.pid, owner);
}

// Before handoff markers, the detached inspection child had no PID record of
// its own. Ask only whether that exact launch still exists. Unavailable or
// inconclusive process lookup is not evidence that the worker has exited.
function priorWorkerAbsent(identity: string) {
  if (!process.getuid) return false;
  const result = spawnSync('/usr/bin/pgrep', [
    '-u', String(process.getuid()), '-f', '[[:space:]]_run-watchdog[[:space:]]+' + identity + '$',
  ], { stdio: 'ignore', timeout: 2000 });
  return !result.error && result.status === 1;
}

// A dead worker can leave a Unix socket behind. Send no request, and only
// treat a missing endpoint or an explicit connection refusal as inactive.
async function requireInactiveSocket(dir: string) {
  const path = controlSocketPath(dir);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isSocket()) throw conflict();
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    const refuse = () => { socket.destroy(); reject(conflict()); };
    socket.once('connect', refuse);
    socket.setTimeout(1000, refuse);
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve();
      else refuse();
    });
  });
}

// Only the pre-upgrade watchdog snapshot or an interrupted initial mkdir is
// recognizable without both ownership files. Preserve any previous contents.
function recoverUnpublished(name: string, identity: string, absent: typeof priorWorkerAbsent) {
  const dir = agentDir(identity, true);
  const stat = lstatSync(dir);
  const lock = readRunLockOwner(name);
  if (!stat.isDirectory() || Date.now() - stat.mtimeMs < RUN_LOCK_OWNER_GRACE_MS ||
      (lock && lock.pid !== process.pid && !ended(lock))) throw conflict();
  const files = readdirSync(dir);
  if (files.length === 0) {
    rmdirSync(dir);
    return;
  }
  const read = (file: string) => {
    const path = join(dir, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw conflict();
    return readFileSync(path, 'utf8');
  };
  if (files.length === 1 && files[0] === '.watchdog-run') {
    const [watchdog, generation] = JSON.parse(read('.watchdog-run'));
    if (watchdog !== name || typeof generation !== 'string' || !/^[a-f0-9-]{36}$/.test(generation)) throw conflict();
  } else {
    if (['.watchdog-run', TEMP_SUPERVISOR_FILE, DURABLE_SESSION_FILE, '.supervisor-run.json']
      .some(file => files.includes(file))) throw conflict();
    const role = parse(read('role.yaml'));
    if (role?.sourceFile !== '(watchdog)' || role.name !== identity || role.identity !== identity ||
        read('.identity').trim() !== identity) throw conflict();
    const matches = files.includes('watch.json')
      ? JSON.parse(read('watch.json')).watchdog === name
      : read('briefing.md').startsWith('# Watchdog alert notifier: ' + name + ' (ours identity: ' + identity + ')\n');
    if (!matches || !absent(identity)) throw conflict();
  }
  renameSync(dir, join(watchdogDir(name), '.interrupted-' + randomUUID()));
}

function instance(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return [stat.dev, stat.ino, stat.birthtimeMs].join(':');
}

// Inspection rights belong to the scheduler's live generation, not to the
// agent-editable watch.json. A notifier has no inspection targets.
export function watchdogOutputDir(identity: string, target: string): string | undefined {
  if (!ROLE_NAME_RE.test(identity) || !ROLE_NAME_RE.test(target)) return;
  const [name, generation] = JSON.parse(readFileSync(marker(agentDir(identity, true)), 'utf8'));
  if (typeof name !== 'string' || typeof generation !== 'string' || !generation) return;
  const owner = owned(name, identity, generation);
  if (ended(owner)) return;
  const grant = owner.inspection?.find(item => item.name === target);
  if (!grant) return;
  const dir = agentDir(target, grant.temporary);
  if (grant.instance && grant.instance === instance(dir)) return dir;
}

/** The watchdog name lock alone doesn't reserve its identity in the shared
 * temporary role namespace. Publish the claim under the same reservation
 * as spawnTemp. Recover only a proved, abandoned run of this watchdog. */
export async function claimRunDirectory(name: string, identity: string, absent = priorWorkerAbsent) {
  if (typeof identity !== 'string' || !ROLE_NAME_RE.test(identity)) throw conflict();
  const dir = agentDir(identity, true);
  const generation = randomUUID();
  await withCreationTransaction({ role: identity, identity }, async () => {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && !existsSync(ownerFile(name)))
      await requireInactiveSocket(dir);
    withOwnerLock(name, () => {
      if (!existsSync(dir) && existsSync(ownerFile(name))) {
        // Changing identity must not erase the only evidence for an older run.
        const owner = JSON.parse(readFileSync(ownerFile(name), 'utf8')) as RunOwner;
        if (typeof owner?.identity !== 'string' || !ROLE_NAME_RE.test(owner.identity)
            || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !ended(owner)
            || existsSync(agentDir(owner.identity, true))) throw conflict();
      }
      if (existsSync(dir)) {
        if (!lstatSync(ownerFile(name), { throwIfNoEntry: false })) recoverUnpublished(name, identity, absent);
        else {
          if (!ended(owned(name, identity))) throw conflict();
          rmSync(dir, { recursive: true });
        }
      }
      mkdirSync(tmpRoot(), { recursive: true });
      // No new run can be observed in the shared namespace before its marker.
      const staging = mkdtempSync(join(tmpRoot(), '.watchdog-'));
      try {
        writeFileSync(marker(staging), JSON.stringify([name, generation]), { mode: 0o600, flag: 'wx' });
        replaceFileAtomically(ownerFile(name), JSON.stringify({
          identity, generation, pid: process.pid, ...processIncarnation(process.pid),
        }));
        try { renameSync(staging, dir); }
        catch (error) {
          // No publication took place; do not make a transient failure look like a live owner.
          rmSync(ownerFile(name), { force: true });
          throw error;
        }
      } finally { rmSync(staging, { recursive: true, force: true }); }
    });
  }, { recoverAbandonedReservations: true });
  return {
    verify: () => owned(name, identity, generation),
    authorizeInspection: (roles: WatchManifestRole[]) => withOwnerLock(name, () => {
      const current = owned(name, identity, generation);
      if (current.pid !== process.pid || current.inspection) throw conflict();
      const inspection = roles.map(role => {
        const temporary = role.stateDir === agentDir(role.name, true);
        if (!ROLE_NAME_RE.test(role.name) || role.stateDir !== agentDir(role.name, temporary)) throw conflict();
        return { name: role.name, temporary, instance: instance(role.stateDir) };
      });
      replaceFileAtomically(ownerFile(name), JSON.stringify({ ...current, inspection }));
    }),
    cleanup: () => withOwnerLock(name, () => {
      const current = owned(name, identity, generation);
      if (current.pid !== process.pid && !ended(current)) throw conflict();
      rmSync(dir, { recursive: true });
      rmSync(ownerFile(name), { force: true });
    }),
  };
}

/** A child may outlive its scheduler. Transfer the claim before binding an
 * identity so a replacement scheduler preserves any still-running agent. */
export function bindRunDirectory(identity: string) {
  if (typeof identity !== 'string' || !ROLE_NAME_RE.test(identity)) throw conflict();
  const [name, generation] = JSON.parse(readFileSync(marker(agentDir(identity, true)), 'utf8'));
  if (typeof name !== 'string' || typeof generation !== 'string' || !generation) throw conflict();
  withOwnerLock(name, () => {
    const owner = owned(name, identity, generation);
    if (owner.pid !== process.ppid || ended(owner)) throw conflict();
    replaceFileAtomically(ownerFile(name), JSON.stringify({
      inspection: owner.inspection,
      identity, generation, pid: process.pid, ...processIncarnation(process.pid),
    }));
  });
}
