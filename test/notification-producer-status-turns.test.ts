import { agentId } from './fixtures/agent-id.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { StatusNotificationProducer } from '../src/notifications/status-producer.js';
import { FleetNotificationProducer } from '../src/notifications/fleet-producer.js';
import { fixtureInstance } from './fixtures/agent-instance.js';
import { answerCommandId, publishStatus } from '../src/statuses/status-store.js';

const CID = agentId('Dev') + '@' + 'd'.repeat(64);
const cleanup: Array<() => Promise<void>> = [];
let previous: string | undefined;
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
});

it('a turn that asked the Owner and the delivery of the Owner\'s answer raise no separate "agent completed" row', async () => {
  mkdirSync('.test-artifacts', { recursive: true });
  const dir = mkdtempSync(join('.test-artifacts', 'status-turns-'));
  previous = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = join(dir, 'home');
  const accepted: any[] = [];
  const server = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; accepted.push(JSON.parse(raw)); res.end('{}'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); });
  const root = join(dir, 'agents'); mkdirSync(join(root, 'dev', '.ours-bridge'), { recursive: true });
  writeFileSync(join(root, 'dev', '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
  const config = { origin: `http://127.0.0.1:${(server.address() as any).port}`, token: 't'.repeat(40) };
  const producer = new FleetNotificationProducer([root], join(dir, 'outboxes'), config, undefined, fixtureInstance);
  cleanup.push(() => producer.close());
  const store = new ConversationEventStore(join(root, 'dev', '.conversation'), { roleId: 'dev' }); cleanup.push(async () => store.close());
  const turn = (promptId: string, commandId?: string, during?: () => void) => {
    store.append({ kind: 'prompt.admitted', promptId, ...(commandId ? { commandId } : {}), source: 'owner_admin_console', sessionGeneration: 'g', payload: {} } as any);
    during?.();
    return store.append({ kind: 'turn.completed', promptId, sessionGeneration: 'g', payload: { outcome: 'completed' } });
  };
  const started = (promptId: string) => store.append({ kind: 'prompt.started', promptId, sessionGeneration: 'g', payload: {} } as any);
  turn('asks', undefined, () => { started('asks'); publishStatus({ identityCid: CID, role: 'dev' }, { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }); });
  turn('answer', answerCommandId('st_x', 'sub-0001'));
  store.append({ kind: 'prompt.admitted', promptId: 'feed-only', feedReply: { statusId: 'st_x' },
    commandId: 'opaque-feed-command', source: 'owner_admin_console', sessionGeneration: 'g', payload: {} } as any);
  const followup = publishStatus({ identityCid: CID, role: 'dev' }, { kind: 'alert', title: 'Independent follow-up', body: 'Owner attention' }).status;
  store.append({ kind: 'turn.completed', promptId: 'feed-only', sessionGeneration: 'g', payload: { outcome: 'completed' } });
  const plain = turn('plain');
  // Queued behind another turn that asked: the question is not this turn's, which started later.
  store.append({ kind: 'prompt.admitted', promptId: 'queued', source: 'owner_admin_console', sessionGeneration: 'g', payload: {} } as any);
  await new Promise(r => setTimeout(r, 5));
  publishStatus({ identityCid: CID, role: 'dev' }, { kind: 'question', title: 'From a wake turn', body: '', interaction: { mode: 'text' } });
  await new Promise(r => setTimeout(r, 5));
  started('queued');
  const queued = store.append({ kind: 'turn.completed', promptId: 'queued', sessionGeneration: 'g', payload: { outcome: 'completed' } });
  // The producer reads a bounded batch per tick: let it reach the end of the ledger.
  for (let tick = 0; tick < 50 && accepted.length < 2; tick++) { producer.poll(); await producer.drain(); await new Promise(r => setTimeout(r, 20)); }
  await new Promise(r => setTimeout(r, 100)); producer.poll(); await producer.drain();
  expect(accepted.map(event => event.eventId)).toEqual([`dev:g:${plain.seq}`, `dev:g:${queued.seq}`]);
  const statusNotifications = new StatusNotificationProducer(config, () => {}, fetch, false);
  cleanup.push(() => statusNotifications.close());
  await statusNotifications.drain();
  expect(accepted).toContainEqual(expect.objectContaining({
    body: 'Owner attention', target: expect.objectContaining({ kind: 'status', statusId: followup.status_id }),
  }));
});
