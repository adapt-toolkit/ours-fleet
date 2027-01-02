import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentDir } from '../paths.js';
import { tasksDir } from '../rooms-tasks/task-state.js';
import { TASK_TERMINAL_STATES, type TaskRecord } from '../rooms-tasks/types.js';
import { listMemberKeys, memberKey, readMember } from '../supervisor/catalog.js';
import { antScope, ITSELF, type AntDefinition, type AntsConfig } from './config.js';

/**
 * Turns the entries of the file into the ants that exist right now: one for
 * each agent and each open mission. Every runner asks this on every tick, so
 * it only looks at what reports to its own agent, takes no locks, and reads a
 * mission again only when its file changed.
 */
export interface Mission {
  id: string;
  /** What people call it: the mission key, or the task id when it has none. */
  label: string;
  title: string;
  state: TaskRecord['state'];
  createdAt: string;
  endedAt?: string;
  lastChange: string;
  blocked?: { reason: string; at: string };
  review?: { at: string; revision: number };
}

const summary = (task: TaskRecord): Mission => ({
  id: task.task_id, label: task.key ?? task.task_id, title: task.title, state: task.state, createdAt: task.created_at,
  ...(task.ended_at ? { endedAt: task.ended_at } : {}),
  lastChange: [task.created_at, task.started_at, task.ended_at, task.blocked?.at, task.progress?.at(-1)?.at, task.review?.updated_at]
    .filter((at): at is string => !!at).sort().at(-1)!,
  ...(task.blocked ? { blocked: { reason: task.blocked.reason, at: task.blocked.at } } : {}),
  ...(task.review ? { review: { at: task.review.updated_at, revision: task.review.revision ?? 1 } } : {}),
});

let index: { dir: string; stamp: string; files: Map<string, { stamp: string; mission?: Mission }> } | undefined;
/** Task files are replaced atomically, so each change also changes the folder. */
export function missions(): Mission[] {
  const dir = tasksDir();
  let stamp: string;
  try { const stat = statSync(dir); stamp = `${stat.ino}:${stat.mtimeMs}`; } catch { index = undefined; return []; }
  // A change within the clock's own step could leave the time as it was, so a fresh one is not trusted.
  const settled = Date.now() - statSync(dir).mtimeMs > 2_000;
  if (!index || index.dir !== dir || index.stamp !== stamp) {
    const before = index?.dir === dir ? index.files : undefined, files: NonNullable<typeof index>['files'] = new Map();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const stat = statSync(join(dir, name)), own = `${stat.ino}:${stat.size}:${stat.mtimeMs}`, known = before?.get(name);
        if (known?.stamp === own) { files.set(name, known); continue; }
        const task = JSON.parse(readFileSync(join(dir, name), 'utf8')) as TaskRecord;
        files.set(name, { stamp: own, ...(task.task_id && task.deletion?.status !== 'pending' ? { mission: summary(task) } : {}) });
      } catch { /* being replaced, or damaged: others still count */ }
    }
    index = { dir, stamp: settled ? stamp : '', files };
  }
  return [...index.files.values()].flatMap(file => file.mission ? [file.mission] : [])
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
export const isOpen = (mission: Mission) => mission.state !== 'backlog' && !TASK_TERMINAL_STATES.includes(mission.state);

/** Names of the configured permanent agents that have been started at least once. */
export function agents(): string[] {
  return listMemberKeys().filter(key => key.startsWith('permanent-')).map(key => key.slice('permanent-'.length)).sort();
}
/** Members of a mission that still have a session folder on this host. */
export function missionMembers(taskId: string): Array<{ name: string; dir: string; desired: string }> {
  return listMemberKeys().filter(key => key.startsWith('task-')).sort().flatMap(key => {
    // One damaged record must not hide everybody else.
    try {
      const member = readMember(key);
      return member?.taskOwner?.taskId === taskId && !member.retiring ? [{ name: member.name, dir: agentDir(member.name, true), desired: member.desired }] : [];
    } catch { return []; }
  });
}
/** Changes when an agent is deleted and made again under the same name: notes for the earlier one are not for it. */
export function incarnation(role: string): string | undefined {
  try { return readMember(memberKey(role, 'permanent'))?.incarnation; } catch { return undefined; }
}

const one = (ant: AntDefinition, subject: string, label = subject): AntDefinition =>
  ({ ...ant, name: `${ant.name}:${label}`, subject, recipient: ant.recipient === ITSELF ? subject : ant.recipient });
function expand(ant: AntDefinition, role?: string): AntDefinition[] {
  const scope = antScope(ant.kind);
  // An agent's own ants need no list of agents: it only hosts the one that looks at itself.
  if (scope === 'agent' && ant.recipient === ITSELF && role !== undefined) return [one(ant, role)];
  if (role !== undefined && ant.recipient !== role) return [];
  if (scope === 'agent') return agents().map(name => one(ant, name));
  if (scope === 'mission') return missions().filter(isOpen).map(mission => one(ant, mission.id, mission.label));
  return [ant];
}
/** Every ant that exists now; with `role`, only those that report to this agent. */
export const antInstances = (config: AntsConfig, role?: string): AntDefinition[] => config.ants.flatMap(ant => expand(ant, role));
/** The enabled ant of that name that still exists and reports to this agent. */
export const activeInstance = (config: AntsConfig, name: string, role: string): AntDefinition | undefined => {
  const entry = name.split(':')[0]!;
  return config.ants.filter(ant => ant.name === entry && ant.enabled).flatMap(ant => expand(ant, role)).find(ant => ant.name === name);
};
