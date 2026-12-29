import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { WebAuth } from '../../src/web/auth.js';
import { WorkspaceDeviceStore } from '../../src/web/workspace-devices.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { PEER, pair, peer } from './device-fixture.js';
import { createPrefixGateway } from '../../src/web/prefix-gateway.js';
import { buildWebServer } from '../../src/web/server.js';
import { AuditSink, type AuditEvent } from '../../src/web/audit.js';
import { FleetError } from '../../src/application/errors.js';

it('reports a gateway connection failure without claiming device rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-cors-502-'));
  const store = new WorkspaceDeviceStore(dir), appOrigin = 'https://app.ours.network';
  const auth = new WebAuth('http://localhost', 'localhost', Date.now, new TrustedDeviceStore(join(dir, 'trusted')), undefined, store, appOrigin);
  const device = pair(store);
  const upstream = createServer(); upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  const gateway = createPrefixGateway({ auth, peer: peer(auth), fleetOrigin: upstreamOrigin, services: [{ prefix: '/notifications', origin: upstreamOrigin }] });
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening');
  const origin = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
  auth.setBoundary(upstreamOrigin, new URL(upstreamOrigin).host);
  try {
    const headers = { [PEER]: device.publicKey };
    const failure = await fetch(origin + '/notifications/api/v1/summary', { headers });
    expect(failure.status).toBe(502); expect(failure.headers.get('x-ours-workspace-auth')).toBeNull();
    expect((await failure.json()).error.code).toBe('upstream_unavailable');
    expect(store.valid(device.device.id)).toBe(true);
    store.revoke(device.device.id);
    const rejected = await fetch(origin + '/notifications/api/v1/summary', { headers });
    expect(rejected.status).toBe(401); expect(rejected.headers.get('x-ours-workspace-auth')).toBe('rejected'); await rejected.text();
  } finally { await gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('marks only device validation failure, strips forged service provenance and records bounded safe diagnostics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-provenance-'));
  const store = new WorkspaceDeviceStore(dir);
  const appOrigin = 'https://app.ours.network';
  const auth = new WebAuth('http://localhost', 'localhost', Date.now, new TrustedDeviceStore(join(dir, 'trusted')), undefined, store, appOrigin);
  let forwarded: Record<string, unknown> = {}, calls = 0;
  const upstream = createServer((req, res) => {
    calls++; forwarded = req.headers;
    res.writeHead(401, { 'x-ours-workspace-auth': 'rejected', 'x-ours-request-id': 'forged-id' }); res.end('service refused');
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const recorded: AuditEvent[] = [];
  const gateway = createPrefixGateway({ auth, peer: peer(auth), fleetOrigin: upstreamOrigin, services: [{ prefix: '/messenger', origin: upstreamOrigin }], audit: { record: async event => { recorded.push(event); } } });
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening');
  const origin = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
  auth.setBoundary(upstreamOrigin, new URL(upstreamOrigin).host);
  const one = pair(store), two = pair(store);
  const headers = (device: { publicKey: string }) => ({ [PEER]: device.publicKey, 'x-ours-workspace-auth': 'rejected', 'x-ours-request-id': 'attacker-id' });
  const web = await buildWebServer({ audit: new AuditSink(join(dir, 'audit')) } as any, { origin: upstreamOrigin, host: new URL(upstreamOrigin).host }, { auth });
  const fleet = (token: string) => ({ host: new URL(upstreamOrigin).host, authorization: `Bearer ${token}` });
  web.app.get('/api/v1/business-refusal', async () => { throw new FleetError('unauthorized', 'business authorization refused'); });
  try {
    for (const device of [one, two]) {
      const response = await fetch(origin + '/messenger/private-resource?private=not-for-audit', { headers: headers(device) });
      expect(response.status).toBe(401);
      expect(response.headers.get('x-ours-workspace-auth')).toBe('service');
      expect(response.headers.get('x-ours-request-id')).not.toBe('forged-id');
      expect(store.valid(device.device.id)).toBe(true);
      await response.text();
    }
    expect(forwarded['x-ours-workspace-auth']).toBeUndefined(); expect(forwarded['x-ours-request-id']).toBeUndefined();
    expect(recorded.map(event => event.result)).toEqual(['upstream_401', 'upstream_401']);
    const tokens = [one, two].map(device => auth.deviceToken(device.device.id));
    store.revoke(one.device.id);
    const before = calls;
    const rejected = await fetch(origin + '/messenger/private-resource', { headers: headers(one) });
    expect(rejected.status).toBe(401); expect(rejected.headers.get('x-ours-workspace-auth')).toBe('rejected'); await rejected.text();
    expect(calls).toBe(before); expect(recorded.at(-1)?.result).toBe('device_rejected');
    const fleetRejected = await web.app.inject({ url: '/api/v1/auth/session', headers: fleet(tokens[0]) });
    expect(fleetRejected.statusCode).toBe(401); expect(fleetRejected.headers['x-ours-workspace-auth']).toBe('rejected');
    const business = await web.app.inject({ url: '/api/v1/business-refusal', headers: fleet(tokens[1]) });
    expect(business.statusCode).toBe(401); expect(business.headers['x-ours-workspace-auth']).toBeUndefined();
    for (let i = 0; i < 65; i++) { const response = await fetch(origin + '/messenger/private-resource', { headers: headers(one) }); await response.text(); }
    expect(recorded).toHaveLength(60);
    const diagnostic = JSON.stringify(recorded);
    for (const value of [one.publicKey, two.publicKey, ...tokens, 'private-resource', 'not-for-audit', 'attacker-id', 'forged-id']) expect(diagnostic).not.toContain(value);
  } finally {
    await gateway.close(); await web.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); rmSync(dir, { recursive: true, force: true });
  }
});

it('authenticates conversation events with local cookies and the gateway\'s device names, never cursor credentials',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'conversation-auth-'));
  const store=new WorkspaceDeviceStore(dir), foreignStore=new WorkspaceDeviceStore(join(dir,'foreign'));
  const origin='https://fleet.example',appOrigin='https://app.ours.network';
  const auth=new WebAuth(origin,'fleet.example',Date.now,new TrustedDeviceStore(join(dir,'trusted')), {version:1,mode:'none'},store,appOrigin);
  const session=auth.anonymous({headers:{host:'fleet.example',origin}} as any);
  const device=pair(store),token=auth.deviceToken(device.device.id),foreign=new WebAuth(origin,'fleet.example',Date.now,new TrustedDeviceStore(join(dir,'foreign-trusted')),undefined,foreignStore,appOrigin).deviceToken(pair(foreignStore).device.id);
  // Missing observer deliberately distinguishes authenticated admission (409) from rejection (401).
  const web=await buildWebServer({audit:new AuditSink(join(dir,'audit'))} as any,{origin,host:'fleet.example'},{auth});
  const url='/api/v1/roles/A/conversation/events?expectedGeneration=g&after=0';
  try {
    for(const headers of [
      {host:'fleet.example',cookie:`ofs_session=${session.id}`},
      {host:'fleet.example',origin,cookie:`ofs_session=${session.id}`,'sec-fetch-site':'same-origin'},
      {host:'fleet.example',origin:appOrigin,authorization:`Bearer ${token}`},
    ])expect((await web.app.inject({url,headers})).statusCode).toBe(409);
    const rejected=await web.app.inject({url,headers:{host:'fleet.example',origin:appOrigin,authorization:`Bearer ${foreign}`}});
    expect(rejected.statusCode).toBe(401);expect(rejected.headers['x-ours-workspace-auth']).toBe('rejected');
    expect((await web.app.inject({url:url+'&token='+token,headers:{host:'fleet.example'}})).statusCode).toBe(401);
    store.revoke(device.device.id);
    expect((await web.app.inject({url,headers:{host:'fleet.example',origin:appOrigin,authorization:`Bearer ${token}`}})).statusCode).toBe(401);
  } finally {await web.close();foreignStore.close();rmSync(dir,{recursive:true,force:true});}
});

it('streams hosted conversation role events through the Fleet prefix until the device is removed',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'conversation-prefix-')),store=new WorkspaceDeviceStore(dir);
  const auth=new WebAuth('http://localhost','localhost',Date.now,new TrustedDeviceStore(join(dir,'trusted')),undefined,store,'https://accounts.example.test');
  const device=pair(store);
  let disposed=0;
  const role={roleId:'A',roleRevision:1,roleLifetime:'missing',availability:'missing',health:'healthy'};
  const web=await buildWebServer({audit:new AuditSink(join(dir,'audit')),observeRole:()=>({snapshot:()=>role,subscribe:()=>({snapshot:role,unsubscribe(){}}),dispose(){disposed++;}})} as any,{origin:'http://localhost',host:'localhost'},{auth});
  await web.app.listen({host:'127.0.0.1',port:0});const upstream=web.app.listeningOrigin;
  const gateway=createPrefixGateway({auth,peer:peer(auth),fleetOrigin:upstream,services:[]});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  const origin=`http://127.0.0.1:${(gateway.server.address() as {port:number}).port}`;
  auth.setBoundary(origin,new URL(origin).host,{hosts:[new URL(upstream).host]});
  const abort=new AbortController();
  try {
    const response=await fetch(origin+'/fleet/api/v1/roles/A/conversation/events?expectedGeneration=g',{headers:{[PEER]:device.publicKey},signal:abort.signal});
    expect(response.status).toBe(200);expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader=response.body!.getReader(),first=await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"type":"role"');
    auth.revokeWorkspaceDevice(device.device.id);
    await expect.poll(()=>disposed).toBe(1);
  } finally {abort.abort();await gateway.close();web.app.server.closeAllConnections();await web.close();rmSync(dir,{recursive:true,force:true});}
});

it('serves the resource protocol to a linked device through the Fleet prefix',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'resource-cors-')),store=new WorkspaceDeviceStore(dir);
  const auth=new WebAuth('http://localhost','localhost',Date.now,new TrustedDeviceStore(join(dir,'trusted')),undefined,store,'https://accounts.example.test');
  const device=pair(store);
  const web=await buildWebServer({audit:new AuditSink(join(dir,'audit')),configuration:{read:()=>({revision:'r',model:{agents:{}}})},presetProvenance:{read:()=>({role:{},brain:{},template:{},layout:{}})},resourceScope:{paths:[dir],roots:[]}} as any,{origin:'http://localhost',host:'localhost'},{auth});
  await web.app.listen({host:'127.0.0.1',port:0});const upstream=web.app.listeningOrigin;
  const gateway=createPrefixGateway({auth,peer:peer(auth),fleetOrigin:upstream,services:[]});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  const origin=`http://127.0.0.1:${(gateway.server.address() as {port:number}).port}`;
  auth.setBoundary(origin,new URL(origin).host,{hosts:[new URL(upstream).host]});
  const bearer={[PEER]:device.publicKey},abort=new AbortController();
  try {
    const events=await fetch(origin+'/fleet/api/v1/resource-events',{headers:bearer,signal:abort.signal});
    expect(events.status).toBe(200);
    expect(events.headers.get('content-type')).toContain('text/event-stream');expect(events.headers.get('x-content-type-options')).toBe('nosniff');
    const reader=events.body!.getReader(),decoder=new TextDecoder();let records='';
    const until=async(test:(text:string)=>boolean)=>{while(!test(records)){const next=await reader.read();if(next.done)throw Error('unexpected close');records+=decoder.decode(next.value,{stream:true});}};
    await until(text=>text.includes('resource-connection'));
    const connection=JSON.parse(records.split('data: ')[1].split('\n')[0]);
    const registered=await fetch(origin+'/fleet/api/v1/resource-subscriptions',{method:'POST',headers:{...bearer,'content-type':'application/json','x-ours-messenger-csrf':'1'},body:JSON.stringify({connectionId:connection.connectionId,viewId:'config',subscriptionEpoch:1,descriptor:{viewId:'config',resource:'configuration'}})});
    expect(registered.status).toBe(200);
    const binding=await registered.json() as {baselineId:string};
    const bound={'x-resource-connection':connection.connectionId,'x-resource-view':'config','x-resource-epoch':'1','x-resource-baseline':binding.baselineId};
    const read=await fetch(origin+'/fleet/api/v1/configuration',{headers:{...bearer,...bound}});
    expect(read.status).toBe(200);await read.json();
    for(const name of ['x-resource-producer','x-resource-revision','x-resource-source-generation','x-resource-source-position']) {
      expect(read.headers.get(name)).toBeTruthy();
    }
    await reader.cancel();
    const anonymous=await fetch(origin+'/fleet/api/v1/resource-events',{headers:{origin:auth.appOrigin!}});
    expect(anonymous.status).toBe(401);expect(anonymous.headers.get('content-type')).not.toContain('text/event-stream');await anonymous.text();
  } finally {abort.abort();await gateway.close();web.app.server.closeAllConnections();await web.close();rmSync(dir,{recursive:true,force:true});}
});
