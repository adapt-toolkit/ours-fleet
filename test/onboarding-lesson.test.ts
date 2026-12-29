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
import { answerPrompt, markPersonalCardsSeen, markStatusesSeen, recordAnswer } from '../src/statuses/status-store.js';
import { registerStatusTools } from '../src/statuses/status-tools.js';
import { listFeed } from '../src/statuses/status-feed.js';

const cid = agentId('Assistant') + '@' + 'a'.repeat(64);
let home: string, runtime: ManagedRuntime;
/** Another permanent agent with its own personal chat. */
function writer() {
  const dir = agentDir('Writer'), own = agentId('Writer') + '@' + 'a'.repeat(64);
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  const run = { role: 'Writer', dir, cid: own, generation: 1, capability: 'w', task: false };
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify(run));
  return { identityCid: own, role: 'Writer', personal: { cid: own, scope: 'ap_writer', since: 0, generation: 1, runtime: run, agentFence: (work: () => unknown) => work() } as any };
}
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
const card = (kind: 'update' | 'question') => {
  const part = skill.slice(skill.indexOf(`kind \`${kind}\``));
  const field = (name: string) => new RegExp(`- ${name}: \`([^\`]+)\``).exec(part)![1];
  return { kind, title: field('title'), body: field('body') };
};
const options = [...skill.matchAll(/`(works|more)` "([^"]+)"/g)].map(([, id, label]) => ({ id, label }));
type Text = { title: string; body: string };
const update = (id: string, text?: Text) => ({ ...card('update'), ...text, request_key: `lesson:${id}:update` });
const question = (id: string, text?: Text) =>
  ({ ...card('question'), ...text, request_key: `lesson:${id}:question`, interaction: { mode: 'single', options } });
const author = () => {
  activateChat(runtime);
  // The Owner may call it anything: its role stays the same.
  return { identityCid: cid, role: 'Assistant', displayName: 'Nova', personal: verifiedChatBinding(runtime)! };
};
const waiting = () => listFeed({ kind: 'global' }, { eligible: true }).items.map(item => item.status_id);
/** The Assistant's own tools, as its session calls them. */
async function call(who: ReturnType<typeof author>, name: string, args: object) {
  const tools: Record<string, (args: object, extra: object) => Promise<any>> = {};
  registerStatusTools({ registerTool: (id: string, _config: object, run: any) => { tools[id] = run; } } as any,
    () => ({ ...who, attachment: async () => { throw Error('none'); } }), async () => () => {}, { personal: true });
  const { isError, structuredContent } = await tools[name](args, {});
  expect(isError).toBe(false);
  return structuredContent;
}
const publish = async (who: ReturnType<typeof author>, input: object) => (await call(who, 'fleet_status_publish', input)).status;
const read = async (who: ReturnType<typeof author>, id: string) => (await call(who, 'fleet_status_get', { status_id: id })).status;
/** The owner has the chat open, so everything in it is marked as read. */
function readChat({ personal: { scope } }: ReturnType<typeof author>) {
  const s = openChat(stateRoot());
  try {
    s.seen(scope, s.page(scope, {}).items.map(row => row.id), undefined, ids => markPersonalCardsSeen(cid, scope, ids));
    expect(s.summary(scope).unread).toBe(0);
  } finally { s.close(); }
}
const openFeed = () => markStatusesSeen(listFeed({ kind: 'global' }, { eligible: true }).items.map(({ status_id, revision }) => ({ status_id, revision })));

it('teaches with an update that waits in the Feed, then with a question, and continues from the answer', async () => {
  const who = author();
  expect(options).toHaveLength(2);
  const first = await publish(who, update('feed-20261229T112400Z'));
  readChat(who);
  expect(waiting()).toEqual([first.status_id]);
  expect(await read(who, first.status_id)).toMatchObject({ state: 'active', seen: false });
  // Only opening it in the Feed counts, and the Assistant can tell.
  openFeed();
  expect((await read(who, first.status_id)).seen).toBe(true);
  expect(waiting()).toEqual([]);

  const second = await publish(who, question('feed-1'));
  expect(second.status_id).not.toBe(first.status_id);
  readChat(who);
  openFeed();
  expect(waiting()).toEqual([second.status_id]);
  const { status: answered } = recordAnswer(second.status_id, { expectedRevision: 1, submissionId: 'submission-1', selection: ['more'] });
  expect(answerPrompt(answered, answered.answer!)).toContain('Tell me more');
  expect(waiting()).toEqual([]);
});

it('repeats an interrupted step without a second card', async () => {
  const who = author();
  const cards: string[] = [];
  for (const input of [update('feed-1'), question('feed-1')]) {
    const { status_id } = await publish(who, input);
    readChat(who);
    expect(await call(who, 'fleet_status_publish', input)).toMatchObject({ replayed: true, status: { status_id } });
    cards.push(status_id);
  }
  expect(waiting()).toEqual(cards);
  const s = openChat(stateRoot());
  try { expect(s.page(who.personal.scope, {}).items.filter(row => row.statusId)).toHaveLength(2); } finally { s.close(); }
});

it('gives both steps again on a new request, also in another language', async () => {
  const who = author();
  const run = async (id: string, texts?: [Text, Text]) => {
    const one = await publish(who, update(id, texts?.[0]));
    readChat(who);
    expect(waiting()).toEqual([one.status_id]);
    openFeed();
    const two = await publish(who, question(id, texts?.[1]));
    expect(waiting()).toEqual([two.status_id]);
    recordAnswer(two.status_id, { expectedRevision: 1, submissionId: 'submission-' + id, selection: ['works'] });
    expect(waiting()).toEqual([]);
    return [one.status_id, two.status_id];
  };
  const all = [await run('feed-1'), await run('feed-2'),
    await run('feed-3', [{ title: 'Hier melden sich deine Agenten', body: 'Das ist der Feed.' }, { title: 'So sieht eine Frage aus', body: 'Wähle eine Antwort.' }])].flat();
  expect(new Set(all).size).toBe(6);
});

it('leaves every other update as it was: reading it in the chat is enough', async () => {
  const who = author();
  for (const request_key of ['u', 'lesson:notes', 'lesson::update', 'lesson:feed-1:updated', 'my-lesson:feed-1:update']) {
    const { status_id } = await publish(who, { kind: 'update', title: 'Hello', body: 'Text', request_key });
    readChat(who);
    expect(await read(who, status_id)).not.toHaveProperty('seen');
  }
  expect(waiting()).toEqual([]);
});

it('keeps the exception to the Assistant itself: the same key changes nothing for others', async () => {
  const other = writer(), { status_id } = await publish(other, update('feed-1'));
  expect(waiting()).toEqual([status_id]);
  markPersonalCardsSeen(other.identityCid, other.personal.scope, [status_id]);
  expect(waiting()).toEqual([]);
  expect(await read(other, status_id)).not.toHaveProperty('seen');
  // A session or mission author has no personal chat, whatever it is called.
  const native = { identityCid: agentId('Native') + '@' + 'a'.repeat(64), role: 'Assistant' } as any;
  const card = await publish(native, update('feed-1'));
  expect(card).not.toHaveProperty('seen');
  expect(await read(native, card.status_id)).not.toHaveProperty('seen');
});
