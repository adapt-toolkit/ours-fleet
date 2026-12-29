import { agentId } from '../fixtures/agent-id.mjs';
import { activateAgentChat } from '../../src/assistant-chat/agent-scope.js';
import { vi } from 'vitest';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { join } from 'node:path';

const cid = 'c'.repeat(64),
  remote = 'Zoë',
  peer = agentId(remote) + '@' + cid;
const contacts = [remote, 'zoë'].map((name) => ({
  name,
  introducedAs: name,
  address: agentId(name) + '@' + cid,
  principalCid: cid,
  type: 'human',
}));
const row = (seq: number, name = remote) => rowOf(seq, agentId(name));
const rowOf = (seq: number, id: string) => ({
  peer: { agent_id: id, id: cid, address: id + '@' + cid },
  peer_agent_id: id,
  seq,
  date: '2026-01-01T00:00:00.000Z',
  direction: 'in',
  message_kind: 'text',
  text: 'authorized text',
  wire_id: 'private-id',
  blob_path: '/private/path',
});
export async function fixture(assistant = false) {
  const { home, first, second, ready } = await provision();
  const user = assistant ? await ready('Assistant', agentId('Assistant') + '@' + 'e'.repeat(64)) : first;
  if (assistant) {
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
    activateAgentChat(user.runtime, user.member);
  }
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
      items: [rowOf((q.before_seq || 99) - 1, q.peer_agent_id)],
      next_cursor: null,
    }));
    return { identity, agentContacts: vi.fn(), agentHistory, channelContacts };
  };
  const a = make(user),
    b = make(second);
  const server = await buildWebServer(
    { session: async (id: string) => (id === user.member.name ? a : b) } as any,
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
  const sources = (await get('sources')).json().sources;
  const s = sources.find((r: any) => r.roleId === user.member.name),
    t = sources.find((r: any) => r.roleId === 'Reader');
  const read = (target = s, value = peer, extra = '') =>
    get(
      target.roleId +
        '/history?revision=' +
        target.revision +
        '&peer=' +
        encodeURIComponent(value) +
        extra,
    );
  return {
    a,
    b,
    s,
    t,
    first,
    read,
    get,
    server,
    headers: { ...headers, 'x-csrf-token': login.json().csrfToken },
  };
}
export { cid, remote, peer, contacts, row, rowOf };
