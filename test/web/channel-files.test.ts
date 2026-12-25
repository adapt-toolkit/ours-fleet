import { it, expect, vi } from 'vitest';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { writeMember } from '../../src/supervisor/catalog.js';
import { join } from 'node:path';

const cid = 'c'.repeat(64),
  remote = 'Zoë',
  peer = remote + '@' + cid;
const contacts = [remote, 'zoë'].map((name) => ({
  name,
  remote: name,
  address: name + '@' + cid,
  principalCid: cid,
  type: 'human',
}));
const row = (seq: number, name = remote) => ({
  peer: { identity: name, id: cid, address: name + '@' + cid },
  peer_identity: name,
  seq,
  date: '2026-01-01T00:00:00.000Z',
  direction: 'in',
  message_kind: 'text',
  text: 'authorized text',
  wire_id: 'private-id',
  blob_path: '/private/path',
});
async function fixture() {
  const { home, first, second } = await provision();
  const boundary = { origin: 'http://127.0.0.1:49275', host: '127.0.0.1:49275' };
  const auth = new WebAuth(
    boundary.origin,
    boundary.host,
    Date.now,
    new TrustedDeviceStore(join(home, 'web')),
  );
  const make = (user: typeof first) => {
    const identity = {
      name: user.member.name,
      address: user.runtime.cid,
      generation: user.state.generation,
      instance: user.state.instance,
    };
    const channelContacts = vi.fn(async () => ({ identity, contacts }));
    const agentHistory = vi.fn(async (q: any): Promise<any> => ({
      identity,
      items: [row((q.before_seq || 99) - 1, q.peer_identity)],
      next_cursor: null,
    }));
    return { identity, agentContacts: vi.fn(), agentHistory, channelContacts };
  };
  const a = make(first),
    b = make(second);
  const server = await buildWebServer(
    { session: async (id: string) => (id === 'Analyst' ? a : b) } as any,
    boundary,
    { auth },
  );
  const login = await server.app.inject({
    method: 'POST',
    url: '/api/v1/auth/exchange',
    headers: { ...boundary, authorization: 'Bootstrap ' + auth.bootstrapSecret },
  });
  const headers = {
    ...boundary,
    cookie: [login.headers['set-cookie']]
      .flat()
      .map((x) => x!.split(';')[0])
      .join('; '),
  };
  const get = (url: string) => server.app.inject({ url: '/api/v1/channels/' + url, headers });
  const [s, t] = (await get('sources')).json().sources;
  const read = (target = s, value = peer, extra = '') =>
    get(
      target.roleId +
        '/history?revision=' +
        target.revision +
        '&peer=' +
        encodeURIComponent(value) +
        extra,
    );
  return { a, b, s, t, first, read, get, server };
}
it('pins history and cursors to one source and verified peer, including case twins and identical sequence numbers', async () => {
  const { a, s, t, read, server } = await fixture();
  try {
    expect((await read(s, 'other@' + cid)).statusCode).toBe(409);
    expect(a.agentHistory).not.toHaveBeenCalled();
    a.agentHistory.mockResolvedValueOnce({
      identity: a.identity,
      items: Array.from({ length: 50 }, (_, i) => row(99 - i)),
      next_cursor: 50,
    });
    const page = await read();
    expect(page.statusCode).toBe(200);
    expect(a.agentHistory).toHaveBeenCalledWith(
      {
        peer_cid: cid,
        peer_identity: remote,
        limit: 50,
      },
      expect.any(AbortSignal),
    );
    expect(page.json().items).toHaveLength(50);
    expect(page.json().source).toEqual(s);
    expect(page.json().peer).toBe(peer);
    const next = '&cursor=' + page.json().nextCursor;
    expect((await read(s, peer, next)).json().items[0].seq).toBe(49);
    expect((await read(t, peer, next)).statusCode).toBe(409);
    expect((await read(s, contacts[1].address, next)).statusCode).toBe(409);
    expect((await read(t)).json().items[0].seq).toBe(98);
    expect((await read(s, peer, '&preview=true')).statusCode).toBe(200);
    expect(a.agentHistory).toHaveBeenLastCalledWith(
      {
        peer_cid: cid,
        peer_identity: remote,
        limit: 1,
      },
      expect.any(AbortSignal),
    );
  } finally {
    await server.close();
  }
});
it('refuses mismatched, reordered and late responses after contact loss or source suspension', async () => {
  const { a, first, read, server } = await fixture();
  try {
    for (const data of [
      { items: [row(4, 'zoë')] },
      { items: [{ ...row(4), peer_identity: 'zoë' }] },
      { items: [{ ...row(4), peer: { ...row(4).peer, id: 'b'.repeat(64) } }] },
      { items: [row(1), row(2)] },
      { identity: { ...a.identity, generation: 2 } },
      { next_cursor: 999 },
    ]) {
      a.agentHistory.mockResolvedValueOnce({
        identity: a.identity,
        items: [row(1)],
        next_cursor: null,
        ...data,
      });
      const result = await read();
      expect(result.statusCode).toBe(409);
      expect(result.body).not.toContain('authorized text');
    }
    a.agentHistory.mockImplementationOnce(async () => {
      a.channelContacts.mockResolvedValueOnce({ identity: a.identity, contacts: [] });
      return { identity: a.identity, items: [row(1)], next_cursor: null };
    });
    expect((await read()).statusCode).toBe(409);
    a.agentHistory.mockImplementationOnce(async () => {
      writeMember({ ...first.member, desired: 'stopped' });
      return { identity: a.identity, items: [row(1)], next_cursor: null };
    });
    expect((await read()).statusCode).toBe(409);
  } finally {
    await server.close();
  }
});
it('never exposes file paths, file ids or content through an unproven attachment', async () => {
  const { a, read, get, server } = await fixture();
  try {
    a.agentHistory.mockResolvedValueOnce({
      identity: a.identity,
      items: [{ ...row(5), message_kind: 'file', filename: 'private-name', body: 'private bytes' }],
      next_cursor: null,
    });
    const result = await read();
    expect(result.statusCode).toBe(200);
    expect(result.json().items[0]).toEqual({
      seq: 5,
      date: row(5).date,
      direction: 'in',
      attachment: 'unavailable',
    });
    expect(result.body).not.toMatch(/private|authorized text/);
    expect((await get('Analyst/files/private-id')).statusCode).toBe(404);
  } finally {
    await server.close();
  }
});

it('keeps older messages reachable after an oversize or unsupported row', async () => {
  const { a, read, server } = await fixture();
  try {
    const big = '🙂'.repeat(65000);
    a.agentHistory.mockResolvedValueOnce({
      identity: a.identity,
      items: [row(4), { ...row(3), text: big }, { ...row(2), message_kind: 'future' }, row(1)],
      next_cursor: null,
    });
    const page = await read();
    expect(page.statusCode).toBe(200);
    expect(Buffer.byteLength(page.body)).toBeLessThan(128 * 1024);
    const items = page.json().items;
    expect(items.map((r: any) => r.seq)).toEqual([4, 3, 2, 1]);
    expect(items[1].truncated).toBe(true);
    expect(items[1].text.length).toBeGreaterThan(0);
    expect(items[1].text.endsWith('🙂')).toBe(true);
    expect(items[2].unsupported).toBe(true);
    expect(items[2].text).toBeUndefined();
    expect(page.json().filesIncluded).toBe(false);
  } finally {
    await server.close();
  }
});
it('batches twenty latest previews between two directory proofs, prioritizing an open history', async () => {
  const { a, read, s, server } = await fixture();
  try {
    const peers = Array.from({ length: 20 }, (_, i) => 'p' + i);
    const records = peers.map((name) => ({
      name,
      remote: name,
      address: name + '@' + cid,
      principalCid: cid,
      type: 'human',
    }));
    const calls: string[] = [];
    a.channelContacts.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 140));
      return { identity: a.identity, contacts: [...contacts, ...records] };
    });
    a.agentHistory.mockImplementation(async (q) => {
      calls.push(q.peer_identity);
      return { identity: a.identity, items: [row(1, q.peer_identity)], next_cursor: null };
    });
    const batch = (subset: typeof records) =>
      read(
        s,
        subset[0].address,
        '&preview=batch' +
          subset
            .slice(1)
            .map((r) => '&peer=' + encodeURIComponent(r.address))
            .join(''),
      );
    const start = Date.now();
    const list = await batch(records);
    expect(list.statusCode).toBe(200);
    expect(list.json().previews.map((p: any) => p.peer)).toEqual(records.map((r) => r.address));
    expect(a.channelContacts).toHaveBeenCalledTimes(2);
    expect(a.agentHistory).toHaveBeenCalledTimes(20);
    expect(a.agentHistory.mock.calls.every(([q]) => q.limit === 1)).toBe(true);
    console.log('20 previews, 140ms contact read, elapsed ms', Date.now() - start);
    calls.length = 0;
    const results = await Promise.all([
      batch(records.slice(0, 2)),
      batch(records.slice(2, 4)),
      read(),
    ]);
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(calls.indexOf(remote)).toBeLessThan(calls.indexOf('p2'));
    expect((await read(s, peer, '&preview=batch&peer=bad%40' + cid)).statusCode).toBe(409);
  } finally {
    await server.close();
  }
});
