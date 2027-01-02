import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentId } from './fixtures/agent-id.mjs';
import { storeLegacyReview } from './fixtures/legacy-review.js';
import { activateTask, blockTask, cancelTask, completeTask, createTask, reviewTask, unblockTask } from '../src/rooms-tasks/task-state.js';
import { askAboutMission, askBlock, askingAgent, blockAsksOwner, publishInputRequest } from '../src/statuses/mission-questions.js';
import { listFeed } from '../src/statuses/status-feed.js';
import { closeStatus, deleteTaskStatuses, findStatus, listAllStatuses, pendingStatusNotifications, publishStatus, recordAnswer, type StatusRecord } from '../src/statuses/status-store.js';

const A = `${agentId('Assistant')}@${'a1'.repeat(32)}`, D = `${agentId('Dev')}@${'a1'.repeat(32)}`;
const assistant = { role: 'Assistant', identityCid: A };
const open = () => listAllStatuses().filter(status => status.kind === 'question' && status.state === 'active' && !status.answer);
const answer = (status: StatusRecord, at: Date, input = { selection: ['yes'] } as { selection?: string[]; text?: string }) =>
  recordAnswer(status.status_id, { expectedRevision: status.revision, submissionId: `submission-${status.status_id.slice(-8)}`, ...input }, at);
const mission = () => { const { task_id } = createTask({ title: 'Ship the importer', origin: { type: 'cli' } }); activateTask(task_id); return task_id; };

let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  mkdirSync('.test-artifacts', { recursive: true });
  process.env.OURS_FLEET_HOME = mkdtempSync(join('.test-artifacts', 'mission-questions-'));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; });

it('asks nothing by itself when a mission moves to Review, and shows no package of an earlier Fleet', () => {
  const id = mission();
  storeLegacyReview(id, '# Importer\n\nReads CSV. PR #7 is green.');
  reviewTask(id);
  expect(listFeed({ kind: 'mission', taskId: id }).items).toEqual([]);
  expect(listAllStatuses()).toEqual([]);
});

it('leaves only the newest question in what waits for the Owner, and nothing of a deleted mission', () => {
  const id = mission(), waiting = () => listFeed({ kind: 'mission', taskId: id }, { eligible: true }).items.filter(item => item.kind === 'question').map(item => item.status_id);
  blockTask(id, 'Which licence?');
  const first = askBlock(assistant, id, 'Which licence?').status;
  const again = publishStatus(assistant, { kind: 'question', title: 'Which licence, please?', body: '', interaction: { mode: 'text' }, supersedes: first.status_id }).status;
  expect(waiting()).toEqual([again.status_id]);
  unblockTask(id);
  expect(waiting()).toEqual([]);
  // One its author closed stays news until it was displayed.
  const own = publishStatus({ role: 'Dev', identityCid: D, taskId: id }, { kind: 'question', title: 'Which region?', body: '', interaction: { mode: 'text' } }).status;
  closeStatus({ role: 'Dev', identityCid: D }, own.status_id, 'not needed');
  expect(waiting()).toEqual([own.status_id]);
  const unrelated = publishStatus(assistant, { kind: 'update', title: 'Else', body: '' }).status;
  expect(deleteTaskStatuses(id)).toBe(3);
  expect(listAllStatuses().map(status => status.status_id)).toEqual([unrelated.status_id]);
});

it('asks once when two processes do the same step at the same time', async () => {
  const id = mission();
  blockTask(id, 'Which licence?');
  const code = `import { askBlock } from ${JSON.stringify(pathToFileURL(resolve('dist/statuses/mission-questions.js')).href)}; askBlock(${JSON.stringify(assistant)}, ${JSON.stringify(id)}, 'Which licence?');`;
  await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env: process.env })));
  expect(listAllStatuses()).toHaveLength(1);
});

it('is not silenced by another question about the same mission', () => {
  const id = mission();
  askAboutMission(assistant, id, { title: 'CSV or XLSX?', body: 'Pick one.', interaction: { mode: 'text' } }, 'format');
  publishStatus({ role: 'Dev', identityCid: D, taskId: id }, { kind: 'question', title: 'Which region?', body: '', interaction: { mode: 'text' } });
  blockTask(id, 'Which licence?');
  expect(askBlock(assistant, id, 'Which licence?').outcome).toBe('asked');
  expect(open().map(status => status.about?.what ?? 'own').sort()).toEqual(['block', 'own', 'question']);
  // Review ends the block, so its question goes with it; the others still wait.
  reviewTask(id);
  expect(open().map(status => status.about?.what ?? 'own').sort()).toEqual(['own', 'question']);
});

it('closes the question of a block when it is over or has another reason, and withdraws its notification', () => {
  const id = mission();
  blockTask(id, 'Which licence?');
  const first = askBlock(assistant, id, 'Which licence?').status;
  blockTask(id, 'Which licence?');
  expect(askBlock(assistant, id, 'Which licence?', true)).toMatchObject({ outcome: 'open', status: { status_id: first.status_id } });
  blockTask(id, 'Which domain?');
  expect(findStatus(first.status_id)).toMatchObject({ state: 'closed' });
  expect(pendingStatusNotifications().find(status => status.status_id === first.status_id)!.notification_events!.at(-1)).toMatchObject({ op: 'resolve' });
  const second = askBlock(assistant, id, 'Which domain?').status;
  answer(second, new Date(), { text: 'ours.network' });
  blockTask(id, 'Which domain?');
  expect(askBlock(assistant, id, 'Which domain?', true).outcome).toBe('answered');
  unblockTask(id);
  expect(findStatus(second.status_id)).toMatchObject({ state: 'active', answer: { text: 'ours.network' } });
  // Blocked anew for the same reason is a new question.
  blockTask(id, 'Which domain?');
  expect(askBlock(assistant, id, 'Which domain?').outcome).toBe('asked');
});

it.each([['accepted in the App', completeTask], ['cancelled', cancelTask]] as const)('leaves no open question behind when the mission is %s', (_name, end) => {
  const id = mission(), other = mission();
  if (end === completeTask) reviewTask(id);
  blockTask(other, 'Which licence?'); askBlock(assistant, other, 'Which licence?');
  publishStatus({ role: 'Dev', identityCid: D, taskId: id }, { kind: 'question', title: 'Which region?', body: '', interaction: { mode: 'text' } });
  end(id);
  expect(open().map(status => status.about?.task_id)).toEqual([other]);
});

it('keeps what a question is about when it is asked again, and never brings back a settled one', () => {
  const id = mission();
  blockTask(id, 'Which licence?');
  const { status } = askBlock(assistant, id, 'Which licence?');
  const text = { kind: 'question', title: 'Which licence, please?', body: '', interaction: { mode: 'text' } };
  const again = publishStatus(assistant, { ...text, supersedes: status.status_id, request_key: 'again-1' }).status;
  expect(again.about).toEqual(status.about);
  expect(askBlock(assistant, id, 'Which licence?')).toMatchObject({ outcome: 'open', status: { status_id: again.status_id } });
  // The same call repeated is still the same call; a new one about a replaced question is refused.
  expect(publishStatus(assistant, { ...text, supersedes: status.status_id, request_key: 'again-1' })).toMatchObject({ replayed: true, status: { status_id: again.status_id } });
  expect(() => publishStatus(assistant, { ...text, supersedes: status.status_id })).toThrow(`replaced by ${again.status_id}`);
  answer(again, new Date(), { text: 'yes' });
  expect(() => publishStatus(assistant, { ...text, supersedes: again.status_id })).toThrow('already_answered');
  const closed = publishStatus(assistant, text).status;
  closeStatus(assistant, closed.status_id, 'not needed');
  expect(() => publishStatus(assistant, { ...text, supersedes: closed.status_id })).toThrow('not needed');
  expect(open()).toEqual([]);
  // What a question is about is Fleet's to say, not the publisher's.
  expect(() => publishStatus(assistant, { ...text, about: { task_id: id, what: 'block' } })).toThrow('unsupported field about');
});

it('refuses an agent without a verified identity and a block that does not say who it waits for', () => {
  const id = mission();
  expect(() => askingAgent({ role: 'Assistant' }, id)).toThrow('no verified identity');
  expect(() => blockAsksOwner(undefined, true)).toThrow('say who the block waits for');
  expect(() => blockAsksOwner('someone', false)).toThrow('say who the block waits for');
  expect([blockAsksOwner('owner', true), blockAsksOwner('other', true), blockAsksOwner(undefined, false)]).toEqual([true, false, false]);
});

it('asks about a mission in the name of the agent, once per request, and closes the question when the mission ends', () => {
  const id = mission(), other = mission();
  const question = { title: 'CSV or XLSX?', body: 'CSV is ready today. I suggest CSV.', interaction: { mode: 'single', options: [{ id: 'yes', label: 'CSV' }, { id: 'no', label: 'XLSX' }] } };
  expect(() => askAboutMission(assistant, id, { ...question, interaction: { mode: 'single' } }, 'r1')).toThrow();
  expect(listAllStatuses()).toEqual([]);
  const first = askAboutMission(assistant, id, question, 'r1');
  expect(first).toMatchObject({ outcome: 'asked', status: { author: { identity_cid: A }, about: { task_id: id, what: 'question' } } });
  expect(first.status).not.toHaveProperty('task_id');
  expect(askAboutMission(assistant, id, question, 'r1')).toMatchObject({ outcome: 'open', status: { status_id: first.status.status_id } });
  // The same request ID never turns into another question; the same one about another mission is its own.
  expect(() => askAboutMission(assistant, id, { ...question, title: 'PDF?' }, 'r1')).toThrow(/request_key/);
  expect(askAboutMission(assistant, other, question, 'r1').outcome).toBe('asked');
  answer(first.status, new Date());
  expect(askAboutMission(assistant, id, question, 'r1').outcome).toBe('answered');
  const second = askAboutMission(assistant, id, question, 'r2').status;
  reviewTask(id); completeTask(id);
  expect(findStatus(second.status_id)).toMatchObject({ state: 'closed' });
  expect(open().map(status => status.about?.task_id)).toEqual([other]);
  // A retry after the end says what became of the question; it neither reopens it nor calls it open.
  expect(askAboutMission(assistant, id, question, 'r2')).toMatchObject({ outcome: 'closed', status: { status_id: second.status_id } });
  expect(askAboutMission(assistant, id, question, 'r1').outcome).toBe('answered');
  expect(() => askAboutMission(assistant, '0mmissing00000000', question, 'r3')).toThrow();
});

it.each(['finished', 'cancelled'])('refuses a new question about a %s mission, and its closed one stays closed', how => {
  const id = mission(), question = { title: 'CSV or XLSX?', body: 'Pick one.', interaction: { mode: 'text' } };
  blockTask(id, 'Which region?');
  askAboutMission(assistant, id, question, 'before');
  if (how === 'cancelled') cancelTask(id); else { unblockTask(id); reviewTask(id); completeTask(id); }
  expect(open()).toEqual([]);
  expect(() => askAboutMission(assistant, id, question, 'after')).toThrow('has ended');
  // A block that was recorded just before the end is not asked about after it either.
  expect(() => askBlock(assistant, id, 'Which region?')).toThrow('the Owner was not asked');
  expect(askAboutMission(assistant, id, question, 'before').outcome).toBe('closed');
  expect(open()).toEqual([]);
  expect(listAllStatuses()).toHaveLength(1);
});

it('turns what a harness asks inside a session into one status each, and a secret never into a text question', () => {
  const request = { key: 'thread:turn:item', questions: [
    { id: 'a', header: 'Format', question: 'CSV or XLSX?', secret: false, options: [{ label: 'CSV', description: 'ready' }, { label: 'XLSX' }] },
    { id: 'b', question: 'What is the domain?', secret: false, options: [] },
    { id: 'c', question: 'Paste the API key', secret: true, options: [] },
  ] };
  const made = publishInputRequest(assistant, request);
  expect(made.map(status => [status.kind, status.interaction?.mode])).toEqual([['question', 'single'], ['question', 'text'], ['alert', undefined]]);
  expect(publishInputRequest(assistant, request).map(status => status.status_id)).toEqual(made.map(status => status.status_id));
  expect(listAllStatuses()).toHaveLength(3);
  // One that is too long is shortened by what it takes in bytes, and one that fails does not hold back the next.
  const failed: unknown[] = [];
  const mixed = publishInputRequest(assistant, { key: 'second', questions: [
    { id: 'a', question: '😀'.repeat(70_000), secret: false, options: [] }, { id: 'b', question: null as never, secret: false, options: [] },
    { id: 'c', question: 'Still asked?', secret: false, options: [] }] }, error => failed.push(error));
  expect(mixed.map(status => status.title.slice(0, 12))).toEqual(['😀'.repeat(6), 'Still asked?']);
  expect(failed).toHaveLength(1);
});
