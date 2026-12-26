import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeOwner } from '../src/web/owner-runner.js';
import { operation } from '../src/application/owner-operations.js';
import { checkPrivateRequest } from '../src/application/owner-private.js';
import { directWords } from '../src/application/owner-source.js';
import type { WebServices } from '../src/web/server.js';
import type { WebAuth } from '../src/web/auth.js';
import { bindBrowserRequest } from '../src/web/owner-browser.js';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-login-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const submitter = { id: 'secret-device', absoluteExpiresAt: Date.now() + 60000 };
function fixture() {
  const status = {
    provider: 'codex',
    state: 'awaiting_user',
    loginId: 'secret-login',
    userCode: 'secret-code',
    url: 'https://example.invalid/secret',
    expiresAt: '2030-01-01T00:00:00Z',
  };
  const cancel = vi.fn(() => {
    status.state = 'cancelled';
  });
  const startLogin = vi.fn(async () => status);
  const subscriptions = {
    startLogin,
    delegatedLogin: vi.fn((id: string) =>
      id === submitter.id ? { view: () => status, cancel } : undefined,
    ),
  };
  const logoutSession = vi.fn();
  const sessionValid = vi.fn(() => true);
  const auth = { logoutSession, sessionValid } as unknown as WebAuth;
  const s = { subscriptions } as unknown as WebServices;
  let seq = 0;
  const ask = (
    action: string,
    target: string,
    params: Record<string, unknown> = {},
    session: typeof submitter | null = submitter,
  ) => {
    const source = 'ap1_' + String(++seq).padStart(32, '0');
    if (session) bindBrowserRequest(auth, source, session);
    const input = operation.parse({ source, target, action, params });
    checkPrivateRequest(input, 'Please ' + action + ' ' + target);
    return executeOwner(
      s,
      {
        input,
        owner: '9'.repeat(64),
        scope: 'owner',
        cid: 'Assistant',
        generation: 1,
        words: directWords(target),
      },
      auth,
    );
  };
  return { ask, cancel, startLogin, logoutSession, sessionValid };
}
it('recognizes product spelling and confirmed provider clarification, without accepting another provider', () => {
  for (const target of ['codex', 'claude']) {
    const name=target==='codex'?'Codex':'Claude';
    for (const action of ['login.start','login.cancel','login.status']) {
      const input=operation.parse({source:'ap1_'+'b'.repeat(32),action,target,params:action==='login.status'?{}:{confirmation:target},confirmedProposal:action});
      expect(()=>checkPrivateRequest(input,'Вы про '+name+'?')).not.toThrow();
      expect(()=>checkPrivateRequest(input,'Войди в '+name)).not.toThrow();
      expect(()=>checkPrivateRequest(input,'Войди в '+(target==='codex'?'Claude':'Codex'))).toThrow();
    }
  }
});
it('pins sign-in to the issuing browser and returns no code, session, URL or login id to Assistant', async () => {
  const { ask, cancel, startLogin, sessionValid } = fixture();
  const p = { confirmation: 'codex' };
  expect((await ask('login.start', 'codex', p, null)).state).toBe('rejected');
  expect(startLogin).not.toHaveBeenCalled();
  const accepted = await ask('login.start', 'codex', p);
  expect(accepted).toMatchObject({ state: 'accepted', code: 'awaiting_user' });
  expect(startLogin).toHaveBeenCalledWith('codex', submitter.id, true);
  const status = await ask('login.status', 'codex');
  expect(status).toMatchObject({ state: 'succeeded', code: 'awaiting_user' });
  expect(JSON.stringify([accepted, status])).not.toContain('secret');
  const params = { ...p, revision: status.revision };
  expect((await ask('login.cancel', 'codex', params, { ...submitter, id: 'other' })).state).toBe(
    'rejected',
  );
  expect((await ask('login.cancel', 'codex', { ...p, revision: 'wrong' })).state).toBe('rejected');
  expect(cancel).not.toHaveBeenCalled();
  expect((await ask('login.cancel', 'codex', params)).state).toBe('succeeded');
  expect(cancel).toHaveBeenCalledOnce();
  sessionValid.mockReturnValue(false);
  expect((await ask('login.status', 'codex')).state).toBe('rejected');
});
it('logout cannot name any device other than the browser that issued the owner request', async () => {
  const { ask, logoutSession } = fixture();
  expect((await ask('device.logout', 'other', { confirmation: 'other' })).state).toBe('rejected');
  expect(logoutSession).not.toHaveBeenCalled();
  expect((await ask('device.logout', 'device', { confirmation: 'device' })).state).toBe(
    'succeeded',
  );
  expect(logoutSession).toHaveBeenCalledWith(submitter);
});
