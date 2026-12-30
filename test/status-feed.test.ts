import { agentId } from './fixtures/agent-id.mjs';
import { createWelcomeFeed } from '../src/statuses/welcome-feed.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { feedScope, listFeed } from '../src/statuses/status-feed.js';
import { closeStatus, findStatus, markStatusSeen, publishStatus, recordAnswer, recordPermissionRequest, statusesDir, StatusError } from '../src/statuses/status-store.js';
import { buildWebServer } from '../src/web/server.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';

const STANDALONE = agentId('standalone') + '@' + 'a'.repeat(64), MISSION = agentId('mission') + '@' + 'b'.repeat(64), OTHER_MISSION = agentId('other-mission') + '@' + 'c'.repeat(64);
const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 12, minute));
const update = (title: string) => ({ kind: 'update', title, body: '' });
const question = (title: string) => ({ kind: 'question', title, body: '', interaction: { mode: 'text' } });

let previous: string | undefined, root: string;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'status-feed-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const s1 = publishStatus({ identityCid: STANDALONE, role: 'helper' }, update('Standalone update'), at(1)).status;
  const m1 = publishStatus({ identityCid: MISSION, role: 'dev-1', taskId: 'task_T' }, question('Deploy?'), at(2)).status;
  const m2 = publishStatus({ identityCid: MISSION, role: 'dev-1', taskId: 'task_T' }, { kind: 'alert', title: 'Blocked', body: '' }, at(3)).status;
  const o1 = publishStatus({ identityCid: OTHER_MISSION, role: 'dev-2', taskId: 'task_U' }, update('Other mission'), at(4)).status;
  return { s1, m1, m2, o1 };
}
const ids = (scope: Parameters<typeof listFeed>[0]) => listFeed(scope).items.map(item => item.status_id);

describe('scopes and order', () => {
  it('global is chronological; an agent outside missions is in global and agent feeds only; mission shows all its agents\' kinds', () => {
    const { s1, m1, m2, o1 } = fixture();
    expect(ids({ kind: 'global' })).toEqual([s1.status_id, m1.status_id, m2.status_id, o1.status_id]);
    expect(ids({ kind: 'agent', identityCid: STANDALONE })).toEqual([s1.status_id]);
    expect(ids({ kind: 'mission', taskId: 'task_T' })).toEqual([m1.status_id, m2.status_id]);
    expect(ids({ kind: 'mission', taskId: 'task_U' })).toEqual([o1.status_id]);
    expect(ids({ kind: 'mission', taskId: 'task_none' })).toEqual([]);
    expect(listFeed({ kind: 'mission', taskId: 'task_T' }).items.map(item => item.kind)).toEqual(['question', 'alert']);
  });

  it('pages chronologically with totals for the whole scope', () => {
    const { s1, m1, m2, o1 } = fixture();
    const first = listFeed({ kind: 'global' }, { limit: 3 });
    expect(first).toMatchObject({ total: 4, unseen: 4, next_after: m2.status_id, opens_at: s1.status_id, caught_up: false, open_questions: [m1.status_id] });
    expect(listFeed({ kind: 'global' }, { after: first.next_after!, limit: 3 })).toMatchObject({ items: [expect.objectContaining({ status_id: o1.status_id })], next_after: null });
    expect(() => listFeed({ kind: 'global' }, { after: 'st_unknown000' })).toThrow(StatusError);
    expect(() => listFeed({ kind: 'global' }, { limit: 201 })).toThrow(StatusError);
  });

  it('counts unseen statuses by author and kind over the whole scope, whatever the page', () => {
    const { s1, m1 } = fixture();
    publishStatus({ identityCid: STANDALONE, role: 'helper' }, update('Another'), at(5));
    const expected = [
      { identity_cid: STANDALONE, kind: 'update', count: 2 }, { identity_cid: MISSION, kind: 'question', count: 1 },
      { identity_cid: MISSION, kind: 'alert', count: 1 }, { identity_cid: OTHER_MISSION, kind: 'update', count: 1 },
    ];
    const first = listFeed({ kind: 'global' }, { limit: 1, eligible: true });
    expect(first).toMatchObject({ items: [expect.objectContaining({ status_id: s1.status_id })], unseen_from: expected });
    expect(listFeed({ kind: 'global' }, { limit: 1, eligible: true, after: m1.status_id }).unseen_from).toEqual(expected);
    // Reading one lowers only its own count; the product's welcome cards have no author and are never listed here.
    markStatusSeen(s1.status_id, 1);
    const left = listFeed({ kind: 'global' }).unseen_from;
    expect(left).toHaveLength(4);
    expect(left).toEqual(expect.arrayContaining([{ ...expected[0]!, count: 1 }, ...expected.slice(1)]));
  });

  it('parses scopes strictly', () => {
    expect(feedScope({})).toEqual({ kind: 'global' });
    expect(feedScope({ scope: 'agent', agent: agentId('Helper') + '@' + 'AB'.repeat(32) })).toEqual({ kind: 'agent', identityCid: agentId('Helper') + '@' + 'ab'.repeat(32) });
    expect(feedScope({ scope: 'mission', task: 'task_T' })).toEqual({ kind: 'mission', taskId: 'task_T' });
    for (const query of [{ scope: 'agent' }, { scope: 'agent', agent: 'dev-1' }, { scope: 'mission' }, { scope: 'mission', task: '../x' },
      { scope: 'global', task: 'task_T' }, { scope: 'everything' }]) expect(() => feedScope(query), JSON.stringify(query)).toThrow(StatusError);
  });
});

describe('seen state (Owner requirement 12)', () => {
  it('informational statuses are seen once displayed; an open question stays unseen until answered', () => {
    const { s1, m1, m2 } = fixture();
    expect(markStatusSeen(s1.status_id, 1)).toMatchObject({ seen: true, changed: true });
    expect(markStatusSeen(s1.status_id, 1).changed).toBe(false);
    // Displaying the question, however often, never marks it seen: the feed opens there again.
    expect(markStatusSeen(m1.status_id, 1)).toMatchObject({ seen: false, changed: false });
    markStatusSeen(m2.status_id, 1);
    expect(listFeed({ kind: 'global' })).toMatchObject({ opens_at: m1.status_id, unseen: 2, open_questions: [m1.status_id] });
    // Answered: seen, and no longer waiting.
    recordAnswer(m1.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
    const after = listFeed({ kind: 'mission', taskId: 'task_T' });
    expect(after).toMatchObject({ unseen: 0, caught_up: true, open_questions: [], opens_at: m2.status_id });
    expect(after.items[0]).toMatchObject({ answered: true, seen: true, awaits_owner: false });
  });

  it('a question ended without the Owner\'s answer becomes informational: seen once displayed', () => {
    const { m1 } = fixture();
    closeStatus({ identityCid: MISSION, role: 'dev-1' }, m1.status_id, 'No longer needed');
    expect(listFeed({ kind: 'mission', taskId: 'task_T' }).items[0]).toMatchObject({ state: 'closed', seen: false, awaits_owner: false });
    expect(markStatusSeen(m1.status_id, 1)).toMatchObject({ seen: true, changed: true });
  });

  it('a stale or future revision does not mark the current revision seen', () => {
    const { s1 } = fixture();
    expect(markStatusSeen(s1.status_id, 2)).toMatchObject({ seen: false, changed: false });
    expect(() => markStatusSeen(s1.status_id, 0)).toThrow(StatusError);
    expect(() => markStatusSeen('st_unknown000', 1)).toThrow(StatusError);
  });
});

describe('HTTP routes', () => {
  it('list and read need an authenticated browser; seen also needs CSRF', async () => {
    const { s1, m1 } = fixture();
    const boundary = { origin: 'http://127.0.0.1:49274', host: '127.0.0.1:49274' };
    mkdirSync(join(root, 'auth'), { recursive: true });
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(root, 'auth')));
    const server = await buildWebServer({} as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const headers = { host: boundary.host, origin: boundary.origin, cookie, 'x-csrf-token': exchange.json().csrfToken };
      const anonymous = { host: boundary.host, origin: boundary.origin };
      const get = (url: string, h: Record<string, string> = headers) => server.app.inject({ method: 'GET', url, headers: h });
      const post = (url: string, body: unknown, h: Record<string, string> = headers) =>
        server.app.inject({ method: 'POST', url, headers: { ...h, 'content-type': 'application/json' }, payload: JSON.stringify(body) });

      createWelcomeFeed(at(0));
      const welcome = listFeed({ kind: 'global' }).items.slice(0, 2);
      expect(welcome.map(item => item.author?.role)).toEqual(['Ours', 'Ours']);
      for (const item of welcome) {
        const url = '/api/v1/statuses/' + encodeURIComponent(item.status_id);
        expect((await get(url)).json().status.body).toContain('Ours');
        expect((await post(url + '/seen', { revision: 2 })).statusCode).toBe(400);
        expect((await post(url + '/seen', { revision: 1 })).json()).toEqual({ seen: true });
        createWelcomeFeed(at(5));
        expect((await get(url)).json().status.seen).toBe(true);
      }
      expect(listFeed({ kind: 'global' }, { eligible: true }).items.some(i => i.status_id.startsWith('welcome:'))).toBe(false);
      expect((await get('/api/v1/statuses', anonymous)).statusCode).toBe(401);
      expect((await get(`/api/v1/statuses?scope=mission&task=task_T`)).json()).toMatchObject({ total: 2, opens_at: m1.status_id, open_questions: [m1.status_id] });
      expect((await get(`/api/v1/statuses?scope=agent&agent=${STANDALONE}`)).json().items.map((item: any) => item.status_id)).toEqual([s1.status_id]);
      expect((await get('/api/v1/statuses?scope=agent&agent=dev-1')).statusCode).toBe(400);
      expect((await get('/api/v1/statuses?scope=global&role=dev-1')).statusCode).toBe(400);
      expect((await get(`/api/v1/statuses/${s1.status_id}`, anonymous)).statusCode).toBe(401);
      const read = (await get(`/api/v1/statuses/${s1.status_id}`)).json().status;
      expect(read).toMatchObject({ status_id: s1.status_id, seen: false, awaits_owner: false });
      expect(read).not.toHaveProperty('seen_revision');
      expect((await get('/api/v1/statuses/st_unknown000')).statusCode).toBe(404);

      const batch = '/api/v1/statuses/seen';
      const other = publishStatus({ identityCid: MISSION, role: 'dev-1' }, update('Also seen')).status;
      const items = [{ status_id: s1.status_id, revision: 2 }, { status_id: m1.status_id, revision: 1 },
        { status_id: other.status_id, revision: 1 }];
      expect((await post(batch, { items }, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
      expect((await post(batch, { items: [...items, { status_id: 'invalid' }] })).statusCode).toBe(400);
      expect((await post(batch, { items })).json()).toEqual({ changed: 1 });
      expect((await post(batch, { items })).json()).toEqual({ changed: 0 });
      expect(findStatus(other.status_id)?.seen_revision).toBe(1);
      expect(findStatus(m1.status_id)?.seen_revision).toBeUndefined();
      expect(findStatus(s1.status_id)?.seen_revision).toBeUndefined();
      expect((await post(`/api/v1/statuses/${s1.status_id}/seen`, { revision: 1 }, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
      expect((await post(`/api/v1/statuses/${s1.status_id}/seen`, { revision: 1 })).json()).toMatchObject({ changed: true, status: { seen: true } });
      expect((await post(`/api/v1/statuses/${m1.status_id}/seen`, { revision: 1 })).json()).toMatchObject({ changed: false, status: { seen: false, awaits_owner: true } });
      expect((await post(`/api/v1/statuses/${s1.status_id}/seen`, { revision: 1, extra: true })).statusCode).toBe(400);
    } finally { await server.app.close(); }
  });

  it('routes the longest valid status IDs: real permission IDs exceed the router default of 100 characters', async () => {
    const boundary = { origin: 'http://127.0.0.1:49274', host: '127.0.0.1:49274' };
    mkdirSync(join(root, 'auth'), { recursive: true });
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(root, 'auth')));
    const server = await buildWebServer({} as any, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const headers = { host: boundary.host, origin: boundary.origin, cookie, 'x-csrf-token': exchange.json().csrfToken };
      const options = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }];
      const author = { identityCid: MISSION, role: 'dev-1', taskId: 'task_T' };
      // A harness's UUID generation and permission ID (the common case), and the longest IDs the store accepts.
      const typical = recordPermissionRequest(author, { sessionGeneration: randomUUID(), permissionId: randomUUID(), toolCallId: 't1', title: 'Run tests', options, requestedAt: at(5).toISOString() });
      const longest = recordPermissionRequest(author, { sessionGeneration: 'g'.repeat(64), permissionId: 'p'.repeat(256), toolCallId: 't2', title: 'Deploy', options, requestedAt: at(6).toISOString() });
      expect(typical.status_id.length).toBeGreaterThan(100);
      for (const status of [typical, longest]) {
        const id = encodeURIComponent(status.status_id);
        const read = await server.app.inject({ method: 'GET', url: `/api/v1/statuses/${id}`, headers });
        expect(read.statusCode).toBe(200);
        expect(read.json().status).toMatchObject({ status_id: status.status_id, kind: 'permission', awaits_owner: true });
        const seen = await server.app.inject({ method: 'POST', url: `/api/v1/statuses/${id}/seen`, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify({ revision: 1 }) });
        expect(seen.statusCode).toBe(200);
        expect(seen.json()).toMatchObject({ changed: false, status: { awaits_owner: true } });
        // A permission is decided through the harness's own route, never answered as a question: refused by the
        // status routes for that reason, not by the router.
        for (const action of ['answer', 'answer/deliver']) {
          const refused = await server.app.inject({ method: 'POST', url: `/api/v1/statuses/${id}/${action}`, headers: { ...headers, 'content-type': 'application/json' },
            payload: JSON.stringify(action === 'answer' ? { expectedRevision: 1, submissionId: 'sub-00000001', text: 'yes' } : {}) });
          expect(refused.statusCode, action).not.toBe(414);
          expect([400, 409], action).toContain(refused.statusCode);
          expect(findStatus(status.status_id)).toMatchObject({ state: 'active' });
          expect(findStatus(status.status_id)!.answer).toBeUndefined();
        }
      }
      // The harness decision route carries the permission ID itself (up to 256 characters) in its path.
      const decide = await server.app.inject({ method: 'POST', url: `/api/v1/roles/dev-1/permissions/${'p'.repeat(256)}`,
        headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify({ commandId: 'c1', sessionGeneration: 'g', optionId: 'allow_once' }) });
      expect(decide.statusCode).not.toBe(414);
    } finally { await server.app.close(); }
  });
});

it('an agent feed does not read other authors’ files and tracks reads at the correct revision', () => {
  const { s1, m1 } = fixture();
  writeFileSync(join(statusesDir(), MISSION, m1.status_id + '.json'), 'invalid unrelated status');
  const scope = feedScope({ scope: 'agent', agent: STANDALONE });
  const page = listFeed(scope, { eligible: true, limit: 1 });
  expect(page.total).toBe(1);
  markStatusSeen(s1.status_id, 1);
  expect(listFeed(scope, { eligible: true, limit: 1 }).total).toBe(0);
  expect(() => listFeed({ kind: 'agent', identityCid: MISSION })).toThrow();
});
