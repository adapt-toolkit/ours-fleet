import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROLE_NAME_RE } from '../config.js';
import { agentDir } from '../paths.js';
import { FleetError } from './errors.js';

export interface AgentContact { agent: string; name: string; cid: string }

/**
 * The Ours identity a managed agent's supervisor recorded for it (`.ours-bridge/descriptor.json` and `.identity`).
 * Read-only: exactly one permanent-or-temporary agent with that ID must exist and its metadata must agree. Nothing is
 * guessed from display names, and nothing here grants access to the agent's endpoint (socket and capability are not read).
 */
export function managedAgentContact(agent: string): AgentContact {
  if (!ROLE_NAME_RE.test(agent)) throw new FleetError('invalid_request', 'invalid agent name');
  const candidates = [false, true].map(temporary => agentDir(agent, temporary))
    .filter(dir => existsSync(join(dir, '.ours-bridge', 'descriptor.json')));
  if (candidates.length === 0) throw new FleetError('role_not_found', `agent '${agent}' has no recorded Ours identity on this host`);
  if (candidates.length > 1) throw new FleetError('conflict', `agent '${agent}' is ambiguous (both a permanent and a temporary agent)`);
  const dir = candidates[0];
  let descriptor: Record<string, unknown>, identity: string;
  try {
    descriptor = JSON.parse(readFileSync(join(dir, '.ours-bridge', 'descriptor.json'), 'utf8'));
    identity = readFileSync(join(dir, '.identity'), 'utf8').trim();
  } catch { throw new FleetError('capability_unavailable', `agent '${agent}' identity metadata cannot be read`); }
  if (!descriptor || descriptor.role !== agent || descriptor.identity !== identity || !identity
      || typeof descriptor.cid !== 'string' || !OURS_ADDRESS.test(descriptor.cid) || descriptor.cid.slice(0, descriptor.cid.lastIndexOf('@')) !== identity)
    throw new FleetError('capability_unavailable', `agent '${agent}' identity metadata is unavailable or mismatched`);
  return { agent, name: identity, cid: canonicalAddress(descriptor.cid) };
}
