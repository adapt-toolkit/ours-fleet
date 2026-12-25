import { it, expect } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { openChat } from '../src/assistant-chat/store.js';
import { stateRoot } from '../src/paths.js';
import { verifiedAgentBinding } from '../src/assistant-chat/agent-scope.js';
import {
  publishStatus,
  markStatusSeen,
  findStatus,
  editLinked,
  statusAwaitsOwner,
} from '../src/statuses/status-store.js';

it('migrates 100k older entries once, isolates scopes and rolls back an interrupted read', async () => {
  await provision();
  let s = openChat(stateRoot());
  try {
    s.db
      .exec(`DROP TRIGGER IF EXISTS unread_add; DROP TRIGGER IF EXISTS unread_change; DROP TRIGGER IF EXISTS unread_delete; DROP TRIGGER IF EXISTS unread_restore;
 DROP TABLE IF EXISTS unread_summary; PRAGMA user_version=2;
 WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<100000)
 INSERT INTO entries(id,scope,seq,side,text,files,at,seen,createdCursor)
 SELECT 'm'||x,CASE WHEN x%2=0 THEN 'a' ELSE 'b' END,x,'assistant','row','[]',1,x%3=0,x FROM seq;
 INSERT INTO changes(scope,id,at) SELECT scope,id,1 FROM entries ORDER BY seq;`);
    // Fail after the backfill and first trigger, then retry with the old DB intact.
    s.db.exec('CREATE TRIGGER unread_delete AFTER DELETE ON entries BEGIN SELECT 1; END;');
    expect(() => openChat(stateRoot())).toThrow(/unread_delete/);
    expect(s.db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
    expect(
      s.db.prepare("SELECT name FROM sqlite_master WHERE name='unread_summary'").get(),
    ).toBeUndefined();
    s.db.exec('DROP TRIGGER unread_delete');
    s.close();
    const start = performance.now();
    s = openChat(stateRoot());
    console.log('100k migration ms', performance.now() - start);
    const check = (scope: string) => {
      const { n } = s.db
        .prepare('select count(*) n from entries where scope=? and seen=0')
        .get(scope)!;
      const first = s.db
        .prepare('select id from entries where scope=? and seen=0 order by seq limit 1')
        .get(scope);
      expect(s.summary(scope)).toMatchObject({
        scopeToken: scope,
        count: n,
        unread: n,
        firstUnreadId: first?.id ?? null,
      });
    };
    check('a');
    check('b');
    check('empty');
    // Fleet nightly.40 can still open and write to the migrated database.
    expect(s.db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
    const before = s.summary('a');
    expect(s.page('a', { firstUnread: true, limit: 8 }).items.some((r) => r.id === 'm2')).toBe(
      true,
    );
    expect(
      s
        .page('a', { firstUnread: true, around: 'm99998', limit: 8 })
        .items.some((r) => r.id === 'm99998'),
    ).toBe(true);
    s.db.exec(`BEGIN IMMEDIATE; UPDATE entries SET seen=1 WHERE id='m2'`);
    s.close();
    s = openChat(stateRoot());
    expect(s.summary('a')).toEqual(before);
    s.seen('a', ['m2', 'm2', 'm1', 'm99998']);
    const read = s.summary('a');
    expect(read.firstUnreadId).toBe('m4');
    expect(read.revision).toBeGreaterThan(before.revision);
    s.seen('a', ['m2', 'm99998']);
    expect(s.summary('a')).toEqual(read);
    check('a');
    check('b');
    s.close();
    s = openChat(stateRoot());
    expect(s.summary('a')).toEqual(read);
  } finally {
    s.close();
  }
}, 30000);

it('reads only the selected snapshot, including repeated acknowledgements and sparse visible IDs', async () => {
  await provision();
  const s = openChat(stateRoot()),
    other = openChat(stateRoot());
  try {
    const push = (key: string, scope = 'a') =>
      s.commit(scope, { side: 'assistant', key, text: key }).message_id;
    const ids = Array.from({ length: 501 }, (_, i) => push(String(i)));
    const cursor = other.summary('a').cursor;
    const newer = push('later');
    push('other', 'b');
    other.seen('a', [ids[0], ids[500]]);
    expect(s.summary('a')).toMatchObject({ count: 500, firstUnreadId: ids[1] });
    expect(() => s.seen('a', ids)).toThrow('invalid_request');
    other.seen('a', [], Number(cursor));
    other.seen('a', [], Number(cursor));
    expect(s.summary('a')).toMatchObject({ count: 1, firstUnreadId: newer });
    expect(s.summary('b').count).toBe(1);
  } finally {
    s.close();
    other.close();
  }
}, 30000);

it('shares card reads with the feed and never answers a question on view', async () => {
  const { first } = await provision();
  const b = verifiedAgentBinding(first.runtime)!;
  const who = { role: 'Analyst', identityCid: b.cid, personal: b };
  const card = publishStatus(who, {
    kind: 'update',
    title: 'Started',
    body: 'Work',
    request_key: 'first',
  }).status;
  const s = openChat(stateRoot());
  try {
    expect(s.summary(b.scope).count).toBe(1);
    markStatusSeen(card.status_id, card.revision);
    expect(s.summary(b.scope).count).toBe(0);
    editLinked(b, {
      status_id: card.status_id,
      title: 'Next',
      body: 'Change',
      request_key: 'next',
      expected_revision: 1,
    });
    expect(s.summary(b.scope).count).toBe(0);
    const question = publishStatus(who, {
      kind: 'question',
      title: 'Which?',
      body: 'Choose',
      request_key: 'ask',
      interaction: { mode: 'text' },
    }).status;
    expect(s.summary(b.scope).count).toBe(1);
    markStatusSeen(question.status_id, question.revision);
    expect(s.summary(b.scope).count).toBe(0);
    const current = findStatus(question.status_id)!;
    expect(current.answer).toBeUndefined();
    expect(statusAwaitsOwner(current)).toBe(true);
  } finally {
    s.close();
  }
});

it('does not reopen cards previously displayed by a v2 agent on recovery', async () => {
  const { first } = await provision();
  const b = verifiedAgentBinding(first.runtime)!;
  const card = publishStatus(
    { role: 'Analyst', identityCid: b.cid, personal: b },
    { kind: 'update', title: 'First', body: 'v2', request_key: 'legacy' },
  ).status;
  const s = openChat(stateRoot());
  try {
    s.db.prepare("UPDATE entries SET seen=1,version='legacy' WHERE statusId=?").run(card.status_id);
    const { recoverPersonalCards } = await import('../src/statuses/status-store.js');
    recoverPersonalCards(b.cid);
    expect(s.summary(b.scope).count).toBe(0);
  } finally {
    s.close();
  }
});
