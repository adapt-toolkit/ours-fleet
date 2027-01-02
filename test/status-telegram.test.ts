import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setStatusChannel, statusError } from '../src/statuses/telegram.js';
import { publicStatus } from '../src/statuses/status-routes.js';
import { listFeed } from '../src/statuses/status-feed.js';
import { StatusAnswerService } from '../src/statuses/status-answers.js';
import { findStatus, pendingStatusNotifications, publishStatus, recordAnswer, recordPermissionRequest, recordPermissionResolution, statusAwaitsOwner } from '../src/statuses/status-store.js';
import { createTask, getTask, contributionUnread } from '../src/rooms-tasks/task-state.js';
import { appendTaskProgress, setTaskReviewMarkdown } from '../src/rooms-tasks/task-review.js';
import { listTaskContributions } from '../src/rooms-tasks/task-contributions.js';

const author = { identityCid: agentId('dev') + '@' + 'a'.repeat(64), role: 'Developer' };
const channel = { route: 'dm', revision: 'r.1', since: '2025-01-01', workspace: 'https://app.test/nightly/workspace/w' };
const question = { kind: 'question', title: 'Choose', body: 'details', interaction: { mode: 'single', options: [{id:'yes',label:'Deploy',recommended:true},{id:'no',label:'Wait'}] }, request_key: 'one' };
const sent: string[] = [];
beforeEach(() => {
  vi.stubEnv('OURS_FLEET_HOME', mkdtempSync(join(tmpdir(), 'telegram-status-')));
  vi.stubEnv('OURS_TG_CONTROL_URL', 'http://localhost:12345');
  sent.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe('http://localhost:12345/statuses');
    sent.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true });
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('routes new items exactly once, keeps prior history and preserves pending actions', async () => {
  const prior = publishStatus(author, { kind: 'update', title: 'Before', body: '' }).status;
  setStatusChannel(channel);
  const task = createTask({ title: 'Test', origin: { type: 'cli' }, start: false });
  const by = { kind: 'local_control', surface: 'cli' } as const;
  appendTaskProgress(task.task_id, { text: 'Milestone', author: by });
  setTaskReviewMarkdown(task.task_id, { expectedMarkdown: '', markdown: 'Review', author: by });
  const q = publishStatus(author, question).status;
  expect(publishStatus(author, question).replayed).toBe(true);
  const request = { sessionGeneration: 'live', permissionId: 'perm1', title:'private shell command', requestedAt: new Date().toISOString(),
    options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }] };
  const permission = recordPermissionRequest({ ...author, taskId: task.task_id }, request);
  recordPermissionRequest(author, request);
  expect(statusAwaitsOwner(findStatus(permission.status_id)!)).toBe(true);
  expect(findStatus(permission.status_id)?.permission?.options[0].option_id).toBe('deny');
  expect(listTaskContributions({}).items.map(i=>i.unread)).toEqual([false]);
  expect(publicStatus(permission)).not.toHaveProperty('telegram_only');
  const stored = getTask(task.task_id);
  expect(stored.progress).toHaveLength(1);
  expect(stored.review?.markdown).toBe('Review');
  expect(contributionUnread(stored)).toEqual({ progress: 0, review: false });
  expect(stored.notification_events?.some(e => /:progress:|:review:/.test(e.eventId))).toBe(false);
  const eligible = () => listFeed({kind:'global'},{eligible:true}).items.map(i=>i.status_id).sort();
  expect(eligible()).toEqual([prior.status_id,q.status_id,permission.status_id].sort());
  expect(listFeed({kind:'global'}).total).toBe(4);
  // The package stays in its mission: nothing is sent about it.
  await vi.waitFor(() => expect(sent).toHaveLength(3));
  expect(sent.join(' ')).toContain('Open Ours App to answer\n' + channel.workspace + '/feed/agents/' + encodeURIComponent(q.author.identity_cid) + '/' + q.status_id);
  expect(sent.join(' ')).toContain('Choose\ndetails\n• Deploy (recommended)\n• Wait');
  expect(sent.join(' ')).not.toContain('private shell command');
  setStatusChannel();
  recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'submission', selection: ['yes'] });
  recordPermissionResolution(author.identityCid, { ...request, decision: 'denied', decisionSource: 'manual', at: new Date().toISOString() });
  expect(pendingStatusNotifications().map(i => i.status_id)).toEqual([prior.status_id]);
  publishStatus(author, { kind: 'alert', title: 'After', body: '' });
  expect(listFeed({kind:'global'}).total).toBe(5);
  expect(eligible()).toHaveLength(2);
});
it('fails without fallback', async () => {
  setStatusChannel(channel);
  vi.stubGlobal('fetch', async () => Response.json({}, {status:409}));
  publishStatus(author, {kind:'alert',title:'Error',body:''});
  await vi.waitFor(() => expect(statusError()).toMatch(/delivered at \d{4}-\d{2}-\d{2}T.*Z\. .*reconnect/));
  expect(pendingStatusNotifications()).toEqual([]);
  expect(listFeed({kind:'global'})).toMatchObject({total:1,unseen:0});
  expect(listFeed({kind:'global'},{eligible:true}).total).toBe(0);
});
it('saves exact bytes and only admits a receipt, never overwriting an existing file', async () => {
  setStatusChannel(channel);
  const path = join(process.env.OURS_FLEET_HOME!, 'key');
  const input = {kind:'secret', secret_path:path, title:'API key', body:'Setup'};
  const s = publishStatus(author,input).status;
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(listFeed({kind:'global'},{eligible:true}).items.map(i=>i.status_id)).toEqual([s.status_id]);
  expect(sent[0]).toContain('Secret submission request');
  expect(sent[0]).toContain(s.status_id);
  expect(sent[0]).not.toMatch(/API key|Setup/);
  expect(sent[0]).not.toContain(path);
  const prompts: string[] = [];
  const service = new StatusAnswerService({ identityCid: async () => author.identityCid,
    submit: async (_,p) => { prompts.push(p.text); return {promptId:'id'}; } });
  const secret = '  private-value\n';
  const answer = { secret, expectedRevision:1, submissionId:'submission' };
  expect(() => recordAnswer(s.status_id,{...answer,text:secret})).toThrow();
  await service.answer(s.status_id,answer,'owner');
  await service.answer(s.status_id,answer,'owner');
  expect(prompts).toEqual(['Secret submitted for ' + s.status_id + '. Saved to ' + path + '.']);
  expect(listFeed({kind:'global'},{eligible:true}).total).toBe(0);
  const second = publishStatus(author,input).status;
  expect(() => recordAnswer(second.status_id,{...answer,secret:'other'})).toThrow(/Could not create/);
  expect(readFileSync(path,'utf8')).toBe(secret);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(JSON.stringify([sent,findStatus(s.status_id),prompts])).not.toContain('private-value');
});
