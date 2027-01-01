import { agentId } from './fixtures/agent-id.mjs';
import { it, expect, vi } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import {
  verifiedAgentBinding,
  changeChatSettings,
  agentChatSettings,
} from '../src/assistant-chat/agent-scope.js';
import { openChat } from '../src/assistant-chat/store.js';
import { stateRoot } from '../src/paths.js';
import { publish } from '../src/assistant-chat/tools.js';
import { drainChatPush } from '../src/notifications/assistant-producer.js';
const config = { origin: 'https://example.invalid', token: 'a'.repeat(40) };
it('drains each active agent independently, preserving the exact event on reopen and lost ack', async () => {
  const { first, second } = await provision();
  const a = verifiedAgentBinding(first.runtime)!,
    b = verifiedAgentBinding(second.runtime)!;
  const ids = [a, b].map(
    (binding) => publish(binding, { request_key: 'same', text: 'private text' }).message_id,
  );
  let s = openChat(stateRoot());
  try {
    const paused = changeChatSettings('Analyst', {
      ...agentChatSettings('Analyst'),
      action: 'pause',
    });
    const sent: string[] = [];
    const post = async (_url: unknown, init: any) => {
      sent.push(init.body);
      if (sent.length === 1) throw Error('ack lost');
      return Response.json({ id: 'received' });
    };
    await drainChatPush(s, config, post);
    expect(sent.map((v) => JSON.parse(v).target.agentId)).toEqual(['Reader']);
    s.close();
    s = openChat(stateRoot());
    s.db.exec('UPDATE jobs SET due=0');
    changeChatSettings('Analyst', { ...paused, action: 'resume' });
    await drainChatPush(s, config, post);
    expect(sent.filter((v) => v === sent[0])).toHaveLength(2);
    expect(
      sent
        .slice(1)
        .map((v) => JSON.parse(v).anchor.messageId)
        .sort(),
    ).toEqual([...ids].sort());
    expect(sent.join('')).not.toContain('private text');
    expect(s.db.prepare('select * from jobs').all()).toHaveLength(0);
  } finally {
    s.close();
  }
});
it('re-checks mode before the next send, rejects swapped destinations and rotated recipients', async () => {
  const { first, second } = await provision();
  const a = verifiedAgentBinding(first.runtime)!,
    b = verifiedAgentBinding(second.runtime)!;
  const s = openChat(stateRoot());
  try {
    for (const key of ['1', '2']) publish(a, { request_key: key, text: 'private text' });
    publish(b, { request_key: '1', text: 'more' });
    s.db
      .prepare(
        "UPDATE jobs SET payload=json_set(payload,'$.target.agentId','Analyst') WHERE scope=?",
      )
      .run(b.scope);
    const post = vi.fn(async () => {
      changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
      return Response.json({ id: 'received' });
    });
    await drainChatPush(s, config, post);
    expect(post).toHaveBeenCalledTimes(1);
    expect(s.pending(a.scope, 'push')).toHaveLength(1);
    expect(s.pending(b.scope, 'push')).toHaveLength(1);
    changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'resume' });
    await drainChatPush(s, config, async () => new Response('', { status: 503 }));
    s.db.exec('UPDATE jobs SET due=0');
    const other = vi.fn();
    await drainChatPush(s, { ...config, token: 'b'.repeat(40) }, other);
    expect(other).not.toHaveBeenCalled();
    expect(s.delayed(a.scope)).toBe(true);
  } finally {
    s.close();
  }
});
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { FleetNotificationProducer } from '../src/notifications/fleet-producer.js';
import { agentsRoot, agentDir } from '../src/paths.js';
import { join } from 'node:path';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
it('never notifies from the journal of a persistent agent, even before its first personal chat', async () => {
  const { home, ready } = await provision();
  const id = 'Existing';
  await ready(id, agentId(id) + '@' + 'a'.repeat(64));
  const send = vi.fn(async () => new Response('', { status: 503 }));
  vi.stubGlobal('fetch', send);
  const producer = new FleetNotificationProducer([agentsRoot()], join(home, 'queues'), config);
  const store = new ConversationEventStore(join(agentDir(id), '.conversation'), { roleId: id });
  const admit = (promptId: string) =>
    store.append({
      kind: 'prompt.admitted',
      promptId,
      source: 'owner_admin_console',
      sessionGeneration: 'g',
      payload: { queuedBehind: 0 },
    });
  const complete = (promptId: string) =>
    store.append({
      kind: 'turn.completed',
      promptId,
      sessionGeneration: 'g',
      payload: { outcome: 'completed' },
    });
  try {
    admit('queued');
    complete('queued');
    admit('late');
    producer.poll();
    await producer.drain();
    complete('late');
    admit('after');
    complete('after');
    producer.poll();
    await producer.drain();
    expect(send).not.toHaveBeenCalled();
  } finally {
    await producer.close();
    store.close();
    vi.unstubAllGlobals();
  }
});
import { publishStatus } from '../src/statuses/status-store.js';
import { StatusNotificationProducer } from '../src/notifications/status-producer.js';
it('routes personal cards by author, excluding paused agents and private previews', async () => {
  const { first, second } = await provision();
  const statuses = [first, second].map(
    ({ runtime }) =>
      publishStatus(
        { role: runtime.role, identityCid: runtime.cid, personal: verifiedAgentBinding(runtime)! },
        { kind: 'alert', title: 'Private', body: 'private text', request_key: 'r' },
      ).status,
  );
  changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
  const sent: string[] = [];
  const service = new StatusNotificationProducer(
    config,
    () => {},
    async (_url, init) => {
      sent.push(String(init?.body));
      return Response.json({ id: 'accepted' });
    },
    false,
  );
  try {
    await service.drain();
    expect(sent.map((v) => JSON.parse(v).target.statusId)).toEqual([statuses[1].status_id]);
    expect(sent.join('')).not.toMatch(/private/i);
  } finally {
    await service.close();
  }
});

import { StatusAnswerService } from '../src/statuses/status-answers.js';
it('does not deliver an answer to a closed personal conversation after asynchronous identity lookup', async () => {
  const { first } = await provision();
  const b = verifiedAgentBinding(first.runtime)!;
  const status = publishStatus(
    { role: 'Analyst', identityCid: b.cid, personal: b },
    {
      kind: 'question',
      title: 'Which?',
      body: 'Choose',
      request_key: 'ask',
      interaction: { mode: 'text' },
    },
  ).status;
  const submit = vi.fn(async () => ({ promptId: 'id' }));
  let switchMode = true;
  const answers = new StatusAnswerService({
    submit,
    identityCid: async () => {
      if (switchMode)
        changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
      return b.cid;
    },
  });
  const result = await answers.answer(
    status.status_id,
    { expectedRevision: 1, submissionId: 'sub-1234', text: 'private' },
    'owner',
  );
  expect(submit).not.toHaveBeenCalled();
  expect(result.answer?.delivery.state).toBe('not_delivered');
  changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'resume' });
  switchMode = false;
  await answers.retry(status.status_id, 'owner');
  expect(submit).toHaveBeenCalledTimes(1);
});

it('emits one notification for one published reply, none for retries, journal completions or an internal turn', async () => {
  const { home, first } = await provision();
  const b = verifiedAgentBinding(first.runtime)!;
  const post = vi.fn(async () => Response.json({ id: 'accepted' }));
  vi.stubGlobal('fetch', post);
  const producer = new FleetNotificationProducer([agentsRoot()], join(home, 'queues'), config);
  const store = new ConversationEventStore(join(first.runtime.dir, '.conversation'), {
    roleId: first.runtime.role,
  });
  const s = openChat(stateRoot());
  try {
    for (const promptId of ['answer', 'internal']) {
      store.append({
        kind: 'prompt.admitted',
        promptId,
        source: 'owner_admin_console',
        sessionGeneration: 'g',
        payload: { queuedBehind: 0 },
      });
      if (promptId === 'answer')
        for (let i = 0; i < 2; i++) publish(b, { request_key: 'reply', text: 'private reply' });
      store.append({
        kind: 'turn.completed',
        promptId,
        sessionGeneration: 'g',
        payload: { outcome: 'completed' },
      });
    }
    producer.poll();
    await producer.drain();
    await drainChatPush(s, config, post);
    producer.poll();
    await producer.drain();
    await drainChatPush(s, config, post);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ body: expect.stringContaining('"agentId":"Analyst"') }),
    );
  } finally {
    s.close();
    await producer.close();
    store.close();
    vi.unstubAllGlobals();
  }
});
import * as notifications from '../src/assistant-chat/notification-binding.js';
it('checks a paused destination once per batch, even for 50 queued events', async () => {
  const { first } = await provision();
  const b = verifiedAgentBinding(first.runtime)!;
  const s = openChat(stateRoot());
  const check = vi.spyOn(notifications, 'notificationBinding');
  try {
    for (let i = 0; i < 50; i++)
      s.commit(b.scope, { side: 'assistant', agentId: 'Analyst', key: String(i), text: 'queued' });
    changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
    const post = vi.fn();
    await drainChatPush(s, config, post);
    expect(post).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
  } finally {
    check.mockRestore();
    s.close();
  }
});

import { closeStatus, findStatus } from '../src/statuses/status-store.js';
/** A notification service double: admitted sends are unread until their resolve. */
function inbox(down: (path: string) => boolean = () => false) {
  const unread = new Set<string>(), known = new Set<string>(), requests: Array<{ path: string; body: any }> = [];
  const request = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname, body = JSON.parse(String(init.body));
    requests.push({ path, body });
    if (down(path)) return new Response('', { status: 503 });
    if (path === '/api/v1/send') { known.add(body.eventId); unread.add(body.eventId); return Response.json({}); }
    for (const id of body.eventIds ?? [body.eventId]) {
      if (!body.eventIds && !known.has(id)) return new Response('{"error":{"message":"event not found"}}', { status: 404 });
      unread.delete(id);
    }
    return Response.json(body.eventIds ? { processed: body.eventIds.length } : {});
  }) as typeof fetch;
  return { request, requests, unread };
}
const ask = (runtime: any, key: string) => publishStatus(
  { role: runtime.role, identityCid: runtime.cid, personal: verifiedAgentBinding(runtime)! },
  { kind: 'question', title: 'Which?', body: 'Choose', request_key: key, interaction: { mode: 'text' } },
).status;
const close = (runtime: any, id: string) => closeStatus(
  { role: runtime.role, identityCid: runtime.cid, personal: verifiedAgentBinding(runtime)! }, id, 'no longer needed');
/** Delete an agent and create it again under the same name: same role, another identity and conversation. */
async function recreate(ready: any) {
  const next = await ready('Analyst', agentId('Analyst-2') + '@' + 'c'.repeat(64));
  activateAgentChat(next.runtime, next.member);
  return next;
}
import { activateAgentChat } from '../src/assistant-chat/agent-scope.js';
import { matchesCard } from '../src/assistant-chat/notification-binding.js';

it.each(['recreated', 'removed', 'paused'])('a closed card clears its notification when its chat is %s, and nothing else is sent for that chat', async how => {
  const { first, ready } = await provision();
  const fake = inbox();
  const producer = new StatusNotificationProducer(config, () => {}, fake.request, false);
  try {
    const delivered = ask(first.runtime, 'delivered');
    await producer.drain(); await producer.drain();
    expect([...fake.unread]).toEqual([`status:${delivered.status_id}:1`]);
    // Still to be announced when its chat disappears: this one must never be sent.
    const unsent = ask(first.runtime, 'unsent');
    close(first.runtime, delivered.status_id);
    if (how === 'recreated') await recreate(ready);
    else if (how === 'removed') rmSync(join(stateRoot(), 'assistant-chat', 'agents', first.member.incarnation + '.json'));
    else changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
    expect(matchesCard(findStatus(delivered.status_id)!)).toBe(false);
    fake.requests.length = 0;
    await producer.drain(); await producer.drain();
    expect(fake.requests).toEqual([{ path: '/api/v1/resolve', body: { eventId: `status:${delivered.status_id}:1` } }]);
    expect(fake.unread.size).toBe(0);
    expect(findStatus(delivered.status_id)).not.toHaveProperty('notification_events');
    expect(findStatus(unsent.status_id)!.notification_events?.map(event => event.op)).toEqual(['send']);
  } finally { await producer.close(); }
});

it('a card closed before its push was confirmed is only resolved once its chat is gone, and its push never follows', async () => {
  const { first } = await provision();
  // The service admitted the push, but Fleet never saw the confirmation.
  let lose = true;
  const fake = inbox();
  const request = (async (url: string, init: RequestInit) => {
    const response = await fake.request(url, init);
    if (lose && url.endsWith('/send')) throw Error('confirmation lost');
    return response;
  }) as typeof fetch;
  const producer = new StatusNotificationProducer(config, () => {}, request, false);
  try {
    const card = ask(first.runtime, 'lost');
    await producer.drain(); await producer.drain();
    expect(fake.unread.size).toBe(1);
    close(first.runtime, card.status_id);
    const paused = changeChatSettings('Analyst', { ...agentChatSettings('Analyst'), action: 'pause' });
    lose = false; fake.requests.length = 0;
    await producer.drain(); await producer.drain();
    expect(fake.requests.map(r => r.path)).toEqual(['/api/v1/resolve']);
    expect(fake.unread.size).toBe(0);
    // The chat coming back must not announce the closed card again: nothing would ever clear that notification.
    changeChatSettings('Analyst', { ...paused, action: 'resume' });
    await producer.drain(); await producer.drain();
    expect(fake.requests.map(r => r.path)).toEqual(['/api/v1/resolve']);
    expect(findStatus(card.status_id)).not.toHaveProperty('notification_events');
  } finally { await producer.close(); }
});

it('an operation this release does not know is never sent, whatever else the card has pending', async () => {
  const { first, ready } = await provision();
  const fake = inbox(), producer = new StatusNotificationProducer(config, () => {}, fake.request, false);
  try {
    const card = ask(first.runtime, 'unknown');
    await producer.drain(); await producer.drain();
    close(first.runtime, card.status_id);
    const file = join(stateRoot(), 'statuses', card.author.identity_cid, card.status_id + '.json');
    const stored = JSON.parse(readFileSync(file, 'utf8')), unknown = { op: 'announce', eventId: `status:${card.status_id}:1`, delivery: 'inbox' };
    writeFileSync(file, JSON.stringify({ ...stored, notification_events: [unknown, ...stored.notification_events] }));
    await recreate(ready); fake.requests.length = 0;
    await producer.drain(); await producer.drain();
    expect(fake.requests.map(r => r.path)).toEqual(['/api/v1/resolve']);
    expect(findStatus(card.status_id)!.notification_events).toEqual([unknown]);
  } finally { await producer.close(); }
});

it('a resolve for a vanished chat is retried until accepted and never goes to another notification service', async () => {
  const { first, ready } = await provision();
  let down = false;
  const fake = inbox(() => down), other = inbox();
  const producer = new StatusNotificationProducer(config, () => {}, fake.request, false);
  const replaced = new StatusNotificationProducer({ ...config, token: 'b'.repeat(40) }, () => {}, other.request, false);
  try {
    const card = ask(first.runtime, 'bound');
    await producer.drain(); await producer.drain();
    close(first.runtime, card.status_id);
    await recreate(ready);
    await replaced.drain(); await replaced.drain();
    expect(other.requests).toEqual([]);
    down = true; await producer.drain(); await producer.drain();
    expect(findStatus(card.status_id)!.notification_events).toHaveLength(1);
    down = false; await producer.drain(); await producer.drain();
    expect(fake.unread.size).toBe(0);
    expect(findStatus(card.status_id)).not.toHaveProperty('notification_events');
  } finally { await producer.close(); await replaced.close(); }
});

it('a card belongs to its agent by ID: a rename keeps it, another agent of that name never gets it, and earlier cards stay valid', async () => {
  const { first, second, ready } = await provision();
  const card = ask(first.runtime, 'owned');
  expect(card.personal!.agent).toBe(first.member.incarnation);
  expect(matchesCard(card)).toBe(true);
  // The name recorded when the card was published is not what finds its agent.
  expect(matchesCard({ ...card, author: { ...card.author, role: 'FormerName' } })).toBe(true);
  expect(matchesCard({ ...card, personal: { ...card.personal!, agent: second.member.incarnation } })).toBe(false);
  // A card of an earlier release has no agent ID; its conversation ID still decides.
  const { agent: _agent, ...earlier } = card.personal!;
  expect(matchesCard({ ...card, personal: earlier })).toBe(true);
  await unregisterMember(first.member.key);
  const next = await recreate(ready);
  expect(next.member.incarnation).not.toBe(first.member.incarnation);
  expect(matchesCard(card)).toBe(false);
  expect(matchesCard({ ...card, personal: earlier })).toBe(false);
  expect(matchesCard(ask(next.runtime, 'owned-by-next'))).toBe(true);
});
import { unregisterMember } from '../src/supervisor/catalog.js';
