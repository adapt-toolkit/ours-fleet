import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { openDatabase } from './schema.js';

/** The name chosen in a first setup that no Assistant has taken over yet. Afterwards its own identity has the name. */
export function setupName(): string | undefined {
  const dir = join(stateRoot(), 'assistant-chat');
  if (!existsSync(join(dir, 'chat.db'))) return undefined;
  try {
    const { db } = openDatabase(dir);
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='first_setup'").get()) return undefined;
      const row = db.prepare('SELECT record FROM first_setup WHERE id=1').get();
      const record = row && JSON.parse(String(row.record)) as { bound?: true; name?: string };
      return record && !record.bound ? record.name : undefined;
    } finally { db.close(); }
  } catch { return undefined; } // An unreadable chat is reported where it is used; a notice then has neutral words.
}
