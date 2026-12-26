import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newPersonalAgent } from './population.js';
import { agentDir, stateRoot, resolveConfigPath } from '../paths.js';
import { memberKey, readMember, type FleetMember } from '../supervisor/catalog.js';

type Selection = {
  mode: 'personal' | 'paused' | 'legacy';
  revision: string;
  afterWorker?: string;
  recoveryScope?: string;
};
export const agentProofPath = (member: FleetMember) =>
  join(stateRoot(), 'assistant-chat', 'agents', member.incarnation + '.json');
const policyPath = (member: FleetMember) => agentProofPath(member) + '.mode';
export function agentPolicy(member: FleetMember): Selection {
  const path = policyPath(member);
  if (!existsSync(path))
    return { mode: member.personalScope ? 'personal' : 'legacy', revision: 'initial' };
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (
    value.incarnation !== member.incarnation ||
    !['legacy', 'personal', 'paused'].includes(value.mode) ||
    typeof value.revision !== 'string' ||
    !value.revision ||
    (value.recoveryScope !== undefined && !/^ap_[0-9a-f-]{36}$/.test(value.recoveryScope)) ||
    (value.afterWorker !== undefined && typeof value.afterWorker !== 'string')
  )
    throw Error('Unable to confirm chat selection');
  return value;
}

// A cheap, synchronous policy check at each frame and at the HTTP response
// boundary. Never reopen the journal because the live proof was lost.
export function legacyRevision(roleId: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(roleId)) return 'unmanaged';
  try {
    const member = readMember(memberKey(roleId, 'permanent'));
    if (!member) return 'unmanaged';
    const policy = agentPolicy(member);
    if (
      member.retiring ||
      (member.chatEnrollmentUnknown === true && policy.revision === 'initial') ||
      policy.mode !== 'legacy'
    )
      return;
    return modeToken(member, policy.revision);
  } catch {
    return;
  }
}
export function modeToken(member: FleetMember, identity: string) {
  return createHash('sha256')
    .update(JSON.stringify([member.incarnation, identity]))
    .digest('hex');
}

// Offer publication guidance on fresh and resumed turns, including after a
// pause. Each actual publication still needs a verified live runtime.
export function supportsPersonalTools(id: string, dir: string) {
  try {
    if (id === 'Assistant' || !/^[A-Za-z0-9_-]{1,160}$/.test(id) || dir !== agentDir(id))
      return false;
    const member = readMember(memberKey(id, 'permanent'));
    if (!member || member.dir !== dir || member.retiring || member.taskOwner || member.launchId)
      return false;
    const selected = agentPolicy(member);
    return (
      selected.mode !== 'legacy' &&
      !!member.generation &&
      selected.afterWorker !== member.generation &&
      existsSync(agentProofPath(member))
    );
  } catch {
    return false;
  }
}

// applyRole writes the briefing before registerMember creates the worker and
// before its descriptor exists. Use the same enrollment decision, for text
// only. Runtime credentials and actual publication still require live proof.
export function personalBriefing(id: string, dir: string, config?: string) {
  if (id === 'Assistant' || dir !== agentDir(id)) return false;
  try {
    const member = readMember(memberKey(id, 'permanent'));
    if (!member) return newPersonalAgent(id, resolveConfigPath(dir, config));
    return (
      member.dir === dir &&
      !member.retiring &&
      !member.taskOwner &&
      !member.launchId &&
      agentPolicy(member).mode === 'personal'
    );
  } catch {
    return false;
  }
}
