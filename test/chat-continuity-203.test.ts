import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChat, type ChatStore } from '../src/assistant-chat/store.js';
import { movePeriod } from '../src/assistant-chat/restore-period.js';

let root: string, s: ChatStore;
const source = 'ap_new',
  target = 'ap_old';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-move-'));
  s = openChat(root);
  s.commit(target, { key: 'old', side: 'assistant', text: 'one' });
});
afterEach(() => {
  s.close();
  rmSync(root, { recursive: true, force: true });
});
const run = () => s.transaction(() => movePeriod(s.db, source, target));
it('retains receipts, channel references, attachments, queue, unread state, replies and old cursor', () => {
  const cursor = s.summary(target).cursor;
  const command = { key: 'send', side: 'owner' as const, text: 'two' };
  const ref = { mock: 1 } as any;
  const sent = s.commit(source, command, undefined, undefined, ref);
  const reply = s.commit(source, { key: 'reply', side: 'assistant', text: 'three' });
  s.linkShared(source, reply.message_id, ['prompt', 'second']);
  s.db
    .prepare("INSERT INTO files(id,scope,ref) VALUES('attachment',?,?)")
    .run(source, sent.message_id);
  s.db.prepare('UPDATE jobs SET attempts=2,due=8 WHERE id=?').run(sent.message_id);
  s.db.exec(
    "INSERT INTO capacity VALUES('ap_old'),('ap_new'); INSERT INTO trimmed VALUES('ap_new')",
  );
  const revision = s.summary(target).revision;
  run();
  expect(s.page(target, {}).items.map((x) => x.text)).toEqual(['one', 'two', 'three']);
  expect(s.changes(target, cursor).items.map((x) => x.id)).toEqual([
    sent.message_id,
    reply.message_id,
  ]);
  expect(s.summary(target).unread).toBe(2);
  expect(s.summary(target).revision).toBeGreaterThan(revision);
  expect(s.summary(source).unread).toBe(0);
  expect(s.discussions(target, [sent.message_id]).get(sent.message_id)).toEqual(ref);
  expect(s.replied(target, 'prompt')).toBe(true);
  expect(s.commit(target, command, undefined, undefined, ref)).toEqual(sent);
  expect(
    s.db.prepare('SELECT scope,attempts,due FROM jobs WHERE id=?').get(sent.message_id),
  ).toEqual({ scope: target, attempts: 2, due: 8 });
  expect(s.db.prepare('SELECT scope,ref FROM files').get()).toEqual({
    scope: target,
    ref: sent.message_id,
  });
  for (const t of ['capacity', 'trimmed'])
    expect(s.db.prepare('SELECT * FROM ' + t).all()).toEqual([{ scope: target }]);
});
it('rolls back all rows for even a same-digest receipt collision', () => {
  s.commit(source, { key: 'old', side: 'assistant', text: 'one' });
  expect(run).toThrow(/collision/);
  expect(s.summary(target).unread).toBe(1);
  expect(s.summary(source).unread).toBe(1);
});
it('refuses an in-flight lease and preserves the pending request', () => {
  s.commit(source, { key: 'new', side: 'owner', text: 'two' });
  s.db.prepare("UPDATE jobs SET attempts=1,due=? WHERE kind='owner'").run(Date.now() + 30000);
  expect(run).toThrow(/lease/);
  expect(s.page(source, {}).items).toHaveLength(1);
});
