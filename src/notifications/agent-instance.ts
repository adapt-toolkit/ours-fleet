import { basename } from 'node:path';
import { agentDir } from '../paths.js';
import { memberKey, readMember } from '../supervisor/catalog.js';
import { readTempSupervisor } from '../temp-lifecycle.js';

/** The catalog's own rule for an incarnation. */
const ID = /^[a-f0-9-]{36}$/;
export const validAgentInstance = (id: unknown): id is string => typeof id === 'string' && ID.test(id);

/**
 * The unique ID of the agent that owns this state directory now: its catalog `incarnation`, created when the agent is
 * registered, kept by restarts, updates and a rename, and never reused after the agent is deleted. An unregistered
 * temporary agent (manual mode) has its launch ID instead. A directory that belongs to no agent has no ID; its name is
 * never used in place of one. An unreadable record throws, so it is not mistaken for an absent agent.
 */
export function agentInstance(roleDir: string): string | undefined {
  const name = basename(roleDir);
  if (roleDir === agentDir(name)) return readMember(memberKey(name, 'permanent'))?.incarnation;
  if (roleDir !== agentDir(name, true)) return undefined;
  const member = readMember(memberKey(name, 'task')) ?? readMember(memberKey(name, 'temporary'));
  if (member) return member.incarnation;
  const launch = readTempSupervisor(roleDir);
  return launch && launch.kind !== 'fleet-managed' && validAgentInstance(launch.launchId) ? launch.launchId : undefined;
}
