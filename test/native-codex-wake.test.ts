import { agentId } from './fixtures/agent-id.mjs';
import { publishStatus } from '../src/statuses/status-store.js';
import { buildWebServer } from '../src/web/server.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';
import { SessionManagement } from '../src/application/session-management.js';
import { NativeConversation } from '../src/application/native-conversation.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import {NativeCodexConversation} from '../src/application/native-codex-conversation.js';
import { verifyCodexBinding, cancelCodexWakes, listLoadedCodexThreads, wakeCodexThread } from '../src/native-codex-wake.js';

import {CodexApprovalHolder} from '../src/native-codex-approvals.js';
import {FleetError} from '../src/application/errors.js';
let binding: string;
let onRead: (()=>void) | undefined;
let modelListed=false;
let writes:unknown[]=[];
let settingReply: 'before'|'close'|'reject'|'timeout'|'ok';
let root: string, socket: string;
let server: ReturnType<typeof createServer>, websocket: WebSocketServer;
let rejectStart: boolean, loseAck: boolean, dispatched: boolean, additions: number;
let supportsQueue: boolean;
let started: any[], steered: any[], flags:string[], rejectSteer:boolean;
let turn: { id: string; status: string }; let interrupts: Array<{ threadId: string; turnId: string }>; let endOnInterrupt: boolean;
let queue: Array<{ id: string; clientUserMessageId: string }>;
let items: Array<{ item: { type: string; clientId?: string;id?:string;content?:unknown[];text?:string }; turnId: string }>;
beforeEach(async () => {
  root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ours-codex-queue-'));
  onRead=undefined;
  vi.stubEnv('OURS_FLEET_HOME', root);
  modelListed=false;writes=[];settingReply='ok';
  socket = root + '/app.sock';
  rejectStart = false; loseAck = false; dispatched = false; additions = 0; queue = []; items = [];
  binding='cid';
  supportsQueue = true; started=[]; steered=[]; flags=[]; rejectSteer=false;
  turn = { id: 'turn-1', status: 'inProgress' }; interrupts = []; endOnInterrupt = false;
  server = createServer();
  websocket = new WebSocketServer({ server });
  websocket.on('connection', ws => ws.on('message', raw => {
    const { id, method, params } = JSON.parse(String(raw));
    if (id === undefined) return;
    let result: unknown = {};
    switch (method) {
      case 'initialize': if(settingReply==='before'){ws.close();return} expect(params.capabilities.experimentalApi).toBe(true); break;
      case 'model/list': modelListed=true;result={data:[{model:'fixture-model'}]};break;
      case 'thread/settings/update':
        writes.push(params);
        if(settingReply==='reject'){ws.send(JSON.stringify({id,error:{message:'Codex App Server disconnected.'}}));return}
        if(settingReply==='close'){ws.close();return}
        if(settingReply==='timeout')return;
        break;
      case 'thread/loaded/list': result = { data: ['eligible', 'unrelated'], nextCursor: null }; break;
      case 'thread/read': onRead?.(); result = { thread: { id: params.threadId, source: 'vscode',
        name:'Research',cwd:'/work/ours',status: { type: turn.status==='inProgress'?'active':'idle',activeFlags:flags }, turns: [{ id: turn.id, status: turn.status, items:items.map(entry=>entry.item) }] } }; break;
      case 'mcpServer/tool/call':// The label repeats another address: only the structured one counts.
        result={content:[{type:'text',text:`Bound to "x" (${agentId('Decoy')}@${'d'.repeat(64)}, type agent)`}],
          ...(binding&&{structuredContent:{name:'x',address:binding}})};break;
      case 'thread/turns/list':result={data:[turn]};break;
      case 'turn/start':
        if(rejectStart){ws.send(JSON.stringify({id,error:{message:'Refused start'}}));return;}
        started.push(params);
        turn={id:'new-turn',status:'inProgress'};
        items.push({turnId:turn.id,item:{id:'app-input',type:'userMessage',clientId:params.clientUserMessageId,content:params.input}});
        if(loseAck){ws.close();return;}
        result={turn};break;
      case 'turn/steer':
        steered.push(params);
        if(rejectSteer){ws.close();return;}
        if(endOnInterrupt){ws.send(JSON.stringify({id,error:{message:'no active turn to steer'}}));return;}
        result={turnId:turn.id};break;
      case 'turn/interrupt':
        if (endOnInterrupt) { turn = { ...turn, status: 'completed' }; ws.send(JSON.stringify({ id, error: { message: 'no active turn' } })); return; }
        interrupts.push(params); break;
      case 'thread/items/list': result = params.cursor
        ? { data: items, nextCursor: null }
        : { data: [], nextCursor: 'older' }; break;
      case 'mcpServerStatus/list':
        expect(params.serverName).toBe('ours');
        result = { data: params.threadId === 'eligible' ? [{ name: 'ours', runtimeStatus: 'connected',
          tools: { get_messages: {}, send_message: {} } }] : [] }; break;
      case 'thread/queue/list':
        if (!supportsQueue) { ws.send(JSON.stringify({ id, error: { message: 'Queue unsupported' } })); return; }
        result = { data: queue, nextCursor: null }; break;
      case 'thread/queue/add': {
        additions++;
        const entry = { id: String(additions), clientUserMessageId: params.clientUserMessageId };
        if (dispatched) items.push({ item: { type: 'userMessage', clientId: params.clientUserMessageId }, turnId: 'native-turn' });
        else queue.push(entry);
        if (loseAck) { loseAck = false; ws.close(); return; }
        result = { queuedSubmission: entry }; break;
      }
      case 'thread/queue/delete': queue = queue.filter(x => x.id !== params.queuedSubmissionId);
        result = { deleted: true }; break;
      default: ws.send(JSON.stringify({ id, error: { message: 'Unexpected method: ' + method } })); return;
    }
    ws.send(JSON.stringify({ id, result }));
  }));
  server.listen(socket); await once(server, 'listening');
});
// Each holder writes a heartbeat until it ends, so it must end before its directory goes.
const holders: CodexApprovalHolder[] = [];
function approvals() {
  const holder = new CodexApprovalHolder(join(root,'fixture-approvals'));
  holders.push(holder);
  return holder;
}
afterEach(async () => {
  for (const holder of holders.splice(0)) holder.end();
  for (const ws of websocket.clients) ws.terminate();
  await new Promise<void>(resolve => websocket.close(() => resolve()));
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true });
});

it('discovers only roots whose actual runtime has the Ours integration', async () => {
  const metadata=vi.fn();
  expect(await listLoadedCodexThreads(socket,metadata)).toEqual(['eligible']);
  expect(metadata).toHaveBeenCalledTimes(1);
  expect(metadata).toHaveBeenCalledWith('eligible',{title:'Research',cwd:'/work/ours',activity:'running'});
});
it('reports missing queue capability before discovering a participant', async () => {
  supportsQueue = false;
  await expect(listLoadedCodexThreads(socket)).rejects.toThrow('Queue unsupported');
});
it('queues behind an active human turn and withdraws only this grant work', async () => {
  queue.push({ id: 'human', clientUserMessageId: 'operator' });
  expect(await wakeCodexThread(socket, 'eligible', 'ours-fleet:grant:eligible:1')).toBe(true);
  expect(queue.map(x => x.clientUserMessageId)).toEqual(['operator', 'ours-fleet:grant:eligible:1']);
  await cancelCodexWakes(socket, 'eligible', 'grant');
  expect(queue).toEqual([{ id: 'human', clientUserMessageId: 'operator' }]);
});
it.each([false, true])('reconciles an unacknowledged add without duplicate submission (dispatched=%s)', async sent => {
  loseAck = true; dispatched = sent;
  await expect(wakeCodexThread(socket, 'eligible', 'ours-fleet:grant:eligible:1')).rejects.toThrow('disconnected');
  expect(await wakeCodexThread(socket, 'eligible', 'ours-fleet:grant:eligible:1')).toBe(true);
  expect(additions).toBe(1);
});
it('does not requeue an acknowledged wake when the notification cursor retries', async () => {
  expect(await wakeCodexThread(socket, 'eligible', 'ours-fleet:grant:eligible:1')).toBe(true);
  expect(await wakeCodexThread(socket, 'eligible', 'ours-fleet:grant:eligible:1')).toBe(true);
  expect(additions).toBe(1);
});

it('reads the native thread item envelope as Human history without taking terminal ownership',async()=>{
 items=[{turnId:'one',item:{type:'userMessage',id:'u',content:[{type:'text',text:'remember blue'}]}},{turnId:'one',item:{type:'agentMessage',id:'a',text:'remembered'}},{turnId:'one',item:{type:'reasoning',id:'hidden',text:'private'}}];
 const native=new NativeCodexConversation(socket,'eligible','cid',()=>{});
 expect(await native.read()).toEqual({feedReplies:true,status:'busy',queued:[],finished:[],messages:[{id:'u',role:'user',text:'remember blue'},{id:'a',role:'assistant',text:'remembered'}]});
});

it('ties a turn\'s output to its App input only when the turn holds exactly that one input',async()=>{
 const native=new NativeCodexConversation(socket,'eligible','cid',()=>{});
 items=[{turnId:'one',item:{type:'userMessage',id:'u',clientId:'tour',content:[{type:'text',text:'say hello'}]}},{turnId:'one',item:{type:'agentMessage',id:'a',text:'Hello!'}}];
 expect((await native.read()).messages).toEqual([{id:'u',role:'user',text:'say hello',clientId:'tour'},{id:'a',role:'assistant',text:'Hello!',replyTo:'tour'}]);
 // Another input in the same turn (typed in the terminal): the output can't be told apart, so it is not attributed.
 items=[...items,{turnId:'one',item:{type:'userMessage',id:'u2',content:[{type:'text',text:'also this'}]}}];
 expect((await native.read()).messages.find(m=>m.id==='a')?.replyTo).toBeUndefined();
});

it('interrupts exactly the turn running now, and nothing when no turn runs', async () => {
  const native = new NativeCodexConversation(socket, 'eligible', 'cid', () => {});
  expect(await native.interrupt('cmd-1')).toEqual({ requested: true });
  expect(interrupts).toEqual([{ threadId: 'eligible', turnId: 'turn-1' }]);
  turn = { id: 'turn-1', status: 'completed' };
  expect(await native.interrupt('cmd-2')).toEqual({ requested: false });
  expect(interrupts).toHaveLength(1);
});

it('a turn that ended between the read and the interrupt is reported as nothing running', async () => {
  endOnInterrupt = true;
  const native = new NativeCodexConversation(socket, 'eligible', 'cid', () => {});
  expect(await native.interrupt('cmd-3')).toEqual({ requested: false });
  expect(interrupts).toEqual([]);
});

it('injects App text into exactly the active turn and never resends an uncertain steer',async()=>{
 const native=new NativeCodexConversation(socket,'eligible','cid',()=>{});
 await native.submit('adjust course','human-1');
 expect(steered).toEqual([{threadId:'eligible',expectedTurnId:'turn-1',clientUserMessageId:'human-1',input:[{type:'text',text:'adjust course',text_elements:[]}]}]);
 rejectSteer=true;
 await expect(native.submit('another','human-2')).rejects.toThrow(/disconnected/);
 expect(additions).toBe(0);
});
it('queues during approval but directly starts an idle thread and correlates its input',async()=>{
 const native=new NativeCodexConversation(socket,'eligible','cid',()=>{});
 const metadata=vi.fn();
 flags=['waitingOnApproval'];
 await listLoadedCodexThreads(socket,metadata);
 expect(metadata.mock.calls[0]![1].activity).toBe('waiting');
 await native.submit('after approval','human-1');
 turn.status='completed';flags=[];
 await listLoadedCodexThreads(socket,metadata);
 expect(metadata.mock.calls[1]![1].activity).toBe('idle');
 await native.submit('start','human-2');
 expect(steered).toEqual([]);
 expect(queue.map(q=>q.clientUserMessageId)).toEqual(['human-1']);
 expect(started).toEqual([{threadId:'eligible',clientUserMessageId:'human-2',input:[{type:'text',text:'start',text_elements:[]}]}]);
 expect((await native.read()).messages).toContainEqual(expect.objectContaining({clientId:'human-2',text:'start'}));
});

it('falls back to queue admission only after an explicit end of turn rejection',async()=>{
 endOnInterrupt=true;
 await new NativeCodexConversation(socket,'eligible','cid',()=>{}).submit('follow up','human');
 expect(steered).toHaveLength(1);
 expect(queue.map(q=>q.clientUserMessageId)).toEqual(['human']);
});

it('never falls back to queue after losing the acknowledgement of an idle turn',async()=>{
 turn.status='completed';loseAck=true;
 const native=new NativeCodexConversation(socket,'eligible','cid',()=>{});
 await expect(native.submit('only once','human')).rejects.toThrow(/disconnected/);
 expect(started).toHaveLength(1);
 expect(additions).toBe(0);
});

it('matches the structured bound address, ignoring the displayed text and the hex case of the CID',async()=>{
 const cid=agentId('Session') + '@'+'af'.repeat(32);
 binding=agentId('Session')+'@'+'AF'.repeat(32);
 expect(await verifyCodexBinding(socket,'eligible',cid)).toBe(true);
 expect(await verifyCodexBinding(socket,'eligible',agentId('Other')+'@'+'af'.repeat(32))).toBe(false);
 expect(await verifyCodexBinding(socket,'eligible',agentId('Session')+'@'+'ab'.repeat(32))).toBe(false);
 // An address that only the text shows is not a binding.
 expect(await verifyCodexBinding(socket,'eligible',agentId('Decoy')+'@'+'d'.repeat(64))).toBe(false);
 const bound=binding;binding='';
 expect(await verifyCodexBinding(socket,'eligible',agentId('Decoy')+'@'+'d'.repeat(64))).toBe(false);
 binding=bound;
 const native=new NativeCodexConversation(socket,'eligible',cid,()=>{});
 turn.status='completed';
 await native.submit('start','client');
 expect(started).toHaveLength(1);
 binding=binding.replace(agentId('Session'),agentId('Other'));
 await expect(native.submit('refuse','another')).rejects.toThrow('identity changed');
 expect(steered).toHaveLength(0);
 expect(additions).toBe(0);
});

it('rechecks authority after Codex discovery and before the thread update',async()=>{
  const holder = approvals();
  holder.connected();
  const c = new NativeCodexConversation(socket,'eligible','cid',()=>{},holder.directory);
  const guard = ()=>{if(modelListed)throw new FleetError('unauthorized','expired')};
  await expect(c.updateSettings('change-model-1',{model:'fixture-model'},guard)).rejects.toMatchObject({code:'unauthorized'});
  expect(modelListed).toBe(true);
  expect(writes).toEqual([]);
  await c.updateSettings('change-model-2',{model:'fixture-model'},()=>{});
  expect(writes).toEqual([{threadId:'eligible',model:'fixture-model'}]);
});

it.each(['before','reject','close','timeout'] as const)('classifies an access update when the provider responds with %s',async mode=>{
  settingReply=mode;
  const holder = approvals();
  holder.connected();
  const native = new NativeCodexConversation(socket,'eligible','cid',()=>{},holder.directory);
  const request = native.updateSettings('change-permissions',{access:'ask'});
  if(mode==='close'||mode==='timeout')await expect(request).resolves.toBe('unconfirmed');
  else await expect(request).rejects.toMatchObject({
    code:'rejected',details:{delivery:mode==='reject'?'rejected':'not_sent'},
  });
  expect(writes).toEqual(mode==='before'?[]:[{threadId:'eligible',approvalPolicy:'untrusted',sandboxPolicy:expect.objectContaining({type:'workspaceWrite'})}]);
},8000);

it.each(['close','reject','before'] as const)('projects %s from native settings to live settings and reconciles only a fresh model report',async mode=>{
  const {NativeConversation}=await import('../src/application/native-conversation.js');
  const holder = approvals();
  holder.connected();
  const native = new NativeCodexConversation(socket,'eligible','cid',()=>{},holder.directory);
  let report={settingsAt:1,settings:{model:'old'}};
  const session=new NativeConversation({id:'Test',cid:agentId('Test') + '@'+'a'.repeat(64),directory:join(root,'conv'),harness:'codex',connected:()=>true,
    native:{submit:async()=>{},updateSettings:native.updateSettings.bind(native),
      read:async()=>({status:'idle',messages:[],queued:[],finished:[],...report,settingsOptions:{model:[{value:'fixture-model'}]}})}});
  try{
    await session.sync();
    settingReply=mode;
    const {generation,revision}=await session.configureModel();
    const result=await session.configureModel({kind:'model',value:'fixture-model',generation,revision});
    expect(writes).toHaveLength(mode==='before'?0:1);
    expect(result.error).toBe(mode==='close'?'unconfirmed':'rejected');
    const change=()=>session.conversationSnapshot().nativeSettingsChange!;
    expect(change().state).toBe(mode==='close'?'unconfirmed':'failed');
    if(mode==='close'){
      const retry={commandId:change().commandId,sessionGeneration:generation,model:'fixture-model'};
      expect((await session.changeNativeSettings(retry)).state).toBe('unconfirmed');
      await expect(session.changeNativeSettings({...retry,sessionGeneration:'different'})).rejects.toMatchObject({code:'stale_state'});
      expect(writes).toHaveLength(1);
      report={settingsAt:2,settings:{model:'fixture-model'}};
      await session.sync();
      expect(change().state).toBe('unconfirmed');
    }
    report={settingsAt:Date.now()+1,settings:{model:'fixture-model'}};
    await session.sync();
    expect(change().state).toBe(mode==='close'?'applied':'failed');
  }finally{session.close()}
});

it('drops an interrupt after browser logout during thread/read', async () => {
  const native = new NativeCodexConversation(socket, 'eligible', 'cid', () => {});
  const control = new NativeConversation({id:'role',cid:'a'.repeat(64),harness:'codex',directory:root,connected:()=>true,native});
  let active=true;
  const service=new SessionManagement({session:async()=>control},'role',()=>{
    if(!active)throw new FleetError('unauthorized','expired',{details:{submitted:false}});
  });
  try {
    onRead=()=>{active=false;};
    await expect(service.interrupt({commandId:'owner-cancel'})).rejects.toMatchObject({code:'unauthorized',details:{submitted:false}});
    expect(active).toBe(false);
    expect(interrupts).toEqual([]);
  } finally { control.close(); }
});

async function feedFixture() {
  const cid=agentId('name') + '@'+'a'.repeat(64);
  binding=cid;
  const connect=(activationGeneration='one')=>new NativeConversation({
    id:'name',cid,directory:join(root,'conv'),harness:'codex',connected:()=>true,activationGeneration,
    native:new NativeCodexConversation(socket,'eligible',cid,()=>{}),identityFence:async(_cid,work)=>work(),
  });
  let session=connect();
  const question=publishStatus({role:'name',identityCid:cid},{kind:'question',title:'Which branch?',body:'',interaction:{mode:'text'}}).status;
  const boundary={origin:'http://127.0.0.1:49273',host:'127.0.0.1:49273'};
  mkdirSync(join(root,'auth'),{recursive:true});
  const auth=new WebAuth(boundary.origin,boundary.host,Date.now,new TrustedDeviceStore(join(root,'auth')));
  const web=await buildWebServer({repository:{get:async()=>undefined},session:async()=>session,nativeParticipantCid:async()=>cid} as any,boundary,{auth});
  const headers={host:boundary.host,origin:boundary.origin};
  const exchange=await web.app.inject({method:'POST',url:'/api/v1/auth/exchange',headers:{...headers,authorization:'Bootstrap '+auth.bootstrapSecret}});
  const cookie=([] as string[]).concat(exchange.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; ');
  const post=(path:string,payload:object)=>web.app.inject({method:'POST',url:'/api/v1/statuses/'+question.status_id+path,
    headers:{...headers,cookie,'x-csrf-token':exchange.json().csrfToken},payload});
  return {
    id:question.status_id,close:()=>web.app.close(),reopen:(generation?:string)=>{session=connect(generation);},
    page:()=>session.conversationPage(),
    answer:async()=> (await post('/answer',{expectedRevision:1,submissionId:'sub-0001',text:'main',surface:'feed'})).json().status.answer.delivery,
    retry:async()=> (await post('/answer/deliver',{})).json().status.answer.delivery,
    ask:()=>post('/comment',{commandId:'comment-0001',authorIdentityCid:cid,text:'How did it go?'}),
  };
}

it('routes Feed answer and Ask agent to the bound Codex thread, preserving attribution after reopen',async()=>{
  turn.status='completed';
  const feed=await feedFixture();
  try{
    const delivery=await feed.answer();
    expect(delivery).toMatchObject({state:'delivered'});
    expect(started).toMatchObject([{threadId:'eligible',input:[{text:expect.stringContaining('main')}]}]);
    feed.reopen();
    items.push({turnId:turn.id,item:{id:'response',type:'agentMessage',text:'Done'}});
    expect((await feed.page()).events).toContainEqual(expect.objectContaining({messageId:'native:response',promptId:delivery.prompt_id,feedReply:{statusId:feed.id}}));
    expect((await feed.ask()).statusCode).toBe(202);
    expect(steered).toMatchObject([{threadId:'eligible',expectedTurnId:'new-turn'}]);
    items.push({turnId:turn.id,item:{id:'second',type:'userMessage',clientId:steered[0].clientUserMessageId,content:steered[0].input}});
    expect((await feed.page()).events.at(-1)).toMatchObject({messageId:'native:response',chatActivityUnverified:true});
  }finally{await feed.close();}
});

it('delivers an answer held by an older Codex connection only on explicit retry', async () => {
  turn.status = 'completed';
  const read = NativeCodexConversation.prototype.read;
  const previous = vi.spyOn(NativeCodexConversation.prototype, 'read').mockImplementation(async function (this: NativeCodexConversation, path) {
    return { ...await read.call(this, path), feedReplies: false };
  });
  const feed = await feedFixture();
  try {
    expect(await feed.answer()).toMatchObject({
      state: 'not_delivered', reason: expect.stringContaining('Feed replies are unavailable'),
    });
    previous.mockRestore();
    feed.reopen();
    await feed.page();
    expect(started).toHaveLength(0);
    expect(await feed.retry()).toMatchObject({state: 'delivered'});
    expect(await feed.retry()).toMatchObject({state: 'delivered'});
    expect(started).toHaveLength(1);
    expect(steered).toHaveLength(0);
  } finally { previous.mockRestore(); await feed.close(); }
});

it('allows exactly one retry after proven rejection, including a saved answer after reconnect',async()=>{
  turn.status='completed';
  const feed=await feedFixture();
  try{
    rejectStart=true;
    expect(await feed.answer()).toMatchObject({state:'not_delivered',reason:expect.stringContaining('Refused start')});
    rejectStart=false;
    feed.reopen('different');
    expect(await feed.retry()).toMatchObject({state:'not_delivered'});
    feed.reopen();
    expect(await feed.retry()).toMatchObject({state:'delivered'});
    expect(await feed.retry()).toMatchObject({state:'delivered'});
    expect(started).toHaveLength(1);
    expect(steered).toHaveLength(0);
    expect((await feed.page()).events.filter(event=>event.kind==='prompt.admitted')).toHaveLength(1);
  }finally{await feed.close();}
});

it('never replays an unconfirmed start, and reconciles the exact client id from history',async()=>{
  turn.status='completed';loseAck=true;
  const feed=await feedFixture();
  try{
    expect(await feed.answer()).toMatchObject({state:'not_delivered'});
    expect(started).toHaveLength(1);
    const saved=items.splice(0);
    feed.reopen();
    expect(await feed.retry()).toMatchObject({state:'not_delivered',reason:expect.stringContaining('unknown')});
    items.push(...saved);
    expect(await feed.retry()).toMatchObject({state:'delivered'});
    expect(started).toHaveLength(1);
    expect(steered).toHaveLength(0);
  }finally{await feed.close();}
});

it('rechecks native binding before accepting Feed input and queues only once while approval is pending',async()=>{
  flags=['waitingOnApproval'];
  const feed=await feedFixture();
  try{
    const previous=binding; binding='other';
    expect((await feed.ask()).statusCode).toBe(409);
    expect(additions).toBe(0);
    binding=previous;
    expect((await feed.ask()).statusCode).toBe(202);
    expect((await feed.ask()).statusCode).toBe(202);
    expect(additions).toBe(1);
    expect(steered).toHaveLength(0);
  }finally{await feed.close();}
});
