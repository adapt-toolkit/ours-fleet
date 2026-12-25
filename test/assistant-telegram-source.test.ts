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
