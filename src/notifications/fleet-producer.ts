import { shownAgentName } from '../application/agent-display-name.js';
import { agentDir } from '../paths.js';
import { currentAgentId } from '../agent-renames.js';
import { replaceFileAtomically } from '../atomic-file.js';
import { agentInstance } from './agent-instance.js';
import { privateTranscriptBlocked } from '../assistant-chat/binding.js';
import { observeFleetResources } from '../application/resource-observer.js';
import { cleanupDir, drainNotificationTargetCleanup, notificationAgentId, hasPendingNotificationTargetCleanup } from './target-cleanup.js';
import { closeSync, existsSync, lstatSync, openSync, readSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { NotificationOutbox, type ProducerConfig } from './outbox.js';
import type { ConversationEventV1 } from '../session/conversation-types.js';
import { readSessionOwnership, validOwnerTask } from '../session/session-ownership.js';
import { sessionIdentityCid } from '../statuses/status-ledger.js';
import { listAuthorStatuses } from '../statuses/status-store.js';

/** The Owner's answer to a status, delivered as a prompt (`answerCommandId`): the status, not the turn, notifies. */
const STATUS_ANSWER_COMMAND = /^status-answer-[0-9a-f]{40}$/;
/**
 * The turn published a question: that status is the turn's notification (it stays unread until the Owner answers and
 * is resolved then), so no separate "agent completed" row is created for it that answering could never clear. (A turn
 * with a permission request can only complete after the Owner's decision, so its completion is new news and stays.) A
 * role's session runs one turn at a time and only that session publishes as the role's bound identity, so a question
 * by that identity created while the turn ran (from its start to its completion) is the turn's own.
 */
function turnAskedQuestion(roleDir: string, from: string | undefined, to: string): boolean {
  if (!from) return false;
  const cid = sessionIdentityCid(roleDir);
  if (!cid) return false;
  try {
    return listAuthorStatuses(cid).some(status => (status.kind === 'question' || status.kind === 'secret') && status.created_at >= from && status.created_at <= to);
  } catch { return false; }
}

/** `bindings`: session generation → its launch's task (null for a non-task role), from `session.ownership`.
 * Saved in the same atomic checkpoint as the offset that passed the binding, so it survives restart and rotation. */
interface Checkpoint { segment: string; offset: number; prompts: string[]; discarding?: boolean; messages?: Record<string, string>; bindings?: Record<string, string | null>;
  /** When each tracked prompt's turn started running (admission until then), to tell which questions the turn published. */
  admitted?: Record<string, string>; }
const MAX_BINDINGS = 16;
const BATCH_BYTES = 256 * 1024;
const TURN_ROLES = 4, TURN_MS = 8;
/** A failed admission is retried after 1 s, then twice as long each time up to this. */
const RETRY_MIN_MS = 1000, RETRY_MAX_MS = 60_000;
/** The same failure of the same role is logged again only after this long. */
const REPEAT_LOG_MS = 60 * 60_000;
const RUNTIME_FILES = new Set(['.session-ownership.json', '.monitor-status', '.monitor-state.json', '.notify-cursor', '.session-events.jsonl', '.session-events.jsonl.1', '.subscription-usage.json']);
function bind(bindings: Record<string, string | null>, event: ConversationEventV1): void {
  const payload = event.payload as { launchId?: unknown; taskId?: unknown } | undefined;
  const taskId = payload?.taskId;
  if (!(payload?.launchId === null || typeof payload?.launchId === 'string') || !(taskId === null || validOwnerTask(taskId))
    || (taskId !== null && payload?.launchId === null)) return;
  bindings[event.sessionGeneration] = taskId;
  const keys = Object.keys(bindings);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_BINDINGS))) delete bindings[key];
}
/** Startup skips earlier history, where a live generation's binding may lie: seed from the durable sidecar, keyed by
 * exact generation. An absent sidecar is legacy history (generations stay unknown); an unreadable or invalid one is
 * unavailable evidence and returns undefined, so the caller holds its checkpoint instead of emitting unowned work. */
function seedBindings(roleDir: string): Record<string, string | null> | undefined {
  try { return Object.fromEntries(Object.entries(readSessionOwnership(roleDir)).map(([generation, owner]) => [generation, owner.taskId])); }
  catch { return undefined; }
}

/** At most `length` bytes of a ledger segment. */
function readAt(file: string, offset: number, length: number): Buffer {
  const fd = openSync(file, 'r'), buffer = Buffer.alloc(length);
  try { return buffer.subarray(0, readSync(fd, buffer, 0, length, offset)); } finally { closeSync(fd); }
}
const startsRecord = (file: string, offset: number) => offset === 0 || readAt(file, offset - 1, 1)[0] === 10;
/** When the ledger's first record was written; undefined when that cannot be told. */
function ledgerStart(file: string): number | undefined {
  const head = readAt(file, 0, 64 * 1024), end = head.indexOf(10);
  try { return Date.parse(JSON.parse(head.subarray(0, Math.max(0, end)).toString('utf8')).at) || undefined; }
  catch { return undefined; }
}
/**
 * Earlier releases named a role's state after its directory, so an agent created again under the same name found the
 * state of the deleted one. A ledger only grows and keeps its segments: a checkpoint that does not fit this ledger, or
 * was last written before the ledger began, is a position in another one.
 */
function checkpointFits(checkpoint: Checkpoint, writtenAt: number, dir: string, segments: string[]): boolean {
  if (!segments.includes(checkpoint.segment)) return false;
  const file = join(dir, checkpoint.segment);
  if (statSync(file).size < checkpoint.offset) return false;
  if (!checkpoint.discarding && !startsRecord(file, checkpoint.offset)) return false;
  const start = ledgerStart(join(dir, segments[0]));
  return start === undefined || start <= writtenAt + 1000;
}
/**
 * A name-keyed queue could hold a deleted agent's unsent completions beside its successor's. An event ID is
 * `<name>:<session generation>:<ledger sequence>`: a send belongs to this agent when its completed turn is in this
 * ledger. The ledger is read from its newest segment back, one bounded batch per turn.
 */
interface Adoption { saved: { entries: unknown[]; checkpoint?: Checkpoint }; segments: string[]; offset: number; partial: boolean; wanted: Set<string>; found: Set<string>; }
const turnOf = (entry: unknown) => /^[^:]+:(.+:\d+)$/.exec(String((entry as { id?: unknown } | null)?.id))?.[1];
/** Read one batch; true once every send is found or the whole ledger was read. */
function findTurns(adoption: Adoption, dir: string): boolean {
  const segment = adoption.segments.at(-1);
  if (!segment || adoption.found.size === adoption.wanted.size) return true;
  const batch = readAt(join(dir, segment), adoption.offset, BATCH_BYTES), end = batch.lastIndexOf(10);
  if (end < 0) {
    // The rest of the segment (possibly a torn record), or the middle of an oversized record.
    if (batch.length < BATCH_BYTES) { adoption.segments.pop(); adoption.offset = 0; adoption.partial = false; }
    else { adoption.offset += batch.length; adoption.partial = true; }
    return false;
  }
  const lines = batch.subarray(0, end).toString('utf8').split('\n');
  if (adoption.partial) lines.shift();
  for (const line of lines) {
    if (!line.includes('"turn.completed"')) continue;
    try {
      const event = JSON.parse(line) as ConversationEventV1, turn = `${event.sessionGeneration}:${event.seq}`;
      if (event.kind === 'turn.completed' && adoption.wanted.has(turn)) adoption.found.add(turn);
    } catch { /* A damaged record proves nothing. */ }
  }
  adoption.offset += end + 1; adoption.partial = false;
  return false;
}
/** What failed, without quoting the data: a JSON parse error's own message contains it. */
const failure = (error: unknown) => error instanceof SyntaxError ? 'invalid JSON' : error instanceof Error ? error.message : String(error);

/** Read durable supervisor ledgers without restarting agents or attaching a
 * conversation controller. Each tick reads at most 256 KiB per role, from its
 * checkpoint; it never loads a complete transcript or requests model history.
 * A role's checkpoint and queued sends belong to its agent's unique ID
 * (`agentInstance`), never to the name or directory another agent can reuse. */
export class FleetNotificationProducer {
  /** By agent ID, with the directory each agent was found in. */
  private readonly queues = new Map<string, NotificationOutbox>();
  private readonly folders = new Map<string, string>();
  private readonly observation = new AbortController();
  private continuation?: ReturnType<typeof setTimeout>;
  private continuationAt = Infinity;
  private readonly dirty = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  private discoveryNeeded = true;
  private stopped = false;
  private readonly adoptions = new Map<string, Adoption>();
  private readonly failures = new Map<string, number>();
  private readonly logged = new Map<string, { reason: string; at: number }>();
  private readonly existing = new Map<string, { id?: string; head?: Buffer; boundary: Checkpoint | null }>();
  private cleanup?: Promise<void>;
  constructor(private readonly roots: string[], private readonly stateDir: string,
    private readonly config: ProducerConfig, private readonly warn: (line: string) => void = () => {},
    private readonly identify: (roleDir: string) => string | undefined = agentInstance) {
    let healthy = true;
    observeFleetResources({ retryWatchFailures: true, roots, paths:[...roots,cleanupDir()],
      onInvalidated:path=>this.accept(path) }, state => {
      if (state.health !== 'healthy') {
        healthy = false;
        this.warn('Notification discovery observation unavailable; checkpoint retained');
        return;
      }
      if (!healthy || this.dirty.size || this.discoveryNeeded) {
        // Unknown wakes and watch reinstallation advance coverage without a
        // pathname. Keep one conservative discovery pass for those barriers.
        if (!healthy) this.discoveryNeeded = true;
        healthy = true; this.resume();
      }
    }, this.observation.signal);
    // Freeze startup history boundaries before deferring any role's content
    // work. Later appends/segments must not become part of the ignored history.
    // This pass reads directory/file metadata only, never ledger contents.
    for (const root of roots) for (const name of this.names(root)) {
      const roleDir = join(root, name), dir = join(roleDir, '.conversation');
      let id: string | undefined;
      try { id = this.identify(roleDir); } catch { /* The scan reports an unreadable record; the boundary is still this moment's. */ }
      try {
        if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) continue;
        const segments = this.segments(dir), segment = segments.at(-1);
        // Without an owner's ID, the ledger itself is recognized by its first bytes.
        if (segment) this.existing.set(roleDir, {id, ...(id ? {} : {head:readAt(join(dir, segments[0]), 0, 1024)}), boundary:{segment, offset:statSync(join(dir, segment)).size, prompts:[]}});
      } catch { this.existing.set(roleDir, {boundary:null}); }
    }
    this.poll();
  }
  private names(root: string): string[] {
    try { return readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(d.name)).map(d => d.name); }
    catch { return []; }
  }
  private segments(dir: string): string[] {
    return readdirSync(dir).filter(n => /^events-\d{6}\.jsonl$/.test(n) && !lstatSync(join(dir, n)).isSymbolicLink()).sort();
  }
  poll(): void {
    if (this.stopped) return;
    this.discoveryNeeded = true;
    this.flush();
  }
  private accept(path?: string): boolean {
    if (path === undefined) { this.discoveryNeeded = true; return true; }
    for (const root of this.roots) {
      const local = relative(resolve(root), path), parts = local.split(sep);
      if (local === '..' || local.startsWith('..' + sep)) continue;
      if (parts.length === 2 && RUNTIME_FILES.has(parts[1])) return false;
      if (parts.length >= 2 && parts[1] === '.conversation') {
        if (parts.length <= 3) { this.dirty.add(join(root, parts[0])); return true; }
      }
      // Role replacement, unknown paths and metadata retain discovery. Room
      // association and target-cleanup paths take the same conservative route.
      this.discoveryNeeded = true; return true;
    }
    this.discoveryNeeded = true; return true;
  }
  private flush(): void {
    if (this.stopped) return;
    this.cleanup ??= drainNotificationTargetCleanup(async (target, instance) => {
      const name=notificationAgentId(target);
      if(!name || !/^[A-Za-z0-9_-]+$/.test(name))return;
      // The ID names exactly the removed agent, whoever uses its name now.
      if(instance)await this.retireState(instance,join(this.stateDir,instance+'.json'));
      // State or a removal from before IDs. A recreated or retained role still has a valid target. Filesystem errors cannot prove removal.
      for(const root of this.roots){try{lstatSync(join(root,name));return;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
      for(const root of this.roots){
        const roleDir=join(root,name);
        for(const [id,folder] of this.folders)if(folder===roleDir)await this.retireState(id,join(this.stateDir,id+'.json'));
        await this.retireState(undefined,this.nameKeyedState(roleDir));
      }
    }).catch(()=>{}).finally(()=>{this.cleanup=undefined;
      try{if(hasPendingNotificationTargetCleanup())this.resume(3000);}catch{}
    });
    if (this.discoveryNeeded) {
      this.discoveryNeeded = false;
      for (const root of this.roots) for (const name of this.names(root)) this.dirty.add(join(root, name));
    }
    // A turn reads at most four 256KiB batches (1MiB). The time bound is checked
    // between roles; a synchronous filesystem operation cannot be preempted.
    const started = performance.now(); let roles = 0;
    for (const roleDir of this.dirty) {
      if (roles >= TURN_ROLES || (roles && performance.now() - started >= TURN_MS)) break;
      if ((this.retryAt.get(roleDir) ?? 0) > Date.now()) continue;
      this.dirty.delete(roleDir); this.retryAt.delete(roleDir); roles++;
      this.scanRole(roleDir, started + TURN_MS);
    }
    if (this.dirty.size) {
      let next = Infinity;
      for (const roleDir of this.dirty) next = Math.min(next, this.retryAt.get(roleDir) ?? Date.now());
      this.resume(Math.max(0, next - Date.now()));
    }
  }
  private async retireState(id: string | undefined, file: string): Promise<void> {
    const queue = id === undefined ? undefined : this.queues.get(id);
    if (queue) { await queue.retire(); this.queues.delete(id!); this.folders.delete(id!); return; }
    if (!existsSync(file)) return;
    const closed = new NotificationOutbox(file, this.config, async () => { throw Error('retired target'); });
    try { await closed.retire(); } finally { await closed.close(); }
  }
  private nameKeyedState(roleDir: string): string {
    return join(this.stateDir, createHash('sha256').update(roleDir).digest('hex') + '.json');
  }
  /** Move a role's state from an earlier release to its agent's ID, once. False while that needs another turn. */
  private adoptNameKeyedState(id: string, roleDir: string, segments: string[]): boolean {
    const file = join(this.stateDir, id + '.json'), previous = this.nameKeyedState(roleDir);
    if (!existsSync(previous)) return true;
    // The ID's own state is authoritative: the old file is left over from an interrupted move.
    if (existsSync(file)) { rmSync(previous); return true; }
    const dir = join(roleDir, '.conversation');
    let adoption = this.adoptions.get(id);
    if (!adoption) {
      const saved = JSON.parse(readFileSync(previous, 'utf8'));
      if (!saved || !Array.isArray(saved.entries)) throw new Error('Unsupported notification outbox state');
      if (!saved.checkpoint || checkpointFits(saved.checkpoint, statSync(previous).mtimeMs, dir, segments)) {
        adoption = { saved, segments: [...segments], offset: 0, partial: false, found: new Set(),
          wanted: new Set((saved.entries as unknown[]).flatMap(entry => turnOf(entry) ?? [])) };
        this.adoptions.set(id, adoption);
      }
    }
    if (adoption) {
      if (!findTurns(adoption, dir)) return false;
      const { saved, found } = adoption, entries = saved.entries.filter(entry => found.has(turnOf(entry) ?? ''));
      replaceFileAtomically(file, JSON.stringify({ ...saved, entries }), 0o600, {}, { durable: true });
      this.adoptions.delete(id);
      if (entries.length === saved.entries.length) { rmSync(previous); return true; }
    }
    // What is left is a deleted agent's; it must not open this agent's chat. Kept on disk, never read again.
    renameSync(previous, previous + '.stale');
    this.warn(`Notification state of a deleted agent set aside; ${this.label(roleDir)} now has its own`);
    return true;
  }
  /**
   * A send opens the chat by name, so that name must be this agent's still. Once the agent's directory is gone (a
   * finished mission member is archived) its last completions are delivered while nobody else has the name. A directory
   * whose owner cannot be told may be a successor's: the send waits.
   */
  private ownsName(id: string, roleDir: string): boolean | 'hold' {
    const name = basename(roleDir);
    let known = true;
    for (const dir of new Set([roleDir, agentDir(name), agentDir(name, true)])) {
      let owner: string | undefined;
      try { owner = this.identify(dir); if (!owner && existsSync(dir)) known = false; } catch { known = false; }
      if (owner && owner !== id) return false;
    }
    return known || 'hold';
  }
  private label(roleDir: string): string { return `${basename(dirname(roleDir))}/${basename(roleDir)}`; }
  private outbox(id: string, roleDir: string, segments: string[], journalAllowed: () => boolean): NotificationOutbox | undefined {
    let outbox = this.queues.get(id);
    if (outbox) return outbox;
    const roleId = basename(roleDir);
    if (!this.adoptNameKeyedState(id, roleDir, segments)) return undefined;
    outbox = new NotificationOutbox(join(this.stateDir, id + '.json'), this.config,
      async (value, eventId) => ({ eventId, title: `${shownAgentName(roleId, 'Your agent')}: agent completed`, body: 'Your agent finished responding. Open the chat to view the result.',
        ...(value as object), target: { kind: 'agent', agentId: roleId } }), this.warn,
      () => journalAllowed() && this.ownsName(id, roleDir));
    this.queues.set(id, outbox); this.folders.set(id, roleDir);
    return outbox;
  }
  private scanRole(roleDir: string, deadline: number): void {
      const roleId = basename(roleDir), dir = join(roleDir, '.conversation');
      const failures = this.failures.get(roleDir) ?? 0;
      this.failures.delete(roleDir); // Set again only if this attempt fails too.
      const journalAllowed = () => roleDir !== agentDir(roleId) || !privateTranscriptBlocked(roleId);
      try {
        if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return;
        const segments = this.segments(dir);
        if (!segments.length) return;
        const id = this.identify(roleDir);
        if (!id) return; // No agent owns this directory (now): there is nobody to notify about.
        const outbox = this.outbox(id, roleDir, segments, journalAllowed);
        if (!outbox) { this.dirty.add(roleDir); return; }
        if (!outbox.checkpoint) {
          const seen = this.existing.get(roleDir);
          // The boundary is this agent's unless another one had the directory at startup.
          const initial = seen && (seen.id === id || (!seen.id && (!seen.head || readAt(join(dir, segments[0]), 0, seen.head.length).equals(seen.head)))) ? seen.boundary : undefined;
          if (initial === null) throw Error('Notification startup ledger boundary unavailable');
          // History before the startup boundary is skipped, but the live generation's binding may lie in it:
          // seed it from the role's durable ownership sidecar.
          if (initial) {
            const bindings = seedBindings(roleDir);
            if (!bindings) { this.warn('Notification ownership evidence unavailable; ledger admission held'); this.retryAt.set(roleDir, Date.now() + 30_000); this.dirty.add(roleDir); return; }
            // A record still being written at startup belongs to the skipped history as a whole.
            outbox.saveCheckpoint({ ...initial, bindings, ...(startsRecord(join(dir, initial.segment), initial.offset) ? {} : { discarding: true }) });
          } else outbox.saveCheckpoint({segment:segments[0], offset:0, prompts:[]});
        }
        const saved = outbox.checkpoint as Checkpoint;
        const current = { ...saved, prompts: [...saved.prompts], messages: { ...saved.messages }, bindings: { ...saved.bindings },
          admitted: { ...saved.admitted } };
        let index = segments.indexOf(current.segment);
        if (index < 0) { this.warn(`Notification ledger segment unavailable for ${this.label(roleDir)}; checkpoint retained`); return; }
        const file = join(dir, current.segment), size = statSync(file).size;
        if (size < current.offset) { this.warn(`Notification ledger truncated for ${this.label(roleDir)}; checkpoint retained`); return; }
        let remaining = size - current.offset;
        while (remaining === 0 && index < segments.length - 1) {
          current.segment = segments[++index]; current.offset = 0; current.discarding = false;
          remaining = statSync(join(dir, current.segment)).size;
        }
        if (remaining === 0) {
          if (current.segment !== saved.segment) outbox.saveCheckpoint(current);
          return; // Latest EOF: no ledger open, allocation or read.
        }
        const fd = openSync(join(dir, current.segment), 'r'), buffer = Buffer.alloc(Math.min(BATCH_BYTES, remaining));
        let count: number;
        try { count = readSync(fd, buffer, 0, buffer.length, current.offset); } finally { closeSync(fd); }
        let position = 0, blocked = false, admitted = false, unavailable = false, sidecar: Record<string, string | null> | undefined;
        while (position < count) {
          const end = buffer.indexOf(10, position);
          if (end < 0 || end >= count) {
            // Oversized model/media events are irrelevant to prompt/completion
            // correlation. Skip in bounded chunks; retain partial small lines.
            if (current.discarding || (position === 0 && count === BATCH_BYTES)) {
              current.offset += count - position; current.discarding = true;
              this.warn('Notification observer skipping oversized ledger record');
            }
            break;
          }
          if (current.discarding) {
            current.offset += end - position + 1; position = end + 1; current.discarding = false; continue;
          }
          let event: ConversationEventV1;
          try { event = JSON.parse(buffer.subarray(position, end).toString('utf8')); }
          catch { throw new Error(`invalid record in ${current.segment} at byte ${current.offset}`); }
          // A rename keeps the agent and its ledger: earlier records carry the earlier name.
          if (event?.schemaVersion !== 1 || (event.roleId !== roleId && currentAgentId(event.roleId) !== roleId))
            throw new Error(`unsupported or foreign record in ${current.segment} at byte ${current.offset}`);
          const prompt = `${event.sessionGeneration}:${event.promptId}`;
          if (event.kind === 'session.ownership') bind(current.bindings, event);
          if (event.kind === 'prompt.admitted' && !event.personalChat && journalAllowed() && event.promptId && ['browser', 'owner_admin_console', 'owner_channel'].includes(event.source ?? '')
            && !event.feedReply && !STATUS_ANSWER_COMMAND.test(event.commandId ?? '')) {
            if (!current.prompts.includes(prompt)) { current.prompts.push(prompt); current.admitted[prompt] = event.at; }
          }
          if (event.kind === 'prompt.started' && current.prompts.includes(prompt)) current.admitted[prompt] = event.at;
          if (['message.chunk', 'message.replace'].includes(event.kind) && event.promptId && event.messageId && current.prompts.includes(prompt)) current.messages[prompt] = event.messageId;
          if (event.kind === 'turn.completed' && event.promptId && current.prompts.includes(prompt)) {
            // Task association only from this generation's own binding: a task, null (non-task role), or unknown (omitted).
            // A generation bound before this checkpoint (an older checkpoint, or startup history) is recovered from the
            // durable sidecar by exact generation; other generations are never relabelled.
            // Unavailable sidecar evidence holds the checkpoint before this completion: nothing unowned is emitted.
            if (!Object.hasOwn(current.bindings, event.sessionGeneration)) {
              sidecar ??= seedBindings(roleDir);
              if (!sidecar) { unavailable = true; break; }
              if (Object.hasOwn(sidecar, event.sessionGeneration)) current.bindings[event.sessionGeneration] = sidecar[event.sessionGeneration];
            }
            const binding = Object.hasOwn(current.bindings, event.sessionGeneration) ? { taskId: current.bindings[event.sessionGeneration] } : {};
            if (journalAllowed() && !event.feedReply && !turnAskedQuestion(roleDir, current.admitted[prompt], event.at)) {
              if (!outbox.enqueue(`${roleId}:${event.sessionGeneration}:${event.seq}`, { ...binding, anchor: { kind: 'fleet-message', messageId: current.messages[prompt] ?? event.promptId } })) {blocked=true;break;}
              admitted = true;
            }
            current.prompts = current.prompts.filter(p => p !== prompt); delete current.messages[prompt]; delete current.admitted[prompt];
          }
          current.offset += end - position + 1; position = end + 1;
          if (performance.now() >= deadline) break;
        }
        if (current.segment !== saved.segment || current.offset !== saved.offset) outbox.saveCheckpoint(current);
        // Prompt only after both completion and checkpoint have been durably recorded.
        if (admitted) outbox.prompt();
        if (unavailable) this.warn('Notification ownership evidence unavailable; ledger admission held');
        if (blocked || unavailable) {
          // Corrupt evidence needs an operator repair: re-check it slowly rather than spin.
          this.retryAt.set(roleDir, Date.now() + (unavailable ? 30_000 : 1000)); this.dirty.add(roleDir);
        } else if ((current.segment !== saved.segment || current.offset !== saved.offset)
          && (current.offset < statSync(join(dir, current.segment)).size || index < segments.length - 1)) this.dirty.add(roleDir);
      } catch (error) {
        // Retained, not-yet-admitted ledger work needs its own next-due wake;
        // the outbox sender can retry only events that were already admitted.
        const failed = failures + 1, delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(failed - 1, 16));
        this.failures.set(roleDir, failed);
        this.retryAt.set(roleDir, Date.now() + delay); this.dirty.add(roleDir);
        const reason = failure(error), last = this.logged.get(roleDir);
        if (last?.reason === reason && Date.now() - last.at < REPEAT_LOG_MS) return;
        this.logged.set(roleDir, { reason, at: Date.now() });
        this.warn(`Notification ledger admission pending for ${this.label(roleDir)}: ${reason}; checkpoint will replay (attempt ${failed}, retrying at most ${RETRY_MAX_MS / 1000} s apart)`);
      }
  }
  private resume(delay = 0) {
    if (this.stopped) return;
    const at = Date.now() + delay;
    if (this.continuation && this.continuationAt <= at) return;
    clearTimeout(this.continuation); this.continuationAt = at;
    this.continuation = setTimeout(() => { this.continuation = undefined; this.continuationAt = Infinity; this.flush(); }, delay);
    this.continuation.unref();
  }
  async drain(): Promise<void> { await Promise.all([...this.queues.values()].map(q => q.drain())); }
  async close(): Promise<void> { this.stopped = true; this.observation.abort(); clearTimeout(this.continuation); await this.cleanup; await Promise.all([...this.queues.values()].map(q => q.close())); }
}
