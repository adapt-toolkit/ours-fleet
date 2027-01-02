import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PUSH_BODY_MAX, PUSH_TITLE_MAX, StatusNotificationProducer, statusPush, statusRequest } from '../src/notifications/status-producer.js';
import {
  closeStatus, findStatus, markStatusSeen, pendingStatusNotifications, publishStatus, recordAnswer,
} from '../src/statuses/status-store.js';

const CID = agentId('cid') + '@' + 'a'.repeat(64);
const agent = { identityCid: CID, role: 'dev-1', displayName: 'Researcher', taskId: 'task_T' };
const question = (title = 'Deploy now?') => ({ kind: 'question', title, body: '## Context\n\nStaging is green.', interaction: { mode: 'text' } });
const events = (id: string) => findStatus(id)!.notification_events ?? [];

let previous: string | undefined, root: string;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'status-producer-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

describe('committed status notification events', () => {
  it('one push per publication; resolve when a question is answered, closed or superseded, or an update is seen; nothing for other closes', () => {
    const update = publishStatus(agent, { kind: 'update', title: 'Build finished', body: '' }).status;
    expect(events(update.status_id)).toEqual([{ op: 'send', eventId: `status:${update.status_id}:1`, delivery: 'inbox' }]);
    markStatusSeen(update.status_id, 1);
    // Seen in the feed or its session: its notification row is read too (once).
    markStatusSeen(update.status_id, 1);
    closeStatus(agent, update.status_id, 'done');
    expect(events(update.status_id)).toEqual([{ op: 'send', eventId: `status:${update.status_id}:1`, delivery: 'inbox' },
      { op: 'resolve', eventId: `status:${update.status_id}:1` }]);

    const answered = publishStatus(agent, question()).status;
    expect(events(answered.status_id)).toEqual([{ op: 'send', eventId: `status:${answered.status_id}:1`, delivery: 'until-resolved' }]);
    recordAnswer(answered.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
    expect(events(answered.status_id).map(e => e.op)).toEqual(['send', 'resolve']);
    // A replayed answer adds nothing.
    recordAnswer(answered.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
    expect(events(answered.status_id)).toHaveLength(2);

    const closed = publishStatus(agent, question('Which branch?')).status;
    closeStatus(agent, closed.status_id, 'Found it');
    closeStatus(agent, closed.status_id, 'again');
    expect(events(closed.status_id)).toEqual([{ op: 'send', eventId: `status:${closed.status_id}:1`, delivery: 'until-resolved' },
      { op: 'resolve', eventId: `status:${closed.status_id}:1` }]);

    const old = publishStatus(agent, question('Old')).status;
    const replacement = publishStatus(agent, { ...question('New'), supersedes: old.status_id }).status;
    expect(events(old.status_id).map(e => e.op)).toEqual(['send', 'resolve']);
    // The new question pushes; closing the old one never suppresses it.
    expect(events(replacement.status_id)).toEqual([{ op: 'send', eventId: `status:${replacement.status_id}:1`, delivery: 'until-resolved' }]);
  });

  it('push text is the kind template with the agent name and title, a body preview, a status target and the mission', () => {
    const q = publishStatus(agent, question()).status;
    expect(statusPush(q)).toEqual({ title: 'Researcher asks: Deploy now?', body: 'Context' });
    expect(statusRequest(q, q.notification_events![0]!)).toEqual({ path: '/api/v1/send', body: {
      eventId: `status:${q.status_id}:1`, title: 'Researcher asks: Deploy now?', body: 'Context',
      target: { kind: 'status', author: CID, statusId: q.status_id }, taskId: 'task_T', delivery: 'until-resolved' } });
    // The coordinator is no member, but its question is about the mission and counts there.
    const about = publishStatus({ identityCid: CID, role: 'Assistant', about: { task_id: 'task_T', what: 'question', of: '' } }, question('Which region?')).status;
    expect(about).not.toHaveProperty('task_id');
    expect(statusRequest(about, about.notification_events![0]!).body).toMatchObject({ target: { kind: 'status', statusId: about.status_id }, taskId: 'task_T' });
    const alert = publishStatus({ identityCid: CID, role: 'helper' }, { kind: 'alert', title: 'Blocked', body: '' }).status;
    expect(statusPush(alert)).toEqual({ title: 'helper needs attention: Blocked', body: 'Open the feed' });
    expect(statusRequest(alert, alert.notification_events![0]!).body).not.toHaveProperty('taskId');
    expect(statusRequest(q, { op: 'resolve', eventId: `status:${q.status_id}:1` })).toEqual({ path: '/api/v1/resolve', body: { eventId: `status:${q.status_id}:1` } });
  });

  it('push previews fit the service\'s UTF-16 limits without splitting a character; the card keeps the full text', () => {
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const title = '🚀'.repeat(120), body = '😀'.repeat(5000);
    const status = publishStatus({ identityCid: CID, role: 'dev-1', displayName: '🤖'.repeat(64) }, { kind: 'question', title, body, interaction: { mode: 'text' } }).status;
    const push = statusPush(status);
    expect(push.title.length).toBeLessThanOrEqual(PUSH_TITLE_MAX);
    expect(push.body.length).toBeLessThanOrEqual(PUSH_BODY_MAX);
    expect(push.title).not.toMatch(loneSurrogate);
    expect(push.body).not.toMatch(loneSurrogate);
    expect(push.title.endsWith('…') && push.body.endsWith('…')).toBe(true);
    expect(findStatus(status.status_id)).toMatchObject({ title, body });
    // Text within the limits is unchanged.
    expect(statusPush(publishStatus(agent, { kind: 'update', title: '🚀 shipped', body: 'ok' }).status)).toEqual({ title: 'Researcher: 🚀 shipped', body: 'ok' });
  });
});

/** A notification-service double with the reviewed contract's answers. */
function service(options: { reject?: number; rejectEvent?: (eventId: string) => boolean } = {}) {
  const admitted = new Set<string>(), requests: Array<{ path: string; body: any }> = [];
  const state = { reject: options.reject };
  const request = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, body = JSON.parse(String(init.body));
    requests.push({ path, body });
    if (state.reject || options.rejectEvent?.(body.eventId)) return new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: state.reject ?? 503 });
    if (path === '/api/v1/send') { admitted.add(body.eventId); return new Response('{}', { status: 200 }); }
    if (!admitted.has(body.eventId)) return new Response(JSON.stringify({ error: { message: 'event not found' } }), { status: 404 });
    return new Response(JSON.stringify({ resolved: true }), { status: 200 });
  }) as typeof fetch;
  return { request, requests, admitted, state };
}
const config = { origin: 'http://127.0.0.1:1', token: 'x'.repeat(32) };
/** Join any pass in flight (including the constructor's), then run one fresh pass over the current state. */
const settle = async (producer: StatusNotificationProducer) => { await producer.drain(); await producer.drain(); };

describe('StatusNotificationProducer', () => {
  it('sends each status\'s events in order, acknowledges them and leaves nothing pending', async () => {
    const q = publishStatus(agent, question()).status;
    recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
    const u = publishStatus(agent, { kind: 'update', title: 'Done', body: '' }).status;
    const fake = service();
    const producer = new StatusNotificationProducer(config, () => {}, fake.request, false);
    try {
      await settle(producer);
      expect(fake.requests.map(r => [r.path, r.body.eventId])).toEqual([
        ['/api/v1/send', `status:${q.status_id}:1`], ['/api/v1/resolve', `status:${q.status_id}:1`], ['/api/v1/send', `status:${u.status_id}:1`]]);
      expect(pendingStatusNotifications()).toEqual([]);
      expect(findStatus(q.status_id)).not.toHaveProperty('notification_events');
    } finally { await producer.close(); }
  });

  it('retains events the service rejects or cannot reach, and sends them later exactly once each', async () => {
    const q = publishStatus(agent, question()).status;
    const fake = service({ reject: 503 }), warnings: string[] = [];
    const producer = new StatusNotificationProducer(config, line => warnings.push(line), fake.request, false);
    try {
      await settle(producer);
      expect(events(q.status_id)).toHaveLength(1);
      expect(warnings.at(-1)).toMatch(/HTTP 503.*retained/);
      // An older service without status targets (400) also keeps the event.
      fake.state.reject = 400;
      await settle(producer);
      expect(warnings, JSON.stringify(warnings)).toEqual(expect.arrayContaining([expect.stringMatching(/does not support status events/)]));
      expect(events(q.status_id)).toHaveLength(1);
      fake.state.reject = undefined;
      recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
      await settle(producer);
      expect(fake.requests.filter(r => !fake.state.reject).slice(-2).map(r => r.path)).toEqual(['/api/v1/send', '/api/v1/resolve']);
      expect(pendingStatusNotifications()).toEqual([]);
    } finally { await producer.close(); }
  });

  it('events the service keeps rejecting never starve later statuses: each bounded pass continues after the last one', async () => {
    // Equal timestamps are ordered by random status ID. Give the burst a fixed order
    // so the healthy event actually falls beyond the first 64-event pass.
    const start = Date.now() - 1000;
    const rejected = Array.from({ length: 64 }, (_, i) => publishStatus(agent, { kind: 'update', title: `Old ${i}`, body: '' }, new Date(start + i)).status);
    const healthy = publishStatus(agent, { kind: 'update', title: 'New', body: '' }).status;
    const blocked = new Set(rejected.map(s => `status:${s.status_id}:1`));
    const fake = service({ rejectEvent: id => blocked.has(id) });
    const producer = new StatusNotificationProducer(config, () => {}, fake.request, false);
    try {
      await settle(producer);
      expect(fake.admitted.has(`status:${healthy.status_id}:1`)).toBe(true);
      expect(events(healthy.status_id)).toEqual([]);
      // The rejected events stay durable and are attempted again on later passes.
      expect(pendingStatusNotifications().map(s => s.status_id)).toEqual(rejected.map(s => s.status_id));
      const attempts = fake.requests.filter(r => r.body.eventId === `status:${rejected[0]!.status_id}:1`).length;
      await settle(producer);
      expect(fake.requests.filter(r => r.body.eventId === `status:${rejected[0]!.status_id}:1`).length).toBeGreaterThan(attempts);
    } finally { await producer.close(); }
  });

  it('a resolve for an event the service never admitted has nothing to end and is acknowledged', async () => {
    const q = publishStatus(agent, question()).status;
    const fake = service();
    const producer = new StatusNotificationProducer(config, () => {}, fake.request, false);
    try {
      await settle(producer);
      fake.admitted.clear();
      closeStatus(agent, q.status_id, 'no longer needed');
      await settle(producer);
      expect(fake.requests.at(-1)).toMatchObject({ path: '/api/v1/resolve' });
      expect(pendingStatusNotifications()).toEqual([]);
    } finally { await producer.close(); }
  });
});

it.each(['accepted', 'legacy', 'unconfirmed'])('batches only resolves after successful sends (%s)', async mode => {
  const fake = service();
  const updates = Array.from({ length: 8 }, (_, i) =>
    publishStatus(agent, { kind: 'update', title: 'Update ' + i, body: '' }).status);
  const batches: string[][] = [];
  const producer = new StatusNotificationProducer(config, () => {}, async (url, init) => {
    const { eventIds } = JSON.parse(String(init?.body));
    if (!eventIds) return fake.request(url, init);
    batches.push(eventIds);
    if (mode === 'legacy') return new Response('unexpected field', { status: 400 });
    return new Response(JSON.stringify({ processed: mode === 'accepted' ? eventIds.length : 0 }));
  }, false);
  try {
    await settle(producer);
    for (const update of updates) markStatusSeen(update.status_id, 1);
    const fresh = publishStatus(agent, { kind: 'update', title: 'Just published', body: '' }).status;
    markStatusSeen(fresh.status_id, 1);
    await producer.drain();
    expect(batches).toHaveLength(1);
    expect(batches[0]!.sort()).toEqual(updates.map(s => 'status:' + s.status_id + ':1').sort());
    expect(fake.requests.filter(r => r.body.eventId === 'status:' + fresh.status_id + ':1').map(r => r.path))
      .toEqual(['/api/v1/send', '/api/v1/resolve']);
    expect(pendingStatusNotifications()).toHaveLength(mode === 'unconfirmed' ? updates.length : 0);
    expect(fake.requests.filter(r => r.path.endsWith('/resolve'))).toHaveLength(mode === 'legacy' ? 9 : 1);
  } finally { await producer.close(); }
});
