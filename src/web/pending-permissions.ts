import { FleetError } from '../application/errors.js';
import type { SessionSnapshot } from '../session/types.js';
import { findStatus, permissionStatusId } from '../statuses/status-store.js';

// The live control decides which requests still exist. A stored card alone
// cannot establish the target, generation or availability of an option.
export function pendingPermissions(id: string, cid: string, snapshot?: SessionSnapshot) {
  if (!snapshot?.generation || !snapshot.alive)
    throw new FleetError('offline', 'The session is offline.');
  const sessionGeneration = snapshot.generation;
  const pendingPermissionIds = snapshot.pendingPermissionIds ??
    (snapshot.pendingPermissionId ? [snapshot.pendingPermissionId] : []);
  const cards = pendingPermissionIds.flatMap(permissionId => {
    const row = findStatus(permissionStatusId(cid, sessionGeneration, permissionId));
    if (!row || row.state !== 'active' || row.kind !== 'permission' || row.author.role !== id ||
        row.author.identity_cid !== cid || row.permission?.session_generation !== sessionGeneration ||
        row.permission.permission_id !== permissionId) return [];
    return [row];
  });
  return {sessionGeneration, pendingPermissionIds, readiness:snapshot.readiness, alive:true, cards};
}
