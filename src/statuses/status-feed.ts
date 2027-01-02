import { welcomeFeed } from './welcome-feed.js';
import { canonicalAddress } from '../ours-address.js';
/**
 * Feed queries over Fleet's statuses: one chronological sequence (oldest first, D3) per scope.
 *
 * - global: every status;
 * - agent: the statuses of one author identity CID;
 * - mission: every status whose mission (taken from the author's task binding) is the task, of every kind,
 *   including questions; mission Progress is added by the task projection;
 * - room: what the Owner sees between the messages of a mission's room: exactly the statuses and questions of that
 *   mission and its Progress, newest first. What its members publish outside the mission is not in it.
 *
 * Items are summaries; the full status is read by ID. The listing reports where the feed opens: the oldest unseen
 * status, else the newest (caught up).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { acknowledgeTaskProgress, getTask, TaskStateError } from '../rooms-tasks/task-state.js';
import { listAssociations } from '../application/session-missions.js';
import type { RoomLayoutState } from '../rooms-tasks/layout.js';
import { layoutRunPath } from '../rooms-tasks/layout-service.js';
import { TASK_TERMINAL_STATES } from '../rooms-tasks/types.js';
import { allTaskContributions, taskContribution, type ContributionItem } from '../rooms-tasks/task-contributions.js';
import { canonicalCid, listAllStatuses, listAuthorStatuses, markStatusSeen, statusAwaitsOwner, statusSeen, StatusError, type StatusRecord } from './status-store.js';

export type FeedScope = { kind: 'global' } | { kind: 'agent'; identityCid: string } | { kind: 'mission'; taskId: string } | { kind: 'room'; taskId: string };
export interface FeedItem {
  source: 'fleet';
  status_id: string;
  kind: string;
  title: string;
  /** Projected items written by the local operator have no agent author. */
  author?: { identity_cid?: string; role: string; display_name?: string };
  task_id?: string;
  revision: number;
  state: StatusRecord['state'];
  /**
   * A Progress entry, referred to, never copied: its full content and files are read from the existing task routes, and its seen state is the task's read marker.
   */
  projected?: { task_title: string; mission_key?: string; entry_id: string; result?: true; file_count?: number };
  answered: boolean;
  /** A harness permission request: native identity, the harness's options and, once ended, its resolution. */
  permission?: StatusRecord['permission'];
  /** Where the accepted answer stands with the agent: every surface shows the same delivery state. */
  answer_delivery?: { state: 'pending' | 'delivered' | 'not_delivered'; at: string; reason?: string };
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
  if (query.scope === 'mission' || query.scope === 'room') {
    if (typeof query.task !== 'string' || !TASK_ID.test(query.task) || query.agent !== undefined) throw new StatusError('invalid_request', `the ${query.scope} scope needs task=<task ID>`);
    return { kind: query.scope, taskId: query.task };
  }
  throw new StatusError('invalid_request', 'scope must be global, agent, mission or room');
}

/**
 * Which items a scope holds. A mission holds every status bound to it plus the statuses its current members published
 * outside any mission (for example a permanent member's permission request), never their other missions' statuses.
 */
function inScope(scope: FeedScope): (item: FeedItem) => boolean {
  if (scope.kind === 'global') return () => true;
  if (scope.kind === 'agent') return item => item.author?.identity_cid === scope.identityCid;
  if (scope.kind === 'room') return item => item.task_id === scope.taskId;
  const members = missionMembers(scope.taskId);
  return item => item.task_id === scope.taskId
    || (item.task_id === undefined && !item.projected && !!item.author?.identity_cid && members.has(item.author.identity_cid));
}
/**
 * The identities in a mission now. A single-room mission records its members on the task; a layout mission has them in
 * its layout run. Attached sessions are in neither: each has its own link. Once a mission has ended, its permanent
 * agents and sessions work elsewhere, so what they publish then is not its news.
 */
function missionMembers(taskId: string): Set<string> {
  let task: ReturnType<typeof getTask>;
  try { task = getTask(taskId); }
  catch { return new Set(); }
  const cids = (task.member_roles ?? []).map(member => member.identity_cid);
  if (!TASK_TERMINAL_STATES.includes(task.state))
    cids.push(...layoutMembers(task.layout?.run_id), ...listAssociations({ skipUnreadable: true })
      .filter(link => link.taskId === taskId && (link.state === 'attached' || link.state === 'leaving')).map(link => link.cid));
  return new Set(cids.filter(Boolean).map(canonicalAddress));
}
function layoutMembers(runId: string | undefined): string[] {
  if (!runId) return [];
  // Not opened yet, or unreadable: the mission's own statuses are still listed.
  try {
    const run = JSON.parse(readFileSync(layoutRunPath(runId), 'utf8')) as RoomLayoutState;
    return Object.values(run.participants).flatMap(member => member.instance?.cid && !member.removed ? [member.instance.cid] : []);
  } catch { return []; }
}

/** A mission Progress entry as a projected status; its ID follows the task record. */
export function projectedItem(item: ContributionItem): FeedItem {
  return {
    source: 'fleet', status_id: `progress:${item.task_id}:${item.entry_id}`, kind: item.kind,
    title: item.excerpt, ...(item.author ? { author: item.author } : {}), task_id: item.task_id, revision: 1, state: 'active',
    answered: false, awaits_owner: false, seen: !item.unread, created_at: item.at, updated_at: item.at,
    projected: { task_title: item.task_title, ...(item.mission_key ? { mission_key: item.mission_key } : {}), entry_id: item.entry_id,
      ...(item.result ? { result: true } : {}), ...(item.file_count ? { file_count: item.file_count } : {}) },
  };
}

const PROJECTED = /^progress:([0-9a-z]{9}[0-9a-f]{8}):(.+)$/;
/**
 * Mark a feed item seen at `revision`. Native statuses keep their own seen revision; Progress uses the
 * task's read markers, so the task page and the Notifications screen see the same state.
 */
export function exactProjectedItem(statusId: string): ContributionItem | undefined {
  const match = PROJECTED.exec(statusId);
  return match ? taskContribution(match[1]!, match[2]!) : undefined;
}

export function markFeedItemSeen(statusId: string, revision: number): { seen: boolean } {
  // An App from before To review was removed may still show a package it had loaded.
  if (/^review:/.test(statusId)) return { seen: true };
  const match = PROJECTED.exec(statusId);
  if (!match) return { seen: markStatusSeen(statusId, revision).seen };
  if (revision !== 1) throw new StatusError('invalid_request', 'a Progress entry has revision 1');
  try { acknowledgeTaskProgress(match[1]!, [match[2]!]); }
  catch (error) {
    if (error instanceof TaskStateError) throw new StatusError(/not found/.test(error.message) ? 'not_found' : 'conflict', error.message);
    throw error;
  }
  const item = exactProjectedItem(statusId);
  if (!item) throw new StatusError('not_found', `status ${statusId} not found`);
  return { seen: !item.unread };
}

export function feedItem(status: StatusRecord): FeedItem {
  return {
    source: 'fleet', status_id: status.status_id, kind: status.kind, title: status.title, author: status.author,
    // A question about a mission is listed with that mission, whoever asks it.
    ...(status.task_id ?? status.about ? { task_id: status.task_id ?? status.about!.task_id } : {}), revision: status.revision, state: status.state,
    answered: !!status.answer, ...(status.permission ? { permission: status.permission } : {}),
    ...(status.answer ? { answer_delivery: { state: status.answer.delivery.state, at: status.answer.delivery.at,
      ...(status.answer.delivery.state === 'not_delivered' ? { reason: status.answer.delivery.reason } : {}) } } : {}),
    awaits_owner: statusAwaitsOwner(status), seen: statusSeen(status),
    created_at: status.created_at, updated_at: status.updated_at,
  };
}

function unseenFrom(unseen: FeedItem[]) {
  const groups = new Map<string, { identity_cid: string; kind: string; count: number }>();
  for (const item of unseen) {
    const identity_cid = item.author?.identity_cid;
    if (item.projected || !identity_cid) continue;
    const key = JSON.stringify([identity_cid, item.kind]);
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { identity_cid, kind: item.kind, count: 1 });
  }
  return [...groups.values()];
}

/**
 * One page, oldest first (a room: newest first); `after` continues after a returned status ID. Totals cover the whole scope.
 *
 * `eligible` lists only what still needs the Owner: unseen informational statuses and open questions or pending
 * requests (both stay unseen until resolved). Totals, `opens_at` and pages then cover that set, so a feed opens at its
 * first item and counts it, never the history already read. `after` stays a position in the whole scope: a status that
 * became seen (and left the eligible set) still continues the listing after it.
 */
export function listFeed(scope: FeedScope, options: { after?: string; limit?: number; eligible?: boolean } = {}): {
  items: FeedItem[]; next_after: string | null; total: number; unseen: number; open_questions: string[]; opens_at: string | null; caught_up: boolean;
  /**
   * The unseen native statuses of the whole scope, on this page or not, by author and kind: what an App needs to
   * count news per agent. Projected mission items (the missions' own counts) and the product's cards are not in it.
   */
  unseen_from: { identity_cid: string; kind: string; count: number }[];
  /** Task records that could not be read: their Progress items are missing, so the feed is incomplete. */
  unavailable_tasks: number;
  /**
   * Changes whenever any item in the scope changes, on this page or not. A live view of the first page therefore still
   * signals a change to an item further back (for example its answer delivery), and a client reloads what it shows.
   */
  scope_version: string;
  /** Present when the listing holds only the eligible set. */
  eligible?: true;
} {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FEED_PAGE_MAX) throw new StatusError('invalid_request', `limit must be 1-${FEED_PAGE_MAX}`);
  // One chronological sequence of native statuses and projected mission items.
  const projected = allTaskContributions();
  // Sidebar badges request one scope per author. Read only that author's native
  // files, retaining the task projection (including its unavailable count).
  const statuses = scope.kind === 'agent' ? listAuthorStatuses(scope.identityCid) : listAllStatuses();
  const scoped = [...statuses.map(feedItem), ...projected.items.map(projectedItem), ...(scope.kind === 'global' ? welcomeFeed() : [])].filter(inScope(scope))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.status_id.localeCompare(b.status_id));
  if (scope.kind === 'room') scoped.reverse();
  let from = 0;
  if (options.after !== undefined) {
    from = scoped.findIndex(item => item.status_id === options.after) + 1;
    if (!from) throw new StatusError('invalid_request', 'after must be a status ID in this scope');
  }
  const listed = scoped.map((item, position) => ({ item, position })).filter(({ item }) => !options.eligible || !item.seen || item.awaits_owner);
  const all = listed.map(({ item }) => item);
  // The first listed item at or after the position following `after` in the whole scope.
  const start = listed.findIndex(({ position }) => position >= from);
  const page = start < 0 ? [] : all.slice(start, start + limit);
  const unseen = all.filter(item => !item.seen);
  // Always the oldest one waiting, and the newest status when nothing waits.
  const waits = (item: FeedItem) => !item.seen || item.awaits_owner, newestFirst = scope.kind === 'room';
  const pending = (newestFirst ? [...all].reverse() : all).find(waits);
  return {
    items: page, next_after: start >= 0 && start + page.length < all.length ? page.at(-1)!.status_id : null,
    total: all.length, unseen: unseen.length, unseen_from: unseenFrom(unseen),
    open_questions: all.filter(item => item.awaits_owner).map(item => item.status_id),
    opens_at: pending?.status_id ?? all.at(newestFirst ? 0 : -1)?.status_id ?? null,
    // Never "caught up" while mission content could not be loaded.
    caught_up: !pending && projected.unavailable === 0,
    unavailable_tasks: projected.unavailable,
    scope_version: createHash('sha256').update(JSON.stringify(all)).digest('hex').slice(0, 32),
    ...(options.eligible ? { eligible: true as const } : {}),
  };
}
