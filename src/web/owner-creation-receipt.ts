import type { Admission, Outcome } from '../application/owner-operations.js';
import type { CreationAction } from '../application/role-creation-service.js';
import { readProvenance } from '../creation.js';
import { agentDir } from '../paths.js';
import { currentPermission } from '../permission-status.js';
import { memberKey, readMember } from '../supervisor/catalog.js';
import { boundOwner } from './owner-agents.js';
import type { WebServices } from './server.js';

// Receipt lookup has already verified the creator's workspace and identity.
// A recycled role name must never turn an old receipt into a session lookup.
export async function creationReceipt(
  services: WebServices, admission: Admission, stored: Outcome, creation: CreationAction,
): Promise<Outcome> {
  const { roleId, lifetime, state, actionId } = creation;
  const result = { ...stored, state, ...(creation.error ? { code: creation.error.code } : {}) };
  if (stored.roleId !== roleId || stored.actionId !== actionId || !boundOwner(admission))
    return { state: 'unknown' };
  const dir = agentDir(roleId, lifetime === 'temporary');
  const registration = () => {
    const provenance = readProvenance(dir);
    if (provenance?.creationActionId !== actionId || provenance.role !== roleId ||
        provenance.lifetime !== lifetime) return;
    const member = readMember(memberKey(roleId, lifetime));
    return member?.dir === dir && !member.retiring ? member : undefined;
  };
  const before = registration();
  if (!before) return { ...result, registered: false };
  const registered = { ...result, registered: true };
  if (before.desired !== 'running' || !before.generation) return { ...registered, running: false };
  const snapshot = await services.session(roleId).then(control => control.snapshot()).catch(() => undefined);
  const after = registration();
  if (!boundOwner(admission)) return { state: 'unknown' };
  if (before.incarnation !== after?.incarnation ||
      before.generation !== after.generation || after.desired !== 'running')
    return { ...result, observation: 'unconfirmed' };
  if (!snapshot) return { ...registered, observation: 'unconfirmed' };
  if (!snapshot.alive) return { ...registered, running: false };
  const permission = currentPermission(snapshot);
  return {
    ...registered, running: true, readiness: snapshot.readiness,
    harness: snapshot.runningHarness, model: snapshot.runtimeModel?.value,
    launchModel: snapshot.launchModel, effort: snapshot.reasoningEffort?.value,
    permission: permission?.nativeMode, permissionConfirmed: permission?.confirmed,
  };
}
