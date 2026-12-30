import { agentId } from './fixtures/agent-id.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { STATUS_KINDS, statusKind } from '../src/statuses/status-kinds.js';
import {
  closeStatus, deleteAuthorStatuses, deleteTaskStatuses, findStatus, listAllStatuses, listAuthorStatuses, publishStatus,
  markStatusSeen, pendingStatusNotifications, statusesDir, StatusError, STATUS_BODY_MAX_BYTES,
} from '../src/statuses/status-store.js';

const A = agentId('Helper') + '@' + 'a1'.repeat(32), B = agentId('Dev') + '@' + 'b2'.repeat(32);
const standalone = { identityCid: A, role: 'helper', displayName: 'Helper' };
const missionAgent = { identityCid: B, role: 'dev-1', taskId: 'task_T1' };
const update = (extra: Record<string, unknown> = {}) => ({ kind: 'update', title: 'Build finished', body: 'All **green**.', ...extra });
const question = (extra: Record<string, unknown> = {}) => ({
  kind: 'question', title: 'Deploy now?', body: 'Staging is ready.',
  interaction: { mode: 'single', options: [{ id: 'yes', label: 'Deploy', recommended: true }, { id: 'no', label: 'Wait' }], allowOther: true },
  ...extra,
});
const code = (fn: () => unknown) => { try { fn(); } catch (error) { return error instanceof StatusError ? [error.code, error.message] : ['other', String(error)]; } return ['none', '']; };

let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  mkdirSync('.test-artifacts', { recursive: true });
  process.env.OURS_FLEET_HOME = mkdtempSync(join('.test-artifacts', 'status-store-'));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; });

describe('publish', () => {
  it('stores the full envelope for an agent without a mission, author from the binding', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    const { status, replayed } = publishStatus(standalone, update(), now);
    expect(replayed).toBe(false);
    expect(status).toEqual({
      version: 1, status_id: status.status_id, source: 'fleet', kind: 'update',
      author: { identity_cid: A, role: 'helper', display_name: 'Helper' },
      revision: 1, title: 'Build finished', body: 'All **green**.', attachments: [], state: 'active',
      created_at: now.toISOString(), updated_at: now.toISOString(),
      // The push event is committed with the publication itself.
      notification_events: [{ op: 'send', eventId: `status:${status.status_id}:1`, delivery: 'inbox' }],
    });
    expect(status.status_id).toMatch(/^st_[a-z0-9]+$/);
    expect(status).not.toHaveProperty('task_id');
    expect(findStatus(status.status_id)).toEqual(status);
  });

  it('takes the mission only from the task binding and refuses caller-supplied author or task', () => {
    expect(publishStatus(missionAgent, question()).status).toMatchObject({ task_id: 'task_T1', author: { identity_cid: B, role: 'dev-1' } });
    for (const field of ['author', 'task_id', 'taskId', 'authorCid', 'source'])
      expect(code(() => publishStatus(standalone, update({ [field]: field === 'author' ? { identity_cid: B } : 'task_X' })))[0]).toBe('invalid_request');
    expect(listAuthorStatuses(A)).toEqual([]);
    expect(code(() => publishStatus({ identityCid: 'not-a-cid', role: 'x' }, update()))[0]).toBe('forbidden');
  });

  it('enforces native limits with errors naming the limit and stores nothing', () => {
    const body = 'x'.repeat(70 * 1024);
    expect(code(() => publishStatus(standalone, update({ body })))).toEqual(['limit_exceeded', 'body exceeds the 64 KiB Markdown limit']);
    expect(code(() => publishStatus(standalone, update({ title: 't'.repeat(121) })))).toEqual(['limit_exceeded', 'title exceeds the 120-character limit']);
    const attachment = { id: '00000000-0000-4000-8000-000000000001', name: 'r.md', media_type: 'text/markdown', size: 3, sha256: 'a'.repeat(64) };
    expect(code(() => publishStatus(standalone, update({ attachments: Array(11).fill(attachment) })))[1]).toMatch(/at most 10 attachments/);
    expect(listAuthorStatuses(A)).toEqual([]);
    // Exactly at the limits is accepted: 120 code points (not UTF-16 units), 64 KiB of UTF-8, 10 attachments.
    const ok = publishStatus(standalone, update({ title: '😀'.repeat(120), body: 'é'.repeat(STATUS_BODY_MAX_BYTES / 2), attachments: Array(10).fill(attachment) }));
    expect(ok.status.attachments).toHaveLength(10);
  });

  it('validates kinds, questions and their modes', () => {
    for (const [input, message] of [
      [update({ kind: 'progress' }), /kind must be one of update, secret, question, alert/],
      [update({ kind: 'permission' }), /kind must be one of/],
      [update({ kind: 'constructor' }), /kind must be one of/],
      [update({ interaction: { mode: 'text' } }), /cannot have an interaction/],
      [question({ interaction: undefined }), /needs an interaction/],
      [question({ interaction: { mode: 'single', options: [{ id: 'a', label: 'A' }] } }), /2-12 options/],
      [question({ interaction: { mode: 'multi', options: Array.from({ length: 13 }, (_, i) => ({ id: `o${i}`, label: 'x' })) } }), /2-12 options/],
      [question({ interaction: { mode: 'single', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] } }), /not unique/],
      [question({ interaction: { mode: 'text', options: [] } }), /no options/],
      [question({ interaction: { mode: 'vote' } }), /text, single or multi/],
      [update({ title: 'two\nlines' }), /one line/],
      [update({ extra: 1 }), /unsupported field extra/],
    ] as const) expect(code(() => publishStatus(standalone, input))[1]).toMatch(message);
    expect(publishStatus(standalone, question({ interaction: { mode: 'text', placeholder: 'Your answer' } })).status.interaction).toEqual({ mode: 'text', placeholder: 'Your answer' });
  });

  it('replays a request_key with the same content and refuses it for different content', () => {
    const first = publishStatus(standalone, update({ request_key: 'build-1' }));
    const again = publishStatus(standalone, update({ request_key: 'build-1' }));
    expect(again).toEqual({ status: first.status, replayed: true });
    expect(code(() => publishStatus(standalone, update({ request_key: 'build-1', title: 'Other' })))[0]).toBe('idempotency_conflict');
    // Keys are per author.
    expect(publishStatus({ ...standalone, identityCid: B }, update({ request_key: 'build-1' })).status.status_id).not.toBe(first.status.status_id);
    expect(listAuthorStatuses(A)).toHaveLength(1);
  });

  it('a new question supersedes and closes the author\'s own older question, never another agent\'s', () => {
    const old = publishStatus(standalone, question()).status;
    const other = publishStatus(missionAgent, question()).status;
    const next = publishStatus(standalone, question({ title: 'Deploy to prod?', supersedes: old.status_id }));
    expect(next.superseded).toMatchObject({ status_id: old.status_id, state: 'closed', closed: { reason: 'superseded', superseded_by: next.status.status_id } });
    expect(findStatus(old.status_id)).toMatchObject({ state: 'closed', revision: 1 });
    expect(code(() => publishStatus(standalone, question({ supersedes: other.status_id })))[0]).toBe('forbidden');
    expect(findStatus(other.status_id)!.state).toBe('active');
    expect(code(() => publishStatus(standalone, update({ supersedes: old.status_id })))[1]).toMatch(/only a question can supersede/);
    expect(code(() => publishStatus(standalone, question({ supersedes: 'st_missing000' })))[0]).toBe('not_found');
  });


  it('a retried publish completes a supersede interrupted between its two writes, exactly once', () => {
    const old = publishStatus(standalone, question()).status;
    const next = publishStatus(standalone, question({ title: 'Deploy to prod?', supersedes: old.status_id, request_key: 'replace-1' }));
    // Simulate a crash after the replacement was stored but before the old question was closed.
    writeFileSync(join(statusesDir(), A, `${old.status_id}.json`), JSON.stringify(old, null, 2) + '\n');
    expect(findStatus(old.status_id)!.state).toBe('active');
    const retried = publishStatus(standalone, question({ title: 'Deploy to prod?', supersedes: old.status_id, request_key: 'replace-1' }));
    expect(retried.replayed).toBe(true);
    expect(retried.status).toEqual(next.status);
    expect(retried.superseded).toMatchObject({ status_id: old.status_id, state: 'closed', closed: { reason: 'superseded', superseded_by: next.status.status_id } });
    expect(findStatus(old.status_id)).toMatchObject({ state: 'closed', closed: { superseded_by: next.status.status_id } });
    // A later replay changes nothing and reports no second close.
    const again = publishStatus(standalone, question({ title: 'Deploy to prod?', supersedes: old.status_id, request_key: 'replace-1' }));
    expect(again).toEqual({ status: next.status, replayed: true });
    expect(listAuthorStatuses(A)).toHaveLength(2);
  });
});

describe('close', () => {
  it('closes only the author\'s own status, with a reason, idempotently', () => {
    const mine = publishStatus(standalone, question()).status;
    const theirs = publishStatus(missionAgent, update()).status;
    expect(code(() => closeStatus(standalone, theirs.status_id, 'not needed'))[0]).toBe('forbidden');
    expect(findStatus(theirs.status_id)).toEqual(theirs);
    const closed = closeStatus(standalone, mine.status_id, 'Found the answer myself', new Date('2026-12-03T13:00:00Z'));
    expect(closed).toMatchObject({ changed: true, status: { state: 'closed', closed: { reason: 'Found the answer myself', at: '2026-12-03T13:00:00.000Z' }, revision: 1 } });
    expect(closeStatus(standalone, mine.status_id, 'again').changed).toBe(false);
    expect(code(() => closeStatus(standalone, mine.status_id, ''))[0]).toBe('invalid_request');
    expect(code(() => closeStatus(standalone, 'st_missing000', 'x'))[0]).toBe('not_found');
  });
});

describe('the same news waiting for the Owner', () => {
  const other = { ...missionAgent, identityCid: agentId('other') + '@' + 'c'.repeat(64), role: 'other' };

  it('is not published twice by one author, or by two agents of one mission, while it is unseen', () => {
    const first = publishStatus(missionAgent, update({ request_key: 'a' })).status;
    expect(publishStatus(missionAgent, update({ request_key: 'b', body: `  ${update().body}\n` })))
      .toMatchObject({ duplicate: true, replayed: true, status: { status_id: first.status_id } });
    expect(publishStatus(other, update())).toMatchObject({ duplicate: true, status: { status_id: first.status_id } });
    expect(listAllStatuses()).toHaveLength(1);
    expect(pendingStatusNotifications().flatMap(item => item.events)).toHaveLength(1);
    // Different content, kind or mission is other news.
    expect(publishStatus(other, update({ title: 'Something else' })).duplicate).toBeUndefined();
    expect(publishStatus(other, update({ kind: 'alert' })).duplicate).toBeUndefined();
    expect(publishStatus({ ...other, taskId: 'task_T2' }, update()).duplicate).toBeUndefined();
    // Also for the same author: a blocker in another mission, or outside any, is never lost.
    expect(publishStatus({ ...missionAgent, taskId: 'task_T3' }, update()).duplicate).toBeUndefined();
    expect(publishStatus({ ...missionAgent, taskId: undefined }, update()).duplicate).toBeUndefined();
  });

  it('keeps the outcome of a held-back request_key after the first status is seen or closed', () => {
    const first = publishStatus(missionAgent, update({ request_key: 'a' })).status;
    const held = () => publishStatus(other, update({ request_key: 'c' }));
    expect(held()).toMatchObject({ duplicate: true, status: { status_id: first.status_id } });
    markStatusSeen(first.status_id, 1);
    expect(held()).toMatchObject({ duplicate: true, replayed: true, status: { status_id: first.status_id } });
    closeStatus(missionAgent, first.status_id, 'outdated');
    expect(held()).toMatchObject({ duplicate: true, status: { status_id: first.status_id, state: 'closed' } });
    for (const changed of [update({ title: 'Other', request_key: 'c' }), question({ request_key: 'c' })])
      expect(code(() => publishStatus(other, changed))[0]).toBe('idempotency_conflict');
    expect(listAllStatuses()).toHaveLength(1);
    // Deleting the mission removes the record too: the key is free again.
    deleteTaskStatuses('task_T1');
    expect(held().duplicate).toBeUndefined();
  });

  it('is published once when agents of one mission publish it at the same moment', async () => {
    const script = join(process.env.OURS_FLEET_HOME!, 'publish.mjs'), start = Date.now() + 1500;
    writeFileSync(script, `import { publishStatus } from ${JSON.stringify(pathToFileURL(resolve('dist/statuses/status-store.js')).href)};
const [cid, at] = process.argv.slice(2);
while (Date.now() < Number(at));
publishStatus({ identityCid: cid, role: 'dev', taskId: 'task_T1' }, { kind: 'alert', title: 'Blocked', body: '' });`);
    const authors = Array.from({ length: 4 }, (_, index) => agentId(`racer-${index}`) + '@' + 'c'.repeat(64));
    await Promise.all(authors.map(cid => promisify(execFile)(process.execPath, [script, cid, String(start)])));
    expect(listAllStatuses()).toHaveLength(1);
  }, 30_000);

  it('is published again once the Owner saw or the author closed it; questions are never merged', () => {
    const first = publishStatus(standalone, update()).status;
    markStatusSeen(first.status_id, 1);
    const again = publishStatus(standalone, update());
    expect(again.duplicate).toBeUndefined();
    closeStatus(standalone, again.status.status_id, 'outdated');
    expect(publishStatus(standalone, update()).duplicate).toBeUndefined();
    expect(publishStatus(standalone, question()).status.status_id).not.toBe(publishStatus(standalone, question()).status.status_id);
  });
});

describe('retention', () => {
  it('keeps statuses with no expiry; mission deletion removes only that mission\'s statuses', () => {
    const open = publishStatus(standalone, question(), new Date('2026-09-01T00:00:00Z')).status;
    const inMission = publishStatus(missionAgent, update()).status;
    const sameAgentOtherwise = publishStatus({ ...missionAgent, taskId: undefined }, update({ title: 'No mission' })).status;
    expect(findStatus(open.status_id)!.state).toBe('active');
    expect(deleteTaskStatuses('task_T1')).toBe(1);
    expect(findStatus(inMission.status_id)).toBeUndefined();
    expect(listAllStatuses().map(s => s.status_id).sort()).toEqual([open.status_id, sameAgentOtherwise.status_id].sort());
    deleteAuthorStatuses(A);
    expect(listAllStatuses().map(s => s.status_id)).toEqual([sameAgentOtherwise.status_id]);
    expect(existsSync(join(statusesDir(), A))).toBe(false);
  });

  it('writes one durable file per status and leaves no temporary files', () => {
    const { status } = publishStatus(standalone, update());
    expect(readdirSync(join(statusesDir(), A))).toEqual([`${status.status_id}.json`]);
  });
});

describe('kind registry', () => {
  it('lists the initial kinds with answerability and push templates; unknown kinds have no spec', () => {
    expect(Object.keys(STATUS_KINDS)).toEqual(['update', 'secret', 'question', 'alert', 'progress', 'review', 'permission']);
    expect(statusKind('secret')).toMatchObject({ publishable: true, answerable: true });
    expect(statusKind('question')).toMatchObject({ publishable: true, answerable: true, push: '<Agent> asks: <title>' });
    expect(statusKind('permission')).toMatchObject({ publishable: false, answerable: true });
    expect(statusKind('digest')).toBeUndefined();
    expect(statusKind('__proto__')).toBeUndefined();
  });
});
