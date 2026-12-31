import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach } from 'vitest';
import { personalFixture } from './owner-fixture.js';
import { agentDir } from '../src/paths.js';
import { it, expect, vi } from 'vitest';
import type { Operation } from '../src/application/owner-operations.js';
import { accounts } from '../src/web/owner-accounts.js';
import type { WebServices } from '../src/web/server.js';
import type { WebAuth } from '../src/web/auth.js';

let home:string;
beforeEach(()=>{
  home=mkdtempSync(join(tmpdir(),'account-operation-'));
  vi.stubEnv('OURS_FLEET_HOME',home);
});
afterEach(()=>{
  vi.unstubAllEnvs();
  rmSync(home,{recursive:true,force:true});
});

function setup() {
  const personal = personalFixture();
  let seq=0;
  const profile = {
    id: 'p1',
    label: 'Work',
    health: { state: 'ok', detail: 'private' },
    usage: { windows: [], source: 'none' },
    active: false,
    account: { email: 'private' },
  };
  const device = {
    id: 'd1',
    label: 'Tablet',
    createdAt: 100,
    lastUsedAt: 300,
    revokedAt: null,
    hash: 'private',
  };
  const api = {
    list: vi.fn(async () => [{ provider: 'claude', profiles: [profile] }]),
    check: vi.fn(async () => profile),
    remove: vi.fn(),
    rename: vi.fn(),
    setActive: vi.fn(),
    probeUsage: vi.fn(async () => ({ source: 'probe', exhausted: true, windows: [] })),
  };
  const auth = { listWorkspaceDevices: vi.fn(() => [device]), revokeWorkspaceDevice: vi.fn() };
  const services = { subscriptions: api } as unknown as WebServices;
  const run = (
    action: Operation['action'],
    target: string,
    params: Record<string, unknown>,
    text: string,
    source = 'ap1_' + '0'.repeat(32),
  ) =>
    accounts(
      services,
      personal.claim({action,target,params,source,requestId:'test-'+ ++seq}),
      auth as unknown as WebAuth,
    );
  return { profile, device, api, auth, run };
}
const fields = { provider: 'claude', label: 'Work', confirmation: 'p1' };
it('keeps device hashes, login details and account data out of results', async () => {
  const { run, api } = setup();
  const profiles = await run('profiles', 'fleet', {}, 'Profiles');
  expect(api.list).toHaveBeenCalledWith(true);
  const devices = await run('devices', 'fleet', {}, 'Devices');
  expect(JSON.stringify([profiles, devices])).not.toContain('private');
  expect(profiles).toMatchObject({ providers: [{ profiles: [{ id: 'p1', label: 'Work' }] }] });
  expect(devices).toMatchObject({ devices: [{ id: 'd1', label: 'Tablet', createdAt: 100 }] });
});
it.each([
  ['profile.rename', 'rename', { newLabel: 'Lab' }, ['claude', 'p1', 'Lab']],
  ['profile.delete', 'remove', {}, ['claude', 'p1']],
  ['profile.use', 'setActive', {}, ['claude', 'p1']],
  ['profile.probe', 'probeUsage', { paid: true }, ['claude', 'p1', {
    paid: true, label: 'Work', confirmation: 'p1', model: 'Haiku', currency: 'USD', maxBudget: '0.05',
  }]],
] as const)(
  'binds %s to the reviewed profile and propagates refusal',
  async (action, method, extra, args) => {
    const { api, run } = setup();
    const params = { ...fields, ...extra };
    const text = 'Claude Work Lab Haiku USD 0.05';
    await expect(run(action, 'p2', params, '')).rejects.toThrow();
    await expect(run(action, 'p1', { ...params, label: 'Other' }, text)).rejects.toThrow();
    expect(api[method]).not.toHaveBeenCalled();
    expect(await run(action, 'p1', params, text)).toMatchObject({ state: 'succeeded' });
    expect(api[method]).toHaveBeenCalledWith(...args);
    api[method].mockRejectedValueOnce(Error('failed'));
    await expect(run(action, 'p1', params, text)).rejects.toThrow();
  },
);
it('does not silently upgrade a health check to a paid probe or certify missing usage', async () => {
  const { run, api } = setup();
  expect(await run('profile.check', 'p1', { provider: 'claude' }, 'Check Work')).toEqual({
    state: 'succeeded',
    code: 'ok',
  });
  expect(api.check).toHaveBeenCalledWith('claude', 'p1');
  await expect(
    run('profile.probe', 'p1', { ...fields, maxBudget:'1.00' }, 'Claude Work'),
  ).rejects.toThrow();
  await expect(run('profile.probe', 'p1', {...fields,paid:false}, 'Claude Work Haiku USD 0.05')).rejects.toThrow();
  expect(api.probeUsage).not.toHaveBeenCalled();
  api.probeUsage.mockResolvedValueOnce({ source: 'none', windows: [], exhausted: false });
  expect(
    await run('profile.probe', 'p1', { ...fields, paid: true }, 'Claude Work Haiku USD 0.05'),
  ).toMatchObject({ state: 'failed' });
});
it('revokes exactly the named active device and refuses stale device metadata', async () => {
  const { auth, device, run } = setup();
  const params = { label: 'Tablet', confirmation: 'd1', createdAt: 100 };
  await expect(run('device.revoke','d1',{...params,label:'Phone'},'')).rejects.toThrow();
  await expect(
    run('device.revoke', 'd1', { ...params, createdAt: 98 }, 'Tablet'),
  ).rejects.toThrow();
  auth.listWorkspaceDevices.mockReturnValueOnce([device, { ...device, id: 'd2' }]);
  expect(auth.revokeWorkspaceDevice).not.toHaveBeenCalled();
  expect(await run('device.revoke', 'd1', params, 'Tablet')).toEqual({ state: 'succeeded' });
  expect(auth.revokeWorkspaceDevice).toHaveBeenCalledWith('d1');
  auth.revokeWorkspaceDevice.mockImplementationOnce(() => {
    throw Error('refused');
  });
  await expect(run('device.revoke', 'd1', params, 'Tablet')).rejects.toThrow();
});

it('stops before changing a profile if the Assistant runtime is replaced during lookup',async()=>{
  const {run,api}=setup();
  const list=api.list.getMockImplementation()!;
  api.list.mockImplementationOnce(async()=>{
    rmSync(join(agentDir('Assistant'),'.ours-bridge','descriptor.json'));
    return list();
  });
  await expect(run('profile.use','p1',{provider:'claude'},'')).rejects.toMatchObject({code:'forbidden'});
  expect(api.setActive).not.toHaveBeenCalled();
});
