import type { TelegramDelivery } from './telegram-deliveries.js';
import { agentActor } from './agent-actor.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { compileTeam, type TeamInput } from './team-plan.js';
import { layoutDefinitionHash } from '../rooms-tasks/layout-config.js';
import { appendTaskProgress } from '../rooms-tasks/task-review.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock, withFileLock } from '../atomic-file.js';
import { activePrompts, chatConfig, fenced, type ChatBinding, type ManagedRuntime } from '../assistant-chat/binding.js';
import { digest, openChat } from '../assistant-chat/store.js';
import { agentDir, stateRoot } from '../paths.js';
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
  followups?: Record<
    string,
    {
      kind: 'clarify' | 'continue';
      taskId: string;
      text?: string;
      seal?: string;
      adoptedFrom?: number;
    }
  >;
  requests: Record<string, Intent>;
  answers: Record<string, string>;
  edits: Record<string, Edit>;
}
const fail = (reason = 'conflict'): never => {
  throw Error('intent_' + reason);
};
const validSource = (s: string) => /^(?:ap1_[a-f0-9]{32}|tg1_[a-f0-9]{64})$/.test(s);
const valid = (s: string) => validSource(s) || /^op1_[a-f0-9]{64}$/.test(s);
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
      .filter(validSource);
  } finally {
    chat.close();
  }
}
// Chat delivery receipts remain available to private Owner tools. Mission
// operations use the admitted supervisor identity, even outside a chat turn.
export class AssistantIntents {
  private readonly runtime: ManagedRuntime;
  private readonly binding?: ChatBinding;
  constructor(
    host: ChatBinding | ManagedRuntime,
    private readonly persist: typeof createTask = createTask,
    private readonly telegram?: TelegramDelivery,
  ) {
    if ('runtime' in host) {
      this.binding = host;
      this.runtime = host.runtime;
    } else this.runtime = host;
  }

  sources() {
    const b = this.binding;
    return b ? fenced(b, () => sourcesFor(b)) : [];
  }

  private scope() {
    const { role, cid } = agentActor(this.runtime);
    const devices = new WorkspaceDeviceStore();
    const temporary = this.runtime.dir === agentDir(role, true);
    try { return digest(['agent', devices.workspaceId, role, temporary, cid]); }
    finally { devices.close(); }
  }

  // Persist the operation and exact payload before entering any external work.
  // A retry can recover a saved result or resume the same journalled task and
  // layout operation after a crash. Session generation is checked, never keyed.
  async operation(action: string, requestId: string, payload: unknown,
    run: (id: string, check: () => void) => Promise<unknown>, source?: string) {
    const scope = this.scope();
    const id = 'op1_' + digest([scope, action, requestId]);
    const path = join(stateRoot(), 'mission-operations', 'receipts', id + '.json');
    const fingerprint = digest(payload);
    const check = () => { if (this.scope() !== scope) throw Error('forbidden'); };
    return withFileLock(path + '.lock', async () => {
      check();
      let sourceDigest = source ? digest(source) : undefined;
      const save = (data: object) => replaceFileAtomically(
        path, JSON.stringify({ ...data, sourceDigest }) + '\n', 0o600, {}, { durable: true },
      );
      if (existsSync(path)) {
        const previous = JSON.parse(readFileSync(path, 'utf8'));
        if (previous.fingerprint !== fingerprint) return fail();
        sourceDigest = previous.sourceDigest;
        if (Object.hasOwn(previous, 'result')) return previous.result;
      } else save({ fingerprint });
      const result = await run(id, check);
      save({ fingerprint, result });
      check();
      return result;
    });
  }

  private journalPath(scope: string, taskId?: string) {
    const current = join(stateRoot(), 'mission-operations', scope + '.json');
    if (!taskId || this.runtime.dir !== agentDir('Assistant') || this.runtime.task) return current;
    // Pre-upgrade App and Telegram tasks retain their creation keys. Only the
    // original workspace and identity may select those historical journals.
    const actor = agentActor(this.runtime);
    const task = getTask(taskId);
    if (task.origin.type !== 'web' || !task.assistant_intent) return current;
    const devices = new WorkspaceDeviceStore();
    const workspace = devices.workspaceId;
    devices.close();
    const old = [digest(['telegram', workspace, actor.cid])];
    const chat = chatConfig();
    if (chat?.cid === actor.cid) old.push(digest(['personal', workspace, chat.scope, actor.cid]));
    for (const key of old) {
      const file = join(stateRoot(), 'assistant-chat', 'intents', key + '.json');
      if (!existsSync(file)) continue;
      const j: Journal = JSON.parse(readFileSync(file, 'utf8'));
      if (Object.values(j.requests).some((r) =>
        r.slots.some((slot) => slot.taskId === taskId && slot.key === task.idempotency_key))) return file;
    }
    return current;
  }

  private mutate<T>(id: string, work: (journal: Journal, save: () => void, scope: string) => T, taskId?: string) {
    if (!valid(id)) throw Error('invalid_request');
    const scope = this.scope();
    const path = this.journalPath(scope, taskId);
    return withSynchronousFileLock(path + '.lock', () => {
      agentActor(this.runtime);
      const journal: Journal = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8'))
        : { requests: {}, answers: {}, edits: {} };
      const save = () =>
        replaceFileAtomically(path, JSON.stringify(journal) + '\n', 0o600, {}, { durable: true });
      return work(journal, save, scope);
    });
  }

  assertTarget(id: string, taskId: string) {
    this.mutate(id, (j) => {
      const slot = Object.values(j.requests).flatMap((r) => r.slots).find((s) => s.taskId === taskId);
      if (!slot || getTask(taskId).idempotency_key !== slot.key) return fail();
    }, taskId);
  }

  reserve(id: string) {
    return this.mutate(id, (j, save) => {
      if (j.edits[id] || j.answers[id] || j.followups?.[id]) return fail();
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
        if (
          !valid(source) ||
          j.edits[id] ||
          j.followups?.[id] ||
          (j.answers[id] && j.answers[id] !== source)
        )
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
        if (intent.slots.length !== input.length || intent.slots.some((slot, i) =>
          slot.title !== input[i].title || slot.brief !== input[i].brief)) return fail();
        for (const slot of intent.slots) {
          if (!slot.taskId) {
            const task = this.persist({
              title: slot.title,
              brief: slot.brief,
              origin: { type: 'mcp', agent: this.runtime.role, identity_cid: agentActor(this.runtime).cid },
              start: false,
              assistant_intent: true,
              idempotency_key: slot.key,
            });
            if (!task.assistant_intent || task.idempotency_key !== slot.key) return fail();
            slot.taskId = task.task_id;
            save();
          } else if (getTask(slot.taskId).idempotency_key !== slot.key) return fail();
        }
        return intent.slots.map(preview);
      }),
    );
  }
  clarify(id: string, taskId: string, text: string) {
    return this.mutate(id, (j, save) => {
      const previous = j.followups?.[id];
      if (
        j.edits[id] ||
        j.requests[id] ||
        j.answers[id] ||
        !text.trim() ||
        [...text].length > 400 ||
        (previous &&
          (previous.kind !== 'clarify' || previous.taskId !== taskId || previous.text !== text))
      )
        return fail();
      const slot = Object.values(j.requests)
        .flatMap((r) => r.slots)
        .find((s) => s.taskId === taskId);
      if (!slot) return fail();
      const task = getTask(taskId);
      if (
        !task.assistant_intent ||
        task.idempotency_key !== slot.key ||
        !['provisioning', 'active', 'review'].includes(task.state) ||
        task.deletion ||
        task.terminal_intent
      )
        return fail();
      (j.followups ??= {})[id] = { kind: 'clarify', taskId, text };
      save();
      const { entry } = appendTaskProgress(taskId, {
        author: {
          kind: 'agent',
          role: this.runtime.role,
          identity_cid: agentActor(this.runtime).cid,
          surface: 'mcp',
        },
        requestKey: 'clarify-' + id,
        text,
      });
      return { taskId, entry: entry.id };
    }, taskId);
  }
  /** Private Owner tool compatibility only. Never used by a mission operation. */
  assertLaunch(id: string) {
    if (!this.binding) throw Error('forbidden');
    const receipt = this.telegram;
    if (receipt) {
      if (
        receipt.edited ||
        receipt.id !== id ||
        !receipt.current() ||
        !receipt.inTurn?.(this.binding.runtime.promptIds?.())
      )
        throw Error('team_launch_telegram_turn');
      fenced(this.binding, () => {});
    } else if (!this.sources().includes(id)) throw Error('forbidden');
  }
  async continuePlan(
    id: string,
    taskId: string,
    expected: number,
    request: unknown,
    input: TeamInput,
    expectedBrief?: string,
  ) {
    const { TaskLayouts } = await import('./task-layouts.js');
    return new TaskLayouts().withTeamRevision(taskId, (discard) =>
      this.plan(id, taskId, expected, request, input, discard, expectedBrief),
    );
  }
  plan(
    id: string,
    taskId: string,
    expected: number,
    request: unknown,
    input: TeamInput,
    discard?: (task: TaskRecord) => void,
    expectedBrief?: string,
  ) {
    const resume = !!discard;
    return this.mutate(id, (j, save) => {
      const prior = j.followups?.[id];
      const edited = j.edits[id];
      if (
        resume &&
        (j.requests[id] ||
          j.answers[id] ||
          edited ||
          (prior && (prior.kind !== 'continue' || prior.taskId !== taskId)))
      )
        return fail();
      const intent =
        resume || edited
          ? Object.values(j.requests).find((r) => r.slots.some((s) => s.taskId === taskId))
          : j.requests[j.answers[id] ?? id];
      const slot = intent?.slots.find((s) => s.taskId === taskId);
      const replayAdoption =
        resume && prior?.adoptedFrom === expected && slot?.version === expected + 1;
      if (slot && slot.version !== expected && !replayAdoption) return fail('stale_version');
      if (
        !slot ||
        (!resume &&
          intent?.confirmedBy !== id &&
          !(edited?.done && edited.taskId === taskId && edited.expected + 1 === expected))
      )
        return fail();
      return updateTaskContribution(taskId, (task) => {
        if (
          !task.assistant_intent ||
          task.idempotency_key !== slot.key ||
          task.title !== slot.title ||
          task.room_id ||
          task.template ||
          task.no_room ||
          task.execution_plan
        )
          return fail('manual_change');
        const adopt = task.brief !== slot.current;
        if (expectedBrief !== undefined && task.brief !== expectedBrief)
          return fail('manual_change');
        if (
          adopt &&
          (!resume ||
            prior ||
            task.state !== 'backlog' ||
            task.assistant_team ||
            task.layout ||
            Object.values(j.edits).some((edit) => edit.taskId === taskId && !edit.done))
        )
          return fail('manual_change');
        const { plan, source } = compileTeam(task, request, input);
        const link = {
          name: 'assistant-' + plan.request.kind,
          definition_hash: layoutDefinitionHash(source),
          run_id: 'task-' + taskId,
        };
        if (prior && prior.seal !== plan.seal) return fail('grant_changed');
        if (resume && !prior) {
          if (adopt) {
            slot.current = task.brief ?? '';
            slot.version++;
          }
          (j.followups ??= {})[id] = {
            kind: 'continue',
            taskId,
            seal: plan.seal,
            ...(adopt ? { adoptedFrom: expected } : {}),
          };
          save();
        }
        const value = {
          taskId,
          seal: plan.seal,
          version: slot.version,
          seats: plan.seats.map((s) => s.key),
        };
        if (task.assistant_team) {
          if (task.assistant_team.seal === plan.seal) {
            if (task.layout?.definition_hash !== link.definition_hash) return fail('manual_change');
            return { value, changed: false };
          }
          if (!discard) return fail('grant_changed');
          discard(task);
        } else if (task.layout || task.state !== 'backlog') return fail('manual_change');
        delete task.assistant_telegram_route;
        task.assistant_team = plan;
        task.layout = link;
        task.room_plan_changed_at = new Date().toISOString();
        return { value, changed: true };
      });
    }, taskId);
  }
  edit(id: string, taskId: string, expected: number, brief: string) {
    return this.mutate(id, (j, save) => {
      if (
        j.requests[id] ||
        j.answers[id] ||
        j.followups?.[id] ||
        typeof brief !== 'string' ||
        !brief.trim()
      )
        return fail();
      const slot = Object.values(j.requests)
        .flatMap((r) => r.slots)
        .find((s) => s.taskId === taskId);
      if (!slot || !slot.taskId) return fail();
      const prior = j.edits[id];
      if (prior) {
        if (prior.taskId !== taskId || prior.expected !== expected || prior.after !== brief)
          return fail();
        if (prior.done) return { taskId, version: expected + 1 };
      }
      // A prior turn can die on either side of the task write. The original
      // delivery need not still be active to finish its recorded CAS.
      const pending = Object.values(j.edits).filter((e) => e.taskId === taskId && !e.done);
      if (pending.length > 1) return fail();
      if (pending.length) this.finishEdit(slot, pending[0], save);
      if (prior) return preview(slot);
      if (slot.version !== expected) return fail('stale_version');
      const change = { taskId, expected, before: slot.current, after: brief, done: false };
      this.finishEdit(slot, change, save, () => {
        j.edits[id] = change;
        save();
      });
      return preview(slot);
    }, taskId);
  }
  private finishEdit(slot: Slot, change: Edit, save: () => void, prepare?: () => void) {
    if (slot.version !== change.expected || slot.current !== change.before) return fail();
    updateTaskContribution(change.taskId, (task) => {
      if (
        !task.assistant_intent ||
        task.state !== 'backlog' ||
        task.room_id ||
        task.idempotency_key !== slot.key
      )
        return fail();
      if (task.brief !== change.before && (prepare || task.brief !== change.after))
        return fail('manual_change');
      prepare?.();
      delete task.assistant_team;
      delete task.layout;
      task.brief = change.after;
      return { value: undefined, changed: true };
    });
    slot.version++;
    slot.current = change.after;
    change.done = true;
    save();
  }
}
