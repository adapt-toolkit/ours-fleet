import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { ROLE_NAME_RE } from '../config.js';
import { withCreationTransaction } from '../creation.js';
import { agentDir, tmpRoot } from '../paths.js';
import { incarnationEnded, processIncarnation, type ProcessIncarnation } from '../process-incarnation.js';
import { isDurableSession, TEMP_SUPERVISOR_FILE } from '../temp-lifecycle.js';
import { watchdogDir } from './store.js';

interface RunOwner extends ProcessIncarnation {
  pid: number;
  identity: string;
  generation: string;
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

function ended(owner: RunOwner) {
  try { process.kill(owner.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return incarnationEnded(owner.pid, owner);
}

/** The watchdog name lock alone doesn't reserve its identity in the shared
 * temporary role namespace. Publish the claim under the same reservation
 * as spawnTemp. Recover only a proved, abandoned run of this watchdog. */
export async function claimRunDirectory(name: string, identity: string) {
  if (typeof identity !== 'string' || !ROLE_NAME_RE.test(identity)) throw conflict();
  const dir = agentDir(identity, true);
  const generation = randomUUID();
  await withCreationTransaction({ role: identity, identity }, async () => withOwnerLock(name, () => {
    if (!existsSync(dir) && existsSync(ownerFile(name))) {
      // Changing identity must not erase the only evidence for an older run.
      const owner = JSON.parse(readFileSync(ownerFile(name), 'utf8')) as RunOwner;
      if (typeof owner?.identity !== 'string' || !ROLE_NAME_RE.test(owner.identity)
          || existsSync(agentDir(owner.identity, true))) throw conflict();
    }
    if (existsSync(dir)) {
      if (!ended(owned(name, identity))) throw conflict();
      rmSync(dir, { recursive: true });
    }
    mkdirSync(tmpRoot(), { recursive: true });
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(marker(dir), JSON.stringify([name, generation]), { mode: 0o600, flag: 'wx' });
    replaceFileAtomically(ownerFile(name), JSON.stringify({
      identity, generation, pid: process.pid, ...processIncarnation(process.pid),
    }));
  }));
  return {
    verify: () => owned(name, identity, generation),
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
      identity, generation, pid: process.pid, ...processIncarnation(process.pid),
    }));
  });
}
