import { personalFixture } from './owner-fixture.js';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeOwner } from '../src/web/owner-runner.js';
import { operation } from '../src/application/owner-operations.js';
import type { WebServices } from '../src/web/server.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-contacts-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const sender = 'Alice@' + 'a'.repeat(64),
  contact = 'Bob@' + 'b'.repeat(64);
const identity = { name: 'Alice', address: sender, generation: 2 };
const row = {
  name: 'Bob',
  remote: 'Bob',
  address: contact,
  type: 'human',
  principalCid: 'b'.repeat(64),
};
const params = { confirmation: 'Alice', sender, generation: 2, contact, peer: 'Bob' };
let sourceId = 0;
function fixture() {
  const personal=personalFixture();
  const requestId = 'ap1_' + String(++sourceId).padStart(32, '0');
  let rows = [row];
  const agentContacts = vi.fn(async () => ({
    identity,
    contacts: rows,
    origins: { hidden: 'INVITE' },
  }));
  const call = vi.fn(async (role, req, check) => {
    expect(check).toEqual({ address: sender, generation: 2 });
    if (req.tool === 'remove_contact') rows = [];
    return {
      agent: role,
      identity,
      result: { content: [{ type: 'text', text: 'PRIVATE-RESPONSE' }] },
    };
  });
  const s = {
    session: async () => ({ agentContacts }),
    oursTools: { call },
  } as unknown as WebServices;
  const ask = async (
    action: string,
    text: string,
    params: Record<string, unknown> = {},
    source = requestId,
  ) => {
    const input = operation.parse({requestId:source, target:'Alice',action,params});
    return executeOwner(s,personal.claim(input));
  };
  return { ask, call, agentContacts, rows };
}
it('pins the named sender and sends the exact message to the unambiguous canonical peer once', async () => {
  const { ask, call } = fixture();
  const list = await ask('contact.list', 'List contacts of Alice');
  expect(list).toMatchObject({
    sender,
    generation: 2,
    contacts: [{ name: 'Bob', address: contact }],
  });
  expect(JSON.stringify(list)).not.toContain('INVITE');
  const request = () =>
    ask('contact.send', 'From Alice to Bob: «Hello!»', { ...params, text: 'Hello!' });
  const receipt = await request();
  expect(receipt.state).toBe('accepted');
  expect(await request()).toEqual(receipt);
  await expect(ask('contact.send','',{...params,text:'Changed'})).rejects.toThrow('conflict');
  expect(JSON.stringify(receipt)).not.toContain('PRIVATE-RESPONSE');
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0][1]).toEqual({
    tool: 'send_message',
    arguments: { contact, text: 'Hello!' },
  });
});
it('does not send on a changed contact, sender, generation, missing peer, substituted body or ambiguity', async () => {
  const { ask, call, rows } = fixture();
  const p = { ...params, text: 'Hello!' };
  for (const patch of [
    { sender: contact }, {text:''}, {peer:'wrong'},
    { generation: 1 },
    { contact: sender },
    { tool: 'get_messages' },
  ]) {
    const test = fixture();
    expect((await test.ask('contact.send', 'Alice Bob: Hello!', { ...p, ...patch })).state).toBe(
      'rejected',
    );
    expect(test.call).not.toHaveBeenCalled();
  }
  rows.push({
    ...row,
    address: 'Other@' + 'c'.repeat(64),
    remote: 'Other',
    principalCid: 'c'.repeat(64),
  });
  expect((await ask('contact.send', 'Alice Bob: Hello!', p)).state).toBe('rejected');
  expect(call).not.toHaveBeenCalled();
});
it('removes just the confirmed address and checks the updated list', async () => {
  const { ask, call, agentContacts } = fixture();
  expect((await ask('contact.remove', 'Remove Bob from Alice', params)).state).toBe('succeeded');
  expect(call.mock.calls[0][1]).toEqual({ tool: 'remove_contact', arguments: { contact } });
  expect(agentContacts).toHaveBeenCalledTimes(2);
});
it('protects the real Web runtime boundary and refuses native dispatch without an identity fence', async () => {
  const { runtimeOursTools } = await import('../src/web/runtime.js');
  const call = vi.fn(async (_id: string, _request: unknown, fence?: typeof identity) => {
    if (fence?.generation !== 3) throw Error('stale generation');
  });
  const callOursTool = vi.fn();
  const build = (managed:boolean) => runtimeOursTools(
    {get: async () => managed ? {id:'Alice'} : undefined} as never,
    {oursTools:async()=>({callOursTool})} as never, {call} as never);
  const input = {tool:'send_message',arguments:{contact,text:'hello'}};
  await expect(build(true).call('Alice',input,identity)).rejects.toThrow('stale generation');
  expect(call).toHaveBeenCalledWith('Alice',input,identity);
  await expect(build(false).call('Alice',input,identity)).rejects.toThrow();
  expect(callOursTool).not.toHaveBeenCalled();
  await build(false).call('Alice',input);
  expect(callOursTool).toHaveBeenCalledOnce();
});
it('uses exact addresses even when contact names overlap and parses room labels containing colons', async () => {
  const short=fixture();
  short.rows.push({...row,name:'Bob Smith',address:'Other@'+'c'.repeat(64),remote:'Other',principalCid:'c'.repeat(64)});
  expect((await short.ask('contact.remove','',{...params,peer:contact})).state).toBe('succeeded');
  expect(short.call).toHaveBeenCalledOnce();
  const room=fixture();
  const peer='cowork:MSN-8 Ours App: Project';
  room.rows[0]={...row,name:peer};
  expect((await room.ask('contact.send','From Alice to '+peer+': Hello!',{...params,peer,text:'Hello!'})).state).toBe('accepted');
});

it('resolves an exact peer without exposing addresses and refuses collisions and stale generations', async () => {
  for (const action of ['contact.send','contact.remove']) {
    const { ask,call,rows }=fixture();
    const p={generation:2,peer:'Bob',...(action==='contact.send'?{text:'hello'}:{})};
    rows.push({...row,address:'Other@'+'c'.repeat(64),remote:'Other',principalCid:'c'.repeat(64)});
    const ambiguous=await ask(action,'',p,action+'-ambiguous');
    expect(ambiguous.state).toBe('rejected');
    expect(JSON.stringify(ambiguous)).not.toContain('@');
    rows.pop();
    expect((await ask(action,'',{...p,generation:1},action+'-stale')).state).toBe('rejected');
    expect((await ask(action,'',{...p,peer:'bob'},action+'-case')).state).toBe('rejected');
    expect(call).not.toHaveBeenCalled();
    expect((await ask(action,'',p)).state).toBe(action==='contact.send'?'accepted':'succeeded');
    expect(call.mock.calls[0][1].arguments.contact).toBe(contact);
  }
});
