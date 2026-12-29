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
it('drops queued and late journal completions on switching to personal mode', async () => {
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
    await vi.waitFor(async () => {
      producer.poll();
      await producer.drain();
      expect(send).toHaveBeenCalled();
    });
    changeChatSettings(id, {
      ...agentChatSettings(id),
      action: 'enable',
      acknowledgeRestart: true,
    });
    send.mockClear();
    send.mockImplementation(async () => Response.json({ id: 'accepted' }));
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
