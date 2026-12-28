import { existsSync, linkSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../paths.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';

type Mode = 'on' | 'pause' | 'legacy';
type Preference = { mode: Mode | 'default'; source: 'environment' | 'file' | 'default' | 'invalid' };
const path = () => join(stateRoot(), 'assistant-chat-mode.json');

// Read at use time so a single atomic rename applies to the web process,
// manager and runner. A missing or unreadable preference never opts into legacy.
function preference(): Preference & { revision?: string; afterWorker?: string } {
  const env = process.env.OURS_FLEET_ASSISTANT_CHAT;
  if (env !== undefined)
    return { mode: env === '1' ? 'on' : env === 'legacy' ? 'legacy' : 'pause', source: 'environment' };
  try {
    const value = JSON.parse(readFileSync(path(), 'utf8'));
    if (value?.version === 1 && ['on', 'pause', 'legacy'].includes(value.mode))
      return {
        mode: value.mode, source: 'file',
        revision: typeof value.revision === 'string' ? value.revision : undefined,
        afterWorker: typeof value.afterWorker === 'string' ? value.afterWorker : undefined,
      };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { mode: 'default', source: 'default' };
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

export function setChatPreference(mode: string, confirmPrivateTranscript = false, compare?:()=>string|undefined): void {
  if (mode !== 'on' && mode !== 'pause' && mode !== 'legacy')
    throw Error('Expected on, pause, legacy or status');
  if (process.env.OURS_FLEET_ASSISTANT_CHAT !== undefined)
    throw Error('OURS_FLEET_ASSISTANT_CHAT overrides the saved mode. Remove the override first.');
  if (mode === 'legacy' && !confirmPrivateTranscript)
    throw Error('Legacy exposes the private session transcript. To allow this use --confirm-private-transcript.');
  withSynchronousFileLock(path()+'.lock',()=>{
    const afterWorker=compare?.();
    replaceFileAtomically(path(), JSON.stringify({ version: 1, mode, revision:randomUUID(), afterWorker }) + '\n', 0o600, {}, { durable: true });
  });
}

// Called under the setup lock only when publishing the first managed profile.
// A concurrent explicit setting always wins, including a malformed preference.
export function initializePersonalChat(): void {
  if (process.env.OURS_FLEET_ASSISTANT_CHAT !== undefined || existsSync(path())
      || existsSync(agentDir('Assistant')) || existsSync(join(stateRoot(),'assistant-chat'))) return;
  mkdirSync(stateRoot(), { recursive:true, mode:0o700 });
  const pending = path()+'.'+randomUUID();
  replaceFileAtomically(pending, JSON.stringify({ version:1, mode:'on' })+'\n', 0o600, {}, { durable:true });
  try {
    linkSync(pending,path());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally { rmSync(pending,{force:true}); }
}
