import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { DAY, HOUR, MIN, author, configure, look, missionWith, named, question, say, session } from './ants-fixture.js';
import { parseAntsConfig } from '../src/ants/config.js';
import { stillOpen } from '../src/ants/inside.js';
import { antInstances } from '../src/ants/instances.js';
import { compactions, readSession, turnCost } from '../src/ants/ledger.js';
import { resolveAgentChat } from '../src/assistant-chat/agent-scope.js';
import { runRound } from '../src/ants/rounds.js';
import { readJournal, readState, updateState } from '../src/ants/state.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { activateTask, blockTask, completeTask, createTask, reviewTask, tasksDir, unblockTask } from '../src/rooms-tasks/task-state.js';
import { publishStatus, recordPermissionRequest } from '../src/statuses/status-store.js';
import { memberPath, registerMember } from '../src/supervisor/catalog.js';

it('has one check for each agent and each open mission, without touching the file', async () => {
  await provision();
  const config = configure();
  const names = () => antInstances(config).map(ant => `${ant.name}>${ant.recipient}`);
  const before = names();
  for (const kind of ['agent', 'context', 'memory-files', 'corrections', 'questions']) for (const name of ['Analyst', 'Reader']) expect(before).toContain(`${kind}:${name}>${name}`);
  expect(before.some(name => name.startsWith('mission:'))).toBe(false);
  const task = await missionWith('M-Dev');
  const name = `mission:${task.key ?? task.task_id}>Assistant`;
  expect(names()).toContain(name);
  expect(antInstances(config, 'Reader').every(ant => ant.recipient === 'Reader' && ant.subject === 'Reader')).toBe(true);
  expect(antInstances(config, 'Assistant').some(ant => ant.kind === 'mission')).toBe(true);
  reviewTask(task.task_id);
  expect(names()).toContain(name);
  completeTask(task.task_id);
  expect(names()).not.toContain(name);
  const other = parseAntsConfig('ants: {agent: {recipient: Assistant}, context: {enabled: false}}');
  expect(antInstances(other, 'Reader').filter(ant => ant.enabled)).toEqual([]);
  expect(antInstances(other, 'Assistant').map(ant => [ant.name, ant.enabled])).toContainEqual(['agent:Reader', true]);
});

it('reads a mission file again only when it changed', async () => {
  await provision();
  const config = configure(), task = await missionWith('M-Dev');
  const old = new Date(Date.now() - HOUR);
  utimesSync(tasksDir(), old, old);
  expect(antInstances(config, 'Assistant').some(ant => ant.kind === 'mission')).toBe(true);
  // Broken content behind an unchanged folder is never looked at: a tick costs one look at the folder.
  const path = join(tasksDir(), `${task.task_id}.json`), text = readFileSync(path, 'utf8');
  writeFileSync(path, '{');
  expect(antInstances(config, 'Assistant').some(ant => ant.kind === 'mission')).toBe(true);
  writeFileSync(path, text);
});

it('shows an agent its own recent work and asks no model while nothing happened', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader'));
  log.turn(now - 30 * HOUR, { said: 'too old to matter' });
  log.turn(now - HOUR, { prompt: 'Please send the report', source: 'owner_admin_console', personal: true, said: 'I will send it tonight.', tools: [{ command: 'make report', failed: 'exit 2: no rule' }] });
  const first = await look('agent:Reader', now);
  expect(first.text).toContain('OWNER: Please send the report');
  expect(first.text).toContain('FAILED make report -> exit 2: no rule');
  expect(first.text).toContain('I will send it tonight.');
  expect(first.text).not.toContain('too old');
  expect((await look('agent:Reader', now + MIN)).digest).toBe(first.digest);
  // A turn in which Fleet handed over notes is not the agent's own work.
  const notes = log.turn(now - 2 * MIN, { said: 'canary-notes' });
  updateState(now, state => { state.turns = [{ at: new Date(now).toISOString(), prompt: notes }]; });
  const second = await look('agent:Reader', now);
  expect([second.digest, second.text.includes('canary-notes')]).toEqual([first.digest, false]);
  log.turn(now - MIN, { said: 'Report sent.' });
  expect((await look('agent:Reader', now)).digest).not.toBe(first.digest);
  expect(await look('agent:Analyst', now)).toMatchObject({ quiet: true });
});

it('shows the check that passed in the end, with the end of its output', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader'));
  log.turn(now - HOUR, { said: 'All tests pass now.', tools: [{ command: 'npm test', failed: '2 failed' }, { command: 'cat notes' }, { command: 'npm test', output: `start ${'x'.repeat(900)} 16 passed` }] });
  const { text } = await look('agent:Reader', now);
  expect(text).toMatch(/FAILED npm test -> 2 failed \(LATER the same command ended without an error\)\n  RAN npm test -> start x+ \[…\] x+ 16 passed/);
  expect(text).not.toContain('RAN cat notes');
});

it('keeps checks and messages in the order in which they happened', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader'));
  log.turn(now - HOUR, { said: 'All tests pass.', tools: [{ command: 'npm run lint', failed: '1 problem' }, { command: 'npm test', output: '16 passed' }, { command: 'npm test', failed: '2 failed' }] });
  const { text } = await look('agent:Reader', now);
  // The run that passed came first, and another check says nothing about the lint.
  expect(text).toMatch(/FAILED npm run lint -> 1 problem\n  RAN npm test -> 16 passed\n  FAILED npm test -> 2 failed\n/);
  expect(text).not.toContain('LATER');
  log.turn(now - MIN, { said: 'Fixed.', tools: [{ command: 'npm test', output: '18 passed' }] });
  expect((await look('agent:Reader', now)).text).toContain('FAILED npm test -> 2 failed (LATER the same command ended without an error)');
});

it('removes credentials before it cuts a text', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader')), x = (count: number) => 'x '.repeat(count / 2), value = `${'a'.repeat(50)}CANARY${'b'.repeat(70)}`;
  const key = (name: string) => `-----BEGIN ${name}PRIVATE KEY-----\n${'CANARYKEY\n'.repeat(40)}-----END ${name}PRIVATE KEY-----`;
  const outputs = [
    `${x(400)} password=${value} 16 passed`,
    `${x(20_000)} token: ${value} 16 passed`,                       // longer than the redactor reads
    `password=${'CANARY'.repeat(4_000)}`,                           // the value alone is
    `${x(400)} ${key('')} 16 passed`, `${key('RSA ')} ${x(400)} 16 passed`,
  ];
  for (const [index, output] of outputs.entries()) log.turn(now - (20 - index) * MIN, { said: 'Done.', tools: [{ command: `npm test ${index}`, output }] });
  log.turn(now - 10 * MIN, { said: 'Done.', tools: [{ command: 'npm test data', output: { stdout: `${x(400)} ${JSON.stringify({ password: value })} 16 passed` } }] });
  log.turn(now - 9 * MIN, { said: `${x(600)} secret=${'a'.repeat(50)}CANARY${'b'.repeat(880)}` });
  writeFileSync(join(agentDir('Reader'), 'WORKLOG.md'), `- ${new Date(now - HOUR).toISOString()} Made a key\n${key('OPENSSH ')}\n- Used it\n`);
  const { text } = await look('agent:Reader', now);
  expect(text.match(/RAN npm test/g)).toHaveLength(6);
  expect(text.match(/16 passed/g)).toHaveLength(5);
  expect(text).toContain('Used it');
  expect(text).not.toContain('CANARY');
});

it('counts loops and repeated failures itself', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader'));
  for (let i = 0; i < 6; i++) log.turn(now - HOUR + i * MIN, { tools: [{ command: 'gh pr checks 7', failed: `failed after ${i}s` }] });
  const { text } = await look('agent:Reader', now);
  expect(text).toContain('same call 6 times: gh pr checks 7');
  expect(text).toContain('same failure 6 times: failed after #s');
});

it('keeps an agent\'s private turns from everybody else', async () => {
  await provision();
  const now = Date.now(), dir = agentDir('Reader'), log = session(dir);
  // The beginning of this turn is not in what is read, so it may have been private.
  log.event('message.chunk', now - 50 * MIN, { role: 'assistant', content: { type: 'text', text: 'canary-cut' } }, { promptId: 'p0', turnId: 'p0' });
  log.event('turn.completed', now - 50 * MIN, { outcome: 'completed' }, { promptId: 'p0', turnId: 'p0' });
  log.turn(now - 40 * MIN, { personal: true, said: 'canary-personal' });
  // One turn for two prompts: the first is not private, the one that joined later is.
  log.event('prompt.admitted', now - 30 * MIN, { external: {} }, { promptId: 'a', turnId: 'a', source: 'fleet_monitor' });
  log.event('prompt.admitted', now - 30 * MIN, { external: {} }, { promptId: 'b', turnId: 'b', source: 'owner_admin_console', personalChat: true });
  log.event('prompt.started', now - 30 * MIN, { batch: { turnId: 'a', index: 0, size: 2 } }, { promptId: 'a', turnId: 'a' });
  log.event('message.chunk', now - 29 * MIN, { role: 'assistant', content: { type: 'text', text: 'canary-mixed' } }, { promptId: 'a', turnId: 'a' });
  log.event('prompt.started', now - 28 * MIN, { batch: { turnId: 'a', index: 1, size: 2 } }, { promptId: 'b', turnId: 'a' });
  log.event('turn.completed', now - 27 * MIN, { outcome: 'completed' }, { promptId: 'a', turnId: 'a' });
  log.turn(now - 20 * MIN, { said: 'open work' });
  const own = await look('agent:Reader', now);
  for (const word of ['canary-cut', 'canary-personal', 'canary-mixed', 'open work']) expect(own.text).toContain(word);
  const config = configure('enabled: true\nants: {agent: {recipient: Analyst}, corrections: {recipient: Analyst}, questions: {recipient: Analyst}}\n');
  const other = await look('agent:Reader', now, config);
  expect(other.text).toContain('open work');
  expect(other.text).not.toContain('canary');
  for (let i = 0; i < 4; i++) { say('Reader', 'owner', 'canary-chat'); say('Reader', 'assistant', 'canary-question?'); }
  expect(await look('corrections:Reader', now + DAY, config)).toMatchObject({ quiet: true });
  expect((await look('questions:Reader', now + DAY, config)).text).toBe('');
  // Nor does a personal card, or what a permission request wanted to run, reach the agent that looks after missions.
  const task = await missionWith('M-Dev');
  const card = publishStatus(author('M-Dev', task.task_id), { ...question, title: 'canary-card' }, new Date(now - 5 * HOUR)).status;
  const path = join(stateRoot(), 'statuses', card.author.identity_cid, `${card.status_id}.json`);
  writeFileSync(path, JSON.stringify({ ...card, personal: { scope: 'ap_x' } }));
  recordPermissionRequest(author('M-Dev', task.task_id), { sessionGeneration: 'g', permissionId: 'p', title: 'canary rm -rf /srv', options: [{ optionId: 'o', name: 'canary-option', kind: 'allow_once' }], requestedAt: new Date(now - 5 * HOUR).toISOString() });
  const all = JSON.stringify([await look('waiting', now), await look('memory', now)]);
  expect(all).toContain('permission request has waited 5h');
  expect(all).not.toContain('canary');
});

it('takes a turn for private when its own beginning was not read, even if another prompt joined it later', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader'));
  log.event('message.chunk', now - 2000, { role: 'assistant', content: { text: 'canary' } }, { turnId: 'old', promptId: 'old' });
  log.event('prompt.admitted', now - 1000, { external: {} }, { promptId: 'new', source: 'fleet_monitor' });
  log.event('prompt.started', now - 1000, {}, { turnId: 'old', promptId: 'new' });
  log.event('message.chunk', now - 900, { role: 'assistant', content: { text: 'canary-later' } }, { turnId: 'old', promptId: 'old' });
  // The cut can also fall right before the one that joined.
  log.event('prompt.admitted', now - 800, { external: {} }, { promptId: 'newer', source: 'fleet_monitor' });
  log.event('prompt.started', now - 800, {}, { turnId: 'older', promptId: 'newer' });
  log.event('message.chunk', now - 700, { role: 'assistant', content: { text: 'canary-older' } }, { turnId: 'older', promptId: 'older' });
  log.turn(now, { said: 'public' });
  const { text } = await look('agent:Reader', now, configure('ants: {agent: {recipient: Analyst}}'));
  expect(text).toContain('public');
  expect(text).not.toContain('canary');
});

it('leaves the private card of an earlier agent of the same name alone', async () => {
  await provision();
  const now = Date.now(), { binding } = resolveAgentChat('Reader');
  const card = (title: string, over: object) => {
    const status = publishStatus(author('Reader'), { ...question, title }, new Date(now - 5 * HOUR)).status;
    writeFileSync(join(stateRoot(), 'statuses', status.author.identity_cid, `${status.status_id}.json`), JSON.stringify({ ...status, ...over }));
    return status.status_id;
  };
  const old = card('canary-scope', { personal: { scope: 'ap_old' } }), own = card('Mine?', { personal: { scope: binding!.scope } });
  const found = JSON.stringify((await look('questions:Reader', now)).findings);
  expect(found).toContain('Mine?');
  expect(found).not.toContain('canary');
  expect([stillOpen(`status:${old}`, 'Reader'), stillOpen(`status:${own}`, 'Reader'), stillOpen(`status:${own}`, 'Analyst')]).toEqual([false, true, false]);
  say('Reader', 'assistant', 'Shall I?');
  expect([stillOpen(`chat:Reader:${binding!.scope}:0`), stillOpen('chat:Reader:ap_old:0')]).toEqual([true, false]);
});

it('keeps a question in the chat in view for as long as the delay allows', async () => {
  await provision();
  const config = configure('enabled: true\nowner_questions: {after: 8d, every: 1d}\nants: {questions: {}}\n');
  say('Reader', 'assistant', 'Allow this?');
  expect((await look('questions:Reader', Date.now() + 7 * DAY, config)).text).toBe('');
  expect((await look('questions:Reader', Date.now() + 9 * DAY, config)).text).toContain('Allow this?');
});

it('measures growth only within one stretch of a session', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader')), titles = async () => ((await look('context:Reader', now)).findings as Array<{ key: string; title: string }>).map(item => [item.key, item.title]);
  for (const [index, used] of [90_000, 20_000, 50_000, 95_000].entries()) log.turn(now - 60 * MIN + index * 10 * MIN, { used: [used] });
  expect(await titles()).toEqual([['context-growth', 'The session context of Reader grew by 75k tokens in 20 minutes']]);
  // A new session that starts lower, or higher, is not growth.
  log.event('usage.updated', now - 10 * MIN, { used: 98_000, size: 200_000 }, { acpSessionId: 'other' });
  expect(await titles()).toEqual([]);
  log.event('usage.updated', now - 5 * MIN, { used: 30_000, size: 200_000 }, { acpSessionId: 'other' });
  expect(await titles()).toEqual([]);
});

it('covers every member of a mission: session, errors, context and work log', async () => {
  await provision();
  const now = Date.now(), task = await missionWith('M-Dev');
  await registerMember({ name: 'M-Critic', kind: 'task', dir: agentDir('M-Critic', true), launchId: randomUUID(), taskOwner: { taskId: task.task_id, creationActionId: 'b' } as never });
  for (const [name, used] of [['M-Dev', 150_000], ['M-Critic', 60_000]] as const) {
    session(agentDir(name, true)).turn(now - HOUR, { said: `${name} says all tests pass`, tools: [{ command: `npm test ${name}`, failed: '3 tests failed' }], used: [used] });
    writeFileSync(join(agentDir(name, true), 'WORKLOG.md'), `- ${new Date(now - HOUR).toISOString()} ${name} wrote this down\n`);
  }
  // A damaged record of somebody else hides nobody.
  writeFileSync(memberPath('task-Broken'), '{}');
  const name = `mission:${task.key ?? task.task_id}`, first = await look(name, now);
  for (const member of ['M-Dev', 'M-Critic']) for (const text of [`${member} says all tests pass`, `npm test ${member} -> 3 tests failed`, `${member} wrote this down`]) expect(first.text).toContain(text);
  expect(first.text).toContain('context 150k of 200k tokens (75%)');
  expect((await look(name, now + MIN)).digest).toBe(first.digest);
  // Silence is news after some hours, and so is a blocker.
  expect((await look(name, now + 5 * HOUR)).digest).not.toBe(first.digest);
  blockTask(task.task_id, 'needs a key');
  expect((await look(name, now)).digest).not.toBe(first.digest);
  expect((await look(name, now)).text).toContain('needs a key');
});

it('measures the context by script, for ACP and for native Codex sessions', async () => {
  await provision();
  const now = Date.now(), log = session(agentDir('Reader'));
  for (const [index, used] of [60_000, 160_000, 20_000, 150_000, 30_000, 150_000, 30_000, 155_000, 25_000, 190_000].entries()) log.turn(now - 10 * HOUR + index * MIN, { used: [used], tools: [{ command: 'cat big', bytes: 90_000 }] });
  const { findings, text } = await look('context:Reader', now) as { findings: Array<Record<string, string>>; text: string };
  expect(text).toBe('');
  expect(findings.map(item => [item.key, item.severity])).toEqual([['context-large', 'high'], ['context-compactions', 'medium']]);
  expect(findings[1]!.title).toContain('compacted about 4 times');
  expect(findings[0]!.detail).toContain('commands and files');

  const thread = randomUUID(), home = join(stateRoot(), 'codex-home'), folder = join(home, 'sessions', '2027', '01', '02');
  session(agentDir('Analyst'), false).turn(now - HOUR, { said: 'hello', used: [1] });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(agentDir('Analyst'), '.session-id'), thread);
  writeFileSync(join(agentDir('Analyst'), '.subscription-pin.json'), JSON.stringify({ codex: { provider: 'codex', profileId: 'p', home, pinnedAt: new Date(now).toISOString() } }));
  writeFileSync(join(folder, `rollout-2027-01-02T00-00-00-${thread}.jsonl`), [100_000, 240_000].map((used, index) => JSON.stringify({ timestamp: new Date(now - HOUR + index).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: used - 1000, output_tokens: 1000 }, model_context_window: 258_400 } } })).join('\n') + '\n{"half');
  const codex = readSession(agentDir('Analyst'), now - DAY);
  expect([codex.contextSource, codex.context.map(point => point.used), compactions(codex.context)]).toEqual(['the Codex session file', [100_000, 240_000], []]);
  expect((await look('context:Analyst', now) as { findings: unknown[] }).findings).toMatchObject([{ key: 'context-large', severity: 'high' }]);
  // Without either source nothing is claimed.
  expect((await look('context:Existing', now).catch(() => ({ findings: [] })) as { findings: unknown[] }).findings).toEqual([]);
});

it('tells what a hand-over cost the agent', async () => {
  await provision();
  const now = Date.now(), id = session(agentDir('Reader')).turn(now, { used: [100_000, 100_000, 120_000] });
  expect(turnCost(agentDir('Reader'), id, now - MIN)).toEqual({ calls: 2, read: 220_000 });
  expect(turnCost(agentDir('Reader'), 'unknown', now)).toBeUndefined();
});

it('reports what stands still for a person: members, blocked missions and reviews, and nothing once it moved on', async () => {
  await provision();
  const now = Date.now(), task = await missionWith('M-Dev');
  publishStatus(author('M-Dev', task.task_id), question, new Date(now - 4 * HOUR));
  publishStatus(author('Reader'), { ...question, title: 'Covered by its own check?' }, new Date(now - 4 * HOUR));
  blockTask(task.task_id, 'waits for the signing key');
  const at = async (time: number) => ((await look('waiting', time)).findings as Array<{ title: string; check: string }>);
  expect((await at(now)).map(item => item.title)).toEqual([expect.stringContaining('Which region?')]);
  const later = await at(now + 4 * HOUR);
  expect(later).toHaveLength(2);
  expect(later[1]!.title).toMatch(/has been blocked for (?:4h|3h)/);
  expect(stillOpen(later[1]!.check)).toBe(true);
  unblockTask(task.task_id);
  expect(stillOpen(later[1]!.check)).toBe(false);
});

it('takes two findings about the same line for one, whoever found them, and drops what is about the checks themselves', async () => {
  await provision();
  const config = configure('enabled: true\nants: {memory: {recipient: Analyst}, agent: {}}\n'), now = Date.now();
  const finding = (over: object) => ({ key: 'k', severity: 'high', title: 'The report was promised', detail: 'd', evidence: 'e', why: 'w', ref: 'w1', ...over });
  const go = (name: string, found: unknown[], incomplete = false) => runRound(named(config, name), config, {
    now: () => now, log: () => {}, collect: async () => ({ text: 'x', refs: new Set(['w1', 'w2']), ...(incomplete ? { incomplete: true as const } : {}) }), launch: async () => ({ status: 'ok', findings: found, usage: { fiveHour: 1, weekly: 1 } }) });
  expect(await go('memory', [finding({})])).toMatchObject({ accepted: [{ ref: 'w1' }] });
  expect(await go('agent:Analyst', [finding({ key: 'other', title: 'Nobody sent weekly numbers yet' })])).toMatchObject({ accepted: [] });
  expect(await go('agent:Analyst', [finding({ key: 'b', title: 'The memory ant reads only part of its input', ref: 'w2' }), finding({ key: 'c', title: 'Dismissed n-0123abcd twice', ref: '' })])).toMatchObject({ accepted: [] });
  expect(await go('memory', [finding({ key: 'd', title: 'Entirely new matter', ref: '' })], true)).toMatchObject({ accepted: [] });
  expect(readJournal().entries.filter(entry => entry.type === 'held').map(entry => (entry as { reason: string }).reason)).toEqual(['duplicate', 'about_checks', 'about_checks', 'incomplete']);
  expect(readState().pending).toHaveLength(1);
});

it('shows the memory check all of the work log, finished missions and updates, and only the time that all of them cover', async () => {
  await provision();
  const config = configure('enabled: true\nmin_severity: low\nants: {memory: {recipient: Analyst}}\n'), now = Date.now();
  const stamp = (hours: number) => new Date(now - hours * HOUR).toISOString();
  say('Analyst', 'assistant', 'I will send the screenshots before the deploy.');
  const task = createTask({ title: 'Usage ring', origin: { type: 'cli' } });
  activateTask(task.task_id);
  const path = join(tasksDir(), `${task.task_id}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), state: 'done', ended_at: stamp(2),
    // The result is not among the last entries, and an earlier Fleet left a package.
    progress: [{ seq: 1, at: stamp(4), text: 'Merged as https://github.com/acme/app/pull/247', result: true, actor: { kind: 'local_control', surface: 'cli' } }, ...[2, 3, 4].map(seq => ({ seq, at: stamp(3), text: `Later entry ${seq}`, actor: { kind: 'local_control', surface: 'cli' } }))],
    review: { markdown: 'Kept from before: https://github.com/acme/app/pull/12', updated_at: stamp(3), updated_by: { kind: 'local_control', surface: 'cli' }, artifacts: [] } }));
  publishStatus(author('M-Dev'), { kind: 'update', title: 'Deployed the ring', body: 'Live.' }, new Date(now - 2 * HOUR));
  const write = (lines: string[]) => writeFileSync(join(agentDir('Analyst'), 'WORKLOG.md'), `${lines.join('\n')}\n`);
  // The entry that settles it is far from the end: more than the 8 KB that used to be read.
  write([`- ${stamp(5)} screenshots approved, deployed`, ...Array.from({ length: 200 }, (_, i) => `- ${stamp(4)} entry ${i} ${'x'.repeat(60)}`), `- ${stamp(1)} dismissed n-0123abcd as wrong`]);
  const full = await look('memory', now + MIN, config);
  for (const text of ['I will send the screenshots', 'screenshots approved, deployed', 'result: Merged as https://github.com/acme/app/pull/247', 'pull/12', 'Deployed the ring']) expect(full.text).toContain(text);
  expect(full.text).not.toContain('n-0123abcd');
  expect(full.incomplete).toBeUndefined();
  // Too long to show: the conversation is then shown only from where the log is complete.
  write(Array.from({ length: 900 }, (_, i) => `- ${new Date(now + 60_000).toISOString()} entry ${i} ${'x'.repeat(200)}`));
  const late = await look('memory', now + 2 * MIN, config);
  expect(late.text).toContain('older entries left out');
  expect(late.text).not.toContain('I will send the screenshots');
  // Without dates nobody can tell what is missing, so nothing is handed over, not even at min_severity: low.
  write(Array.from({ length: 900 }, (_, i) => `entry ${i} ${'x'.repeat(200)}`));
  expect((await look('memory', now + 2 * MIN, config)).incomplete).toBe(true);
});

it('does not trust a work log whose older part was moved to an archive, and looks again when it says something new', async () => {
  await provision();
  const config = configure('enabled: true\nants: {memory: {recipient: Reader}}'), now = Date.now(), log = join(agentDir('Reader'), 'WORKLOG.md');
  say('Reader', 'assistant', 'I will deploy the service on Friday.');
  writeFileSync(log, 'some entry\n');
  const before = await look('memory', now + DAY, config);
  expect(before.incomplete).toBeUndefined();
  writeFileSync(log, 'some entry\ndeploy confirmed on Friday\n');
  const after = await look('memory', now + DAY, config);
  expect(after.digest).not.toBe(before.digest);
  publishStatus(author('M-Dev'), { kind: 'update', title: 'Deployed', body: '' }, new Date(now));
  expect((await look('memory', now + DAY, config)).digest).not.toBe(after.digest);
  writeFileSync(join(agentDir('Reader'), '.worklog-rotation.json'), JSON.stringify({ archive: 'WORKLOG.x.md', tailOmittedPrefixBytes: 44 }));
  expect((await look('memory', now + DAY, config)).incomplete).toBe(true);
  // With dates it is known from when on it is complete, so the promise before that is not shown.
  writeFileSync(log, `- ${new Date(now + HOUR).toISOString()} later entry\n`);
  const dated = await look('memory', now + DAY, config);
  expect([dated.incomplete, dated.text.includes('I will deploy')]).toEqual([undefined, false]);
});

it('shows the conversation only from where the updates of agents are complete', async () => {
  await provision();
  const config = configure('enabled: true\nants: {memory: {recipient: Reader}}'), now = Date.now();
  say('Reader', 'assistant', 'I will deploy the service on Friday.');
  const update = (title: string, at: number) => publishStatus(author('Analyst'), { kind: 'update', title, body: '' }, new Date(at));
  update('deploy confirmed', now + 10_000);
  const before = (await look('memory', now + DAY, config)).text;
  expect([before.includes('I will deploy'), before.includes('deploy confirmed')]).toEqual([true, true]);
  for (let i = 0; i < 60; i++) update(`news ${i}`, now + 20_000 + i);
  const after = (await look('memory', now + DAY, config)).text;
  expect([after.includes('I will deploy'), after.includes('deploy confirmed')]).toEqual([false, false]);
});

it('reads only new lines of Fleet\'s logs, and asks nobody while there are none', async () => {
  await provision();
  const config = configure(), now = Date.now(), path = join(agentDir('Reader'), 'supervisor.log'), exec = async () => ({ stdout: '', code: 0 });
  writeFileSync(path, 'old delivery failed\n');
  const first = await look('fleet', now, config, { exec });
  expect(first).toMatchObject({ quiet: true });
  appendFileSync(path, 'delivery failed after 31 ms\ndelivery failed after 77 ms\nall good\n');
  writeFileSync(join(agentDir('Reader'), '.restart-ledger.json'), JSON.stringify({ circuit: 'open', consecutiveImmediateFailures: 4, lastReason: 'no login' }));
  const second = await look('fleet', now, config, { exec, marks: first.marks });
  expect(second.text).toContain('2x Reader: delivery failed after 77 ms');
  expect(second.text).toContain('4 failed starts in a row');
  expect(second.text).not.toContain('old delivery');
});
