/**
 * Ordinary native Codex approvals held for one App decision by Fleet's worker connection: a fake Codex App Server on a
 * private Unix socket raises approval requests on the rejoined thread; the App's decision is sent back once; a
 * terminal resolution retires the request without a claimed verdict; nothing else is ever answered.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { codexApprovalResponse, decideCodexApproval, observeCodexApprovals, readCodexApprovals } from '../src/native-codex-approvals.js';

let root: string, socket: string, directory: string;
let server: ReturnType<typeof createServer>, websocket: WebSocketServer;
let client: WebSocket | undefined;
const calls: Array<{ method: string; params: any }> = [];
const responses: Array<{ id: unknown; result: any }> = [];
beforeEach(async () => {
  root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ours-codex-approvals-'));
  socket = root + '/app.sock';
  directory = join(root, 'conversation', 'codex-approvals');
  calls.length = 0; responses.length = 0; client = undefined;
  server = createServer();
  websocket = new WebSocketServer({ server });
  websocket.on('connection', ws => {
    client = ws;
    ws.on('message', raw => {
      const message = JSON.parse(String(raw));
      if (message.method) {
        calls.push({ method: message.method, params: message.params });
        if (message.id !== undefined) ws.send(JSON.stringify({ id: message.id, result: message.method === 'thread/resume' ? { thread: { id: message.params.threadId } } : {} }));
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
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const raise = (id: number | string, method: string, params: object) => client!.send(JSON.stringify({ id, method, params }));

it('rejoins the thread without overrides, holds its approval requests and answers the first App decision once', async () => {
  const controller = new AbortController();
  const running = observeCodexApprovals(socket, 'thread-1', directory, controller.signal);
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
  // Codex confirms: only now is the App's decision recorded as applied; its decision file is gone.
  client!.send(JSON.stringify({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 7 } }));
  await until(() => readCodexApprovals(directory).asks.length === 0);
  expect(readCodexApprovals(directory).outcomes).toEqual([{ toolUseId: held.toolUseId, outcome: 'denied', decidedBy: 'app' }]);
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
  const running = observeCodexApprovals(socket, 'thread-1', directory, controller.signal);
  await until(() => readCodexApprovals(directory).answers);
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

it('a decision sent but never confirmed is recorded as unconfirmed, and an abort during setup ends cleanly', async () => {
  const controller = new AbortController();
  const running = observeCodexApprovals(socket, 'thread-1', directory, controller.signal);
  await until(() => readCodexApprovals(directory).answers);
  raise(21, 'item/fileChange/requestApproval', { threadId: 'thread-1', turnId: 't', itemId: 'patch_9' });
  await until(() => readCodexApprovals(directory).asks.length === 1);
  expect(decideCodexApproval(directory, readCodexApprovals(directory).asks[0].toolUseId, 'allow')).toBe('decided');
  await until(() => responses.length === 1);
  controller.abort();
  await running;
  expect(readCodexApprovals(directory).outcomes.at(-1)).toMatchObject({ outcome: 'ended', unconfirmed: true });
  // Aborted before setup finishes: returns promptly, holds nothing, leaves no heartbeat.
  const early = new AbortController();
  const starting = observeCodexApprovals(socket, 'thread-2', join(root, 'other', 'codex-approvals'), early.signal);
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
