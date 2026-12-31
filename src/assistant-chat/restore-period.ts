import type { DatabaseSync } from 'node:sqlite';

// Called only by the offline maintenance tool after a verified handoff, under
// BEGIN IMMEDIATE. IDs, seq, prompts, receipts, cursors and queue leases stay put.
export function checkPeriod(db: DatabaseSync, source: string, target: string) {
  if (!source || !target || source === target) throw Error('invalid transfer');
  const pair = [source, target] as const;
  if (
    db
      .prepare(
        `SELECT 1 FROM requests a JOIN requests b USING(side,key)
    WHERE a.scope=? AND b.scope=? LIMIT 1`,
      )
      .get(...pair)
  )
    throw Error('request collision');
  if (
    db
      .prepare(
        `SELECT 1 FROM jobs WHERE scope IN (?,?) AND attempts>0 AND due>?
    AND error IS NULL LIMIT 1`,
      )
      .get(...pair, Date.now())
  )
    throw Error('active delivery lease');
  const revision =
    Number(
      db
        .prepare('SELECT max(revision) AS high FROM unread_summary WHERE scope IN (?,?)')
        .get(...pair)?.high ?? 0,
    ) + 1;
  if (!Number.isSafeInteger(revision)) throw Error('invalid revision');
  const tables = ['entries', 'requests', 'jobs', 'files', 'changes', 'shared_replies'];
  if (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_references'").get()
  )
    tables.push('channel_references');
  const known = new Set([...tables, 'capacity', 'trimmed', 'unread_summary']);
  for (const row of db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()) {
    if (
      !known.has(String(row.name)) &&
      db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='scope'").get(row.name)
    )
      throw Error('unsupported scoped table');
  }
  return { tables, revision };
}

export function movePeriod(db: DatabaseSync, source: string, target: string) {
  if (!db.isTransaction) throw Error('transaction required');
  const pair = [source, target] as const;
  const { tables, revision } = checkPeriod(db, source, target);
  for (const t of tables)
    db.prepare('UPDATE ' + t + ' SET scope=? WHERE scope=?').run(target, source);
  for (const t of ['capacity', 'trimmed']) {
    db.prepare('INSERT OR IGNORE INTO ' + t + ' SELECT ? FROM ' + t + ' WHERE scope=?').run(
      target,
      source,
    );
    db.prepare('DELETE FROM ' + t + ' WHERE scope=?').run(source);
  }
  // Existing triggers maintain seen transitions, not a change of scope.
  db.prepare('DELETE FROM unread_summary WHERE scope IN (?,?)').run(...pair);
  db.prepare(
    `INSERT INTO unread_summary(scope,count,firstSeq,revision)
    SELECT ?,count(*),min(seq),? FROM entries WHERE scope=? AND seen=0`,
  ).run(target, revision, target);
  if (
    db.prepare('PRAGMA foreign_key_check').get() ||
    db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok'
  )
    throw Error('invalid chat database');
}
