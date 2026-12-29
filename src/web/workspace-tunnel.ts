import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { realExec, type Exec } from '../exec.js';
import { assertSecureCloudflaredVersion, cloudflaredUnavailableError, CLOUDFLARED_VERSION_TIMEOUT_MS } from '../security-versions.js';
import { stateRoot } from '../paths.js';

export interface WorkspaceTunnel {
  /** Start the connector again after it was stopped for leading elsewhere; the Owner or setup asks for it, never a timer. */
  reopen(): void;
  close(): Promise<void>;
}
/** Reads the connector's settings from the connector itself, on a port chosen here; undefined while it does not answer. */
export interface TunnelInspection { port(): Promise<number>; read(port: number): Promise<unknown> }
const readTunnelConfig = async (port: number): Promise<unknown> => {
  const response = await fetch(`http://127.0.0.1:${port}/config`, { signal: AbortSignal.timeout(2_000), redirect: 'error' });
  return response.ok ? await response.json() : undefined;
};
/** The first settings arrive from the account's side shortly after connecting, so look often at first. */
const FIRST_CHECKS = 40, FIRST_CHECK_MS = 250, CHECK_MS = 1_000, UNREADABLE_LIMIT = 60, REOPEN_GRACE_MS = 10_000;

/**
 * Where these settings lead: only to this workspace's own address (`own`), somewhere else (`elsewhere`),
 * or not to be told from this answer (`unknown`), which says nothing against the connector.
 * The account's side can change them at any time, and the connector obeys; nothing on this computer
 * can refuse for it. Leading anywhere else would open this computer's other local services.
 */
export function tunnelDirection(value: unknown, hostname: string, port: number): { state: 'own' | 'unknown' } | { state: 'elsewhere'; reason: string } {
  const elsewhere = (reason: string) => ({ state: 'elsewhere', reason }) as const;
  const config = (value as { config?: Record<string, unknown> } | undefined)?.config;
  if (!config || typeof config !== 'object') return { state: 'unknown' };
  const routing = config['warp-routing'] as { enabled?: unknown } | null | undefined;
  if (routing && typeof routing === 'object' && routing.enabled) return elsewhere('it opens a private network route');
  const rules = config.ingress ?? [];
  if (!Array.isArray(rules)) return { state: 'unknown' };
  for (const rule of rules as Array<Record<string, unknown> | null>) {
    const service = rule?.service;
    if (typeof service === 'string' && /^http_status:\d{3}$/.test(service)) continue;
    if (service !== `http://127.0.0.1:${port}` || rule?.hostname !== hostname) return elsewhere('it leads to another address on this computer or network');
  }
  return { state: 'own' };
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); });
});

export async function startWorkspaceTunnel(origin: string, port: number, exec: Exec = realExec, inspection: TunnelInspection = { port: freePort, read: readTunnelConfig }): Promise<WorkspaceTunnel> {
  const dir=join(stateRoot(),'workspace'),file=join(dir,'tunnel.json');
  if(!existsSync(file))return {reopen(){},async close(){}};
  const config=JSON.parse(readFileSync(file,'utf8')) as {origin:string;tokenFile:string};
  if(config.origin!==origin)throw Error('Workspace tunnel requires its configured public origin');
  const tokenFile=join(dir,'connector');if(config.tokenFile!==tokenFile)throw Error('Unexpected connector credential path');
  const stat=lstatSync(tokenFile);if(!stat.isFile() || stat.isSymbolicLink() || stat.uid!==process.getuid?.())throw Error('Connector credential must be an owned regular file');
  const hostname=new URL(origin).hostname;
  // The connector is the executable named cloudflared on this process's PATH, the
  // same lookup spawn uses. Its version is verified before the first start and
  // before every reconnect, so a downgrade is refused and an upgrade is picked up.
  const verify=async()=>{
    const result=await exec('cloudflared',['--version'],{timeout:CLOUDFLARED_VERSION_TIMEOUT_MS});
    if(result.code!==0)throw Error(cloudflaredUnavailableError(result.code===127?'not found':'version check failed'));
    assertSecureCloudflaredVersion(result.stdout);
  };
  await verify();
  let stopped=false,refused=false,reopened=0,child:ChildProcess|undefined,timer:NodeJS.Timeout|undefined,watch:NodeJS.Timeout|undefined,backoff=1000,reported='';
  const schedule=()=>{if(stopped || refused)return;timer=setTimeout(reconnect,backoff);backoff=Math.min(30000,backoff*2);};
  // A refused or unverifiable connector is never started; retry after the backoff.
  const reconnect=()=>{timer=undefined;void Promise.all([verify(),inspection.port()]).then(([,metrics])=>{reported='';launch(metrics);},(error:Error)=>{
    if(stopped)return;
    if(error.message!==reported)console.error(`Workspace tunnel not restarted: ${error.message}`);
    reported=error.message;schedule();
  });};
  /** Stop for good: starting it again by itself would only open the same way again. */
  const refuse=(running:ChildProcess,reason:string)=>{
    clearTimeout(watch);
    // Setup has just corrected the settings; this reading may still be of the earlier ones.
    if(Date.now()<reopened){reopened=0;running.kill('SIGKILL');return;}
    refused=true;clearTimeout(timer);running.kill('SIGKILL');
    console.error(`Workspace tunnel stopped: ${reason}. This computer is not reachable from the App. Check the workspace in the App, then run ours-fleet web restart.`);
  };
  const guard=(running:ChildProcess,metrics:number)=>{
    let checks=0,unreadable=0;
    const check=async()=>{
      let value:unknown;try{value=await inspection.read(metrics);}catch{/* counted below */}
      if(stopped || refused || child!==running)return;
      checks++;
      const direction=tunnelDirection(value,hostname,port);
      if(direction.state==='elsewhere'){refuse(running,direction.reason);return;}
      // Not being able to look is no reason to cut the Owner off: Fleet itself asks for a linked
      // device and a sealed channel wherever the tunnel leads. Say so, and keep looking.
      if(direction.state==='own'){if(unreadable>=UNREADABLE_LIMIT)console.error('Workspace tunnel settings can be checked again.');unreadable=0;}
      else if(++unreadable===UNREADABLE_LIMIT)console.error('Workspace tunnel settings cannot be checked at the moment. The tunnel stays open; checking goes on.');
      watch=setTimeout(()=>void check(),checks<FIRST_CHECKS?FIRST_CHECK_MS:CHECK_MS);
    };
    watch=setTimeout(()=>void check(),FIRST_CHECK_MS);
  };
  const launch=(metrics:number)=>{if(stopped || refused)return;const running=child=spawn('cloudflared',['tunnel','--no-autoupdate','--metrics',`127.0.0.1:${metrics}`,'run','--token-file',tokenFile],{stdio:'ignore'});let scheduled=false;
    // Keep an error listener for the child's whole lifetime, including shutdown.
    const retry=()=>{if(child===running)clearTimeout(watch);if(scheduled || stopped)return;scheduled=true;schedule();};running.on('error',retry);running.once('exit',retry);
    if(running.pid)guard(running,metrics);};
  launch(await inspection.port());
  return {
    reopen(){if(stopped)return;backoff=1000;if(refused){refused=false;reconnect();}else reopened=Date.now()+REOPEN_GRACE_MS;},
    // A failed spawn has no pid and reports error/close rather than exit.
    async close(){stopped=true;clearTimeout(timer);clearTimeout(watch);const current=child;if(!current?.pid || current.exitCode!==null || current.signalCode!==null)return;await new Promise<void>(resolve=>{const timeout=setTimeout(()=>{current.kill('SIGKILL');resolve();},5000);current.once('close',()=>{clearTimeout(timeout);resolve();});current.kill('SIGTERM');});},
  };
}
