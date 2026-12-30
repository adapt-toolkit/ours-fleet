import { agentId } from './fixtures/agent-id.mjs';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { acknowledgeTaskReview, contributionUnread, createTask, getTask, tasksDir } from '../src/rooms-tasks/task-state.js';
import { appendTaskProgress, clearTaskReview, setTaskReviewMarkdown } from '../src/rooms-tasks/task-review.js';
import { listTaskContributions } from '../src/rooms-tasks/task-contributions.js';
import { listFeed, markFeedItemSeen } from '../src/statuses/status-feed.js';
import { publishStatus, recordAnswer, statusesDir, StatusError } from '../src/statuses/status-store.js';
const recordAnswerFor = (id: string) => recordAnswer(id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });

const DEV = agentId('dev') + '@' + 'd'.repeat(64), HELPER = agentId('helper') + '@' + 'e'.repeat(64);
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  mkdirSync('.test-artifacts', { recursive: true });
  process.env.OURS_FLEET_HOME = mkdtempSync(join('.test-artifacts', 'status-projection-'));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; });

const agentAuthor = { kind: 'agent', role: 'dev-1', identity_cid: DEV, surface: 'mcp' } as const;
const operator = { kind: 'local_control', surface: 'cli' } as const;
function mission() {
  const task = createTask({ title: 'Mission', origin: { type: 'cli' }, start: false });
  const question = publishStatus({ identityCid: DEV, role: 'dev-1', taskId: task.task_id },
    { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }).status;
  const entry = appendTaskProgress(task.task_id, { text: 'PR opened: https://example.test/pr/1\nsecond line', author: agentAuthor }).entry;
  const standalone = publishStatus({ identityCid: HELPER, role: 'helper' }, { kind: 'update', title: 'Elsewhere', body: '' }).status;
  setTaskReviewMarkdown(task.task_id, { markdown: '# Ready for review\n\nbody', expectedMarkdown: '', author: operator });
  return { task, question, entry, standalone };
}

it('the mission feed shows its agents\' statuses plus To Review, never Progress, chronologically and without copying them', () => {
  const { task, question, entry, standalone } = mission();
  const feed = listFeed({ kind: 'mission', taskId: task.task_id });
  expect(feed.items.map(item => [item.kind, item.status_id])).toEqual([
    ['question', question.status_id], ['review', `review:${task.task_id}`]]);
  expect(feed.items[1]).toMatchObject({ title: 'Ready for review', revision: 1, seen: false, projected: { task_title: 'Mission' } });
  expect(feed.items[1]).not.toHaveProperty('author');
  expect(feed).toMatchObject({ total: 2, unseen: 2, opens_at: question.status_id });
  // The entry stays on the mission, and is addressable by no feed scope or status ID.
  expect(getTask(task.task_id).progress).toEqual([entry]);
  expect(() => markFeedItemSeen(`progress:${task.task_id}:${entry.id}`, 1)).toThrow(StatusError);
  expect(listFeed({ kind: 'global' }).items.some(item => item.kind === 'progress')).toBe(false);
  expect(listFeed({ kind: 'global' }).items.map(item => item.status_id)).toContain(standalone.status_id);
  expect(listFeed({ kind: 'agent', identityCid: DEV }).items.map(item => item.kind)).toEqual(['question']);
  expect(existsSync(join(statusesDir(), DEV))).toBe(true);
  expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.filter(item => item.projected)).toHaveLength(1);
});

it('seen in the feed and read on the task page are the same marker, both ways', () => {
  const { task } = mission();
  const seen = () => listFeed({ kind: 'mission', taskId: task.task_id }).items.find(item => item.kind === 'review')!.seen;
  expect(markFeedItemSeen(`review:${task.task_id}`, 1)).toEqual({ seen: true });
  expect(contributionUnread(getTask(task.task_id)).review).toBe(false);
  expect(listTaskContributions().items[0]!.unread).toBe(false);
  // Read on the task page first: the feed shows it seen.
  setTaskReviewMarkdown(task.task_id, { markdown: '# Revised', expectedMarkdown: '# Ready for review\n\nbody', author: agentAuthor });
  expect(seen()).toBe(false);
  acknowledgeTaskReview(task.task_id, 2);
  expect(seen()).toBe(true);
});

it('a new review revision raises the status revision and makes it unseen again; a cleared package shows cleared', () => {
  const { task } = mission();
  markFeedItemSeen(`review:${task.task_id}`, 1);
  setTaskReviewMarkdown(task.task_id, { markdown: '# Revised', expectedMarkdown: '# Ready for review\n\nbody', author: agentAuthor });
  const revised = listFeed({ kind: 'mission', taskId: task.task_id }).items.find(item => item.kind === 'review')!;
  expect(revised).toMatchObject({ status_id: `review:${task.task_id}`, revision: 2, seen: false, title: 'Revised', author: { role: 'dev-1' } });
  clearTaskReview(task.task_id, { expectedRevision: 2, author: operator });
  expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.find(item => item.kind === 'review')).toMatchObject({ state: 'cleared', revision: 3, seen: true });
  expect(listFeed({ kind: 'mission', taskId: task.task_id }, { eligible: true }).items.map(item => item.kind)).toEqual(['question']);
});

it('refuses unknown or malformed projected identities and impossible revisions', () => {
  const { task, entry } = mission();
  for (const [id, revision] of [[`progress:${task.task_id}:${entry.id}`, 2], [`review:${task.task_id}`, 9], [`progress:${task.task_id}`, 1],
    [`review:${task.task_id}:x`, 1], ['progress:0000000000000000z:x', 1]] as const)
    expect(() => markFeedItemSeen(id, revision), id).toThrow(StatusError);
});

it('an unreadable task record is reported, never certified as caught up; readable items stay available', () => {
  const { task, question } = mission();
  const other = createTask({ title: 'Readable', origin: { type: 'cli' }, start: false });
  setTaskReviewMarkdown(other.task_id, { markdown: 'Readable package', expectedMarkdown: '', author: agentAuthor });
  // Everything readable is seen or answered.
  for (const item of listFeed({ kind: 'global' }).items) if (item.projected || item.kind !== 'question') markFeedItemSeen(item.status_id, item.revision);
  recordAnswerFor(question.status_id);
  expect(listFeed({ kind: 'global' })).toMatchObject({ caught_up: true, unavailable_tasks: 0 });
  writeFileSync(join(tasksDir(), `${task.task_id}.json`), '{ not json');
  const feed = listFeed({ kind: 'global' });
  expect(feed).toMatchObject({ caught_up: false, unavailable_tasks: 1 });
  expect(feed.items.map(item => item.status_id)).toEqual(expect.arrayContaining([question.status_id, expect.stringContaining(other.task_id)]));
  expect(listFeed({ kind: 'mission', taskId: other.task_id })).toMatchObject({ caught_up: false, unavailable_tasks: 1 });
});
