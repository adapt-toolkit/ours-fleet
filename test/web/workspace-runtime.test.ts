import {createRequire} from 'node:module';
import {it,expect} from 'vitest';
import {createServer,request} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {startWebConsole} from '../../src/web/runtime.js';
import {WebAccessStore} from '../../src/web/access.js';
import {ensureMinimalSetup} from '../../src/minimal-setup.js';
import {requestWebControl} from '../../src/web/control.js';
import {enrollWorkspace} from '../../src/workspace-enrollment.js';
async function browserRequest(url:string,options:{method?:string;headers?:Record<string,string>;body?:string}={}) {
 return new Promise<Response>((resolve,reject)=>{const req=request(url,{method:options.method,headers:options.headers},res=>{const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers as Record<string,string>})));res.on('error',reject);});req.on('error',reject);req.end(options.body);});
}
it.each(['https://app.ours.network','https://app.ours-tunnel.com'].flatMap(appOrigin=>[false,true].map(occupied=>({appOrigin,occupied}))))('runs $appOrigin native workspace gateway (occupied preferred port: $occupied)',async({appOrigin,occupied})=>{
 const dir=mkdtempSync(join(tmpdir(),'workspace-runtime-')),previous={...process.env};let running:Awaited<ReturnType<typeof startWebConsole>>|undefined;
 const observed:Array<Record<string,unknown>>=[];
 const provider=createServer((req,res)=>{observed.push({url:req.url,authorization:req.headers.authorization,token:req.headers['x-ours-api-token'],origin:req.headers.origin,csrf:req.headers['x-ours-messenger-csrf']});res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url==='/messenger/api/workspace/enrollment-identity'?{cid:'a'.repeat(64),preserveProfile:true}:req.url==='/messenger/api/workspace/enroll'?{submitted:true,rootCid:'a'.repeat(64),ownerInvite:'fixture-public-owner-invite'}:{workspace:'fixture'}));});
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
  const payload={version:1 as const,appOrigin,hostname:'fixture.ours-tunnel.com',rootName:'different@account',name:'New',surname:'Profile',connectorToken:'fixture-connector',invitation:'fixture-invite',serverCid:'b'.repeat(64),challenge:{nonce:'n'.repeat(43),accountId:'c'.repeat(43),workspaceId:'w'.repeat(43),expiresAt:Date.now()+600000}};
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
  expect(await requestWebControl('link-device-target')).toEqual({origin:'https://fixture.ours-tunnel.com',stateRoot:join(dir,'.ours-fleet')});
  await expect(requestWebControl('link-device-bound',undefined,undefined,'https://different.invalid')).rejects.toThrow(/no connection code was created/);
  const tunnelFile=join(dir,'.ours-fleet','workspace','tunnel.json'),savedTunnel=readFileSync(tunnelFile,'utf8');
  writeFileSync(tunnelFile,JSON.stringify({...JSON.parse(savedTunnel),origin:'https://different.invalid'}));
  await expect(requestWebControl('link-device')).rejects.toThrow(/no connection code was created/);
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite');
  const db=new DatabaseSync(join(webDir,'workspace-devices.db'),{readOnly:true});
  expect(db.prepare('SELECT count(*) as n FROM enrollments').get().n).toBe(0);db.close();
  writeFileSync(tunnelFile,savedTunnel);
  const link=await requestWebControl('link-device');if(!link)throw Error('Expected a device enrollment code');
  const enrolled=await browserRequest(origin+'/fleet/api/v1/devices/enroll',{method:'POST',headers:{Host:host,Origin:appOrigin,'Content-Type':'application/json','Sec-Fetch-Site':'cross-site'},body:JSON.stringify({...link,label:'Browser fixture'})});expect(enrolled.status, enrolled.status===200?undefined:await enrolled.clone().text()).toBe(200);const first=await enrolled.json() as {token:string;device:{id:string}};
  const opposite=appOrigin==='https://app.ours.network'?'https://app.ours-tunnel.com':'https://app.ours.network';
  expect((await browserRequest(origin+'/fleet/api/v1/devices',{headers:{Host:host,Origin:opposite,Authorization:'Bearer '+first.token}})).status).toBe(403);
  const headers={Host:host,Origin:'https://fixture.ours-tunnel.com',Authorization:'Bearer '+first.token};
  // The host serves no page: a framed or linked entry is refused, a direct one is not found, and nothing redirects.
  for(const dest of ['iframe','document'])for(const path of ['/fleet?workspace-frame=1','/fleet','/'])expect((await browserRequest(origin+path,{headers:{Host:host,'Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':dest}})).status,dest+' '+path).toBe(403);
  for(const path of ['/','/fleet','/fleet/chats','/sw.js']){const page=await browserRequest(origin+path,{headers:{Host:host}});expect(page.status,path).toBe(404);expect(page.headers.get('location'),path).toBeNull();expect(page.headers.get('content-type'),path).toContain('application/json');}
  expect((await browserRequest(origin+'/messenger/api/identity',{headers:{Host:host}})).status).toBe(401);
  expect((await browserRequest(origin+'/fleet/api/v1/devices',{headers})).status).toBe(200);
  const upstream=await browserRequest(origin+'/messenger/api/workspace/enroll',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}'});expect(upstream.status).toBe(200);
  expect(observed.at(-1)).toEqual({url:'/messenger/api/workspace/enroll',authorization:undefined,token:'fixture-server-credential-32-characters',origin:providerOrigin,csrf:'1'});
  expect((await browserRequest(origin+'/messenger/api/identity',{headers:{...headers,Authorization:'Bearer invalid'}})).status).toBe(401);
  // The account App reads the shared notification inbox through the same authenticated server gateway.
  const summary=await browserRequest(origin+'/notifications/api/v1/summary',{headers:{...headers,Origin:appOrigin,'Sec-Fetch-Site':'cross-site','X-Ours-Notifications-Producer':'p'.repeat(43)}});expect(summary.status).toBe(200);
  expect(summary.headers.get('access-control-allow-origin')).toBe(appOrigin);
  expect(observed.at(-1)).toEqual({url:'/notifications/api/v1/summary',authorization:undefined,token:'fixture-server-credential-32-characters',origin:undefined,csrf:undefined});
  const linked=await browserRequest(origin+'/fleet/api/v1/devices/link',{method:'POST',headers});expect(linked.status).toBe(200);const secondLink=await linked.json();
  const secondResponse=await browserRequest(origin+'/fleet/api/v1/devices/enroll',{method:'POST',headers:{Host:host,Origin:appOrigin,'Content-Type':'application/json'},body:JSON.stringify({...secondLink,label:'Second browser'})});const second=await secondResponse.json();
  expect((await browserRequest(origin+'/fleet/api/v1/devices/'+first.device.id,{method:'DELETE',headers})).status).toBe(200);
  expect((await browserRequest(origin+'/messenger/api/identity',{headers})).status).toBe(401);
  expect((await browserRequest(origin+'/messenger/api/identity',{headers:{...headers,Authorization:'Bearer '+second.token}})).status).toBe(200);
 }finally{await running?.close();if(reservation.listening)await new Promise<void>(r=>reservation.close(()=>r()));provider.closeAllConnections();await new Promise<void>(r=>provider.close(()=>r()));for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);rmSync(dir,{recursive:true,force:true});}
},30000);
