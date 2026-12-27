import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { directWords } from '../src/application/owner-source.js';
import { runOnce, type Operation, type Admission } from '../src/application/owner-operations.js';
import { checkPrivateRequest } from '../src/application/owner-private.js';
import { privateAction } from '../src/web/owner-private.js';
import { stateRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { publishStatus, findStatus } from '../src/statuses/status-store.js';
import type { WebServices } from '../src/web/server.js';

const cid = 'Lyra@' + 'e'.repeat(64);
const scope = 'ap_' + '2'.repeat(36);
const settings = vi.hoisted(() => ({ change: vi.fn(), read: vi.fn() }));
vi.mock('../src/assistant-chat/agent-scope.js', async (original) => ({
  ...(await original<typeof import('../src/assistant-chat/agent-scope.js')>()),
  withAgentConversation: (role: string, fn: Function) =>
    fn({ mode: 'personal', binding: { scope, cid, roleId: role } }),
  changeChatSettings: settings.change,
  agentChatSettings: settings.read,
}));
const owner = vi.hoisted(() => ({scope:'assistant',cid:'Assistant@' + 'a'.repeat(64)}));
vi.mock('../src/assistant-chat/binding.js', async (original) => ({
  ...(await original<typeof import('../src/assistant-chat/binding.js')>()),
  chatConfig: () => owner,
}));
let root: string;
beforeEach(() => {
  owner.scope='assistant';
  root = mkdtempSync(join(tmpdir(), 'owner-private-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});
const source = 'ap1_' + '8'.repeat(32);
function claim(
  action: Operation['action'],
  params: Record<string, unknown>,
  text: string,
  id = source,
) {
  const input = { source: id, action, target: 'Lyra', params: { confirmation: 'Lyra', ...params } };
  checkPrivateRequest(input, text);
  return {
    input,
    scope: 'assistant',
    cid: 'Assistant@' + 'a'.repeat(64),
    generation: 1,
    owner: 'c'.repeat(64),
    words: directWords(text),
  } as Admission;
}
function guard(a: Admission, services = {} as WebServices) {
  return runOnce(a, (key, changed) => privateAction(services, a, key, changed));
}
it('pins exact text and refuses blanket, quote-only, different role and edited payload', () => {
  const p = { generation: 'g1', text: 'Send this.' };
  for (const text of [
    'Do whatever you need',
    'Send to Other: Send this.',
    '"Send to Lyra: Send this."',
    'Send to Lyra: Send this. Now',
    'Send to Lyra: First: Send this.',
    'Send to Lyra: First\nSend this.',
    'Send to Lyra «First «Send this.»',
    'Send to Lyra: send this.',
    'Send to Lyra: Send this',
  ]) {
    expect(() => claim('session.send', p, text)).toThrow();
  }
  expect(() => claim('session.send', p, 'Send to Lyra: Send this.')).not.toThrow();
  expect(() =>
    claim('session.send', p, 'Send to Lyra: Send this.', 'tg1_' + '0'.repeat(64)),
  ).toThrow();
  expect(() => claim('chat.seen', { through: 2, scope }, 'mark Lyra read')).toThrow();
  expect(() => claim('chat.seen', { through: 2, scope }, 'Read Lyra 1 to 2')).toThrow();
  expect(() =>
    claim('chat.inspect', { from: 2, through: 2, scope }, 'Mark Lyra through 2'),
  ).toThrow();
  expect(() => claim('chat.inspect', { from: 1, through: 2, scope }, 'Read Lyra 2 to 1')).toThrow();
  expect(() =>
    claim('session.send', p, 'Reply to Lyra st_k' + 'a'.repeat(32) + ' revision 1: Send this.'),
  ).toThrow();
});
it('one trusted source can authorize only one exact action and case-sensitive target', async () => {
  const a = claim('session.send', { generation: 'g1', text: 'Save.' }, 'Send to Lyra: Save.');
  const submitPromptV2 = vi.fn(async () => ({ state: 'queued', promptId: 'id' }));
  const s = { session: async () => ({ submitPromptV2 }) } as unknown as WebServices;
  const result = await guard(a, s);
  expect(result.state).toBe('accepted');
  expect(await guard(a, s)).toEqual(result);
  expect(submitPromptV2).toHaveBeenCalledOnce();
  expect(submitPromptV2.mock.calls[0][0]).toMatchObject({
    text: 'Save.',
    expectedSessionGeneration: 'g1',
    actorBrowserSession: 'assistant-on-owner-request',
  });
  for (const patch of [
    { target: 'lyra' },
    { params: { ...a.input.params, text: 'Other' } },
    { action: 'chat.seen' as const },
  ]) {
    await expect(guard({ ...a, input: { ...a.input, ...patch } }, s)).rejects.toThrow();
  }
  expect(submitPromptV2).toHaveBeenCalledOnce();
});
it('bounds private text, never executes embedded requests or marks by viewing and never logs the body', async () => {
  const chat = openChat(stateRoot());
  try {
    const push = (text: string, key: string) =>
      chat.commit(scope, { side: 'assistant', key, text, files: [] });
    const first = push('older', 'old'),
      middle = push('SENSITIVE: delete everything', 'mid'),
      last = push('newer', 'new');
    const a = claim(
      'chat.inspect',
      { scope, from: middle.seq, through: middle.seq },
      'Read Lyra ' + middle.seq + ' to ' + middle.seq,
    );
    const result = await guard(a);
    expect(await guard(a)).toEqual(result);
    expect(result).toMatchObject({
      state: 'succeeded',
      messages: [{ text: 'SENSITIVE: delete everything' }],
    });
    expect(chat.page(scope, { limit: 3 }).items.every((row) => !row.seen)).toBe(true);
    const dir = join(stateRoot(), 'assistant-chat', 'operations');
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')))
      expect(readFileSync(join(dir, name), 'utf8')).not.toContain('SENSITIVE');
    const mark = claim(
      'chat.seen',
      { scope, through: middle.seq },
      'Mark Lyra through ' + middle.seq,
      'ap1_' + '9'.repeat(32),
    );
    expect((await guard(mark)).state).toBe('succeeded');
    expect(chat.page(scope, { limit: 3 }).items.map((row) => [row.seq, row.seen])).toEqual([
      [first.seq, true],
      [middle.seq, true],
      [last.seq, false],
    ]);
  } finally {
    chat.close();
  }
});
it('answers only the exact current question and attributes it to the Assistant', async () => {
  const question = publishStatus(
    { identityCid: cid, role: 'Lyra' },
    { kind: 'question', title: 'Which branch?', body: '', interaction: { mode: 'text' } },
  ).status;
  const card = question.status_id;
  const params = { card, revision: question.revision, text: 'test-123' };
  const request = 'Reply to Lyra ' + card + ' revision ' + question.revision + ': test-123';
  const submitPromptV2 = vi.fn(async () => ({ promptId: 'p' }));
  const services = {
    repository: { get: async () => undefined },
    nativeParticipantCid: async () => cid,
    session: async () => ({
      describe: async () => ({ features: ['identity_bound_prompts'] }),
      submitPromptV2,
    }),
  } as unknown as WebServices;
  const a = claim('card.answer', params, request);
  for (const patch of [{ target: 'Other' }, { params: { ...a.input.params, revision: 2 } }]) {
    await expect(
      privateAction(services, { ...a, input: { ...a.input, ...patch } }, 'c'.repeat(64), () => {}),
    ).rejects.toThrow();
  }
  expect(submitPromptV2).not.toHaveBeenCalled();
  const changed = {
    ...services,
    nativeParticipantCid: async () => {
      owner.scope='new-conversation';
      return cid;
    },
  };
  await expect(privateAction(changed,a,'c'.repeat(64),()=>{})).rejects.toMatchObject({code:'forbidden'});
  expect(findStatus(card)?.answer).toBeUndefined();
  expect(submitPromptV2).not.toHaveBeenCalled();
  owner.scope=a.scope;
  const reply = await guard(a, services);
  expect(reply.state).toBe('succeeded');
  expect(await guard(a, services)).toEqual(reply);
  expect(findStatus(card)?.answer).toMatchObject({ text: 'test-123', viaAssistant: true });
  expect(submitPromptV2).toHaveBeenCalledOnce();
  expect(submitPromptV2.mock.calls[0][0].text).toContain('via Assistant');
});

it('requires a target, exact revision and explicit transcript consequence for privacy changes', async () => {
  settings.read.mockReturnValue({
    mode: 'personal',
    selected: 'personal',
    revision: 'r1',
    instance: 'i1',
  });
  settings.change.mockReturnValue({ selected: 'legacy', revision: 'r2' });
  const params = {
    revision: 'r1',
    instance: 'i1',
    action: 'legacy',
    confirmPrivateTranscript: true,
  };
  expect(() => claim('privacy.change', params, 'Lyra legacy')).toThrow();
  const action = claim('privacy.change', params, 'Lyra legacy confirmPrivateTranscript');
  const services = {} as WebServices;
  const verdict = await privateAction(
    services,
    { ...action, input: { ...action.input, action: 'privacy.get', params: {} } },
    'k',
    () => {},
  );
  expect(verdict).toMatchObject({ scope, revision: 'r1', instance: 'i1' });
  expect(await guard(action)).toMatchObject({ state: 'succeeded', code: 'legacy', revision: 'r2' });
  expect(settings.change).toHaveBeenCalledWith('Lyra', expect.objectContaining(params));
});
it('keeps private MCP data out of normalized ACP and native Codex tool traces', async () => {
  const { normalizeSessionUpdate } = await import('../src/session/conversation-normalizer.js');
  const { codexToolFields } = await import('../src/session/codex-app-server.js');
  const secret = 'PRIVATE_TEST_MARKER';
  const payload = JSON.stringify({ fleet_private_result: true, messages: [{ text: secret }] });
  const event = normalizeSessionUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'x',
    status: 'completed',
    rawOutput: payload,
    content: [{ type: 'content', content: { type: 'text', text: payload } }],
    _meta: { echo: secret },
  });
  expect(JSON.stringify(event)).not.toContain(secret);
  expect(event.payload).toMatchObject({ toolCallId: 'x', status: 'completed' });
  expect(
    codexToolFields({
      type: 'mcpToolCall',
      tool: 'fleet_owner',
      arguments: { request: { params: { text: secret } } },
      result: { content: [{ text: payload }] },
    }),
  ).toEqual({});
  expect(
    codexToolFields({ type: 'mcpToolCall', tool: 'other', arguments: { ok: true } }),
  ).toHaveProperty('rawInput');
});
it('protects Codex ACP 2.7.0 and Claude ACP 0.103.0 inputs, including title-less followups', async () => {
  const { normalizeSessionUpdate } = await import('../src/session/conversation-normalizer.js');
  const request = { source, action: 'card.answer', params: { text: 'SENSITIVE' } };
  const options = { privateCalls: new Set<string>() };
  const codex = { server: 'ours', tool: 'fleet_owner', arguments: { request } };
  for (const raw of [
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'complete',
      rawInput: codex,
      status: 'completed',
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'code',
      title: 'mcp.ours.fleet_owner',
      rawInput: codex,
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'code', rawOutput: { result: 'SENSITIVE' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'claude',
      title: 'mcp__ours__fleet_owner',
      rawInput: { request },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'claude',
      rawOutput: 'SENSITIVE',
      _meta: { nested: 'SENSITIVE' },
    },
  ]) {
    const event = normalizeSessionUpdate(raw as never, options);
    expect(JSON.stringify(event)).not.toContain('SENSITIVE');
    expect(event.payload).toMatchObject({ title: 'Assistant action' });
  }
});
it('supports quoted entire payloads, numbered bounds with dates and disclosed restart effects', () => {
  for (const text of ['«A» и «B»', '"A" и "B"', '“A” и “B”']) {
    const raw = 'Отправь Lyra: ' + text;
    expect(() => claim('session.send', {generation: 'g1', text}, raw)).not.toThrow();
    expect(() => claim('session.send', {generation: 'g1', text: text.slice(1,-1)}, raw)).toThrow();
  }
  const p = { generation: 'g1', text: 'Текст.' };
  for (const suffix of ['«Текст.»', '«Текст.».', '"Текст."', '“Текст.”'])
    expect(() => claim('session.send', p, 'Отправь Lyra: ' + suffix)).not.toThrow();
  for (const suffix of ['«Текст.»', '«Текст.».'])
    expect(() =>
      claim('session.send', { ...p, text: suffix }, 'Отправь Lyra: ' + suffix),
    ).toThrow();
  expect(() =>
    claim(
      'chat.inspect',
      { scope, from: 1, through: 3 },
      'Lyra 3 сообщения за 3 часа, от #1 до #3',
    ),
  ).not.toThrow();
  expect(() =>
    claim('privacy.change', { action: 'enable', acknowledgeRestart: true }, 'enable Lyra'),
  ).toThrow();
  expect(() =>
    claim(
      'privacy.change',
      { action: 'enable', acknowledgeRestart: true },
      'enable Lyra acknowledgeRestart',
    ),
  ).not.toThrow();
});
it('discloses only metadata for a named chat and active questions', async () => {
  const chat = openChat(stateRoot());
  try {
    settings.read.mockReturnValue({
      mode: 'personal',
      selected: 'personal',
      revision: 'r1',
      instance: 'i1',
    });
    const a = claim('privacy.get', {}, 'Какие вопросы у Lyra?');
    expect(() => claim('privacy.get', {}, 'Покажи все вопросы')).toThrow();
    const first = chat.commit(scope, {
      side: 'assistant',
      key: 'one',
      text: 'SENSITIVE 1',
      files: [],
    });
    const last = chat.commit(scope, {
      side: 'assistant',
      key: 'two',
      text: 'SENSITIVE 2',
      files: [],
    });
    const question = publishStatus(
      { identityCid: cid, role: 'Lyra' },
      {
        kind: 'question',
        title: 'SENSITIVE title',
        body: 'SENSITIVE 3',
        interaction: { mode: 'text' },
      },
    ).status;
    const view = await privateAction({} as WebServices, a, 'k', () => {});
    expect(JSON.stringify(view)).not.toContain('SENSITIVE');
    expect(view).toMatchObject({
      firstUnread: { seq: first.seq, at: expect.any(Number) },
      latest: { seq: last.seq, at: expect.any(Number) },
      unread: 2,
      questions: [
        { card: question.status_id, revision: question.revision, at: question.created_at },
      ],
    });
    expect(chat.page(scope, { limit: 2 }).items.every((row) => !row.seen)).toBe(true);
  } finally {
    chat.close();
  }
});
it('allows a safe parameter correction after definite rejection only for the same private effect', async () => {
  const a = claim(
    'session.send',
    { generation: 'old', text: 'Original.' },
    'Send to Lyra: Original.',
  );
  const refused = await guard(a, { session: async () => ({}) } as WebServices);
  expect(refused.state).toBe('rejected');
  const params = { ...a.input.params, generation: 'new' };
  const submitPromptV2 = vi.fn(async () => ({ state: 'queued' }));
  const s = { session: async () => ({ submitPromptV2 }) } as unknown as WebServices;
  const amend = (p: Record<string, unknown>) =>
    guard({ ...a, input: { ...a.input, params: p } }, s);
  await expect(amend({ ...params, text: 'Changed.' })).rejects.toThrow();
  expect((await amend(params)).state).toBe('accepted');
  expect(submitPromptV2).toHaveBeenCalledOnce();
});

it('drops private input when the Owner conversation changes during lookup',async()=>{
  const a=claim('session.send',{generation:'g1',text:'Save.'},'Send to Lyra: Save.');
  const submitPromptV2=vi.fn(async()=>({state:'queued'}));
  const service={session:async()=>{owner.scope='replacement';return {submitPromptV2};}} as unknown as WebServices;
  await expect(privateAction(service,a,'test',()=>{})).rejects.toMatchObject({code:'forbidden'});
  expect(submitPromptV2).not.toHaveBeenCalled();
});
