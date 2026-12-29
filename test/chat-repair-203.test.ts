import { agentId } from './fixtures/agent-id.mjs';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
import { openChat, digest } from '../src/assistant-chat/store.js';
import { binderKey } from '../src/agent-ours/state.js';
import { repair } from '../scripts/repair-assistant-history.mjs';
let base: string, root: string, before: string, vault: string;
const cid = agentId('Assistant') + '@' + 'a'.repeat(64),
  daemon = randomUUID(),
  inc = randomUUID();
const old = 'ap_' + randomUUID(),
  recent = 'ap_' + randomUUID(),
  first = randomUUID(),
  second = randomUUID();
const config = 'agents/Assistant/.personal-chat.json',
  stamp = 'assistant-chat/assistant-owner.json',
  proof = 'assistant-chat/agents/' + inc + '.json';
const path = (scope: string) =>
  'assistant-chat/intents/' + digest(['personal', 'workspace', scope, cid]) + '.json';
const put = (p: string, v: any) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), JSON.stringify(v));
};
const get = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'));
const card = 'statuses/' + cid + '/st_abc.json';
const current = { scope: recent, cid, since: 2 },
  original = { scope: old, cid, since: 1 };
const state = (instance: string, phase: string) => ({
  version: 1,
  daemon,
  name: 'Assistant',
  cid,
  instance,
  generation: 1,
  lifetime: 'permanent',
  phase,
  action: instance,
});
function setPeriod(instance: string, scope: string) {
  put(stamp, { owner: inc + ':' + instance, scope });
  put(proof, {
    version: 1,
    roleId: 'Assistant',
    cid,
    scope,
    instance,
    incarnation: inc,
    mode: 'personal',
    generation: 1,
  });
  put(vault + '/instance.json', { instance, temporary: false, role: 'Assistant' });
  put(vault + '/state.json', state(instance, 'SERVING'));
}
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'repair-'));
  root = join(base, 'current');
  before = join(base, 'before');
  vault = 'private-ours/' + binderKey(daemon, 'Assistant');
  put('supervisor/members/permanent-Assistant.json', {
    incarnation: inc,
    kind: 'permanent',
    name: 'Assistant',
  });
  put(vault + '/identity-pin.json', { daemon, name: 'Assistant', cid });
  put('assistant-chat-mode.json', { mode: 'on', version: 1 });
  put(config, { ...original, archives: [] });
  setPeriod(first, old);
  const s = openChat(root);
  const a = s.commit(old, { side: 'owner', key: 'one', text: 'a' });
  put(path(old), {
    requests: {
      [a.message_id]: { original: a.message_id, slots: [{ key: 'one', taskId: 'same' }] },
    },
    answers: {},
    edits: {},
  });
  mkdirSync(join(root, 'web'));
  const devices = new DatabaseSync(join(root, 'web/workspace-devices.db'));
  devices.exec(
    "CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);INSERT INTO metadata VALUES('workspaceId','workspace')",
  );
  devices.close();
  s.close();
  cpSync(root, before, { recursive: true });
  put(vault + '/retired-' + first + '/instance.json', get(vault + '/instance.json'));
  put(vault + '/retired-' + first + '/state.json', state(first, 'RELEASED'));
  put(config, { ...current, archives: [original] });
  setPeriod(second, recent);
  const t = openChat(root);
  const b = t.commit(recent, { side: 'owner', key: 'two', text: 'b' });
  const c = t.commit(recent, { side: 'assistant', key: 'three', text: 'c' });
  t.db.prepare('UPDATE entries SET statusId=? WHERE id=?').run('st_abc', c.message_id);
  put(card, {
    status_id: 'st_abc',
    author: { identity_cid: cid },
    personal: { scope: recent, id: c.message_id, seq: c.seq },
  });
  put(path(recent), {
    requests: {
      [b.message_id]: { original: b.message_id, slots: [{ key: 'two', taskId: 'second' }] },
    },
    answers: {},
    edits: {},
  });
  t.close();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
function stop() {
  put(vault + '/state.json', state(second, 'RELEASED'));
}
it.each([
  'prepared',
  'before-commit',
  'commit',
  'intent',
  'card',
  'binding',
  'owner',
  'proof',
  'done',
])('resumes safely after fault at %s', (point) => {
  const { pair } = repair({ root, before });
  expect(get(config).scope).toBe(recent);
  expect(() => repair({ root, before, pair })).toThrow(/offline/);
  stop();
  const t = openChat(root);
  const extra = { side: 'owner' as const, key: 'late', text: 'during preparation' };
  const receipt = t.commit(recent, extra);
  t.close();
  expect(() =>
    repair({
      root,
      before,
      pair,
      fault: (step: string) => {
        if (step === point) throw Error('interrupted');
      },
    }),
  ).toThrow('interrupted');
  repair({ root, before, pair });
  expect(repair({ root, before, pair }).status).toBe('complete');
  expect(get(config)).toMatchObject({ ...original, restoredFrom: recent });
  expect(get(proof).scope).toBe(old);
  expect(get(stamp).scope).toBe(old);
  expect(get(card).personal.scope).toBe(old);
  expect(
    Object.values<any>(get(path(old)).requests)
      .map((i) => i.slots[0].key)
      .sort(),
  ).toEqual(['one', 'two']);
  const s = openChat(root);
  expect(s.commit(old, extra)).toEqual(receipt);
  expect(s.page(old, {}).items.map((x) => x.text)).toEqual(['a', 'b', 'c', 'during preparation']);
  expect(s.page(recent, {}).items).toHaveLength(0);
  s.close();
});
it('refuses another restart or missing evidence after inspection', () => {
  const { pair } = repair({ root, before });
  stop();
  put(vault + '/retired-' + randomUUID() + '/state.json', {});
  expect(() => repair({ root, before, pair })).toThrow();
  expect(get(config).scope).toBe(recent);
});
it('fences the chat during post-commit recovery and reports its proven former scope only after replay', async () => {
  const { pair } = repair({ root, before });
  stop();
  const { chatConfig } = await import('../src/assistant-chat/binding.js');
  const oldHome = process.env.OURS_FLEET_HOME;
  try {
    // Fixture path resolvers expect <home>/.ours-fleet.
    const { symlinkSync } = await import('node:fs');
    symlinkSync(root, join(base, '.ours-fleet'));
    process.env.OURS_FLEET_HOME = base;
    expect(() =>
      repair({
        root,
        before,
        pair,
        fault: (step: string) => {
          if (step === 'owner') throw Error('interrupt');
        },
      }),
    ).toThrow('interrupt');
    expect(() => chatConfig()).toThrow();
    repair({ root, before, pair });
    expect(chatConfig()).toMatchObject({ scope: old, restoredFrom: recent });
  } finally {
    if (oldHome === undefined) delete process.env.OURS_FLEET_HOME;
    else process.env.OURS_FLEET_HOME = oldHome;
  }
});
it('rolls back before writing a recovery marker on a conflicting intent', () => {
  const { pair } = repair({ root, before });
  stop();
  put(path(recent), get(path(old)));
  expect(() => repair({ root, before, pair })).toThrow(/intent collision/);
  expect(get(config).scope).toBe(recent);
});
it('reports a conflicting key in dry-run and never mutates the chat', () => {
  const s = openChat(root);
  s.commit(recent, { side: 'owner', key: 'one', text: 'collision' });
  s.close();
  expect(() => repair({ root, before })).toThrow('request collision');
  expect(get(config).scope).toBe(recent);
});
it('does not trust a changed incarnation, stamp or prior release', () => {
  const p = 'supervisor/members/permanent-Assistant.json',
    value = get(p);
  put(p, { ...value, incarnation: randomUUID() });
  expect(() => repair({ root, before })).toThrow();
  put(p, value);
  const owner = get(stamp);
  put(stamp, { ...owner, scope: old });
  expect(() => repair({ root, before })).toThrow();
  put(stamp, owner);
  put(vault + '/retired-' + first + '/state.json', {
    ...state(first, 'RELEASED'),
    action: randomUUID(),
  });
  expect(() => repair({ root, before })).toThrow();
});
