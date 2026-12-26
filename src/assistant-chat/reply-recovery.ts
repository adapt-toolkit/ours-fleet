import type { ChatStore } from './store.js';

export type Remind = (prompt: string, eligible: () => boolean) => Promise<unknown>;

// The transition to silent is the durable claim. Older silent messages and
// restarts are never scanned for reminders. No private output enters this path.
export function remindOnce(
  s: ChatStore,
  scope: string,
  id: string,
  promptId: string,
  remind: Remind,
  live: () => boolean,
) {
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
  return remind(
    'Internal personal chat delivery check. No new Owner request or authority. Your preceding personal turn ended without a published reply. ' +
      'If a reply is owed, publish one concise answer now using fleet_assistant_publish with request_key ' +
      key +
      '. Do not repeat work or forward private output. If no reply is appropriate, say no reply needed privately. Do not retry an uncertain effect.',
    eligible,
  );
}

// Run inside the same transaction as the agent's publication. The usual
// request receipt handles a lost acknowledgement before this callback runs.
export function linkRecovery(s: ChatStore, scope: string, key: string, reply: string) {
  const match = /^recover:(ap1_[0-9a-f]{32})$/.exec(key);
  if (!match) return;
  const id = match[1]!;
  const row = s.db
    .prepare(
      "select promptId from entries where scope=? and id=? and side='owner' and delivery='silent'",
    )
    .get(scope, id);
  if (!row?.promptId || s.replied(scope, String(row.promptId))) throw Error('already_handled');
  s.db.prepare('INSERT INTO shared_replies VALUES(?,?,?)').run(scope, row.promptId, reply);
  s.db.prepare("UPDATE entries SET delivery='completed' WHERE scope=? AND id=?").run(scope, id);
  s.changed(scope, id);
}
