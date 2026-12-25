import { displayName, changeDisplayName } from '../assistant-chat/display-name.js';
import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import type { WebAuth } from './auth.js';
import { FleetError } from '../application/errors.js';
import { profileContext } from '../assistant-chat/agent-scope.js';
import { digest } from '../assistant-chat/store.js';
import { canonicalAddress } from '../ours-address.js';
import { SELF_REMINDERS_FILE, validReminderSnapshot } from '../reminders/store.js';
import {
  loopOwnerKey,
  readScheduledLoops,
  scheduledLoopsPath,
  storedLoopHealth,
} from '../loops/state.js';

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
    .map(({ id, revision, title, state, dueAt, timeZone }) => {
      if (
        !/^rem_[a-f0-9-]{36}$/.test(id) ||
        typeof timeZone !== 'string' ||
        !timeZone ||
        timeZone.length > 96 ||
        title.length > 400
      )
        return unavailable();
      new Intl.DateTimeFormat('en', { timeZone });
      return { id, revision, title, state, dueAt: instant(dueAt), timeZone };
    });
  return { items, observedAt: file.mtime.toISOString() };
}
const outcomes = new Set([
  'running',
  'completed',
  'cancelled',
  'failed',
  'refused',
  'abandoned_restart',
  'abandoned_unsettled',
  'operator_enabled',
  'operator_disabled',
  'skipped_busy',
  'skipped_missed',
  'skipped_unpersisted',
  'queue_failed',
  'unavailable',
]);
function loops({ member, owner, role, online, generation }: Context) {
  const path = scheduledLoopsPath(member.dir);
  const file = stat(path);
  const data = file ? readScheduledLoops(member.dir) : undefined;
  if (file && !data) return unavailable();
  const bound =
    data && data.role === owner.role && data.ownerKey === loopOwnerKey({ ...owner, generation })
      ? data
      : undefined;
  const now = Date.now();
  const healthy = bound && online && storedLoopHealth(bound, now).health === 'healthy';
  const items = (role.loops ?? [])
    .map((loop) => {
      const state = bound?.loops[loop.name];
      const current =
        state?.definitionHash === loop.definitionHash && state.promptHash === loop.promptHash
          ? state
          : undefined;
      const enabled = loop.enabled && !current?.operatorDisabled;
      const result = current?.lastOutcome?.startsWith('cancelled(')
        ? 'cancelled'
        : current?.lastOutcome;
      return {
        id: loop.name,
        intervalMs: loop.intervalMs,
        enabled,
        confirmed: !!current,
        lastStartedAt: instant(current?.lastStartedAt ?? null),
        lastOutcome: result && outcomes.has(result) ? result : null,
        nextDueAt:
          healthy && enabled && current?.enabled && Date.parse(current.nextDueAt) > now
            ? instant(current.nextDueAt)
            : null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return { items, observedAt: bound && file ? file.mtime.toISOString() : null };
}
export function registerAgentProfile(app: FastifyInstance, auth: WebAuth) {
  const current = () => {
    try {
      return profileContext('Assistant');
    } catch {
      throw new FleetError('capability_unavailable', 'Assistant profile unavailable.');
    }
  };
  const namePath = '/api/v1/agents/Assistant/profile/display-name';
  app.get(namePath, async (req, reply) => {
    auth.authenticate(req);
    reply.header('Cache-Control', 'no-store');
    return displayName(current());
  });
  app.post(namePath, async (req, reply) => {
    auth.authenticate(req, true);
    reply.header('Cache-Control', 'no-store');
    return changeDisplayName(current, req.body as Parameters<typeof changeDisplayName>[1]);
  });
  for (const section of ['reminders', 'loops']) {
    app.get('/api/v1/agents/:roleId/profile/' + section, async (req, reply) => {
      auth.authenticate(req);
      reply.header('Cache-Control', 'no-store');
      const { roleId } = req.params as { roleId: string };
      const {
        state = section === 'reminders' ? 'open' : 'all',
        limit = '50',
        cursor,
      } = req.query as Record<string, string>;
      if (
        typeof limit !== 'string' ||
        !/^([1-9][0-9]?|100)$/.test(limit) ||
        !['open', 'closed', 'all'].includes(state) ||
        (section === 'loops' && state !== 'all') ||
        (cursor !== undefined && typeof cursor !== 'string')
      )
        throw new FleetError('invalid_request', 'Invalid profile query');
      try {
        const context = profileContext(roleId);
        const { items, observedAt } =
          section === 'reminders' ? reminders(context, state) : loops(context);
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
}
