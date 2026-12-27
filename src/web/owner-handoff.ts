import { requireBoundOwner } from './owner-agents.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { OwnerChoiceError, type Admission, type Outcome } from '../application/owner-operations.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { issuingBrowser } from './owner-browser.js';
import { checkTarget } from './owner-consent.js';
import type { WebAuth } from './auth.js';
import type { WebServices } from './server.js';

type Kind = 'invite' | 'accept' | 'repair' | 'bot' | 'pairing' | 'device';
interface Request {
  scope: string;
  target: string;
  kind: Kind;
  revision: string;
  expiresAt: number;
  state: 'pending' | 'opened' | 'cancelled' | 'succeeded' | 'uncertain';
  identity?: { address: string; generation: number };
}
// Only a short-lived choice lives here. There is no credential or invitation
// material on the ticket, in the conversation, or in a durable receipt.
const byBrowser = new WeakMap<WebAuth, Map<string, Request>>();
function refused(): never {
  throw new FleetError('forbidden', 'Open the original browser request');
}
function stale(): never {
  throw new FleetError('stale_state', 'Check the latest device request');
}
function current(auth: WebAuth, id: string, scope: string) {
  const entries = byBrowser.get(auth),
    item = entries?.get(id);
  if (!item || item.scope !== scope) return;
  if (item.expiresAt <= Date.now()) {
    entries!.delete(id);
    return;
  }
  return item;
}
export function pendingSetup(auth: WebAuth, id: string, scope: string) {
  const item = current(auth, id, scope);
  if (item?.state !== 'pending') return;
  const { kind, target, revision, expiresAt } = item;
  return { kind, target, revision, expiresAt };
}
export async function beginSetup(
  s: WebServices,
  a: Admission,
  auth: WebAuth | undefined,
  changed: () => void,
): Promise<Outcome> {
  if (!auth) throw new OwnerChoiceError('app_not_open');
  const { action, target } = a.input;
  const {deviceId,...params} = a.input.params;
  const { id } = issuingBrowser(auth, a.scope, deviceId);
  const proof = { confirmation: z.literal(target).optional() };
  const prior = current(auth, id, a.scope);
  if (action === 'setup.status') {
    z.strictObject({}).parse(params);
    if (!prior || prior.target !== target) return refused();
    return { state: 'succeeded', code: prior.state, revision: prior.revision };
  }
  checkTarget(a);
  if (action === 'setup.cancel') {
    const p = z.strictObject({ ...proof, revision: z.string() }).parse(params);
    if (
      !prior ||
      prior.target !== target ||
      prior.revision !== p.revision ||
      prior.state !== 'pending'
    )
      return stale();
    prior.state = 'cancelled';
    changed();
    return { state: 'succeeded', code: prior.state };
  }
  if (prior?.state === 'pending') return stale();
  let kind: Kind, identity: Request['identity'];
  if (action === 'contact.invite' || action === 'contact.accept') {
    const p = z
      .strictObject({
        ...proof,
        sender: z.string().regex(OURS_ADDRESS).optional(),
        generation: z.int().positive(),
      })
      .parse(params);
    const live = await (await s.session(target)).agentContacts?.();
    const row = z
      .object({
        identity: z.object({
          address: z.string().regex(OURS_ADDRESS),
          generation: z.int().positive(),
        }),
      })
      .parse(live);
    if (
      row.identity.generation !== p.generation ||
      (p.sender !== undefined && canonicalAddress(row.identity.address) !== canonicalAddress(p.sender))
    )
      return stale();
    identity = { address: canonicalAddress(row.identity.address), generation: p.generation };
    kind = action === 'contact.invite' ? 'invite' : 'accept';
  } else if (action === 'bot.edit') {
    z.strictObject(proof).parse(params);
    z.string()
      .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/)
      .parse(target);
    kind = 'repair';
  } else if (action === 'setup.begin') {
    kind = z
      .strictObject({ ...proof, kind: z.enum(['device', 'bot', 'pairing']) })
      .parse(params).kind;
    if (kind !== 'pairing' && target !== kind) return refused();
  } else return refused();
  requireBoundOwner(a);
  const entries = byBrowser.get(auth) ?? new Map<string, Request>();
  for (const [browser, item] of entries) if (item.expiresAt <= Date.now()) entries.delete(browser);
  if (
    entries.size >= 1024 ||
    entries.get(id)?.state === 'pending' ||
    issuingBrowser(auth, a.scope, deviceId).id !== id
  )
    return stale();
  const revision = randomUUID();
  entries.set(id, {
    target,
    kind,
    identity,
    scope: a.scope,
    revision,
    expiresAt: Date.now() + 600000,
    state: 'pending',
  });
  byBrowser.set(auth, entries);
  changed();
  return { state: 'accepted', code: 'pending', revision };
}
// Called only by the authenticated, CSRF-checked device endpoint. A setup
// opened in an existing App panel continues there under normal App authority.
export async function openSetup(
  s: WebServices,
  auth: WebAuth,
  id: string,
  scope: string,
  body: unknown,
) {
  const item = current(auth, id, scope);
  if (!item || item.state !== 'pending') return stale();
  const proof = { scopeToken: z.literal(scope), revision: z.literal(item.revision) };
  if (!item.identity) {
    if (!z.strictObject(proof).safeParse(body).success) return refused();
    item.state = 'opened';
    return { state: 'opened' };
  }
  const input =
    item.kind === 'invite'
      ? z.strictObject({ ...proof, mode: z.enum(['one_time', 'public']) }).safeParse(body)
      : z.strictObject({ ...proof, invite: z.string().trim().min(1).max(32768) }).safeParse(body);
  if (!input.success || !s.oursTools) return refused();
  const args = input.data;
  const request =
    'mode' in args
      ? { tool: 'generate_invite', arguments: { mode: args.mode } }
      : { tool: 'add_contact', arguments: { invite: args.invite } };
  item.state = 'uncertain';
  try {
    const result = await s.oursTools.call(item.target, request, item.identity);
    if (
      result.agent !== item.target ||
      result.identity.generation !== item.identity.generation ||
      canonicalAddress(result.identity.address) !== item.identity.address ||
      result.result.isError
    )
      throw Error();
    if (item.kind === 'invite') {
      const parsed = z
        .object({
          structuredContent: z.object({ blob: z.string().nullish() }).nullish(),
          content: z
            .array(z.object({ type: z.string(), text: z.string().optional() }))
            .default([]),
        })
        .parse(result.result);
      // Match the App's InvitationDialog. Never use display text to replace
      // an invalid code returned in the structured result.
      const blob =
        parsed.structuredContent?.blob ??
        parsed.content
          .filter((row) => row.type === 'text')
          .map((row) => row.text)
          .join('\n')
          .trim()
          .split(/\n\s*\n/)
          .at(-1);
      if (!blob || !/^[A-Za-z0-9+/=_-]{1,32768}$/.test(blob)) throw Error();
      item.state = 'succeeded';
      return { state: 'succeeded', blob };
    }
    item.state = 'succeeded';
    return { state: 'succeeded' };
  } catch {
    throw new FleetError(
      'capability_unavailable',
      'Check the agent before starting another request',
    );
  }
}
