import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import type { CommonPermissions } from '../config.js';
import { permissionChoices, type PermissionMode } from '../application/permission-choices.js';
import { movePeriod } from './restore-period.js';
import { digest, openChat, type ChatStore } from './store.js';

/**
 * First setup is the beginning of the owner's conversation with the Assistant. Its messages and
 * the owner's answers are ordinary entries of the personal chat, written before the Assistant has
 * an address. The first launch binds the same conversation, so nothing is copied or replayed.
 * These entries are never delivered to a model, and never notify.
 */
export interface SetupBrain { harness: string; model: string; effort: string | null }
interface SetupRecord {
  /** Prefix of this setup's own request keys. It stays the same if the conversation is continued elsewhere. */
  id: string;
  scope: string;
  /** The Assistant's launch took over this conversation. */
  bound?: true;
  /** The Assistant's display name. Its role stays Assistant whatever it is called. */
  name?: string;
  brain?: SetupBrain;
  brainText?: string;
  access?: PermissionMode;
  /** Every accepted answer, by its request key: a digest of what it said. */
  answers?: Record<string, string>;
  /** The host saved the choices. */
  saved?: true;
  ready?: true;
}
export type SetupView = Omit<SetupRecord, 'id' | 'scope' | 'bound' | 'answers'>;

export const setupIntro = [
  'Hi, I’m your personal Assistant. I live on this computer and work for you whenever it’s awake and connected.',
  'I can work with your files when you allow it, remind you about things and follow up without being asked. I also look after your other agents and what they work on.',
  'You decide what I can access and when I ask first.\n\nWhat would you like to call me?',
];
/** What a new Assistant is called until its Owner chooses a name. The App's `ASSISTANT_NAME` matches it. */
export const ASSISTANT_NAME = 'Ours';
const askBrain = (name: string) => `${name === ASSISTANT_NAME ? `${name} it is.` : `${name} it is. Nice to meet you.`} You can rename me at any time.\n\nTo think and answer, I use an AI subscription of yours. Let’s check which one I can use on this computer, and then choose a model.`;
const askAccess = 'Good choice. And when should I check with you before I change something on this computer?';
const savedText = 'Your choices are saved. I’m starting now.';
// A short overview, not a tour. The Assistant explains any of it on request, with its own skill.
const readyText = `I’m ready to help. Ask me questions, work on files with me, or ask me to remind you and follow up. I use only the access you allow.

Since this is your first time using the Ours app, I can also help you learn how it works:

- **Feed:** one place for updates, questions and alerts from all your agents.
- **Agent sessions:** open your Claude Code and Codex conversations here, including sessions started in a terminal or desktop app.
- **Missions:** give a team one goal, follow its work and talk to the agents in its room.
- **Channels:** connect with people and agents on other computers through invites.

Would you like me to explain one of these or show you a small example? You can ask me about the app at any time later, too—or just tell me what you need help with.`;

const table = 'CREATE TABLE IF NOT EXISTS first_setup(id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL)';
function read(s: ChatStore): SetupRecord | undefined {
  if (!s.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='first_setup'").get()) return;
  const row = s.db.prepare('SELECT record FROM first_setup WHERE id=1').get();
  return row && JSON.parse(String(row.record));
}
function save(s: ChatStore, record: SetupRecord) {
  s.db.exec(table);
  s.db.prepare('INSERT OR REPLACE INTO first_setup VALUES (1,?)').run(JSON.stringify(record));
}
function withRecord<T>(work: (s: ChatStore, record: SetupRecord) => T): T | undefined {
  if (!existsSync(join(stateRoot(), 'assistant-chat', 'chat.db'))) return;
  const s = openChat(stateRoot());
  try {
    const record = read(s);
    return record && work(s, record);
  } finally { s.close(); }
}
/** The conversation of a setup that no Assistant has taken over yet. */
export function setupScope(): string | undefined {
  return withRecord((_s, record) => record.bound ? undefined : record.scope);
}
/** What the owner has chosen so far for an Assistant that has not started yet. */
export interface SetupChoices { scope: string; name?: string; brain?: SetupBrain; access?: PermissionMode }
export function setupChoices(): SetupChoices | undefined {
  return withRecord((_s, { bound, scope, name, brain, access }) => bound ? undefined : { scope, name, brain, access });
}
/** The access choice behind a saved permission pair, if it is one of the three. */
const accessOf = (harness: string, permissions?: Partial<CommonPermissions>) =>
  permissionChoices(harness).find(c => c.approval === permissions?.approval && c.filesystem === permissions?.filesystem);
/** Whether these are the choices the conversation shows. A setup may publish nothing else in its name. */
export function sameChoices(choices: SetupChoices | undefined, brain: SetupBrain, permissions?: Partial<CommonPermissions>): boolean {
  return !!choices?.brain && !!choices.access && sameBrain(choices.brain, brain)
    && accessOf(brain.harness, permissions)?.id === choices.access;
}
const sameBrain = (a: SetupBrain, b: SetupBrain) => a.harness === b.harness && a.model === b.model && (a.effort ?? null) === (b.effort ?? null);
/** Called while the Assistant's address is bound to `scope`, under its configuration lock. */
export function bindSetup(scope: string) {
  withRecord((s, open) => {
    if (open.bound) return;
    s.transaction(() => {
      const record = read(s)!;
      // An Assistant that kept its address also keeps its conversation: continue there.
      if (record.scope !== scope) movePeriod(s.db, record.scope, scope);
      save(s, { ...record, scope, bound: true });
    });
  });
}
const view = ({ id: _id, scope: _scope, bound: _bound, answers: _answers, ...rest }: SetupRecord): SetupView =>
  rest;
export function setupView(s: ChatStore, scope: string): SetupView | undefined {
  const record = read(s);
  return record?.scope === scope && !record.ready ? view(record) : undefined;
}

/** Start the conversation, or continue the one that another tab or device already opened. */
export function openFirstSetup(s: ChatStore) {
  return s.transaction(() => {
    const current = read(s);
    if (current && !current.bound) return current.scope;
    // The previous setup belongs to an Assistant that was removed from this computer.
    const scope = 'ap_' + randomUUID();
    save(s, { id: scope, scope });
    setupIntro.forEach((text, i) => s.note(scope, 'assistant', `${scope}:open:${i}`, text));
    return scope;
  });
}

export type SetupAnswer =
  | { action: 'name'; key: string; name: string }
  | { action: 'brain'; key: string; brain: SetupBrain; text: string }
  | { action: 'access'; key: string; access: PermissionMode }
  | { action: 'ready' };

/**
 * Record one answer together with the Assistant's next message, in one transaction. A repeated
 * request returns the current choices and changes nothing, however late it arrives: a newer
 * answer always stands. `closed` refuses new answers once the computer has its configuration.
 */
export function answerSetup(s: ChatStore, scope: string, answer: SetupAnswer, closed = false): SetupView {
  return s.transaction(() => {
    const record = read(s);
    if (record?.scope !== scope) throw Error('not_found');
    if ('key' in answer) {
      const { key, ...said } = answer, hash = digest(said), prior = record.answers?.[key];
      if (prior !== undefined) {
        if (prior !== hash) throw Error('idempotency_conflict');
        return view(record);
      }
      if (record.saved || closed) throw Error('setup_saved');
      record.answers = { ...record.answers, [key]: hash };
    }
    const say = (side: 'owner' | 'assistant', key: string, text: string) => s.note(scope, side, key, text);
    switch (answer.action) {
      case 'name': {
        if (record.name === answer.name) break;
        say('owner', answer.key, answer.name);
        say('assistant', answer.key + ':next', askBrain(answer.name));
        record.name = answer.name;
        break;
      }
      case 'brain': {
        if (!record.name) throw Error('invalid_request');
        const { brain, text, key } = answer;
        const same = record.brain && !record.access && sameBrain(record.brain, brain);
        if (same) break;
        say('owner', key, text);
        say('assistant', key + ':next', askAccess);
        record.brain = brain;
        record.brainText = text;
        delete record.access;
        break;
      }
      case 'access': {
        if (!record.brain) throw Error('invalid_request');
        if (record.access === answer.access) break;
        const choice = permissionChoices(record.brain.harness).find(item => item.id === answer.access);
        if (!choice) throw Error('invalid_request');
        say('owner', answer.key, choice.label);
        record.access = choice.id;
        break;
      }
      case 'ready':
        if (record.ready) break;
        if (!record.bound) throw Error('invalid_request');
        say('assistant', `${record.id}:ready`, readyText);
        record.saved = record.ready = true;
    }
    save(s, record);
    return view(record);
  });
}

/**
 * The host saved these choices. A client that sets up without the conversation may have chosen
 * something else than an answer above. The conversation then says what is really in use.
 */
export function setupSaved(brain: SetupBrain, permissions?: Partial<CommonPermissions>) {
  withRecord((s, open) => {
    if (open.bound) return;
    s.transaction(() => {
      const record = read(s)!;
      if (record.saved) return;
      const say = (key: string, text: string) => s.note(record.scope, 'assistant', `${record.id}:${key}`, text);
      if ((record.brain || record.access) && !sameChoices(record, brain, permissions)) {
        const access = accessOf(brain.harness, permissions);
        record.brain = { harness: brain.harness, model: brain.model, effort: brain.effort ?? null };
        record.brainText = [brain.model, brain.effort].filter(Boolean).join(' · ');
        if (access) record.access = access.id; else delete record.access;
        say('elsewhere', `Setup was finished in another window with these choices: ${[record.brainText, access?.label].filter(Boolean).join(', ')}.`);
      }
      say('saved', savedText);
      save(s, { ...record, saved: true });
    });
  });
}
