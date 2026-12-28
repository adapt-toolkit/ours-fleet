import { guardResourcePayload } from './resource-views.js';
import { channelReads } from './channel-reads.js';
import { listMembers } from '../supervisor/catalog.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { channelContext } from '../assistant-chat/channel-context.js';
import { digest } from '../assistant-chat/store.js';
import {
  type Source,
  changed,
  unavailable,
  cmp,
  pageSize,
  source,
  requireSource,
  validated,
  type HistoryQuery,
  thread,
  projectHistory,
} from '../assistant-chat/channel-reference.js';
import type { WebServices } from './server.js';
import type { WebAuth } from './auth.js';

type Services = Pick<WebServices, 'session'>;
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

function sourceIndex() {
  const roles = listMembers();
  const cache = new Map();
  const sources: Source[] = [];
  let incomplete = false;
  for (const role of roles) {
    if (role.retiring || (role.kind !== 'permanent' && role.kind !== 'task')) continue;
    try {
      const current = channelContext(role.name, cache);
      if (current && current.member.key === role.key) sources.push(source(current));
    } catch {
      incomplete = true;
    }
  }
  sources.sort((a, b) => cmp(a.roleId, b.roleId));

  return { sources, incomplete };
}
// Resource frames only trigger a fresh authorized HTTP read. Never stream
// contact names, snippets, or message bodies to a background client.
export function channelAccess() {
  const revision = digest(sourceIndex());
  return guardResourcePayload({ revision }, () => digest(sourceIndex()) === revision);
}

// Agent operations share the existing supervisor dispatcher. Bind a
// channel-originated request through discovery and the last await before use.
export function channelToolIdentity(id: string, revision: string, tool: string) {
  if (!['generate_invite', 'remove_contact'].includes(tool)) throw changed();
  const current = requireSource(id, revision);
  return {
    address: current.owner.cid,
    generation: current.generation,
    assertCurrent: () => {
      requireSource(id, revision);
    },
  };
}

export function registerChannels(
  app: FastifyInstance,
  auth: WebAuth,
  services: Services,
  bounded = channelReads(),
) {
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
      const { sources, incomplete } = sourceIndex();
      const result = page(sources, digest(JSON.stringify(sources)), request.query.cursor);
      proofs.set(request, () => {
        const fresh = new Map();
        for (const entry of result.items) {
          try {
            const context = channelContext(entry.roleId, fresh);
            if (!context || source(context).revision !== entry.revision) throw changed();
          } catch {
            throw changed();
          }
        }
      });
      return {
        sources: result.items,
        nextCursor: result.nextCursor,
        incomplete,
        accessRevision: digest({ sources, incomplete }),
      };
    },
  );

  const directories = new Map<string, Promise<ReturnType<typeof validated>>>();
  app.get<{ Params: { id: string }; Querystring: { revision: string; cursor?: string } }>(
    '/api/v1/channels/:id/contacts',
    { onSend },
    async (request) => {
      auth.authenticate(request);
      const { id } = request.params;
      const { revision, cursor } = request.query;
      const c = requireSource(id, revision);
      const key = JSON.stringify([id, revision]);
      let current = directories.get(key);
      if (!current) {
        current = bounded(id, async (signal) => {
          const control = await services.session(id);
          signal.throwIfAborted();
          if (!control.channelContacts || !control.agentHistory || !control.agentContacts)
            throw unavailable();
          const data = await control.channelContacts(signal);
          signal.throwIfAborted();
          return validated(data, c);
        }).finally(() => directories.delete(key));
        directories.set(key, current);
      }
      const { items, incomplete } = await current;
      requireSource(id, revision);
      const snapshot = digest(JSON.stringify([revision, items.map((row) => [row.peer, row.type])]));
      proofs.set(request, () => {
        requireSource(id, revision);
      });
      return { source: source(c), incomplete, ...page(items, snapshot, cursor) };
    },
  );
  app.get<{ Params: { id: string }; Querystring: HistoryQuery }>(
    '/api/v1/channels/:id/history',
    { onSend },
    async (request) => {
      auth.authenticate(request);
      const { id } = request.params;
      const { revision } = request.query;
      const c = requireSource(id, revision);
      const batch = request.query.preview === 'batch';
      const peers = [request.query.peer].flat();
      if (!peers.length || peers.length > (batch ? 20 : 1)) throw changed();
      const selections = peers.map((peer) =>
        thread({ ...request.query, peer, preview: batch ? 'true' : request.query.preview }),
      );
      const targets = new Set(selections.map((r) => r.peer));
      if (targets.size !== selections.length) throw changed();
      return bounded(
        id,
        async (signal) => {
          const control = await services.session(id);
          if (!control.channelContacts || !control.agentHistory || !control.agentContacts)
            throw unavailable();
          const allow = async () => {
            signal.throwIfAborted();
            const snapshot = await control.channelContacts!(signal);
            signal.throwIfAborted();
            auth.authenticate(request);
            requireSource(id, revision);
            const permitted = new Set(validated(snapshot, c).items.map((row) => row.peer));
            for (const peer of targets) if (!permitted.has(peer)) throw changed();
          };
          await allow();
          const pages = [];
          for (const selection of selections) {
            signal.throwIfAborted();
            const raw = await control.agentHistory(selection.request, signal);
            pages.push(projectHistory(raw, c, selection));
          }
          await allow();
          proofs.set(request, () => {
            requireSource(id, revision);
          });
          if (!batch) return pages[0];
          return {
            source: source(c),
            previews: pages.map(({ peer, items }) => ({ peer, item: items[0] ?? null })),
          };
        },
        !request.query.preview,
      );
    },
  );
}
