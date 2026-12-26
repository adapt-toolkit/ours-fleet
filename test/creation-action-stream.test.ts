import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetResourceViews } from '../src/web/resource-views.js';
import { publishFleetResourceCommit } from '../src/application/resource-observer.js';
import { RoleCreationService } from '../src/application/role-creation-service.js';
import { LifecycleJournal } from '../src/application/lifecycle-journal.js';
import { RoleCommandService, type CommandReceipt } from '../src/application/role-command-service.js';

const clean: Array<() => void> = [];
afterEach(() => { for (const fn of clean.splice(0).reverse()) fn(); });
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), 'creation-stream-'));
  clean.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

/** One subscribed view over a real resource engine; `states()` is what the App's stream receives. */
async function subscribe(resource: 'creation-action' | 'action', read: () => unknown) {
  const root = directory();
  const response = new EventEmitter() as any;
  response.write = vi.fn(() => true); response.end = vi.fn();
  const resources = new FleetResourceViews({ paths: [root], roots: [root], watch: () => {
    const handle = new EventEmitter() as any; handle.close = vi.fn(); return handle;
  } }, async () => read());
  const connection = resources.open(response, 'owner', () => true);
  clean.push(() => resources.close());
  const binding = resources.register('owner', connection.connectionId, 'view', 1, { viewId: 'view', resource, entityId: 'receipt' });
  await resources.bound('owner', connection.connectionId, 'view', 1, binding.baselineId);
  const states = () => response.write.mock.calls.map(([frame]: [string]) => String(frame))
    .filter((frame: string) => frame.startsWith('event: resource\n'))
    .map((frame: string) => JSON.parse(frame.split('data: ')[1]))
    .filter((frame: any) => frame.kind === 'snapshot').map((frame: any) => frame.payload.state);
  return { states, commit: async () => { publishFleetResourceCommit(root); await new Promise(resolve => setTimeout(resolve, 50)); } };
}

it('streams every state of an operation whose service advances one receipt in place', async () => {
  const receipt = { actionId: 'receipt', state: 'waiting_for_session' };
  const view = await subscribe('creation-action', () => receipt);
  expect(view.states()).toEqual(['waiting_for_session']);
  receipt.state = 'session_reachable';
  await view.commit();
  expect(view.states()).toEqual(['waiting_for_session', 'session_reachable']);
  await view.commit();
  expect(view.states()).toHaveLength(2); // An unchanged receipt is not sent again.
});

it('streams the session_reachable stage the App waits for before sending the first message', async () => {
  const journalDir = directory();
  const service = new RoleCreationService({ ops: { log() {} } as any, binPath: '/bin/true', journalDir });
  const action: any = { actionId: 'receipt', roleId: 'chat-1', state: 'waiting_for_session',
    stages: [{ stage: 'waiting_for_session', at: 'now' }] };
  (service as any).actions.set('receipt', action);
  const view = await subscribe('creation-action', () => service.get('receipt'));
  (service as any).stage(action, 'session_reachable', 'session is reachable');
  await view.commit();
  expect(view.states()).toEqual(['waiting_for_session', 'session_reachable']);
});

it('hands out receipts that later progress does not change', async () => {
  vi.stubEnv('OURS_FLEET_HOME', directory());
  clean.push(() => vi.unstubAllEnvs());
  const creation = new RoleCreationService({ ops: { log() {} } as any, binPath: '/bin/true', journalDir: directory() });
  const action: any = { actionId: 'receipt', state: 'launched', stages: [] };
  (creation as any).actions.set('receipt', action);
  const commands = new RoleCommandService({ repository: {}, ops: {}, status: async () => ({}) } as any);
  // A separate writer advances the receipt. The App reads it from the command service.
  const journal = new LifecycleJournal();
  const receipt: CommandReceipt = { actionId: 'receipt', roleId: 'chat-1', action: 'start',
    acceptedAt: new Date().toISOString(), state: 'accepted' };
  journal.admit(receipt);
  const view = await subscribe('action', () => commands.get('receipt'));
  expect(view.states()).toEqual(['accepted']);
  expect(journal.claim(receipt)).toBe(true);
  receipt.state = 'running';
  journal.update(receipt);
  await view.commit();
  const seen = [creation.get('receipt'), commands.get('receipt')];
  action.state = 'session_reachable'; receipt.state = 'succeeded';
  journal.update(receipt);
  await view.commit();
  await view.commit();
  expect(view.states()).toEqual(['accepted', 'running', 'succeeded']);
  expect(commands.get('receipt')?.state).toBe('succeeded');
  expect(creation.get('receipt')?.state).toBe('session_reachable');
  expect(seen.map(value => value?.state)).toEqual(['launched', 'running']);
  expect(creation.get('missing')).toBeUndefined();
  expect(commands.get('missing')).toBeUndefined();
});
