import { agentId } from '../fixtures/agent-id.mjs';
import {it,expect,vi,afterEach} from 'vitest';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {WebAccessStore} from '../../src/web/access.js';
import {WebAuth} from '../../src/web/auth.js';
import {WorkspaceDeviceStore} from '../../src/web/workspace-devices.js';
import {ensureMinimalSetup} from '../../src/minimal-setup.js';
import {checkWorkspaceConnector,enrollWorkspace,readWorkspaceBinding} from '../../src/workspace-enrollment.js';

// Root ('') and isolated '/nightly' account deployments share one origin; the binding records which one.
const appOrigin='https://app.ours.network',host='fixture.ours-tunnel.com';
afterEach(()=>{vi.restoreAllMocks();});
const payload=(accountBasePath?:'/nightly')=>({version:1 as const,appOrigin,...(accountBasePath?{accountBasePath}:{}),hostname:host,name:'N',surname:'S',connectorToken:'fixture-connector',challenge:{nonce:'n'.repeat(43),accountId:'c'.repeat(43),workspaceId:'w'.repeat(43),expiresAt:Date.now()+600000}});
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'account-base-path-binding-')),previous={...process.env};
 for(const key of ['OURS_PORT','OURS_STATE_DIR','OURS_API_TOKEN','OURS_DAEMON_ID','OURS_DAEMON_URL','OURS_DAEMON_CREDENTIAL_PATH','OURS_ACCOUNT_ORIGIN','OURS_ACCOUNT_BASE_PATH'])delete process.env[key];
 process.env.OURS_FLEET_HOME=dir;
 const calls:string[]=[];
 const provider=createServer((req,res)=>{calls.push(req.url ?? '');res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url==='/messenger/api/identity'?{address:agentId('messenger') + '@'+'a'.repeat(64),principal:'default'}:{}));});
 provider.listen(0,'127.0.0.1');await once(provider,'listening');const providerOrigin='http://127.0.0.1:'+(provider.address() as {port:number}).port;
 const profile=join(dir,'profile.json'),credential=join(dir,'server-credential');writeFileSync(credential,'fixture-server-credential-32-characters\n',{mode:0o600});writeFileSync(profile,JSON.stringify({serverUrl:providerOrigin,endpoint:providerOrigin+'/daemon',expectedInstanceId:'12345678-1234-1234-1234-123456789abc',credentialPath:credential}),{mode:0o600});process.env.OURS_CONFIG=profile;
 const config=join(dir,'fleet.yaml');await ensureMinimalSetup(config);
 new WebAccessStore().write({version:1,mode:'pairing'});
 const close=async()=>{provider.closeAllConnections();await new Promise<void>(r=>provider.close(()=>r()));for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);rmSync(dir,{recursive:true,force:true});};
 return {dir,config,calls,binding:join(dir,'.ours-fleet','workspace','binding.json'),close};
}

it('records the isolated deployment in the binding and omits it for root',async()=>{
 const f=await fixture();
 try{
  await enrollWorkspace(payload(),f.config,{preserveProfile:true});
  expect('accountBasePath' in JSON.parse(readFileSync(f.binding,'utf8'))).toBe(false);
  expect(readWorkspaceBinding()).toEqual({workspaceId:'w'.repeat(43),hostWorkspaceId:expect.any(String),appOrigin});
  rmSync(f.binding);
  await enrollWorkspace(payload('/nightly'),f.config,{preserveProfile:true});
  expect(JSON.parse(readFileSync(f.binding,'utf8')).accountBasePath).toBe('/nightly');
  expect(readWorkspaceBinding()?.accountBasePath).toBe('/nightly');
  const valid=readFileSync(f.binding,'utf8');
  for(const accountBasePath of ['/stable','/nightly/',null]){
   writeFileSync(f.binding,JSON.stringify({...JSON.parse(valid),accountBasePath})+'\n',{mode:0o600});
   expect(()=>readWorkspaceBinding(),String(accountBasePath)).toThrow('Workspace binding record is invalid');
  }
 }finally{await f.close();}
},30000);

it('never silently moves a binding between deployments sharing the origin',async()=>{
 const f=await fixture();
 try{
  await enrollWorkspace(payload(),f.config,{preserveProfile:true});
  const root=readFileSync(f.binding,'utf8'),before=f.calls.length;
  await expect(enrollWorkspace(payload('/nightly'),f.config,{preserveProfile:true})).rejects.toThrow(/Account deployment change \(origin or account path\) requires explicit --migrate-app-origin/);
  expect(readFileSync(f.binding,'utf8')).toBe(root);
  expect(f.calls.slice(before)).not.toContain('/messenger/api/identity/profile');
  // A credential-free renewal is only for the deployment this host is bound to.
  expect(()=>checkWorkspaceConnector({...payload('/nightly'),connectorToken:undefined})).toThrow(/renews an existing host/);
  expect(()=>checkWorkspaceConnector({...payload(),connectorToken:undefined})).not.toThrow();
  await enrollWorkspace(payload('/nightly'),f.config,{preserveProfile:true,migrateAppOrigin:true});
  expect(JSON.parse(readFileSync(f.binding,'utf8')).accountBasePath).toBe('/nightly');
  await expect(enrollWorkspace(payload(),f.config,{preserveProfile:true})).rejects.toThrow(/requires explicit --migrate-app-origin/);
  expect(JSON.parse(readFileSync(f.binding,'utf8')).accountBasePath).toBe('/nightly');
 }finally{await f.close();}
},30000);

it('names the bound isolated deployment in the public workspace identity only',()=>{
 const dir=mkdtempSync(join(tmpdir(),'account-base-path-identity-'));
 try{
  const devices=new WorkspaceDeviceStore(dir);
  const auth=(accountBasePath?:'/nightly')=>new WebAuth('https://'+host,host,Date.now,undefined,undefined,devices,appOrigin,accountBasePath);
  expect(auth().workspaceIdentity()).toEqual({workspaceId:devices.workspaceId});
  expect(auth('/nightly').workspaceIdentity()).toEqual({workspaceId:devices.workspaceId,accountBasePath:'/nightly'});
  devices.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
