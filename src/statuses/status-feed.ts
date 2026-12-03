/**
 * Feed queries over Fleet's statuses: one chronological sequence (oldest first, D3) per scope.
 *
 * - global: every status;
 * - agent: the statuses of one author identity CID;
 * - mission: every status whose mission (taken from the author's task binding) is the task, of every kind,
 *   including questions; mission Progress and To Review are added by the task projection.
 *
 * Items are summaries; the full status is read by ID. The listing reports where the feed opens: the oldest unseen
 * status, else the newest (caught up).
 */
import { canonicalCid, listAllStatuses, statusAwaitsOwner, statusSeen, StatusError, type StatusRecord } from './status-store.js';

export type FeedScope = { kind: 'global' } | { kind: 'agent'; identityCid: string } | { kind: 'mission'; taskId: string };
export interface FeedItem {
  source: 'fleet';
  status_id: string;
  kind: string;
  title: string;
  author: StatusRecord['author'];
  task_id?: string;
  revision: number;
  state: StatusRecord['state'];
  answered: boolean;
  /** An open question the Owner has not answered yet. */
  awaits_owner: boolean;
  seen: boolean;
  created_at: string;
  updated_at: string;
}
export const FEED_PAGE_MAX = 200;

const TASK_ID = /^[A-Za-z0-9_-]{1,120}$/;

export function feedScope(query: { scope?: unknown; agent?: unknown; task?: unknown }): FeedScope {
  if (query.scope === undefined || query.scope === 'global') {
    if (query.agent !== undefined || query.task !== undefined) throw new StatusError('invalid_request', 'the global scope takes no agent or task');
    return { kind: 'global' };
  }
  if (query.scope === 'agent') {
    if (typeof query.agent !== 'string' || query.task !== undefined) throw new StatusError('invalid_request', 'the agent scope needs agent=<identity CID>');
    try { return { kind: 'agent', identityCid: canonicalCid(query.agent) }; }
    catch { throw new StatusError('invalid_request', 'agent must be an identity CID'); }
  }
  if (query.scope === 'mission') {
    if (typeof query.task !== 'string' || !TASK_ID.test(query.task) || query.agent !== undefined) throw new StatusError('invalid_request', 'the mission scope needs task=<task ID>');
    return { kind: 'mission', taskId: query.task };
  }
  throw new StatusError('invalid_request', 'scope must be global, agent or mission');
}

const inScope = (scope: FeedScope) => (status: StatusRecord) =>
  scope.kind === 'global' || (scope.kind === 'agent' ? status.author.identity_cid === scope.identityCid : status.task_id === scope.taskId);

export function feedItem(status: StatusRecord): FeedItem {
  return {
    source: 'fleet', status_id: status.status_id, kind: status.kind, title: status.title, author: status.author,
    ...(status.task_id ? { task_id: status.task_id } : {}), revision: status.revision, state: status.state,
    answered: !!status.answer, awaits_owner: statusAwaitsOwner(status), seen: statusSeen(status),
    created_at: status.created_at, updated_at: status.updated_at,
  };
}

/** One chronological page; `after` continues after a returned status ID. Totals cover the whole scope. */
export function listFeed(scope: FeedScope, options: { after?: string; limit?: number } = {}): {
  items: FeedItem[]; next_after: string | null; total: number; unseen: number; open_questions: string[]; opens_at: string | null; caught_up: boolean;
} {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FEED_PAGE_MAX) throw new StatusError('invalid_request', `limit must be 1-${FEED_PAGE_MAX}`);
  const all = listAllStatuses().filter(inScope(scope)).map(feedItem);
  let start = 0;
  if (options.after !== undefined) {
    start = all.findIndex(item => item.status_id === options.after) + 1;
    if (!start) throw new StatusError('invalid_request', 'after must be a status ID in this scope');
  }
  const page = all.slice(start, start + limit);
  const unseen = all.filter(item => !item.seen);
  return {
    items: page, next_after: start + page.length < all.length ? page.at(-1)!.status_id : null,
    total: all.length, unseen: unseen.length,
    open_questions: all.filter(item => item.awaits_owner).map(item => item.status_id),
    opens_at: unseen[0]?.status_id ?? all.at(-1)?.status_id ?? null,
    caught_up: unseen.length === 0,
  };
}
