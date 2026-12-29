import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listFeed } from '../src/statuses/status-feed.js';
import { findStatus, markStatusSeen, publishStatus, recordAnswer, recordPermissionRequest, recordPermissionResolution, resolveSeenNotifications, statusesDir } from '../src/statuses/status-store.js';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createTask, updateTaskMembers } from '../src/rooms-tasks/task-state.js';

const AGENT = agentId('agent') + '@' + 'a'.repeat(64), MEMBER = agentId('member') + '@' + 'b'.repeat(64), OUTSIDER = agentId('outsider') + '@' + 'c'.repeat(64);
const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 12, minute));
let previous: string | undefined, root: string;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'status-eligible-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

/** The reported case: 89 statuses, the first 73 already seen. */
function history() {
  const ids: string[] = [];
  for (let n = 0; n < 89; n++) {
    const kind = n === 80 ? 'question' : 'update';
    const status = publishStatus({ identityCid: AGENT, role: 'dev' }, { kind, title: `S${n}`, body: '', ...(kind === 'question' ? { interaction: { mode: 'text' } } : {}) },
      new Date(at(0).getTime() + n * 1000)).status;
    if (n < 73) markStatusSeen(status.status_id, 1);
    ids.push(status.status_id);
  }
  return ids;
}

describe('eligible listing (filter=eligible)', () => {
  it('counts and opens at the first unseen or waiting item, never the read history', () => {
    const ids = history();
    expect(listFeed({ kind: 'global' })).toMatchObject({ total: 89, opens_at: ids[73] });
    const eligible = listFeed({ kind: 'global' }, { eligible: true });
    expect(eligible).toMatchObject({ total: 16, unseen: 16, opens_at: ids[73], open_questions: [ids[80]], eligible: true, next_after: null });
    expect(eligible.items[0]!.status_id).toBe(ids[73]);
    expect(eligible.items.every(item => !item.seen)).toBe(true);
  });

  it('a seen update leaves; an open question stays until answered, then leaves', () => {
    const ids = history();
    markStatusSeen(ids[73]!, 1);
    markStatusSeen(ids[80]!, 1);
    let eligible = listFeed({ kind: 'agent', identityCid: AGENT }, { eligible: true });
    expect(eligible.total).toBe(15);
    expect(eligible.items.map(item => item.status_id)).toContain(ids[80]);
    recordAnswer(ids[80]!, { expectedRevision: 1, submissionId: 'sub-00001', text: 'yes' });
    eligible = listFeed({ kind: 'agent', identityCid: AGENT }, { eligible: true });
    expect(eligible).toMatchObject({ total: 14, open_questions: [] });
  });

  it('a pending permission stays eligible until the harness reports the decision', () => {
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
    const request = recordPermissionRequest({ identityCid: AGENT, role: 'dev' }, { sessionGeneration: 'g1', permissionId: 'p1', title: 'Run', options, requestedAt: at(1).toISOString() });
    markStatusSeen(request.status_id, 1);
    expect(listFeed({ kind: 'global' }, { eligible: true }).items.map(item => item.status_id)).toEqual([request.status_id]);
    recordPermissionResolution(AGENT, { sessionGeneration: 'g1', permissionId: 'p1', decision: 'allowed', decisionSource: 'manual', optionId: 'allow', at: at(2).toISOString() } as any);
    expect(listFeed({ kind: 'global' }, { eligible: true }).total).toBe(0);
  });

  it('pages the eligible set; a cursor whose item became seen still continues after its position', () => {
    const ids = history();
    const first = listFeed({ kind: 'global' }, { eligible: true, limit: 5 });
    expect(first.items.map(item => item.status_id)).toEqual(ids.slice(73, 78));
    // The whole first page was read meanwhile: the cursor is a position, not a membership.
    for (const id of ids.slice(73, 78)) markStatusSeen(id, 1);
    const next = listFeed({ kind: 'global' }, { eligible: true, limit: 5, after: first.next_after! });
    expect(next.items.map(item => item.status_id)).toEqual(ids.slice(78, 83));
    expect(next.total).toBe(11);
  });
});

describe('mission scope holds its members', () => {
  it('includes statuses members published outside any mission, not their other missions\' statuses or outsiders', () => {
    const task = createTask({ title: 'Mission', origin: { type: 'cli' }, start: false });
    updateTaskMembers(task.task_id, [{ name: 'member', identity_cid: MEMBER, slot: 'Developer', cowork_role: 'Developer' }]);
    const bound = publishStatus({ identityCid: AGENT, role: 'dev', taskId: task.task_id }, { kind: 'update', title: 'bound', body: '' }, at(1)).status;
    const loose = publishStatus({ identityCid: MEMBER, role: 'member' }, { kind: 'alert', title: 'loose', body: '' }, at(2)).status;
    publishStatus({ identityCid: MEMBER, role: 'member', taskId: 'task_other' }, { kind: 'update', title: 'other mission', body: '' }, at(3));
    publishStatus({ identityCid: OUTSIDER, role: 'x' }, { kind: 'update', title: 'outsider', body: '' }, at(4));
    expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.filter(item => !item.projected).map(item => item.status_id))
      .toEqual([bound.status_id, loose.status_id]);
  });
});

describe('seen reads the status notification', () => {
  it('seeing an update queues the resolve of its notification; a question is resolved only by its answer', () => {
    const update = publishStatus({ identityCid: AGENT, role: 'dev' }, { kind: 'update', title: 'u', body: '' }, at(1)).status;
    const question = publishStatus({ identityCid: AGENT, role: 'dev' }, { kind: 'question', title: 'q', body: '', interaction: { mode: 'text' } }, at(2)).status;
    markStatusSeen(update.status_id, 1);
    expect(findStatus(update.status_id)!.notification_events).toEqual([
      { op: 'send', eventId: `status:${update.status_id}:1`, delivery: 'inbox' },
      { op: 'resolve', eventId: `status:${update.status_id}:1` },
    ]);
    markStatusSeen(question.status_id, 1);
    expect(findStatus(question.status_id)!.notification_events).toEqual([{ op: 'send', eventId: `status:${question.status_id}:1`, delivery: 'until-resolved' }]);
  });
});

describe('rows of statuses seen before the link existed', () => {
  it('are resolved once by their own event IDs; unseen, questions and already linked statuses are untouched', () => {
    const old = publishStatus({ identityCid: AGENT, role: 'dev' }, { kind: 'alert', title: 'old', body: '' }, at(1)).status;
    const fresh = publishStatus({ identityCid: AGENT, role: 'dev' }, { kind: 'update', title: 'fresh', body: '' }, at(2)).status;
    const question = publishStatus({ identityCid: AGENT, role: 'dev' }, { kind: 'question', title: 'q', body: '', interaction: { mode: 'text' } }, at(3)).status;
    // As a Fleet before this change stored it: seen, its pushed row unread, no link.
    const dir = join(statusesDir(), AGENT);
    const file = readdirSync(dir).find(name => name.startsWith(old.status_id))!;
    const record = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    writeFileSync(join(dir, file), JSON.stringify({ ...record, seen_revision: 1, notification_events: undefined }));
    expect(resolveSeenNotifications()).toBe(1);
    expect(findStatus(old.status_id)!.notification_events).toEqual([{ op: 'resolve', eventId: `status:${old.status_id}:1` }]);
    expect(findStatus(fresh.status_id)!.notification_events).toHaveLength(1);
    expect(findStatus(question.status_id)!.notification_events).toHaveLength(1);
    expect(resolveSeenNotifications()).toBe(0);
  });
});
