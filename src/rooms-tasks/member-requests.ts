import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLock } from '../atomic-file.js';
import { FleetError } from '../application/errors.js';
import { stateRoot } from '../paths.js';

/** Where a mission's membership requests keep their receipts. Attach and detach share one store. */
type Store = 'addition' | 'removal' | 'association';
const receipts: Record<Store, (taskId: string, requestId: string) => string> = {
  addition: (taskId, requestId) => join(stateRoot(), 'member-additions', taskId, requestId + '.json'),
  removal: (taskId, requestId) => join(stateRoot(), 'member-removals', taskId, requestId + '.json'),
  association: (_taskId, requestId) => join(stateRoot(), 'session-associations', 'receipts', requestId + '.json'),
};
export const memberReceiptPath = (store: Store, taskId: string, requestId: string) => receipts[store](taskId, requestId);

/**
 * One request ID names one membership operation. Every store publishes its receipt inside this
 * lock, after checking the others, so two concurrent requests can never both claim an ID.
 * Callers have already validated both IDs.
 */
export function reserveMemberRequest<T>(store: Store, taskId: string, requestId: string, accept: () => T | Promise<T>): Promise<T> {
  return withFileLock(join(stateRoot(), 'member-requests', requestId + '.lock'), () => {
    for (const other of Object.keys(receipts) as Store[])
      if (other !== store && existsSync(receipts[other](taskId, requestId)))
        throw new FleetError('idempotency_conflict', 'Request ID was already used for a different operation');
    return accept();
  });
}
