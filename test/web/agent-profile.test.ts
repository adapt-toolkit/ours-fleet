import { expect, it } from 'vitest';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { ReminderStore, SELF_REMINDERS_FILE } from '../../src/reminders/store.js';
import { defaultConfigPath } from '../../src/paths.js';
import { loadConfig } from '../../src/config.js';
import { writeV2Fixture } from '../v2-fixture.js';

it('reads bounded, independently verified profile snapshots without starting schedulers or writing files', async () => {
  const { home, first, second } = await provision();
  const base = '/api/v1/agents/Analyst/profile/';
  const dirA = first.member.dir;
  const record = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  const write = (file: string, value: unknown) =>
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  const snapshot = () =>
    readdirSync(dirA).map((name) => {
      const stat = lstatSync(join(dirA, name));
      return [
        name,
        stat.size,
        stat.mtimeMs,
        stat.isFile() ? readFileSync(join(dirA, name), 'utf8') : '',
      ];
    });
  const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
  const dir = join(home, 'auth');
  mkdirSync(dir);
  const server = await buildWebServer({} as any, boundary, {
    auth: new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir)),
  });
  try {
    const app = server.app;
    const exchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: {
        host: boundary.host,
        origin: boundary.origin,
        authorization: 'Bootstrap ' + server.auth.bootstrapSecret,
      },
    });
    const cookie = []
      .concat(exchange.headers['set-cookie'] as never)
      .map((v: string) => v.split(';')[0])
      .join('; ');
    const headers = {
      host: boundary.host,
      origin: boundary.origin,
      cookie,
      'x-csrf-token': exchange.json().csrfToken,
    };

    const get = (part: string) => app.inject({ method: 'GET', url: base + part, headers });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: base + 'reminders',
          headers: { host: boundary.host },
        })
      ).statusCode,
    ).toBe(401);
    writeFileSync(join(dirA, '.schedule-conversion.pending'), 'ignored', { mode: 0o600 });
    const start = snapshot();
    expect((await get('reminders')).json()).toMatchObject({
      availability: 'available',
      items: [],
      nextCursor: null,
    });
    expect(snapshot()).toEqual(start);
    expect((await get('reminders?limit=101')).statusCode).toBe(400);
    expect((await get('reminders?state=bad')).statusCode).toBe(400);
    const owner = {
      role: 'Analyst',
      lifetime: 'permanent' as const,
      cid: first.state.cid,
      instance: first.state.instance,
      action: first.state.action,
    };
    const store = new ReminderStore(dirA, owner, () => Date.parse('2026-04-04T00:00:00Z'));
    const add = (title: string) =>
      store.create('private-key-' + title, {
        title,
        note: 'private note',
        time_zone: 'Asia/Tokyo',
        local_time: '2026-04-08T09:30',
      }).reminder;
    add('Morning');
    add('Later');
    const before = snapshot();
    const response = await get('reminders?limit=1');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toContain('private');
    const page = response.json();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      timeZone: 'Asia/Tokyo',
      state: 'active',
      revision: 1,
      dueAt: '2026-04-08T00:30:00.000Z',
    });
    const next = 'reminders?cursor=' + encodeURIComponent(page.nextCursor);
    const other = (await get(next)).json();
    expect(other.items[0].id).not.toBe(page.items[0].id);
    expect(other.nextCursor).toBeNull();
    expect((await get(next + '&state=closed')).statusCode).toBe(409);
    expect(snapshot()).toEqual(before);
    add('Added after read');
    expect((await get(next)).statusCode).toBe(409);
    const file = join(dirA, SELF_REMINDERS_FILE);
    const original = record(file);
    for (const field of ['role', 'instance', 'cid', 'action', 'lifetime']) {
      write(file, { ...original, owner: { ...owner, [field]: 'different' } });
      expect((await get('reminders')).json()).toMatchObject({
        availability: 'unavailable',
        items: [],
      });
    }
    write(file, original);
    writeV2Fixture(defaultConfigPath(), {
      defaults: { harness: 'codex', session: 'acp' },
      roles: { Assistant: {}, Existing: {}, Analyst: {}, Reader: {} },
      loops: { check: { roles: ['Analyst'], interval: '1h', prompt: 'private loop' } },
    });
    const loops = loadConfig(defaultConfigPath()).roles.find((r) => r.name === 'Analyst')!.loops!;
    store.reconcile(loops);
    const ready = snapshot();
    const scheduled = await get('reminders');
    expect(scheduled.body).not.toContain('private');
    expect(scheduled.json().items).toHaveLength(4);
    expect(
      scheduled.json().items.find((r: { title: string }) => r.title === 'check'),
    ).toMatchObject({
      origin: 'config',
      overridden: false,
      rule: { kind: 'interval', interval_ms: 3600000 },
      dueAt: expect.any(String),
    });
    expect((await get('loops')).statusCode).toBe(404);
    expect(snapshot()).toEqual(ready);
    write(join(first.vault, 'state.json'), { ...first.state, phase: 'RECOVERING' });
    expect((await get('reminders')).json()).toMatchObject({
      availability: 'snapshot',
      observedAt: lstatSync(file).mtime.toISOString(),
    });
    writeFileSync(file, '{');
    const broken = snapshot();
    expect((await get('reminders')).json().availability).toBe('unavailable');
    expect(snapshot()).toEqual(broken);
  } finally {
    await server.close();
  }
}, 20000);
