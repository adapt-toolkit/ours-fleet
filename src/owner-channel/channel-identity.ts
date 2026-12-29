import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { OURS_ADDRESS } from '../ours-address.js';

/**
 * The Ours address of the agent an owner channel speaks as, saved when it is first bound. `name` is the
 * configured `owner_channel.identity`: another configured name selects another agent.
 */
interface ChannelIdentity { name: string; address: string }
const channelIdentityPath = (stateDir: string) => join(stateDir, '.owner-channel-identity.json');

export function readChannelAddress(stateDir: string, name: string): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(channelIdentityPath(stateDir), 'utf8')) as Partial<ChannelIdentity>;
    return saved.name === name && typeof saved.address === 'string' && OURS_ADDRESS.test(saved.address) ? saved.address : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function saveChannelAddress(stateDir: string, name: string, address: string): void {
  if (readChannelAddress(stateDir, name) === address) return;
  atomicPrivateWrite(channelIdentityPath(stateDir), { name, address } satisfies ChannelIdentity);
}
