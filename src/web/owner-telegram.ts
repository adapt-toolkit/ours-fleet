import { requireBoundOwner } from './owner-agents.js';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { OwnerChoiceError, type Admission, type Outcome } from '../application/owner-operations.js';
import { digest } from '../assistant-chat/store.js';
import {
  ownerTelegramChannel,
  ownerChannelInstructions,
  telegramManagement,
} from './telegram-routes.js';
import { statusChannel } from '../statuses/telegram.js';
import { checkTarget } from './owner-consent.js';
import { issuingWorkspace } from './owner-browser.js';
import type { WebAuth } from './auth.js';
import type { WebServices } from './server.js';

const key = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/);
const token = z.string().min(1).max(128);
const handler = z.strictObject({ kind: z.enum(['agent', 'session']), id: token });
const botList = z.array(
  z.object({
    name: key,
    username: token.nullish(),
    healthy: z.boolean().optional(),
    chats: z.array(
      z.object({
        route: key,
        revision: token.optional(),
        chatType: token.nullish(),
        target: handler.strip().nullish(),
        connectedBy: z.object({ verified: z.boolean() }).nullish(),
      }),
    ),
  }),
);
function reject(): never {
  throw new FleetError('forbidden', 'Explicit App authority required');
}
function stale(): never {
  throw new FleetError('stale_state', 'Check the latest Telegram settings');
}
export async function ownerTelegram(
  s: WebServices,
  a: Admission,
  auth: WebAuth | undefined,
  changed: () => void,
): Promise<Outcome> {
  const { action, target, params } = a.input;
  if (a.actor || !s.telegram) return reject();
  const api = telegramManagement(s.telegram);
  const notice = async (text: string) => {
    try {
      await (await s.session('Assistant')).fleetNotice?.('owner_channel', text);
    } catch {
      /* The next launch reads the stored choice. */
    }
  };
  const done = { state: 'succeeded' };
  const proof = { confirmation: z.literal(target).optional(), revision: token };
  const change = action !== 'telegram.get';
  if (change) {
    checkTarget(a);
    key.parse(target);
  } else z.literal('telegram').parse(target);
  if (action === 'channel.clear') {
    const p = z.strictObject(proof).parse(params);
    const channel = ownerTelegramChannel();
    if (!channel || channel.route !== target || digest(channel) !== p.revision) return stale();
    api.clearPrimary();
    changed();
    await notice(api.stoppedText);
    return done;
  }
  if (action === 'telegram.status' && params.enabled === false) {
    const p = z.strictObject({ ...proof, enabled: z.literal(false) }).parse(params);
    const current = statusChannel();
    if (!current || current.route !== target || digest(current) !== p.revision) return stale();
    changed();
    await api.delivery({ route: null });
    return done;
  }
  const bots = botList.parse(await api.listBots()).map((b) => ({ ...b, revision: digest(b) }));
  requireBoundOwner(a);
  const primary = ownerTelegramChannel(),
    delivery = statusChannel();
  if (!change) {
    // Match known keys before private bot names and route labels are stripped.
    const {bot,route}=z.strictObject({bot:key.optional(),route:key.optional()}).parse(params);
    const selected = bots.filter(b => bot === undefined || b.name === bot);
    return {
      ...done,
      bots: route === undefined ? selected : selected
        .map(b => ({...b,chats:b.chats.filter(c => c.route === route)}))
        .filter(b => b.chats.length),
      primary: primary?.route,
      primaryRevision: primary && digest(primary),
      delivery: delivery?.route,
      deliveryRevision: delivery && digest(delivery),
    };
  }
  if (action === 'bot.delete') {
    const p = z.strictObject(proof).parse(params);
    const matches = bots.filter((b) => b.name === target);
    if (matches.length !== 1 || matches[0]!.revision !== p.revision || matches[0]!.chats.length)
      return stale();
    if (primary?.bot === target) return reject();
    changed();
    await api.removeBot(target);
    return done;
  }
  const rows = bots.flatMap((b) => b.chats).filter((r) => r.route === target);
  if (rows.length !== 1 || !rows[0]!.revision || rows[0]!.revision !== params.revision)
    return stale();
  if (action === 'channel.set') {
    const p = z.strictObject(proof).parse(params);
    if (primary) return reject();
    const value = await api.primary({ route: target }, p.revision);
    changed();
    await notice(ownerChannelInstructions(value).join('\n'));
    return done;
  }
  if (action === 'telegram.status') {
    const p = z.strictObject({ ...proof, enabled: z.literal(true), deviceId:token.optional() }).parse(params);
    if (delivery) return reject();
    if (!auth) throw new OwnerChoiceError('app_not_open');
    const workspace = issuingWorkspace(auth, a.scope, p.deviceId);
    changed();
    await api.delivery({ route: target, revision: p.revision, workspace });
    return done;
  }
  if (primary?.route === target || delivery?.route === target) return reject();
  if (action === 'route.edit') {
    const p = z.strictObject({ ...proof, to: handler }).parse(params);
    changed();
    await api.move(target, { target: p.to, expectedRevision: p.revision });
  } else if (action === 'route.delete') {
    const p = z.strictObject(proof).parse(params);
    changed();
    await api.disconnect(target, p.revision);
  } else return reject();
  return done;
}
