import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setupName } from '../assistant-chat/setup-name.js';
import { OURS_ADDRESS } from '../ours-address.js';
import { agentDir } from '../paths.js';

// Read by briefings, notices and producers at every level: it must not pull in the host or the runtime.
export const descriptorPath = (role: string) => join(agentDir(role), '.ours-bridge', 'descriptor.json');
export function descriptor(role: string): Record<string, unknown> | undefined {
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
 * What the Owner calls the personal agent, for text a person reads. `Assistant` is only its role ID and is never shown
 * in place of a name: before one is chosen the words are neutral.
 */
export function ownAgentName(unnamed = 'your agent'): string {
  return chosenAgentName('Assistant') ?? unnamed;
}
/** A persistent agent's name; for the personal agent also the one chosen at setup, before its first start. */
export function chosenAgentName(role: string): string | undefined {
  return currentAgentName(role) ?? (role === 'Assistant' ? setupName() : undefined);
}

/** An agent as a person knows it. Its role ID stands in only for agents that have no other name; the personal agent's never does. */
export function shownAgentName(role: string, unnamed = 'your agent'): string {
  return chosenAgentName(role) ?? (role === 'Assistant' ? unnamed : role);
}
