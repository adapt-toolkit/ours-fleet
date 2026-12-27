import { it, expect, vi } from 'vitest';
import { telegramOwnerSource } from '../src/application/assistant-telegram-source.js';

const channel = {
  route: 'tg-personal',
  bot: 'work',
  chatId: '42',
  revision: 'inc.1',
  address: 'tg-personal@' + 'B'.repeat(64),
  title: 'Owner',
  setAt: '2026-01-01T00:00:00.000Z',
};
const incoming = {
  sender: channel.address,
  recipient: 'Assistant@' + 'A'.repeat(64),
  wireId: 'C'.repeat(64),
};
const receipt = {
  route: channel.route,
  bot: channel.bot,
  chatId: '42',
  revision: 'inc.1',
  peer: incoming.recipient,
  updateId: 7,
  messageId: 8,
  edited: false,
  date: Date.parse('2026-02-01') / 1000,
};
const read = (value: unknown) => vi.fn(async () => value);
it('uses only the verified route, with the original id for edits and a separate delivery key', async () => {
  const lookup = read(receipt);
  const source = await telegramOwnerSource(incoming, () => channel, lookup);
  expect(lookup).toHaveBeenCalledWith(channel.route, incoming.wireId);
  expect(source?.edited).toBe(false);
  const edit = await telegramOwnerSource(
    { ...incoming, wireId: 'D'.repeat(64) },
    () => channel,
    read({ ...receipt, edited: true, updateId: 10 }),
  );
  expect(edit?.edited).toBe(true);
  expect(source?.key).toBe(edit?.key);
  expect(source?.deliveryKey).not.toBe(edit?.deliveryKey);
  expect(JSON.stringify(edit)).not.toContain('tg-personal');
});
it('rejects forged envelopes, another recipient and an unpinned legacy primary', async () => {
  const lookup = read(receipt);
  expect(
    await telegramOwnerSource({ ...incoming, sender: 'other' }, () => channel, lookup),
  ).toBeUndefined();
  expect(
    await telegramOwnerSource(incoming, () => ({ ...channel, revision: undefined }), lookup),
  ).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  expect(
    await telegramOwnerSource({ ...incoming, recipient: 'Other' }, () => channel, lookup),
  ).toBeUndefined();
});
it.each([
  { messageId: 0 },
  { updateId: NaN },
  { edited: 'yes' },
  { revision: 'inc.2' },
  { bot: 'other' },
  { chatId: '100' },
  { date: 123 },
  { route: 'other' },
])('refuses altered connector evidence %j', async (change) => {
  expect(
    await telegramOwnerSource(incoming, () => channel, read({ ...receipt, ...change })),
  ).toBeUndefined();
});
it('does not trust an unavailable connector or a primary switched during lookup', async () => {
  let selected = true;
  expect(
    await telegramOwnerSource(
      incoming,
      () => (selected ? channel : undefined),
      async () => {
        selected = false;
        return receipt;
      },
    ),
  ).toBeUndefined();
  expect(
    await telegramOwnerSource(
      incoming,
      () => channel,
      async () => {
        throw Error('private');
      },
    ),
  ).toBeUndefined();
});
import { TelegramDeliveries } from '../src/application/telegram-deliveries.js';
const payload = {
  direction: 'in',
  message_kind: 'text',
  wire_id: incoming.wireId,
  from: { address: channel.address },
  text: 'untrusted',
};
it('requires a message delivered by the bound mailbox and rechecks the primary before each operation', async () => {
  let selected = true;
  const lookup = vi.fn(async () => receipt);
  const tracker = new TelegramDeliveries(() => (selected ? channel : undefined), lookup);
  const id = () => tracker.resolve(incoming.wireId, incoming.recipient);
  expect(await id()).toBeUndefined();
  tracker.accept(
    {
      messages: [
        { ...payload, direction: 'out' },
        { ...payload, message_kind: 'command' },
        { ...payload, from: { address: 'other' } },
      ],
    },
    incoming.recipient,
  );
  expect(await id()).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  tracker.accept({ messages: [payload] }, incoming.recipient);
  expect(await tracker.resolve(incoming.wireId, 'Assistant@' + 'F'.repeat(64))).toBeUndefined();
  const result = await id();
  expect(result?.sourceId).toBe(result?.id);
  expect(result?.sourceId).toMatch(/^tg1_[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain('untrusted');
  expect(result?.current()).toBe(true);
  selected = false;
  expect(result?.current()).toBe(false);
  expect(await id()).toBeUndefined();
});
it('keeps message identity stable for a later edit and never treats the edit as a fresh source', async () => {
  const edited = 'D'.repeat(64);
  const tracker = new TelegramDeliveries(
    () => channel,
    async (_route, wire) => (wire === edited ? { ...receipt, edited: true, updateId: 9 } : receipt),
  );
  tracker.accept({ messages: [payload, { ...payload, wire_id: edited }] }, incoming.recipient);
  const one = await tracker.resolve(incoming.wireId, incoming.recipient);
  const two = await tracker.resolve(edited, incoming.recipient);
  expect(two?.sourceId).toBe(one?.sourceId);
  expect(two?.id).not.toBe(one?.id);
  expect(two?.edited).toBe(true);
});

it('binds launch to the original live turn even when prompt strings repeat', async () => {
  const tracker = new TelegramDeliveries(
    () => channel,
    async () => receipt,
  );
  const turn = ['same'];
  tracker.accept({ messages: [payload] }, incoming.recipient, turn);
  const proof = await tracker.resolve(incoming.wireId, incoming.recipient);
  expect(proof?.inTurn?.(turn)).toBe(true);
  expect(proof?.inTurn?.([...turn])).toBe(false);
  expect(proof?.inTurn?.(undefined)).toBe(false);
});
it('accepts proposal evidence only for a later Telegram message with known send time', async () => {
  const now = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    for (const stamp of [undefined, now - 60000, now + 1, now]) {
      const tracker = new TelegramDeliveries(
        () => channel,
        async () => receipt,
      );
      tracker.acknowledge(['turn'], channel.address, ['proposal']);
      tracker.accept({ messages: [{ ...payload, occurred_at_ms: stamp }] }, incoming.recipient);
      const msg = await tracker.resolve(incoming.wireId, incoming.recipient);
      expect(msg).toBeDefined();
      expect(msg?.proposal).toEqual(stamp === now ? ['proposal'] : undefined);
      time.mockReturnValue(now + 30 * 60_000);
      expect(msg?.proposal).toBeUndefined();
      time.mockReturnValue(now);
    }
  } finally {
    time.mockRestore();
  }
});

it('binds a reply to the resolved Owner source of the sending turn only',async()=>{
  for (const same of [true,false]){
    const next='E'.repeat(64),turn=['task'];
    const tracker=new TelegramDeliveries(()=>channel,async(_route,wire)=>wire===next?{...receipt,messageId:9}:receipt);
    tracker.accept({messages:[payload]},incoming.recipient,turn);
    const original=await tracker.resolve(incoming.wireId,incoming.recipient);
    tracker.acknowledge(same?turn:[...turn],channel.address,['proposal']);
    tracker.accept({messages:[{...payload,wire_id:next,occurred_at_ms:Date.now()}]},incoming.recipient,['answer']);
    const reply=await tracker.resolve(next,incoming.recipient);
    expect(reply?.proposal).toEqual(['proposal']);
    expect(reply?.proposalOrigin?.source).toBe(same?original!.id:undefined);
    expect(reply?.id).not.toBe(original?.id);
  }
});
