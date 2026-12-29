import { agentId } from './fixtures/agent-id.mjs';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentOursRuntime } from '../src/agent-ours/runtime.js';
import { RuntimeController } from '../src/agent-ours/controller.js';
import { RuntimeJournal } from '../src/agent-ours/state.js';
import type { OursClient } from '@ours.network/sdk/client';

const principalCid = 'a'.repeat(64);
const address = `${agentId('Agent')}@${principalCid}`;

function fixture(options: { temporary?: boolean; releaseFails?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-runtime-test-'));
  const journal = new RuntimeJournal(root);
  const events: string[] = [];
  let time = 0;
  let cid: string | undefined;
  const assignment = {
    instance: 'instance',
    generation: 1,
    daemon: 'daemon',
    name: 'Agent',
    firstName: 'Agent',
    lifetime: options.temporary ? ('temporary' as const) : ('permanent' as const),
    action: 'action',
    allowCreate: true,
  };
  const client = {
    listIdentities: async () => [],
    createIdentity: async () => {
      events.push('create');
      cid = address;
      return { info: { address: cid, name: 'Agent', type: 'agent', principal: 'default', principalCid } };
    },
    createTemporaryIdentity: async () => {
      events.push('create-temp');
      cid = address;
      return { info: { address: cid, name: 'Agent', type: 'agent', principal: 'default', principalCid } };
    },
    currentIdentity: async () => ({
      name: 'Agent',
      address: cid, principal: 'default', principalCid, type: 'agent',
      temporary: !!options.temporary,
    }),
    releaseLease: async () => {
      events.push('release');
      if (options.releaseFails) throw Error('partial');
      return {
        released: ['Agent'],
        closed: options.temporary ? ['Agent'] : [],
        attempted: 0,
        notified: 0,
        failed: 0,
      };
    },
  } as unknown as OursClient;
  const deps = {
    journal,
    client,
    assertFence: () => {},
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  const runtime = new AgentOursRuntime(assignment, deps);
  return {
    root,
    journal,
    events,
    assignment,
    deps,
    runtime,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
describe('supervisor identity runtime', () => {
  it('reads correspondence under the owning identity fence without consuming unread',async()=>{
    const f=fixture();let contacts=0,history=0,consume=0;
    Object.assign(f.deps.client,{listContacts:async()=>{contacts++;return {contacts:[{name:'Peer',container_id:'P'}]};},listHistory:async(q:unknown)=>{history++;return {items:[],next_cursor:null,query:q};},getMessages:async()=>{consume++;}});
    try{await f.runtime.prepare();expect(await f.runtime.readContacts()).toMatchObject({identity:{name:'Agent',address},contacts:[{name:'Peer'}]});expect(await f.runtime.readHistory({peer_cid:'P'})).toMatchObject({items:[],query:{peer_cid:'P'}});expect([contacts,history,consume]).toEqual([1,1,0]);
    Object.assign(f.deps.client,{currentIdentity:async()=>({name:'Wrong',address:agentId('Wrong') + '@' + principalCid,temporary:false})});
    await expect(f.runtime.readContacts()).rejects.toThrow();expect(contacts).toBe(1);
    }finally{f.cleanup();}
  });
  it('keeps serving an agent that was renamed, and selects it by its saved address after a restart', async () => {
    const f = fixture();
    const renamed = { id: agentId('Agent'), name: 'Brian', address, type: 'agent', principal: 'default', principalCid, temporary: false };
    const chosen: unknown[] = [];
    try {
      await f.runtime.prepare();
      Object.assign(f.deps.client, {
        currentIdentity: async () => renamed,
        listContacts: async () => ({ contacts: [] }),
        // Another agent now carries the old name; the saved address must win.
        listIdentities: async () => [{ ...renamed, id: agentId('Other'), name: 'Agent', address: `${agentId('Other')}@${principalCid}` }, renamed],
        chooseIdentity: async (args: unknown) => { chosen.push(args); },
      });
      expect(await f.runtime.readContacts()).toMatchObject({ identity: { name: 'Brian', address } });
      f.events.length = 0;
      // A permanent agent starts with a fresh journal; only the saved address is carried over.
      const next = new AgentOursRuntime({ ...f.assignment, generation: 2, expectedCid: address, allowCreate: false },
        { ...f.deps, journal: new RuntimeJournal(join(f.root, 'next')) });
      await next.prepare();
      expect(chosen).toEqual([{ id: agentId('Agent'), force: false }]);
      expect(next.agentName).toBe('Brian');
      expect(f.events).not.toContain('create');
    } finally { f.cleanup(); }
  });
  it('does not start harness before room established; pending retries only observation', async () => {
    const f = fixture({ temporary: true });
    let established = false,
      redeems = 0,
      starts = 0;
    const room = {
      id: 'r',
      cid: 'ROOM',
      seat: 'seat',
      action: 'a',
      redeem: async () => {
        redeems++;
        return { cid: 'ROOM' };
      },
      observe: async () => (established ? ('established' as const) : ('pending' as const)),
      discardSecret: async () => {},
    };
    try {
      await expect(
        f.runtime.startHarness(async () => {
          starts++;
        }),
      ).rejects.toThrow('NOT_READY');
      await expect(f.runtime.prepare(room, 500)).rejects.toThrow('ROOM_PENDING');
      expect(starts).toBe(0);
      expect(redeems).toBe(1);
      established = true;
      await f.runtime.prepare(room);
      await f.runtime.startHarness(async () => {
        starts++;
      });
      expect(starts).toBe(1);
      expect(redeems).toBe(1);
      expect(f.events).toEqual(['create-temp']);
    } finally {
      f.cleanup();
    }
  });
  it('retirement drains admitted calls and permanently fences resume', async () => {
    const f = fixture();
    try {
      await f.runtime.prepare();
      const release = await f.runtime.admit();
      const terminal = f.runtime.terminal();
      await Promise.resolve();
      expect(f.events).not.toContain('release');
      await expect(f.runtime.admit()).rejects.toThrow('NOT_READY');
      release();
      await terminal;
      expect(f.events).toEqual(['create', 'release']);
      await expect(f.runtime.prepare()).rejects.toThrow('NOT_RESUMABLE');
      expect(f.journal.read()?.phase).toBe('RELEASED');
    } finally {
      f.cleanup();
    }
  });
  it('uncertain creation cannot create again after restart', async () => {
    const f = fixture();
    try {
      f.deps.client.createIdentity = async () => {
        throw Error('lost response');
      };
      await expect(f.runtime.prepare()).rejects.toThrow('lost response');
      const replacement = new AgentOursRuntime(f.assignment, f.deps);
      await expect(replacement.prepare()).rejects.toThrow('UNCERTAIN_PROVISIONING');
    } finally {
      f.cleanup();
    }
  });
  it('partial terminal release stays cleanup pending and never resumes', async () => {
    const f = fixture({ releaseFails: true });
    try {
      await f.runtime.prepare();
      await expect(f.runtime.terminal()).rejects.toThrow('partial');
      expect(f.journal.read()?.phase).toBe('CLEANUP_PENDING');
      await expect(f.runtime.prepare()).rejects.toThrow('NOT_RESUMABLE');
    } finally {
      f.cleanup();
    }
  });
  it('mismatched room CID fails before observing seat or harness', async () => {
    const f = fixture();
    try {
      await expect(
        f.runtime.prepare({
          id: 'r',
          cid: 'ROOM',
          seat: 's',
          action: 'a',
          redeem: async () => ({ cid: 'WRONG' }),
          observe: async () => 'pending' as const,
          discardSecret: async () => {},
        }),
      ).rejects.toThrow('WRONG_ROOM_CID');
      expect(f.journal.read()?.phase).toBe('FAILED');
    } finally {
      f.cleanup();
    }
  });
});

it('controller generation change cannot replay an uncertain room invite', async () => {
  const f = fixture({ temporary: true });
  const lockRoot = mkdtempSync(join(tmpdir(), 'runtime-controller-'));
  let redeems = 0;
  try {
    const c = await RuntimeController.acquire(lockRoot, 'daemon', 'Agent', 'instance');
    const runtime = new AgentOursRuntime(f.assignment, {
      ...f.deps,
      journal: c.journal,
      assertFence: c.assertFence,
    });
    const room = {
      id: 'r',
      cid: 'ROOM',
      seat: 'invite-id',
      action: 'admit-a',
      redeem: async () => {
        redeems++;
        return { cid: 'ROOM' };
      },
      observe: async () => 'pending' as const,
      discardSecret: async () => {},
    };
    await expect(runtime.prepare(room, 250)).rejects.toThrow('ROOM_PENDING');
    const generation = c.resumeGeneration();
    const replacement = new AgentOursRuntime(
      { ...f.assignment, generation },
      { ...f.deps, journal: c.journal, assertFence: c.assertFence },
    );
    await replacement.prepare({ ...room, observe: async () => 'established' });
    expect(redeems).toBe(1);
    c.unlock();
  } finally {
    f.cleanup();
    rmSync(lockRoot, { recursive: true, force: true });
  }
});
it('pinned CID and action cannot change on an existing runtime', async () => {
  const f = fixture();
  try {
    await f.runtime.prepare();
    expect(() => new AgentOursRuntime({ ...f.assignment, expectedCid: 'OTHER' }, f.deps)).toThrow(
      'MISMATCH',
    );
    expect(() => new AgentOursRuntime({ ...f.assignment, action: 'new' }, f.deps)).toThrow(
      'MISMATCH',
    );
  } finally {
    f.cleanup();
  }
});
it('malformed release response retains cleanup pending', async () => {
  const f = fixture();
  try {
    await f.runtime.prepare();
    f.deps.client.releaseLease = async () => ({}) as never;
    await expect(f.runtime.terminal()).rejects.toThrow('INVALID_RELEASE_ACK');
    expect(f.runtime.snapshot.phase).toBe('CLEANUP_PENDING');
  } finally {
    f.cleanup();
  }
});

it('later room admission preserves serving instance and does not rewrite startup room', async () => {
  const f = fixture({ temporary: true });
  try {
    // The SDK writes the principal CID in upper case, the room record keeps it in lower case.
    const room = (name: string, cid: string) => agentId(name) + '@' + cid;
    f.deps.client.addContact = async () => ({ address: room('ROOM2', 'AB'.repeat(32)) }) as any;
    await f.runtime.prepare(); await f.runtime.startHarness(async () => {});
    const before = f.runtime.snapshot;
    await f.runtime.joinAdditionalRoom('private-invite', room('ROOM2', 'ab'.repeat(32)));
    expect(f.runtime.snapshot).toEqual(before);
    for (const wrong of [room('OTHER', 'ab'.repeat(32)), room('ROOM2', 'cd'.repeat(32))])
      await expect(f.runtime.joinAdditionalRoom('private-invite', wrong)).rejects.toThrow('CID_MISMATCH');
    await f.runtime.terminal();
    await expect(f.runtime.joinAdditionalRoom('private-invite', room('ROOM2', 'ab'.repeat(32)))).rejects.toThrow('NOT_READY');
  } finally { f.cleanup(); }
});

it('identity mismatch fences profile writes before readiness or harness', async () => {
  const f = fixture(); let writes = 0;
  try {
    const runtime = new AgentOursRuntime({ ...f.assignment, persona: 'contract', bio: 'bio' }, f.deps);
    Object.assign(f.deps.client, {
      currentIdentity: async () => ({ name: 'Wrong', cid: 'OTHER', temporary: false, type: 'agent' }),
      setBio: async () => { writes++; }, setPersona: async () => { writes++; },
    });
    await expect(runtime.prepare()).rejects.toThrow('IDENTITY_PROOF_MISMATCH');
    expect(writes).toBe(0);
    await expect(runtime.startHarness(async () => {})).rejects.toThrow('NOT_READY');
  } finally { f.cleanup(); }
});
