/**
 * Ordinary native Codex approvals held for one App decision by Fleet's worker connection: a fake Codex App Server on a
 * private Unix socket raises approval requests on the rejoined thread; the App's decision is sent back once; a
 * resolution retires the request without a claimed verdict (even after the App's decision was sent); a lost
 * connection keeps requests held for the App; nothing else is ever answered.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { CodexApprovalHolder, codexApprovalResponse, decideCodexApproval, observeCodexApprovals, readCodexApprovals } from '../src/native-codex-approvals.js';

let root: string, socket: string, directory: string;
let server: ReturnType<typeof createServer>, websocket: WebSocketServer;
let client: WebSocket | undefined;
let resumeStatus: object | undefined;
let holdResume = false;
let heldResume: { ws: WebSocket; id: number } | undefined;
const calls: Array<{ method: string; params: any }> = [];
const responses: Array<{ id: unknown; result: any }> = [];
beforeEach(async () => {
  root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ours-codex-approvals-'));
  socket = root + '/app.sock';
  directory = join(root, 'conversation', 'codex-approvals');
  calls.length = 0; responses.length = 0; client = undefined; resumeStatus = undefined; holdResume = false; heldResume = undefined;
  server = createServer();
  websocket = new WebSocketServer({ server });
  websocket.on('connection', ws => {
    client = ws;
    ws.on('message', raw => {
      const message = JSON.parse(String(raw));
      if (message.method) {
        calls.push({ method: message.method, params: message.params });
        if (message.method === 'thread/resume' && holdResume) { heldResume = { ws, id: message.id }; return; }
        if (message.id !== undefined) ws.send(JSON.stringify({ id: message.id, result: message.method === 'thread/resume'
          ? { thread: { id: message.params.threadId, ...(resumeStatus ? { status: resumeStatus } : {}) } } : {} }));
      } else responses.push({ id: message.id, result: message.result });
    });
  });
  server.listen(socket);
  await once(server, 'listening');
});
afterEach(async () => {
  websocket.close(); server.close();
  rmSync(root, { recursive: true, force: true });
});

const until = async (check: () => boolean, ms = 3000) => {
  const end = performance.now() + ms;
  while (!check()) { if (performance.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const raise = (id: number | string, method: string, params: object) => client!.send(JSON.stringify({ id, method, params }));
/** One worker: a holder for its life, one connection, ended with the worker. */
const worker = (thread: string, dir: string, signal: AbortSignal) => {
  const holder = new CodexApprovalHolder(dir);
  return observeCodexApprovals(socket, thread, holder, signal).finally(() => holder.end());
};

it('rejoins the thread without overrides, holds its approval requests and answers the first App decision once', async () => {
  const controller = new AbortController();
  const running = worker('thread-1', directory, controller.signal);
  await until(() => calls.some(call => call.method === 'thread/resume'));
  expect(calls.find(call => call.method === 'thread/resume')!.params).toEqual({ threadId: 'thread-1', excludeTurns: true });
  await until(() => readCodexApprovals(directory).answers);
  raise(7, 'item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'call_1', command: 'rm -rf build', reason: 'clean' });
  // Another thread's request, a non-approval request and an elicitation are never mirrored or answered.
  raise(8, 'item/commandExecution/requestApproval', { threadId: 'thread-2', itemId: 'call_x', command: 'ls' });
  raise(9, 'item/tool/call', { threadId: 'thread-1', tool: 'x' });
  raise(10, 'mcpServer/elicitation/request', { threadId: 'thread-1', message: 'ok?' });
  await until(() => readCodexApprovals(directory).asks.length === 1);
  const [held] = readCodexApprovals(directory).asks;
  expect(held).toMatchObject({ tool: 'Shell', title: 'Codex wants to run: rm -rf build', answerable: true, requestId: 7 });
  expect(held.toolUseId).toMatch(/^cx[0-9a-f]{32}$/);
  expect(decideCodexApproval(directory, 'cx' + '0'.repeat(32), 'allow')).toBe('not_held');
  expect(decideCodexApproval(directory, held.toolUseId, 'deny')).toBe('decided');
  expect(decideCodexApproval(directory, held.toolUseId, 'allow')).toBe('answered');
  await until(() => responses.length === 1);
  expect(responses).toEqual([{ id: 7, result: { decision: 'decline' } }]);
  // Written to Codex, not yet applied: still listed, decided and no longer answerable, with no outcome claimed.
  await until(() => readCodexApprovals(directory).asks[0]?.sent === 'deny');
  expect(readCodexApprovals(directory).asks[0].answerable).toBeUndefined();
  expect(decideCodexApproval(directory, held.toolUseId, 'allow')).toBe('not_held');
  expect(readCodexApprovals(directory).outcomes).toEqual([]);
  // Codex settles it. The notification names no actor or verdict (the terminal may have answered first), so the App's
  // verdict is never claimed as applied: answered, winner unknown. Its decision file is gone.
  client!.send(JSON.stringify({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 7 } }));
  await until(() => readCodexApprovals(directory).asks.length === 0);
  expect(readCodexApprovals(directory).outcomes).toEqual([{ toolUseId: held.toolUseId, outcome: 'ended', unattributed: true }]);
  // Two callbacks of one item (approvalId) are two requests; neither can reuse the earlier decision.
  raise(11, 'item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'call_1', approvalId: 'a-1', command: 'git push' });
  raise(12, 'item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'call_1', approvalId: 'a-2', command: 'git push --tags' });
  await until(() => readCodexApprovals(directory).asks.length === 2);
  const ids = readCodexApprovals(directory).asks.map(row => row.toolUseId);
  expect(new Set(ids).size).toBe(2);
  expect(ids).not.toContain(held.toolUseId);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(responses).toHaveLength(1);
  controller.abort();
  await running;
  // Nothing else was answered; the two undecided callbacks went back to the terminal with no verdict.
  expect(responses.map(row => row.id)).toEqual([7]);
  expect(readCodexApprovals(directory).outcomes.slice(-2)).toEqual(expect.arrayContaining(ids.map(toolUseId => ({ toolUseId, outcome: 'ended' }))));
});

it('a request answered in the terminal first leaves without a verdict; an ended worker leaves its requests to the terminal', async () => {
  const controller = new AbortController();
  const running = worker('thread-1', directory, controller.signal);
  // The holder beats from its start (it outlives connections): also wait until this worker has rejoined its thread.
  await until(() => readCodexApprovals(directory).answers && calls.some(call => call.method === 'thread/resume'));
  raise('r-1', 'item/fileChange/requestApproval', { threadId: 'thread-1', itemId: 'patch_1', reason: 'edit README' });
  raise('r-2', 'item/permissions/requestApproval', { threadId: 'thread-1', itemId: 'perm_1', permissions: { network: { enabled: true } } });
  await until(() => readCodexApprovals(directory).asks.length === 2);
  client!.send(JSON.stringify({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 'r-1' } }));
  await until(() => readCodexApprovals(directory).asks.length === 1);
  expect(readCodexApprovals(directory).outcomes).toEqual([{ toolUseId: expect.stringMatching(/^cx/), outcome: 'ended' }]);
  const open = readCodexApprovals(directory).asks[0].toolUseId;
  controller.abort();
  await running;
  // The worker is gone: nothing is held for the App, the open request is the terminal's again, and no answer was sent.
  expect(readCodexApprovals(directory)).toMatchObject({ asks: [], answers: false });
  expect(readCodexApprovals(directory).outcomes.at(-1)).toEqual({ toolUseId: open, outcome: 'ended' });
  expect(responses).toEqual([]);
  expect(decideCodexApproval(directory, open, 'allow')).toBe('not_held');
});

it('does not reuse an old card or answer for changed parameters after reconnect', async () => {
  const controller = new AbortController();
  const holder = new CodexApprovalHolder(directory);
  let running = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
  try {
    await until(() => readCodexApprovals(directory).answers && !!client);
    const params = { threadId: 'thread-1', turnId: 't', itemId: 'repeated', command: 'make' };
    raise(31, 'item/commandExecution/requestApproval', params);
    await until(() => readCodexApprovals(directory).asks.length === 1);
    const old = readCodexApprovals(directory).asks[0];
    const first = client!;
    first.terminate();
    await running;
    running = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
    await until(() => !!client && client !== first && calls.filter(call => call.method === 'thread/resume').length === 2);
    raise(41, 'item/commandExecution/requestApproval', { ...params, command: 'make install' });
    await until(() => readCodexApprovals(directory).asks.some(a => a.requestId === 41));
    expect(decideCodexApproval(directory, old.toolUseId, 'allow')).toBe('not_held');
    const {asks,outcomes}=readCodexApprovals(directory);
    expect(asks).toHaveLength(1);
    expect(asks[0].toolUseId).not.toEqual(old.toolUseId);
    expect(asks[0].title).toContain('make install');
    expect(outcomes).toContainEqual({toolUseId: old.toolUseId, outcome: 'ended'});
    expect(responses).toEqual([]);
  } finally { controller.abort(); await running; holder.end(); }
});

it('a lost connection keeps requests held for the App; one Codex delivers again keeps its identity, the rest leave', async () => {
  const controller = new AbortController();
  const holder = new CodexApprovalHolder(directory);
  let running = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
  await until(() => readCodexApprovals(directory).answers && !!client);
  // Equal timestamps are valid: directory enumeration/hash filenames never establish callback identity.
  const timestamp = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    raise(31, 'item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'call_a', command: 'make' });
    raise(32, 'item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'call_b', command: 'make install' });
    await until(() => readCodexApprovals(directory).asks.length === 2);
  } finally { timestamp.mockRestore(); }
  const asks = readCodexApprovals(directory).asks;
  const a = asks.find(ask => ask.itemId === 'call_a')!, b = asks.find(ask => ask.itemId === 'call_b')!;
  expect(a.at).toBe(b.at);
  const first = client!;
  first.terminate();
  await running;
  // The connection is gone, not the requests: both stay held and answerable, reconnecting; the App is told to retry.
  expect(readCodexApprovals(directory).asks.slice().sort((x,y)=>x.itemId!.localeCompare(y.itemId!)).map(row => [row.toolUseId, row.answerable, row.reconnecting])).toEqual([[a.toolUseId, true, true], [b.toolUseId, true, true]]);
  expect(readCodexApprovals(directory).outcomes).toEqual([]);
  expect(decideCodexApproval(directory, a.toolUseId, 'allow')).toBe('reconnecting');
  // Reconnect: Codex delivers call_a again under a new RPC id. It keeps its identity and is answerable again.
  running = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
  await until(() => !!client && client !== first && calls.filter(call => call.method === 'thread/resume').length === 2);
  raise(41, 'item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'call_a', command: 'make' });
  await until(() => readCodexApprovals(directory).asks.find(row => row.toolUseId === a.toolUseId)?.reconnecting === undefined);
  expect(decideCodexApproval(directory, a.toolUseId, 'allow')).toBe('decided');
  await until(() => responses.length === 1);
  expect(responses).toEqual([{ id: 41, result: { decision: 'accept' } }]);
  // call_b was not delivered again: it stays held (no timer ends it) until Codex shows it ended: its item completed.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(readCodexApprovals(directory).asks.find(row => row.toolUseId === b.toolUseId)).toMatchObject({ reconnecting: true, answerable: true });
  client!.send(JSON.stringify({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 't', item: { id: 'call_b' }, completedAtMs: 1 } }));
  await until(() => !readCodexApprovals(directory).asks.some(row => row.toolUseId === b.toolUseId));
  expect(readCodexApprovals(directory).outcomes).toEqual([{ toolUseId: b.toolUseId, outcome: 'ended' }]);
  controller.abort();
  await running;
  holder.end();
  expect(readCodexApprovals(directory).outcomes.at(-1)).toEqual({ toolUseId: a.toolUseId, outcome: 'ended', unconfirmed: true });
});

it('a rejoined thread that waits on no approval ends the held requests of a lost connection', async () => {
  const controller = new AbortController();
  const holder = new CodexApprovalHolder(directory);
  let running = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
  await until(() => readCodexApprovals(directory).answers && !!client);
  raise(51, 'item/fileChange/requestApproval', { threadId: 'thread-1', turnId: 't2', itemId: 'patch_x' });
  await until(() => readCodexApprovals(directory).asks.length === 1);
  const first = client!;
  first.terminate();
  await running;
  expect(readCodexApprovals(directory).asks[0]).toMatchObject({ reconnecting: true });
  // The thread is idle when rejoined: no approval is pending, so the held request ended meanwhile.
  resumeStatus = { type: 'idle' };
  running = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
  await until(() => readCodexApprovals(directory).asks.length === 0);
  expect(readCodexApprovals(directory).outcomes.at(-1)).toMatchObject({ outcome: 'ended' });
  controller.abort();
  await running;
  holder.end();
});

it('a worker that stops beating is stale: its requests are unknown, not gone, and the App is told to retry', () => {
  const holder = new CodexApprovalHolder(directory);
  holder.put({ toolUseId: 'cx' + 'a'.repeat(32), tool: 'Shell', title: 'Codex wants to run: ls', at: 1, answerable: true, requestId: 1,
    method: 'item/commandExecution/requestApproval', native: '[]', turnId: null, itemId: null });
  holder.end();
  // A clean end removes everything; simulate a hung worker instead: an old heartbeat with the ask still on disk.
  const hung = new CodexApprovalHolder(join(root, 'hung'));
  hung.put({ toolUseId: 'cx' + 'b'.repeat(32), tool: 'Shell', title: 'Codex wants to run: ls', at: 1, answerable: true, requestId: 1,
    method: 'item/commandExecution/requestApproval', native: '[]', turnId: null, itemId: null });
  (hung as any).beat && clearInterval((hung as any).beat);
  // This test's own process stands in for a worker that still runs but stopped beating.
  writeFileSync(join(root, 'hung', 'alive.json'), JSON.stringify({ at: Date.now() - 60_000, pid: process.pid }));
  expect(readCodexApprovals(join(root, 'hung'))).toMatchObject({ answers: false, stale: true, asks: [{ toolUseId: 'cx' + 'b'.repeat(32) }] });
  expect(decideCodexApproval(join(root, 'hung'), 'cx' + 'b'.repeat(32), 'allow')).toBe('unreachable');
  expect(readCodexApprovals(directory)).toMatchObject({ answers: false, stale: false, asks: [] });
  // A worker killed without its cleanup (its process is gone) holds nothing: not stale, no asks.
  writeFileSync(join(root, 'hung', 'alive.json'), JSON.stringify({ at: Date.now() - 60_000, pid: 2 ** 22 + 12345 }));
  expect(readCodexApprovals(join(root, 'hung'))).toMatchObject({ answers: false, stale: false, asks: [] });
});

it('a decision sent but never confirmed is recorded as unconfirmed, and an abort during setup ends cleanly', async () => {
  const controller = new AbortController();
  const running = worker('thread-1', directory, controller.signal);
  // The holder beats from its start (it outlives connections): also wait until this worker has rejoined its thread.
  await until(() => readCodexApprovals(directory).answers && calls.some(call => call.method === 'thread/resume'));
  raise(21, 'item/fileChange/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'patch_9' });
  await until(() => readCodexApprovals(directory).asks.length === 1);
  expect(decideCodexApproval(directory, readCodexApprovals(directory).asks[0].toolUseId, 'allow')).toBe('decided');
  await until(() => responses.length === 1);
  controller.abort();
  await running;
  expect(readCodexApprovals(directory).outcomes.at(-1)).toMatchObject({ outcome: 'ended', unconfirmed: true });
  // Aborted before setup finishes: returns promptly, holds nothing, leaves no heartbeat.
  const early = new AbortController();
  const starting = worker('thread-2', join(root, 'other', 'codex-approvals'), early.signal);
  early.abort();
  await starting;
  expect(readCodexApprovals(join(root, 'other', 'codex-approvals')).answers).toBe(false);
});

it('maps decisions to each approval method\'s response shape', () => {
  expect(codexApprovalResponse({ method: 'item/commandExecution/requestApproval' }, 'allow')).toEqual({ decision: 'accept' });
  expect(codexApprovalResponse({ method: 'item/fileChange/requestApproval' }, 'deny')).toEqual({ decision: 'decline' });
  expect(codexApprovalResponse({ method: 'item/permissions/requestApproval', permissions: { network: { enabled: true }, other: 1 } }, 'allow'))
    .toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
  expect(codexApprovalResponse({ method: 'item/permissions/requestApproval', permissions: { network: { enabled: true } } }, 'deny'))
    .toEqual({ permissions: {}, scope: 'turn' });
});


it('certifies availability only after thread resume, withdraws it on disconnect and restores it on rejoin', async () => {
  const holder = new CodexApprovalHolder(directory);
  const controller = new AbortController();
  let observed: Promise<void> | undefined;
  try {
    expect(readCodexApprovals(directory)).toMatchObject({ answers: false, stale: false });
    holdResume = true;
    observed = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
    await until(() => !!heldResume);
    expect(readCodexApprovals(directory).answers).toBe(false);
    heldResume!.ws.send(JSON.stringify({ id: heldResume!.id, result: { thread: { id: 'thread-1' } } }));
    await until(() => readCodexApprovals(directory).answers);
    client!.terminate(); await observed;
    expect(readCodexApprovals(directory)).toMatchObject({ answers: false, stale: false });
    holdResume = false;
    observed = observeCodexApprovals(socket, 'thread-1', holder, controller.signal);
    await until(() => readCodexApprovals(directory).answers);
  } finally { controller.abort(); await observed; holder.end(); }
});


it('a missing socket never certifies attachment and returns for the worker to retry', async () => {
  const holder = new CodexApprovalHolder(directory);
  const controller = new AbortController();
  const logs: string[] = [];
  try {
    await observeCodexApprovals(join(root,'missing.sock'),'thread-1',holder,controller.signal,line=>logs.push(line));
    expect(readCodexApprovals(directory)).toMatchObject({answers:false,stale:false});
    expect(logs).toHaveLength(1);
  } finally { controller.abort(); holder.end(); }
});

it('mirrors fieldless MCP tool confirmations on the right thread and routes each answer exactly once', async () => {
  const controller = new AbortController();
  const running = worker('thread-1', directory, controller.signal);
  try {
    await until(() => readCodexApprovals(directory).answers);
    const method = 'mcpServer/elicitation/request';
    const params = { threadId: 'thread-1', turnId: null, serverName: 'ours', mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'get_messages', tool_params: { limit: 1 } },
      requestedSchema: { type: 'object', properties: {} }, message: 'Allow tool get_messages?' };
    raise(81, method, { ...params, threadId: 'other' });
    raise(82, method, { ...params, mode: 'url' });
    raise(83, method, { ...params, requestedSchema: { type: 'object', properties: { note: { type: 'string' } } } });
    raise(84, method, { ...params, _meta: { codex_approval_kind: 'browser_auth' } });
    raise(85, method, { ...params, _meta: { codex_requires_user_input: true } });
    raise(86, method, params);
    raise(87, method, { ...params, _meta: null });
    await until(() => readCodexApprovals(directory).asks.some(a => a.requestId === 87));
    const { asks } = readCodexApprovals(directory);
    expect(asks).toHaveLength(2);
    expect(responses).toEqual([]);
    const first = asks.find(a => a.requestId === 86)!;
    const second = asks.find(a => a.requestId === 87)!;
    expect(first).toMatchObject({ title: 'ours: Allow tool get_messages?', answerable: true, choices: [{kind:'accept'}, {kind:'decline'}] });
    expect(first.native).not.toEqual(second.native);
    expect(JSON.stringify(asks)).not.toContain('tool_params');
    expect(decideCodexApproval(directory, first.toolUseId, 'allow', {offered: 1})).toBe('not_offered');
    expect(decideCodexApproval(directory, first.toolUseId, 'allow', {offered: 0})).toBe('decided');
    expect(decideCodexApproval(directory, second.toolUseId, 'deny', {offered: 1})).toBe('decided');
    await until(() => responses.length === 2);
    expect(responses).toEqual([{id:86,result:{action:'accept',content:{},_meta:null}}, {id:87,result:{action:'decline',content:null,_meta:null}}]);
    for (const requestId of [86,87]) client!.send(JSON.stringify({method:'serverRequest/resolved',params:{threadId:'thread-1',requestId}}));
    await until(() => !readCodexApprovals(directory).asks.length);
  } finally { controller.abort(); await running; }
});
