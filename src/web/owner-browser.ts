import { SUBSCRIPTION_PROVIDERS } from '../subscriptions/store.js';
import { z } from 'zod';
import { digest } from '../assistant-chat/store.js';
import { FleetError } from '../application/errors.js';
import type { Admission, Outcome } from '../application/owner-operations.js';
import type { WebAuth, BrowserSession } from './auth.js';
import type { WebServices } from './server.js';
import { requireTarget, requireChoice } from './owner-consent.js';

type Lease = Pick<BrowserSession, 'id' | 'absoluteExpiresAt'> & { workspace?: string };
const requests = new WeakMap<WebAuth, Map<string, Lease>>();
// Only the authenticated POST which inserted the message can bind it.
// Never put browser identifiers in the message, MCP request or receipt.
export function bindBrowserRequest(auth: WebAuth, id: string, session: Lease) {
  const index = requests.get(auth) ?? new Map<string, Lease>();
  if (index.has(id)) return;
  if (index.size >= 2048) index.delete(index.keys().next().value!);
  index.set(id, { id: session.id, absoluteExpiresAt: session.absoluteExpiresAt, ...(session.workspace ? {workspace:session.workspace} : {}) });
  requests.set(auth, index);
}
function denied(): never {
  throw new FleetError('forbidden', 'A current browser request is required');
}
export function issuingBrowser(auth: WebAuth, source: string) {
  const browser = requests.get(auth)?.get(source);
  if (!source.startsWith('ap1_') || !browser || !auth.sessionValid(browser)) return denied();
  return browser;
}
export async function browserAction(
  s: WebServices,
  a: Admission,
  auth: WebAuth | undefined,
  changed: () => void,
): Promise<Outcome> {
  if (!auth) return denied();
  const { source, target, params, action } = a.input;
  const browser = issuingBrowser(auth, source);
  if (action === 'device.logout') {
    requireTarget(a);
    z.strictObject({ confirmation: z.literal('device') }).parse(params);
    auth.logoutSession(browser);
    changed();
    return { state: 'succeeded' };
  }
  const subscriptions = s.subscriptions ?? denied();
  const provider = z.enum(SUBSCRIPTION_PROVIDERS).parse(target);
  requireChoice(a, provider);
  if (action === 'login.start') {
    requireTarget(a);
    z.strictObject({ confirmation: z.literal(provider) }).parse(params);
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
  requireTarget(a);
  z.strictObject({ confirmation: z.literal(provider), revision: z.literal(revision) }).parse(
    params,
  );
  login.cancel();
  changed();
  return { state: 'succeeded', code: login.view().state };
}
