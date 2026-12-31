/**
 * An ordinary native Codex thread's agent messages shown while Codex streams them, before `thread/read` (persisted
 * history only, rust-v0.166.0) holds them: Fleet's worker subscription records the running turn's streamed text; the
 * conversation shows it, then the persisted message under the same id (never both), pairing one-to-one and never by
 * guess; nothing crosses threads or connections; every record is bounded.
 */
import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { CodexApprovalHolder, observeCodexApprovals, readCodexApprovals } from '../src/native-codex-approvals.js';
import { NativeCodexConversation } from '../src/application/native-codex-conversation.js';
import { CodexLiveProjection, MAX_LIVE_MESSAGES, MAX_LIVE_TEXT, MAX_LIVE_TOOLS, MAX_LIVE_TOTAL, readCodexLive, withCodexLive,
  type LiveConversationMessage } from '../src/native-codex-live.js';
import { NativeConversation, type NativeTranscript } from '../src/application/native-conversation.js';

type Item = { type: string; id: string; text?: string; content?: Array<{ type: string; text: string }>; clientId?: string; [key: string]: unknown };
let root: string, socket: string, directory: string;
let server: ReturnType<typeof createServer>, websocket: WebSocketServer;
let client: WebSocket | undefined, subscriber: WebSocket | undefined;
let turns: Array<{ id: string; status: string; items: Item[] }>;
beforeEach(async () => {
  root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ours-codex-live-'));
  socket = root + '/app.sock';
  directory = join(root, 'conversation', 'codex-approvals');
  client = undefined; subscriber = undefined; turns = [];
  server = createServer();
  websocket = new WebSocketServer({ server });
  websocket.on('connection', ws => {
    client = ws;
    ws.on('message', raw => {
      const { id, method, params } = JSON.parse(String(raw));
      if (id === undefined || !method) return;
      let result: unknown = {};
      if (method === 'thread/resume') { subscriber = ws; result = { thread: { id: params.threadId } }; }
      else if (method === 'thread/read') result = { thread: { id: params.threadId, status: { type: 'active' }, turns } };
      else if (/\/list$/.test(method)) result = { data: [], nextCursor: null };
      ws.send(JSON.stringify({ id, result }));
    });
  });
  server.listen(socket);
  await once(server, 'listening');
});
afterEach(async () => {
  for (const ws of websocket.clients) ws.terminate();
  await new Promise<void>(resolve => websocket.close(() => resolve()));
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
};
/** A notification on the worker's own subscription (reads open connections of their own). */
const notify = (method: string, params: object) => subscriber!.send(JSON.stringify({ method, params }));
const user = (id: string, text: string, clientId?: string): Item => ({ type: 'userMessage', id, content: [{ type: 'text', text }], ...(clientId ? { clientId } : {}) });
const agent = (id: string, text: string): Item => ({ type: 'agentMessage', id, text });
const texts = (messages: Array<{ id: string; text: string }>) => messages.map(m => [m.id, m.text]);

it('shows streamed agent text before the turn ends, then the persisted message under the same id once, even when history lags turn/completed', async () => {
  const controller = new AbortController();
  const holder = new CodexApprovalHolder(directory);
  const worker = observeCodexApprovals(socket, 'thread-1', holder, controller.signal).finally(() => holder.end());
  // The worker's own connection is the one that rejoined the thread; reads open connections of their own.
  await until(() => !!subscriber && readCodexApprovals(directory).answers);
  const native = new NativeCodexConversation(socket, 'thread-1', 'cid', () => {}, holder.directory);
  turns = [{ id: 'turn-1', status: 'inProgress', items: [user('item-1', 'explain', 'client-1')] }];
  notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
  notify('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg_a', text: '' } });
  notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg_a', delta: 'Reading ' });
  notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg_a', delta: 'the code' });
  // Another thread's stream on the same connection is never shown here.
  notify('item/started', { threadId: 'thread-2', turnId: 'turn-9', item: { type: 'agentMessage', id: 'msg_x', text: 'other' } });
  notify('item/agentMessage/delta', { threadId: 'thread-2', turnId: 'turn-9', itemId: 'msg_x', delta: ' thread' });

  // Mid-turn: the partial text is shown, attributed to the App input of the running turn, before turn/completed.
  await until(async () => (await native.read()).messages.some(m => m.id === 'msg_a' && m.text === 'Reading the code'));
  let read = await native.read();
  expect(texts(read.messages)).toEqual([['item-1', 'explain'], ['msg_a', 'Reading the code']]);
  expect(read.messages[1]).toMatchObject({ role: 'assistant', replyTo: 'client-1' });

  notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg_a', delta: ' now' });
  notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg_a', text: 'Reading the code now.' } });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  // turn/completed arrived; persisted history does not show the message yet: the final text is still shown, once.
  await until(async () => (await native.read()).messages.some(m => m.id === 'msg_a' && m.text === 'Reading the code now.'));
  read = await native.read();
  expect(texts(read.messages)).toEqual([['item-1', 'explain'], ['msg_a', 'Reading the code now.']]);

  // History catches up under its own synthetic id: shown under the streamed id, never as a second row.
  turns = [{ id: 'turn-1', status: 'completed', items: [user('item-1', 'explain', 'client-1'), agent('item-2', 'Reading the code now.')] }];
  read = await native.read();
  expect(texts(read.messages)).toEqual([['item-1', 'explain'], ['msg_a', 'Reading the code now.']]);
  expect(read.messages[1]).toMatchObject({ role: 'assistant', replyTo: 'client-1' });

  // The worker's connection ends: the live record goes, the pairing stays.
  controller.abort();
  await worker.catch(() => {});
  expect(readCodexLive(directory, 'thread-1')).toBeUndefined();
  read = await native.read();
  expect(texts(read.messages)).toEqual([['item-1', 'explain'], ['msg_a', 'Reading the code now.']]);
});

const message = (id: string, role: 'user' | 'assistant', text: string): LiveConversationMessage => ({ id, role, text });
const make = (id: string, text: string) => message(id, 'assistant', text);
/** One projection fed directly, written at once. */
const projection = (dir: string, thread = 'thread-1') => { mkdirSync(dir, { recursive: true }); return new CodexLiveProjection(dir, thread, 0); };
const stream = (live: CodexLiveProjection, turnId: string, entries: Array<[string, string, boolean?]>) => {
  live.observe('turn/started', { threadId: live.threadId, turn: { id: turnId } });
  for (const [id, text, final] of entries) {
    live.observe('item/started', { threadId: live.threadId, turnId, item: { type: 'agentMessage', id, text: '' } });
    live.observe('item/agentMessage/delta', { threadId: live.threadId, turnId, itemId: id, delta: text });
    if (final) live.observe('item/completed', { threadId: live.threadId, turnId, item: { type: 'agentMessage', id, text } });
  }
  live.flush();
};

it('pairs identical texts one-to-one in order and never merges a streamed message by a guess', () => {
  const dir = join(root, 'pairs');
  const live = projection(dir);
  const history = [message('item-1', 'user', 'go')];
  stream(live, 'turn-1', [['msg_a', 'Done.', true], ['msg_b', 'Done.', true]]);
  expect(texts(withCodexLive(dir, 'thread-1', history, make))).toEqual([['item-1', 'go'], ['msg_a', 'Done.'], ['msg_b', 'Done.']]);
  // Only one of two identical messages persisted so far: it pairs with the first, the second stays streamed.
  const one = [...history, message('item-2', 'assistant', 'Done.')];
  expect(texts(withCodexLive(dir, 'thread-1', one, make))).toEqual([['item-1', 'go'], ['msg_a', 'Done.'], ['msg_b', 'Done.']]);
  const both = [...one, message('item-3', 'assistant', 'Done.')];
  expect(texts(withCodexLive(dir, 'thread-1', both, make))).toEqual([['item-1', 'go'], ['msg_a', 'Done.'], ['msg_b', 'Done.']]);
  // Stable across reads, and after the live record is gone.
  live.reset();
  expect(texts(withCodexLive(dir, 'thread-1', both, make))).toEqual([['item-1', 'go'], ['msg_a', 'Done.'], ['msg_b', 'Done.']]);

  // A persisted message whose text is not what was streamed in that place is not paired: both are shown, no guess.
  const other = join(root, 'other');
  const second = projection(other);
  stream(second, 'turn-1', [['msg_c', 'First answer.', true]]);
  withCodexLive(other, 'thread-1', history, make);
  const differs = [...history, message('item-2', 'assistant', 'A different answer.')];
  expect(texts(withCodexLive(other, 'thread-1', differs, make)))
    .toEqual([['item-1', 'go'], ['item-2', 'A different answer.'], ['msg_c', 'First answer.']]);
  // An assistant message persisted before the stream was first shown is never taken for it.
  const earlier = join(root, 'earlier');
  const third = projection(earlier);
  const before = [message('item-1', 'user', 'go'), message('item-2', 'assistant', 'Same.')];
  stream(third, 'turn-2', [['msg_d', 'Same.', true]]);
  expect(texts(withCodexLive(earlier, 'thread-1', before, make))).toEqual([['item-1', 'go'], ['item-2', 'Same.'], ['msg_d', 'Same.']]);
  const after = [...before, message('item-3', 'user', 'again'), message('item-4', 'assistant', 'Same.')];
  expect(texts(withCodexLive(earlier, 'thread-1', after, make)))
    .toEqual([['item-1', 'go'], ['item-2', 'Same.'], ['item-3', 'again'], ['msg_d', 'Same.']]);
});

it('keeps a message still streaming unpaired until its completion is heard, then pairs only the exact final text', () => {
  const dir = join(root, 'streaming');
  const live = projection(dir);
  const history = [message('item-1', 'user', 'go')];
  stream(live, 'turn-1', [['msg_a', 'Partial']]);
  expect(texts(withCodexLive(dir, 'thread-1', history, make))).toEqual([['item-1', 'go'], ['msg_a', 'Partial']]);
  // History already holds a message beginning with the streamed text, but the stream is not complete: no pairing.
  const persisted = [...history, message('item-2', 'assistant', 'Partial answer.')];
  expect(texts(withCodexLive(dir, 'thread-1', persisted, make)))
    .toEqual([['item-1', 'go'], ['item-2', 'Partial answer.'], ['msg_a', 'Partial']]);
  live.observe('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg_a', text: 'Partial answer.' } });
  live.flush();
  expect(texts(withCodexLive(dir, 'thread-1', persisted, make))).toEqual([['item-1', 'go'], ['msg_a', 'Partial answer.']]);
});

it('isolates threads, turns and connections: a new turn or connection keeps nothing from the last one', () => {
  const dir = join(root, 'isolation');
  const live = projection(dir);
  stream(live, 'turn-1', [['msg_a', 'one']]);
  expect(readCodexLive(dir, 'thread-1')?.messages).toEqual([{ id: 'msg_a', text: 'one' }]);
  expect(readCodexLive(dir, 'thread-2')).toBeUndefined();
  // A late delta for a turn that is no longer the running one is not applied.
  stream(live, 'turn-2', [['msg_b', 'two']]);
  live.observe('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg_b', delta: ' stale' });
  live.flush();
  expect(readCodexLive(dir, 'thread-1')).toEqual({ threadId: 'thread-1', turnId: 'turn-2', messages: [{ id: 'msg_b', text: 'two' }] });
  // turn/completed keeps the record (history may lag); a new connection's projection starts empty.
  live.observe('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-2' } });
  expect(readCodexLive(dir, 'thread-1')?.messages).toEqual([{ id: 'msg_b', text: 'two' }]);
  const again = projection(dir);
  again.reset();
  expect(existsSync(join(dir, 'codex-live.json'))).toBe(false);
  expect(texts(withCodexLive(dir, 'thread-1', [], make))).toEqual([]);
});

it('bounds each message, each turn and every projection together', () => {
  const dir = join(root, 'bounds');
  const live = projection(dir);
  live.observe('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
  for (let i = 0; i < MAX_LIVE_MESSAGES + 5; i++)
    live.observe('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: `m${i}`, text: '' } });
  live.observe('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'm0', delta: 'x'.repeat(MAX_LIVE_TEXT + 10) });
  live.flush();
  const record = readCodexLive(dir, 'thread-1')!;
  expect(record.messages).toHaveLength(MAX_LIVE_MESSAGES);
  expect(record.messages[0]).toEqual({ id: 'm0', text: 'x'.repeat(MAX_LIVE_TEXT), truncated: true });

  // Many projections at once never hold more than MAX_LIVE_TOTAL of text together.
  const many: CodexLiveProjection[] = [];
  const count = Math.ceil(MAX_LIVE_TOTAL / (MAX_LIVE_MESSAGES * MAX_LIVE_TEXT)) + 2;
  for (let p = 0; p < count; p++) {
    const other = projection(join(root, `many-${p}`), `thread-${p}`);
    many.push(other);
    other.observe('turn/started', { threadId: other.threadId, turn: { id: 't' } });
    for (let i = 0; i < MAX_LIVE_MESSAGES; i++) {
      other.observe('item/started', { threadId: other.threadId, turnId: 't', item: { type: 'agentMessage', id: `m${i}`, text: '' } });
      other.observe('item/agentMessage/delta', { threadId: other.threadId, turnId: 't', itemId: `m${i}`, delta: 'y'.repeat(MAX_LIVE_TEXT) });
    }
    other.flush();
  }
  const total = [live, ...many].reduce((sum, p) =>
    sum + (readCodexLive(p.directory, p.threadId)?.messages.reduce((size, m) => size + m.text.length, 0) ?? 0), 0);
  expect(total).toBeLessThanOrEqual(MAX_LIVE_TOTAL);
  // Ended projections release their share.
  for (const p of [live, ...many]) p.reset();
  const fresh = projection(join(root, 'fresh'), 'thread-fresh');
  stream(fresh, 't', [['m', 'z'.repeat(1000)]]);
  expect(readCodexLive(fresh.directory, 'thread-fresh')?.messages[0]?.text).toHaveLength(1000);
  fresh.reset();
});

it('shows a tool call while it runs and then its persisted form under the same provider id, once; late and foreign items change nothing', async () => {
  const controller = new AbortController();
  const holder = new CodexApprovalHolder(directory);
  const worker = observeCodexApprovals(socket, 'thread-1', holder, controller.signal).finally(() => holder.end());
  await until(() => !!subscriber && readCodexApprovals(directory).answers);
  const native = new NativeCodexConversation(socket, 'thread-1', 'cid', () => {}, holder.directory);
  turns = [{ id: 'turn-2', status: 'inProgress', items: [user('item-1', 'build it', 'client-2')] }];
  notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-2' } });
  notify('item/started', { threadId: 'thread-1', turnId: 'turn-2', item: { type: 'commandExecution', id: 'call_1', command: 'npm run build', cwd: '/w', status: 'inProgress' } });
  // Streamed command output and reasoning are not recorded; another thread's tool is never shown here.
  notify('item/commandExecution/outputDelta', { threadId: 'thread-1', turnId: 'turn-2', itemId: 'call_1', delta: 'compiling' });
  notify('item/started', { threadId: 'thread-1', turnId: 'turn-2', item: { type: 'reasoning', id: 'rs_1', summary: ['hidden'] } });
  notify('item/started', { threadId: 'thread-2', turnId: 'turn-9', item: { type: 'commandExecution', id: 'call_x', command: 'ls', status: 'inProgress' } });

  await until(async () => ((await native.read()).tools ?? []).length === 1);
  let read = await native.read();
  expect(read.tools).toEqual([{ id: 'call_1', title: 'npm run build', status: 'inProgress', kind: 'commandExecution',
    rawInput: expect.objectContaining({}), replyTo: 'client-2' }]);
  expect(JSON.stringify(read.tools)).toContain('npm run build');
  expect(JSON.stringify(read)).not.toContain('compiling');
  expect(JSON.stringify(read)).not.toContain('hidden');

  // A command of an earlier turn completing late leaves the running turn's record as it is.
  notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'commandExecution', id: 'call_0', command: 'old', status: 'completed' } });
  notify('item/completed', { threadId: 'thread-1', turnId: 'turn-2', item: { type: 'commandExecution', id: 'call_1', command: 'npm run build', cwd: '/w',
    status: 'completed', aggregatedOutput: 'built', exitCode: 0 } });
  await until(async () => (await native.read()).tools?.[0]?.status === 'completed');
  read = await native.read();
  expect(read.tools!.map(t => [t.id, t.status])).toEqual([['call_1', 'completed']]);
  expect(JSON.stringify(read.tools![0]!.rawOutput)).toContain('built');
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-2' } });

  // Persisted under the same call id: one row, the persisted form.
  turns = [{ id: 'turn-2', status: 'completed', items: [user('item-1', 'build it', 'client-2'),
    { type: 'commandExecution', id: 'call_1', command: 'npm run build', cwd: '/w', status: 'completed', aggregatedOutput: 'built', exitCode: 0 }] }];
  read = await native.read();
  expect(read.tools!.map(t => [t.id, t.status, t.replyTo])).toEqual([['call_1', 'completed', 'client-2']]);
  controller.abort();
  await worker.catch(() => {});
  read = await native.read();
  expect(read.tools!.map(t => t.id)).toEqual(['call_1']);
});

it('bounds tool rows per turn and keeps reasoning and agent messages out of them', () => {
  const dir = join(root, 'tools');
  const live = projection(dir);
  live.observe('turn/started', { threadId: 'thread-1', turn: { id: 't' } });
  for (let i = 0; i < MAX_LIVE_TOOLS + 5; i++)
    live.observe('item/started', { threadId: 'thread-1', turnId: 't', item: { type: 'mcpToolCall', id: `call_${i}`, server: 's', tool: 'x', status: 'inProgress' } });
  live.observe('item/started', { threadId: 'thread-1', turnId: 't', item: { type: 'reasoning', id: 'rs' } });
  live.flush();
  const record = readCodexLive(dir, 'thread-1')!;
  expect(record.tools).toHaveLength(MAX_LIVE_TOOLS);
  expect(record.tools![0]).toMatchObject({ id: 'call_0', title: 's / x', status: 'inProgress', kind: 'mcpToolCall' });
  expect(record.messages).toEqual([]);
  live.reset();
});

it('appends one tool row per provider id and a change of the same call as its update, never a second row', async () => {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const previous = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = home;
  let transcript: NativeTranscript = { status: 'busy', messages: [], queued: [], finished: [],
    tools: [{ id: 'call_1', title: 'npm test', status: 'inProgress', kind: 'commandExecution' }] };
  const conversation = () => new NativeConversation({ id: 'session-t', cid: agentId('session-t') + '@' + 'e'.repeat(64), harness: 'codex', directory: home,
    connected: () => true, native: { submit: async () => {}, read: async () => transcript } } as any);
  const rows = (page: { events: Array<{ kind: string; toolCallId?: string; payload: any }> }) =>
    page.events.filter(e => e.kind === 'tool.upsert').map(e => [e.toolCallId, e.payload.status]);
  try {
    const c = conversation();
    await c.conversationPage({ limit: 100 });
    await c.conversationPage({ limit: 100 });
    transcript = { ...transcript, tools: [{ id: 'call_1', title: 'npm test', status: 'completed', kind: 'commandExecution' }] };
    await c.conversationPage({ limit: 100 });
    expect(rows(await c.conversationPage({ limit: 100 }))).toEqual([['call_1', 'inProgress'], ['call_1', 'completed']]);
    // A restart reads what was appended: the same call in the same form is not appended again.
    expect(rows(await conversation().conversationPage({ limit: 100 }))).toEqual([['call_1', 'inProgress'], ['call_1', 'completed']]);
  } finally {
    if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
  }
});

it('attributes a live row to the turn Codex streamed it in, never to a later running input', async () => {
  const controller = new AbortController();
  const holder = new CodexApprovalHolder(directory);
  const worker = observeCodexApprovals(socket, 'thread-1', holder, controller.signal).finally(() => holder.end());
  await until(() => !!subscriber && readCodexApprovals(directory).answers);
  const native = new NativeCodexConversation(socket, 'thread-1', 'cid', () => {}, holder.directory);
  notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
  notify('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg_a', text: '' } });
  notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg_a', text: 'First reply.' } });
  notify('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'commandExecution', id: 'call_1', command: 'ls', status: 'inProgress' } });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1' } });
  // History lags: turn-1 is persisted without its output, and a second App input already runs (turn/started for it
  // not heard yet). The live rows still answer turn-1's input, not the running one.
  turns = [
    { id: 'turn-0', status: 'completed', items: [user('item-0', 'old request', 'client-0'),
      { type: 'commandExecution', id: 'persist-old', command: 'old', status: 'completed' }] },
    { id: 'turn-1', status: 'completed', items: [user('item-1', 'one', 'client-1')] },
    { id: 'turn-terminal', status: 'completed', items: [user('item-terminal', 'terminal-only'),
      { type: 'commandExecution', id: 'persist-terminal', command: 'terminal', status: 'completed' }] },
    { id: 'turn-2', status: 'inProgress', items: [user('item-2', 'two', 'client-2')] },
  ];
  await until(async () => (await native.read()).messages.some(m => m.id === 'msg_a') && ((await native.read()).tools ?? []).length === 3);
  const read = await native.read();
  expect(read.messages.find(m => m.id === 'msg_a')).toMatchObject({ replyTo: 'client-1' });
  expect(read.tools!.map(tool => [tool.id, tool.replyTo])).toEqual([
    ['persist-old', 'client-0'], ['persist-terminal', undefined], ['call_1', 'client-1'],
  ]);
  controller.abort();
  await worker.catch(() => {});
});

it('never pairs a message whose completion was not heard, even when a later persisted text begins with it', () => {
  const dir = join(root, 'unfinished');
  const live = projection(dir);
  const history = [message('item-1', 'user', 'go')];
  stream(live, 'turn-1', [['msg_a', 'Partial']]);
  expect(texts(withCodexLive(dir, 'thread-1', history, make))).toEqual([['item-1', 'go'], ['msg_a', 'Partial']]);
  // The connection ends before the message completes; later history shows a message that begins with the same text.
  live.reset();
  const persisted = [...history, message('item-2', 'assistant', 'Partial answer, a different message.')];
  expect(texts(withCodexLive(dir, 'thread-1', persisted, make))).toEqual([['item-1', 'go'], ['item-2', 'Partial answer, a different message.']]);
  // A new turn after an unfinished one: still never paired by prefix.
  const next = projection(join(root, 'unfinished-2'));
  stream(next, 'turn-1', [['msg_b', 'Start']]);
  withCodexLive(next.directory, 'thread-1', history, make);
  stream(next, 'turn-2', []);
  expect(texts(withCodexLive(next.directory, 'thread-1', [...history, message('item-3', 'assistant', 'Start of something else.')], make)))
    .toEqual([['item-1', 'go'], ['item-3', 'Start of something else.']]);
  next.reset();
});

it('pairs a final message cut for display by its exact full text', () => {
  const dir = join(root, 'long-final');
  const live = projection(dir);
  const long = 'z'.repeat(MAX_LIVE_TEXT + 100);
  stream(live, 'turn-1', [['msg_a', long, true]]);
  const history = [message('item-1', 'user', 'go')];
  withCodexLive(dir, 'thread-1', history, make);
  const result = withCodexLive(dir, 'thread-1', [...history, message('item-2', 'assistant', long)], make);
  expect(result.map(m => [m.id, m.text.length])).toEqual([['item-1', 2], ['msg_a', long.length]]);
  live.reset();
});

it('keeps initial message text and tool titles within the process-wide bound', () => {
  const dir = join(root, 'title');
  const live = projection(dir);
  live.observe('turn/started', { threadId: 'thread-1', turn: { id: 't' } });
  live.observe('item/started', { threadId: 'thread-1', turnId: 't', item: { type: 'commandExecution', id: 'call_long', command: 'c'.repeat(100_000), status: 'inProgress' } });
  live.flush();
  expect(readCodexLive(dir, 'thread-1')!.tools![0]!.title.length).toBe(1024);
  // Fill the process-wide budget with other projections.
  const fillers: CodexLiveProjection[] = [];
  for (let p = 0; heldOf(fillers) < MAX_LIVE_TOTAL - 1024 && p < 20; p++) {
    const other = projection(join(root, `fill-${p}`), `fill-${p}`);
    fillers.push(other);
    other.observe('turn/started', { threadId: other.threadId, turn: { id: 't' } });
    for (let i = 0; i < MAX_LIVE_MESSAGES; i++) {
      other.observe('item/started', { threadId: other.threadId, turnId: 't', item: { type: 'agentMessage', id: `m${i}`, text: '' } });
      other.observe('item/agentMessage/delta', { threadId: other.threadId, turnId: 't', itemId: `m${i}`, delta: 'y'.repeat(MAX_LIVE_TEXT) });
    }
    other.flush();
  }
  // An initial text and a tool row past the bound: the text is cut to what fits; the row keeps at most a bounded title.
  live.observe('item/started', { threadId: 'thread-1', turnId: 't', item: { type: 'agentMessage', id: 'msg_big', text: 'x'.repeat(MAX_LIVE_TEXT) } });
  live.observe('item/started', { threadId: 'thread-1', turnId: 't', item: { type: 'commandExecution', id: 'call_2', command: 'd'.repeat(100_000), cwd: '/w', status: 'inProgress' } });
  live.flush();
  const all = [live, ...fillers];
  const total = all.reduce((sum, p) => { const r = readCodexLive(p.directory, p.threadId);
    return sum + (r?.messages.reduce((n, m) => n + m.text.length, 0) ?? 0) + (r?.tools ?? []).reduce((n, t) => n + JSON.stringify(t).length, 0); }, 0);
  expect(total).toBeLessThanOrEqual(MAX_LIVE_TOTAL);
  for (const tool of readCodexLive(dir, 'thread-1')!.tools ?? []) expect(tool.title.length).toBeLessThanOrEqual(1024);
  for (const p of all) p.reset();
});
const heldOf = (list: CodexLiveProjection[]) => list.reduce((sum, p) =>
  sum + (readCodexLive(p.directory, p.threadId)?.messages.reduce((n, m) => n + m.text.length, 0) ?? 0), 0);
