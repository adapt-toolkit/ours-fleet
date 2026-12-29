/** The Feed lesson the Assistant's skill describes, run through the real status store and personal chat. */
import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { packagedPresetRoot } from '../src/preset-bootstrap.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding, type ManagedRuntime } from '../src/assistant-chat/binding.js';
import { answerPrompt, findStatus, markStatusSeen, publishStatus, recordAnswer } from '../src/statuses/status-store.js';
import { listFeed } from '../src/statuses/status-feed.js';

const cid = agentId('Assistant') + '@' + 'a'.repeat(64);
let home: string, runtime: ManagedRuntime;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lesson-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  const dir = agentDir('Assistant');
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  runtime = { role: 'Assistant', dir, cid, generation: 1, capability: 'c', task: false };
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify(runtime));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

const skill = readFileSync(join(packagedPresetRoot(), 'fleet-skills', 'ours-onboarding-tour', 'SKILL.md'), 'utf8');
const field = (name: string) => new RegExp(`- ${name}: \`([^\`]+)\``).exec(skill)![1];
const options = [...skill.matchAll(/`(works|more)` "([^"]+)"/g)].map(([, id, label]) => ({ id, label }));
const lesson = (id: string, text: { title: string; body: string } = { title: field('title'), body: field('body') }) =>
  ({ kind: 'question', ...text, request_key: `lesson:${id}`, interaction: { mode: 'single', options } });
const author = () => { activateChat(runtime); return { identityCid: cid, role: 'Assistant', personal: verifiedChatBinding(runtime)! }; };
const waiting = () => listFeed({ kind: 'global' }, { eligible: true }).items.map(item => item.status_id);

it('publishes one real card that stays in the Feed after it was read in the chat, and continues from the answer', () => {
  const who = author();
  const { status } = publishStatus(who, lesson('feed-1'));
  // The first reply was lost: the same lesson returns the same card.
  expect(publishStatus(who, lesson('feed-1'))).toMatchObject({ replayed: true, status: { status_id: status.status_id } });
  const s = openChat(stateRoot());
  try { expect(s.page(who.personal.scope, {}).items.filter(row => row.statusId)).toHaveLength(1); } finally { s.close(); }
  markStatusSeen(status.status_id, 1);
  expect(waiting()).toEqual([status.status_id]);

  const { status: answered } = recordAnswer(status.status_id, { expectedRevision: 1, submissionId: 'submission-1', selection: ['more'] });
  expect(answerPrompt(answered, answered.answer!)).toContain('Tell me more');
  expect(waiting()).toEqual([]);
});

it('gives the full lesson again on a new request, also in another language', () => {
  const who = author();
  const first = publishStatus(who, lesson('feed-1')).status;
  recordAnswer(first.status_id, { expectedRevision: 1, submissionId: 'submission-1', selection: ['works'] });
  const again = publishStatus(who, lesson('feed-2')).status;
  const german = publishStatus(who, lesson('feed-3', { title: 'So sieht eine Frage aus', body: 'Wähle eine Antwort.' })).status;
  expect(new Set([first.status_id, again.status_id, german.status_id]).size).toBe(3);
  expect(waiting()).toEqual([again.status_id, german.status_id]);
  expect(findStatus(again.status_id)).toMatchObject({ title: first.title, body: first.body, state: 'active' });
});

it('would leave an empty Feed with an ordinary update, which the skill therefore rules out', () => {
  const update = publishStatus(author(), { kind: 'update', title: 'Hello', body: 'Text', request_key: 'u' }).status;
  markStatusSeen(update.status_id, 1);
  expect(waiting()).toEqual([]);
  expect(skill).toContain('Never use kind `update` for this practice');
});
