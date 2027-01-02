import { agentId } from './fixtures/agent-id.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { acknowledgeTaskProgress, activateTask, blockTask, contributionUnread, createTask, getTask, startTask, tasksDir } from '../src/rooms-tasks/task-state.js';
import { appendTaskProgress } from '../src/rooms-tasks/task-progress.js';
import { storeLegacyReview } from './fixtures/legacy-review.js';
import { listTaskContributions } from '../src/rooms-tasks/task-contributions.js';
import { listFeed, markFeedItemSeen } from '../src/statuses/status-feed.js';
import { askAboutMission, askBlock, askingAgent } from '../src/statuses/mission-questions.js';
import { deleteTaskStatuses, publishStatus, recordAnswer, statusesDir, StatusError } from '../src/statuses/status-store.js';
const recordAnswerFor = (id: string) => recordAnswer(id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });

const DEV = agentId('dev') + '@' + 'd'.repeat(64), HELPER = agentId('helper') + '@' + 'e'.repeat(64), ASSISTANT = agentId('Assistant') + '@' + 'a'.repeat(64);
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  mkdirSync('.test-artifacts', { recursive: true });
  process.env.OURS_FLEET_HOME = mkdtempSync(join('.test-artifacts', 'status-projection-'));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; });

const agentAuthor = { kind: 'agent', role: 'dev-1', identity_cid: DEV, surface: 'mcp' } as const;
function mission() {
  const task = createTask({ title: 'Mission', origin: { type: 'cli' }, start: false });
  // A package of an earlier Fleet is in no feed and in no count.
  storeLegacyReview(task.task_id, '# Ready for review\n\nbody');
  const question = publishStatus({ identityCid: DEV, role: 'dev-1', taskId: task.task_id },
    { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }).status;
  const entry = appendTaskProgress(task.task_id, { text: 'PR opened: https://example.test/pr/1\nsecond line', author: agentAuthor }).entry;
  const standalone = publishStatus({ identityCid: HELPER, role: 'helper' }, { kind: 'update', title: 'Elsewhere', body: '' }).status;
  return { task, question, entry, standalone };
}

it('the mission feed shows its agents\' statuses plus Progress, chronologically and without copying them', () => {
  const { task, question, entry, standalone } = mission();
  const feed = listFeed({ kind: 'mission', taskId: task.task_id });
  expect(feed.items.map(item => [item.kind, item.status_id])).toEqual([
    ['question', question.status_id], ['progress', `progress:${task.task_id}:${entry.id}`]]);
  expect(feed.items[1]).toMatchObject({ title: 'PR opened: https://example.test/pr/1 second line', revision: 1, seen: false, state: 'active',
    author: { role: 'dev-1', identity_cid: DEV }, projected: { task_title: 'Mission', entry_id: entry.id } });
  expect(feed).toMatchObject({ total: 2, unseen: 2, opens_at: question.status_id });
  // Global includes everything; the agent scope includes the agent's own Progress; nothing was copied into the status store.
  expect(listFeed({ kind: 'global' }).items.map(item => item.status_id)).toContain(standalone.status_id);
  expect(listFeed({ kind: 'agent', identityCid: DEV }).items.map(item => item.kind)).toEqual(['question', 'progress']);
  expect(existsSync(join(statusesDir(), DEV))).toBe(true);
  expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.filter(item => item.projected)).toHaveLength(1);
});

it('seen in the feed and read on the task page are the same marker, both ways', () => {
  const { task, entry } = mission();
  const progressId = `progress:${task.task_id}:${entry.id}`;
  expect(markFeedItemSeen(progressId, 1)).toEqual({ seen: true });
  expect(contributionUnread(getTask(task.task_id)).progress).toBe(0);
  expect(listTaskContributions().items.find(item => item.kind === 'progress')!.unread).toBe(false);
  // Read on the task page first: the feed shows it seen.
  const second = appendTaskProgress(task.task_id, { text: 'Second milestone', author: agentAuthor }).entry;
  expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.find(item => item.status_id.endsWith(second.id))!.seen).toBe(false);
  acknowledgeTaskProgress(task.task_id, [second.id]);
  expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.find(item => item.status_id.endsWith(second.id))!.seen).toBe(true);
  // An App from before the change may still report a package it had loaded; that changes nothing.
  expect(markFeedItemSeen(`review:${task.task_id}`, 1)).toEqual({ seen: true });
});

it('a room holds exactly what belongs to its mission, newest first and in pages, with the questions others ask about it', () => {
  const { task, question, entry, standalone } = mission();
  const path = join(tasksDir(), `${task.task_id}.json`), record = JSON.parse(readFileSync(path, 'utf8'));
  // The helper is a member, so the mission feed lists what it published outside any mission; the room does not.
  record.member_roles = [{ name: 'helper', slot: 'helper', cowork_role: 'member', identity_cid: HELPER }];
  writeFileSync(path, JSON.stringify(record));
  expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.map(item => item.status_id)).toContain(standalone.status_id);
  const other = createTask({ title: 'Other', origin: { type: 'cli' }, start: false });
  appendTaskProgress(other.task_id, { text: 'Elsewhere', author: agentAuthor });
  const assistant = { identityCid: ASSISTANT, role: 'Assistant' };
  publishStatus(assistant, { kind: 'question', title: 'Private', body: '', interaction: { mode: 'text' } });
  const asked = askAboutMission(assistant, task.task_id, { title: 'Which region?', body: 'EU or US', interaction: { mode: 'text' } }, 'ask-1');
  expect(asked.outcome).toBe('asked');
  expect(askAboutMission(assistant, task.task_id, { title: 'Which region?', body: 'EU or US', interaction: { mode: 'text' } }, 'ask-1')).toMatchObject({ outcome: 'open', status: { status_id: asked.status.status_id } });
  // A block the Assistant reports asks in its name about the mission too.
  startTask(task.task_id); activateTask(task.task_id); blockTask(task.task_id, 'Which licence?');
  const blocked = askBlock(askingAgent({ role: 'Assistant', identity_cid: ASSISTANT }, task.task_id), task.task_id, 'Which licence?').status;
  const room = () => listFeed({ kind: 'room', taskId: task.task_id });
  const expected = [blocked.status_id, asked.status.status_id, `progress:${task.task_id}:${entry.id}`, question.status_id];
  expect(room().items.map(item => item.status_id).sort()).toEqual([...expected].sort());
  expect(room().items.map(item => item.created_at)).toEqual(room().items.map(item => item.created_at).sort().reverse());
  expect(room()).toMatchObject({ total: 4, unseen: 4, opens_at: room().items.at(-1)!.status_id, open_questions: expect.arrayContaining([blocked.status_id, asked.status.status_id, question.status_id]) });
  // Pages continue with older ones.
  const first = listFeed({ kind: 'room', taskId: task.task_id }, { limit: 3 }), rest = listFeed({ kind: 'room', taskId: task.task_id }, { limit: 3, after: first.next_after! });
  expect([...first.items, ...rest.items].map(item => item.status_id)).toEqual(room().items.map(item => item.status_id));
  expect(rest.next_after).toBeNull();
  // The answer belongs to the agent that asked.
  const answered = recordAnswerFor(asked.status.status_id);
  expect(answered.status.author.identity_cid).toBe(ASSISTANT);
  expect(room().items.find(item => item.status_id === asked.status.status_id)).toMatchObject({ answered: true, awaits_owner: false });
  // A publisher can never name a mission itself, and a deleted mission takes its questions along.
  expect(() => publishStatus(assistant, { kind: 'question', title: 'x', body: '', interaction: { mode: 'text' }, task_id: task.task_id })).toThrow(StatusError);
  deleteTaskStatuses(task.task_id);
  expect(room().items.map(item => item.kind)).toEqual(['progress']);
});

it('refuses unknown or malformed projected identities and impossible revisions', () => {
  const { task, entry } = mission();
  for (const [id, revision] of [[`progress:${task.task_id}:${entry.id}`, 2], [`progress:${task.task_id}`, 1],
    ['progress:0000000000000000z:x', 1]] as const)
    expect(() => markFeedItemSeen(id, revision), id).toThrow(StatusError);
});

it('an unreadable task record is reported, never certified as caught up; readable items stay available', () => {
  const { task, question } = mission();
  const other = createTask({ title: 'Readable', origin: { type: 'cli' }, start: false });
  appendTaskProgress(other.task_id, { text: 'Readable milestone', author: agentAuthor });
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
