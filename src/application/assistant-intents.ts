import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { activePrompts, fenced, type ChatBinding } from '../assistant-chat/binding.js';
import { digest, openChat } from '../assistant-chat/store.js';
import { stateRoot } from '../paths.js';
import { withTaskListsLock } from '../rooms-tasks/task-lists.js';
import { createTask, getTask, updateTaskContribution } from '../rooms-tasks/task-state.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';

interface Draft {
  title: string;
  brief: string;
}
interface Slot extends Draft {
  key: string;
  taskId?: string;
  version: number;
  current: string;
}
interface Intent {
  original: string;
  slots: Slot[];
  confirmedBy?: string;
}
interface Edit {
  taskId: string;
  before: string;
  after: string;
  expected: number;
  done: boolean;
}
interface Journal {
  requests: Record<string, Intent>;
  answers: Record<string, string>;
  edits: Record<string, Edit>;
}
const fail = (): never => {
  throw Error('intent_conflict');
};
const valid = (s: string) => /^ap1_[a-f0-9]{32}$/.test(s);
const preview = ({ taskId, version }: Slot) => ({ taskId: taskId!, version });
function sourcesFor(binding: ChatBinding) {
  const current = new Set(activePrompts(binding.runtime));
  if (!current.size) return [];
  const chat = openChat(stateRoot());
  try {
    const query = chat.db.prepare(
      "SELECT id FROM entries WHERE scope=? AND side='owner' AND promptId=? AND delivery IN ('working','accepted') ORDER BY seq",
    );
    return [...current]
      .flatMap((id) => query.all(binding.scope, id).map((row) => String(row.id)))
      .filter(valid);
  } finally {
    chat.close();
  }
}
/** Owner chat is the only supported source. No network route or message text can stand in for delivery evidence. */
export class AssistantIntents {
  constructor(
    private readonly binding: ChatBinding,
    private readonly persist: typeof createTask = createTask,
  ) {}
  sources() {
    return fenced(this.binding, () => sourcesFor(this.binding));
  }
  private mutate<T>(id: string, work: (journal: Journal, save: () => void, scope: string) => T) {
    return fenced(this.binding, () => {
      if (!valid(id) || !sourcesFor(this.binding).includes(id)) throw Error('forbidden');
      const devices = new WorkspaceDeviceStore();
      const scope = digest(['personal', devices.workspaceId, this.binding.scope, this.binding.cid]);
      devices.close();
      const path = join(stateRoot(), 'assistant-chat', 'intents', scope + '.json');
      return withSynchronousFileLock(path + '.lock', () => {
        let journal: Journal;
        try {
          journal = JSON.parse(readFileSync(path, 'utf8'));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          journal = { requests: {}, answers: {}, edits: {} };
        }
        const save = () =>
          replaceFileAtomically(path, JSON.stringify(journal) + '\n', 0o600, {}, { durable: true });
        return work(journal, save, scope);
      });
    });
  }
  reserve(id: string) {
    return this.mutate(id, (j, save) => {
      if (j.edits[id] || j.answers[id]) return fail();
      j.requests[id] ??= { original: id, slots: [] };
      save();
      return { original: id };
    });
  }
  async create(id: string, drafts: Draft[], original?: string) {
    if (
      !Array.isArray(drafts) ||
      !drafts.length ||
      drafts.some(
        (d) =>
          typeof d?.title !== 'string' ||
          !d.title.trim() ||
          typeof d.brief !== 'string' ||
          !d.brief.trim(),
      )
    )
      return fail();
    const input = drafts.map(({ title, brief }) => ({ title, brief }));
    return withTaskListsLock(() =>
      this.mutate(id, (j, save, scope) => {
        const source = original ?? j.answers[id] ?? id;
        if (!valid(source) || j.edits[id] || (j.answers[id] && j.answers[id] !== source))
          return fail();
        if (source !== id) {
          if (
            j.requests[id] ||
            !j.requests[source] ||
            (j.requests[source].confirmedBy && j.requests[source].confirmedBy !== id)
          )
            return fail();
          j.answers[id] = source;
        }
        const intent = (j.requests[source] ??= { original: source, slots: [] });
        if (!intent.slots.length) {
          intent.confirmedBy = id;
          intent.slots = input.map((draft, i) => ({
            ...draft,
            key: 'assistant-' + digest([scope, source, i]),
            version: 1,
            current: draft.brief,
          }));
          save();
        }
        if (intent.slots.length !== input.length) return fail();
        for (const slot of intent.slots) {
          if (!slot.taskId) {
            const task = this.persist({
              title: slot.title,
              brief: slot.brief,
              origin: { type: 'web' },
              start: false,
              idempotency_key: slot.key,
            });
            if (task.idempotency_key !== slot.key) return fail();
            slot.taskId = task.task_id;
            save();
          } else if (getTask(slot.taskId).idempotency_key !== slot.key) return fail();
        }
        return intent.slots.map(preview);
      }),
    );
  }
  edit(id: string, taskId: string, expected: number, brief: string) {
    return this.mutate(id, (j, save) => {
      if (j.requests[id] || j.answers[id] || typeof brief !== 'string' || !brief.trim())
        return fail();
      const slot = Object.values(j.requests)
        .flatMap((r) => r.slots)
        .find((s) => s.taskId === taskId);
      if (!slot || !slot.taskId) return fail();
      let change = j.edits[id];
      if (change) {
        if (change.taskId !== taskId || change.expected !== expected || change.after !== brief)
          return fail();
        if (change.done) return { taskId, version: expected + 1 };
      }
      if (slot.version !== expected) return fail();
      updateTaskContribution(taskId, (task) => {
        if (task.state !== 'backlog' || task.room_id || task.idempotency_key !== slot.key)
          return fail();
        if (task.brief !== slot.current && !(change && task.brief === change.after)) return fail();
        if (!change) {
          change = j.edits[id] = {
            taskId,
            expected,
            before: slot.current,
            after: brief,
            done: false,
          };
          save();
        }
        task.brief = brief;
        return { value: undefined, changed: true };
      });
      slot.version++;
      slot.current = brief;
      change.done = true;
      save();
      return preview(slot);
    });
  }
}
