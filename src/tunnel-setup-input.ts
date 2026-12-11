import {accountApiUrl,accountBasePathField,configuredAccountBasePath,sameAccountRealm,validateConfiguredAccountOrigin,type AccountBasePath} from './account-origin.js';
import { lstatSync, readFileSync } from 'node:fs';
import { decodeWorkspacePayload, type WorkspacePayload } from './workspace-enrollment.js';

/** Read the same private-file transport as enrollment, without consuming the grant. */
export function readTunnelSetupFile(file: string): string {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768)
    throw Error('Setup payload requires an regular file');
  return readFileSync(file, 'utf8');
}

export async function readTunnelSetupStdin(input: AsyncIterable<Buffer | string> = process.stdin): Promise<string> {
  let value = '';
  for await (const chunk of input) {
    value += chunk.toString();
    if (Buffer.byteLength(value) > 32768) throw Error('Tunnel setup payload is too large');
  }
  return value;
}

/** Only a minimal one-use grant is allowed in shell arguments: v2 for the root account deployment, v3 for an isolated one. */
export function readTunnelSetupArgument(input: string): string {
  decodeTunnelSetupGrant(input);
  return input;
}

interface TunnelSetupGrant {appOrigin: string; accountBasePath: AccountBasePath; code: string; expiresAt: number}
/**
 * v2 {version,appOrigin,code,expiresAt} names the root account deployment; v3 adds accountBasePath
 * '/nightly' for the isolated deployment on the same origin. Both must match this host's trusted
 * OURS_ACCOUNT_ORIGIN and OURS_ACCOUNT_BASE_PATH before any network action.
 */
function decodeTunnelSetupGrant(input: string): TunnelSetupGrant {
  if (!/^[A-Za-z0-9_-]{1,32768}$/.test(input.trim())) throw Error('Invalid tunnel setup payload');
  let grant: any;
  try { grant = JSON.parse(Buffer.from(input.trim(), 'base64url').toString()); }
  catch { throw Error('Invalid tunnel setup payload'); }
  const invalid = () => Error('Tunnel setup grant is invalid or expired; get a fresh command from the App');
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) throw invalid();
  const keys = Object.keys(grant).sort().join(',');
  if (!(grant.version === 2 && keys === 'appOrigin,code,expiresAt,version')
    && !(grant.version === 3 && keys === 'accountBasePath,appOrigin,code,expiresAt,version' && grant.accountBasePath === '/nightly')) throw invalid();
  if (!/^[A-Za-z0-9_-]{43}$/.test(grant.code) || !Number.isSafeInteger(grant.expiresAt)
    || grant.expiresAt <= Date.now() || grant.expiresAt > Date.now() + 16 * 60000) throw invalid();
  let appOrigin: string;
  try { appOrigin = validateConfiguredAccountOrigin(grant.appOrigin); } catch { throw invalid(); }
  const accountBasePath: AccountBasePath = grant.version === 3 ? grant.accountBasePath : '';
  if (accountBasePath !== configuredAccountBasePath())
    throw Error('Tunnel setup grant is for a different account deployment than this setup command selects; get a fresh command from the App');
  return {appOrigin, accountBasePath, code: grant.code, expiresAt: grant.expiresAt};
}

/** Redeem the grant by HTTPS POST; long-lived connector credentials remain off argv and URLs. */
export async function redeemTunnelSetup(input: string, request: typeof fetch = fetch): Promise<WorkspacePayload> {
  if (!/^[A-Za-z0-9_-]{1,32768}$/.test(input.trim())) throw Error('Invalid tunnel setup payload');
  // v1 remains supported exclusively by the private file/stdin CLI transports.
  let version: unknown;
  try { version = JSON.parse(Buffer.from(input.trim(), 'base64url').toString())?.version; } catch {}
  if (version === 1) return decodeWorkspacePayload(input);
  const grant = decodeTunnelSetupGrant(input);
  let response: Response;
  try {
    response = await request(accountApiUrl(grant, 'workspace-install-redeem'), {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json', Origin: grant.appOrigin }, body: JSON.stringify({ code: grant.code }),
    });
  } catch { throw Error('Could not reach the account service; setup grant redemption may be unconfirmed. Check the App before requesting a fresh command'); }
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(response.status === 410 ? 'Tunnel setup grant expired or was already used; get a fresh command from the App'
      : `Tunnel setup grant redemption failed (HTTP ${response.status}); check the App before retrying`);
  }
  let result: any;
  try { result = await response.json(); } catch { throw Error('Invalid tunnel setup response'); }
  if (typeof result?.payload !== 'string' || !/^[A-Za-z0-9_-]{1,32768}$/.test(result.payload)) throw Error('Invalid tunnel setup response');
  const payload = decodeWorkspacePayload(result.payload);
  if (!sameAccountRealm(payload, grant)) throw Error('Tunnel setup response origin mismatch');
  return payload;
}

/** Inspect only public destination metadata; this never consumes a one-use grant. */
export interface TunnelSetupTarget {workspaceId:string;appOrigin:string;accountBasePath?:'/nightly'}
export async function inspectTunnelSetup(input:string,request:typeof fetch=fetch):Promise<TunnelSetupTarget> {
  let version:unknown;try{version=JSON.parse(Buffer.from(input.trim(),'base64url').toString()).version;}catch{}
  if(version===1){const p=decodeWorkspacePayload(input);return {workspaceId:p.challenge.workspaceId,appOrigin:p.appOrigin,...(p.accountBasePath?{accountBasePath:p.accountBasePath}:{})};}
  const grant=decodeTunnelSetupGrant(input);
  let response:Response;try{response=await request(accountApiUrl(grant,'workspace-install-inspect'),{method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(15000),headers:{Origin:grant.appOrigin,'Content-Type':'application/json'},body:JSON.stringify({code:grant.code})});}
  catch{throw Error('Could not inspect the account setup command; existing setup and grant preserved');}
  if(!response.ok){await response.body?.cancel();throw Error('Setup command inspection failed; existing setup and grant preserved');}
  let target:any;try{target=await response.json();}catch{throw Error('Invalid setup command inspection response');}
  if(!target || Object.keys(target).join(',')!=='workspaceId' || typeof target.workspaceId!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(target.workspaceId))throw Error('Invalid setup command inspection response');
  return {workspaceId:target.workspaceId,appOrigin:grant.appOrigin,...accountBasePathField(grant.accountBasePath)};
}

export function verifyTunnelSetupTarget(target:TunnelSetupTarget|undefined,payload:WorkspacePayload):void {
  if(target && (target.workspaceId!==payload.challenge.workspaceId || !sameAccountRealm(target,payload)))throw Error('Redeemed setup command differs from inspected destination; existing setup preserved');
}
