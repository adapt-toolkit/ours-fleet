import { it, expect, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMcpEndpoint } from '../src/agent-ours/mcp-endpoint.js';
import { startWebControlServer } from '../src/web/control.js';
import { ownerTicket } from '../src/web/owner-runner.js';
import type { WebServices } from '../src/web/server.js';
import { socketPath } from '../src/socket-path.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { activateChat, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { openChat } from '../src/assistant-chat/store.js';
import { agentChatSettings } from '../src/assistant-chat/agent-scope.js';
import { provision } from './agent-chat-fixture.js';

it('inspects an isolated conversation over MCP, marks only the requested prefix and pauses via the real policy', async () => {
  const { home } = await provision();
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  const dir = agentDir('Assistant'),
    bridge = join(dir, '.ours-bridge'),
    desc = join(bridge, 'descriptor.json');
  const params = { socket: socketPath(join(bridge, 'g2.sock')), generation: 2, capability: 'test' };
  let channel:object|undefined={};
  const runtime = {
    ...params,
    role: 'Assistant',
    dir,
    cid: 'Assistant@' + 'a'.repeat(64),
    task: false,
    appResultChannel: () => channel,
  };
  mkdirSync(bridge, { recursive: true });
  writeFileSync(desc, JSON.stringify(runtime));
  activateChat(runtime);
  const binding = verifiedChatBinding(runtime)!;
  const endpoint = await startMcpEndpoint({
    ...params,
    runtime: { admit: async () => () => {} } as never,
    client: {} as never,
    identities: { list: async () => ['Assistant'] } as never,
    remoteDaemonFiles: true,
    personal: () => binding,
    teamInputs: () => {
      throw Error('unused');
    },
    teamStart: async () => 'in_progress',
  });
  const record = vi.fn();
  const services = { audit: { record } } as unknown as WebServices;
  const web = await startWebControlServer({
    onRevokeAll() {},
    onOwnerTicket: (ticket, proof, read) => ownerTicket(services, ticket, proof, read),
  });
  const client = new Client({ name: 'privacy', version: '1' });
  const db = openChat(stateRoot());
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/agent-ours/bridge.js')],
        cwd: home,
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: desc },
        stderr: 'pipe',
      }),
    );
    const target = 'Analyst';
    let seq=0;
    function request(_text:string,action:string,params:Record<string,unknown>={}) {
      const requestId='action-'+ ++seq;
      return async (source?:string,telegramWireId?:string) => {
        const result=await client.callTool({name:'fleet_owner',arguments:{
          request:{requestId,source,action,target,params},telegramWireId,
        }});
        expect(result.isError,action).not.toBe(true);
        return JSON.parse((result.content as Array<{text:string}>)[0].text);
      };
    }
    const {scope,revision,instance}=await request('','privacy.get')();
    expect(scope).toBeTruthy();
    const content = 'Тест🧪'.repeat(400);
    const one = db.commit(scope, { side: 'assistant', key: 'one', text: content, files: [] });
    db.commit(scope, { side: 'assistant', key: 'two', text: 'after', files: [] });
    const through = one.seq;
    const inspect = request('Покажи Analyst от ' + through + ' до ' + through, 'chat.inspect', {
      scope,
      from: through,
      through,
    });
    const result = await inspect();
    expect(result).toMatchObject({
      fleet_private_result: true,
      state: 'succeeded',
      messages: [{ text: content }],
    });
    expect(await inspect()).toEqual(result);
    // An App turn ending while the local control request is in flight
    // must not hand the result to the next turn, even another App turn.
    const current = runtime.appResultChannel;
    let reads=0;
    runtime.appResultChannel=()=> ++reads === 1 ? channel : {};
    expect(await inspect()).toEqual({fleet_private_result:true,state:'succeeded',detailsInApp:true});
    runtime.appResultChannel=current;
    channel=undefined;
    for (const args of [[],['ap1_'+'b'.repeat(32),'a'.repeat(64)]]) {
      expect(await inspect(...args)).toEqual({fleet_private_result:true,state:'succeeded',detailsInApp:true});
    }
    const technical=await request('','privacy.get')();
    expect(technical).toMatchObject({scope,revision,instance,detailsInApp:true,firstUnread:{seq:through}});
    expect(JSON.stringify(technical)).not.toContain('Тест');
    const seen = () => db.page(scope, { limit: 2 }).items.map((row) => row.seen);
    expect(seen()).toEqual([false, false]);
    expect(
      await request('Отметь Analyst до ' + through, 'chat.seen', {
        scope:technical.scope,
        through:technical.firstUnread.seq,
        })(),
    ).toMatchObject({ state: 'succeeded' });
    expect(seen()).toEqual([true, false]);
    expect(JSON.stringify(record.mock.calls)).not.toContain('Тест');
    expect(
      await request('Analyst pause', 'privacy.change', {
        revision:technical.revision,
        instance:technical.instance,
        action: 'pause',
        })(),
    ).toMatchObject({ state: 'succeeded' });
    expect(agentChatSettings(target).selected).toBe('paused');
  } finally {
    db.close();
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 30000);
