import { canonicalAddress } from '../ours-address.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { verifiedTaskAuthor, type TaskToolBinding } from '../rooms-tasks/task-tools.js';
import { TaskReviewError } from '../rooms-tasks/task-review.js';
import { TaskStateError } from '../rooms-tasks/task-state.js';
import { PUBLISHABLE_STATUS_KINDS } from './status-kinds.js';
import {
  closeStatus, findStatus, lessonUpdate, publishStatus, statusSeen, StatusError, STATUS_ATTACHMENTS_MAX, STATUS_BODY_MAX_BYTES, STATUS_TITLE_MAX,
  type StatusAttachment, type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

/** The calling agent, from its supervisor and runtime; never from tool arguments. */
export interface StatusToolBinding {
  personal?: import('../assistant-chat/binding.js').ChatBinding;
  role: string;
  identityCid?: string;
  displayName?: string;
  /** Present only when the supervisor launched this agent for a task. */
  task?: TaskToolBinding;
  /** Resolves a file this agent delivered through its conversation-file store. */
  attachment: (id: string) => Promise<StatusAttachment & { store?: string }>;
  /**
   * Optional commit fence: the operation runs inside it, so an endpoint whose binding can change during a call (a
   * native terminal session) re-verifies and holds that binding across the store write. Throw a StatusError to refuse.
   */
  commit?: <T>(work: () => Promise<T>) => Promise<T>;
}

/** The MCP request context a binding may use to identify the calling session (e.g. a native thread ID in `_meta`). */
export interface StatusToolExtra { _meta?: Record<string, unknown> }
/**
 * Resolves the calling agent for one tool call. A managed endpoint returns its fixed supervisor binding; a native
 * participant endpoint resolves and verifies the calling terminal session. Throw a StatusError to refuse with a reason.
 */
export type StatusBindingResolver = (extra: StatusToolExtra) => StatusToolBinding | undefined | Promise<StatusToolBinding | undefined>;

export const STATUS_TOOL_NAMES = Object.freeze(['fleet_status_publish', 'fleet_status_close', 'fleet_status_get'] as const);

const result = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown>, isError: false,
});
const failure = (code: string, message: string) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ error: code, message }) }], isError: true });

/** Author from the binding; the mission only from a verified task binding. A refused task binding is an error, never silently dropped. */
function author(bound: StatusToolBinding): StatusAuthorBinding {
  if (!bound.identityCid) throw new StatusError('forbidden', 'this agent has no verified identity CID yet; nothing was published');
  if (bound.task) verifiedTaskAuthor(bound.task);
  return { ...(bound.personal?{personal:bound.personal}:{}), identityCid: bound.identityCid, role: bound.role, ...(bound.displayName ? { displayName: bound.displayName } : {}),
    ...(bound.task ? { taskId: bound.task.taskId } : {}) };
}
/** What the agent sees of its status: the stored envelope. */
const publicStatus = (status: StatusRecord) => {
  const { personal: _personal, version: _version, request_key: _key, seen_revision: _seen, seen_notified: _notified, notification_events: _events, ...visible } = status;
  if (visible.answer) {
    const { delivery_actor: _actor, ...answer } = visible.answer;
    visible.answer = answer;
  }
  // The owner agreed to open a lesson's card, so only that one tells whether they did.
  return {...visible,...(_personal?{personalMessageId:_personal.id}:{}),...(lessonUpdate(status)?{seen:statusSeen(status)}:{})};
};

/**
 * Status tools on the agent's own managed MCP endpoint. Every agent can publish, with or without a mission; the
 * author is the agent's identity and the mission comes only from its supervisor's task binding.
 */
export function registerStatusTools(server: McpServer, binding: StatusBindingResolver, admit: () => Promise<() => void>, options: { native?: boolean; personal?: boolean } = {}): void {
  /** `storeFailure` describes what an unexpected store error may have left behind for this operation. */
  const run = async (extra: StatusToolExtra, operation: (bound: StatusToolBinding) => unknown, storeFailure: string) => {
    let release: () => void;
    try { release = await admit(); }
    catch { return failure('runtime_not_ready', 'the managed runtime is not admitting tool calls right now; nothing was read or changed'); }
    try {
      let bound: StatusToolBinding | undefined;
      try { bound = await binding(extra); }
      catch (error) {
        if (error instanceof StatusError) return failure(error.code, error.message);
        return failure('status_unavailable', 'this session\'s identity could not be verified; nothing was read or changed');
      }
      if (!bound) return failure('status_unavailable', 'statuses are not available to this agent');
      const fenced = bound;
      try { return result(await (fenced.commit ? fenced.commit(async () => operation(fenced)) : operation(fenced))); }
      catch (error) {
        if (error instanceof StatusError) return failure(error.code, error.message);
        if (error instanceof TaskReviewError) return failure(error.code, error.message);
        if (error instanceof TaskStateError) return failure('task_unavailable', error.message);
        return failure('status_store_failed', storeFailure);
      }
    } finally { release(); }
  };
  const refused = z.unknown().optional().describe('Not accepted: the author and mission come from your launch binding. Setting it fails.');

  server.registerTool('fleet_status_publish', {
    description: options.native
      ? 'Publish an update, alert, secret request or question card only when the user asks for a Fleet/App status or explicitly requests status updates. '
        + 'Keep ordinary progress, answers and decisions in this native conversation; do not proactively replace chat with statuses or assume the App is watched. '
        + 'Uses this session own verified identity; no author/task overrides or attachments. Questions need interaction; read answers with fleet_status_get. '
        + 'Confirm the returned status ID in conversation. Repeating identical content with the same request_key returns the original card.'
      : 'Publish ONE self-contained status to the Owner\'s selected channel: a "question" (you need the Owner\'s answer or decision: always publish it, one status for each question, also when a chat message or the text of a To review package contains it), a "secret" '
      + '(save a credential to secret_path), an "alert" (only the Owner can unblock it or must look) or an "update" (a finished result '
      + 'they want to know about). Works with or without a mission. Every status interrupts the Owner: never use it for '
      + 'routine steps, acknowledgements, timed updates, the Owner\'s own words, or news already in chat or To review. The To review package is already the Owner\'s card for a finished result: do not also ask whether they accept it. A mission Progress entry is already shown to the Owner as a status: never publish one that repeats it. In a '
      + 'mission only the agent that speaks to the Owner publishes (its LocalCoordinator, or the Assistant without one). An identical '
      + 'update or alert the Owner has not seen yet is not published again; the result then has duplicate: true. A question waits for the Owner\'s answer, which is '
      + 'delivered to your session as a message and is readable with fleet_status_get. To replace your own open question, '
      + 'publish a new question with supersedes; that is refused when it was answered or closed meanwhile. Repeating a call with the same request_key and content returns the original status.',
    inputSchema: {
      kind: z.string().describe(`One of ${PUBLISHABLE_STATUS_KINDS.join(', ')}.`),
      title: z.string().describe(`One line, at most ${STATUS_TITLE_MAX} characters; the card heading and push title.`),
      body: z.string().describe(`Markdown body, at most ${STATUS_BODY_MAX_BYTES / 1024} KiB. Longer content is refused, not cut.`),
      secret_path: z.string().optional().describe('Required for kind secret. Absolute path of a new file in an existing directory on the Fleet host. Only a receipt is delivered. Never read or echo the secret.'),
      attachment_ids: z.array(z.string()).optional().describe(options.personal ? "Use IDs from fleet_assistant_stage_file. Supply a stable request_key for the card." : `Up to ${STATUS_ATTACHMENTS_MAX} IDs of files you already sent in this conversation with send_file (send each file first; up to 20 MiB). The Owner sees photos (PNG, JPEG, GIF, WebP) inline, previews Markdown and HTML, and can download any file.`),
      interaction: z.object({
        mode: z.enum(['text', 'single', 'multi']),
        options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional(), recommended: z.boolean().optional() })).optional(),
        allowOther: z.boolean().optional(),
        placeholder: z.string().optional(),
      }).optional().describe('Required for a question: free text, or single/multi choice with 2-12 options with unique ids.'),
      supersedes: z.string().optional().describe('ID of your own earlier question that this question replaces; it is closed. Refused when that one is already answered or closed.'),
      request_key: z.string().optional().describe('Stable key so a retried call cannot publish twice.'),
      author: refused, task_id: refused, taskId: refused,
    },
  }, async (args, extra) => run(extra, async bound => {
    const { attachment_ids: ids, ...input } = args as Record<string, unknown> & { attachment_ids?: string[] };
    for (const key of ['author', 'task_id', 'taskId']) if (input[key] === undefined) delete input[key];
    if (ids !== undefined && ids.length > STATUS_ATTACHMENTS_MAX)
      throw new StatusError('limit_exceeded', `a status can have at most ${STATUS_ATTACHMENTS_MAX} attachments`);
    const who = author(bound);
    const resolved = ids === undefined ? undefined : await Promise.all(ids.map(async id => {
      try { return await bound.attachment(id); }
      catch { throw new StatusError('invalid_request', `attachment ${id} is not a file you sent in this conversation`); }
    }));
    const attachments = resolved?.map(({ store: _store, ...attachment }) => attachment);
    const attachmentStores = Object.fromEntries((resolved ?? []).flatMap(a => a.store ? [[a.id, a.store]] : []));
    const published = publishStatus({ ...who, ...(Object.keys(attachmentStores).length ? { attachmentStores } : {}) },
      { ...input, ...(attachments ? { attachments } : {}) });
    return { status: publicStatus(published.status), replayed: published.replayed, ...(published.duplicate ? { duplicate: true } : {}),
      ...(published.superseded ? { superseded: publicStatus(published.superseded) } : {}) };
  }, 'the status store failed while publishing; the status (and any supersede) may have been stored in part. '
    + 'Repeat the same call with the same request_key to complete it without a duplicate, or check with fleet_status_get.'));

  server.registerTool('fleet_status_close', {
    description: 'Close one of your own statuses with a short reason, e.g. a question that is no longer needed or was answered another way. Closing does not notify '
      + 'the Owner. You cannot close another agent\'s status.',
    inputSchema: { status_id: z.string(), reason: z.string().describe('Why it is closed, one line.') },
  }, async (args, extra) => run(extra, bound => {
    const closed = closeStatus(author({ ...bound, task: undefined }), args.status_id, args.reason);
    return { status: publicStatus(closed.status), changed: closed.changed };
  }, 'the status store failed while closing; the status may or may not be closed. Check with fleet_status_get; closing again is safe.'));

  server.registerTool('fleet_status_get', {
    description: 'Read one of your own statuses, including a question\'s current state and the Owner\'s answer when there is one.',
    inputSchema: { status_id: z.string() },
  }, async (args, extra) => run(extra, bound => {
    const who = author({ ...bound, task: undefined });
    const status = findStatus(args.status_id);
    if (!status) throw new StatusError('not_found', `status ${args.status_id} not found`);
    if(status.personal && status.personal.scope!==who.personal?.scope)throw new StatusError('forbidden','different conversation');
    if (status.author.identity_cid !== canonicalAddress(who.identityCid)) throw new StatusError('forbidden', 'an agent can read only its own statuses');
    return { status: publicStatus(status) };
  }, 'the status store could not be read; nothing was changed.'));
}
