import { agentId } from './fixtures/agent-id.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listFeed } from '../src/statuses/status-feed.js';
import { findStatus, markStatusSeen, publishStatus, recordAnswer, recordPermissionRequest, recordPermissionResolution, resolveSeenNotifications, statusesDir } from '../src/statuses/status-store.js';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createTask, tasksDir, updateTaskMembers } from '../src/rooms-tasks/task-state.js';
import { stateRoot } from '../src/paths.js';
import { layoutRunPath } from '../src/rooms-tasks/layout-service.js';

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

function patchTask(taskId: string, change: object) {
  const path = join(tasksDir(), `${taskId}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...change }));
}
/** A running layout mission: its participants are in the layout run and its attached sessions in their links. */
function layoutMission() {
  const task = createTask({ title: 'Layout mission', origin: { type: 'cli' }, start: false });
  const run_id = `task-${task.task_id}`;
  patchTask(task.task_id, { state: 'active', layout: { name: 'pair', run_id, definition_hash: 'x' } });
  const runPath = layoutRunPath(run_id);
  const links = join(stateRoot(), 'session-associations', 'links');
  mkdirSync(links, { recursive: true });
  return {
    task, runPath,
    saveRun: (participants: object) => writeFileSync(runPath, JSON.stringify({ version: 1, participants }), { mode: 0o600 }),
    link: (state: string | undefined, taskId = task.task_id) => state
      ? writeFileSync(join(links, 'attached.json'), JSON.stringify({ version: 1, roleId: 'attached', cid: AGENT, taskId, roomId: 'r', state, requestId: 'request-1', updatedAt: '' }))
      : rmSync(join(links, 'attached.json')),
  };
}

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

  it('includes a layout mission\'s permanent agents and attached sessions while they are in it', () => {
    const { task, saveRun, link } = layoutMission();
    const ask = (identityCid: string, title: string, second: number) =>
      publishStatus({ identityCid, role: title }, { kind: 'question', title, body: '', interaction: { mode: 'text' } }, at(second)).status.status_id;
    const permanent = ask(MEMBER, 'permanent', 1), attached = ask(AGENT, 'attached', 2);
    ask(OUTSIDER, 'outsider', 3);
    publishStatus({ identityCid: AGENT, role: 'attached', taskId: 'task_other' }, { kind: 'alert', title: 'other mission', body: '' }, at(4));
    const waiting = () => listFeed({ kind: 'mission', taskId: task.task_id }, { eligible: true }).open_questions;
    expect(waiting()).toEqual([]);
    saveRun({ permanent: { owned: false, instance: { agent: 'permanent', cid: MEMBER } } });
    expect(waiting()).toEqual([permanent]);
    link('joining');
    expect(waiting()).toEqual([permanent]);
    link('attached');
    expect(waiting()).toEqual([permanent, attached]);
    // An attached session belongs to its own mission only.
    link('attached', 'task_other');
    expect(waiting()).toEqual([permanent]);
    link('leaving');
    expect(waiting()).toEqual([permanent, attached]);
    link(undefined);
    saveRun({ permanent: { owned: false, removed: { at: at(5).toISOString() }, instance: { agent: 'permanent', cid: MEMBER } } });
    expect(waiting()).toEqual([]);
    expect(listFeed({ kind: 'global' }).open_questions).toEqual(expect.arrayContaining([permanent, attached]));
  });

  it('gives permanent agents and sessions back their own statuses once the layout mission has ended', () => {
    const { task, saveRun, link } = layoutMission();
    saveRun({ permanent: { owned: false, instance: { agent: 'permanent', cid: MEMBER } } });
    link('attached');
    publishStatus({ identityCid: MEMBER, role: 'permanent' }, { kind: 'alert', title: 'later work', body: '' }, at(1));
    publishStatus({ identityCid: AGENT, role: 'attached' }, { kind: 'alert', title: 'later session', body: '' }, at(2));
    const titles = () => listFeed({ kind: 'mission', taskId: task.task_id }).items.map(item => item.title);
    expect(titles()).toEqual(['later work', 'later session']);
    patchTask(task.task_id, { state: 'done' });
    expect(titles()).toEqual([]);
  });

  it('one damaged session link leaves the other sessions and the mission\'s own statuses in place', () => {
    const { task, link } = layoutMission();
    link('attached');
    for (const [name, text] of [['torn', '{'], ['no-identity', JSON.stringify({ version: 1, roleId: 'x', taskId: task.task_id, state: 'attached' })]])
      writeFileSync(join(stateRoot(), 'session-associations', 'links', `${name}.json`), text!);
    const attached = publishStatus({ identityCid: AGENT, role: 'attached' }, { kind: 'alert', title: 'attached', body: '' }, at(1)).status;
    const bound = publishStatus({ identityCid: OUTSIDER, role: 'dev', taskId: task.task_id }, { kind: 'alert', title: 'bound', body: '' }, at(2)).status;
    expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.map(item => item.status_id)).toEqual([attached.status_id, bound.status_id]);
  });

  it('stays readable when the layout run cannot be read', () => {
    const { task, runPath } = layoutMission();
    writeFileSync(runPath, '{');
    const bound = publishStatus({ identityCid: AGENT, role: 'dev', taskId: task.task_id }, { kind: 'update', title: 'bound', body: '' }, at(1)).status;
    expect(listFeed({ kind: 'mission', taskId: task.task_id }).items.map(item => item.status_id)).toEqual([bound.status_id]);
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
