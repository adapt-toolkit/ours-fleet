import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { stateRoot } from '../paths.js';
import { atomicPrivateWrite, binderKey } from './state.js';

/**
 * The Ours address Fleet saved for an agent when it was created. This record, and never the agent's
 * current name, says which Ours agent belongs to a Fleet agent, so renaming the agent changes nothing
 * here. `name` is the Fleet agent ID.
 */
interface SavedIdentity { daemon: string; name: string; cid: string }
const savedPath = (dir: string) => join(dir, 'identity-pin.json');

/** Read the record of one runtime directory. A damaged one, or an address without an agent ID, is refused. */
export function readSavedAddress(dir: string, daemon: string, agent: string): string | undefined {
  const path = savedPath(dir);
  if (!existsSync(path)) return undefined;
  const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<SavedIdentity>;
  if (saved.daemon !== daemon || saved.name !== agent || typeof saved.cid !== 'string') throw Error('INVALID_IDENTITY_PIN');
  if (!OURS_ADDRESS.test(saved.cid))
    throw Error(`INVALID_IDENTITY_PIN: the address saved for Agent '${agent}' was made by an earlier Ours version and no longer works`);
  return canonicalAddress(saved.cid);
}

export function saveAddress(dir: string, daemon: string, agent: string, address: string): void {
  atomicPrivateWrite(savedPath(dir), { daemon, name: agent, cid: canonicalAddress(address) } satisfies SavedIdentity);
}

/** The address saved for a Fleet agent on one daemon, if it has been created there. */
export function savedAgentAddress(daemon: string, agent: string): string | undefined {
  return readSavedAddress(join(stateRoot(), 'private-ours', binderKey(daemon, agent)), daemon, agent);
}
