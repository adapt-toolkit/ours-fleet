import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { agentProofPath } from './agent-policy.js';
import type { FleetMember } from '../supervisor/catalog.js';
import { verifiedFleetCaller } from '../fleet-caller.js';
import { FleetError } from '../application/errors.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';

type Owner = { member: FleetMember; owner: { instance: string; cid: string } };
function key({ member, owner }: Owner) {
  return createHash('sha256')
    .update(JSON.stringify([member.incarnation, owner.instance, owner.cid]))
    .digest('hex');
}
function normalized(raw: unknown) {
  if (
    typeof raw !== 'string' ||
    raw.length > 256 ||
    /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(raw) ||
    /\p{Cf}/u.test(raw.replaceAll('\u200d', ''))
  )
    throw new FleetError('invalid_request', 'Use a single line without control characters.');
  const value = raw.trim().normalize('NFC');
  if ([...value].length > 40 || (value && !/[^\p{M}\p{Z}\p{Cf}]/u.test(value)))
    throw new FleetError('invalid_request', 'Use a visible name of up to 40 characters.');
  return value;
}
type Entry = { instance: string; revision: string; name: string };
export function displayName(owner: Owner): Entry {
  const instance = key(owner);
  const path = agentProofPath(owner.member) + '.display';
  const initial = { instance, revision: 'initial', name: '' };
  if (!existsSync(path)) return initial;
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 4096 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw Error('Display name unavailable');
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (data.instance !== instance) return initial;
  if (!data.revision || typeof data.revision !== 'string') throw Error('Display name unavailable');
  return { instance, revision: data.revision, name: normalized(data.name) };
}
export function changeDisplayName(current: () => Owner, input: Partial<Entry>) {
  if (verifiedFleetCaller())
    throw new FleetError('forbidden', 'Only the workspace owner can set this name.');
  const name = normalized(input?.name);
  const path = agentProofPath(current().member) + '.display';
  return withSynchronousFileLock(path + '.lock', () => {
    const owner = current(),
      old = displayName(owner);
    if (
      old.instance !== input.instance ||
      path !== agentProofPath(owner.member) + '.display' ||
      !input.revision ||
      (old.revision !== input.revision && old.name !== name)
    )
      throw new FleetError('stale_state', 'The name changed. Reload the profile.');
    if (old.name === name) return old;
    const next = { instance: old.instance, revision: randomUUID(), name };
    replaceFileAtomically(path, JSON.stringify(next), 0o600, {}, { durable: true });
    publishFleetResourceCommit(path);
    return next;
  });
}
