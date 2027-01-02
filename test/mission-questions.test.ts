import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentId } from './fixtures/agent-id.mjs';
import { listTaskContributions, readTaskContributions } from '../src/rooms-tasks/task-contributions.js';
import { appendTaskProgress, attachTaskReviewArtifact, clearTaskReview, detachTaskReviewArtifact, getTaskReview, setTaskReviewMarkdown } from '../src/rooms-tasks/task-review.js';
import { acknowledgeTaskReview, activateTask, blockTask, cancelTask, completeTask, contributionUnread, createTask, getTask, reviewRequest, reviewTask, unblockTask } from '../src/rooms-tasks/task-state.js';
import { registerTaskTools } from '../src/rooms-tasks/task-tools.js';
import { askBlock, askDecision, askingAgent, askReview, blockAsksOwner, openQuestionNote, publishInputRequest } from '../src/statuses/mission-questions.js';
import { listFeed, markFeedItemSeen } from '../src/statuses/status-feed.js';
import { closeStatus, deleteTaskStatuses, findStatus, listAllStatuses, pendingStatusNotifications, publishStatus, recordAnswer, type StatusRecord } from '../src/statuses/status-store.js';

const A = `${agentId('Assistant')}@${'a1'.repeat(32)}`, D = `${agentId('Dev')}@${'a1'.repeat(32)}`;
const assistant = { role: 'Assistant', identityCid: A };
const operator = { kind: 'local_control', surface: 'cli' } as const;
const open = () => listAllStatuses().filter(status => status.kind === 'question' && status.state === 'active' && !status.answer);
const answer = (status: StatusRecord, at: Date, input = { selection: ['changes'] } as { selection?: string[]; text?: string }) =>
  recordAnswer(status.status_id, { expectedRevision: status.revision, submissionId: `submission-${status.status_id.slice(-8)}`, ...input }, at);
const write = (id: string, markdown: string) => setTaskReviewMarkdown(id, { markdown, expectedMarkdown: getTaskReview(id)?.markdown ?? '', author: operator });
const mission = () => { const { task_id } = createTask({ title: 'Ship the importer', origin: { type: 'cli' } }); activateTask(task_id); return task_id; };

let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  mkdirSync('.test-artifacts', { recursive: true });
  process.env.OURS_FLEET_HOME = mkdtempSync(join('.test-artifacts', 'mission-questions-'));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; });

it('asks the Owner to accept exactly the package that is there, and never counts an answer about another one', () => {
  const id = mission();
  write(id, '# Importer\n\nReads CSV. PR #7 is green.');
  reviewTask(id);
  const first = askReview(assistant, id);
  expect(first).toMatchObject({ outcome: 'asked', status: { kind: 'question', author: { identity_cid: A }, about: { task_id: id, what: 'review', of: '1' } } });
  expect(first.status.body).toContain('Reads CSV. PR #7 is green.');
  expect(listFeed({ kind: 'mission', taskId: id }).open_questions).toEqual([first.status.status_id]);
  expect(askReview(assistant, id)).toMatchObject({ outcome: 'open', status: { status_id: first.status.status_id } });
  // A new version: the old card can no longer be answered, and the new one has to be asked about.
  write(id, '# Importer\n\nReads CSV and XLSX.');
  expect(() => answer(first.status, new Date())).toThrow('closed');
  expect(openQuestionNote(id)).toContain('not asked to accept this version');
  const second = askReview(assistant, id, 'Принять импорт?');
  expect(second).toMatchObject({ outcome: 'asked', status: { title: 'Принять импорт?', about: { of: '2' } } });
  answer(second.status, new Date());
  expect(askReview(assistant, id)).toMatchObject({ outcome: 'answered', status: { status_id: second.status.status_id } });
  expect(open()).toEqual([]);
  write(id, '# Importer\n\nFixed.');
  expect(askReview(assistant, id).outcome).toBe('asked');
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
  reviewTask(id);
  const code = `import { askReview } from ${JSON.stringify(pathToFileURL(resolve('dist/statuses/mission-questions.js')).href)}; askReview(${JSON.stringify(assistant)}, ${JSON.stringify(id)});`;
  await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env: process.env })));
  expect(listAllStatuses()).toHaveLength(1);
});

it('is not silenced by another question about the same mission', () => {
  const id = mission();
  askDecision(assistant, id, { title: 'CSV or XLSX?', body: 'Pick one.', interaction: { mode: 'text' } }, reviewRequest(write(id, 'Comparison')));
  publishStatus({ role: 'Dev', identityCid: D, taskId: id }, { kind: 'question', title: 'Which region?', body: '', interaction: { mode: 'text' } });
  blockTask(id, 'Which licence?');
  expect(askBlock(assistant, id, 'Which licence?').outcome).toBe('asked');
  reviewTask(id);
  expect(askReview(assistant, id).outcome).toBe('asked');
  // Review ended the block, so its question went with it; the others still wait.
  expect(open().map(status => status.about?.what ?? 'own').sort()).toEqual(['decision', 'own', 'review']);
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
  if (end === completeTask) askReview(assistant, id);
  publishStatus({ role: 'Dev', identityCid: D, taskId: id }, { kind: 'question', title: 'Which region?', body: '', interaction: { mode: 'text' } });
  end(id);
  expect(open().map(status => status.about?.task_id)).toEqual([other]);
});

it('keeps what a question is about when it is asked again, and never brings back a settled one', () => {
  const id = mission();
  reviewTask(id);
  const { status } = askReview(assistant, id);
  const text = { kind: 'question', title: 'Accept it now?', body: '', interaction: { mode: 'text' } };
  const again = publishStatus(assistant, { ...text, supersedes: status.status_id, request_key: 'again-1' }).status;
  expect(again.about).toEqual(status.about);
  expect(askReview(assistant, id)).toMatchObject({ outcome: 'open', status: { status_id: again.status_id } });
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
  expect(() => publishStatus(assistant, { ...text, about: { task_id: id, what: 'review' } })).toThrow('unsupported field about');
});

it('refuses an agent without a verified identity and a block that does not say who it waits for', () => {
  const id = mission();
  expect(() => askingAgent({ role: 'Assistant' }, id)).toThrow('no verified identity');
  expect(() => blockAsksOwner(undefined, true)).toThrow('say who the block waits for');
  expect(() => blockAsksOwner('someone', false)).toThrow('say who the block waits for');
  expect([blockAsksOwner('owner', true), blockAsksOwner('other', true), blockAsksOwner(undefined, false)]).toEqual([true, false, false]);
});

it('publishes the decision of a To review package in the same call, once, and closes it with the package', async () => {
  const id = mission();
  const server = new McpServer({ name: 'test', version: '1' }), client = new Client({ name: 'test', version: '1' });
  registerTaskTools(server, () => ({ taskId: id, role: 'Dev', identityCid: D, taskOwned: true }), async () => () => {});
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(left), client.connect(right)]);
  const set = async (over: object) => {
    const result = await client.callTool({ name: 'fleet_task_review_set', arguments: { markdown: 'Long comparison', expected_markdown: '', ...over } });
    return { failed: !!result.isError, value: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) };
  };
  const decision = { title: 'CSV or XLSX?', body: 'CSV is ready today, XLSX needs a day. I suggest CSV.', interaction: { mode: 'single', options: [{ id: 'csv', label: 'CSV' }, { id: 'xlsx', label: 'XLSX' }] } };
  // An unusable question leaves the package alone.
  expect(await set({ decision: { ...decision, interaction: { mode: 'single' } } })).toMatchObject({ failed: true, value: { error: 'invalid_request' } });
  expect(await set({ markdown: '', decision })).toMatchObject({ failed: true, value: { error: 'invalid_request' } });
  expect(getTaskReview(id)).toBeUndefined();
  const first = await set({ decision });
  expect(first.value.owner_question).toMatchObject({ title: 'CSV or XLSX?', outcome: 'asked' });
  expect((await set({ decision })).value.owner_question.status_id).toBe(first.value.owner_question.status_id);
  expect(open()).toMatchObject([{ author: { identity_cid: D }, about: { task_id: id, what: 'decision' } }]);
  // Another question, or the same one about a new text, replaces it; there is never a second one.
  const other = await set({ decision: { ...decision, title: 'CSV first?' } });
  expect(open().map(status => status.status_id)).toEqual([other.value.owner_question.status_id]);
  const renewed = await set({ markdown: 'Longer comparison', expected_markdown: 'Long comparison', decision });
  expect(open().map(status => status.status_id)).toEqual([renewed.value.owner_question.status_id]);
  clearTaskReview(id, { expectedRevision: getTaskReview(id)!.revision!, author: operator });
  expect(open()).toEqual([]);
  // Ordinary preparation of a package asks nobody and says so.
  expect((await set({ markdown: 'Result' })).value).toMatchObject({ note: expect.stringContaining('asks the Owner nothing') });
  expect([open().length, getTask(id).state]).toEqual([0, 'active']);
  await client.close();
});

it('ties a decision to the request its writer wrote, whatever its words or files', async () => {
  const id = mission(), ask = (title: string, request: number) => askDecision(assistant, id, { title, body: 'Details', interaction: { mode: 'text' } }, request);
  const attach = (name: string) => attachTaskReviewArtifact(id, { name, author: operator, source: { size: 1, body: new Blob(['x']).stream(), close: async () => {} } });
  const clear = () => clearTaskReview(id, { expectedRevision: getTaskReview(id)!.revision!, author: operator });
  const current = () => reviewRequest(getTaskReview(id));
  // Two writers: the first one's question must not be put to the second one's package.
  const a = reviewRequest(write(id, 'A')), b = reviewRequest(write(id, 'B'));
  ask('Approve B?', b);
  expect(() => ask('Approve A?', a)).toThrow('changed elsewhere');
  expect(open().map(status => status.title)).toEqual(['Approve B?']);
  await attach('details.txt');
  expect(ask('Approve B?', b).outcome).toBe('open');
  answer(open()[0]!, new Date(), { text: 'yes' });
  expect(ask('Approve B?', b).outcome).toBe('answered');
  // The same words after a clear are a new request.
  clear();
  write(id, 'B');
  expect(ask('Approve B?', current()).outcome).toBe('asked');
  clear();
  expect(open()).toEqual([]);
  // Only files: the request begins with the first one and ends with a clear, or with the last one.
  const file = (await attach('plan.txt')).artifact, only = current();
  ask('Approve the plan?', only);
  await attach('more.txt');
  expect([current(), open().length]).toEqual([only, 1]);
  clear();
  expect(open()).toEqual([]);
  const last = (await attach('plan.txt')).artifact;
  expect(last.id).not.toBe(file.id);
  ask('Approve the plan?', current());
  detachTaskReviewArtifact(id, last.id, { author: operator });
  expect(open()).toEqual([]);
  expect(() => ask('Approve nothing?', current())).toThrow('needs the material');
});

it('shows a To review package to the Owner once, whatever happens to it later', async () => {
  const id = mission(), card = () => listFeed({ kind: 'mission', taskId: id }).items.find(item => item.kind === 'review')!;
  const pushes = () => (getTask(id).notification_events ?? []).filter(event => event.eventId.includes(':review:')).length;
  const clear = () => clearTaskReview(id, { expectedRevision: getTaskReview(id)!.revision!, author: operator });
  appendTaskProgress(id, { text: 'PR opened', author: operator });
  const early = listTaskContributions({ limit: 1 }).cutoff;
  // Nothing in it yet: not news, and reading that (or a list captured before) reads nothing of what comes.
  write(id, '');
  expect(pushes()).toBe(0);
  write(id, 'Result');
  markFeedItemSeen(`review:${id}`, 1);
  readTaskContributions(early);
  const shown = card();
  expect([shown.seen, pushes()]).toEqual([false, 1]);
  reviewTask(id);
  const question = askReview(assistant, id).status;
  // An edit arrives while the Owner reads the old text: it was read, keeps its place and is quiet.
  write(id, 'Result, with the verdict');
  const again = askReview(assistant, id).status;
  expect(again.status_id).not.toBe(question.status_id);
  expect(markFeedItemSeen(`review:${id}`, shown.revision).seen).toBe(true);
  expect(card()).toMatchObject({ seen: true, created_at: shown.created_at, revision: shown.revision + 1 });
  // Reading the package is not answering its question.
  expect(open().map(status => status.status_id)).toEqual([again.status_id]);
  clear();
  write(id, 'Renewed result');
  await attachTaskReviewArtifact(id, { name: 'a.txt', author: operator, source: { size: 1, body: new Blob(['x']).stream(), close: async () => {} } });
  expect(card()).toMatchObject({ seen: true, created_at: shown.created_at });
  expect([pushes(), contributionUnread(getTask(id)).review]).toEqual([1, false]);
});

it('keeps an unread package unread through edits, and counts a bulk read of an earlier revision', async () => {
  const id = mission(), other = mission();
  // Files only: the first file is the news.
  await attachTaskReviewArtifact(id, { name: 'a.txt', author: operator, source: { size: 1, body: new Blob(['x']).stream(), close: async () => {} } });
  const { cutoff } = listTaskContributions({ limit: 1 });
  write(id, 'With a text now');
  expect(contributionUnread(getTask(id)).review).toBe(true);
  expect(readTaskContributions(cutoff)).toEqual([{ task_id: id, status: 'read', read: 1 }]);
  expect(contributionUnread(getTask(id)).review).toBe(false);
  // The direct read route uses the same rule.
  write(other, 'v1'); write(other, 'v2');
  expect(acknowledgeTaskReview(other, 1).review).toBe(false);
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
