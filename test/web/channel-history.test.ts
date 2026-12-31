import { agentId } from '../fixtures/agent-id.mjs';
import { expect, it } from 'vitest';
import { AgentOursRuntime } from '../../src/agent-ours/runtime.js';
import type { AgentHistoryQuery } from '../../src/agent-ours/correspondence.js';
import { cid, contacts, fixture, row } from './channel-fixture.js';

it('reads both directions in Channels and agent contacts without folding identities on a shared CID', async () => {
  const f = await fixture();
  try {
    const peers = contacts.map((contact, i) => ({...contact, type: i ? 'agent' : 'human'}));
    f.a.channelContacts.mockResolvedValue({identity: f.a.identity, contacts: peers});
    const rows = [7, 6, 5, 4, 3, 2, 1].map(seq => ({
      ...row(seq, peers[seq === 3 || seq === 6 ? 1 : 0].name),
      direction: [7, 6, 5, 4].includes(seq) ? 'out' : 'in',
    }));
    const client = {
      listHistory: async (q: AgentHistoryQuery) => ({
        items: rows.filter(r => q.peer_cid === cid.toUpperCase() && q.peer_agent_id === r.peer_agent_id),
        next_cursor: null,
      }),
    };
    const runtime = Object.assign(Object.create(AgentOursRuntime.prototype), {
      deps: {client},
      state: {name: f.s.roleId, cid: f.first.runtime.cid, generation: f.first.state.generation},
      admit: async () => () => {},
      verify: async () => {},
    });
    f.a.agentHistory.mockImplementation(q => runtime.readHistory(q));
    for (const peer of peers) {
      const expected = rows.filter(r => r.peer_agent_id === agentId(peer.name)).map(r => [r.seq, r.direction]);
      const channel = await f.read(f.s, peer.address);
      const contact = await f.server.app.inject({
        url: '/api/v1/roles/Analyst/messages?peer_cid=' + cid + '&peer_agent_id=' + agentId(peer.name),
        headers: f.headers,
      });
      for (const result of [channel, contact]) {
        expect(result.statusCode).toBe(200);
        expect(result.json().items.map((r: any) => [r.seq, r.direction])).toEqual(expected);
      }
    }
  } finally { await f.server.app.close(); }
});
