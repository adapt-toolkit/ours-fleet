import { stateRoot } from '../paths.js';
import type { CreationProvenance } from '../creation.js';
import type { ChatBinding } from './binding.js';
import { openChat, type ChatStore } from './store.js';

function ensureReceipts(s: ChatStore) {
  s.db.exec(
    'CREATE TABLE IF NOT EXISTS creation_greetings(creation TEXT PRIMARY KEY, message TEXT NOT NULL)',
  );
}

// Only a new permanent spawn carries this marker. Older creations, the
// onboarding Assistant, template members and ordinary sessions have no claim.
export function pendingGreeting(b: ChatBinding | undefined, creation?: CreationProvenance) {
  if (
    !b?.agentFence ||
    b.runtime.task ||
    b.runtime.role === 'Assistant' ||
    creation?.role !== b.runtime.role ||
    creation.lifetime !== 'permanent' ||
    !creation.greetingId ||
    !/^[a-f0-9-]{36}$/.test(creation.greetingId)
  )
    return;
  const creationId = creation.greetingId;
  return b.agentFence(() => {
    const s = openChat(stateRoot());
    try {
      ensureReceipts(s);
      if (
        s.db.prepare('select 1 from creation_greetings where creation=?').get(creationId) ||
        s.db.prepare('select 1 from entries where scope=? limit 1').get(b.scope)
      )
        return;
      return 'hello:' + creationId;
    } finally {
      s.close();
    }
  });
}

// The Owner can write between startup and publish. Test for prior entries
// under the same BEGIN IMMEDIATE that creates the bubble, receipt and push.
export function recordGreeting(s: ChatStore, scope: string, key: string, message: string) {
  if (s.db.prepare('select 1 from entries where scope=? and id<>? limit 1').get(scope, message))
    throw Error('conversation_started');
  ensureReceipts(s);
  if (
    !s.db.prepare('insert or ignore into creation_greetings values(?,?)').run(key.slice(6), message)
      .changes
  )
    throw Error('already_greeted');
}
