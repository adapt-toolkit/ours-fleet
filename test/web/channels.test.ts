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
  remote,
  name: 'Friend',
  principalCid,
  address: remote + '@' + principalCid,
  type,
});
const one = contact('Zoë'),
  two = contact('zoë', 'agent');
const stamp = '2026-01-02T03:04:05.000Z';

it('reads external contacts and actor-specific activity only, without channel mutations or history access', async () => {
  const internal = contact('Worker', 'agent'),
    room = contact('Room', 'application');
  const records = [one, two, internal, room];
  const client = {
    listIdentities: async () => [
      { name: 'Analyst', principalCid: 'a'.repeat(64) },
      { name: 'Worker', principalCid: cid },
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
      cid: 'Analyst@' + 'a'.repeat(64),
      generation: 1,
      instance: 'instance',
    },
    admit: async () => release,
    verify: async () => {},
  });
  const result = await runtime.readChannelContacts();
  expect(result.contacts.map((c: any) => [c.address, c.at])).toEqual([
    [one.address, stamp],
    [two.address, null],
  ]);
  expect(JSON.stringify(result)).not.toContain('Worker');
  expect(JSON.stringify(result)).not.toContain('Room');
  expect(release).toHaveBeenCalledOnce();
});

it('limits discovery to the active authenticated source and rechecks revisions on every page and late completion', async () => {
  const { home, first, second } = await provision();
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
    ...Array.from({ length: 52 }, (_, i) => contact('e' + i)),
  ];
  const channelContacts = vi.fn(async () => ({ identity, contacts }));
  const control = {
    describe: async () => ({ features: ['agent_correspondence', 'channel_contacts'] }),
    agentContacts: vi.fn(),
    agentHistory: vi.fn(),
    channelContacts,
  };
  const server = await buildWebServer(
    {
      repository: {
        list: async () => ['Analyst', 'Reader'].map((id) => ({ id, lifetime: 'permanent' })),
      },
      session: async (id: string) =>
        id === 'Analyst' ? control : { ...control, channelContacts: undefined },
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
    const page = await read(a);
    expect(page.statusCode).toBe(200);
    expect(page.json().items).toHaveLength(50);
    expect(page.json().items[0]).toMatchObject({ peer: one.address, at: stamp });
    const next = '&cursor=' + page.json().nextCursor;
    expect((await read(a, next)).json().items).toHaveLength(4);
    expect((await read(a, next + 'x')).statusCode).toBe(409);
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
