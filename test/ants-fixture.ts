import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { collect } from '../src/ants/collect.js';
import { antsConfigPath, antsRoot, parseAntsConfig, type AntsConfig } from '../src/ants/config.js';
import { antInstances } from '../src/ants/instances.js';
import type { Launch } from '../src/ants/launch.js';
import { AntsManager } from '../src/ants/manager.js';
import { resolveAgentChat } from '../src/assistant-chat/agent-scope.js';
import { openChat } from '../src/assistant-chat/store.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { activateTask, createTask } from '../src/rooms-tasks/task-state.js';
import { registerMember } from '../src/supervisor/catalog.js';
import { turnResult } from '../src/session/types.js';

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const ALL = 'enabled: true\nbuilt_in: all\n';
export const configure = (text = ALL): AntsConfig => { mkdirSync(antsRoot(), { recursive: true }); writeFileSync(antsConfigPath(), text); return parseAntsConfig(text); };
export const named = (config: AntsConfig, name: string) => antInstances(config).find(ant => ant.name === name)!;
export const look = (name: string, now = Date.now(), config = configure(), over = {}) => collect(named(config, name), { now, config, ...over });
export const say = (agent: string, side: 'owner' | 'assistant', text: string) => {
  const store = openChat(stateRoot());
  try { return store.commit(resolveAgentChat(agent).binding!.scope, { key: randomUUID(), side, text } as never); } finally { store.close(); }
};

/** Writes what Fleet records of a session, the way its conversation store does. */
export function session(dir: string, usage = true) {
  const folder = join(dir, '.conversation'), path = join(folder, 'events-000001.jsonl');
  mkdirSync(folder, { recursive: true });
  let seq = 0;
  const event = (kind: string, at: number, payload: object, over: object = {}) =>
    appendFileSync(path, `${JSON.stringify({ schemaVersion: 1, roleId: 'x', eventId: `e${++seq}`, seq, at: new Date(at).toISOString(), kind, sessionGeneration: 'g', acpSessionId: 's', payload, ...over })}\n`);
  return {
    path, event,
    turn(at: number, over: { id?: string; source?: string; personal?: boolean; prompt?: string; said?: string; tools?: Array<{ command: string; failed?: string; output?: unknown; bytes?: number }>; used?: number[]; outcome?: string | null } = {}) {
      const id = over.id ?? randomUUID(), ids = { promptId: id, turnId: id };
      event('prompt.admitted', at, { queuedBehind: 0, ...(over.prompt ? { text: { type: 'text', text: over.prompt } } : { external: { digest: 'd', bytes: 9 } }) },
        { ...ids, source: over.source ?? 'fleet_monitor', ...(over.personal ? { personalChat: true } : {}) });
      event('prompt.started', at, {}, ids);
      for (const [index, tool] of (over.tools ?? []).entries()) {
        event('tool.upsert', at, { toolCallId: `t${index}`, snapshot: true, title: tool.command, status: 'pending', rawInput: { json: { command: tool.command }, bytes: 9 } }, { ...ids, toolCallId: `t${index}` });
        event('tool.upsert', at, { toolCallId: `t${index}`, snapshot: false, status: tool.failed ? 'failed' : 'completed', rawOutput: { json: tool.failed ?? tool.output ?? 'fine', bytes: tool.bytes ?? 9 } }, { ...ids, toolCallId: `t${index}` });
      }
      if (usage) for (const used of over.used ?? []) event('usage.updated', at, { used, size: 200_000 }, ids);
      if (over.said) event('message.chunk', at, { role: 'assistant', content: { type: 'text', text: over.said } }, { ...ids, messageId: 'm' });
      if (over.outcome !== null) event('turn.completed', at + 1000, { outcome: over.outcome ?? 'completed' }, ids);
      return id;
    },
  };
}
/** A running mission with one member, as the supervisor registers it. */
export async function missionWith(member: string, title = 'Ship the importer') {
  const task = createTask({ title, brief: 'Build it. Do not release it.', origin: { type: 'cli' } });
  activateTask(task.task_id);
  await registerMember({ name: member, kind: 'task', dir: agentDir(member, true), launchId: randomUUID(), taskOwner: { taskId: task.task_id, creationActionId: 'a' } as never });
  return task;
}
export const question = { kind: 'question', title: 'Which region?', body: 'EU or US?', interaction: { mode: 'text' } };
export const author = (role: string, taskId?: string) => ({ identityCid: resolveAgentChat(role).binding?.cid ?? `${'c'.repeat(32)}@${'a'.repeat(64)}`, role, ...(taskId ? { taskId } : {}) });

/** An agent that takes every hand-over at once. */
export function manager(role: string, clock: { now: number }, launch: Launch = async () => ({ status: 'ok', findings: [], usage: { fiveHour: 1, weekly: 1 } })) {
  const texts: string[] = [], busy = { on: false };
  const ants = new AntsManager(role, { async tryReminder(text: string, _origin: unknown, before: () => boolean, guard: () => boolean) {
    if (busy.on) return { state: 'busy' };
    if (!before() || !guard()) return { state: 'unavailable', error: 'declined', admitted: false };
    texts.push(text);
    const ids = [...text.matchAll(/^### (n-[0-9a-f]{8}) /gm)].map(match => match[1]);
    return { state: 'admitted', queued: { promptId: randomUUID(), queuedBehind: 0, completion: Promise.resolve(turnResult(true, 'completed', undefined, JSON.stringify({ notes: ids.map(id => ({ id, result: 'acted' })) }))) } };
  } } as never, { now: () => clock.now, log: line => { throw new Error(line); }, setTimer: () => 1, clearTimer: () => {}, launch });
  return { texts, busy, tick: async () => { await ants.tick(); await ants.idle(); await new Promise(resolve => setImmediate(resolve)); } };
}
export const ONLY = (name: string, more = '') => `enabled: true\nlimits: {pause_at: {five_hour: 70, weekly: 85}}\n${more}ants: {${name}: {}}\n`;
