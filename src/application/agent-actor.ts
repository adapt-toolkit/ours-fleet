import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ManagedRuntime } from '../assistant-chat/binding.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { agentDir } from '../paths.js';

interface Identity {
  role: string;
  temporary: boolean;
  cid: string;
  generation: number;
}

// The role directory is derived from this workspace. The ticket consumer
// receives only public identity fields, never the bridge capability.
function current(identity: Identity, capability?: string) {
  const { role, temporary, cid, generation } = identity;
  if (!role || role === '.' || role === '..' || /[\\/\0]/.test(role) ||
      !OURS_ADDRESS.test(cid) || !Number.isSafeInteger(generation) || generation < 1) return false;
  try {
    const file = join(agentDir(role, temporary), '.ours-bridge', 'descriptor.json');
    const descriptor = JSON.parse(readFileSync(file, 'utf8'));
    return descriptor.role === role && descriptor.generation === generation &&
      canonicalAddress(descriptor.cid) === canonicalAddress(cid) &&
      !!descriptor.capability && (capability === undefined || descriptor.capability === capability);
  } catch { return false; }
}

export function validManagedActor(identity: Identity): boolean {
  return current(identity);
}

/** For the host side of an authenticated MCP connection, never tool arguments. */
export function agentActor(runtime: ManagedRuntime) {
  const { role, dir, cid, generation, capability } = runtime;
  const temporary = dir === agentDir(role, true);
  if (!capability || dir !== agentDir(role, temporary) ||
      !current({ role, temporary, cid, generation }, capability)) throw Error('forbidden');
  return { kind: 'agent', surface: 'mcp', role, cid: canonicalAddress(cid), generation } as const;
}
