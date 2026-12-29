import { agentId } from './fixtures/agent-id.mjs';
import { personalFixture } from './owner-fixture.js';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeOwner } from '../src/web/owner-runner.js';
import type { WebServices } from '../src/web/server.js';
import { bindAppBrowser } from '../src/web/owner-browser.js';
import type { WebAuth } from '../src/web/auth.js';
import { operation } from '../src/application/owner-operations.js';
import { ownerTelegramChannel } from '../src/web/telegram-routes.js';
let dir: string,
  seq = 0;
const chat = (route: string, chatType = 'private', verified = true) => ({
  route,
  chatType,
  revision: 'r1',
  chatId: 'secret-id',
  title: 'private-title',
  target: { kind: 'agent', id: 'Assistant' },
  connectedBy: { verified },
});
const calls: { path: string; method: string; body: unknown }[] = [];
const s = {
  telegram: {
    connectorUrl: 'http://local.invalid',
    resolveTarget: async (t: object) => ({ ...t, peerCid: 'bound-by-service' }),
  },
  session: async () => ({ fleetNotice: async () => ({ state: 'admitted' }) }),
} as unknown as WebServices;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-tg-'));
  vi.stubEnv('OURS_FLEET_HOME', dir);
  calls.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init.method!;
    calls.push({ path, method, body: init.body && JSON.parse(String(init.body)) });
    const chats = [chat('dm'), chat('group', 'supergroup'), chat('pasted', 'private', false)];
    if (method === 'GET' && path === '/bots')
      return Response.json({
        ok: true,
        bots: [
          { name: 'desk', username: 'DeskBot', token: 'secret-token', chats },
          { name: 'empty', chats: [] },
        ],
      });
    if (method === 'GET' && path === '/connections')
      return Response.json({
        ok: true,
        connections: chats.map((c) => ({ name: c.route, revision: 'r1', cid: 'a'.repeat(64), address: agentId(c.route) + '@' + 'a'.repeat(64) })),
      });
    return Response.json({ ok: true, secret: 'secret-response' });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
async function call(
  action: string,
  target: string,
  params: Record<string, unknown> = {},
  text = action + ' ' + target,
) {
  const personal=personalFixture();
  const input=operation.parse({requestId:'action-'+ ++seq,action,target,params});
  const auth = { sessionValid: () => true } as unknown as WebAuth;
  bindAppBrowser(auth, personal.scope, {
    id: 'browser',
    absoluteExpiresAt: Date.now() + 60000,
    workspace: 'https://test.invalid/workspace/abc',
  });
  bindAppBrowser(auth,personal.scope,{id:'second',absoluteExpiresAt:Date.now()+60000,
    workspace:'https://test.invalid/workspace/abc'});
  const result=await executeOwner(s,personal.claim(input),auth);
  expect(JSON.stringify(result)).not.toMatch(/secret|private-title/);
  return result;
}
it('binds status delivery to the App workspace, never to a supplied URL', async () => {
  const p = { confirmation: 'dm', revision: 'r1', enabled: true };
  expect(
    (
      await call(
        'telegram.status',
        'dm',
        { ...p, workspace: 'https://other.invalid/workspace/abc' },
        'telegram.status dm enable',
      )
    ).state,
  ).toBe('rejected');
  expect((await call('telegram.status', 'dm', p, 'telegram.status dm enable')).state).toBe(
    'succeeded',
  );
  const next = await call('telegram.get', 'telegram');
  expect(next.delivery).toBe('dm');
  expect(
    (
      await call(
        'telegram.status',
        'dm',
        { confirmation: 'dm', revision: next.deliveryRevision, enabled: false },
        'telegram.status dm disable',
      )
    ).state,
  ).toBe('succeeded');
});
it('selects only verified private Assistant connections from App, with a matching revision and explicit consequence', async () => {
  const p = { confirmation: 'dm', revision: 'r1' };
  const snapshot = await call('telegram.get', 'telegram');
  expect(snapshot.bots).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'desk' })]),
  );
  for (const target of ['group', 'pasted'])
    expect((await call('channel.set', target, { ...p, confirmation: target })).state).toBe(
      'rejected',
    );
  expect((await call('channel.set', 'dm', { ...p, revision: 'old' })).state).toBe('rejected');
  expect(ownerTelegramChannel()).toBeUndefined();
  expect((await call('channel.set', 'dm', p)).state).toBe('succeeded');
  expect(ownerTelegramChannel()?.route).toBe('dm');
  expect((await call('route.delete', 'dm', p)).state).toBe('rejected');
  const next = await call('telegram.get', 'telegram');
  expect(
    (await call('channel.clear', 'dm', { confirmation: 'dm', revision: next.primaryRevision }))
      .state,
  ).toBe('succeeded');
  expect(ownerTelegramChannel()).toBeUndefined();
});
it('binds route changes to a resolved agent and connector revision and refuses deletes of populated bots', async () => {
  const p = { confirmation: 'dm', revision: 'r1', to: { kind: 'agent', id: 'Alice' } };
  expect((await call('route.edit', 'dm', p, 'route.edit dm Alice')).state).toBe('succeeded');
  expect(calls.at(-1)).toMatchObject({
    method: 'PATCH',
    path: '/connections/dm',
    body: { target: { peerCid: 'bound-by-service' }, expectedRevision: 'r1' },
  });
  expect((await call('route.delete', 'dm', { confirmation: 'dm', revision: 'r1' })).state).toBe(
    'succeeded',
  );
  const { bots } = (await call('telegram.get', 'telegram')) as any;
  for (const { name, revision } of bots)
    expect((await call('bot.delete', name, { confirmation: name, revision })).state).toBe(
      name === 'empty' ? 'succeeded' : 'rejected',
    );
  expect(calls.at(-1)?.path).toBe('/bots/empty');
});

it('selects revisions by known bot or route without disclosing labels on external turns', async () => {
  const {resultForChannel}=await import('../src/assistant-chat/owner-tool.js');
  const get=async (params:Record<string,string>) =>
    resultForChannel('telegram.get',await call('telegram.get','telegram',params));
  const empty=await get({bot:'empty'});
  expect(empty).toMatchObject({bots:[{revision:expect.any(String),chats:[]}]});
  const route=await get({route:'dm'});
  expect(route).toMatchObject({bots:[{chats:[{revision:'r1'}]}]});
  expect(await get({bot:'empty',route:'dm'})).toMatchObject({bots:[]});
  expect(JSON.stringify([empty,route])).not.toMatch(/DeskBot|desk|empty|dm|Assistant/);
});
