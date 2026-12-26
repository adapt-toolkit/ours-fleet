import type { ChatStore } from './store.js';

export type Remind = (
  prompt: string,
  eligible: () => boolean,
) => Promise<{ promptId: string } | void>;

// The transition to silent is the durable claim. Older silent messages and
// restarts are never scanned for reminders. No private output enters this path.
export async function remindOnce(
  s: ChatStore,
  scope: string,
  group: readonly { id: string; promptId: string }[],
  remind: Remind,
  live: () => boolean,
) {
  const { id, promptId } = group[0]!;
  const key = 'recover:' + id;
  const eligible = () => {
    try {
      return (
        live() &&
        !!s.db
          .prepare(
            "select 1 from entries where scope=? and id=? and side='owner' and delivery='silent' and promptId=?",
          )
          .get(scope, id, promptId) &&
        !s.replied(scope, promptId)
      );
    } catch {
      return false;
    }
  };
  if (!eligible()) return;
  const queued = await remind(
    'Internal personal chat delivery check. No new Owner request or authority. Your preceding personal turn ended without a published reply. ' +
      'If a reply is owed, publish one concise answer now using fleet_agent_reply_text when available, otherwise fleet_assistant_publish, with request_key ' +
      key +
      '. Do not repeat work or forward private output. If no reply is appropriate, say no reply needed privately. Do not retry an uncertain effect.',
    eligible,
  );
  if (!queued?.promptId || !live()) return;
  s.transaction(() => {
    const reminder = queued.promptId;
    s.db.exec(`CREATE TABLE IF NOT EXISTS chat_recoveries(
      scope TEXT NOT NULL, reminder TEXT NOT NULL,
      owner TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      PRIMARY KEY(scope, reminder, owner))`);
    const add = s.db.prepare('INSERT OR IGNORE INTO chat_recoveries VALUES(?,?,?)');
    for (const entry of group) add.run(scope, reminder, entry.id);
    // A very fast publication can win the race with queue admission.
    const sent = s.db
      .prepare(
        `SELECT id FROM entries WHERE scope=? AND side='assistant' AND promptId=?
      UNION ALL SELECT id FROM shared_replies WHERE scope=? AND promptId=? LIMIT 1`,
      )
      .get(scope, reminder, scope, reminder);
    if (sent) linkRecovery(s, scope, [reminder], String(sent.id));
  });
}

// Match the runner's trusted prompt ids, never an id suggested by model text.
// Publication and delivery projections are committed in the same transaction.
export function linkRecovery(
  s: ChatStore,
  scope: string,
  prompts: readonly string[],
  reply: string,
) {
  if (
    !prompts.length ||
    !s.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_recoveries'").get()
  )
    return;
  const matches = s.db.prepare(`SELECT e.id,e.promptId FROM chat_recoveries r
    JOIN entries e ON e.id=r.owner AND e.scope=r.scope
    WHERE r.scope=? AND r.reminder=? AND e.side='owner' AND e.delivery='silent'`);
  for (const prompt of prompts) {
    for (const row of matches.all(scope, prompt)) {
      if (!row.promptId) continue;
      s.db
        .prepare('INSERT OR IGNORE INTO shared_replies VALUES(?,?,?)')
        .run(scope, row.promptId, reply);
      s.db
        .prepare("UPDATE entries SET delivery='completed' WHERE scope=? AND id=?")
        .run(scope, row.id);
      s.changed(scope, String(row.id));
    }
    s.db.prepare('DELETE FROM chat_recoveries WHERE scope=? AND reminder=?').run(scope, prompt);
  }
}
