import { agentId } from '../fixtures/agent-id.mjs';
import { it, expect } from 'vitest';
import { writeMember } from '../../src/supervisor/catalog.js';
import { fixture, cid, remote, peer, contacts, row, rowOf } from './channel-fixture.js';
it('pins history and cursors to one source and verified peer, including case twins and identical sequence numbers', async () => {
  const { a, s, t, read, server } = await fixture();
  try {
    expect((await read(s, agentId('other') + '@' + cid)).statusCode).toBe(409);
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
        peer_agent_id: agentId(remote),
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
        peer_agent_id: agentId(remote),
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
      { items: [{ ...row(4), peer_agent_id: agentId('zoë') }] },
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
      introducedAs: name,
      address: agentId(name) + '@' + cid,
      principalCid: cid,
      type: 'human',
    }));
    const calls: string[] = [];
    a.channelContacts.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 140));
      return { identity: a.identity, contacts: [...contacts, ...records] };
    });
    a.agentHistory.mockImplementation(async (q) => {
      calls.push(q.peer_agent_id);
      return { identity: a.identity, items: [rowOf(1, q.peer_agent_id)], next_cursor: null };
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
    expect(calls.indexOf(agentId(remote))).toBeLessThan(calls.indexOf(agentId('p2')));
    expect((await read(s, peer, '&preview=batch&peer=bad%40' + cid)).statusCode).toBe(409);
  } finally {
    await server.close();
  }
});

it('rechecks a discussion from an old page without opening unrelated history', async () => {
  const { s, a, read, server } = await fixture();
  try {
    const reply = await read(s, peer, '&seq=4');
    expect(reply.statusCode).toBe(200);
    expect(reply.json().items.map((item: any) => item.seq)).toEqual([4]);
    expect(a.agentHistory).toHaveBeenLastCalledWith(
      { peer_cid: cid, peer_agent_id: agentId(remote), limit: 1, before_seq: 5 },
      expect.any(AbortSignal),
    );
    for (const suffix of [
      '4&preview=true',
      '4&cursor=1',
      '0',
      '1e3',
      '1.0000000000000002',
      '4&seq=2',
      '9007199254740991',
    ]) {
      expect((await read(s, peer, '&seq=' + suffix)).statusCode).toBe(409);
    }
    a.agentHistory.mockResolvedValueOnce({
      identity: a.identity,
      items: [row(3)],
      next_cursor: null,
    });
    expect((await read(s, peer, '&seq=4')).json().items).toEqual([]);
    a.channelContacts.mockResolvedValueOnce({ identity: a.identity, contacts: [] });
    expect((await read(s, peer, '&seq=4')).statusCode).toBe(409);
  } finally {
    await server.close();
  }
});
