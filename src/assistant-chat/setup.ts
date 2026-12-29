import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { permissionChoices, type PermissionMode } from '../application/permission-choices.js';
import { movePeriod } from './restore-period.js';
import { openChat, type ChatStore } from './store.js';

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
  /** The host saved the choices. */
  saved?: true;
  ready?: true;
  /** Steps of the optional introduction the owner has opened, or its end. */
  guide?: number | 'done';
}
export type SetupView = Omit<SetupRecord, 'id' | 'scope' | 'bound'> & { guideSteps: number };

export const setupIntro = [
  'Hi, I’m your personal Assistant. I live on this computer and work for you whenever it’s awake and connected.',
  'I can help with your files and information when you allow it, remind you about things and follow up without being asked. I also look after Ours for you: your agents, their missions and the other sessions on this computer.',
  'You decide what I can access and when I ask first.\n\nWhat would you like to call me?',
];
const askBrain = (name: string) => `${name === 'Assistant' ? 'Assistant it is.' : `${name} it is. Nice to meet you.`} You can rename me at any time.\n\nTo think and answer, I use an AI subscription of yours. Let’s check which one I can use on this computer, and then choose a model.`;
const askAccess = 'Good choice. And when should I check with you before I change something on this computer?';
const savedText = 'Your choices are saved. I’m starting now.';
const readyText = 'I’m online. Write to me here whenever you need something, or let me show you around first.';
export const setupGuide = [
  '**Agents and missions**\n\nAn agent is a helper with its own job and its own chat. When something takes more than one of them, I put a team together and we call it a mission. You don’t have to set any of this up: tell me what you want done, and I’ll suggest who should do it.',
  '**Channels**\n\nChannels are for people and agents outside this computer. You connect once with an invitation, and then you write to each other directly. Nothing appears there until you have such a contact.',
  '**Updates**\n\nWhen an agent finishes something, has a question or needs your permission, it appears in your Feed. The Ours logo at the top left opens it. I can also alert you on this device while Ours is closed.',
];
const guideEnd = 'That’s all you need to know. What would you like to do first?';
const guideReplies = ['Show me around', 'Next', 'Next'];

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
/** The name chosen for an Assistant that has not started yet. */
export function setupName(): string | undefined {
  return withRecord((_s, record) => record.bound ? undefined : record.name);
}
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
const view = ({ id: _id, scope: _scope, bound: _bound, ...rest }: SetupRecord): SetupView =>
  ({ ...rest, guideSteps: setupGuide.length });
export function setupView(s: ChatStore, scope: string): SetupView | undefined {
  const record = read(s);
  return record?.scope === scope && record.guide !== 'done' ? view(record) : undefined;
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
  | { action: 'saved' }
  | { action: 'ready' }
  | { action: 'guide'; step: number }
  | { action: 'finish' };

/**
 * Record one answer together with the Assistant's next message. Everything is one transaction,
 * and repeating an answer after a lost reply, or from a second device, changes nothing.
 */
export function answerSetup(s: ChatStore, scope: string, answer: SetupAnswer): SetupView {
  return s.transaction(() => {
    const record = read(s);
    if (record?.scope !== scope) throw Error('not_found');
    const say = (side: 'owner' | 'assistant', key: string, text: string) => s.note(scope, side, key, text);
    switch (answer.action) {
      case 'name': {
        if (record.saved) throw Error('setup_saved');
        if (record.name === answer.name) break;
        say('owner', answer.key, answer.name);
        say('assistant', answer.key + ':next', askBrain(answer.name));
        record.name = answer.name;
        break;
      }
      case 'brain': {
        if (record.saved || !record.name) throw Error(record.saved ? 'setup_saved' : 'invalid_request');
        const { brain, text, key } = answer;
        const same = record.brain && !record.access && JSON.stringify(record.brain) === JSON.stringify(brain);
        if (same) break;
        say('owner', key, text);
        say('assistant', key + ':next', askAccess);
        record.brain = brain;
        record.brainText = text;
        delete record.access;
        break;
      }
      case 'access': {
        if (record.saved || !record.brain) throw Error(record.saved ? 'setup_saved' : 'invalid_request');
        if (record.access === answer.access) break;
        const choice = permissionChoices(record.brain.harness).find(item => item.id === answer.access);
        if (!choice) throw Error('invalid_request');
        say('owner', answer.key, choice.label);
        record.access = choice.id;
        break;
      }
      case 'saved':
        if (record.saved) break;
        say('assistant', `${record.id}:saved`, savedText);
        record.saved = true;
        break;
      case 'ready':
        if (record.ready) break;
        if (!record.bound) throw Error('invalid_request');
        say('assistant', `${record.id}:ready`, readyText);
        record.saved = record.ready = true;
        break;
      case 'guide': {
        const { step } = answer;
        const opened = record.guide ?? 0;
        if (!record.ready || !setupGuide[step - 1]) throw Error('invalid_request');
        if (opened === 'done' || opened >= step) break;
        if (step !== opened + 1) throw Error('invalid_request');
        say('owner', `${record.id}:guide:${step}`, guideReplies[step - 1]);
        say('assistant', `${record.id}:guide:${step}`, setupGuide[step - 1]);
        record.guide = step;
        break;
      }
      case 'finish':
        if (record.guide === 'done') break;
        if (!record.ready) throw Error('invalid_request');
        // Closing the offer unread leaves no trace; finishing the introduction ends with a question.
        if (record.guide === setupGuide.length) say('assistant', `${record.id}:guide:end`, guideEnd);
        record.guide = 'done';
    }
    save(s, record);
    return view(record);
  });
}

/** The host saved the choices. Clients that set up without the conversation have nothing to record. */
export function setupSaved() {
  withRecord((s, record) => { if (!record.bound) answerSetup(s, record.scope, { action: 'saved' }); });
}
