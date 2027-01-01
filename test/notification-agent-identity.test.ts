import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordAgentRename } from '../src/agent-renames.js';
import { FleetNotificationProducer } from '../src/notifications/fleet-producer.js';
import { cleanupDir, retireNotificationTarget } from '../src/notifications/target-cleanup.js';
import { agentDir, agentsRoot, tmpRoot } from '../src/paths.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { memberKey, registerMember, unregisterMember } from '../src/supervisor/catalog.js';

// Notification state belongs to one agent, by its unique catalog ID. Names and directories are reused: an agent
// deleted and created again must neither inherit nor disturb the earlier one's checkpoint and queued sends.
const config = { origin: 'http://127.0.0.1:1', token: 'x'.repeat(40) };
const NAME = 'Worker';
let home: string, previous: string | undefined, state: string, sent: string[], up: boolean, warnings: string[];
const cleanup: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME; home = mkdtempSync(join(tmpdir(), 'notification-identity-')); process.env.OURS_FLEET_HOME = home;
  state = join(home, 'outboxes'); sent = []; warnings = []; up = true;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (!up) return new Response('', { status: 503 });
    sent.push(JSON.parse(String(init.body)).eventId); return new Response('{}');
  });
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers(); vi.unstubAllGlobals();
  if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
  rmSync(home, { recursive: true, force: true });
});
const dirOf = (name = NAME) => agentDir(name, true);
const register = async (name = NAME) => (await registerMember({ name, kind: 'temporary', dir: dirOf(name) })).member.incarnation;
async function remove(name = NAME) {
  await unregisterMember(memberKey(name, 'temporary')); rmSync(dirOf(name), { recursive: true, force: true });
}
/** The agent's own ledger writer; `turn` records one Owner turn and returns its notification's event ID. */
function ledger(generation: string, name = NAME, segmentBytes?: number) {
  const store = new ConversationEventStore(join(dirOf(name), '.conversation'), { roleId: name, segmentBytes });
  cleanup.push(() => store.close());
  return { store, turn(promptId: string) {
    store.append({ kind: 'prompt.admitted', promptId, source: 'owner_admin_console', sessionGeneration: generation, payload: { queuedBehind: 0 } });
    return `${name}:${generation}:${store.append({ kind: 'turn.completed', promptId, sessionGeneration: generation, payload: { outcome: 'completed' } }).seq}`;
  } };
}
const start = (roots = [tmpRoot()]) => {
  const producer = new FleetNotificationProducer(roots, state, config, line => warnings.push(line));
  cleanup.push(() => producer.close()); return producer;
};
const settle = async (producer: FleetNotificationProducer) => {
  for (let n = 0; n < 6; n++) { producer.poll(); await new Promise(resolve => setTimeout(resolve, 10)); await producer.drain(); }
};
const segment = (n = 1, name = NAME) => join(dirOf(name), '.conversation', `events-${String(n).padStart(6, '0')}.jsonl`);
const nameKeyed = (roleDir = dirOf()) => join(state, createHash('sha256').update(roleDir).digest('hex') + '.json');
const saved = (id: string) => JSON.parse(readFileSync(join(state, id + '.json'), 'utf8'));
/** State exactly as an earlier release stored it: named after the directory. */
function earlierRelease(checkpoint: object, entries: unknown[] = [], writtenAt = new Date()) {
  mkdirSync(state, { recursive: true });
  writeFileSync(nameKeyed(), JSON.stringify({ entries, checkpoint }));
  utimesSync(nameKeyed(), writtenAt, writtenAt);
}

it.each(['inside a record', 'past the end', 'in a missing segment', 'on a record boundary'])(
  'a deleted agent\'s checkpoint %s does not stick to the new agent of the same name, and no backlog is sent', async where => {
    const id = await register(), { turn } = ledger(randomUUID(), NAME, 4096);
    for (let n = 0; n < 40; n++) turn('old-' + n);
    expect(existsSync(segment(2))).toBe(true);
    const first = readFileSync(segment()), boundary = first.indexOf(10) + 1;
    const [name, offset] = where === 'inside a record' ? ['events-000001.jsonl', boundary + 20] : where === 'past the end' ? ['events-000001.jsonl', first.length + 1]
      : where === 'in a missing segment' ? ['events-000099.jsonl', 0] : ['events-000001.jsonl', boundary];
    earlierRelease({ segment: name, offset, prompts: [] }, [{ id: `${NAME}:deleted:2`, value: {}, targetVersion: 1 }], new Date(Date.now() - 3_600_000));
    const producer = start(); await settle(producer);
    // Neither the deleted agent's queued send nor the new agent's past turns are announced.
    expect(sent).toEqual([]);
    expect(saved(id).entries).toEqual([]);
    const next = turn('new'); await settle(producer);
    expect(sent).toEqual([next]);
    expect(existsSync(nameKeyed())).toBe(false);
    expect(JSON.parse(readFileSync(nameKeyed() + '.stale', 'utf8')).entries).toHaveLength(1);
    expect(warnings.filter(line => line.includes('admission pending'))).toEqual([]);
  });

it('an upgrade carries the agent\'s checkpoint and queued sends over to its ID: nothing repeated, nothing lost', async () => {
  const id = await register(), { turn } = ledger('g');
  turn('announced'); const queued = turn('queued'), offset = statSync(segment()).size, unread = turn('unread');
  earlierRelease({ segment: 'events-000001.jsonl', offset, prompts: [] },
    [{ id: queued, value: { anchor: { kind: 'fleet-message', messageId: 'queued' } }, targetVersion: 1 }]);
  up = false; const producer = start(); await settle(producer);
  expect(saved(id).entries.map((entry: any) => entry.id)).toEqual([queued, unread]);
  expect(existsSync(nameKeyed())).toBe(false);
  await producer.close(); up = true;
  const restarted = start(); await settle(restarted);
  expect(sent).toEqual([queued, unread]);
  await restarted.close(); await settle(start());
  expect(sent).toEqual([queued, unread]);
});

it('an interrupted move keeps the ID\'s state, and an unsupported earlier state is left unchanged', async () => {
  const id = await register(), { turn } = ledger('g');
  turn('one'); const offset = statSync(segment()).size;
  earlierRelease({ segment: 'events-000001.jsonl', offset: 0, prompts: [] });
  writeFileSync(join(state, id + '.json'), JSON.stringify({ entries: [], checkpoint: { segment: 'events-000001.jsonl', offset, prompts: [] } }));
  const producer = start(); await settle(producer);
  expect(sent).toEqual([]); expect(existsSync(nameKeyed())).toBe(false);
  await producer.close(); rmSync(join(state, id + '.json'));
  writeFileSync(nameKeyed(), '{"queue":[]}');
  const refused = start(); await settle(refused);
  expect(readFileSync(nameKeyed(), 'utf8')).toBe('{"queue":[]}'); expect(existsSync(join(state, id + '.json'))).toBe(false);
  expect(warnings.at(-1)).toMatch(/admission pending for tmp\/Worker: Unsupported notification outbox state/);
});

it('a recreated agent gets its own state at once; the deleted agent\'s queued send never opens the new agent\'s chat', async () => {
  const before = await register(), old = ledger('before'); up = false;
  const producer = start(); const lost = old.turn('p'); await settle(producer);
  expect(saved(before).entries.map((entry: any) => entry.id)).toEqual([lost]);
  old.store.close(); await remove();
  const after = await register(); expect(after).not.toBe(before);
  // Created while Fleet runs: its turns are all news, from the first one.
  const now = ledger('after'), first = now.turn('p'); up = true; await settle(producer);
  expect(sent).toEqual([first]);
  expect(saved(before).entries).toEqual([]);
  expect(saved(after).checkpoint.offset).toBe(statSync(segment()).size);
});

it('the ID and its state survive re-registration and a restart', async () => {
  const id = await register(), { turn } = ledger('g'), producer = start();
  const one = turn('one'); await settle(producer); await producer.close();
  expect(await register()).toBe(id);
  const two = turn('two'); await settle(start());
  expect(sent).toEqual([one, two]); expect(readdirSync(state)).toEqual([id + '.json']);
});

it('a directory that belongs to no agent is not read; a manually launched temporary agent is known by its launch ID', async () => {
  const { turn } = ledger('g'), producer = start(); turn('orphan'); await settle(producer);
  expect(existsSync(state)).toBe(false);
  await producer.close();
  const launchId = randomUUID(), record = (kind: string) => writeFileSync(join(dirOf(), '.temp-supervisor.json'),
    JSON.stringify({ version: 1, role: NAME, launchId, createdAt: new Date().toISOString(), phase: 'active', kind }));
  // A registered agent whose record is gone was removed; its launch ID does not bring it back.
  record('fleet-managed'); const gone = start(); await settle(gone); expect(existsSync(state)).toBe(false); await gone.close();
  record('detached'); const manual = start(); await settle(manual);
  const next = turn('next'); await settle(manual);
  expect(sent).toEqual([next]); expect(readdirSync(state)).toEqual([launchId + '.json']);
});

it.each(['permanent', 'temporary'] as const)('a deleted agent\'s queued send never opens the chat of a %s agent that took its name, also on a retry', async kind => {
  const id = await register(), old = ledger('before'); up = false;
  const producer = start(); const pending = old.turn('old'); await settle(producer);
  expect(saved(id).entries.map((entry: any) => entry.id)).toEqual([pending]);
  old.store.close(); await remove();
  await registerMember({ name: NAME, kind, dir: agentDir(NAME, kind === 'temporary') });
  up = true; await producer.drain();
  expect(sent).toEqual([]); expect(saved(id).entries).toEqual([]);
});

it.each(['unregistered', 'with an unreadable record'])('a directory of the same name %s holds the earlier agent\'s send until its owner is known', async how => {
  const id = await register(), old = ledger('before'); up = false;
  const producer = start(); const pending = old.turn('old'); await settle(producer);
  old.store.close(); await remove(); mkdirSync(dirOf(), { recursive: true });
  const record = join(home, '.ours-fleet', 'supervisor', 'members', memberKey(NAME, 'temporary') + '.json');
  if (how !== 'unregistered') writeFileSync(record, '{');
  up = true; const lines = warnings.length; await producer.drain(); await producer.drain();
  // Neither sent into an unknown agent's chat nor lost, and waiting is not reported as a failure every time.
  expect(sent).toEqual([]); expect(saved(id).entries.map((entry: any) => entry.id)).toEqual([pending]);
  expect(warnings.slice(lines).filter(line => line.includes('delivery pending'))).toEqual([]);
  if (how === 'unregistered') { rmSync(dirOf(), { recursive: true }); await producer.drain(); expect(sent).toEqual([pending]); }
  else { rmSync(record); await register(); await producer.drain(); expect(sent).toEqual([]); expect(saved(id).entries).toEqual([]); }
});

it('the last completion of an agent that was archived is still delivered while nobody else has its name', async () => {
  await register(); const old = ledger('before'); up = false;
  const producer = start(); const last = old.turn('last'); await settle(producer);
  old.store.close(); await remove(); up = true; await producer.drain();
  expect(sent).toEqual([last]);
});

it('an upgrade separates a deleted agent\'s queued sends from the current agent\'s in the same file', async () => {
  const id = await register(), { turn } = ledger('after', NAME, 4096);
  const first = turn('first'); for (let n = 0; n < 30; n++) turn('more-' + n);
  const last = turn('last'), segments = readdirSync(join(dirOf(), '.conversation')).filter(name => name.startsWith('events-')).sort();
  expect(segments.length).toBeGreaterThan(1);
  earlierRelease({ segment: segments.at(-1), offset: statSync(segment(segments.length)).size, prompts: [] },
    [first, `${NAME}:prior:2`, last].map(event => ({ id: event, value: { anchor: { kind: 'fleet-message', messageId: 'm' } }, targetVersion: 1 })));
  const producer = start(); await settle(producer);
  expect(sent).toEqual([first, last]); expect(saved(id).entries).toEqual([]);
  expect(JSON.parse(readFileSync(nameKeyed() + '.stale', 'utf8')).entries).toHaveLength(3);
});

it('a directory without an agent at startup keeps its boundary only for its own ledger', async () => {
  // Another agent's ledger replaces it: the new agent's first turn is news.
  const old = ledger('prior'); old.turn('much-longer-than-the-next-one'); const producer = start();
  old.store.close(); rmSync(dirOf(), { recursive: true, force: true });
  await register(); const now = ledger('now'), first = now.turn('new'); await settle(producer);
  expect(sent).toEqual([first]);
  // The same ledger gets its agent registered later: its history stays history.
  const late = ledger('late', 'Late'); late.turn('history'); const second = start(); await settle(second);
  await register('Late'); const news = late.turn('news'); await settle(second);
  expect(sent.filter(event => event.startsWith('Late'))).toEqual([news]);
});

it('removal retires exactly the removed agent\'s state, even when its name is already used again', async () => {
  up = false;
  const before = await register(), old = ledger('before'), producer = start(); old.turn('p'); await settle(producer);
  await producer.close(); old.store.close(); await remove();
  const after = await register(), now = ledger('after'), pending = now.turn('p');
  await retireNotificationTarget({ kind: 'agent', agentId: NAME }, config, undefined, before);
  const next = start(); now.turn('q'); await settle(next);
  await vi.waitFor(() => expect(readdirSync(cleanupDir())).toEqual([]));
  expect(saved(before).entries).toEqual([]);
  expect(saved(after).entries).toHaveLength(1);
  expect(pending).toContain('after');
});

it('a failing ledger is retried ever more slowly, logged once with its role and cause, and resumes without losing events', async () => {
  vi.useFakeTimers({ now: Date.now() });
  await register(); await register('Healthy');
  const bad = ledger('g'), good = ledger('h', 'Healthy'), producer = start();
  const first = bad.turn('first'); await vi.advanceTimersByTimeAsync(50);
  expect(sent).toEqual([first]);
  const intact = readFileSync(segment());
  appendFileSync(segment(), '{"private words": broken}\n');
  const identify = vi.spyOn(producer as any, 'scanRole');
  producer.poll(); await vi.advanceTimersByTimeAsync(50);
  const attempts = () => identify.mock.calls.filter(([dir]) => dir === dirOf()).length;
  await vi.advanceTimersByTimeAsync(60_000);
  // 1, 2, 4, 8, 16, 32 s apart instead of every second.
  expect(attempts()).toBeGreaterThanOrEqual(6); expect(attempts()).toBeLessThanOrEqual(8);
  const before = attempts(); await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(attempts() - before).toBeGreaterThanOrEqual(28); expect(attempts() - before).toBeLessThanOrEqual(31);
  const pending = () => warnings.filter(line => line.includes('admission pending'));
  expect(pending()).toHaveLength(1);
  expect(pending()[0]).toContain(`tmp/${NAME}: invalid record in events-000001.jsonl at byte ${intact.length}`);
  expect(warnings.join()).not.toContain('private words');
  // Another agent is not held back.
  const other = good.turn('other'); producer.poll(); await vi.advanceTimersByTimeAsync(50);
  expect(sent).toEqual([first, other]);
  // Repaired without any further change to the ledger: picked up within the longest delay.
  writeFileSync(segment(), Buffer.concat([intact, Buffer.from([
    { kind: 'prompt.admitted', seq: 3, source: 'owner_admin_console' }, { kind: 'turn.completed', seq: 4 },
  ].map(event => JSON.stringify({ schemaVersion: 1, roleId: NAME, sessionGeneration: 'g', promptId: 'late', at: new Date().toISOString(), payload: {}, ...event }) + '\n').join(''))]));
  await vi.advanceTimersByTimeAsync(60_100);
  expect(sent).toEqual([first, other, `${NAME}:g:4`]);
  // After a success the next failure starts again from the short delay.
  const recovered = attempts(); appendFileSync(segment(), 'broken\n'); producer.poll(); await vi.advanceTimersByTimeAsync(1_100);
  expect(attempts() - recovered).toBeGreaterThanOrEqual(2);
});

it('a renamed agent keeps its state; records under an unrelated name hold the checkpoint', async () => {
  // The supported rename (migrate-assistant) concerns a permanent agent, whose ledger never notifies by itself.
  const dir = agentDir('Assistant'), file = join(dir, '.conversation', 'events-000001.jsonl');
  const event = (roleId: string, seq: number, kind: string) => JSON.stringify({ schemaVersion: 1, roleId, seq, kind, source: 'owner_admin_console', sessionGeneration: 'g', promptId: 'p' + (seq >> 1), at: new Date().toISOString() }) + '\n';
  mkdirSync(join(dir, '.conversation'), { recursive: true });
  const { incarnation: id } = (await registerMember({ name: 'Assistant', kind: 'permanent', dir })).member;
  const read = event('FleetCoordinator', 1, 'turn.completed');
  writeFileSync(file, read + event('FleetCoordinator', 2, 'prompt.admitted') + event('FleetCoordinator', 3, 'turn.completed'));
  const frozen = { eventId: 'FleetCoordinator:g:1', title: 'FleetCoordinator: agent completed', body: 'x', target: { kind: 'agent', agentId: 'FleetCoordinator' } };
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, id + '.json'), JSON.stringify({ checkpoint: { segment: 'events-000001.jsonl', offset: Buffer.byteLength(read), prompts: [] },
    entries: [{ id: frozen.eventId, value: {}, targetVersion: 1, payload: frozen }] }));
  const unrelated = start([agentsRoot()]); await settle(unrelated);
  expect(saved(id).checkpoint.offset).toBe(Buffer.byteLength(read));
  expect(warnings.at(-1)).toMatch(/agents\/Assistant: unsupported or foreign record/);
  await unrelated.close(); recordAgentRename('FleetCoordinator', 'Assistant');
  await settle(start([agentsRoot()]));
  expect(saved(id)).toMatchObject({ checkpoint: { offset: statSync(file).size }, entries: [] });
  // A send frozen under the old name is dropped at the privacy check, never delivered.
  expect(sent).toEqual([]);
});
