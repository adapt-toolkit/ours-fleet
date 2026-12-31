import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLock } from '../atomic-file.js';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { stateRoot } from '../paths.js';
import { FleetError } from './errors.js';

export interface NativeRemovalTarget {
  harness: 'claude' | 'codex';
  nativeId: string;
  cid: string;
  generation?: string;
}

export type RemovalTarget = { roleId: string; name: string } & (
  | ({ origin?: 'native' } & NativeRemovalTarget)
  | { origin: 'ours'; harness: string; stopped: boolean }
);
type Receipt = RemovalTarget & {
  actionId: string;
  phase: 'requested' | 'failed' | 'finished' | 'hidden';
  failure?: string;
};
const directory = () => join(stateRoot(), 'session-removals');

function previousRemoval(file: string, roleId: string, actionId: string): Receipt | undefined {
  let row: Receipt;
  try {
    row = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new FleetError('backend_failure', 'Cannot read the session removal receipt.');
  }
  // Existing native receipts predate the origin discriminator.
  if (!row || row.actionId !== actionId || !['requested','failed','finished','hidden'].includes(row.phase) ||
      typeof row.name !== 'string' || typeof row.harness !== 'string' ||
      (row.origin === 'ours' ? typeof row.stopped !== 'boolean' :
        (row.origin !== undefined && row.origin !== 'native') ||
        !['claude','codex'].includes(row.harness) || typeof row.nativeId !== 'string' ||
        typeof row.cid !== 'string' || (row.generation !== undefined && typeof row.generation !== 'string'))) {
    throw new FleetError('backend_failure', 'Invalid session removal receipt.');
  }
  if (row.roleId !== roleId) throw new FleetError('idempotency_conflict','This request refers to another session.');
  return row;
}

/** Serialise admission, Finish, detach and hide on one ID. A lost response
 * never authorizes another Finish. Restore does not erase the old receipt. */
export async function continueRemoval<T>(roleId: string, actionId: string, guard: (() => void) | undefined,
  resolve: (previous?: RemovalTarget) => Promise<RemovalTarget | undefined>,
  finish: (target: RemovalTarget, observeOnly: boolean) => Promise<void>,
  hide: (target: RemovalTarget) => Promise<void>, completed: (target: RemovalTarget) => T) {
  guard?.();
  mkdirSync(directory(), {recursive:true, mode:0o700});
  const file = join(directory(), createHash('sha256').update(actionId).digest('hex') + '.json');
  return withFileLock(file + '.lock', async () => {
    guard?.();
    const previous = previousRemoval(file, roleId, actionId);
    const target = await resolve(previous);
    guard?.();
    if (!target) return;
    const record: Receipt = previous ?? {...target, actionId, phase:'requested'};
    if (record.phase === 'hidden') return completed(record);
    if (record.phase === 'failed') {
      throw new FleetError('backend_failure', record.failure ?? 'Finish was refused.', {details:{finish:'failed'}});
    }
    if (!previous) atomicPrivateWrite(file, record);
    if (record.phase === 'requested') {
      try {
        if (record.origin !== 'ours' || !record.stopped) await finish(record, !!previous);
      } catch (error) {
        if (error instanceof FleetError && error.details?.finish === 'failed') {
          atomicPrivateWrite(file, {...record, phase:'failed', failure:error.message});
        }
        throw error;
      }
      record.phase = 'finished';
      atomicPrivateWrite(file, record);
    }
    guard?.();
    await hide(record);
    atomicPrivateWrite(file, {...record, phase:'hidden'});
    return completed(record);
  });
}
