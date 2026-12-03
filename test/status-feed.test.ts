import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { feedScope, listFeed } from '../src/statuses/status-feed.js';
import { closeStatus, markStatusSeen, publishStatus, recordAnswer, StatusError } from '../src/statuses/status-store.js';
import { buildWebServer } from '../src/web/server.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';

const STANDALONE = 'A'.repeat(64), MISSION = 'B'.repeat(64), OTHER_MISSION = 'C'.repeat(64);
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

  it('parses scopes strictly', () => {
    expect(feedScope({})).toEqual({ kind: 'global' });
    expect(feedScope({ scope: 'agent', agent: 'ab'.repeat(32) })).toEqual({ kind: 'agent', identityCid: 'AB'.repeat(32) });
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

      expect((await post(`/api/v1/statuses/${s1.status_id}/seen`, { revision: 1 }, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
      expect((await post(`/api/v1/statuses/${s1.status_id}/seen`, { revision: 1 })).json()).toMatchObject({ changed: true, status: { seen: true } });
      expect((await post(`/api/v1/statuses/${m1.status_id}/seen`, { revision: 1 })).json()).toMatchObject({ changed: false, status: { seen: false, awaits_owner: true } });
      expect((await post(`/api/v1/statuses/${s1.status_id}/seen`, { revision: 1, extra: true })).statusCode).toBe(400);
    } finally { await server.app.close(); }
  });
});
