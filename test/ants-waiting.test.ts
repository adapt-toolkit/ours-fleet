import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { DAY, HOUR, MIN, ONLY, author, configure, manager, missionWith, question, say, session } from './ants-fixture.js';
import { cancelTask, reviewTask } from '../src/rooms-tasks/task-state.js';
import { antsRoot } from '../src/ants/config.js';
import { stillOpen } from '../src/ants/inside.js';
import { readJournal, readState, updateState } from '../src/ants/state.js';
import { agentDir } from '../src/paths.js';
import { askReview } from '../src/statuses/mission-questions.js';
import { closeStatus, publishStatus, recordAnswer, recordPermissionRequest } from '../src/statuses/status-store.js';
import { memberKey, readMember, writeMember } from '../src/supervisor/catalog.js';

// They replay days of ticks, each with durable writes.
vi.setConfig({ testTimeout: 30_000 });

it('asks about an unanswered card again and again at its own pace, also while the subscription is paused, until it is answered', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure(ONLY('questions', 'repeat_after: 30d\nowner_questions: {after: 2h, every: 6h}\n'));
  mkdirSync(join(antsRoot(), 'usage'), { recursive: true });
  // The account is over its limit for the whole test.
  const dir = agentDir('Reader'), pin = { claude: { provider: 'claude', profileId: 'default', pinnedAt: new Date(clock.now - DAY).toISOString() } };
  writeFileSync(join(dir, '.subscription-pin.json'), JSON.stringify(pin));
  writeFileSync(join(dir, '.subscription-usage.json'), JSON.stringify({ observedAt: new Date(clock.now).toISOString(), windows: ['five_hour', 'seven_day'].map(id => ({ id, label: id, usedPercent: 99, resetsAt: new Date(clock.now + 3 * DAY).toISOString() })) }));
  const card = publishStatus(author('Reader'), question, new Date(clock.now)).status;
  let launches = 0;
  const reader = manager('Reader', clock, async () => { launches++; return { status: 'ok', findings: [] }; });
  const hours = async (count: number) => { for (let i = 0; i < count * 2; i++) { clock.now += 30 * MIN; await reader.tick(); } };
  await hours(1.5); expect(reader.texts).toHaveLength(0);
  await hours(1); expect(reader.texts).toHaveLength(1);
  expect(reader.texts[0]).toContain('The Owner has not answered for 2h: Which region?');
  expect(reader.texts[0]).toContain('wants to be asked again');
  await hours(5); expect(reader.texts).toHaveLength(1);
  await hours(1.5); expect(reader.texts).toHaveLength(2);
  recordAnswer(card.status_id, { expectedRevision: card.revision, submissionId: 'submission-1', text: 'EU' }, new Date(clock.now));
  await hours(13); expect(reader.texts).toHaveLength(2);
  expect(launches).toBe(0);
  expect(readJournal().entries.filter(entry => entry.type === 'held')).toEqual([]);
});

it('withdraws a waiting question that was answered before the hand-over, though its card is still active, and can raise it later', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure(ONLY('questions'));
  const card = publishStatus(author('Reader'), question, new Date(clock.now - 5 * HOUR)).status, reader = manager('Reader', clock);
  reader.busy.on = true;
  await reader.tick(); await reader.tick();
  expect(readState().pending).toHaveLength(1);
  const answered = recordAnswer(card.status_id, { expectedRevision: card.revision, submissionId: 'submission-1', text: 'EU' }).status;
  expect(answered.state).toBe('active');
  expect(stillOpen(`status:${card.status_id}`)).toBe(false);
  reader.busy.on = false;
  await reader.tick();
  expect([reader.texts.length, readState().pending.length, readState().known.length]).toEqual([0, 0, 0]);
  expect(readJournal().entries.filter(entry => entry.type === 'held')).toMatchObject([{ reason: 'settled' }]);
  const closed = publishStatus(author('Reader'), { ...question, title: 'Another one?' }, new Date(clock.now - 5 * HOUR)).status;
  closeStatus(author('Reader'), closed.status_id, 'not needed');
  clock.now += HOUR;
  await reader.tick(); await reader.tick();
  expect(reader.texts).toHaveLength(0);
});

it('lets the model judge a question in plain chat, but not its identity, timing or last check', async () => {
  await provision();
  const clock = { now: Date.now() + 5 * HOUR };
  configure(ONLY('questions', 'owner_questions: {after: 3h, every: 1d}\n'));
  say('Reader', 'assistant', 'Shall I switch the old importer off?');
  const row = () => /QUESTION\? \[(m\d+)\]/.exec(prompts.at(-1) ?? '')?.[1];
  const prompts: string[] = [];
  let found: (prompt: string) => unknown[] = prompt => [
    { key: 'whatever', severity: 'high', title: 'Switch the old importer off?', detail: 'd', evidence: 'e', why: 'w', ref: /QUESTION\? \[(m\d+)\]/.exec(prompt)![1], check: 'review:x', waits: false },
    { key: 'made-up', severity: 'high', title: 'Something about a line nobody showed', detail: 'd', evidence: 'e', why: 'w', ref: 'm99999' }];
  const reader = manager('Reader', clock, async request => { prompts.push(request.prompt); expect(request.tools).toEqual([]); return { status: 'ok', findings: found(request.prompt), usage: { fiveHour: 1, weekly: 1 } }; });
  await reader.tick(); await reader.tick();
  expect(reader.texts).toHaveLength(1);
  expect(readState().known).toMatchObject([{ key: `waiting-${row()}`, ref: row(), waits: true }]);
  // Already raised: neither the model nor the agent hears of it before its time, and then both do.
  for (let i = 0; i < 10; i++) { clock.now += 2 * HOUR; await reader.tick(); }
  expect([prompts.length, reader.texts.length]).toEqual([1, 1]);
  for (let i = 0; i < 6; i++) { clock.now += HOUR; await reader.tick(); }
  expect([prompts.length, reader.texts.length]).toEqual([2, 2]);
  expect(prompts[1]).toContain('## Already raised\n(nothing)');
  // The Owner writes while the next note waits: it is not handed over, and the model looks again.
  reader.busy.on = true;
  for (let i = 0; i < 13; i++) { clock.now += 2 * HOUR; await reader.tick(); }
  expect(readState().pending).toHaveLength(1);
  say('Reader', 'owner', 'Yes, switch it off.');
  found = () => [];
  reader.busy.on = false;
  await reader.tick();
  clock.now += HOUR;
  await reader.tick(); await reader.tick();
  expect(reader.texts).toHaveLength(2);
  expect(prompts.at(-1)).toContain('Yes, switch it off.');
});

it('gives waiting notes to nobody else when the agent was made again or the recipient changed', async () => {
  await provision();
  const clock = { now: Date.now() }, text = ONLY('questions');
  const wait = async () => {
    const reader = manager('Reader', clock);
    reader.busy.on = true;
    await reader.tick(); await reader.tick();
    expect(readState().pending).toHaveLength(1);
    reader.busy.on = false;
    return reader;
  };
  configure(text);
  publishStatus(author('Reader'), question, new Date(clock.now - 5 * HOUR));
  await wait();
  const member = readMember(memberKey('Reader', 'permanent'))!;
  writeMember({ ...member, incarnation: randomUUID() });
  updateState(clock.now, state => { state.ants['questions:Reader']!.lastAt = new Date(clock.now).toISOString(); });
  const again = manager('Reader', clock);
  await again.tick();
  expect([again.texts.length, readState().pending.length]).toEqual([0, 0]);
  expect(readJournal().entries.filter(entry => entry.type === 'held')).toMatchObject([{ reason: 'withdrawn' }]);

  clock.now += HOUR;
  await wait();
  configure('enabled: true\nants: {questions: {recipient: Analyst, interval: 30d}}\n');
  const reader = manager('Reader', clock), analyst = manager('Analyst', clock);
  await reader.tick(); await analyst.tick();
  expect([reader.texts.length, readState().pending.filter(item => item.finding.recipient === 'Reader').length]).toEqual([0, 0]);
});

it('keeps one note for one question while the agent is busy, and counts the time to the next from the hand-over', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure(ONLY('questions', 'owner_questions: {after: 3h, every: 4h}\n'));
  publishStatus(author('Reader'), question, new Date(clock.now - 5 * HOUR));
  const reader = manager('Reader', clock);
  reader.busy.on = true;
  for (let i = 0; i < 5; i++) { await reader.tick(); clock.now += 2 * HOUR; }
  expect(readState().pending).toHaveLength(1);
  reader.busy.on = false;
  await reader.tick();
  for (let i = 0; i < 3; i++) { clock.now += HOUR; await reader.tick(); }
  expect(reader.texts).toHaveLength(1);
  for (let i = 0; i < 2; i++) { clock.now += HOUR; await reader.tick(); await reader.tick(); }
  expect(reader.texts).toHaveLength(2);
});

it('tells two permission requests of one agent apart', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure(ONLY('questions'));
  for (const permissionId of ['one', 'two']) recordPermissionRequest(author('Reader'), { sessionGeneration: randomUUID(), permissionId, title: 't', options: [], requestedAt: new Date(clock.now - 6 * HOUR).toISOString() });
  const reader = manager('Reader', clock);
  reader.busy.on = true;
  await reader.tick();
  expect(readState().pending).toHaveLength(2);
});

it('withdraws the question of a member whose mission was cancelled', async () => {
  await provision();
  const clock = { now: Date.now() }, task = await missionWith('M-Dev');
  configure(ONLY('waiting'));
  publishStatus(author('M-Dev', task.task_id), question, new Date(clock.now - 6 * HOUR));
  const assistant = manager('Assistant', clock);
  assistant.busy.on = true;
  await assistant.tick();
  expect(readState().pending).toHaveLength(1);
  cancelTask(task.task_id);
  assistant.busy.on = false;
  await assistant.tick();
  expect([assistant.texts.length, readState().pending.length]).toEqual([0, 0]);
});

it('tells the same trouble of two agents apart', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure('enabled: true\nants: {context: {recipient: Analyst}}');
  for (const role of ['Reader', 'Analyst']) session(agentDir(role)).turn(clock.now - 10_000, { used: [195_000] });
  const analyst = manager('Analyst', clock);
  analyst.busy.on = true;
  for (let i = 0; i < 4; i++) await analyst.tick();
  expect(readState().pending.map(item => item.finding.subject).sort()).toEqual(['Reader', undefined].sort());
  analyst.busy.on = false;
  await analyst.tick();
  expect(analyst.texts[0]).toContain('About: Reader');
});

it('hands over several notes in one turn and then waits, except for a critical one', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure('enabled: true\nlimits: {handover_interval: 2h}\nants: {t: {task: x, recipient: Reader, interval: 30d}}\n');
  const reader = manager('Reader', clock);
  await reader.tick();
  const add = (id: string, severity = 'high') => updateState(clock.now, state => { state.pending.push({ attempts: 0, finding: { id, ant: 't', recipient: 'Reader', key: id, severity: severity as never, title: id, detail: 'd', evidence: 'e', at: new Date(clock.now).toISOString() } }); });
  add('n-00000001'); await reader.tick();
  add('n-00000002'); add('n-00000003'); clock.now += HOUR; await reader.tick();
  expect(reader.texts).toHaveLength(1);
  clock.now += 61 * MIN; await reader.tick();
  expect(reader.texts[1]).toMatch(/n-00000002[^]*n-00000003/);
  add('n-00000004'); add('n-00000005', 'critical'); await reader.tick();
  expect(reader.texts[2]).toMatch(/n-00000005[^]*n-00000004/);
});

it('reports a mission in Review only while nobody asked the Owner to accept it', async () => {
  await provision();
  const clock = { now: Date.now() }, { task_id: id } = await missionWith('M-Dev');
  configure(ONLY('waiting'));
  reviewTask(id);
  clock.now += 4 * HOUR;
  const assistant = manager('Assistant', clock);
  await assistant.tick(); await assistant.tick();
  expect(assistant.texts[0]).toContain('the Owner was not asked to accept it');
  expect(assistant.texts[0]).toContain(`ours-fleet task review ${id}`);
  const { status } = askReview(author('Assistant'), id);
  expect(stillOpen(`review:${id}`)).toBe(false);
  recordAnswer(status.status_id, { expectedRevision: 1, submissionId: 'submission-1', selection: ['changes'] });
  // Answered: the team has the next step, and the check does not ask for it again.
  expect(stillOpen(`review:${id}`)).toBe(false);
});

it('has a question asked again as a status that replaces the old one, then waits the longer time', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure(ONLY('questions', 'owner_questions: {after: 2h, every: 12h}\n'));
  const first = publishStatus(author('Reader'), question, new Date(clock.now - 3 * HOUR)).status, reader = manager('Reader', clock);
  await reader.tick(); await reader.tick();
  expect(reader.texts[0]).toContain(`supersedes: ${first.status_id}`);
  expect(reader.texts[0]).toContain('fleet_status_publish, kind question');
  publishStatus(author('Reader'), { ...question, supersedes: first.status_id }, new Date(clock.now));
  clock.now += 6 * HOUR; await reader.tick(); await reader.tick();
  expect(reader.texts).toHaveLength(1);
  clock.now += 7 * HOUR; await reader.tick(); await reader.tick();
  expect(reader.texts).toHaveLength(2);
});

it('never has a secret or a permission asked for as a question', async () => {
  await provision();
  const clock = { now: Date.now() };
  configure(ONLY('questions'));
  const secret = publishStatus(author('Reader'), { kind: 'secret', title: 'API key', body: 'For the importer', secret_path: '/tmp/never-written' }, new Date(clock.now - 5 * HOUR)).status;
  const reader = manager('Reader', clock);
  await reader.tick(); await reader.tick();
  expect(reader.texts[0]).toContain(`The open secret request ${secret.status_id} stays the only way`);
  expect(reader.texts[0]).not.toContain('supersedes: ');
  expect(reader.texts[0]).toContain('permission request or a secret request, never ask for it another way');
});
