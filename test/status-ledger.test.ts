import { agentId } from './fixtures/agent-id.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { conversationEventVisible } from '../src/application/conversation-history.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { appendStatusNotices } from '../src/session/status-notice.js';
import { startStatusLedger } from '../src/statuses/status-ledger.js';
import { closeStatus, publishStatus, recordAnswer, setAnswerDelivery } from '../src/statuses/status-store.js';

const CID = agentId('cid') + '@' + 'a'.repeat(64), OTHER = agentId('other') + '@' + 'b'.repeat(64);
const agent = { identityCid: CID, role: 'dev-1', displayName: 'Researcher' };
const binding = { sessionGeneration: 'gen-1', acpSessionId: 'acp-1' };

let previous: string | undefined, root: string, stateDir: string;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  root = mkdtempSync(join(tmpdir(), 'status-ledger-'));
  process.env.OURS_FLEET_HOME = root;
  stateDir = join(root, 'role');
  mkdirSync(join(stateDir, '.ours-bridge'), { recursive: true });
  writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID.toLowerCase() }));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });

const open = () => new ConversationEventStore(join(stateDir, '.conversation'), { roleId: 'dev-1' });
const statusEvents = (store: ConversationEventStore) => store.page({ limit: 1000 }).events
  .filter(e => e.kind.startsWith('status.')).map(e => [e.kind, (e.payload as any).key, (e.payload as any).status.state]);

it('the author\'s conversation records published, answered, delivery and closed once each, following the store', () => {
  const store = open();
  const ledger = startStatusLedger(stateDir, entries => appendStatusNotices(store, binding, entries), () => {}, false);
  try {
    const q = publishStatus(agent, { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }).status;
    publishStatus({ identityCid: OTHER, role: 'other' }, { kind: 'update', title: 'Not mine', body: '' });
    expect(ledger.reconcile()).toBe(1);
    expect(ledger.reconcile()).toBe(0);
    const answered = recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' }).status;
    expect(ledger.reconcile()).toBe(1);
    setAnswerDelivery(q.status_id, 'sub-0001', { state: 'delivered', command_id: answered.answer!.delivery.command_id, at: new Date().toISOString(), prompt_id: 'p1' });
    const update = publishStatus(agent, { kind: 'update', title: 'Done', body: '' }).status;
    closeStatus(agent, update.status_id, 'finished');
    expect(ledger.reconcile()).toBe(3);
    expect(statusEvents(store)).toEqual([
      ['status.published', `${q.status_id}:published`, 'active'],
      ['status.answered', `${q.status_id}:answered:sub-0001`, 'active'],
      ['status.updated', expect.stringMatching(new RegExp(`^${q.status_id}:delivery:sub-0001:delivered:`)), 'active'],
      ['status.published', `${update.status_id}:published`, 'closed'],
      ['status.closed', `${update.status_id}:closed`, 'closed'],
    ]);
    // Events carry what any surface shows, never the Owner's private markers or pending push work.
    const payload = store.page({ limit: 1000 }).events.find(e => e.kind === 'status.answered')!.payload as any;
    expect(payload).toMatchObject({ statusId: q.status_id, revision: 1, status: { answer: { text: 'yes' }, author: { identity_cid: CID } } });
    expect(payload.status).not.toHaveProperty('notification_events');
    expect(payload.status).not.toHaveProperty('seen_revision');
    expect(payload.status).not.toHaveProperty('request_key');
  } finally { ledger.stop(); store.close(); }
});

it('a restarted runner appends only what its ledger lacks, and the events replay with the resumed session\'s history', () => {
  const q = publishStatus(agent, { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }).status;
  let store = open();
  startStatusLedger(stateDir, entries => appendStatusNotices(store, binding, entries), () => {}, false).stop();
  store.close();
  // Changes while the runner was down are caught up on start, without repeating the earlier ones.
  recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
  store = open();
  const next = { sessionGeneration: 'gen-2', acpSessionId: 'acp-1' };
  startStatusLedger(stateDir, entries => appendStatusNotices(store, next, entries), () => {}, false).stop();
  const events = store.page({ limit: 1000 }).events.filter(e => e.kind.startsWith('status.'));
  expect(events.map(e => [e.kind, e.sessionGeneration])).toEqual([['status.published', 'gen-1'], ['status.answered', 'gen-2']]);
  expect(events.every(e => conversationEventVisible(e, 'gen-3', 'acp-1'))).toBe(true);
  store.close();
});

it('without a bound identity nothing is recorded; a store failure is logged once and caught up later', () => {
  rmSync(join(stateDir, '.ours-bridge', 'descriptor.json'));
  publishStatus(agent, { kind: 'update', title: 'Early', body: '' });
  const store = open(), logs: string[] = [];
  let fail = false;
  const ledger = startStatusLedger(stateDir, entries => { if (fail) throw new Error('disk full'); return appendStatusNotices(store, binding, entries); }, line => logs.push(line), false);
  try {
    expect(statusEvents(store)).toEqual([]);
    writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
    fail = true;
    expect(ledger.reconcile()).toBe(0);
    expect(ledger.reconcile()).toBe(0);
    expect(logs).toEqual([expect.stringContaining('disk full')]);
    fail = false;
    expect(ledger.reconcile()).toBe(1);
  } finally { ledger.stop(); store.close(); }
});
