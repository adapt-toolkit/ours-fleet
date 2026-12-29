import { agentId } from '../fixtures/agent-id.mjs';
import { it, expect, vi } from 'vitest';
import { join } from 'node:path';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { writeMember } from '../../src/supervisor/catalog.js';
import { randomUUID } from 'node:crypto';
import { AgentOursRuntime } from '../../src/agent-ours/runtime.js';

const cid = 'c'.repeat(64);
const contact = (remote: string, type = 'human', principalCid = cid) => ({
  name: 'Friend',
  introducedAs: remote,
  principalName: 'fixture@host',
  principalCid,
  bio: 'A long public text',
  address: agentId(remote) + '@' + principalCid,
  type,
});
const one = contact('Zoë'),
  two = contact('zoë', 'agent');
const stamp = '2026-01-02T03:04:05.000Z';

it('reads every external contact and actor-specific activity only, without channel mutations or history access', async () => {
  // Another computer's Messenger and room are applications; a local agent, Messenger and room share this principal.
  const own = 'a'.repeat(64),
    messenger = { ...contact('messenger', 'application'), name: 'Nina Petrova', introducedAs: 'Nina Petrova' },
    room = contact('Room', 'application');
  const internal = [contact('Worker', 'agent', own), contact('Local Messenger', 'application', own), contact('Local room', 'application', own), contact('Removed worker', 'agent', own)];
  const records = [one, two, messenger, room, ...internal, { ...contact('invalid'), address: 'not an address' }];
  const client = {
    listIdentities: async () => [
      { name: 'Analyst', address: agentId('Analyst') + '@' + 'a'.repeat(64) },
      { name: 'Worker', address: internal[0]!.address },
    ],
    listContacts: async () => ({ contacts: records }),
    getContactActivity: async () => ({
      activity: {
        [one.address]: { at: stamp },
        [two.address]: { unavailable: true },
        [room.address]: { at: stamp },
      },
    }),
  };
  const release = vi.fn();
  const runtime = Object.assign(Object.create(AgentOursRuntime.prototype), {
    deps: { client },
    state: {
      name: 'Analyst',
      cid: agentId('Analyst') + '@' + 'a'.repeat(64),
      generation: 1,
      instance: 'instance',
    },
    admit: async () => release,
    verify: async () => {},
  });
  const result = await runtime.readChannelContacts();
  expect(result.incomplete).toBe(true);
  expect(result.contacts.map((c: any) => [c.address, c.at])).toEqual([
    [one.address, stamp],
    [two.address, null],
    [messenger.address, null],
    [room.address, stamp],
  ]);
  expect(result.contacts.find((c: any) => c.address === messenger.address)).toMatchObject({ name: 'Nina Petrova', type: 'application' });
  for (const row of internal) expect(JSON.stringify(result)).not.toContain(row.address);
  expect(release).toHaveBeenCalledOnce();
});

it('limits discovery to the active authenticated source and rechecks revisions on every page and late completion', async () => {
  const { home, first, second, ready } = await provision();
  const boundary = { origin: 'http://127.0.0.1:49275', host: '127.0.0.1:49275' };
  const auth = new WebAuth(
    boundary.origin,
    boundary.host,
    Date.now,
    new TrustedDeviceStore(join(home, 'web')),
  );
  const identity = {
    name: 'Analyst',
    address: first.runtime.cid,
    generation: 1,
    instance: first.state.instance,
  };
  const contacts = [
    { ...one, at: stamp },
    two,
    ...Array.from({ length: 118 }, (_, i) => contact('e' + i)),
  ];
  const channelContacts = vi.fn(async () => ({ identity, contacts }));
  const control = {
    describe: async () => ({ features: ['agent_correspondence', 'channel_contacts'] }),
    agentContacts: vi.fn(),
    agentHistory: vi.fn(),
    channelContacts,
  };
  let hanging = false,
    aborts = 0;
  const stall = async (signal?: AbortSignal) =>
    new Promise((_, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          aborts++;
          reject(Error());
        },
        { once: true },
      );
    });
  const server = await buildWebServer(
    {
      repository: {
        list: async () => ['Analyst', 'Reader'].map((id) => ({ id, lifetime: 'permanent' })),
      },
      session: async (id: string) =>
        id === 'Analyst' ? control : { ...control, channelContacts: hanging ? stall : undefined },
    } as any,
    boundary,
    { auth },
  );
  try {
    const get = (url: string, headers: any) =>
      server.app.inject({ url: '/api/v1/channels/' + url, headers });
    expect((await get('sources', boundary)).statusCode).toBe(401);
    const login = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: { ...boundary, authorization: 'Bootstrap ' + auth.bootstrapSecret },
    });
    const headers = {
      ...boundary,
      cookie: []
        .concat(login.headers['set-cookie'] as never)
        .map((v: string) => v.split(';')[0])
        .join('; '),
    };
    const sources = await get('sources', headers);
    expect(sources.statusCode).toBe(200);
    expect(sources.body).not.toContain(first.state.instance);
    expect(sources.body).not.toContain(first.runtime.capability);
    const [a, b] = sources.json().sources;
    expect([a.roleId, b.roleId]).toEqual(['Analyst', 'Reader']);
    expect(channelContacts).not.toHaveBeenCalled();
    const read = (target: any, suffix = '') =>
      get(target.roleId + '/contacts?revision=' + target.revision + suffix, headers);
    expect((await read(b)).statusCode).toBe(503);
    await ready('Existing', agentId('Existing') + '@' + 'd'.repeat(64));
    await ready('Assistant', agentId('Assistant') + '@' + 'e'.repeat(64));
    const stuck = (await get('sources', headers))
      .json()
      .sources.filter((r: any) => r.roleId !== 'Analyst');
    expect(stuck).toHaveLength(3);
    hanging = true;
    const pending = stuck.flatMap((s: any) => [read(s), read(s)]);
    const healthy = await read(a);
    expect(healthy.statusCode).toBe(200);
    expect((await Promise.all(pending)).every((r) => r.statusCode === 503)).toBe(true);
    expect(aborts).toBe(3);
    hanging = false;
    channelContacts.mockClear();
    const parallel = await Promise.all(Array.from({ length: 6 }, () => read(a)));
    expect(parallel.map((r) => r.statusCode)).toEqual(Array(6).fill(200));
    expect(channelContacts).toHaveBeenCalledOnce();
    const page = await read(a);
    expect(page.statusCode).toBe(200);
    expect(page.json().items).toHaveLength(50);
    // Pages are ordered by address, which carries no name.
    const ordered = contacts.map((c) => c.address).sort();
    expect(page.json().items.map((r: any) => r.peer)).toEqual(ordered.slice(0, 50));
    const next = '&cursor=' + page.json().nextCursor;
    expect((await read(a, next)).json().items).toHaveLength(50);
    expect((await read(a, next + 'x')).statusCode).toBe(409);
    Object.assign(contacts.at(-1)!, { at: '2026-03-01T00:00:00.000Z' });
    const newer = await read(a, next);
    expect(newer.statusCode).toBe(200);
    const end = await read(a, '&cursor=' + newer.json().nextCursor);
    expect(end.json().nextCursor).toBeNull();
    expect(
      new Set([...page.json().items, ...newer.json().items, ...end.json().items].map((r) => r.peer))
        .size,
    ).toBe(120);
    expect(
      [...page.json().items, ...newer.json().items, ...end.json().items].find((r) => r.peer === one.address),
    ).toEqual({
      peer: one.address, name: 'Friend', introducedAs: 'Zoë', principalName: 'fixture@host', at: stamp, type: 'human',
    });
    channelContacts.mockResolvedValueOnce({ identity, contacts: [...contacts, { ...contact('x'), address: 'Zoë@' + cid }] });
    const malformed = await read(a);
    expect(malformed.statusCode).toBe(200);
    expect(malformed.json().incomplete).toBe(true);
    contacts.pop();
    expect((await read(a, next)).statusCode).toBe(409);
    channelContacts.mockResolvedValueOnce({
      identity: { ...identity, address: second.runtime.cid },
      contacts,
    });
    expect((await read(a)).statusCode).toBe(409);
    channelContacts.mockImplementationOnce(async () => {
      writeMember({ ...first.member, generation: randomUUID() });
      return { identity, contacts };
    });
    const late = await read(a);
    expect(late.statusCode).toBe(409);
    expect(late.body).not.toContain(one.address);
    expect((await read(a)).statusCode).toBe(409);
    writeMember({ ...second.member, desired: 'stopped' });
    expect(
      (await get('sources', headers)).json().sources.find((s: any) => s.roleId === 'Reader')
        ?.available,
    ).toBe(false);
    expect(control.agentHistory).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});

it('lists and opens the remote Messenger of a person like any other external channel, and never a local identity', async () => {
  const { fixture } = await import('./channel-fixture.js');
  const f = await fixture();
  try {
    const messenger = contact('messenger', 'application'), room = contact('Room', 'application');
    const local = contact('Local Messenger', 'application', f.s.address.split('@')[1]);
    f.a.channelContacts.mockResolvedValue({ identity: f.a.identity, contacts: [messenger, room, one, local] } as any);
    const listed = await f.get(f.s.roleId + '/contacts?revision=' + f.s.revision);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items.map((r: any) => [r.peer, r.type]).sort()).toEqual(
      [[messenger.address, 'application'], [room.address, 'application'], [one.address, 'human']].sort(),
    );
    const read = await f.read(f.s, messenger.address);
    expect(read.statusCode).toBe(200);
    expect(read.json().items).toHaveLength(1);
    expect((await f.read(f.s, local.address)).statusCode).toBe(409);
  } finally {
    await f.server.close();
  }
});
