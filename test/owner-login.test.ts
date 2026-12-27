import { digest } from '../src/assistant-chat/store.js';
import { personalFixture } from './owner-fixture.js';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeOwner } from '../src/web/owner-runner.js';
import { operation } from '../src/application/owner-operations.js';
import type { WebServices } from '../src/web/server.js';
import type { WebAuth } from '../src/web/auth.js';
import { bindAppBrowser } from '../src/web/owner-browser.js';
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
  const personal=personalFixture();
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
    if(session) bindAppBrowser(auth,personal.scope,session);
    const input=operation.parse({requestId:'login-'+ ++seq, action,target,params});
    return executeOwner(s,personal.claim(input),auth);
  };
  return { ask, cancel, startLogin, logoutSession, sessionValid };
}
it('pins sign-in to the issuing browser and returns no code, session, URL or login id to Assistant', async () => {
  const { ask, cancel, startLogin, sessionValid } = fixture();
  const p = { confirmation: 'codex' };
  expect(await ask('login.start','codex',p,null)).toMatchObject({state:'rejected',reason:'app_not_open'});
  expect(startLogin).not.toHaveBeenCalled();
  const accepted = await ask('login.start', 'codex', p);
  expect(accepted).toMatchObject({ state: 'accepted', code: 'awaiting_user' });
  expect(startLogin).toHaveBeenCalledWith('codex', submitter.id, true);
  const status = await ask('login.status', 'codex');
  expect(status).toMatchObject({ state: 'succeeded', code: 'awaiting_user' });
  expect(JSON.stringify([accepted, status])).not.toContain('secret');
  const params = { ...p, revision: status.revision,deviceId:digest(['app-browser',submitter.id]) };
  const choice = await ask('login.cancel','codex',{revision:status.revision},{...submitter,id:'other'});
  expect(choice).toMatchObject({state:'rejected',reason:'device_required',
    activeDeviceIds:[params.deviceId,digest(['app-browser','other'])],message:expect.stringContaining('deviceId')});
  expect(JSON.stringify(choice)).not.toContain('secret');
  expect(await ask('login.status','codex',{deviceId:'missing'})).toMatchObject({reason:'device_unavailable'});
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
  expect((await ask('device.logout', digest(['app-browser',submitter.id]), {})).state).toBe(
    'succeeded',
  );
  expect(logoutSession).toHaveBeenCalledWith(expect.objectContaining(submitter));
});

it('requires a choice for distinct workspaces and never ignores an explicit device', async () => {
  const { issuingWorkspace } = await import('../src/web/owner-browser.js');
  const auth={sessionValid:()=>true} as unknown as WebAuth;
  bindAppBrowser(auth,'one',{...submitter,workspace:'first'});
  bindAppBrowser(auth,'two',{...submitter,id:'other',workspace:'unrelated'});
  expect(issuingWorkspace(auth,'one')).toBe('first');
  bindAppBrowser(auth,'one',{...submitter,id:'second',workspace:'first'});
  expect(()=>issuingWorkspace(auth,'one','bad')).toThrow(/deviceId/);
  bindAppBrowser(auth,'one',{...submitter,id:'second',workspace:'second'});
  expect(()=>issuingWorkspace(auth,'one')).toThrow(/deviceId/);
  expect(issuingWorkspace(auth,'one',digest(['app-browser','second']))).toBe('second');
});
