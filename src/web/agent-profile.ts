import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import type { WebAuth } from './auth.js';
import { FleetError } from '../application/errors.js';
import { profileContext } from '../assistant-chat/agent-scope.js';
import { digest } from '../assistant-chat/store.js';
import { canonicalAddress } from '../ours-address.js';
import { SELF_REMINDERS_FILE, validReminderSnapshot } from '../reminders/store.js';
type Context = ReturnType<typeof profileContext>;
function unavailable(): never {
  throw Error('Profile snapshot unavailable');
}
function stat(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (
    info &&
    (!info.isFile() ||
      info.nlink !== 1 ||
      info.size > 8 * 1024 * 1024 ||
      (process.getuid && info.uid !== process.getuid()))
  )
    return unavailable();
  return info;
}
function instant(value: string | null) {
  if (value === null) return null;
  if (typeof value !== 'string' || new Date(value).toISOString() !== value) return unavailable();
  return value;
}
function reminders({ member, owner, online }: Context, filter: string) {
  const path = join(member.dir, SELF_REMINDERS_FILE);
  if (
    ['.self-reminders.json', '.scheduled-loops.json', '.schedule-conversion.pending'].some((k) =>
      lstatSync(join(member.dir, k), { throwIfNoEntry: false }),
    )
  )
    return unavailable();
  const file = stat(path);
  if (!file) {
    if (!online) return unavailable();
    return { items: [], observedAt: new Date().toISOString() };
  }
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!validReminderSnapshot(data) || Array.isArray(data.reminders) || Array.isArray(data.events))
    return unavailable();
  const saved = data.owner;
  if (
    saved.role !== owner.role ||
    saved.lifetime !== owner.lifetime ||
    canonicalAddress(saved.cid) !== owner.cid ||
    saved.instance !== owner.instance ||
    saved.action !== owner.action
  )
    return unavailable();
  const items = Object.values(data.reminders)
    .filter(
      (row) =>
        filter === 'all' ||
        (filter === 'open') === (row.state === 'active' || row.state === 'delivered'),
    )
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id))
    .map(({ id, revision, title, state, dueAt, timeZone, template, rule }) => {
      if (
        !/^rem_[a-f0-9-]{36}$/.test(id) ||
        typeof timeZone !== 'string' ||
        !timeZone ||
        timeZone.length > 96 ||
        title.length > 400
      )
        return unavailable();
      try {
        new Intl.DateTimeFormat('en', { timeZone });
      } catch {
        if (state === 'active' || state === 'delivered') return unavailable();
        timeZone = 'UTC';
      }
      const last = Object.values(data.events)
        .filter((e) => e.reminderId === id)
        .at(-1);
      const outcome = last?.turnOutcome;
      return {
        id,
        revision,
        title,
        state,
        dueAt: state === 'active' ? instant(dueAt) : null,
        timeZone,
        rule,
        origin: template ? 'config' : 'agent',
        overridden: !!template?.overridden,
        lastStartedAt: instant(last?.dispatchedAt ?? null),
        lastOutcome:
          outcome &&
          ['completed', 'cancelled', 'failed', 'refused', 'interrupted'].includes(outcome)
            ? outcome
            : null,
        lastDelivery: last?.state ?? null,
      };
    });
  return { items, observedAt: file.mtime.toISOString() };
}
export function registerAgentProfile(app: FastifyInstance, auth: WebAuth) {
  const section = 'reminders';
  app.get('/api/v1/agents/:roleId/profile/' + section, async (req, reply) => {
    auth.authenticate(req);
    reply.header('Cache-Control', 'no-store');
    const { roleId } = req.params as { roleId: string };
    const { state = 'open', limit = '50', cursor } = req.query as Record<string, string>;
    if (
      typeof limit !== 'string' ||
      !/^([1-9][0-9]?|100)$/.test(limit) ||
      !['open', 'closed', 'all'].includes(state) ||
      (cursor !== undefined && typeof cursor !== 'string')
    )
      throw new FleetError('invalid_request', 'Invalid profile query');
    try {
      const context = profileContext(roleId);
      const { items, observedAt } = reminders(context, state);
      const revision = digest([context.revision, section, state, items]);
      const position = (offset: number) => offset + '.' + digest([revision, offset]);
      const start = cursor === undefined ? 0 : Number(cursor.split('.')[0]);
      if (
        cursor !== undefined &&
        (!Number.isSafeInteger(start) ||
          start < 1 ||
          start >= items.length ||
          cursor !== position(start))
      )
        throw new FleetError('stale_state', 'Profile changed. Reload the first page.');
      if (profileContext(roleId).revision !== context.revision) return unavailable();
      const end = start + Number(limit);
      return {
        availability: context.online ? 'available' : 'snapshot',
        observedAt,
        revision,
        items: items.slice(start, end),
        nextCursor: end < items.length ? position(end) : null,
      };
    } catch (error) {
      if (error instanceof FleetError && error.code === 'stale_state') throw error;
      return {
        availability: 'unavailable',
        observedAt: null,
        revision: null,
        items: [],
        nextCursor: null,
      };
    }
  });
}
