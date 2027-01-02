import { ownAgentName } from '../application/agent-display-name.js';
import { type StatusChannel, setStatusChannel, statusChannel, statusError } from '../statuses/telegram.js';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { readPrivateFile } from '@ours.network/sdk/connector';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { readClientProfile } from '../client-profile.js';
import { FleetError } from '../application/errors.js';
import { OURS_ADDRESS } from '../ours-address.js';
import { stateRoot } from '../paths.js';
import type { WebAuth } from './auth.js';

/**
 * Telegram for Ours App: bots, their chats and who handles each, one-time pairing, and the Owner's primary channel.
 *
 * Fleet owns no Telegram state of its own beyond primary-channel and status delivery choices: bots, tokens, routes and pairings live
 * in the Telegram connector, reached on its loopback control API. Every route here requires an authenticated App
 * session; targets are resolved by Fleet to real identities on this host (never taken from the request), and a
 * token is passed through once on add and never returned.
 */

export type TelegramTargetKind = 'agent' | 'session';
export interface TelegramTarget { kind: TelegramTargetKind; id: string }
export interface ResolvedTelegramTarget extends TelegramTarget { peerCid: string; peerAgentId: string; label: string }
export interface TelegramRoutes {
  /** The Ours identity a target delivers to on this host; throws FleetError when it has none (never guessed). */
  resolveTarget(target: TelegramTarget): Promise<ResolvedTelegramTarget>;
  /** Connector control API base URL (tests, explicit setups); otherwise resolved per call by connectorEndpoint(). */
  connectorUrl?: string;
  /**
   * Tell a running Assistant, as an authenticated Owner prompt from the App, that the primary channel changed. Resolves
   * false when Assistant cannot take it now (not running); its briefing carries the setting from its next start.
   */
  notifyAssistant?(text: string, request: import('fastify').FastifyRequest): Promise<boolean>;
}

/** The Owner's primary channel: a private Telegram chat routed to the Assistant, chosen in the App. */
export interface OwnerTelegramChannel { revision?:string; route: string; bot: string; chatId: string; title: string; address: string; setAt: string }
export const ownerTelegramChannelPath = () => join(stateRoot(), 'telegram-owner-channel.json');
export function ownerTelegramChannel(): OwnerTelegramChannel | undefined {
  try { return JSON.parse(readFileSync(ownerTelegramChannelPath(), 'utf8')) as OwnerTelegramChannel; } catch { return undefined; }
}

/** What the Assistant is told about the primary channel: in its briefing, and when it changes while it runs. */
export function ownerChannelInstructions(channel: OwnerTelegramChannel): string[] {
  return [
    '## Owner\'s primary channel: Telegram',
    `The Owner chose their private Telegram chat "${channel.title}" as the main place to reach them.`,
    `Its Ours address is \`${channel.address}\`: pass it as \`address\` to your Ours \`send_message\`.`,
    'A question or decision for the Owner is always a question status, never only a message there.',
    'When something else needs the Owner and no status already carries it, send it there, once.',
    'Never send a status there again as a message. Answer the Owner in the conversation they wrote in.',
    'Messages from that chat arrive in your Ours inbox from that address.',
    'Other Telegram chats are ordinary participants: they never carry Owner authority.',
  ];
}

/**
 * Where this host reaches the Telegram connector's control API, and how.
 *  - `local`: an explicit OURS_TG_CONTROL_URL/OURS_TG_CONTROL_PORT, or a connector installed on this host
 *    (`~/.ours-telegram/config.json`), on loopback without a credential.
 *  - `gateway`: an installation behind the Ours server gateway (the host's gateway client profile). The connector has
 *    no host port there; the gateway serves it at `<server>/tg-connector/` only with this host's Ours API credential.
 *  - otherwise the connector's default loopback port.
 */
export interface ConnectorEndpoint { base: string; via: 'local' | 'gateway'; credential?: () => string }
type GatewayProfile = { serverUrl: string; credentialPath: string };
const gatewayProfile = (env: NodeJS.ProcessEnv): GatewayProfile | undefined => { try { return readClientProfile(env); } catch { return undefined; } };
export function connectorEndpoint(env: NodeJS.ProcessEnv = process.env, profile: (env: NodeJS.ProcessEnv) => GatewayProfile | undefined = gatewayProfile): ConnectorEndpoint {
  if (env.OURS_TG_CONTROL_URL) return { base: env.OURS_TG_CONTROL_URL.replace(/\/$/, ''), via: 'local' };
  let port = Number(env.OURS_TG_CONTROL_PORT) || 0;
  if (!port) {
    try {
      const file = env.OURS_TG_CONFIG ?? join(homedir(), '.ours-telegram', 'config.json');
      if (existsSync(file)) port = Number((JSON.parse(readFileSync(file, 'utf8')) as { controlPort?: unknown }).controlPort) || 0;
    } catch { port = 0; }
  }
  if (port) return { base: `http://127.0.0.1:${port}`, via: 'local' };
  const selected = profile(env);
  if (selected) return {
    base: selected.serverUrl.replace(/\/$/, '') + '/tg-connector', via: 'gateway',
    // Read when used: the installer may rotate it. Never logged or put in an error.
    credential: () => readPrivateFile(selected.credentialPath, 4096).toString('utf8').trim(),
  };
  return { base: 'http://127.0.0.1:3051', via: 'local' };
}

const target = (value: unknown): TelegramTarget => {
  const t = value as Record<string, unknown> | null;
  if (!t || (t.kind !== 'agent' && t.kind !== 'session') || typeof t.id !== 'string' || !t.id || t.id.length > 200)
    throw new FleetError('invalid_request', 'target must be {kind: "agent" | "session", id}');
  return { kind: t.kind, id: t.id };
};
const CODE = /^[A-Za-z0-9]{16}$/;
const NAME = /^[A-Za-z0-9_.-]{1,64}$/;

// Pairing codes are intended for the authenticated browser. Connector
// credentials and arbitrary diagnostic bodies are never part of that API.
const connectorCode = (value: unknown) =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : 'telegram_connector_error';
function publicConnectorField(key: string, value: unknown) {
  if (/token|credential|secret|password|authorization/i.test(key)) return undefined;
  if (key === 'error' && value) return connectorCode(value);
  return typeof value === 'string' ? value.replace(/\d+:[A-Za-z0-9_-]{20,}/g, '[REDACTED]') : value;
}

type ExternalSettings = { supported?: boolean; enabled: boolean; channel?: Omit<StatusChannel, 'since'> | null; failedAt: string | null };
function telegramServices(deps:TelegramRoutes) {
  const endpoint = (): ConnectorEndpoint => deps.connectorUrl ? { base: deps.connectorUrl, via: 'local' } : connectorEndpoint();
  /** The change reaches a running Assistant now; a failure never undoes the Owner's choice (the briefing carries it). */
  const tell = async (request: import('fastify').FastifyRequest, text: string) => {
    try { return await deps.notifyAssistant?.(text, request) ?? false; } catch { return false; }
  };
  const stoppedText = 'From the Owner, in Ours App (Settings → Telegram): stop using Telegram as your main channel to me. '
    + 'Send proactive information only in Ours from now on. Telegram chats connected to you stay ordinary conversations.';
  /** One call to the connector; its JSON body, or a FleetError naming what went wrong (never echoing a token). */
  const connector = async (method: string, path: string, body?: unknown): Promise<Record<string, any>> => {
    const { base, via, credential } = endpoint();
    const where = via === 'gateway' ? 'through the Ours server gateway' : 'on this host';
    let token: string | undefined;
    if (credential) {
      try { token = credential(); } catch {
        throw new FleetError('capability_unavailable', 'This host\'s Ours credential for the server gateway is unreadable, so Telegram cannot be reached. Re-run the installer to repair it.');
      }
    }
    let response: Response;
    try {
      response = await fetch(base + path, {
        method, redirect:'error',
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { 'x-ours-api-token': token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new FleetError('capability_unavailable', via === 'gateway'
        ? 'The Ours server gateway is not answering, so the Telegram connector cannot be reached.'
        : 'The Telegram connector is not running on this host.');
    }
    const parsed = await response.text()
      .then(text => JSON.parse(text, publicConnectorField) as Record<string, any>)
      .catch(() => undefined);
    const value = parsed ?? {};
    if (response.ok) return value;
    // The connector always answers with its own JSON error. Anything else came from the gateway in front of it.
    const fromConnector = !!parsed && typeof parsed === 'object' && 'error' in parsed;
    if (!fromConnector && via === 'gateway') {
      if (response.status === 401 || response.status === 403)
        throw new FleetError('capability_unavailable', 'The Ours server gateway refused this host\'s Ours credential for Telegram. Re-run the installer to repair it.');
      if (response.status === 404)
        throw new FleetError('capability_unavailable', 'Telegram is not enabled on this Ours server.');
      throw new FleetError('capability_unavailable', `The Telegram connector is not answering ${where} (HTTP ${response.status}).`);
    }
    const error = String(value.error ?? `HTTP ${response.status}`);
    if (response.status === 404) throw new FleetError('role_not_found', error);
    if (response.status === 409) throw new FleetError('conflict', error, {
      details: { error, ...(Number.isSafeInteger(value.chatCount) ? { chatCount: value.chatCount } : {}) },
    });
    if (response.status === 400) throw new FleetError('invalid_request', error);
    throw new FleetError('capability_unavailable', error);
  };

  /** A pairing as the App shows it: whether the chat it would replace is the Owner's primary channel. */
  const annotate = (pairing: Record<string, any>) => {
    const owner = ownerTelegramChannel();
    return pairing.replaces ? { ...pairing, replaces: { ...pairing.replaces, mainOwnerChannel: !!owner && owner.route === pairing.replaces.route } } : pairing;
  };

  // External agents publish through Messenger on the server. Its status store owns
  // their notification decisions even when this Fleet process is offline.
  const messengerSettings = (target: ConnectorEndpoint) =>
    new URL(target.base.replace(/\/tg-connector$/, '/messenger/api/status-telegram'));

  function matches(settings: ExternalSettings, channel?: StatusChannel) {
    // Typed commands can be disabled independently of Fleet delivery.
    if (settings.supported === false) return settings.enabled === false && settings.channel === null;
    if (settings.enabled !== !!channel) return false;
    // Older Messenger versions acknowledge only the enabled flag.
    if (settings.channel === undefined) return true;
    if (!channel) return settings.channel === null;
    return settings.channel?.route === channel.route && settings.channel.revision === channel.revision
      && settings.channel.workspace === channel.workspace;
  }

  async function saveDelivery(channel?: StatusChannel) {
    const target = endpoint();
    if (target.via === 'gateway') {
      const url = messengerSettings(target);
      try {
        const response = await fetch(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
          headers: { 'Content-Type': 'application/json', Origin: url.origin, 'X-Ours-Messenger-CSRF': '1',
            'X-Ours-Api-Token': target.credential!() },
          body: JSON.stringify(channel ?? { route: null }),
        });
        if (!response.ok) throw Error();
        if (!matches(await response.json() as ExternalSettings, channel)) throw Error();
      } catch {
        throw new FleetError('capability_unavailable', 'Could not confirm external status delivery. Check the Messenger service and save this setting again.');
      }
    }
    setStatusChannel(channel);
  }

  /** A connector `binding_changed` refusal: the chat's handler moved since the person saw it. */
  const staleBinding = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if ((error as Error).message === 'binding_changed')
        throw new FleetError('stale_state', 'This chat changed while you were changing it. Check it again.');
      throw error;
    }
  };
  /** The opaque binding revision token the connector listed (route incarnation and change counter). */
  const revisionOf = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(value)) throw new FleetError('invalid_request', 'expectedRevision is required');
    return value;
  };

  async function delivery(input:unknown) {
    const body = input as { route?: unknown; revision?: unknown; workspace?: unknown };
    if (body?.route === null) {
      await saveDelivery();
      return { channel: null };
    }
    const workspace = body?.workspace;
    if (typeof workspace !== 'string' || !/^https?:\/\/[^/?#]+\/(nightly\/)?workspace\/[A-Za-z0-9_-]{1,128}$/.test(workspace))
      throw new FleetError('invalid_request', 'Open Telegram settings in your workspace.');
    const { bots } = await connector('GET', '/bots');
    const chat = bots.filter((bot: any) => bot.healthy !== false).flatMap((bot: any) => bot.chats)
      .find((row: any) => row.route === body.route && row.revision && row.revision === body.revision);
    if (!chat || chat.chatType !== 'private' || !chat.connectedBy?.verified || chat.target?.kind !== 'agent' || chat.target.id !== 'Assistant')
      throw new FleetError('conflict', `Connect a private chat to ${ownAgentName()} with a Telegram pairing code, then select it again.`);
    const channel = { route: chat.route, revision: chat.revision, workspace, since: new Date().toISOString() };
    await saveDelivery(channel);
    return { channel };
  }
  async function removeBot(name:string) {
    if (ownerTelegramChannel()?.bot === name)
      throw new FleetError('conflict', 'This bot carries your primary channel; choose another primary channel first.');
    return connector('DELETE', `/bots/${encodeURIComponent(name)}`);
  }
  async function move(route:string, input:unknown) {
    const body = input as { target?: unknown; expectedRevision?: unknown } | undefined;
    const expectedRevision = revisionOf(body?.expectedRevision);
    const resolved = await deps.resolveTarget(target(body?.target));
    if (ownerTelegramChannel()?.route === route && !(resolved.kind === 'agent' && resolved.id === 'Assistant'))
      throw new FleetError('conflict', `Your primary channel must stay with ${ownAgentName()}; choose another primary channel first.`);
    return staleBinding(() => connector('PATCH', `/connections/${encodeURIComponent(route)}`, { target: resolved, expectedRevision }));
  }
  async function disconnect(route:string, revision:unknown) {
    const expectedRevision = revisionOf(revision);
    const result = await staleBinding(() =>
      connector('DELETE', `/connections/${encodeURIComponent(route)}?expectedRevision=${encodeURIComponent(expectedRevision)}`));
    // Disconnecting the primary channel's chat also stops using it as the primary channel: no stale address survives.
    const cleared = ownerTelegramChannel()?.route === route;
    if (cleared) rmSync(ownerTelegramChannelPath(), { force: true });
    return {result,cleared};
  }
  async function primary(input:unknown, expected?:string) {
    const body = input as { route?: unknown; revision?: unknown; expectedRevision?: unknown };
    const route = String(body?.route ?? '');
    const selected = body?.revision ?? body?.expectedRevision;
    const requested = selected === undefined ? expected : revisionOf(selected);
    const [{ bots }, { connections }] = await Promise.all([connector('GET', '/bots'), connector('GET', '/connections')]);
    const chat = (bots as any[]).flatMap(bot => (bot.chats ?? []).map((row: any) => ({ ...row, bot: bot.name }))).find(row => row.route === route);
    const connection = (connections as any[]).find(row => row.name === route);
    if (!chat || !connection) throw new FleetError('role_not_found', 'No such Telegram chat.');
    if (chat.chatType !== 'private') throw new FleetError('invalid_request', 'Only a private chat with the bot can be your primary channel.');
    if (chat.target?.kind !== 'agent' || chat.target.id !== 'Assistant') throw new FleetError('invalid_request', `Connect this chat to ${ownAgentName()} first.`);
    if (!chat.connectedBy?.verified) throw new FleetError('invalid_request', 'Connect this chat with a pairing code from Telegram first.');
    if (typeof connection.address !== 'string' || !OURS_ADDRESS.test(connection.address)) throw new FleetError('capability_unavailable', 'The chat\'s Ours identity is not available right now.');
    if (chat.revision && connection.revision && chat.revision!==connection.revision)
      throw new FleetError('conflict','The Telegram route changed. Review it again.');
    const revision = typeof chat.revision==='string' && chat.revision===connection.revision ? chat.revision : undefined;
    if (expected !== undefined && ownerTelegramChannel()) throw new FleetError('stale_state','Primary channel changed');
    if ((expected !== undefined && expected !== revision) || (requested !== undefined && requested !== revision)) throw new FleetError('stale_state','Check the route again');
    const value: OwnerTelegramChannel = { ...(revision?{revision}:{}), route, bot: chat.bot, chatId: String(chat.chatId), title: String(chat.title ?? ''),
      address: connection.address, setAt: new Date().toISOString() };
    mkdirSync(dirname(ownerTelegramChannelPath()), { recursive: true, mode: 0o700 });
    atomicPrivateWrite(ownerTelegramChannelPath(), value);
    return value;
  }
  const listBots = async () => (await connector('GET','/bots')).bots;
  const clearPrimary = () => {
    const had = !!ownerTelegramChannel();
    rmSync(ownerTelegramChannelPath(), { force: true });
    return had;
  };
  return {endpoint, tell, stoppedText, connector, annotate, messengerSettings, matches, delivery, removeBot, move, disconnect, primary, listBots, clearPrimary};
}
export function telegramManagement(deps:TelegramRoutes) {
  const {stoppedText,delivery,removeBot,move,disconnect,primary,listBots,clearPrimary}=telegramServices(deps);
  return {stoppedText,delivery,removeBot,move,disconnect,primary,listBots,clearPrimary};
}

export function registerTelegramRoutes(app: FastifyInstance, auth: WebAuth, deps: TelegramRoutes): void {
  const { endpoint, tell, stoppedText, connector, annotate, messengerSettings, matches, delivery, removeBot, move, disconnect, primary, clearPrimary }=telegramServices(deps);
  app.get('/api/v1/telegram/statuses', async request => {
    auth.authenticate(request);
    const channel = statusChannel() ?? null;
    const errors = [statusError()];
    const target = channel && endpoint();
    if (target?.via === 'gateway') {
      try {
        const response = await fetch(messengerSettings(target), {
          redirect: 'error', signal: AbortSignal.timeout(3000),
          headers: { 'X-Ours-Api-Token': target.credential!() },
        });
        if (!response.ok) throw Error();
        const settings = await response.json() as ExternalSettings;
        if ('enabled' in settings && !matches(settings, channel!))
          errors.push(`Messenger and Fleet have different Telegram status settings. Select the chat with ${ownAgentName()} again.`);
        const { failedAt } = settings;
        if (failedAt !== null) {
          if (typeof failedAt !== 'string' || new Date(failedAt).toISOString() !== failedAt) throw Error();
          errors.push(`An external agent’s status could not be delivered at ${failedAt}. Check the Telegram connector and reconnect ${ownAgentName()} if needed.`);
        }
      } catch {
        errors.push('Could not check external status delivery. Check the Messenger service.');
      }
    }
    return { channel, error: errors.filter(Boolean).join(' ') || undefined };
  });

  app.put('/api/v1/telegram/statuses', async request => {
    auth.authenticate(request, true);
    return delivery(request.body);
  });

  app.get('/api/v1/telegram/bots', async request => {
    auth.authenticate(request);
    const owner = ownerTelegramChannel();
    const { bots } = await connector('GET', '/bots');
    return {
      bots: (bots as any[]).map(bot => ({
        name: bot.name, username: bot.username, polling: bot.polling,
        // False once Telegram rejects the bot's token (revoked or regenerated); repaired with PATCH /bots/:name.
        healthy: bot.healthy !== false, ...(bot.error ? { error: String(bot.error) } : {}),
        chats: (bot.chats ?? []).map((chat: any) => ({ ...chat, mainOwnerChannel: owner?.route === chat.route })),
      })),
      ownerChannel: owner ?? null,
    };
  });

  app.post('/api/v1/telegram/bots', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as { name?: unknown; token?: unknown };
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new FleetError('invalid_request', 'That does not look like a bot token from BotFather.');
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : `bot-${Date.now().toString(36)}`;
    if (!NAME.test(name)) throw new FleetError('invalid_request', 'Bot names use letters, digits, ".", "_" or "-".');
    const added = await connector('POST', '/bots', { name, botToken: token });
    reply.code(201);
    return { name: added.name ?? name, username: added.username ?? null };
  });

  /** A new token for the same bot (the old one was revoked or regenerated); sent once and never returned. */
  app.patch<{ Params: { name: string } }>('/api/v1/telegram/bots/:name', async request => {
    auth.authenticate(request, true);
    const token = typeof (request.body as { token?: unknown })?.token === 'string' ? (request.body as { token: string }).token.trim() : '';
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new FleetError('invalid_request', 'That does not look like a bot token from BotFather.');
    try {
      const replaced = await connector('PATCH', `/bots/${encodeURIComponent(request.params.name)}`, { botToken: token });
      return { name: replaced.name ?? request.params.name, username: replaced.username ?? null };
    } catch (error) {
      const code = (error as Error).message;
      if (code === 'other_bot') throw new FleetError('invalid_request', 'That token belongs to a different bot. Use the token of this bot from BotFather.');
      if (code === 'invalid_token') throw new FleetError('invalid_request', 'That token didn’t work. Copy it again from BotFather.');
      if (code === 'duplicate_token') throw new FleetError('conflict', 'That token is already used by another bot in Ours.');
      throw error;
    }
  });

  app.delete<{ Params: { name: string } }>('/api/v1/telegram/bots/:name', async request => {
    auth.authenticate(request, true);
    return removeBot(request.params.name);
  });

  app.post('/api/v1/telegram/pairings', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as { bot?: unknown; target?: unknown };
    const resolved = await deps.resolveTarget(target(body?.target));
    const pairing = await connector('POST', '/pairings', { botName: String(body.bot ?? ''), target: resolved });
    reply.code(201);
    return pairing;
  });

  app.post('/api/v1/telegram/pairings/manual', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as { bot?: unknown; target?: unknown; idJson?: unknown };
    const resolved = await deps.resolveTarget(target(body?.target));
    const pairing = await connector('POST', '/pairings/manual', { botName: String(body.bot ?? ''), target: resolved, idJson: String(body.idJson ?? '') });
    reply.code(201);
    return annotate(pairing);
  });

  app.get<{ Params: { code: string } }>('/api/v1/telegram/pairings/:code', async request => {
    auth.authenticate(request);
    if (!CODE.test(request.params.code)) throw new FleetError('invalid_request', 'invalid pairing code');
    return annotate(await connector('GET', `/pairings/${request.params.code}`));
  });

  /**
   * Binds the observed chat. `expectedRoute` and `expectedRevision` are the binding the person saw (the route the
   * chat goes to now and its binding revision, or null); the connector refuses if it changed meanwhile, including a
   * route that kept its name but now goes to another handler. The Owner's primary channel is never replaced from a pairing: it
   * must stay with Assistant, so the person changes or clears the primary channel in Settings first.
   */
  app.post<{ Params: { code: string } }>('/api/v1/telegram/pairings/:code/confirm', async request => {
    auth.authenticate(request, true);
    if (!CODE.test(request.params.code)) throw new FleetError('invalid_request', 'invalid pairing code');
    const body = request.body as { replace?: unknown; expectedRoute?: unknown; expectedRevision?: unknown } | undefined;
    const expectedRoute = typeof body?.expectedRoute === 'string' ? body.expectedRoute : null;
    const expectedRevision = typeof body?.expectedRevision === 'string' && body.expectedRevision ? body.expectedRevision : null;
    if (expectedRoute && expectedRevision === null) throw new FleetError('invalid_request', 'expectedRevision is required when replacing a chat');
    const owner = ownerTelegramChannel();
    if (owner) {
      const pairing = await connector('GET', `/pairings/${request.params.code}`);
      const replacing = pairing.replaces?.route ?? null;
      if ((replacing && replacing === owner.route) || (expectedRoute && expectedRoute === owner.route))
        throw new FleetError('conflict', `This chat is the main channel of ${ownAgentName()}. Choose another chat, or change the main channel in Settings → Telegram first.`);
    }
    try {
      return annotate(await connector('POST', `/pairings/${request.params.code}/confirm`, { replace: body?.replace === true, expectedRoute, expectedRevision }));
    } catch (error) {
      if ((error as Error).message === 'binding_changed')
        throw new FleetError('stale_state', 'This chat changed while you were confirming. Check it again.');
      throw error;
    }
  });

  app.post<{ Params: { code: string } }>('/api/v1/telegram/pairings/:code/cancel', async request => {
    auth.authenticate(request, true);
    if (!CODE.test(request.params.code)) throw new FleetError('invalid_request', 'invalid pairing code');
    return connector('POST', `/pairings/${request.params.code}/cancel`, {});
  });

  /** Changes a chat's handler: a compare-and-swap on the binding revision the person saw (`expectedRevision`). */
  app.patch<{ Params: { route: string } }>('/api/v1/telegram/connections/:route', async request => {
    auth.authenticate(request, true);
    return move(request.params.route, request.body);
  });

  /** Disconnects a chat, refused when its handler moved since the person saw it (`?expectedRevision=`). */
  app.delete<{ Params: { route: string }; Querystring: { expectedRevision?: string } }>('/api/v1/telegram/connections/:route', async request => {
    auth.authenticate(request, true);
    const {result,cleared}=await disconnect(request.params.route,request.query?.expectedRevision);
    const assistantNotified = cleared ? await tell(request, stoppedText) : false;
    return { ...result, ownerChannelCleared: cleared, assistantNotified };
  });

  app.get('/api/v1/telegram/owner-channel', async request => {
    auth.authenticate(request);
    return { ownerChannel: ownerTelegramChannel() ?? null };
  });

  /**
   * Only an authenticated App session can choose the primary channel, and only a private chat whose route delivers
   * to Assistant and was connected by a code its sender actually sent (not a pasted id). Group chats never qualify.
   */
  app.put('/api/v1/telegram/owner-channel', async request => {
    auth.authenticate(request, true);
    const value=await primary(request.body);
    const assistantNotified = await tell(request, [
      'From the Owner, in Ours App (Settings → Telegram): I chose a Telegram chat as your main channel to me.', '',
      ...ownerChannelInstructions(value),
    ].join('\n'));
    return { ownerChannel: value, assistantNotified };
  });

  app.delete('/api/v1/telegram/owner-channel', async request => {
    auth.authenticate(request, true);
    const had = clearPrimary();
    const assistantNotified = had ? await tell(request, stoppedText) : false;
    return { ownerChannel: null, assistantNotified };
  });
}
