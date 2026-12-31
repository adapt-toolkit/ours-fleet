import { agentId } from './fixtures/agent-id.mjs';
import { digest } from '../src/assistant-chat/store.js';
import { personalFixture } from './owner-fixture.js';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeOwner } from '../src/web/owner-runner.js';
import { bindAppBrowser } from '../src/web/owner-browser.js';
import { pendingSetup, openSetup } from '../src/web/owner-handoff.js';
import type { WebServices } from '../src/web/server.js';
import type { WebAuth } from '../src/web/auth.js';
import { operation } from '../src/application/owner-operations.js';
let root: string,
  seq = 0;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'device-setup-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const sender = agentId('Alice') + '@' + 'a'.repeat(64),
  generation = 2;
function fixture() {
  const personal=personalFixture();
  const session = { id: 'one', absoluteExpiresAt: Date.now() + 60000 };
  const auth = { sessionValid: () => true } as unknown as WebAuth;
  const call = vi.fn(async () => ({
    agent: 'Alice',
    identity: { address: sender, generation },
    result: { content: [{ type: 'text', text: 'INVITESECRET' }] },
  }));
  const s = {
    oursTools: { call },
    session: async () => ({
      agentContacts: async () => ({ identity: { address: sender, generation } }),
    }),
  } as unknown as WebServices;
  const ask = (
    action: string,
    target: string,
    params: Record<string, unknown>,
    browser = session,
  ) => {
    bindAppBrowser(auth,personal.scope,browser);
    const input=operation.parse({requestId:'setup-'+ ++seq,action,target,params:{
      ...params,deviceId:digest(['app-browser',browser.id]),
    }});
    return executeOwner(s,personal.claim(input),auth);
  };
  const open = (revision: string, extra: Record<string, unknown> = {}, browser = 'one') =>
    openSetup(s, auth, browser, personal.scope, { scopeToken: personal.scope, revision, ...extra });
  return { ask, open, auth, call, session,scope:personal.scope };
}
it('pins a setup to one browser, scope, revision and expiry and makes cancellation final', async () => {
  const { ask, open, auth, session,scope } = fixture();
  const result = await ask('setup.begin', 'device', { confirmation: 'device', kind: 'device' });
  expect(result.state).toBe('accepted');
  expect(pendingSetup(auth, 'one', scope)?.kind).toBe('device');
  expect(pendingSetup(auth, 'one', 'foreign')).toBeUndefined();
  expect(pendingSetup(auth, 'two', scope)).toBeUndefined();
  const revision = String(result.revision);
  await expect(open(revision, {}, 'two')).rejects.toThrow();
  expect((await ask('setup.status', 'device', {}, { ...session, id: 'two' })).state).toBe(
    'rejected',
  );
  expect((await ask('setup.cancel', 'device', { revision, confirmation: 'device' })).state).toBe(
    'succeeded',
  );
  expect((await ask('setup.status', 'device', {})).code).toBe('cancelled');
  await expect(open(revision)).rejects.toThrow();
  const bot = await ask('bot.edit', 'Support', { confirmation: 'Support' });
  expect(await open(String(bot.revision))).toEqual({ state: 'opened' });
  expect((await ask('setup.status', 'Support', {})).code).toBe('opened');
  const next = await ask('setup.begin', 'Alice', { confirmation: 'Alice', kind: 'pairing' });
  expect(next.state).toBe('accepted');
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60000);
  try {
    await expect(open(String(next.revision))).rejects.toThrow();
  } finally {
    now.mockRestore();
  }
});
it('keeps invite material on the device and consumes the exact generation-bound request once', async () => {
  const { ask, open, call } = fixture();
  const p = { confirmation: 'Alice', sender, generation };
  expect((await ask('contact.accept', 'Alice', { ...p, invite: 'SECRET' })).state).toBe('rejected');
  expect((await ask('contact.invite', 'Alice', { ...p, generation: 3 })).state).toBe('rejected');
  const result = await ask('contact.invite', 'Alice', {generation});
  expect(result.state).toBe('accepted');
  expect(call).not.toHaveBeenCalled();
  const revision = String(result.revision);
  await expect(open(revision, { invite: 'wrong' })).rejects.toThrow();
  expect(await open(revision, { mode: 'one_time' })).toEqual({
    state: 'succeeded',
    blob: 'INVITESECRET',
  });
  expect(call).toHaveBeenCalledWith(
    'Alice',
    { tool: 'generate_invite', arguments: { mode: 'one_time' } },
    { address: sender, generation },
  );
  await expect(open(revision, { mode: 'one_time' })).rejects.toThrow();
  const status = await ask('setup.status', 'Alice', {});
  expect(status.code).toBe('succeeded');
  expect(JSON.stringify([result, status])).not.toContain('SECRET');
  const accept = await ask('contact.accept', 'Alice', {generation});
  expect(await open(String(accept.revision), { invite: 'INVITESECRET' })).toEqual({
    state: 'succeeded',
  });
  expect(call).toHaveBeenCalledTimes(2);
});

it('uses the structured invitation before any display text and keeps it out of setup status', async () => {
  const { ask, open, call } = fixture();
  const p = { confirmation: 'Alice', sender, generation };
  const secret = 'STRUCTUREDINVITE';
  const reply = (blob: string) => ({
    agent: 'Alice',
    identity: { address: sender, generation },
    result: {
      structuredContent: { blob },
      content: [{ type: 'text', text: 'DisplayOnly' }],
    },
  });
  call.mockResolvedValueOnce(reply(secret));
  const pending = await ask('contact.invite', 'Alice', p);
  expect(await open(String(pending.revision), { mode: 'public' })).toEqual({
    state: 'succeeded',
    blob: secret,
  });
  expect(JSON.stringify(await ask('setup.status', 'Alice', {}))).not.toContain(secret);
  call.mockResolvedValueOnce(reply('invalid code'));
  const next = await ask('contact.invite', 'Alice', p);
  await expect(open(String(next.revision), { mode: 'one_time' })).rejects.toThrow();
  expect((await ask('setup.status', 'Alice', {})).code).toBe('uncertain');
  await expect(open(String(next.revision), { mode: 'one_time' })).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(2);
});
