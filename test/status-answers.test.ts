import { agentId } from './fixtures/agent-id.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FleetError } from '../src/application/errors.js';
import { answerPrompt, StatusAnswerService, type AnswerDeliveryPort } from '../src/statuses/status-answers.js';
import {
  AlreadyAnsweredError, ANSWER_PROMPT_MAX_BYTES, answerCommandId, closeStatus, findStatus, listAuthorStatuses, publishStatus, recordAnswer, setAnswerDelivery, StatusError,
} from '../src/statuses/status-store.js';
import { ledgerStatus } from '../src/statuses/status-ledger.js';
import { deliveryPort, publicStatus, sessionIdentityCid } from '../src/statuses/status-routes.js';
import { buildWebServer } from '../src/web/server.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';

const CID = agentId('cid') + '@' + 'c'.repeat(64);
const agent = { identityCid: CID, role: 'dev-1' };
const choice = () => publishStatus(agent, {
  kind: 'question', title: 'Deploy now?', body: '',
  interaction: { mode: 'single', options: [{ id: 'yes', label: 'Deploy' }, { id: 'no', label: 'Wait' }], allowOther: true },
}).status;
const textQuestion = () => publishStatus(agent, { kind: 'question', title: 'Which branch?', body: '', interaction: { mode: 'text' } }).status;
const code = (fn: () => unknown) => { try { fn(); } catch (error) { return error instanceof StatusError ? error.code : String(error); } return 'none'; };

/** A session double whose admission is idempotent per command ID, like the real browser-admission receipt. */
function session(options: { cid?: string | undefined; fail?: Error } = {}) {
  const admitted = new Map<string, { text: string; promptId: string }>();
  const calls: string[] = [];
  const origins: Array<string | undefined> = [];
  const state = { cid: 'cid' in options ? options.cid : CID, fail: options.fail };
  const port: AnswerDeliveryPort = {
    identityCid: async () => state.cid,
    submit: async (_role, prompt) => {
      calls.push(prompt.commandId);
      origins.push(prompt.feedReply?.statusId);
      if (state.fail) throw state.fail;
      const existing = admitted.get(prompt.commandId);
      if (existing) { if (existing.text !== prompt.text) throw new Error('idempotency_conflict'); return { promptId: existing.promptId }; }
      const receipt = { text: prompt.text, promptId: `prompt-${admitted.size + 1}` };
      admitted.set(prompt.commandId, receipt);
      return { promptId: receipt.promptId };
    },
  };
  return { port, admitted, calls, origins, state };
}

let previous: string | undefined, root: string;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  root = mkdtempSync(join(tmpdir(), 'status-answers-'));
  process.env.OURS_FLEET_HOME = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
  rmSync(root, { recursive: true, force: true });
});

describe('one accepted answer', () => {
  it('commits the first answer with delivery pending; replay returns it; a different answer gets the accepted one', () => {
    const q = choice();
    const first = recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, new Date('2026-12-03T12:00:00Z'));
    expect(first.replayed).toBe(false);
    expect(first.status.answer).toEqual({ submission_id: 'sub-0001', selection: ['yes'], answered_at: '2026-12-03T12:00:00.000Z', surface: 'feed', feed_reply: true,
      delivery: { state: 'pending', command_id: answerCommandId(q.status_id, 'sub-0001'), at: '2026-12-03T12:00:00.000Z' } });
    expect(findStatus(q.status_id)!.answer!.delivery.state).toBe('pending');
    expect(recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] })).toEqual({ status: first.status, replayed: true });
    try { recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0002', selection: ['no'] }); expect.unreachable(); }
    catch (error) { expect(error).toBeInstanceOf(AlreadyAnsweredError); expect((error as AlreadyAnsweredError).status.answer!.selection).toEqual(['yes']); }
    // Answered: it can no longer be closed or superseded away.
    expect(code(() => closeStatus(agent, q.status_id, 'late'))).toBe('conflict');
    expect(code(() => publishStatus(agent, { kind: 'question', title: 'Next', body: '', interaction: { mode: 'text' }, supersedes: q.status_id }))).toBe('conflict');
    expect(listAuthorStatuses(q.author.identity_cid).filter(status => status.title === 'Next')).toEqual([]);
    expect(findStatus(q.status_id)).toMatchObject({ state: 'active', answer: { selection: ['yes'] } });
  });

  it('refuses answers to a closed question, a stale revision, non-questions and invalid selections', () => {
    const closed = choice();
    closeStatus(agent, closed.status_id, 'Not needed');
    expect(code(() => recordAnswer(closed.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }))).toBe('conflict');
    const q = choice();
    expect(code(() => recordAnswer(q.status_id, { expectedRevision: 2, submissionId: 'sub-0001', selection: ['yes'] }))).toBe('conflict');
    const update = publishStatus(agent, { kind: 'update', title: 'FYI', body: '' }).status;
    expect(code(() => recordAnswer(update.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'ok' }))).toBe('invalid_request');
    for (const input of [{ selection: [] }, { selection: ['yes', 'no'] }, { selection: ['maybe'] }, { selection: ['yes'], text: 'also' }, { text: '' }])
      expect(code(() => recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', ...input }))).toBe('invalid_request');
    expect(code(() => recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'bad id', selection: ['yes'] }))).toBe('invalid_request');
    expect(findStatus(q.status_id)!.answer).toBeUndefined();
    // "Other…" is accepted alone when allowed; text questions take text only.
    expect(recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0003', text: 'Tomorrow' }).status.answer).toMatchObject({ text: 'Tomorrow' });
    const t = textQuestion();
    expect(code(() => recordAnswer(t.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['x'] }))).toBe('invalid_request');
  });

  it('concurrent answers from two surfaces: exactly one is accepted', async () => {
    const q = choice();
    const results = await Promise.allSettled(['sub-feed01', 'sub-sess01'].map(async (submissionId, i) =>
      recordAnswer(q.status_id, { expectedRevision: 1, submissionId, selection: [i ? 'no' : 'yes'], surface: i ? 'session' : 'feed' })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected' && r.reason instanceof AlreadyAnsweredError)).toHaveLength(1);
  });
});

describe('delivery to the originating agent', () => {
  it('admits a fixed prompt once into the author\'s session and records delivered', async () => {
    const q = choice(), fake = session();
    const answered = await new StatusAnswerService(fake.port).answer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'browser');
    expect(answered.answer!.delivery).toMatchObject({ state: 'delivered', prompt_id: 'prompt-1', command_id: answerCommandId(q.status_id, 'sub-0001') });
    expect([...fake.admitted.values()].map(p => p.text)).toEqual([`Owner answered your question ${q.status_id} "Deploy now?": Deploy`]);
    // The same submission again delivers nothing new.
    await new StatusAnswerService(fake.port).answer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'browser');
    expect(fake.calls).toHaveLength(1);
    expect(fake.origins).toEqual([q.status_id]);
    expect(answerPrompt(q, { selection: ['no'], text: 'next week' })).toBe(`Owner answered your question ${q.status_id} "Deploy now?": Wait; Other: next week`);
  });

  it('never delivers to a different identity or a removed agent, and never retries on its own', async () => {
    const q1 = choice(), reused = session({ cid: agentId('other') + '@' + 'c'.repeat(64) });
    const a1 = await new StatusAnswerService(reused.port).answer(q1.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'b');
    expect(a1.answer!.delivery).toMatchObject({ state: 'not_delivered', reason: 'agent identity changed' });
    const q2 = choice(), gone = session({ cid: undefined });
    expect((await new StatusAnswerService(gone.port).answer(q2.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'x' }, 'b')).answer!.delivery)
      .toMatchObject({ state: 'not_delivered', reason: 'agent removed' });
    expect(reused.calls).toEqual([]); expect(gone.calls).toEqual([]);
    const q3 = choice(), offline = session({ fail: new FleetError('offline', 'agent is stopped') });
    const a3 = await new StatusAnswerService(offline.port).answer(q3.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['no'] }, 'b');
    expect(a3.answer!.delivery).toMatchObject({ state: 'not_delivered', reason: 'offline: agent is stopped' });
    expect(offline.calls).toHaveLength(1);
    // Manual Try again after the agent resumes delivers the same answer under the same command ID.
    offline.state.fail = undefined;
    const retried = await new StatusAnswerService(offline.port).retry(q3.status_id, 'b');
    expect(retried.answer!.delivery).toMatchObject({ state: 'delivered', command_id: a3.answer!.delivery.command_id });
    expect(offline.calls).toEqual([a3.answer!.delivery.command_id, a3.answer!.delivery.command_id]);
    expect(offline.origins).toEqual([q3.status_id, q3.status_id]);
    // Try again on a delivered answer submits nothing.
    await new StatusAnswerService(offline.port).retry(q3.status_id, 'b');
    expect(offline.calls).toHaveLength(2);
  });

  it('keeps session-surface answers outside Feed provenance', async () => {
    const q = choice(), fake = session();
    const answered = await new StatusAnswerService(fake.port).answer(q.status_id,
      { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'], surface: 'session' }, 'browser');
    expect(answered.answer!.feed_reply).toBeUndefined();
    expect(fake.origins).toEqual([undefined]);
  });

  it('retains the accepting actor and original generation through an incomplete acknowledgement', async () => {
    const q = choice();
    const actors: string[] = [];
    const submit: AnswerDeliveryPort['submit'] = async (_role, prompt) => {
      actors.push(prompt.actor);
      return actors.length === 1 ? { promptId: '' } : {
        commandId: prompt.commandId, promptId: 'original', sessionGeneration: 'old-generation',
      };
    };
    const port = { identityCid: async () => CID, submit };
    const pending = await new StatusAnswerService(port).answer(q.status_id,
      { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'actor-one');
    expect(pending.answer!.delivery.state).toBe('not_delivered');
    const delivered = await new StatusAnswerService(port).retry(q.status_id, 'actor-two');
    expect(delivered.answer!.delivery).toMatchObject({
      state: 'delivered', prompt_id: 'original', session_generation: 'old-generation',
    });
    expect(actors).toEqual(['actor-one', 'actor-one']);
    expect(JSON.stringify([publicStatus(delivered), ledgerStatus(delivered)])).not.toContain('actor-one');
  });

  it('does not deliver after a browser grant expires during identity lookup', async () => {
    const q = choice(), fake = session();
    let live = true;
    fake.port.identityCid = async () => { live = false; return CID; };
    const accepted = await new StatusAnswerService(fake.port).answer(q.status_id,
      { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'actor-one',
      () => { if (!live) throw new FleetError('unauthorized', 'Expired'); });
    expect(accepted.answer!.delivery).toMatchObject({ state: 'not_delivered' });
    expect(fake.calls).toEqual([]);
  });

  it('after a crash, Try again completes delivery without admitting the answer twice', async () => {
    // Crash after commit: the answer is stored as pending, never delivered.
    const q = choice(), fake = session();
    const pending = recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }).status;
    expect(pending.answer!.delivery.state).toBe('pending');
    // Crash after admission, before the receipt was recorded: the session already admitted the prompt.
    await fake.port.submit('dev-1', { commandId: pending.answer!.delivery.command_id, text: answerPrompt(pending, pending.answer!), actor: 'b',
      identityCid: CID, feedReply: { statusId: q.status_id } });
    const retried = await new StatusAnswerService(fake.port).retry(q.status_id, 'b');
    expect(retried.answer!.delivery).toMatchObject({ state: 'delivered', prompt_id: 'prompt-1' });
    expect(fake.admitted.size).toBe(1);
  });
});

describe('deliverable size (Critic 2.3 R3)', () => {
  const multi = () => publishStatus(agent, {
    kind: 'question', title: '😀'.repeat(120), body: '',
    interaction: { mode: 'multi', allowOther: true, options: Array.from({ length: 12 }, (_, i) => ({ id: `o${i}`, label: '😀'.repeat(200) })) },
  }).status;
  const all = Array.from({ length: 12 }, (_, i) => `o${i}`);

  it('refuses an answer whose delivered prompt exceeds the 32 KiB admission budget; the question stays open', async () => {
    const q = multi();
    // 12 labels of 200 four-byte code points plus 8000 code points of Other text: valid per field, over budget as delivered.
    const over = { expectedRevision: 1, submissionId: 'sub-0001', selection: all, text: '😀'.repeat(8000) };
    expect(Buffer.byteLength(answerPrompt(q, over), 'utf8')).toBeGreaterThan(ANSWER_PROMPT_MAX_BYTES);
    try { recordAnswer(q.status_id, over); expect.unreachable(); }
    catch (error) { expect(error).toBeInstanceOf(StatusError); expect((error as StatusError).code).toBe('limit_exceeded'); expect((error as Error).message).toMatch(/answer_too_long: .* bytes .* limit is 32768/); }
    expect(findStatus(q.status_id)).toMatchObject({ state: 'active' });
    expect(findStatus(q.status_id)!.answer).toBeUndefined();
    // A corrected answer just under the budget is accepted and delivered in full.
    const prefix = Buffer.byteLength(answerPrompt(q, { selection: all, text: '' }), 'utf8');
    const room = ANSWER_PROMPT_MAX_BYTES - prefix;
    const text = '😀'.repeat(Math.floor(room / 4)) + 'a'.repeat(room % 4);
    expect(Buffer.byteLength(answerPrompt(q, { selection: all, text }), 'utf8')).toBe(ANSWER_PROMPT_MAX_BYTES);
    const fake = session();
    const answered = await new StatusAnswerService(fake.port).answer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0002', selection: all, text }, 'b');
    expect(answered.answer!.delivery.state).toBe('delivered');
    expect([...fake.admitted.values()][0]!.text.endsWith(text)).toBe(true);
  });

  it('one byte over the budget is refused', () => {
    const q = multi();
    const prefix = Buffer.byteLength(answerPrompt(q, { selection: all, text: '' }), 'utf8');
    const room = ANSWER_PROMPT_MAX_BYTES - prefix + 1;
    const text = '😀'.repeat(Math.floor(room / 4)) + 'a'.repeat(room % 4);
    expect(code(() => recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: all, text }))).toBe('limit_exceeded');
  });
});

describe('races (Critic 2.3 R1/R2)', () => {
  it('a role rebound to another identity after the CID check never receives the answer: admission is fenced', async () => {
    const q = choice();
    const stateDir = join(root, 'agent-rebind');
    mkdirSync(join(stateDir, '.ours-bridge'), { recursive: true });
    const bind = (cid: string) => writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid }));
    bind(CID);
    const admitted: string[] = [];
    const services = {
      repository: { get: async () => ({ id: 'dev-1' }), stateDir: () => stateDir },
      // The session lookup happens after the descriptor check; the role is rebound in that window.
      session: async () => { bind(agentId('other') + '@' + 'c'.repeat(64)); return {
        describe: async () => ({ features: ['identity_bound_prompts'] }),
        submitPromptV2: async (prompt: { commandId: string; expectedIdentityCid?: string }) => {
          // The receiving supervisor's own fence, as RoleControlServer applies it.
          if (prompt.expectedIdentityCid !== undefined && prompt.expectedIdentityCid !== sessionIdentityCid(stateDir)) throw new FleetError('forbidden', 'identity_mismatch: other identity');
          admitted.push(prompt.commandId); return { promptId: 'p' };
        } }; },
    } as any;
    const answered = await new StatusAnswerService(deliveryPort(services)).answer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'b');
    expect(answered.answer!.delivery).toMatchObject({ state: 'not_delivered', reason: 'agent identity changed' });
    expect(admitted).toEqual([]);
  });

  it('refuses to deliver through a session that cannot fence identity at admission', async () => {
    const q = choice();
    const stateDir = join(root, 'agent-old');
    mkdirSync(join(stateDir, '.ours-bridge'), { recursive: true });
    writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
    let submitted = 0;
    const services = { repository: { get: async () => ({ id: 'dev-1' }), stateDir: () => stateDir },
      session: async () => ({ describe: async () => ({ features: ['generation_bound_prompts'] }), submitPromptV2: async () => { submitted++; return { promptId: 'p' }; } }) } as any;
    const answered = await new StatusAnswerService(deliveryPort(services)).answer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'b');
    expect(answered.answer!.delivery).toMatchObject({ state: 'not_delivered', reason: expect.stringMatching(/cannot verify its identity/) });
    expect(submitted).toBe(0);
  });

  it('concurrent answer delivery and Try again from two surfaces admit once; a stale failure never replaces delivered', async () => {
    const q = choice();
    // No receipt dedupe in this double: every submit call is a separate admission, so only the service can keep it to one.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const submits: string[] = [];
    const port: AnswerDeliveryPort = { identityCid: async () => CID, submit: async (_role, prompt) => { submits.push(prompt.commandId); await gate; return { promptId: `p-${submits.length}` }; } };
    const service = new StatusAnswerService(port);
    const answering = service.answer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] }, 'feed');
    await new Promise(resolve => setTimeout(resolve, 20));
    const retries = [service.retry(q.status_id, 'feed'), service.retry(q.status_id, 'session')];
    release();
    const results = await Promise.all([answering, ...retries]);
    expect(submits).toHaveLength(1);
    expect(results.map(r => r.answer!.delivery.state)).toEqual(['delivered', 'delivered', 'delivered']);
    // A late outcome of any earlier attempt cannot downgrade the recorded delivery.
    const late = setAnswerDelivery(q.status_id, 'sub-0001', { state: 'not_delivered', command_id: results[0].answer!.delivery.command_id, at: new Date().toISOString(), reason: 'late failure' });
    expect(late.answer!.delivery).toMatchObject({ state: 'delivered', prompt_id: 'p-1' });
    expect(findStatus(q.status_id)!.answer!.delivery.state).toBe('delivered');
  });
});

describe('HTTP routes', () => {
  it('answer and Try again over the real server: authenticated, CSRF-checked, CID-bound delivery, already_answered', async () => {
    const q = choice();
    const stateDir = join(root, 'agent-dev-1');
    mkdirSync(join(stateDir, '.ours-bridge'), { recursive: true });
    writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
    const admitted: Array<{ commandId: string; text: string; feedReply?: { statusId: string } }> = [];
    const control = { offline: true, describe: async () => ({ features: ['identity_bound_prompts'] }),
      submitPromptV2: async (prompt: { commandId: string; text: string; expectedIdentityCid?: string; feedReply?: { statusId: string } }) => {
      if (control.offline) throw new FleetError('offline', 'stopped');
      if (prompt.expectedIdentityCid !== undefined && prompt.expectedIdentityCid !== sessionIdentityCid(stateDir)) throw new FleetError('forbidden', 'identity_mismatch: other identity');
      if (!admitted.some(p => p.commandId === prompt.commandId)) admitted.push({ commandId: prompt.commandId, text: prompt.text, feedReply: prompt.feedReply });
      return { promptId: `prompt-${admitted.findIndex(p => p.commandId === prompt.commandId) + 1}`, commandId: prompt.commandId, state: 'starting' };
    } };
    const services = { repository: { get: async (id: string) => id === 'dev-1' ? { id } : undefined, stateDir: () => stateDir },
      session: async () => control } as any;
    const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
    mkdirSync(join(root, 'auth'), { recursive: true });
    const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(root, 'auth')));
    const server = await buildWebServer(services, boundary, { auth });
    try {
      const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
      const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
      const headers = { host: boundary.host, origin: boundary.origin, cookie, 'x-csrf-token': exchange.json().csrfToken, 'content-type': 'application/json' };
      const post = (url: string, body: unknown, h: Record<string, string> = headers) =>
        server.app.inject({ method: 'POST', url, headers: h, payload: JSON.stringify(body) });
      const url = `/api/v1/statuses/${q.status_id}/answer`;
      const body = { expectedRevision: 1, submissionId: 'sub-0001', selection: ['yes'] };
      expect((await post(url, body, { host: boundary.host, origin: boundary.origin, 'content-type': 'application/json' })).statusCode).toBe(401);
      expect((await post(url, body, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
      expect(findStatus(q.status_id)!.answer).toBeUndefined();
      expect((await post(url, { ...body, author: 'x' })).statusCode).toBe(400);
      const answered = await post(url, body);
      expect(answered.statusCode).toBe(200);
      expect(answered.json().status.answer.delivery).toMatchObject({ state: 'not_delivered', reason: 'offline: stopped' });
      expect(answered.json().status).not.toHaveProperty('version');
      const conflict = await post(url, { ...body, submissionId: 'sub-0002', selection: ['no'] });
      expect(conflict.statusCode).toBe(409);
      expect(JSON.parse(conflict.json().error.details.status).answer.selection).toEqual(['yes']);
      // Manual Try again after the agent is running again.
      control.offline = false;
      const delivered = await post(`/api/v1/statuses/${q.status_id}/answer/deliver`, {});
      expect(delivered.json().status.answer.delivery).toMatchObject({ state: 'delivered', prompt_id: 'prompt-1' });
      expect(admitted).toEqual([{ commandId: answerCommandId(q.status_id, 'sub-0001'),
        text: `Owner answered your question ${q.status_id} "Deploy now?": Deploy`, feedReply: { statusId: q.status_id } }]);
      const about = publishStatus(agent, { kind: 'update', title: 'FYI', body: 'Update' }).status;
      const commentUrl = `/api/v1/statuses/${about.status_id}/comment`;
      const comment = { commandId: 'comment-0001', text: 'Follow-up question', authorIdentityCid: CID };
      expect((await post(commentUrl, comment, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
      expect((await post(commentUrl, { ...comment, role: 'someone-else' })).statusCode).toBe(400);
      expect((await post(commentUrl, { ...comment, authorIdentityCid: agentId('other') + '@' + 'c'.repeat(64) })).statusCode).toBe(409);
      const accepted = await post(commentUrl, comment);
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toMatchObject({ commandId: comment.commandId, promptId: 'prompt-2' });
      expect((await post(commentUrl, comment)).json()).toEqual(accepted.json());
      expect(admitted[1]).toEqual({ commandId: comment.commandId, text: comment.text, feedReply: { statusId: about.status_id } });
      expect(findStatus(about.status_id)?.answer).toBeUndefined();
      // A role whose session now carries another identity never receives the answer.
      const q2 = choice();
      writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: agentId('other') + '@' + 'c'.repeat(64) }));
      const other = await post(`/api/v1/statuses/${q2.status_id}/answer`, { ...body, submissionId: 'sub-0009' });
      expect(other.json().status.answer.delivery).toMatchObject({ state: 'not_delivered', reason: 'agent identity changed' });
      expect(admitted).toHaveLength(2);
      expect((await post(commentUrl, comment)).statusCode).toBe(409);
      expect((await post('/api/v1/statuses/st_missing0000/comment', comment)).statusCode).toBe(404);
      expect((await post('/api/v1/statuses/st_missing0000/answer/deliver', {})).statusCode).toBe(404);
      writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
      control.describe = async () => {
        auth.clearSessions();
        return { features: ['identity_bound_prompts'] };
      };
      const rejected=await post(commentUrl,{...comment,commandId:'comment-after-logout'});
      expect(rejected.statusCode).toBe(401);
      expect(rejected.json().error.details).toMatchObject({submitted:false});
      expect(admitted).toHaveLength(2);
    } finally { await server.app.close(); }
  });

  it('reads the session identity from the supervisor bridge descriptor', () => {
    const dir = join(root, 'agent');
    mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
    expect(sessionIdentityCid(dir)).toBeUndefined();
    writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: agentId('Dev') + '@' + 'AB'.repeat(32) }));
    expect(sessionIdentityCid(dir)).toBe(agentId('Dev') + '@' + 'ab'.repeat(32));
  });
});
