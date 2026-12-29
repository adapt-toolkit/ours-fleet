import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attachOursClient, type OursClient } from '@ours.network/sdk';
import { replaceFileAtomically } from '../atomic-file.js';
import { readClientProfile } from '../client-profile.js';
import { agentIdOf, canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { agentDir } from '../paths.js';
import { managedMemberEnvironment, memberKey, readMember } from '../supervisor/catalog.js';
import { FleetError } from './errors.js';
import { publishFleetResourceCommit } from './resource-observer.js';

type NameClient = Pick<OursClient, 'listIdentities' | 'renameAgent'>;
/** Host access to the agent names of one Ours daemon. It never binds an agent. */
export type NameAccess = <T>(member: ReturnType<typeof readMember>, work: (client: NameClient) => Promise<T>) => Promise<T>;
const daemon: NameAccess = async (member, work) => {
  const profile = readClientProfile(member ? managedMemberEnvironment(member) : process.env);
  if (!profile) throw new FleetError('capability_unavailable', 'Ours is not connected on this computer');
  const client = await attachOursClient({
    endpoint: profile.endpoint, expectedInstanceId: profile.expectedInstanceId, credentialPath: profile.credentialPath,
    sessionMode: 'external', leaseToken: randomUUID(), requiredCapabilities: ['external-sessions-v1'], env: {},
  });
  try { return await work(client); }
  finally { try { await client.releaseLease(); } finally { await client.close(); } }
};

/** What Ours accepts as an agent name. Any language is fine; the agent ID, not the name, identifies the agent. */
export function agentName(value: unknown): string {
  const name = typeof value === 'string' ? value.normalize('NFC').trim() : '';
  if (!name) throw new FleetError('invalid_request', 'Enter a name');
  if ([...name].length > 64) throw new FleetError('invalid_request', 'Use a name of up to 64 characters');
  if (/[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) || name === '.' || name === '..')
    throw new FleetError('invalid_request', 'This name contains characters that cannot be used');
  return name;
}
const taken = (name: string) => new FleetError('conflict', `Another agent on this computer is already called “${name}”. Choose a different name.`);

const descriptorPath = (role: string) => join(agentDir(role), '.ours-bridge', 'descriptor.json');
function descriptor(role: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(descriptorPath(role), 'utf8'));
    return value?.role === role && typeof value.cid === 'string' && OURS_ADDRESS.test(value.cid) ? value : undefined;
  } catch { return undefined; }
}
/** The current name of a persistent agent. Its role ID never changes with it. */
export function currentAgentName(role: string): string | undefined {
  const name = descriptor(role)?.name;
  return typeof name === 'string' && name ? name : undefined;
}

/**
 * Rename one persistent agent. Only its label changes: the agent ID keeps its role, address, personal chat,
 * schedules, sessions and channels. Nothing restarts, and no contact is told.
 */
export async function renamePersistentAgent(role: string, value: unknown, guard: () => void = () => {}, access = daemon) {
  const name = agentName(value);
  const member = readMember(memberKey(role, 'permanent'));
  if (!member || member.retiring || member.taskOwner || member.launchId || member.dir !== agentDir(role))
    throw new FleetError('role_not_found', 'Only a persistent agent can be renamed');
  const address = descriptor(role)?.cid;
  if (typeof address !== 'string')
    throw new FleetError('conflict', 'Start this agent once before renaming it');
  const id = agentIdOf(address)!;
  guard();
  const renamed = await access(member, async client => {
    guard();
    try { return await client.renameAgent({ id, newName: name }); }
    catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'NAME_TAKEN') throw taken(name);
      if (code === 'NAME_INVALID') throw new FleetError('invalid_request', 'This name cannot be used');
      throw error;
    }
  });
  // Keep the running agent's record in step. A restart in between reads the name from the daemon itself.
  const current = descriptor(role);
  if (current && canonicalAddress(String(current.cid)) === canonicalAddress(address)) {
    replaceFileAtomically(descriptorPath(role), JSON.stringify({ ...current, name: renamed.name }), 0o600, {}, { durable: true });
    publishFleetResourceCommit(descriptorPath(role));
  }
  return { roleId: role, agentId: renamed.id, name: renamed.name };
}

/** Before first setup: whether the Assistant's first name is free. An unreachable daemon is reported by the start itself. */
export async function checkNewAgentName(value: unknown, access = daemon): Promise<string> {
  const name = agentName(value);
  if (name === 'Assistant') return name;
  let names: string[];
  try { names = (await access(undefined, client => client.listIdentities())).filter(row => row.principal === 'default').map(row => row.name); }
  catch { return name; }
  if (names.includes(name)) throw taken(name);
  return name;
}
