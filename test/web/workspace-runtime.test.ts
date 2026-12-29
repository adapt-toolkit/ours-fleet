import { agentId } from '../fixtures/agent-id.mjs';
import {it,expect} from 'vitest';
import {createServer,request} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {startWebConsole} from '../../src/web/runtime.js';
import {WebAccessStore} from '../../src/web/access.js';
import {ensureMinimalSetup} from '../../src/minimal-setup.js';
import {requestWebControl} from '../../src/web/control.js';
import {enrollWorkspace} from '../../src/workspace-enrollment.js';
import {sealedDevice} from './sealed-device.js';
async function browserRequest(url:string,options:{method?:string;headers?:Record<string,string>;body?:string}={}) {
 return new Promise<Response>((resolve,reject)=>{const req=request(url,{method:options.method,headers:options.headers},res=>{const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers as Record<string,string>})));res.on('error',reject);});req.on('error',reject);req.end(options.body);});
}
it.each(['https://app.ours.network','https://app.ours-tunnel.com'].flatMap(appOrigin=>[false,true].map(occupied=>({appOrigin,occupied}))))('runs $appOrigin native workspace gateway (occupied preferred port: $occupied)',async({appOrigin,occupied})=>{
 const dir=mkdtempSync(join(tmpdir(),'workspace-runtime-')),previous={...process.env};let running:Awaited<ReturnType<typeof startWebConsole>>|undefined;
 const observed:Array<Record<string,unknown>>=[];
 const provider=createServer((req,res)=>{observed.push({url:req.url,authorization:req.headers.authorization,token:req.headers['x-ours-api-token'],origin:req.headers.origin,csrf:req.headers['x-ours-messenger-csrf']});res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url==='/messenger/api/identity'?{address:agentId('messenger') + '@'+'a'.repeat(64),principal:'default'}:{workspace:'fixture'}));});
 provider.listen(0,'127.0.0.1');await once(provider,'listening');const providerOrigin='http://127.0.0.1:'+(provider.address() as {port:number}).port;
 const reservation=createServer();reservation.listen(0,'127.0.0.1');await once(reservation,'listening');const port=(reservation.address() as {port:number}).port;if(!occupied)await new Promise<void>(r=>reservation.close(()=>r()));
 try{
  for(const key of ['OURS_PORT','OURS_STATE_DIR','OURS_API_TOKEN','OURS_DAEMON_ID','OURS_DAEMON_URL','OURS_DAEMON_CREDENTIAL_PATH'])delete process.env[key];
  // A patched fixture connector, never the host's cloudflared with a fixture token.
  const bin=join(dir,'bin');mkdirSync(bin);writeFileSync(join(bin,'cloudflared'),'#!/bin/sh\n[ "$1" = --version ] && { echo "cloudflared version 2026.10.2 (built fixture)"; exit 0; }\nexec /bin/sleep 600\n',{mode:0o700});process.env.PATH=bin+':'+process.env.PATH;
  process.env.OURS_FLEET_HOME=dir;const profile=join(dir,'profile.json'),credential=join(dir,'server-credential');writeFileSync(credential,'fixture-server-credential-32-characters\n',{mode:0o600});writeFileSync(profile,JSON.stringify({serverUrl:providerOrigin,endpoint:providerOrigin+'/daemon',expectedInstanceId:'12345678-1234-1234-1234-123456789abc',credentialPath:credential}),{mode:0o600});process.env.OURS_CONFIG=profile;
  const config=join(dir,'fleet.yaml');await ensureMinimalSetup(config);
  const access=new WebAccessStore();access.write({version:1,mode:'none'});
  await expect(enrollWorkspace({} as Parameters<typeof enrollWorkspace>[0],config)).rejects.toThrow('requires protected web access');
  expect(observed.length).toBe(0);access.write({version:1,mode:'pairing'});
  const payload={version:1 as const,appOrigin,hostname:'fixture.ours-tunnel.com',name:'New',surname:'Profile',connectorToken:'fixture-connector',challenge:{nonce:'n'.repeat(43),accountId:'c'.repeat(43),workspaceId:'w'.repeat(43),expiresAt:Date.now()+600000}};
  await enrollWorkspace(payload,config,{preserveProfile:true});
  const webDir=join(dir,'.ours-fleet','web'),selection=join(webDir,'port-selection.json');
  if(occupied)writeFileSync(selection,JSON.stringify({expiresAt:Date.now()+60000}),{mode:0o600});
  const options={configPath:config,binPath:process.execPath,port,publicOrigin:'https://fixture.ours-tunnel.com',control:true};
  running=await startWebConsole(options);
  const bound=JSON.parse(readFileSync(join(webDir,'workspace-port.json'),'utf8')) as {port:number};
  expect(bound.port).toBeGreaterThan(0);
  if(occupied){
   expect(bound.port).not.toBe(port);expect(reservation.listening).toBe(true);
   // A normal restart uses the persisted listener without enrollment's fallback authority.
   await running.close();running=undefined;rmSync(selection);
   running=await startWebConsole({...options,port:bound.port});
   expect(JSON.parse(readFileSync(join(webDir,'workspace-port.json'),'utf8')).port).toBe(bound.port);
   expect(reservation.listening).toBe(true);
  }else expect(bound.port).toBe(port);
  const origin='http://127.0.0.1:'+bound.port,host='fixture.ours-tunnel.com';
  const code=await requestWebControl('link-device') as {version:number;origin:string;hostKey:string;enrollment:string;workspaceId:string;expiresAt:number};
  expect(code).toMatchObject({version:2,origin:'https://'+host});expect(code.hostKey).toMatch(/^[\w-]{43}$/);
  // What a tunnel can read here is the workspace's public name, and nothing else, from any address.
  const identity=await browserRequest(origin+'/fleet/api/v1/workspace/identity',{headers:{Host:host}});
  expect(identity.status).toBe(200);expect(await identity.json()).toEqual({workspaceId:code.workspaceId});
  // Every listener of this process, not only the one the tunnel should lead to.
  const listeners=readdirSync('/proc/self/fd').length ? execFileSync('ss',['-ltnpH'],{encoding:'utf8'}).split('\n').filter(line=>line.includes(`pid=${process.pid},`)).map(line=>Number(/127\.0\.0\.1:(\d+)/.exec(line)?.[1])).filter(value=>value && value!==(provider.address() as {port:number}).port && !(reservation.listening && value===port)) : [];
  expect(listeners.length).toBeGreaterThanOrEqual(2);expect(listeners).toContain(bound.port);
  const before=observed.length;
  for(const listener of listeners)for(const Host of [host,'127.0.0.1:'+listener,'localhost'])
   for(const headers of [{},{Origin:appOrigin},{Origin:'https://'+host},{'Sec-Fetch-Site':'none'},{Authorization:'Bearer '+code.hostKey},{'X-Ours-Gateway':'x'.repeat(43)},{Cookie:'ofs_session=x','X-Forwarded-For':'127.0.0.1'},{'CF-Connecting-IP':'192.0.2.1','CF-Ray':'x','CDN-Loop':'cloudflare',Authorization:'Bearer '+'b'.repeat(43)}])
    for(const [method,path] of [['GET','/'],['GET','/fleet'],['GET','/fleet/api/v1/devices'],['GET','/api/v1/devices'],['GET','/api/v1/meta'],['POST','/api/v1/auth/bootstrap'],['POST','/api/v1/auth/anonymous'],['POST','/fleet/api/v1/devices/pair'],['POST','/fleet/api/v1/devices/enroll'],['POST','/fleet/api/v1/devices/refresh'],['GET','/messenger/api/identity'],['POST','/messenger/api/contacts/add'],['POST','/api/v1/layout-bindings/binding/control']]) {
     const response=await browserRequest(`http://127.0.0.1:${listener}${path}`,{method,headers:{Host,...headers as Record<string,string>,'Content-Type':'application/json'},...(method==='POST'?{body:JSON.stringify({...code,label:'x'})}:{})}).catch(()=>undefined);
     // The transport's own inner port speaks no HTTP at all; everything that does answers with a refusal.
     if(response)expect([400,401,403,404,426],`${listener} ${method} ${path} ${JSON.stringify(headers)}`).toContain(response.status);
     const text=await response?.text() ?? '';expect(text).not.toContain(code.enrollment);expect(text).not.toContain('"devices"');
    }
  expect(observed.length).toBe(before);
  // A key nobody linked gets a channel that can only ask for a link; Fleet and the services never hear of it.
  const stranger=await sealedDevice(origin,code);
  for(const [method,path] of [['GET','/fleet/api/v1/devices'],['GET','/fleet/api/v1/devices/current'],['POST','/fleet/api/v1/devices/link'],['GET','/fleet/api/v1/meta'],['GET','/fleet/api/v1/roles'],['GET','/messenger/api/identity'],['POST','/messenger/api/contacts/add'],['GET','/notifications/api/v1/summary'],['GET','/cowork/api/x'],['GET','/daemon/voice/credentials'],['GET','/fleet/api/v1/devices/pair'],['POST','/fleet/api/v1/devices/pair/'],['POST','/fleet/api/v1/devices/../devices/pair']]) {
   const response=await stranger.request(path,{method,...(method==='POST'?{body:'{}'}:{})});
   expect(response.status,`${method} ${path}`).toBe(401);expect(await response.text()).not.toContain('devices');
  }
  expect((await stranger.pair('Wrong code','w'.repeat(43))).status).toBe(403);
  expect((await requestWebControl('list-devices') as {devices:unknown[]}).devices).toEqual([]);
  expect(observed.length).toBe(before);await stranger.close();
  // The same code still links a device through the sealed channel: no readable attempt spent it.
  const device=await sealedDevice(origin,code);
  expect((await device.pair('Browser fixture')).status).toBe(200);
  expect(await (await device.request('/fleet/api/v1/devices')).json()).toMatchObject({devices:[{label:'Browser fixture',revokedAt:null}]});
  expect((await device.request('/messenger/api/contacts/add',{method:'POST',body:'{}'})).status).toBe(200);
  expect(observed.at(-1)).toEqual({url:'/messenger/api/contacts/add',authorization:undefined,token:'fixture-server-credential-32-characters',origin:providerOrigin,csrf:'1'});
  expect((await device.request('/notifications/api/v1/summary',{headers:{'X-Ours-Notifications-Producer':'p'.repeat(43)}})).status).toBe(200);
  expect(observed.at(-1)).toEqual({url:'/notifications/api/v1/summary',authorization:undefined,token:'fixture-server-credential-32-characters',origin:undefined,csrf:undefined});
  // The linked device makes the code for the next one; this computer lists and removes them.
  const next=await (await device.request('/fleet/api/v1/devices/link',{method:'POST'})).json() as typeof code;expect(next).toMatchObject({version:2,hostKey:code.hostKey});
  const second=await sealedDevice(origin,next);expect((await second.pair('Second browser')).status).toBe(200);
  const {devices}=await requestWebControl('list-devices') as {devices:Array<{id:string;label:string}>};expect(devices.map(value=>value.label).sort()).toEqual(['Browser fixture','Second browser']);
  expect(await requestWebControl({command:'remove-device',id:devices.find(value=>value.label==='Browser fixture')!.id})).toEqual({removed:true});
  const removed=await device.request('/messenger/api/identity');expect(removed.status).toBe(401);expect(removed.headers.get('x-ours-workspace-auth')).toBe('rejected');
  expect((await second.request('/messenger/api/identity')).status).toBe(200);
  // A device that removes itself hears the answer before its channel closes.
  const own=await second.request('/fleet/api/v1/devices/current',{method:'DELETE'});expect(own.status).toBe(200);expect(await own.json()).toEqual({revoked:true});
  expect((await second.request('/messenger/api/identity')).status).toBe(401);
  await device.close();await second.close();
 }finally{await running?.close();if(reservation.listening)await new Promise<void>(r=>reservation.close(()=>r()));provider.closeAllConnections();await new Promise<void>(r=>provider.close(()=>r()));for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);rmSync(dir,{recursive:true,force:true});}
},30000);
