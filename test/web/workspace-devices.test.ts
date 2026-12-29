import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { WorkspaceDeviceStore } from '../../src/web/workspace-devices.js';
import { WebAuth } from '../../src/web/auth.js';
import { deviceKey, pair } from './device-fixture.js';

const YEAR = 366 * 86_400_000, appOrigin = 'https://app.ours.network';
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fleet-devices-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('links a key once per code, within five minutes, and only for this workspace', () => {
  let now = 100_000; const store = new WorkspaceDeviceStore(dir, () => now);
  const code = store.mint(), key = deviceKey();
  expect(() => store.pair(key, { ...code, workspaceId: 'foreign', label: 'phone' })).toThrow('invalid device link code');
  for (const label of ['', ' ', 'x'.repeat(101), 'a\nb', undefined]) expect(() => store.pair(key, { ...code, label })).toThrow('device name');
  expect(() => store.pair('short', { ...code, label: 'phone' })).toThrow('device key');
  // None of the refusals spent the code.
  expect(store.pair(key, { ...code, label: ' phone ' })).toMatchObject({ label: 'phone', revokedAt: null });
  expect(() => store.pair(deviceKey(), { ...code, label: 'other' })).toThrow('expired or already used');
  const old = store.mint(); now += 300_001;
  expect(() => store.pair(deviceKey(), { ...old, label: 'late' })).toThrow('expired or already used');
  store.close();
});

it('gives a device whose answer was lost the same link again, after its code expired and after a restart', () => {
  let now = 100_000; let store = new WorkspaceDeviceStore(dir, () => now);
  const code = store.mint(), key = deviceKey(), first = store.pair(key, { ...code, label: 'phone' });
  expect(store.pair(key, { ...code, label: 'phone' })).toEqual(first);
  store.close(); now += 3_600_000; store = new WorkspaceDeviceStore(dir, () => now);
  expect(store.pair(key, { ...code, label: 'phone' }).id).toBe(first.id);
  expect(store.list()).toHaveLength(1);
  store.close();
});

it('keeps a link unused for years, through restarts, until it is removed', () => {
  let now = 100_000; let store = new WorkspaceDeviceStore(dir, () => now);
  const one = pair(store, 'phone'), two = pair(store, 'laptop');
  for (let year = 0; year < 5; year++) { store.close(); now += YEAR; store = new WorkspaceDeviceStore(dir, () => now); }
  expect(store.identify(one.publicKey)?.id).toBe(one.device.id);
  expect(store.use(one.device.id).lastUsedAt).toBe(100_000);
  expect(store.list().find(device => device.id === one.device.id)?.lastUsedAt).toBe(now);
  expect(store.revoke(one.device.id)).toBe(true); expect(store.revoke(one.device.id)).toBe(false);
  expect(store.identify(one.publicKey)).toBeUndefined(); expect(() => store.use(one.device.id)).toThrow('not linked');
  expect(store.valid(two.device.id)).toBe(true);
  store.close(); store = new WorkspaceDeviceStore(dir, () => now);
  // A removed key cannot come back, not even with a fresh code; the device makes a new key.
  expect(() => store.pair(one.publicKey, { ...store.mint(), label: 'phone' })).toThrow('was removed');
  expect(store.list().map(device => [device.label, device.revokedAt !== null])).toEqual([['laptop', false], ['phone', true]]);
  store.close();
});

it('ends the unused codes a removed device made, and lets it make no more', () => {
  const store = new WorkspaceDeviceStore(dir), issuer = pair(store);
  const code = store.mint(issuer.device.id); store.revoke(issuer.device.id);
  expect(() => store.pair(deviceKey(), { ...code, label: 'other' })).toThrow('expired or already used');
  expect(() => store.mint(issuer.device.id)).toThrow('not linked');
  store.close();
});

it('stores no code and no credential, keeps one host key, and leaves the links of earlier versions alone', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const file = join(dir, 'workspace-devices.db'), earlier = new DatabaseSync(file);
  earlier.exec("CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO metadata VALUES('workspaceId','kept'); CREATE TABLE devices(id TEXT PRIMARY KEY,hash TEXT); INSERT INTO devices VALUES('old','hash');");
  earlier.close();
  const store = new WorkspaceDeviceStore(dir), code = store.mint(), linked = pair(store);
  expect(store.workspaceId).toBe('kept'); expect(store.list().map(device => device.id)).toEqual([linked.device.id]);
  let made = 0; const create = () => `key-${++made}`;
  expect(store.hostKey(create)).toBe('key-1'); expect(store.hostKey(create)).toBe('key-1');
  const other = new WorkspaceDeviceStore(dir); expect(other.hostKey(create)).toBe('key-1'); other.close();
  const bytes = [file, file + '-wal'].filter(existsSync).map(path => readFileSync(path).toString('latin1')).join('');
  expect(bytes).not.toContain(code.enrollment);
  store.close();
  const after = new DatabaseSync(file); expect(after.prepare('SELECT * FROM devices').all()).toHaveLength(1); after.close();
});

it('authorizes a device only by the name its own process gave it, and removal ends everything it has open', () => {
  const store = new WorkspaceDeviceStore(dir), auth = new WebAuth('http://localhost', 'localhost', Date.now, undefined, undefined, store, appOrigin);
  const one = pair(store), two = pair(store);
  const request = (token: string, extra = {}) => ({ headers: { host: 'localhost', authorization: `Bearer ${token}`, ...extra }, url: '/api/v1/devices', method: 'GET' }) as unknown as FastifyRequest;
  const token = auth.deviceToken(one.device.id);
  for (const value of ['', one.publicKey, one.device.id, 'invalid']) expect(() => auth.authenticate(request(value))).toThrow('not linked');
  const session = auth.authenticate(request(token), true); expect(session.id).toBe(`workspace:${one.device.id}`);
  // Whatever came through a tunnel readably has no authority, not even with the right name.
  expect(() => auth.authenticate(request(token, { 'cf-ray': '1' }))).toThrow('sealed channel only');
  let closed = 0; const ended: string[] = []; auth.onDeviceEnded(id => ended.push(id)); auth.bindTransport(session, () => closed++);
  const ticket = auth.mintTicket(request(token), 'events').ticket;
  expect(auth.revokeWorkspaceDevice(one.device.id)).toBe(true);
  expect(closed).toBe(1); expect(ended).toEqual([one.device.id]);
  expect(() => auth.authenticate(request(token))).toThrow('not linked'); expect(() => auth.deviceToken(one.device.id)).toThrow('not linked');
  expect(() => auth.consumeTicket(request(auth.deviceToken(two.device.id)), ticket, 'events')).toThrow();
  expect(auth.authenticate(request(auth.deviceToken(two.device.id))).id).toContain(two.device.id);
  auth.revokeAllTrustedDevices(); expect(ended).toEqual([one.device.id, two.device.id]); expect(store.valid(two.device.id)).toBe(false);
  auth.shutdown();
});
