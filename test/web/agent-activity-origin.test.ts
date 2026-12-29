import { agentId } from '../fixtures/agent-id.mjs';
import { it, expect, vi } from 'vitest';
import { provision } from '../agent-chat-fixture.js';
import { activityFromSnapshot, publicActivity } from '../../src/web/runtime-activity.js';
import { messageSource, TurnMessages } from '../../src/session/message-activity.js';
import { verifiedMessagePeer } from '../../src/assistant-chat/agent-scope.js';

const row = (address: string) => ({
  direction: 'in',
  message_kind: 'text',
  wire_id: 'd'.repeat(64),
  from: { address },
  text: 'private Telegram',
});
it('requires a current agent identity or matching connector proof for every delivered message', async () => {
  const { first, second } = await provision();
  const peer = row(second.runtime.cid),
    other = row(agentId('Peer') + '@' + 'b'.repeat(64));
  const recipient = first.runtime.cid;
  const verify = vi.fn(async () => false);
  const source = (...messages: unknown[]) =>
    messageSource({ messages }, recipient, verifiedMessagePeer, verify);
  expect(await source()).toBeUndefined();
  expect(await source({ ...peer, direction: 'out' })).toBeUndefined();
  expect(await source(peer)).toBe('peer');
  expect(await source(other)).toBe('messages');
  expect(await source(peer, other)).toBe('messages');
  verify.mockResolvedValueOnce(true);
  expect(await source(other)).toBe('telegram');
  expect(await source(row(recipient))).toBe('messages');
  expect(await source({ ...peer, wire_id: 'bad' })).toBe('messages');
});
it('does not label a monitor hint, another turn, approval, cancellation or disconnection as processing messages', () => {
  const changed = vi.fn();
  const activity = new TurnMessages(changed);
  const turn = ['a'];
  const snapshot = (readiness: string, ids: string[] = turn) =>
    activityFromSnapshot({
      alive: true,
      readiness,
      activePromptSource: 'fleet-monitor',
      ...activity.snapshot(ids),
      lastError: 'private',
    } as any);
  expect(snapshot('running').source).toBeUndefined();
  activity.accept(turn, 'telegram');
  expect(changed).toHaveBeenCalledOnce();
  expect(snapshot('running').source).toBe('telegram');
  expect(snapshot('running', ['a']).source).toBeUndefined();
  for (const state of ['idle', 'awaiting_permission', 'failed', 'starting'])
    expect(snapshot(state).source).toBeUndefined();
  activity.accept(turn, 'peer');
  expect(snapshot('running').source).toBe('messages');
  const view = publicActivity({
    ...snapshot('running'),
    lastTurn: { endedAt: 'private', error: 'private', turnId: 'secret' },
  });
  expect(view).toEqual({ state: 'busy', source: 'messages', observedAt: expect.any(String) });
  expect(publicActivity({ ...snapshot('running'), state: 'unknown' }).source).toBeUndefined();
  expect(
    publicActivity({ ...snapshot('running'), source: 'private' as any }).source,
  ).toBeUndefined();
});

it('retains journal diagnostics exclusively when transcript access remains authorized',()=>{
 const row={state:'failed' as const,detail:'adapter stopped',observedAt:'now'};
 expect(publicActivity(row,true).detail).toBe('adapter stopped');
 expect(publicActivity(row,false).detail).toBeUndefined();
});

it('keeps App results on the verified personal turn and suppresses mixed or external turns', () => {
  const messages = new TurnMessages(vi.fn());
  const origin = {kind:'owner-admin-console',commandId:'synthetic',personalApp:true} as const;
  const app = {promptId:'one',origin};
  const promptIds = TurnMessages.promptIds([app]);
  const live = {promptIds};
  expect(messages.appResultChannel(live)).toBe(promptIds);
  expect(messages.appResultChannel()).toBeUndefined();
  expect(messages.appResultChannel({...live,cancellationSource:'owner'})).toBeUndefined();
  const steered = TurnMessages.promptIds([app]);
  TurnMessages.invalidateChannel(steered);
  expect(messages.appResultChannel({...live,promptIds:steered})).toBeUndefined();
  const both = TurnMessages.promptIds([app,{...app,promptId:'two'}]);
  expect(messages.appResultChannel({promptIds:both})).toBe(both);
  const external = {promptId:'other',origin:{...origin,personalApp:undefined}};
  for (const members of [[],[external],[app,external],[external,app],[app,{promptId:'unknown'}]]) {
    expect(messages.appResultChannel({promptIds:TurnMessages.promptIds(members)})).toBeUndefined();
  }
  expect(messages.appResultChannel({promptIds:[...both]})).toBeUndefined();
  // Revocation precedes asynchronous sender classification.
  TurnMessages.inboxDelivery(promptIds,{messages:[]});
  expect(messages.appResultChannel(live)).toBe(promptIds);
  TurnMessages.inboxDelivery(promptIds,{messages:[{direction:'in'}]});
  expect(messages.appResultChannel(live)).toBeUndefined();
  expect(messages.snapshot(promptIds)).toEqual({});
  messages.accept(promptIds,'telegram');
  expect(messages.appResultChannel(live)).toBeUndefined();
  const next = TurnMessages.promptIds([app]);
  expect(messages.appResultChannel({...live,promptIds:next})).toBe(next);
  messages.accept(next,'peer');
  expect(messages.appResultChannel({...live,promptIds:next})).toBeUndefined();
});
