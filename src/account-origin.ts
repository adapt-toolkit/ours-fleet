/** Syntax validation for an authority already selected by trusted private state/configuration. */
export function validateAccountOrigin(value:unknown):string {
  let url:URL;
  try { if(typeof value!=='string')throw Error(); url=new URL(value); } catch { throw Error('Unsupported account origin'); }
  if(url.protocol!=='https:' || url.origin!==value || url.username || url.password)throw Error('Unsupported account origin');
  return value as string;
}
/** Incoming grants/payloads must match explicit operator configuration before any network action. */
export function validateConfiguredAccountOrigin(value:unknown):string {
  const configured=validateAccountOrigin(process.env.OURS_ACCOUNT_ORIGIN);
  if(value!==configured)throw Error('Unsupported account origin');
  return configured;
}
const dnsName=(value:unknown):value is string=>typeof value==='string' && value.length<=253 && value.includes('.') && value.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
export function validateConfiguredWorkspaceHost(value:unknown):boolean {
  if(!dnsName(value))return false;
  if(process.env.OURS_WORKSPACE_HOST!==undefined)return dnsName(process.env.OURS_WORKSPACE_HOST) && value===process.env.OURS_WORKSPACE_HOST;
  const domain=process.env.OURS_WORKSPACE_DOMAIN;
  return dnsName(domain) && value.endsWith('.'+domain) && !value.slice(0,-domain.length-1).includes('.');
}
/**
 * The account deployment's path under its origin: '' for the root deployment, or exactly '/nightly'
 * for the isolated nightly deployment that shares the origin. Nothing else is accepted (no other
 * paths, dot segments, encoded separators, query, fragment or URL).
 */
export type AccountBasePath=''|'/nightly';
export const ISOLATED_ACCOUNT_BASE_PATH='/nightly';
/** Syntax validation for a recorded realm; undefined (records written before realms existed) is the root deployment. */
export function validateAccountBasePath(value:unknown):AccountBasePath {
  if(value===undefined || value==='')return '';
  if(value===ISOLATED_ACCOUNT_BASE_PATH)return value;
  throw Error('Unsupported account base path');
}
/** The account base path this host's trusted setup environment selects (OURS_ACCOUNT_BASE_PATH; unset is the root deployment). */
export function configuredAccountBasePath():AccountBasePath {
  return validateAccountBasePath(process.env.OURS_ACCOUNT_BASE_PATH);
}
/** An incoming grant or payload's realm must match operator configuration on origin AND base path before any network action. */
export function validateConfiguredAccountRealm(origin:unknown,basePath:unknown):{appOrigin:string;accountBasePath:AccountBasePath} {
  const appOrigin=validateConfiguredAccountOrigin(origin);
  let accountBasePath:AccountBasePath;
  try{accountBasePath=validateAccountBasePath(basePath);}catch{throw Error('Unsupported account base path');}
  if(accountBasePath!==configuredAccountBasePath())throw Error('Unsupported account base path');
  return {appOrigin,accountBasePath};
}
/** The URL of an account API route in a realm. The Origin header of such a request is the origin alone. */
export function accountApiUrl(realm:{appOrigin:string;accountBasePath?:string},route:string):string {
  return validateAccountOrigin(realm.appOrigin)+validateAccountBasePath(realm.accountBasePath)+'/account-api/'+route;
}
/** Recorded realms are equal when origin and base path both match; a missing base path is the root deployment. */
export function sameAccountRealm(a:{appOrigin:string;accountBasePath?:string},b:{appOrigin:string;accountBasePath?:string}):boolean {
  return a.appOrigin===b.appOrigin && validateAccountBasePath(a.accountBasePath)===validateAccountBasePath(b.accountBasePath);
}
/** The wire/record form: the field is omitted for the root deployment. */
export function accountBasePathField(basePath:AccountBasePath):{accountBasePath?:'/nightly'} {
  return basePath ? {accountBasePath:basePath} : {};
}
