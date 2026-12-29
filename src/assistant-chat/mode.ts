import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';

type Mode = 'on' | 'pause';
type Preference = { mode: Mode; source: 'environment' | 'file' | 'default' | 'invalid' };
const path = () => join(stateRoot(), 'assistant-chat-mode.json');

// Read at use time so a single atomic rename applies to the web process,
// manager and runner. Personal chat is the only conversation with a persistent agent:
// it is on by default, and a saved `legacy` from an earlier release now means on.
// An unreadable preference pauses delivery.
function preference(): Preference & { revision?: string; afterWorker?: string } {
  const env = process.env.OURS_FLEET_ASSISTANT_CHAT;
  if (env !== undefined)
    return { mode: env === '1' || env === 'legacy' ? 'on' : 'pause', source: 'environment' };
  try {
    const value = JSON.parse(readFileSync(path(), 'utf8'));
    if (value?.version === 1 && ['on', 'pause', 'legacy'].includes(value.mode))
      return {
        mode: value.mode === 'pause' ? 'pause' : 'on', source: 'file',
        revision: typeof value.revision === 'string' ? value.revision : undefined,
        afterWorker: typeof value.afterWorker === 'string' ? value.afterWorker : undefined,
      };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { mode: 'on', source: 'default' };
  }
  return { mode: 'pause', source: 'invalid' };
}

export function chatPreference(): Preference {
  const { mode, source } = preference();
  return { mode, source };
}

// Shared by the migration report and the fresh and resumed Assistant prompts.
export function teamUpgradeNotice(): string {
  const { mode, source } = chatPreference();
  if (mode === 'on') return '';
  const override = source === 'environment'
    ? ' The OURS_FLEET_ASSISTANT_CHAT override takes precedence.'
    : '';
  return `Personal Assistant chat is off (${mode}).`
    + ' Mission tools remain available without a personal chat or Telegram message.' + override
    + ' Outside Fleet, run ours-fleet assistant-chat on, then, after current work finishes,'
    + ' run ours-fleet restart Assistant and reload the App.';
}

// Scope the comparison and write to the same preference lock as the local CLI.
export function assistantSelection() {
  const pref = preference();
  return { ...pref, revision: pref.revision ?? pref.source + ':' + pref.mode };
}

export function setChatPreference(mode: string, compare?:()=>string|undefined): void {
  if (mode !== 'on' && mode !== 'pause')
    throw Error('Expected on, pause or status');
  if (process.env.OURS_FLEET_ASSISTANT_CHAT !== undefined)
    throw Error('OURS_FLEET_ASSISTANT_CHAT overrides the saved mode. Remove the override first.');
  withSynchronousFileLock(path()+'.lock',()=>{
    const afterWorker=compare?.();
    replaceFileAtomically(path(), JSON.stringify({ version: 1, mode, revision:randomUUID(), afterWorker }) + '\n', 0o600, {}, { durable: true });
  });
}
