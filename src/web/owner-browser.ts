import { SUBSCRIPTION_PROVIDERS } from '../subscriptions/store.js';
import { z } from 'zod';
import { digest } from '../assistant-chat/store.js';
import { FleetError } from '../application/errors.js';
import { OwnerChoiceError, type Admission, type Outcome } from '../application/owner-operations.js';
import type { WebAuth, BrowserSession } from './auth.js';
import type { WebServices } from './server.js';
import { checkTarget } from './owner-consent.js';

type Lease = Pick<BrowserSession, 'id' | 'absoluteExpiresAt'> & { workspace?: string };
// A lease comes only from the authenticated personal App routes. Never
// expose a browser cookie, access token or login code through MCP.
/** How long after its last request a device counts as having the App open. */
const OPEN_MS = 5 * 60_000;
const sessions = new WeakMap<WebAuth, Map<string, Lease & {scope:string}>>();
export function bindAppBrowser(auth: WebAuth, scope: string, session: Lease) {
  const index = sessions.get(auth) ?? new Map<string, Lease & {scope:string}>();
  const prior = index.get(session.id);
  for (const [id,lease] of index) if (!auth.sessionValid(lease)) index.delete(id);
  if (index.size >= 2048 && !index.has(session.id)) return;
  const workspace = session.workspace ?? (prior?.scope === scope ? prior.workspace : undefined);
  // A linked device keeps its access while the App is closed; only one in use now counts as open.
  index.set(session.id, {id:session.id,absoluteExpiresAt:Math.min(session.absoluteExpiresAt,Date.now()+OPEN_MS),scope,workspace});
  sessions.set(auth,index);
}
function denied(): never {
  throw new FleetError('forbidden', 'Open the personal App on one device or select its deviceId.');
}
function active(auth: WebAuth, scope: string) {
  return [...(sessions.get(auth)?.values() ?? [])].filter(b => b.scope === scope && auth.sessionValid(b));
}
function browserKey(b: Lease) {
  return b.id.startsWith('workspace:') ? b.id.slice(10) : digest(['app-browser',b.id]);
}
export function activeDevices(auth: WebAuth, scope: string) {
  return active(auth,scope).map(browserKey);
}
function selectBrowser(live: Lease[], deviceId?: unknown) {
  if (!live.length) throw new OwnerChoiceError('app_not_open');
  const matches = live.filter(b => deviceId === undefined || deviceId === browserKey(b));
  if (matches.length !== 1)
    throw new OwnerChoiceError(matches.length ? 'device_required' : 'device_unavailable', live.map(browserKey));
  return matches[0]!;
}
export function issuingBrowser(auth: WebAuth, scope: string, deviceId?: unknown) {
  return selectBrowser(active(auth,scope),deviceId);
}
export function issuingWorkspace(auth: WebAuth, scope: string, deviceId?: unknown) {
  const live = active(auth,scope);
  const common = live[0]?.workspace;
  if (deviceId === undefined && common && live.every(b => b.workspace === common)) return common;
  const {workspace} = selectBrowser(live,deviceId);
  if (!workspace) throw new OwnerChoiceError('workspace_unavailable');
  return workspace;
}
export async function browserAction(
  s: WebServices,
  a: Admission,
  auth: WebAuth | undefined,
  changed: () => void,
): Promise<Outcome> {
  if (!auth) throw new OwnerChoiceError('app_not_open');
  const {target,action} = a.input;
  const {deviceId,...params} = a.input.params;
  checkTarget(a);
  if (action === 'device.logout') {
    z.strictObject({confirmation:z.literal(target).optional()}).parse(params);
    if (deviceId !== undefined && deviceId !== target) return denied();
    auth.logoutSession(issuingBrowser(auth,a.scope,target));
    changed();
    return {state:'succeeded'};
  }
  const browser = issuingBrowser(auth,a.scope,deviceId);
  const subscriptions = s.subscriptions ?? denied();
  const provider = z.enum(SUBSCRIPTION_PROVIDERS).parse(target);
  if (action === 'login.start') {
    z.strictObject({ confirmation: z.literal(provider).optional() }).parse(params);
    const started = await subscriptions.startLogin(provider, browser.id, true);
    changed();
    return { state: 'accepted', code: started.state };
  }
  const login = subscriptions.delegatedLogin(browser.id, provider);
  if (!login) return denied();
  const view = login.view();
  const revision = digest([view.loginId, provider]);
  if (action === 'login.status') return { state: 'succeeded', code: view.state, revision };
  if (action !== 'login.cancel') return denied();
  z.strictObject({ confirmation: z.literal(provider).optional(), revision: z.literal(revision) }).parse(
    params,
  );
  login.cancel();
  changed();
  return { state: 'succeeded', code: login.view().state };
}
