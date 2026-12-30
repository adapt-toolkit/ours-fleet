import { agentId } from '../fixtures/agent-id.mjs';
import * as scopeModule from '../../src/assistant-chat/agent-scope.js';
import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { activateAgentChat } from '../../src/assistant-chat/agent-scope.js';

it('checks the live target for every operation and never resolves a file from another agent', async () => {
  const { home, first, ready } = await provision();
  const {recordPermissionRequest} = await import('../../src/statuses/status-store.js');
  const decision = vi.fn(async () => ({state:'accepted'}));
  const pending = {alive:true,generation:'g1',pendingPermissionId:'p1',readiness:'awaiting_permission',lastError:'PRIVATE-TRACE'};
  const services = {
    repository: {
      list: async () => [{ id: 'Assistant' }],
      get: async () => ({ id: 'Assistant' }),
      stateDir: () => first.runtime.dir,
    },
    session: async () => ({
      respondPermissionV2: decision,
      describe: async () => ({
        snapshot:pending,
        features: ['generation_bound_prompts', 'idle_bound_prompts', 'targeted_voice_interrupt'],
      }),
      conversationPage: async () => ({
        snapshot: { sessionGeneration: 'g1' },
        events: [{ text: 'PRIVATE-TRACE' }],
      }),
    }),
  } as any;
  const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
  const dir = join(home, 'auth');
  mkdirSync(dir);
  const server = await buildWebServer(services, boundary, {
    auth: new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir)),
  });
  try {
    const app = server.app;
    const signIn = async () => {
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
      expect(exchange.statusCode).toBe(200);
      return {
        host: boundary.host,
        origin: boundary.origin,
        cookie,
        'x-csrf-token': exchange.json().csrfToken,
      };
    };
    const headers = await signIn();
    server.auth.mintBootstrap();
    const otherDevice = await signIn();
    expect(otherDevice.cookie).not.toEqual(headers.cookie);
    const path = (role: string) => '/api/v1/agents/' + role + '/personal';
    const a = path('Analyst'),
      b = path('Reader');
    const get = (url: string) => app.inject({ method: 'GET', url, headers });
    const post = (url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers, payload });
    const target = async (base: string) => {
      const response = await get(base + '/capabilities');
      expect(response.statusCode).toBe(200);
      const { mode, instance, scopeToken, generation, canSend } = response.json();
      expect(mode).toBe('personal');
      expect(canSend).toBe(true);
      expect(instance).toBeTruthy();
      expect(scopeToken).toBeTruthy();
      expect(generation).toBe(1);
      return { instance, scopeToken, generation };
    };
    const one = await target(a),
      two = await target(b);
    const livePath = '/api/v1/roles/Analyst/permissions';
    const permissionCard = recordPermissionRequest({role:'Analyst',identityCid:first.runtime.cid}, {
      sessionGeneration:'g1', permissionId:'p1', title:'Read messages', requestedAt:new Date().toISOString(),
      options:[{optionId:'once',name:'Yes',kind:'allow_once'}],
    });
    const answer = {commandId:'command1',sessionGeneration:'g1',optionId:'once'};
    const shown = await get(livePath);
    expect(shown.statusCode,shown.body).toBe(200);
    expect(shown.json()).toMatchObject({scopeToken:one.scopeToken,sessionGeneration:'g1',
      pendingPermissionIds:['p1'],cards:[{status_id:permissionCard.status_id}]});
    expect(shown.body).not.toContain('PRIVATE-TRACE');
    expect((await app.inject({method:'GET',url:livePath,headers:boundary})).statusCode).not.toBe(200);
    expect((await post(livePath+'/p1',{...answer,sessionGeneration:'old'})).statusCode).toBe(409);
    expect((await post(livePath+'/p1',{optionId:'once'})).statusCode).not.toBe(200);
    expect(decision).not.toHaveBeenCalled();
    expect((await post(livePath+'/p1',answer)).statusCode).toBe(200);
    expect(decision).toHaveBeenCalledWith({...answer,permissionId:'p1'});
    const query = (args: typeof one) => '?' + new URLSearchParams(args).toString();
    const file = {
      name: 'note.txt',
      mime: 'text/plain',
      data: Buffer.from('PRIVATE_FILE').toString('base64'),
    };
    expect((await post(b + '/uploads', { ...one, ...file })).statusCode).toBe(409);
    const upload = await post(a + '/uploads', { ...one, ...file });
    expect(upload.statusCode).toBe(200);
    const id = upload.json().id;
    const payload = { ...one, key: 'ask', text: 'Question', attachment_ids: [id] };
    const sent = await post(a + '/messages', payload);
    expect(sent.statusCode).toBe(200);
    expect((await post(a + '/messages', payload)).json()).toEqual(sent.json());
    expect((await post(a + '/messages', { ...payload, text: 'Changed' })).statusCode).toBe(409);
    expect((await post(b + '/messages', { ...payload, ...two })).statusCode).toBe(404);
    const lock = vi.spyOn(scopeModule, 'withAgentConversation');
    try {
      expect((await get(a + '/messages' + query(one))).statusCode).toBe(200);
      expect((await get(a + '/summary' + query(one))).statusCode).toBe(200);
      expect((await get(a + '/changes' + query(one) + '&after=0')).statusCode).toBe(200);
      expect(lock).not.toHaveBeenCalled();
      await post(a + '/seen', { ...one, ids: [] });
      expect(lock).toHaveBeenCalledOnce();
    } finally {
      lock.mockRestore();
    }
    const url = '/messages/' + sent.json().message_id + '/files/' + id;
    expect((await get(a + url + query(one))).body).toBe('PRIVATE_FILE');
    expect((await get(b + url + query(two))).statusCode).toBe(404);
    expect((await get(b + '/messages' + query(one))).statusCode).toBe(409);
    expect((await get(b + '/messages' + query(two))).json().items).toEqual([]);
    expect((await get(a + '/messages')).statusCode).toBe(409);
    expect((await get(a + '/messages' + query(one))).json().items).toHaveLength(1);
    expect((await get('/api/v1/assistant-chat/messages' + query(one))).body).not.toContain(
      'Question',
    );
    const next = await ready('Analyst', first.runtime.cid, 2, first.state.instance);
    activateAgentChat(next.runtime, next.member);
    expect((await post(a + '/uploads', { ...one, ...file })).statusCode).toBe(409);
    expect((await post(a + '/messages', { ...one, text: 'late', key: 'late' })).statusCode).toBe(
      409,
    );
    expect(
      (await get(a + '/messages' + query({ ...one, generation: 2 }))).json().items,
    ).toHaveLength(1);
    const { publish } = await import('../../src/assistant-chat/tools.js');
    const { verifiedAgentBinding } = await import('../../src/assistant-chat/agent-scope.js');
    const { publishStatus, findStatus } = await import('../../src/statuses/status-store.js');
    const binding = verifiedAgentBinding(next.runtime)!;
    const message = publish(binding, { text: 'Private note', request_key: 'notice' });
    const summary = await get('/api/v1/agent-chats/summary');
    expect(summary.statusCode).toBe(200);
    expect(summary.body).not.toContain('Private note');
    expect(summary.json().chats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          roleId: 'Analyst',
          scopeToken: one.scopeToken,
          count: 1,
          firstUnreadId: message.message_id,
        }),
        expect.objectContaining({
          roleId: 'Reader',
          scopeToken: two.scopeToken,
          count: 0,
          firstUnreadId: null,
        }),
      ]),
    );
    expect(
      (await get(b + '/messages' + query(two) + '&around=' + message.message_id)).statusCode,
    ).toBe(404);
    const card = publishStatus(
      { personal: binding, role: 'Analyst', identityCid: binding.cid },
      { kind: 'alert', title: 'Private', body: 'Alert', request_key: 'activity' },
    ).status;
    const current = { ...one, generation: 2 };
    const page = (await get(a + '/messages' + query(current) + '&firstUnread=true')).json();
    expect(page.firstUnreadId).toBe(message.message_id);
    expect(page.count).toBe(2);
    expect((await post(a + '/seen', { ...one, throughCursor: page.cursor })).statusCode).toBe(409);
    const opened = await app.inject({
      method: 'GET',
      url: a + '/messages' + query(current) + '&around=' + message.message_id,
      headers: otherDevice,
    });
    expect(
      opened.json().items.some((entry: { id: string }) => entry.id === message.message_id),
    ).toBe(true);
    const seen = await app.inject({
      method: 'POST',
      url: a + '/seen',
      headers: otherDevice,
      payload: { ...current, ids: [message.message_id] },
    });
    expect(seen.json().count).toBe(1);
    expect((await get(a + '/summary' + query(current))).json().count).toBe(1);
    const latest = publish(binding, { text: 'New message', request_key: 'late' });
    const receipt = await post(a + '/seen', { ...current, throughCursor: page.cursor });
    expect(receipt.json().count).toBe(1);
    const after = await app.inject({
      method: 'GET',
      url: a + '/summary' + query(current),
      headers: otherDevice,
    });
    expect(after.json()).toMatchObject({ count: 1, firstUnreadId: latest.message_id });
    expect(findStatus(card.status_id)?.seen_revision).toBe(card.revision);
    const { statusesDir } = await import('../../src/statuses/status-store.js');
    const cards = Array.from(
      { length: 18 },
      (_, i) =>
        publishStatus(
          { personal: binding, role: 'Analyst', identityCid: binding.cid },
          { kind: 'update', title: 'New', body: 'Batch ' + i, request_key: 'batch' + i },
        ).status,
    );
    const snapshot = (await get(a + '/summary' + query(current))).json();
    const { unlinkSync } = await import('node:fs');
    unlinkSync(join(statusesDir(), binding.cid, cards[0].status_id + '.json'));
    const locks = vi.spyOn(scopeModule, 'withAgentConversation');
    try {
      const response = await post(a + '/seen', { ...current, throughCursor: snapshot.cursor });
      expect(response.statusCode).toBe(200);
      expect(response.json().count).toBe(0);
      expect(locks.mock.calls.length).toBeGreaterThan(1);
      expect(locks.mock.calls.length).toBeLessThan(10);
      expect(findStatus(cards[17].status_id)?.seen_revision).toBe(1);
    } finally {
      locks.mockRestore();
    }
  } finally {
    await server.close();
  }
}, 15_000);

it('lets the bound Assistant discover pending decision IDs and answer without any private text or source', async () => {
  const {first,second,ready}=await provision();
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  const {runtime}=await ready('Assistant',agentId('Assistant') + '@'+'c'.repeat(64));
  const {activateChat,privateTranscriptBlocked}=await import('../../src/assistant-chat/binding.js');
  const {OwnerTickets}=await import('../../src/application/owner-operations.js');
  const {executeOwner}=await import('../../src/web/owner-runner.js');
  const {recordPermissionRequest}=await import('../../src/statuses/status-store.js');
  const {FleetError}=await import('../../src/application/errors.js');
  activateChat(runtime);
  expect(privateTranscriptBlocked('Analyst')).toBe(true);
  for (const [agent,permissionId] of [[first,'mine'],[second,'other']] as const)
    recordPermissionRequest({role:agent.runtime.role,identityCid:agent.runtime.cid},{
      permissionId,sessionGeneration:'g1',title:'PRIVATE command',requestedAt:new Date().toISOString(),
      options:[{optionId:'deny',kind:'reject_once',name:'PRIVATE name',scope:'PRIVATE path'}],
    },{suppressTelegram:true});
  const conversationPage=vi.fn();
  const accepted=vi.fn();
  const control={
    conversationPage,
    describe:async()=>({snapshot:{alive:true,generation:'g1',pendingPermissionIds:['mine','other'],lastError:'PRIVATE'}}),
    respondPermissionV2:async(decision:Record<string,string>)=>{
      if (decision.permissionId!=='mine'||decision.sessionGeneration!=='g1'||decision.optionId!=='deny')
        throw new FleetError('stale_state','Invalid permission');
      accepted(decision);
      return {accepted:true,commandId:decision.commandId};
    },
  };
  const tickets=new OwnerTickets();
  const read={action:'live.settings' as const,target:'Analyst',params:{pendingPermissions:true}};
  const run=(input:Parameters<OwnerTickets['offerWork']>[1])=>executeOwner(
    {session:async()=>control} as never,tickets.take(tickets.offerWork(runtime,input))!);
  expect(()=>tickets.offerWork({...runtime,task:true},read)).toThrow('forbidden');
  const result=await run(read);
  expect(result).toEqual({state:'succeeded',pendingPermissions:[
    {generation:'g1',permissionId:'mine',options:[{optionId:'deny',kind:'reject_once'}],detailsInApp:true},
  ]});
  expect(conversationPage).not.toHaveBeenCalled();
  const [pending]=result.pendingPermissions as {generation:string;permissionId:string;options:{optionId:string}[]}[];
  const optionId=pending!.options[0]!.optionId;
  const answer=(permissionId:string,generation:string)=>run({
    action:'session.permission',target:'Analyst',requestId:permissionId+'-'+generation,
    params:{confirmation:'Analyst',generation,permissionId,optionId,confirmValue:optionId},
  });
  expect(await answer('other','g1')).toMatchObject({state:'rejected',code:'stale_state'});
  expect(await answer('mine','old')).toMatchObject({state:'rejected',code:'stale_state'});
  expect(accepted).not.toHaveBeenCalled();
  expect(await answer(pending!.permissionId,pending!.generation)).toMatchObject({state:'accepted'});
  expect(accepted).toHaveBeenCalledOnce();
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  expect(()=>tickets.offerWork(runtime,read)).toThrow('forbidden');
});
