import { expect, it } from 'vitest';
import { FleetQueryService } from '../../src/application/fleet-query-service.js';

it('lists a connected native participant without granting managed session controls and retires it', async () => {
  let participants = [{ harness: 'codex' as const, cid: 'a'.repeat(64), name: 'fleet-codex-test', lastSeen: Date.now() }];
  const query = new FleetQueryService({
    repository: { list: async () => [], get: async () => undefined } as any,
    supervisor: { liveness: () => { throw Error('Native terminal must not be supervised'); } } as any,
    nativeParticipants: async () => participants,
  });
  expect(await query.list()).toEqual([]);
  const listed = await query.list(true);
  expect(listed).toHaveLength(1);
  expect(listed[0].role).toMatchObject({ id: 'fleet-codex-test', lifetime: 'temporary', nativeParticipation: { harness: 'codex', cid: 'a'.repeat(64) } });
  expect(listed[0].status.session.activity.state).toBe('unobservable');
  // The App ties the session badge, its feed and Ask agent to an agent by status.identityCid.
  expect(listed[0].status.identityCid).toBe('a'.repeat(64));
  expect(listed[0].capabilities.lifecycle).toEqual({start:false,stop:false,restartResume:false,restartFresh:false,remove:false});
  expect(listed[0].capabilities.permissions.respond).toBe(false);
  expect((await query.detail('fleet-codex-test')).role.id).toBe('fleet-codex-test');
  participants = [];
  expect(await query.list(true)).toEqual([]);
  await expect(query.detail('fleet-codex-test')).rejects.toMatchObject({code:'role_not_found'});
});

it('publishes native enrollment and retirement through the same REST and live roles resource used by the app', async () => {
  const { buildWebServer } = await import('../../src/web/server.js');
  const { FleetEventBus } = await import('../../src/web/events.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'native-directory-'));
  let participants: Array<{harness:'codex';cid:string;name:string;lastSeen:number}> = [];
  const repository = {list:async()=>[],get:async()=>undefined} as any;
  const query = new FleetQueryService({repository, supervisor:{} as any,nativeParticipants:async()=>participants});
  const events = new FleetEventBus();
  const auth = {shutdown(){},validateBoundary(){},authenticate(){return {id:'browser'};},sessionValid(){return true;},bindTransport(){return()=>{};}};
  const web = await buildWebServer({query,repository,events,resourceScope:{paths:[root],roots:[],subscribeMutations:fn=>events.subscribeResources(fn)}} as any,{origin:'http://127.0.0.1',host:'127.0.0.1'},{auth:auth as any});
  const address = await web.app.listen({host:'127.0.0.1',port:0});
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = (await fetch(address+'/api/v1/resource-events',{signal:abort.signal})).body!.getReader();
    let received = ''; const decoder = new TextDecoder();
    const until = async (needle:string) => { while(!received.includes(needle)){ const next=await reader!.read(); if(next.done)throw Error('stream ended');received+=decoder.decode(next.value,{stream:true});} };
    await until('resource-connection');
    const connection = JSON.parse(received.split('data: ')[1].split('\n')[0]);
    const response = await fetch(address+'/api/v1/resource-subscriptions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({connectionId:connection.connectionId,viewId:'roles',subscriptionEpoch:1,descriptor:{viewId:'roles',resource:'roles',includeTemporary:true}})});
    expect(response.status).toBe(200);
    await until('"kind":"ready"');
    participants = [{harness:'codex',cid:'a'.repeat(64),name:'fleet-codex-test',lastSeen:Date.now()}];
    received = ''; events.publish('role.changed',{});
    await until('fleet-codex-test');
    expect(received).toContain('nativeParticipation');
    const listed = await fetch(address+'/api/v1/roles?includeTemporary=true').then(r=>r.json()) as any;
    expect(listed.roles[0].role.nativeParticipation.cid).toBe('a'.repeat(64));
    expect(listed.roles[0].status.identityCid).toBe('a'.repeat(64));
    participants = []; received = ''; events.publish('role.changed',{});
    await until('"roles":[]');
    expect(received).toContain('"kind":"snapshot"');
    expect((await web.app.inject({url:'/api/v1/roles?includeTemporary=true'})).json().roles).toEqual([]);
  } finally {abort.abort();await reader?.cancel().catch(()=>{});await web.close();rmSync(root,{recursive:true,force:true});}
}, 15_000);

it('uses native titles and folder fallbacks while keeping stable IDs and disambiguating duplicates',async()=>{
 let participants=[{harness:'codex' as const,cid:'a'.repeat(64),name:'fleet-codex-aaaaaa',lastSeen:Date.now(),title:'Research',cwd:'/work/ours'},
 {harness:'codex' as const,cid:'b'.repeat(64),name:'fleet-codex-bbbbbb',lastSeen:Date.now(),title:'Research',cwd:'/work/ours'},
 {harness:'claude' as const,cid:'c'.repeat(64),name:'fleet-claude-cccccc',lastSeen:Date.now(),title:'',cwd:'/work/ours'}];
 const query=new FleetQueryService({repository:{list:async()=>[],get:async()=>undefined} as any,supervisor:{} as any,nativeParticipants:async()=>participants});
 expect((await query.list(true)).map(r=>r.role.config?.name)).toEqual(['Research · aaaaaa','Research · bbbbbb','ours']);
 participants[0].title='Renamed';
 const row=await query.detail('fleet-codex-aaaaaa');expect(row.role.id).toBe('fleet-codex-aaaaaa');expect(row.role.config?.name).toBe('Renamed');expect(row.role.config?.harness).toBe('codex');
});
