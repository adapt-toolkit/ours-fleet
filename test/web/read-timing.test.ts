import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuditSink } from '../../src/web/audit.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Hold the whole process, as synchronous file work does. */
const block = (ms: number) => { const until = Date.now() + ms; while (Date.now() < until); };

let dir: string, stop: Array<() => Promise<unknown>>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'read-timing-')); stop = []; });
afterEach(async () => { for (const close of stop) await close(); rmSync(dir, { recursive: true, force: true }); });

async function web(services: { role?: () => Promise<unknown>; page?: () => Promise<unknown>; tail?: (options: { signal: AbortSignal }) => Promise<unknown>; list?: () => Promise<unknown> }) {
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const server = await buildWebServer({
    audit: new AuditSink(join(dir, 'audit')),
    repository: { get: services.role ?? (async () => undefined), stateDir: () => undefined },
    query: { list: services.list ?? (async () => []) },
    session: async () => ({ conversationPage: services.page ?? (async () => ({ events: [] })), conversationTail: services.tail }),
  } as never, boundary, { auth });
  stop.push(() => server.close());
  const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange',
    headers: { ...boundary, authorization: `Bootstrap ${auth.bootstrapSecret}` } });
  const headers = { ...boundary, cookie: ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(value => value.split(';')[0]).join('; ') };
  const conversation = '/api/v1/roles/SecretName/conversation?after=private-cursor';
  const rows = () => server.audit.list().filter(row => row.action.startsWith('GET '));
  return { server, headers, conversation, rows, get: (url = conversation) => server.app.inject({ method: 'GET', url, headers }) };
}

it('names the longest stage and the process stall of a slow conversation read', async () => {
  const { get, rows } = await web({ page: async () => { await pause(150); block(1_000); return { events: [] }; } });
  expect((await get()).statusCode).toBe(200);
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  const row = rows()[0];
  expect(row).toMatchObject({ action: 'GET /api/v1/roles/:id/conversation', result: 'slow', stage: 'page' });
  expect(row.stageMs).toBeGreaterThanOrEqual(1_100);
  expect(row.latencyMs).toBeGreaterThanOrEqual(row.stageMs!);
  expect(row.loopDelayMs).toBeGreaterThanOrEqual(800);
});

it('tells waiting apart from a process stall', async () => {
  const { get, rows } = await web({ page: async () => { await pause(1_100); return { events: [] }; } });
  await get();
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  expect(rows()[0].loopDelayMs).toBeLessThan(500);
});

it('records nothing for a fast read', async () => {
  const { get, rows } = await web({});
  expect((await get()).statusCode).toBe(200);
  expect((await get('/api/v1/directory')).statusCode).toBeLessThan(500);
  expect(rows().filter(row => row.result === 'slow')).toEqual([]);
});

it('adds the failing stage to a rejected read and keeps private values out of the audit', async () => {
  const { get, rows, server } = await web({ role: async () => { throw new Error('private-detail'); } });
  await get();
  expect(rows()).toEqual([expect.objectContaining({ result: 'rejected', errorCode: 'internal', stage: 'role',
    stageMs: expect.any(Number), latencyMs: expect.any(Number), loopDelayMs: expect.any(Number) })]);
  const stored = readFileSync(join(dir, 'audit', 'audit.jsonl'), 'utf8') + JSON.stringify(server.audit.list());
  expect(stored).not.toMatch(/SecretName|private-detail|private-cursor/);
});

it('names a failed directory read', async () => {
  const { get, rows } = await web({ list: async () => { throw new Error('private-detail'); } });
  await get('/api/v1/directory');
  expect(rows()[0]).toMatchObject({ action: 'GET /api/v1/directory', stage: 'directory', latencyMs: expect.any(Number) });
});

/** Ask over a real connection and hang up after `ms`. */
async function hangUp(server: Awaited<ReturnType<typeof web>>['server'], path: string, headers: Record<string, string>, ms: number) {
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const sent = request({ host: '127.0.0.1', port: (server.app.server.address() as AddressInfo).port, path, headers });
  sent.on('error', () => undefined);
  sent.end();
  await pause(ms);
  sent.destroy();
}

it('records a slow read the browser gave up on, with the stage it was in', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const { server, headers, conversation, rows } = await web({ page: async () => { await waiting; return { events: [] }; } });
  await hangUp(server, conversation, headers, 1_200);
  try {
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toMatchObject({ result: 'aborted', stage: 'page' });
  } finally { release(); }
  await pause(50);
  expect(rows()).toHaveLength(1);
});

it.each([[1_200, ['aborted']], [200, []]])('does not count a read given up after %i ms as a failure as well', async (ms, results) => {
  const { server, headers, rows } = await web({
    tail: ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  });
  await hangUp(server, '/api/v1/roles/SecretName/conversation?latest=1', headers, ms);
  await pause(150);
  expect(rows().map(row => row.result)).toEqual(results);
});

it.each(['/api/v1/directory', '/api/v1/roles/SecretName/conversation'])('tells the browser the request ID of %s, never one it sent', async url => {
  const { server, headers, rows } = await web({
    page: async () => { throw new Error('private-detail'); }, list: async () => { throw new Error('private-detail'); } });
  const answer = await server.app.inject({ method: 'GET', url, headers: { ...headers, 'request-id': 'SecretId', 'x-ours-request-id': 'SecretId' } });
  expect(answer.headers['x-ours-request-id']).toBe(rows()[0].requestId);
  expect(JSON.stringify(rows())).not.toContain('SecretId');
});
