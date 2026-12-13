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
  expect(readCodexApprovals(directory).asks[0]).toMatchObject({ toolUseId: 'call_1', tool: 'Shell', title: 'Codex wants to run: rm -rf build', answerable: true });
  expect(decideCodexApproval(directory, 'call_9', 'allow')).toBe('not_held');
  expect(decideCodexApproval(directory, 'call_1', 'deny')).toBe('decided');
  expect(decideCodexApproval(directory, 'call_1', 'allow')).toBe('answered');
  await until(() => responses.length === 1);
  expect(responses).toEqual([{ id: 7, result: { decision: 'decline' } }]);
  await until(() => readCodexApprovals(directory).asks.length === 0);
  expect(readCodexApprovals(directory).outcomes).toEqual([{ toolUseId: 'call_1', outcome: 'denied', decidedBy: 'app' }]);
  controller.abort();
  await running;
  // Nothing else was answered.
  expect(responses.map(row => row.id)).toEqual([7]);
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
  expect(readCodexApprovals(directory).outcomes).toEqual([{ toolUseId: 'patch_1', outcome: 'ended' }]);
  controller.abort();
  await running;
  // The worker is gone: nothing is held for the App, the open request is the terminal's again, and no answer was sent.
  expect(readCodexApprovals(directory)).toMatchObject({ asks: [], answers: false });
  expect(readCodexApprovals(directory).outcomes.at(-1)).toEqual({ toolUseId: 'perm_1', outcome: 'ended' });
  expect(responses).toEqual([]);
  expect(decideCodexApproval(directory, 'perm_1', 'allow')).toBe('not_held');
});

it('maps decisions to each approval method\'s response shape', () => {
  expect(codexApprovalResponse({ method: 'item/commandExecution/requestApproval' }, 'allow')).toEqual({ decision: 'accept' });
  expect(codexApprovalResponse({ method: 'item/fileChange/requestApproval' }, 'deny')).toEqual({ decision: 'decline' });
  expect(codexApprovalResponse({ method: 'item/permissions/requestApproval', permissions: { network: { enabled: true }, other: 1 } }, 'allow'))
    .toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
  expect(codexApprovalResponse({ method: 'item/permissions/requestApproval', permissions: { network: { enabled: true } } }, 'deny'))
    .toEqual({ permissions: {}, scope: 'turn' });
});
