import { listMembers } from '../supervisor/catalog.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import { profileContext } from '../assistant-chat/agent-scope.js';
import { digest } from '../assistant-chat/store.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import type { WebServices } from './server.js';
import type { WebAuth } from './auth.js';

type Services = Pick<WebServices, 'session'>;
type Context = ReturnType<typeof profileContext>;
type Source = {
  roleId: string;
  address: string;
  instance: string;
  revision: string;
  available: boolean;
};
const unavailable = () =>
  new FleetError('prerequisite_unavailable', 'Channel directory unavailable.');
const changed = () => new FleetError('conflict', 'Channel access changed. Refresh the directory.');
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const pageSize = 50;
function address(value: unknown) {
  if (
    typeof value !== 'string' ||
    !OURS_ADDRESS.test(value) ||
    value !== value.normalize('NFC') ||
    ['.', '..'].includes(value.slice(0, value.lastIndexOf('@')))
  )
    throw changed();
  return canonicalAddress(value);
}
function source(c: Context): Source {
  const addressKey = address(c.owner.cid);
  return {
    roleId: c.owner.role,
    address: addressKey,
    instance: digest(JSON.stringify([c.member.incarnation, c.owner.instance, addressKey])),
    revision: digest(JSON.stringify([c.revision, c.ownerAddress])),
    available: c.online,
  };
}
function requireSource(id: string, revision: string) {
  let context: Context;
  try {
    context = profileContext(id);
  } catch {
    throw changed();
  }
  const current = source(context);
  if (!current.available || current.revision !== revision) throw changed();
  return context;
}
function validated(data: unknown, context: Context) {
  const { identity, contacts } = data as {
    identity?: Record<string, unknown>;
    contacts?: Record<string, unknown>[];
  };
  if (
    !identity ||
    identity.name !== context.role.identity ||
    identity.instance !== context.owner.instance ||
    address(identity.address) !== context.owner.cid ||
    identity.generation !== context.generation
  )
    throw changed();
  if (!Array.isArray(contacts) || contacts.length > 10000) throw unavailable();
  const seen = new Set<string>();
  const result = [];
  for (const row of contacts) {
    if (row.type !== 'human' && row.type !== 'agent') continue;
    const peer = address(row.address);
    if (
      typeof row.remote !== 'string' ||
      typeof row.principalCid !== 'string' ||
      address(row.remote + '@' + row.principalCid) !== peer
    )
      throw changed();
    if (
      peer === context.owner.cid ||
      peer === (context.ownerAddress && canonicalAddress(context.ownerAddress))
    )
      continue;
    if (seen.has(peer)) throw changed();
    seen.add(peer);
    const name = typeof row.name === 'string' && row.name.length <= 256 ? row.name : row.remote;
    const at =
      row.at === ''
        ? ''
        : typeof row.at === 'string' && row.at.length < 64 && Number.isFinite(Date.parse(row.at))
          ? row.at
          : null;
    result.push({ peer, name, at, type: row.type });
  }
  return result.sort(
    (a, b) =>
      (b.at ? Date.parse(b.at) : -Infinity) - (a.at ? Date.parse(a.at) : -Infinity) ||
      cmp(a.peer, b.peer),
  );
}
function page<T>(items: T[], revision: string, cursor?: string) {
  const token = (offset: number) => offset + '.' + digest(JSON.stringify([revision, offset]));
  const offset = cursor ? Number(cursor.split('.')[0]) : 0;
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset % pageSize ||
      offset >= items.length ||
      token(offset) !== cursor)
  )
    throw changed();
  const next = offset + pageSize;
  return { items: items.slice(offset, next), nextCursor: next < items.length ? token(next) : null };
}

export function registerChannels(app: FastifyInstance, auth: WebAuth, services: Services) {
  const proofs = new WeakMap<FastifyRequest, () => void>();
  const onSend = async (
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
    payload: unknown,
  ) => {
    if (reply.statusCode >= 400) return payload;
    auth.authenticate(request);
    proofs.get(request)?.();
    if (typeof payload !== 'string' || Buffer.byteLength(payload) > 128 * 1024) throw unavailable();
    return payload;
  };
  // Fetch the local source index independently. A stalled supervisor must not
  // hide the owner list or block a different supervisor's directory.
  app.get<{ Querystring: { cursor?: string } }>(
    '/api/v1/channels/sources',
    { onSend },
    async (request) => {
      auth.authenticate(request);
      const roles = listMembers();
      const cache = new Map();
      const sources: Source[] = [];
      let incomplete = false;
      for (const role of roles) {
        if (role.kind !== 'permanent' || role.retiring || role.taskOwner || role.launchId) continue;
        try {
          sources.push(source(profileContext(role.name, cache)));
        } catch {
          incomplete = true;
        }
      }
      sources.sort((a, b) => cmp(a.roleId, b.roleId));
      const result = page(sources, digest(JSON.stringify(sources)), request.query.cursor);
      proofs.set(request, () => {
        const fresh = new Map();
        for (const entry of result.items) {
          try {
            if (source(profileContext(entry.roleId, fresh)).revision !== entry.revision)
              throw changed();
          } catch {
            throw changed();
          }
        }
      });
      return { sources: result.items, nextCursor: result.nextCursor, incomplete };
    },
  );
  let inflight = 0;
  app.get<{ Params: { id: string }; Querystring: { revision: string; cursor?: string } }>(
    '/api/v1/channels/:id/contacts',
    { onSend },
    async (request) => {
      auth.authenticate(request);
      const { id } = request.params;
      const { revision, cursor } = request.query;
      const c = requireSource(id, revision);
      if (inflight >= 3) throw unavailable();
      let timer: ReturnType<typeof setTimeout> | undefined;
      inflight++;
      const read = async () => {
        try {
          const control = await services.session(id);
          if (!control.channelContacts || !control.agentHistory || !control.agentContacts)
            throw unavailable();
          return await control.channelContacts();
        } catch {
          throw unavailable();
        } finally {
          inflight--;
        }
      };
      try {
        const data = await Promise.race([
          read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(unavailable()), 3000);
          }),
        ]);
        requireSource(id, revision);
        const items = validated(data, c);
        const snapshot = digest(JSON.stringify([revision, items]));
        proofs.set(request, () => {
          requireSource(id, revision);
        });
        return { source: source(c), ...page(items, snapshot, cursor) };
      } finally {
        clearTimeout(timer);
      }
    },
  );
}
