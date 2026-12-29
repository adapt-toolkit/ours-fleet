import { agentId } from './fixtures/agent-id.mjs';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { statusRequest } from '../src/notifications/status-producer.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { listFeed } from '../src/statuses/status-feed.js';
import { statusLedgerEntries } from '../src/statuses/status-ledger.js';
import { readBindings, SESSION_ENDED_REASON, startPermissionProjection } from '../src/statuses/permission-projection.js';
import {
  closeStatus, deleteTaskStatuses, findStatus, markStatusSeen, pendingStatusNotifications, permissionStatusId, recordAnswer,
  recordPermissionRequest, recordPermissionResolution, statusAwaitsOwner, statusesDir, statusSeen, StatusError,
} from '../src/statuses/status-store.js';

const CID = agentId('Developer') + '@' + 'a'.repeat(64);
const author = { identityCid: CID, role: 'dev-1', displayName: 'Researcher', taskId: 'task_T' };
const options = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }];

let previous: string | undefined, root: string;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'permission-status-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

describe('permission statuses', () => {
  it('mirror the native request exactly, push once until resolved and end only with the harness resolution', () => {
    const generation = randomUUID(), permissionId = randomUUID();
    const input = { sessionGeneration: generation, permissionId, toolCallId: 'tool-1', title: 'Run npm test', options, requestedAt: '2026-12-03T10:00:00.000Z' };
    const status = recordPermissionRequest(author, input);
    const id = permissionStatusId(CID, generation, permissionId);
    expect(status).toMatchObject({ status_id: id, kind: 'permission', title: 'Run npm test', task_id: 'task_T', state: 'active',
      permission: { session_generation: generation, permission_id: permissionId, tool_call_id: 'tool-1',
        options: [{ option_id: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { option_id: 'reject_once', name: 'Deny', kind: 'reject_once' }] },
      notification_events: [{ op: 'send', eventId: id, delivery: 'until-resolved' }] });
    // The push names the agent and the harness's title, with the native identity as event and status.
    expect(statusRequest(status, status.notification_events![0]!)).toEqual({ path: '/api/v1/send', body: {
      eventId: id, title: 'Researcher needs permission: Run npm test', body: 'Open the feed',
      target: { kind: 'status', author: CID, statusId: id }, taskId: 'task_T', delivery: 'until-resolved' } });
    // The same request again changes nothing, including its mission.
    expect(recordPermissionRequest({ ...author, taskId: 'task_other' }, { ...input, title: 'other' })).toEqual(status);
    expect(findStatus(id)).toEqual(status);
    // Pending: waiting for the Owner; seeing it grants nothing and does not mark it seen; it is not a question.
    expect(statusAwaitsOwner(status)).toBe(true);
    expect(markStatusSeen(id, 1)).toMatchObject({ seen: false, changed: false });
    expect(() => recordAnswer(id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' })).toThrow(/only a question/);
    expect(() => closeStatus(author, id, 'nope')).toThrow(StatusError);

    const resolved = recordPermissionResolution(CID, { sessionGeneration: generation, permissionId, decision: 'allowed', decisionSource: 'manual', optionId: 'allow_once', at: '2026-12-03T10:05:00.000Z' })!;
    expect(resolved).toMatchObject({ state: 'closed', permission: { resolution: { decision: 'allowed', decision_source: 'manual', option_id: 'allow_once' } } });
    expect(resolved.notification_events!.map(event => event.op)).toEqual(['send', 'resolve']);
    // The Owner's own decision is seeing it; a repeated resolution adds nothing.
    expect(statusSeen(resolved)).toBe(true);
    expect(recordPermissionResolution(CID, { sessionGeneration: generation, permissionId, decision: 'denied', decisionSource: 'automatic', at: '2026-12-03T10:06:00.000Z' })).toEqual(resolved);
  });

  it('an ending without the Owner stays unseen until displayed; the session shows permissions through its own records', () => {
    const request = { sessionGeneration: randomUUID(), permissionId: randomUUID(), options, requestedAt: '2026-12-03T10:00:00.000Z' };
    const status = recordPermissionRequest(author, request);
    expect(status.title).toBe('Permission request');
    const ended = recordPermissionResolution(CID, { ...request, decision: 'cancelled', decisionSource: 'automatic', reason: 'the turn was cancelled', at: '2026-12-03T10:01:00.000Z' })!;
    expect(statusSeen(ended)).toBe(false);
    expect(statusAwaitsOwner(ended)).toBe(false);
    expect(markStatusSeen(ended.status_id, 1)).toMatchObject({ seen: true, changed: true });
    expect(statusLedgerEntries(ended)).toEqual([]);
  });

  it('the feed lists pending permissions with their options as awaiting the Owner; mission deletion removes them', () => {
    const request = { sessionGeneration: randomUUID(), permissionId: randomUUID(), title: 'Edit file', options, requestedAt: '2026-12-03T10:00:00.000Z' };
    const status = recordPermissionRequest(author, request);
    const feed = listFeed({ kind: 'mission', taskId: 'task_T' });
    expect(feed.items[0]).toMatchObject({ status_id: status.status_id, kind: 'permission', awaits_owner: true, seen: false,
      permission: { options: [{ option_id: 'allow_once' }, { option_id: 'reject_once' }] } });
    expect(feed.open_questions).toEqual([status.status_id]);
    expect(deleteTaskStatuses('task_T')).toBe(1);
    expect(findStatus(status.status_id)).toBeUndefined();
  });
});

/** A role: its real conversation ledger, and a session double over it for one generation (one runner start). */
function role(storeOptions: { segmentBytes?: number } = {}) {
  const stateDir = join(root, 'role');
  const store = new ConversationEventStore(join(stateDir, '.conversation'), { roleId: 'dev-1', ...storeOptions });
  const runs: Array<{ stop(): void }> = [];
  return {
    stateDir, store,
    start(generation: string, binding: () => typeof author | undefined = () => author, observe = false) {
      const projection = startPermissionProjection({
        conversationSnapshot: () => ({ sessionGeneration: generation }) as any,
        subscribeConversation: listener => store.subscribe(listener),
      }, { stateDir, binding, observe }, line => logs.push(line));
      runs.push(projection);
      return projection;
    },
    append(generation: string, event: Record<string, unknown>) {
      return store.append({ sessionGeneration: generation, source: 'agent', ...event } as any);
    },
    close() { for (const run of runs) run.stop(); store.close(); },
  };
}
let logs: string[] = [];
const requestedEvent = (permissionId: string, title = 'Run tests') =>
  ({ kind: 'permission.requested', permissionId, toolCallId: 'tool-1', payload: { title, options } });
const resolvedEvent = (permissionId: string, payload: Record<string, unknown>) => ({ kind: 'permission.resolved', permissionId, payload });

describe('permission projection in the runner', () => {
  beforeEach(() => { logs = []; });

  it('only sends actionable requests on recovery and keeps command titles in the App', async () => {
    const { setStatusChannel } = await import('../src/statuses/telegram.js');
    const r = role(), old = randomUUID(), live = randomUUID(), ended = randomUUID(), decided = randomUUID(), active = randomUUID();
    const sent: string[] = [];
    vi.stubEnv('OURS_TG_CONTROL_URL', 'http://localhost:12345');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true });
    });
    try {
      setStatusChannel({ route: 'dm', revision: 'r', workspace: 'https://app.test/workspace/a', since: '2025-01-01' });
      r.start(old).stop();
      r.append(old, requestedEvent(ended));
      r.append(live, requestedEvent(decided));
      r.append(live, resolvedEvent(decided, { decision: 'allowed', decisionSource: 'manual' }));
      r.append(live, requestedEvent(active, 'command --token=private'));
      r.start(live);
      const id = permissionStatusId(CID, live, active);
      expect(findStatus(id)?.title).toBe('command --token=private');
      expect(findStatus(permissionStatusId(CID, old, ended))?.state).toBe('closed');
      expect(findStatus(permissionStatusId(CID, live, decided))?.state).toBe('closed');
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toContain(encodeURIComponent(id));
      expect(sent[0]).toContain('Permission request');
      expect(sent[0]).not.toContain('private');
    } finally { r.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
  });

  it('records live requests with the generation\'s author and mission, keeps the full native title, and ends them with the native resolution', () => {
    const r = role(), generation = randomUUID();
    let binding = author;
    r.start(generation, () => binding);
    try {
      const first = randomUUID(), title = 'npm run build && ' + 'x'.repeat(240);
      r.append(generation, requestedEvent(first, title));
      binding = { ...author, taskId: 'task_later' };
      const id = permissionStatusId(CID, generation, first);
      expect(findStatus(id)).toMatchObject({ title, task_id: 'task_T', state: 'active' });
      r.append(generation, resolvedEvent(first, { decision: 'denied', decisionSource: 'manual', optionId: 'reject_once' }));
      expect(findStatus(id)).toMatchObject({ state: 'closed', task_id: 'task_T', permission: { resolution: { decision: 'denied', decision_source: 'manual', option_id: 'reject_once' } } });
    } finally { r.close(); }
  });

  it('a restart inside the live generation keeps a pending request answerable; a new generation ends a request nobody resolved', () => {
    const r = role(), generation = randomUUID(), pending = randomUUID();
    try {
      r.start(generation);
      r.append(generation, requestedEvent(pending));
      const id = permissionStatusId(CID, generation, pending);
      r.start(generation).stop();
      expect(findStatus(id)).toMatchObject({ state: 'active' });
      r.start(randomUUID());
      expect(findStatus(id)).toMatchObject({ state: 'closed', closed: { reason: SESSION_ENDED_REASON },
        permission: { resolution: { decision: 'cancelled', decision_source: 'automatic' } } });
      expect(findStatus(id)!.notification_events!.map(event => event.op)).toEqual(['send', 'resolve']);
    } finally { r.close(); }
  });

  it('R2a: a native resolution recorded before the restart is applied as recorded, never replaced by a synthetic ending', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    try {
      r.start(generation).stop();
      r.append(generation, requestedEvent(permissionId));
      // The projection of the request happened; the resolution was recorded natively but its projection was missed.
      recordPermissionRequest(author, { sessionGeneration: generation, permissionId, options, requestedAt: '2026-12-03T10:00:00.000Z' });
      r.append(generation, resolvedEvent(permissionId, { decision: 'allowed', decisionSource: 'manual', optionId: 'allow_once', reason: 'answered in the session' }));
      r.start(randomUUID());
      expect(findStatus(permissionStatusId(CID, generation, permissionId))).toMatchObject({ state: 'closed',
        permission: { resolution: { decision: 'allowed', decision_source: 'manual', option_id: 'allow_once', reason: 'answered in the session' } } });
    } finally { r.close(); }
  });

  it('R2b: a pending request recorded under the role\'s earlier identity is ended when the role restarts with a new identity', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID(), NEW = agentId('DeveloperReplacement') + '@' + 'a'.repeat(64);
    try {
      r.start(generation);
      r.append(generation, requestedEvent(permissionId));
      const old = permissionStatusId(CID, generation, permissionId);
      expect(findStatus(old)).toMatchObject({ state: 'active', author: { identity_cid: CID } });
      r.start(randomUUID(), () => ({ ...author, identityCid: NEW }));
      expect(findStatus(old)).toMatchObject({ state: 'closed', author: { identity_cid: CID }, closed: { reason: SESSION_ENDED_REASON } });
    } finally { r.close(); }
  });

  it('R3: a request whose projection failed is reconstructed at the next start from the ledger, with its original author and mission', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    const blocker = join(statusesDir(), CID);
    try {
      r.start(generation);
      mkdirSync(statusesDir(), { recursive: true });
      writeFileSync(blocker, 'not a directory');
      expect(() => r.append(generation, requestedEvent(permissionId))).not.toThrow();
      expect(logs.some(line => line.includes('permission status not recorded yet'))).toBe(true);
      expect(findStatus(permissionStatusId(CID, generation, permissionId))).toBeUndefined();
      rmSync(blocker);
      // The runner restarts (new generation, now bound to another mission) before any other record arrives.
      r.start(randomUUID(), () => ({ ...author, taskId: 'task_next' }));
      expect(findStatus(permissionStatusId(CID, generation, permissionId))).toMatchObject({
        task_id: 'task_T', author: { identity_cid: CID }, state: 'closed', closed: { reason: SESSION_ENDED_REASON } });
    } finally { r.close(); }
  });

  it('a live store failure is retried with the next conversation record of any kind, in order', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    const blocker = join(statusesDir(), CID);
    try {
      r.start(generation);
      mkdirSync(statusesDir(), { recursive: true });
      writeFileSync(blocker, 'not a directory');
      r.append(generation, requestedEvent(permissionId));
      rmSync(blocker);
      r.append(generation, { kind: 'message.chunk', payload: { messageId: 'm1', content: { type: 'text', text: 'working', bytes: 7 } } });
      expect(findStatus(permissionStatusId(CID, generation, permissionId))).toMatchObject({ state: 'active', task_id: 'task_T' });
    } finally { r.close(); }
  });

  it('provenance is never aged out while a request still needs it: 70 later generations, then storage recovers', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    const blocker = join(statusesDir(), CID);
    try {
      mkdirSync(statusesDir(), { recursive: true });
      writeFileSync(blocker, 'not a directory');
      r.start(generation);
      r.append(generation, requestedEvent(permissionId));
      for (let i = 0; i < 70; i++) r.start(randomUUID(), () => ({ ...author, taskId: `task_${i}` })).stop();
      expect(Object.keys(readBindings(r.stateDir))).toContain(generation);
      rmSync(blocker);
      r.start(randomUUID(), () => ({ ...author, taskId: 'task_now' }));
      expect(findStatus(permissionStatusId(CID, generation, permissionId))).toMatchObject({ task_id: 'task_T', state: 'closed', closed: { reason: SESSION_ENDED_REASON } });
      // Once nothing needs them, earlier generations' bindings are dropped; the live one stays.
      expect(Object.keys(readBindings(r.stateDir))).toHaveLength(1);
    } finally { r.close(); }
  });

  it('an unreadable part of the history never yields a synthetic ending; the recorded resolution wins once readable', () => {
    const r = role({ segmentBytes: 1 }), generation = randomUUID(), permissionId = randomUUID();
    try {
      r.start(generation).stop();
      r.append(generation, requestedEvent(permissionId));
      r.append(generation, resolvedEvent(permissionId, { decision: 'allowed', decisionSource: 'manual', optionId: 'allow_once' }));
      // The request was projected; the resolution's projection was missed, and its segment cannot be read now.
      recordPermissionRequest(author, { sessionGeneration: generation, permissionId, options, requestedAt: '2026-12-03T10:00:00.000Z' });
      const segments = readdirSync(join(r.stateDir, '.conversation')).filter(name => name.endsWith('.jsonl')).sort();
      const resolution = segments.map(name => join(r.stateDir, '.conversation', name)).find(path => readFileSync(path, 'utf8').includes('permission.resolved'))!;
      chmodSync(resolution, 0o000);
      const id = permissionStatusId(CID, generation, permissionId);
      expect(r.start(randomUUID()).reconcile()).toBe(false);
      expect(findStatus(id)).toMatchObject({ state: 'active' });
      expect(logs.some(line => line.includes('unreadable'))).toBe(true);
      chmodSync(resolution, 0o600);
      r.start(randomUUID());
      expect(findStatus(id)).toMatchObject({ state: 'closed', permission: { resolution: { decision: 'allowed', decision_source: 'manual', option_id: 'allow_once' } } });
    } finally { r.close(); }
  });

  it('unreadable bindings are reported, never treated as empty or overwritten', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    try {
      r.start(generation).stop();
      r.append(generation, requestedEvent(permissionId));
      const file = join(r.stateDir, '.permission-bindings.json');
      writeFileSync(file, '{ corrupt');
      expect(r.start(randomUUID()).reconcile()).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('{ corrupt');
      expect(findStatus(permissionStatusId(CID, generation, permissionId))).toBeUndefined();
    } finally { r.close(); }
  });

  it('a live request whose projection failed reaches the feed when storage is usable again, with no other record or restart', async () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    const blocker = join(statusesDir(), CID);
    try {
      mkdirSync(statusesDir(), { recursive: true });
      writeFileSync(blocker, 'not a directory');
      r.start(generation, () => author, true);
      r.append(generation, requestedEvent(permissionId));
      const id = permissionStatusId(CID, generation, permissionId);
      expect(findStatus(id)).toBeUndefined();
      rmSync(blocker);
      await vi.waitFor(() => expect(findStatus(id)).toMatchObject({ state: 'active', task_id: 'task_T' }), { timeout: 8000, interval: 50 });
    } finally { r.close(); }
  });

  /** A role whose request was projected and whose manual 'allowed' resolution is the newest ledger record. */
  function resolvedInNewestSegment() {
    const r = role({ segmentBytes: 1 }), generation = randomUUID(), permissionId = randomUUID();
    r.start(generation).stop();
    r.append(generation, requestedEvent(permissionId));
    r.append(generation, resolvedEvent(permissionId, { decision: 'allowed', decisionSource: 'manual', optionId: 'allow_once' }));
    recordPermissionRequest(author, { sessionGeneration: generation, permissionId, options, requestedAt: '2026-12-03T10:00:00.000Z' });
    const dir = join(r.stateDir, '.conversation');
    const newest = join(dir, readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort().at(-1)!);
    expect(readFileSync(newest, 'utf8')).toContain('permission.resolved');
    return { r, generation, permissionId, newest, id: permissionStatusId(CID, generation, permissionId) };
  }
  const allowedManual = { state: 'closed', permission: { resolution: { decision: 'allowed', decision_source: 'manual', option_id: 'allow_once' } } };

  it('a torn final record leaves its generation uncertain: no ending, provenance kept; the restored record applies', () => {
    const { r, generation, newest, id } = resolvedInNewestSegment();
    try {
      const text = readFileSync(newest, 'utf8');
      writeFileSync(newest, text.slice(0, text.length - 20));
      expect(r.start(randomUUID()).reconcile()).toBe(false);
      expect(findStatus(id)).toMatchObject({ state: 'active' });
      expect(Object.keys(readBindings(r.stateDir))).toContain(generation);
      expect(logs.some(line => line.includes('torn record'))).toBe(true);
      writeFileSync(newest, text);
      expect(r.start(randomUUID()).reconcile()).toBe(true);
      expect(findStatus(id)).toMatchObject(allowedManual);
    } finally { r.close(); }
  });

  it('a segment the manifest declares but which is missing leaves history uncertain; restoring it applies the recorded resolution', () => {
    const { r, newest, id } = resolvedInNewestSegment();
    try {
      renameSync(newest, newest + '.away');
      expect(JSON.parse(readFileSync(join(r.stateDir, '.conversation', 'manifest.json'), 'utf8')).segments).toContain(basename(newest));
      expect(r.start(randomUUID(), () => author).reconcile()).toBe(false);
      expect(findStatus(id)).toMatchObject({ state: 'active' });
      expect(logs.some(line => line.includes('missing'))).toBe(true);
      renameSync(newest + '.away', newest);
      r.start(randomUUID());
      expect(findStatus(id)).toMatchObject(allowedManual);
    } finally { r.close(); }
  });

  it('a native resolution found later replaces an earlier synthetic ending, without another push', () => {
    const { r, generation, permissionId, id } = resolvedInNewestSegment();
    try {
      recordPermissionResolution(CID, { sessionGeneration: generation, permissionId, decision: 'cancelled', decisionSource: 'automatic', reason: SESSION_ENDED_REASON, at: '2026-12-03T10:01:00.000Z' });
      const events = findStatus(id)!.notification_events;
      r.start(randomUUID());
      expect(findStatus(id)).toMatchObject(allowedManual);
      expect(findStatus(id)!.notification_events).toEqual(events);
      // A native resolution is never replaced.
      recordPermissionResolution(CID, { sessionGeneration: generation, permissionId, decision: 'denied', decisionSource: 'manual', at: '2026-12-03T10:02:00.000Z' });
      expect(findStatus(id)).toMatchObject(allowedManual);
    } finally { r.close(); }
  });

  it('a generation the store records as failed (an append did not complete) is never ended synthetically', () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    try {
      r.start(generation).stop();
      r.append(generation, requestedEvent(permissionId));
      recordPermissionRequest(author, { sessionGeneration: generation, permissionId, options, requestedAt: '2026-12-03T10:00:00.000Z' });
      // The real store's append failure path: nothing is written, the generation is recorded as failed.
      expect(() => r.append(generation, resolvedEvent(permissionId, { decision: 'allowed', decisionSource: 'manual', unserializable: 1n }))).toThrow();
      expect(JSON.parse(readFileSync(join(r.stateDir, '.conversation', 'manifest.json'), 'utf8')).failedGenerations).toEqual([generation]);
      expect(r.start(randomUUID()).reconcile()).toBe(false);
      const id = permissionStatusId(CID, generation, permissionId);
      expect(findStatus(id)).toMatchObject({ state: 'active' });
      expect(Object.keys(readBindings(r.stateDir))).toContain(generation);
      expect(logs.some(line => line.includes('failed ledger appends'))).toBe(true);
    } finally { r.close(); }
  });

  it('repairing only the conversation history wakes reconciliation: the recorded resolution applies with no other traffic', async () => {
    const { r, newest, id } = resolvedInNewestSegment();
    try {
      const text = readFileSync(newest, 'utf8');
      writeFileSync(newest, text.slice(0, text.length - 20));
      expect(r.start(randomUUID(), () => author, true).reconcile()).toBe(false);
      expect(findStatus(id)).toMatchObject({ state: 'active' });
      writeFileSync(newest, text);
      await vi.waitFor(() => expect(findStatus(id)).toMatchObject(allowedManual), { timeout: 8000, interval: 50 });
    } finally { r.close(); }
  });

  it('repairing only the bindings file wakes reconciliation: the request is projected with its recorded author', async () => {
    const r = role(), generation = randomUUID(), permissionId = randomUUID();
    try {
      r.start(generation).stop();
      r.append(generation, requestedEvent(permissionId));
      const file = join(r.stateDir, '.permission-bindings.json');
      const good = readFileSync(file, 'utf8');
      writeFileSync(file, '{ corrupt');
      expect(r.start(randomUUID(), () => ({ ...author, taskId: 'task_next' }), true).reconcile()).toBe(false);
      const id = permissionStatusId(CID, generation, permissionId);
      expect(findStatus(id)).toBeUndefined();
      writeFileSync(file, good);
      await vi.waitFor(() => expect(findStatus(id)).toMatchObject({ task_id: 'task_T', state: 'closed', closed: { reason: SESSION_ENDED_REASON } }), { timeout: 8000, interval: 50 });
    } finally { r.close(); }
  });
});

