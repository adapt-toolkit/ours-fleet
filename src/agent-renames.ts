/**
 * Durable record of permanent Agent ID renames made by an explicit migration (migrate-assistant).
 *
 * Sealed launch definitions (backlog task plans, launch snapshots, room launch evidence) are content-hashed and
 * stay byte-identical, so a member launched from one after a rename would still be told to contact the old Agent
 * ID. Materializing a member's role resolves its `coordinator` through this record instead, so prospective
 * launches reach the renamed Agent. Nothing routes the old ID anywhere else.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from './paths.js';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { ROLE_NAME_RE } from './config.js';

interface AgentRenames { version: 1; renames: Record<string, string> }
export const agentRenamesPath = () => join(stateRoot(), 'agent-renames.json');

function readRenames(): Record<string, string> {
  if (!existsSync(agentRenamesPath())) return {};
  const value = JSON.parse(readFileSync(agentRenamesPath(), 'utf8')) as AgentRenames;
  if (value?.version !== 1 || !value.renames || typeof value.renames !== 'object'
      || Object.entries(value.renames).some(([from, to]) => !ROLE_NAME_RE.test(from) || typeof to !== 'string' || !ROLE_NAME_RE.test(to)))
    throw new Error(`${agentRenamesPath()} is damaged`);
  return value.renames;
}

/** Record that permanent Agent `from` is now `to` (idempotent). */
export function recordAgentRename(from: string, to: string): void {
  const renames = readRenames();
  if (renames[from] === to) return;
  mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
  atomicPrivateWrite(agentRenamesPath(), { version: 1, renames: { ...renames, [from]: to } } satisfies AgentRenames);
}

/** The current ID of a permanent Agent named `id` by a sealed definition: `id` itself unless it was renamed. */
export function currentAgentId(id: string): string {
  const renames = readRenames();
  const seen = new Set<string>();
  let current = id;
  while (renames[current] !== undefined && !seen.has(current)) { seen.add(current); current = renames[current]; }
  return current;
}
