import { it, expect, vi } from 'vitest';
import { fixture, peer, contacts, row } from './channel-fixture.js';
import { openChat } from '../../src/assistant-chat/store.js';
import { drainOwner, queueOwner } from '../../src/assistant-chat/delivery.js';
import { resolveAgentChat } from '../../src/assistant-chat/agent-scope.js';
import { stateRoot } from '../../src/paths.js';
import { writeMember } from '../../src/supervisor/catalog.js';

async function setup(assistant = false) {
  const { a, s, first, read, server, headers } = await fixture(assistant);
  const path = (role: string) =>
    role === 'Assistant' ? '/api/v1/assistant-chat' : '/api/v1/agents/' + role + '/personal';
  const capability = async (role: string) =>
    (await server.app.inject({ url: path(role) + '/capabilities', headers })).json();
  const selected = (await read()).json().items[0];
  const reference = {
    roleId: s.roleId,
    instance: s.instance,
    revision: s.revision,
    peer,
    seq: selected.seq,
    proof: selected.proof,
  };
  const send = async (ref: unknown = reference, role = s.roleId, key = 'one', extra = {}) =>
    server.app.inject({
      method: 'POST',
      url: path(role) + '/messages/channel',
      headers,
      payload: {
        ...(await capability(role)),
        key,
        text: 'Check privately',
        reference: ref,
        ...extra,
      },
    });
  const binding = resolveAgentChat(s.roleId, true).binding!;
  const port = {
    generation: () => 'generation',
    lookup: () => undefined,
    submit: vi.fn(async (_input: any) => ({ promptId: 'accepted' })),
    channel: a,
  };
  const view = async (suffix: string, role = s.roleId) => {
    const { scopeToken, generation, instance } = await capability(role);
    const query = new URLSearchParams({ scopeToken, generation: String(generation), instance });
    return server.app.inject({ url: path(role) + '/messages' + suffix + '?' + query, headers });
  };
  return { a, first, server, reference, send, binding, port, view };
}
it('pins a private discussion to a verified message and personal recipient, including retry and reopen', async () => {
  const { a, server, reference, send, binding, port } = await setup();
  try {
    const result = await send();
    expect(result.statusCode, result.body).toBe(200);
    expect(reference.proof).toMatch(/^[a-f0-9]{64}$/);
    expect((await send()).json()).toEqual(result.json());
    const db = openChat(stateRoot());
    try {
      expect(db.pending(binding.scope, 'owner')).toEqual([]);
      expect(db.page(binding.scope, {}).items.map((x) => x.text)).toEqual(['Check privately']);
    } finally {
      db.close();
    }
    const reopened = openChat(stateRoot());
    try {
      a.channelContacts.mockClear();
      await drainOwner(reopened, binding, port);
      expect(a.channelContacts).toHaveBeenCalledTimes(2);
      expect(port.submit).toHaveBeenCalledTimes(1);
      const request = port.submit.mock.calls[0][0];
      expect(request.expectedIdentityCid).toBe(binding.cid);
      expect(request.text).toContain('Check privately');
      expect(request.text).toContain(peer);
      expect(request.text).toContain('98');
      expect(request.text).not.toMatch(/authorized text|private-id|private\/path/);
      expect(reopened.db.prepare('select id from jobs where scope=?').all(binding.scope)).toEqual(
        [],
      );
    } finally {
      reopened.close();
    }
  } finally {
    await server.close();
  }
});
it('rejects unknown fields, wrong agent, identity twins, stale messages, bytes and a changed target before commit', async () => {
  const { a, first, server, reference, send, binding } = await setup();
  try {
    expect((await send(reference, 'Reader')).statusCode).toBe(409);
    for (const other of [
      { peer: contacts[1].address },
      { seq: 97 },
      { proof: 'f'.repeat(64) },
      { instance: 'changed' },
      { revision: 'stale' },
      { path: '/tmp/unknown' },
    ]) {
      expect([400, 409]).toContain((await send({ ...reference, ...other })).statusCode);
    }
    expect((await send(reference, undefined, 'bad', { attachment_ids: ['file'] })).statusCode).toBe(
      400,
    );
    a.agentHistory.mockResolvedValueOnce({
      identity: a.identity,
      items: [{ ...row(98), text: 'new' }],
      next_cursor: null,
    });
    expect((await send()).statusCode).toBe(409);
    a.agentHistory.mockImplementationOnce(async () => {
      writeMember({ ...first.member, desired: 'stopped' });
      return { identity: a.identity, items: [row(98)], next_cursor: null };
    });
    expect((await send()).statusCode).toBe(409);
    const db = openChat(stateRoot());
    try {
      expect(db.page(binding.scope, {}).items).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    await server.close();
  }
});
it('never sends after revocation while queued or during final verification', async () => {
  const { a, server, send, binding, port } = await setup();
  try {
    expect((await send()).statusCode).toBe(200);
    const db = openChat(stateRoot());
    try {
      a.channelContacts
        .mockResolvedValueOnce({ identity: a.identity, contacts })
        .mockResolvedValueOnce({ identity: a.identity, contacts: [] });
      await drainOwner(db, binding, port);
      expect(port.submit).not.toHaveBeenCalled();
      expect(db.page(binding.scope, {}).items[0].delivery).toBe('failed');
      await drainOwner(db, binding, port);
      expect(port.submit).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  } finally {
    await server.close();
  }
});

it('uses the Assistant route and rejects a different message with the same idempotency key', async () => {
  const { server, reference, send, binding, port } = await setup(true);
  try {
    const result = await send();
    expect(result.statusCode, result.body).toBe(200);
    const db = openChat(stateRoot());
    try {
      expect(() =>
        db.commit(binding.scope, { side: 'owner', key: 'one', text: 'Check privately' }),
      ).toThrow('idempotency_conflict');
      await drainOwner(db, { scope: binding.scope, cid: binding.cid, since: 0 }, port);
      expect(port.submit).toHaveBeenCalledTimes(1);
      expect(port.submit.mock.calls[0][0].expectedIdentityCid).toBe(binding.cid);
      expect(reference.roleId).toBe('Assistant');
    } finally {
      db.close();
    }
  } finally {
    await server.close();
  }
});
it('revalidates the source on delivery retries and requires a current supervisor', async () => {
  const { server, send, binding, port, a } = await setup();
  try {
    expect((await send()).statusCode).toBe(200);
    const db = openChat(stateRoot());
    try {
      port.submit.mockRejectedValueOnce(Error('lost receipt'));
      await drainOwner(db, binding, port);
      expect(port.submit).toHaveBeenCalledTimes(1);
      db.db.prepare('UPDATE jobs SET due=0 WHERE scope=?').run(binding.scope);
      a.agentHistory.mockResolvedValueOnce({ identity: a.identity, items: [], next_cursor: null });
      await drainOwner(db, binding, port);
      expect(port.submit).toHaveBeenCalledTimes(1);
      expect((await send(undefined, undefined, 'key-two')).statusCode).toBe(200);
      await drainOwner(db, binding, { ...port, channel: undefined });
      expect(port.submit).toHaveBeenCalledTimes(1);
      expect(db.page(binding.scope, {}).items.map((x) => x.delivery)).toEqual(['failed', 'failed']);
    } finally {
      db.close();
    }
  } finally {
    await server.close();
  }
});

it('retries a transient source timeout with the original reference, and expires a prolonged outage', async () => {
  const { server, send, binding, port, a } = await setup();
  const db = openChat(stateRoot());
  const now = vi.spyOn(Date, 'now');
  try {
    expect((await send()).statusCode).toBe(200);
    a.channelContacts.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
    await drainOwner(db, binding, port);
    expect(db.page(binding.scope, {}).items[0].delivery).toBe('saved');
    expect(port.submit).not.toHaveBeenCalled();
    const start = Date.now();
    now.mockReturnValue(start + 3000);
    await drainOwner(db, binding, port);
    expect(port.submit).toHaveBeenCalledTimes(1);
    expect((await send(undefined, undefined, 'key-two')).statusCode).toBe(200);
    a.channelContacts.mockRejectedValue(
      Object.assign(Error('offline'), { code: 'control_unavailable' }),
    );
    await drainOwner(db, binding, port);
    now.mockReturnValue(start + 310000);
    await drainOwner(db, binding, port);
    expect(port.submit).toHaveBeenCalledTimes(1);
    expect(db.page(binding.scope, {}).items.find((x) => x.delivery === 'failed')).toBeTruthy();
  } finally {
    now.mockRestore();
    db.close();
    await server.close();
  }
});

it('retains a private reference after delivery and resolves it only for the same authorized thread', async () => {
  const { server, send, binding, port, a, view } = await setup();
  try {
    const { message_id } = (await send()).json();
    const db = openChat(stateRoot());
    try {
      await drainOwner(db, binding, port);
    } finally {
      db.close();
    }
    const list = await view('');
    expect(list.json().items[0].discussion).toBe(true);
    expect(list.body).not.toContain(peer);
    const suffix = '/' + message_id + '/channel';
    const restored = await view(suffix);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toEqual({ name: 'Zoë', peer, seq: 98 });
    expect((await view(suffix, 'Reader')).statusCode).toBe(404);
    a.channelContacts.mockResolvedValue({ identity: a.identity, contacts: [] });
    const revoked = await view(suffix);
    expect(revoked.statusCode).toBe(409);
    expect(revoked.body).not.toContain(peer);
  } finally {
    await server.close();
  }
});

it('allows ordinary messages past a delayed channel check without submitting the discussion twice', async () => {
  const { server, send, binding, port, a } = await setup();
  const db = openChat(stateRoot());
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    expect((await send()).statusCode).toBe(200);
    a.channelContacts.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
    await drainOwner(db, binding, port);
    queueOwner(db, binding, { key: 'next-normal', text: 'urgent' });
    await drainOwner(db, binding, port);
    expect(port.submit.mock.calls.map(([p]) => p.text)).toEqual(['urgent']);
    now.mockReturnValue(Date.now() + 1100);
    await drainOwner(db, binding, port);
    await drainOwner(db, binding, port);
    expect(port.submit).toHaveBeenCalledTimes(2);
    expect(port.submit.mock.calls[1][0].text).toContain('Check privately');
  } finally {
    now.mockRestore();
    db.close();
    await server.close();
  }
});
