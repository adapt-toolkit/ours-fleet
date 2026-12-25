import { channelReads } from './channel-reads.js';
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
  stopped?: boolean;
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
    ...(c.member.desired === 'stopped' ? { stopped: true } : {}),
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
  let incomplete = (data as { incomplete?: boolean }).incomplete === true;
  const result = [];
  for (const row of contacts) {
    if (!row) {
      incomplete = true;
      continue;
    }
    if (row.type !== 'human' && row.type !== 'agent') continue;
    let peer: string;
    try {
      peer = address(row.address);
    } catch {
      incomplete = true;
      continue;
    }
    if (
      typeof row.remote !== 'string' ||
      typeof row.principalCid !== 'string' ||
      canonicalAddress(row.remote + '@' + row.principalCid) !== peer
    ) {
      incomplete = true;
      continue;
    }
    if (
      peer === context.owner.cid ||
      peer === (context.ownerAddress && canonicalAddress(context.ownerAddress))
    )
      continue;
    if (seen.has(peer)) {
      incomplete = true;
      continue;
    }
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
  // The App sorts the completed source by activity. A new message must
  // never move a peer across a wire page boundary during enumeration.
  return { items: result.sort((a, b) => cmp(a.peer, b.peer)), incomplete };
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

type HistoryQuery = { revision: string; peer: string; cursor?: string; preview?: string };
function thread(query: HistoryQuery) {
  const peer = address(query.peer);
  const preview = query.preview === 'true';
  if ((query.preview !== undefined && !preview) || (preview && query.cursor !== undefined))
    throw changed();
  const token = (seq: number) => seq + '.' + digest(JSON.stringify([query.revision, peer, seq]));
  const before = query.cursor ? Number(query.cursor.split('.')[0]) : undefined;
  if (
    query.cursor !== undefined &&
    (!before || !Number.isSafeInteger(before) || before < 1 || token(before) !== query.cursor)
  )
    throw changed();
  const at = peer.lastIndexOf('@');
  const request = {
    peer_cid: peer.slice(at + 1),
    peer_identity: peer.slice(0, at),
    limit: preview ? 1 : pageSize,
    ...(before ? { before_seq: before } : {}),
  };
  return { peer, preview, token, request };
}

function projectHistory(raw: unknown, c: Context, selection: ReturnType<typeof thread>) {
  if (!raw) throw changed();
  const { identity, items, next_cursor } = raw as {
    identity?: Record<string, unknown>;
    items?: Array<Record<string, unknown>>;
    next_cursor?: unknown;
  };
  const { peer, request, preview, token } = selection;
  if (
    !identity ||
    identity.name !== c.role.identity ||
    identity.generation !== c.generation ||
    address(identity.address) !== c.owner.cid ||
    !Array.isArray(items) ||
    items.length > request.limit
  )
    throw changed();
  let previous = request.before_seq ?? Infinity;
  const verified = items.map((row) => {
    if (!row) throw changed();
    const other = row?.peer as Record<string, unknown>;
    const { seq, date, direction } = row;
    if (
      !other ||
      other.identity !== request.peer_identity ||
      row.peer_identity !== request.peer_identity ||
      typeof other.id !== 'string' ||
      other.id.toLowerCase() !== request.peer_cid ||
      address(other.address) !== peer ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq >= previous ||
      typeof date !== 'string' ||
      date.length > 64 ||
      !Number.isFinite(Date.parse(date)) ||
      (direction !== 'in' && direction !== 'out')
    )
      throw changed();
    previous = seq;
    // listHistory cannot attest a local file or grant access to its bytes.
    if (row.message_kind === 'file' || row.message_kind === 'voice_message')
      return { seq, date, direction, attachment: 'unavailable' };
    if (!['text', 'command', 'command_result'].includes(String(row.message_kind)))
      return { seq, date, direction, unsupported: true };
    if (typeof row.text !== 'string') throw changed();
    const text = row.text;
    if (preview)
      return { seq, date, direction, text: Array.from(text.slice(0, 360)).slice(0, 180).join('') };
    if (text.length > 110 * 1024 || Buffer.byteLength(JSON.stringify(text)) > 110 * 1024) {
      // Worst case for JSON is six bytes per UTF-16 code unit. Do not cut
      // between the halves of an emoji or let one row block pagination.
      const prefix = text.slice(0, 16000).replace(/[\uD800-\uDBFF]$/, '');
      return { seq, date, direction, text: prefix, truncated: true };
    }
    return { seq, date, direction, text };
  });
  if (next_cursor !== null && (items.length !== request.limit || next_cursor !== previous))
    throw changed();
  let bytes = 0;
  const visible = [];
  for (const item of verified) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > 120 * 1024) {
      if (!visible.length) throw unavailable();
      break;
    }
    visible.push(item);
  }
  const more = !preview && (visible.length < verified.length || next_cursor !== null);
  return {
    source: source(c),
    peer,
    filesIncluded: false,
    items: visible,
    nextCursor: more ? token(visible.at(-1)!.seq) : null,
  };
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
  const bounded = channelReads();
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
