import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { CodexSessionResume } from '../src/harness/codex-session-resume.js';
import type { NativeParticipation } from '../src/native-participation.js';
import { codexArchived } from '../src/session-hidden.js';

// The fixture has a private socket, no real process table and no other owner by default.
vi.mock('../src/codex-desktop.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/codex-desktop.js')>(),
  codexOwnership: async () => 'free' as const,
  codexOwnershipSnapshot: async () => ({
    state:(id:string)=>desktop&&id===THREAD?'elsewhere' as const:'free' as const,
    desktop:(id:string)=>desktop&&id===THREAD,
  }),
  discoverDesktop: async () => permission&&allowed&&desktop?[{
    name:'desktop-'+THREAD,nativeId:THREAD,title:'Desktop',lastSeen:10000,activity:'idle',path:'/private',grant:'g'
  }]:[],
}));

const THREAD = 'thread-0001-saved';
let root: string, socket: string;
let server: ReturnType<typeof createServer>, websocket: WebSocketServer;
let loaded: Set<string>, rows: Array<{ harness: 'codex'; nativeId: string; name: string }>, calls: string[];
let joinsOnLoad: boolean, archiveKeepsLoaded: boolean, unarchiveFails: boolean;
let archiveWasRecoverable: boolean;
let turns: Array<{ id: string; status: string }>; let order: string[];

beforeEach(async () => {
  root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ours-codex-resume-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  respond = undefined;desktop=false;allowed=true;permission=false;
  socket = root + '/app.sock';
  loaded = new Set(['running-thread']); rows = []; calls = []; joinsOnLoad = true; archiveKeepsLoaded = false; unarchiveFails = false;
  turns = []; order = []; archiveWasRecoverable = false;
  server = createServer();
  websocket = new WebSocketServer({ server });
  websocket.on('connection', ws => ws.on('message', raw => {
    const { id, method, params } = JSON.parse(String(raw));
    if (id === undefined) return;
    calls.push(method);
    const custom=respond?.(method,params);
    if(custom){ws.send(JSON.stringify({id,...('error' in custom?custom:{result:custom})}));return;}
    let result: unknown = {};
    switch (method) {
      case 'initialize': break;
      case 'thread/loaded/list': result = { data: [...loaded], nextCursor: null }; break;
      case 'thread/list': result = { data: [
        { id: 'running-thread', preview: 'running', cwd: '/w', updatedAt: 20, ephemeral: false },
        { id: THREAD, name: 'Saved work', cwd: '/w/saved', updatedAt: 10, ephemeral: false },
        { id: 'thread-ephemeral-1', preview: 'x', cwd: '/w', updatedAt: 5, ephemeral: true },
      ] }; break;
      case 'mcpServerStatus/list': result = { data: params.threadId === 'shared-terminal' ? [
        { name: 'ours', runtimeStatus: 'connected', tools: { get_messages: {}, send_message: {} } },
      ] : [] }; break;
      case 'thread/resume':
        order.push(`resume:${params.threadId}`);
        loaded.add(params.threadId);
        // The standard native participation (serve-codex) joins a loaded interactive thread on its own.
        if (joinsOnLoad) setTimeout(() => rows.push({ harness: 'codex', nativeId: params.threadId, name: 'codex-saved' }), 30);
        result = { thread: { id: params.threadId === 'wrong-target' ? 'different-thread' : params.threadId } }; break;
      // Per-connection: an unsubscribe never unloads the thread (bounded probe, codex-cli 0.162.1).
      case 'thread/unsubscribe': result = { status: 'unsubscribed' }; break;
      case 'thread/read': result = { thread: { id: params.threadId, source: 'cli', turns, ...(params.threadId === 'thread-0002-archived' ? { name: 'Left archived', cwd: '/w/a', updatedAt: 15, ephemeral: false } : {}) } }; break;
      case 'turn/interrupt': order.push(`interrupt:${params.turnId}`); turns = turns.map(t => t.id === params.turnId ? { ...t, status: 'interrupted' } : t); break;
      case 'thread/archive':
        archiveWasRecoverable = codexArchived(params.threadId); order.push('archive'); if (!archiveKeepsLoaded) loaded.delete(params.threadId); break;
      case 'thread/unarchive':
        order.push(`unarchive${params.threadId === 'thread-0002-archived' ? ':archived' : ''}`);
        if (unarchiveFails) { ws.send(JSON.stringify({ id, error: { message: 'unarchive refused' } })); return; }
        break;
      default: ws.send(JSON.stringify({ id, error: { message: 'Unexpected method: ' + method } })); return;
    }
    ws.send(JSON.stringify({ id, result }));
  }));
  server.listen(socket); await once(server, 'listening');
});
afterEach(async () => {
  for (const ws of websocket.clients) ws.terminate();
  await new Promise<void>(resolve => websocket.close(() => resolve()));
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true });
});

const registry = () => ({
  authorization: () => ({ grant: 'g', codexSocket: socket,codexDesktop:permission }),
  desktopAllowed: () => allowed,
  unfinishedCleanup: () => undefined,
  list: () => rows,
}) as unknown as NativeParticipation;

it('lists saved Codex sessions that are not running, with the mission each was last in', async () => {
  const dir = join(root, '.ours-fleet', 'session-associations', 'history');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, createHash('sha256').update(`native:codex:${THREAD}`).digest('hex') + '.json'), JSON.stringify({ taskId: 'task-3', at: 'x' }));
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry());
  const { sessions } = await service.inactive();
  expect(sessions).toEqual([{ id: THREAD, title: 'Saved work', cwd: '/w/saved', updatedAt: new Date(10_000).toISOString(), state: 'inactive', input: 'resume', lastMissionId: 'task-3' }]);
});

it('resumes a saved thread in the Codex App Server, becomes ready once it joins, and Finish ends the hold', async () => {
  const runtimes: Array<[string, boolean]> = [];
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    { runtime: (roleId, on) => { runtimes.push([roleId, on]); } }, { readyMs: 5_000, pollMs: 20 });
  try {
    expect(await service.start(THREAD, 'request-codex-1')).toMatchObject({ state: 'starting', settled: false });
    await vi.waitFor(() => expect(service.receipt(THREAD, 'request-codex-1')).toEqual({
      id: THREAD, requestId: 'request-codex-1', state: 'ready', settled: true, roleId: 'codex-saved' }));
    expect(service.hosts(THREAD)).toBe(true);
    expect(runtimes).toEqual([['codex-saved', true]]);
    // Replays read the stored receipt.
    expect(await service.start(THREAD, 'request-codex-1')).toMatchObject({ state: 'ready' });
    expect(await service.finish(THREAD)).toEqual({ state: 'succeeded' });
    expect(order).toEqual([`resume:${THREAD}`, 'archive', 'unarchive']);
    expect(loaded.has(THREAD)).toBe(false);
    expect(runtimes.at(-1)).toEqual(['codex-saved', false]);
    expect(service.hosts(THREAD)).toBe(false);
  } finally { await service.close(); }
});

it('Finish is uncertain when Codex still lists the thread as loaded', async () => {
  archiveKeepsLoaded = true;
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(), undefined, { readyMs: 5_000, pollMs: 10 });
  try {
    await service.start(THREAD, 'request-codex-2');
    await vi.waitFor(() => expect(service.receipt(THREAD, 'request-codex-2')).toMatchObject({ state: 'ready' }));
    expect(await service.finish(THREAD)).toMatchObject({ state: 'uncertain' });
  } finally { await service.close(); }
});

it('fails and releases the hold when the thread never joins Ours', async () => {
  joinsOnLoad = false;
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(), undefined, { readyMs: 200, pollMs: 20 });
  try {
    await service.start(THREAD, 'request-codex-3');
    await vi.waitFor(() => expect(service.receipt(THREAD, 'request-codex-3')).toMatchObject({ state: 'failed', settled: true }));
    await vi.waitFor(() => expect(service.hosts(THREAD)).toBe(false));
    expect(calls).toContain('thread/unsubscribe');
  } finally { await service.close(); }
});

it('a thread already running and joined is ready without a hold; a Finish of it is not this Fleet\'s', async () => {
  rows.push({ harness: 'codex', nativeId: THREAD, name: 'codex-terminal' });
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry());
  expect(await service.start(THREAD, 'request-codex-4')).toEqual({ id: THREAD, requestId: 'request-codex-4', state: 'ready', settled: true, roleId: 'codex-terminal' });
  expect(await service.finish(THREAD)).toBe('not_hosted');
});

it('finishing a terminal thread ends exactly the running turn first, then unloads it and keeps it saved', async () => {
  const { finishCodexThread } = await import('../src/native-codex-wake.js');
  loaded.add('terminal-thread-1');
  turns = [{ id: 'turn-old', status: 'completed' }, { id: 'turn-now', status: 'inProgress' }];
  expect(await finishCodexThread(socket, 'terminal-thread-1')).toEqual({ state: 'succeeded' });
  expect(order).toEqual(['interrupt:turn-now', 'archive', 'unarchive']);
  expect(archiveWasRecoverable).toBe(true); // crash recovery is durable before the remote archive
  expect(codexArchived('terminal-thread-1')).toBe(false); // confirmed unarchive consumes it
  expect(loaded.has('terminal-thread-1')).toBe(false);
});

it('a thread archived but not unarchived is a failure, never a success', async () => {
  const { finishCodexThread } = await import('../src/native-codex-wake.js');
  loaded.add('terminal-thread-2');
  unarchiveFails = true;
  expect(await finishCodexThread(socket, 'terminal-thread-2')).toEqual({ state: 'failed', reason: 'archived; unarchive failed: unarchive refused' });
  const { codexArchived } = await import('../src/session-hidden.js');
  expect(codexArchived('terminal-thread-2')).toBe(true); // kept startable from Ours
});

it('a thread a failed Finish left archived stays listed and startable: Start unarchives it first, then resumes it', async () => {
  const { markCodexArchived, codexArchived } = await import('../src/session-hidden.js');
  markCodexArchived('thread-0002-archived', 'archived; unarchive failed: unarchive refused');
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(), undefined, { readyMs: 5_000, pollMs: 20 });
  try {
    const { sessions } = await service.inactive();
    expect(sessions.map(row => row.id)).toEqual(['thread-0002-archived', THREAD]);
    expect(sessions[0]).toMatchObject({ title: 'Left archived', cwd: '/w/a', reopenFailed: true, state: 'inactive' });
    expect(calls.filter(call => call === 'thread/list')).toHaveLength(1); // only Fleet's marked threads are read
    await service.start('thread-0002-archived', 'request-codex-a1');
    await vi.waitFor(() => expect(service.receipt('thread-0002-archived', 'request-codex-a1')).toMatchObject({ state: 'ready' }));
    expect(order.slice(0, 2)).toEqual(['unarchive:archived', 'resume:thread-0002-archived']);
    expect(codexArchived('thread-0002-archived')).toBe(false);
  } finally { await service.close(); }
});

it('Start of a thread left archived fails without resuming when Codex refuses the unarchive', async () => {
  const { markCodexArchived, codexArchived } = await import('../src/session-hidden.js');
  markCodexArchived('thread-0002-archived', 'x');
  unarchiveFails = true;
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(), undefined, { readyMs: 5_000, pollMs: 20 });
  try {
    await service.start('thread-0002-archived', 'request-codex-a2');
    await vi.waitFor(() => expect(service.receipt('thread-0002-archived', 'request-codex-a2')).toMatchObject({ state: 'failed', settled: true }));
    expect(calls).not.toContain('thread/resume');
    expect(codexArchived('thread-0002-archived')).toBe(true);
  } finally { await service.close(); }
});

it('a session removed from Ours is not listed or started until Restore', async () => {
  const { hideSession, nativeSessionKey, unhideSession } = await import('../src/session-hidden.js');
  hideSession({ key: nativeSessionKey('codex', THREAD), origin: 'native', harness: 'codex', name: 'Saved work', nativeId: THREAD });
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry());
  expect((await service.inactive()).sessions).toEqual([]);
  await expect(service.start(THREAD, 'request-codex-t1')).rejects.toMatchObject({ code: 'resource_not_found' });
  expect(calls).not.toContain('thread/resume');
  unhideSession(nativeSessionKey('codex', THREAD));
  expect((await service.inactive()).sessions.map(row => row.id)).toEqual([THREAD]);
});

it('an idle thread is unloaded without any interrupt', async () => {
  const { finishCodexThread } = await import('../src/native-codex-wake.js');
  loaded.add('terminal-thread-3');
  turns = [{ id: 'turn-done', status: 'completed' }];
  expect(await finishCodexThread(socket, 'terminal-thread-3')).toEqual({ state: 'succeeded' });
  expect(order).toEqual(['archive', 'unarchive']);
});

// LC #1114: a web-process stop ends only Fleet's hold. The thread, its history and the session's identity stay, and the
// session can still be finished (through the App Server) and started again by the next Fleet process.
it('a web-process stop keeps the Codex session: identity and history stay, Finish and Start still work afterwards', async () => {
  const first = new CodexSessionResume(join(root, 'resumes'), async () => registry(), undefined, { readyMs: 5_000, pollMs: 20 });
  await first.start(THREAD, 'request-codex-r1');
  await vi.waitFor(() => expect(first.receipt(THREAD, 'request-codex-r1')).toMatchObject({ state: 'ready', roleId: 'codex-saved' }));
  await first.close(); // the web process stops; its connection (and hold) goes away
  expect(loaded.has(THREAD)).toBe(true); // the App Server keeps the thread: closing a connection never unloads it
  expect(rows).toContainEqual({ harness: 'codex', nativeId: THREAD, name: 'codex-saved' }); // identity still joined
  const next = new CodexSessionResume(join(root, 'resumes'), async () => registry(), undefined, { readyMs: 5_000, pollMs: 20 });
  try {
    expect(next.receipt(THREAD, 'request-codex-r1')).toMatchObject({ state: 'ready', settled: true }); // settled history
    expect(next.hosts(THREAD)).toBe(false);
    expect(await next.finish(THREAD)).toBe('not_hosted'); // the runtime then unloads it through the App Server
    expect(await next.start(THREAD, 'request-codex-r2')).toMatchObject({ state: 'ready', roleId: 'codex-saved' });
  } finally { await next.close(); }
});

it.each(['{','null',JSON.stringify({id:'another-thread',state:'ready',settled:true})])('never repeats a resume when the on-disk receipt is damaged or misbound (%s)',async raw=>{
  const dir=join(root,'resumes');
  mkdirSync(join(dir,'receipts'),{recursive:true});
  const requestId='old-resume';
  const file=join(dir,'receipts',THREAD+'-'+createHash('sha256').update(requestId).digest('hex')+'.json');
  writeFileSync(file,raw);
  const service=new CodexSessionResume(dir,async()=>registry());
  try {
    await expect(service.start(THREAD,requestId)).rejects.toMatchObject({code:'backend_failure'});
    expect(()=>service.receipt(THREAD,requestId)).toThrow(/receipt/);
    expect(calls).not.toContain('thread/resume');
  } finally {await service.close()}
});

it('does not open a saved thread after workspace authority was revoked while resolving the socket',async()=>{
  let authorized=true;
  const service=new CodexSessionResume(join(root,'resumes'),async()=>{
    authorized=false;
    return registry();
  });
  const guard=()=>{if(!authorized)throw Object.assign(Error('revoked'),{code:'forbidden'})};
  try {
    await expect(service.start(THREAD,'guarded-thread',guard)).rejects.toMatchObject({code:'forbidden'});
    expect(calls).not.toContain('thread/resume');
    expect(()=>service.receipt(THREAD,'guarded-thread')).toThrow(/No such/);
  } finally {await service.close()}
});

it.each(['elsewhere', 'unknown'] as const)('does not resume a saved thread when native ownership is %s', async state => {
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    undefined, { readyMs: 200, pollMs: 10 }, async () => state);
  try {
    await expect(service.start(THREAD, 'ownership-check')).rejects.toMatchObject({
      code: state === 'elsewhere' ? 'conflict' : 'capability_unavailable',
    });
    expect(order).toEqual([]);
    expect(service.hosts(THREAD)).toBe(false);
  } finally { await service.close(); }
});

it('names the missing integration on a shared thread without Ours tools', async () => {
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    undefined, { readyMs: 200, pollMs: 10 }, async () => 'free');
  try {
    await expect(service.start('running-thread', 'ownership-loaded')).rejects.toMatchObject({
      code: 'capability_unavailable', retryable:true, options: { details: { reason: 'integration_unavailable' } },
    });
    expect(order).toEqual([]);
  } finally { await service.close(); }
});

it('requires a new explicit decision for unknown native ownership and never overrides a confirmed owner', async () => {
  let evidence: 'unknown' | 'elsewhere' = 'unknown';
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    undefined, { readyMs: 2000, pollMs: 10 }, async () => evidence);
  try {
    await expect(service.start(THREAD, 'native-override')).rejects.toMatchObject({
      code: 'capability_unavailable', options: { details: { reason: 'ownership_unknown' } },
    });
    expect(order).toEqual([]);
    await service.start(THREAD, 'native-override', undefined, true);
    await vi.waitFor(() => expect(service.receipt(THREAD, 'native-override').state).toBe('ready'));
    expect(order).toEqual(['resume:' + THREAD]);
    await expect(service.start('another-thread', 'next-resume')).rejects.toMatchObject({ code: 'capability_unavailable' });
    evidence = 'elsewhere';
    await expect(service.start('another-thread', 'next-resume', undefined, true)).rejects.toMatchObject({ code: 'conflict' });
    expect(order).toEqual(['resume:' + THREAD]);
  } finally { await service.close(); }
});

it('checks native ownership again after the hold starts and only releases its own subscription', async () => {
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    undefined, { readyMs: 2000, pollMs: 10 }, async () => loaded.has(THREAD) ? 'elsewhere' : 'free');
  try {
    await service.start(THREAD, 'native-collision');
    await vi.waitFor(() => expect(service.receipt(THREAD, 'native-collision').state).toBe('failed'));
    await vi.waitFor(() => expect(service.hosts(THREAD)).toBe(false));
    expect(calls).toContain('thread/unsubscribe');
    expect(order).toEqual(['resume:' + THREAD]);
    expect(loaded.has(THREAD)).toBe(true);
  } finally { await service.close(); }
});

it('attaches to a shared thread with Ours tools and guards only new input after activation', async () => {
  loaded.add('shared-terminal');
  let state: 'free' | 'elsewhere' = 'free';
  let check: undefined | (() => Promise<void>);
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    {runtime: (_role, on, verify) => { check = on ? verify : undefined; }},
    { readyMs: 2000, pollMs: 10 }, async () => state);
  try {
    await service.start('shared-terminal','attach-shared');
    await vi.waitFor(() => expect(service.receipt('shared-terminal','attach-shared').state).toBe('ready'));
    expect(order).toEqual(['resume:shared-terminal']);
    expect(check).toBeTypeOf('function');
    state = 'elsewhere';
    await expect(check!()).rejects.toMatchObject({ code: 'conflict' });
    expect(service.hosts('shared-terminal')).toBe(true);
    state = 'free';
    await expect(check!()).resolves.toBeUndefined();
    expect(order).toEqual(['resume:shared-terminal']);
  } finally { await service.close(); }
});

it('refuses a resume response naming a different thread even if the role appears', async () => {
  const service = new CodexSessionResume(join(root, 'resumes'), async () => registry(),
    undefined, { readyMs: 2000, pollMs: 10 });
  try {
    await service.start('wrong-target', 'mismatched-id');
    await vi.waitFor(() => expect(service.receipt('wrong-target', 'mismatched-id').state).toBe('failed'));
    expect(order).toEqual(['resume:wrong-target']);
    await vi.waitFor(() => expect(service.hosts('wrong-target')).toBe(false));
  } finally { await service.close(); }
});

let respond: ((method:string,params:any)=>any)|undefined;

function catalogue(){
 return new CodexSessionResume(join(root,'resumes'),async()=>registry());
}
it('continues past a fully filtered page with the original provider cursor and no activation',async()=>{
 const cursors:unknown[]=[];
 respond=(method,params)=>{
  if(method!=='thread/list')return;
  cursors.push(params.cursor);
  return params.cursor ? {data:[{id:THREAD,name:'Saved',source:'cli'}],nextCursor:null}
    : {data:[{id:'running-thread'}],nextCursor:'c+/1=?'};
 };
 const service=catalogue();
 const first=await service.inactive(1);
 expect(first.sessions).toEqual([]);
 expect(first.nextCursor).toBeTruthy();
 const second=await service.inactive(1,first.nextCursor);
 expect(second.sessions.map(row=>row.id)).toEqual([THREAD]);
 expect(second.nextCursor).toBeUndefined();
 expect(cursors).toEqual([null,'c+/1=?']);
 expect(calls).not.toContain('thread/resume');
});
it('shows loaded interactive threads without joined roles and distinguishes missing integration from a shared connection', async()=>{
 loaded.add('shared-terminal');
 loaded.add('already-joined');
 loaded.add('internal-exec');
 rows.push({harness:'codex',nativeId:'already-joined',name:'joined'});
 respond=(method,p)=>method==='thread/read'&&p.threadId==='internal-exec'?{thread:{id:p.threadId,source:'exec'}}:undefined;
 const service=catalogue();
 const page=await service.active(20);
 expect(page.sessions).toHaveLength(3);
 expect(page.sessions).toContainEqual(expect.objectContaining({id:'already-joined',roleId:'joined',input:'bridge'}));
 expect(page.sessions).toContainEqual(expect.objectContaining({id:'running-thread',state:'active',reason:'integration_missing',input:'unavailable'}));
 expect(page.sessions).toContainEqual(expect.objectContaining({id:'shared-terminal',state:'active',input:'resume'}));
 expect((await service.session('running-thread')).session).toMatchObject({state:'active',input:'unavailable',reason:'integration_missing'});
 expect(calls).not.toContain('thread/resume');
});
it('reads a saved interactive conversation without loading it and shares live message visibility rules',async()=>{
 respond=(method,p)=>method==='thread/read'?{thread:{id:p.threadId,name:'Before launch',source:'cli',turns:[{items:[
  {type:'userMessage',id:'1',content:[{type:'text',text:'Hi'}]},
  {type:'agentMessage',id:'2',text:'Answer'},
  {type:'agentMessage',id:'3',text:'hidden',display:{mode:'hide'}},
  {type:'agentMessage',id:'4',text:'blocked',moderation:{}},
  {type:'commandExecution',id:'5',text:'private'},
 ]}]}}:undefined;
 const service=catalogue();
 expect((await service.session(THREAD)).session).toMatchObject({id:THREAD,title:'Before launch',state:'inactive',input:'resume'});
 expect((await service.transcript(THREAD,2)).messages).toEqual([{id:'1',role:'user',text:'Hi'},{id:'2',role:'assistant',text:'Answer'}]);
 expect((await service.transcript(THREAD,1)).messages.map(m=>m.id)).toEqual(['2']);
 expect(calls.every(m=>['initialize','thread/read','thread/loaded/list'].includes(m))).toBe(true);
});
it.each(['wrong','ephemeral','internal','hidden','managed','revoked'])('withholds history if the requested identity becomes %s',async kind=>{
 const grant={grant:'g',codexSocket:socket};
 const {hideSession,nativeSessionKey}=await import('../src/session-hidden.js');
 const {agentsRoot}=await import('../src/paths.js');
 respond=(method,p)=>{
  if(method!=='thread/read')return;
  if(kind==='revoked')grant.grant='changed';
  if(kind==='hidden')hideSession({key:nativeSessionKey('codex',THREAD),origin:'native',harness:'codex',name:'Test',nativeId:THREAD});
  if(kind==='managed'){const dir=join(agentsRoot(),'new');mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'.session-id'),THREAD);}
  return {thread:{id:kind==='wrong'?'another-thread':p.threadId,source:kind==='internal'?'exec':'cli',ephemeral:kind==='ephemeral',turns:[]}};
 };
 const service=new CodexSessionResume(join(root,'resumes'),async()=>({...registry(),authorization:()=>grant} as unknown as NativeParticipation));
 await expect(service.transcript(THREAD,20)).rejects.toMatchObject({code:kind==='revoked'?'forbidden':'resource_not_found'});
 expect(calls).not.toContain('thread/resume');
});
it.each(['elsewhere','unknown'] as const)('explains %s ownership in the detail view without starting the thread', async state=>{
 const service=new CodexSessionResume(join(root,'resumes'),async()=>registry(),undefined,undefined,async()=>state);
 expect((await service.session(THREAD)).session).toMatchObject(state==='elsewhere'
  ? {state:'elsewhere',input:'unavailable',reason:'external_owner'}
  : {state:'unknown',input:'resume',reason:'ownership_unknown',confirmUnknownOwner:true});
 expect(calls).not.toContain('thread/resume');
});
it('rejects repeated pagination cursors instead of duplicating a page',async()=>{
 respond=method=>method==='thread/list'?{data:[],nextCursor:'same'}:undefined;
 const service=catalogue();
 const page=await service.inactive(1);
 await expect(service.inactive(1,page.nextCursor)).rejects.toMatchObject({code:'capability_unavailable'});
});

it.each(['approved','outside','different'] as const)('uses only the %s authorized history when thread turns are unsupported',async location=>{
 const home=join(root,'authorized'),dir=join(location==='outside'?root:home,'sessions');
 mkdirSync(dir,{recursive:true});
 const path=join(dir,'history.jsonl');
 writeFileSync(path,[{type:'session_meta',payload:{id:location==='different'?'wrong-thread':THREAD}},
 {type:'event_msg',payload:{type:'item_completed',thread_id:THREAD,item:{id:'answer',type:'AgentMessage',content:[{type:'text',text:'From disk'}]}}}].map(m=>JSON.stringify(m)).join('\n'));
 respond=(method,p)=>method!=='thread/read'?undefined:p.includeTurns?{error:{message:'list_turns is not supported'}}:{thread:{id:THREAD,path,source:'cli'}};
 const service=new CodexSessionResume(join(root,'resumes'),async()=>({...registry(),authorization:()=>({grant:'g',codexSocket:socket,codexHome:home})} as unknown as NativeParticipation));
 const read=service.transcript(THREAD,10);
 if(location==='approved')await expect(read).resolves.toEqual({messages:[{id:'answer',role:'assistant',text:'From disk'}]});
 else await expect(read).rejects.toMatchObject({code:'capability_unavailable'});
 expect(calls).not.toContain('thread/resume');
});

it('reports truncation for a large message and limited history with a saved Codex thread',async()=>{
 respond=(method,p)=>method==='thread/read'?{thread:{id:p.threadId,source:'cli',turns:[{items:[
  {type:'agentMessage',id:'1',text:'Earlier'},
  {type:'agentMessage',id:'2',text:'x'.repeat(33000)},
 ]}]}}:undefined;
 const page=await catalogue().transcript(THREAD,1);
 expect(page.truncated).toBe(true);
 expect(page.messages.map(m=>[m.id,m.text.length,m.truncated])).toEqual([['2',32768,true]]);
});

let desktop=false,allowed=true,permission=false;
it('protects an open Desktop conversation without revealing its path, even if the id is known',async()=>{
 desktop=true;
 const service=catalogue();
 const saved=(await service.inactive()).sessions[0];
 expect(saved).toMatchObject({state:'elsewhere',input:'unavailable',unavailable:{history:{code:'external_history_unavailable'}}});
 expect(saved).not.toHaveProperty('cwd');
 expect(saved).not.toHaveProperty('activity');
 const detail=(await service.session(THREAD)).session;
 expect(detail).not.toHaveProperty('cwd');
 expect(detail.unavailable?.history).toBeDefined();
 await expect(service.transcript(THREAD,5)).rejects.toMatchObject({code:'capability_unavailable'});
 desktop=false;
 await expect(service.transcript(THREAD,5)).resolves.toEqual({messages:[]});
});
it('shows verified opt-in Desktop roles once in active with read-only controls until withdrawn',async()=>{
 desktop=true;permission=true;
 const service=catalogue();
 const page=await service.active();
 const item=page.sessions.find(row=>row.id===THREAD);
 expect(item).toMatchObject({input:'unavailable',roleId:'desktop-'+THREAD,state:'active',reason:{code:'desktop_read_only'}});
 expect((await service.inactive()).sessions.map(row=>row.id)).not.toContain(THREAD);
 expect((await service.session(THREAD)).session).toEqual(item);
 await expect(service.transcript(THREAD,5)).resolves.toEqual({messages:[]});
 allowed=false;
 expect((await service.active()).sessions.map(row=>row.id)).not.toContain(THREAD);
 await expect(service.transcript(THREAD,5)).rejects.toMatchObject({code:'capability_unavailable'});
});
it('denies a Desktop read withdrawn during a thread response',async()=>{
 desktop=true;permission=true;
 respond=(method,p)=>{if(method==='thread/read'&&p.includeTurns)allowed=false;};
 await expect(catalogue().transcript(THREAD,10)).rejects.toMatchObject({code:'capability_unavailable'});
});
it('explains withdrawal before activation and never waits for a new role',async()=>{
 allowed=false;
 loaded.add('shared-terminal');
 const service=catalogue();
 expect((await service.session('shared-terminal')).session).toMatchObject({input:'unavailable',reason:{code:'participation_withdrawn'}});
 await expect(service.start('shared-terminal','withdrawn-01',undefined,true)).rejects.toMatchObject({
   code:'capability_unavailable',options:{details:{reason:'participation_withdrawn'}},
 });
 expect(calls).not.toContain('thread/resume');
});
it('keeps history for a separate terminal without exposing its path or live activity',async()=>{
 respond=method=>method==='thread/read'?{thread:{id:THREAD,source:'cli',cwd:'/private',turns:[]}}:undefined;
 const service=new CodexSessionResume(join(root,'resumes'),async()=>registry(),undefined,undefined,async()=>'elsewhere');
 const row=(await service.session(THREAD)).session;
 expect(row.state).toBe('elsewhere');
 expect(row).not.toHaveProperty('cwd');
 await expect(service.transcript(THREAD,10)).resolves.toEqual({messages:[]});
});

it.each([true,false])('keeps the joined role and history when Desktop also opens its file (permission=%s)',async granted=>{
 desktop=true;permission=granted;loaded.add(THREAD);
 rows.push({harness:'codex',nativeId:THREAD,name:'bound'});
 const service=catalogue();
 const expected={state:'active',roleId:'bound',input:'bridge',unavailable:{input:{code:'external_owner'}}};
 const page=await service.active();
 expect(page.sessions.filter(row=>row.id===THREAD)).toHaveLength(1);
 expect(page.sessions.find(row=>row.id===THREAD)).toMatchObject(expected);
 expect((await service.session(THREAD)).session).toMatchObject(expected);
 await expect(service.transcript(THREAD,5)).resolves.toEqual({messages:[]});
 expect(calls).not.toContain('thread/resume');
});
it('uses the saved metadata date for a protected conversation without publishing other Desktop fields',async()=>{
 desktop=true;
 respond=(method,p)=>method==='thread/read'?{thread:{id:THREAD,source:'vscode',updatedAt:10,cwd:'/private',name:'Private'}}:undefined;
 const row=(await catalogue().session(THREAD)).session;
 expect(row.updatedAt).toBe(new Date(10_000).toISOString());
 expect(row.title).not.toContain('Private');
 expect(row).not.toHaveProperty('cwd');
});
it('gives a usable alternative after leave without promising a reconnect command',async()=>{
 allowed=false;
 expect((await catalogue().session(THREAD)).session.reason).toMatchObject({code:'participation_withdrawn',message:expect.stringContaining('Continue in Codex')});
});

it('reports an unresolved earlier cleanup at once, without opening the thread in Codex', async () => {
  const store = registry();
  store.unfinishedCleanup = id => id === THREAD ? 'unresolved' : undefined;
  const service = new CodexSessionResume(join(root, 'resumes'), async () => store);
  try {
    await expect(service.start(THREAD, 'request-cleanup')).rejects.toMatchObject({
      message: expect.stringContaining(`ours-fleet participation reset codex ${THREAD}`),
      details: { reason: 'registration_cleanup_pending' },
    });
    expect(calls).not.toContain('thread/resume');
  } finally { await service.close(); }
});

it('names a cleanup that did not finish in time instead of suggesting an update', async () => {
  joinsOnLoad = false;
  const store = registry();
  store.unfinishedCleanup = () => 'pending';
  const service = new CodexSessionResume(join(root, 'resumes'), async () => store, undefined, { readyMs: 200, pollMs: 20 });
  try {
    await service.start(THREAD, 'request-pending');
    await vi.waitFor(() => expect(service.receipt(THREAD, 'request-pending')).toMatchObject({ state: 'failed' }));
    const { error } = service.receipt(THREAD, 'request-pending');
    expect(error).toContain('still closing');
    expect(error).not.toContain('Update Ours');
  } finally { await service.close(); }
});
