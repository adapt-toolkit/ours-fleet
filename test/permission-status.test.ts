import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { statusRequest } from '../src/notifications/status-producer.js';
import type { ConversationEventV1 } from '../src/session/conversation-types.js';
import { listFeed } from '../src/statuses/status-feed.js';
import { statusLedgerEntries } from '../src/statuses/status-ledger.js';
import { SESSION_ENDED_REASON, startPermissionProjection } from '../src/statuses/permission-projection.js';
import {
  closeStatus, deleteTaskStatuses, findStatus, markStatusSeen, pendingStatusNotifications, permissionStatusId, recordAnswer,
  recordPermissionRequest, recordPermissionResolution, statusAwaitsOwner, statusesDir, statusSeen, StatusError,
} from '../src/statuses/status-store.js';

const CID = 'A'.repeat(64);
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
      target: { kind: 'status', authorCid: CID, statusId: id }, taskId: 'task_T', delivery: 'until-resolved' } });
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

/** A session double with the adapters' conversation contract. */
function session(generation: string, history: ConversationEventV1[] = []) {
  const listeners = new Set<(event: ConversationEventV1) => void>();
  let seq = history.length;
  return {
    conversationSnapshot: () => ({ sessionGeneration: generation }) as any,
    conversationPage: () => ({ events: history, hasMore: false, snapshot: {} as any }),
    subscribeConversation: (listener: (event: ConversationEventV1) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    emit(event: Partial<ConversationEventV1>) {
      const full = { schemaVersion: 1, roleId: 'dev-1', eventId: `e${++seq}`, seq, at: new Date().toISOString(), sessionGeneration: generation, ...event } as ConversationEventV1;
      for (const listener of listeners) listener(full);
    },
    listeners,
  };
}
const requested = (permissionId: string, generation: string, title = 'Run tests'): Partial<ConversationEventV1> =>
  ({ kind: 'permission.requested', permissionId, toolCallId: 'tool-1', sessionGeneration: generation, payload: { title, options } as any });

describe('permission projection in the runner', () => {
  it('records live-generation requests with the mission bound when they arrive, and ends them with the native resolution', () => {
    const generation = randomUUID(), fake = session(generation);
    let binding: typeof author = author;
    const projection = startPermissionProjection(fake, () => binding, () => {});
    try {
      const first = randomUUID();
      fake.emit(requested(first, generation));
      binding = { ...author, taskId: 'task_later' };
      const id = permissionStatusId(CID, generation, first);
      expect(findStatus(id)).toMatchObject({ task_id: 'task_T', state: 'active' });
      // Another generation's record (replayed history) changes nothing.
      fake.emit(requested(randomUUID(), randomUUID()));
      expect(pendingStatusNotifications()).toHaveLength(1);
      fake.emit({ kind: 'permission.resolved', permissionId: first, payload: { decision: 'denied', decisionSource: 'manual', optionId: 'reject_once' } as any });
      expect(findStatus(id)).toMatchObject({ state: 'closed', task_id: 'task_T', permission: { resolution: { decision: 'denied', option_id: 'reject_once' } } });
    } finally { projection.stop(); }
    expect(fake.listeners.size).toBe(0);
  });

  it('a watcher restart in the live generation keeps its pending request answerable; a new generation ends the old one', () => {
    const generation = randomUUID(), pending = randomUUID();
    const history = [{ schemaVersion: 1, roleId: 'dev-1', eventId: 'e1', seq: 1, at: '2026-12-03T10:00:00.000Z', ...requested(pending, generation) } as ConversationEventV1];
    // A request written before the projection subscribed is recorded from the conversation.
    startPermissionProjection(session(generation, history), () => author, () => {}).stop();
    const id = permissionStatusId(CID, generation, pending);
    expect(findStatus(id)).toMatchObject({ state: 'active' });
    // Restarting the projection inside the same generation (reconnect, replay) never ends it.
    startPermissionProjection(session(generation, history), () => author, () => {}).stop();
    expect(findStatus(id)).toMatchObject({ state: 'active' });
    // A runner restart is a new session generation: the old request ended with its process.
    startPermissionProjection(session(randomUUID()), () => author, () => {}).stop();
    expect(findStatus(id)).toMatchObject({ state: 'closed', closed: { reason: SESSION_ENDED_REASON },
      permission: { resolution: { decision: 'cancelled', decision_source: 'automatic' } } });
    expect(findStatus(id)!.notification_events!.map(event => event.op)).toEqual(['send', 'resolve']);
  });

  it('a store failure never throws into the session; the change is retried, in order, with the next permission record', () => {
    const generation = randomUUID(), fake = session(generation), logs: string[] = [];
    const projection = startPermissionProjection(fake, () => author, line => logs.push(line));
    const blocker = join(statusesDir(), CID);
    try {
      mkdirSync(statusesDir(), { recursive: true });
      writeFileSync(blocker, 'not a directory');
      const first = randomUUID(), id = permissionStatusId(CID, generation, first);
      expect(() => fake.emit(requested(first, generation))).not.toThrow();
      expect(logs).toEqual([expect.stringContaining('permission status not recorded yet')]);
      rmSync(blocker);
      fake.emit({ kind: 'permission.resolved', permissionId: first, payload: { decision: 'allowed', decisionSource: 'manual', optionId: 'allow_once' } as any });
      expect(findStatus(id)).toMatchObject({ state: 'closed', permission: { resolution: { decision: 'allowed' } } });
      expect(findStatus(id)!.notification_events!.map(event => event.op)).toEqual(['send', 'resolve']);
    } finally { projection.stop(); }
  });
});
