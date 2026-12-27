import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { FleetError, safeLine } from '../application/errors.js';
import { lastMissionForNative } from '../application/session-missions.js';
import { isNativeHidden } from '../session-hidden.js';
import { NATIVE_CLAUDE_UUID, type ClaudeArchiveSession, type ClaudeLiveSession, type NativeClaudeTransport } from './native-claude-sdk.js';

export type ClaudeCatalogueRow = {
  id: string;
  title: string;
  cwd?: string;
  updatedAt: string;
  chatActivityAt?: string;
  state: 'active' | 'inactive';
  input: 'bridge' | 'resume' | 'unavailable';
  reason?: import('../application/native-session-service.js').CatalogueReason;
  roleId?: string;
  /** Active rows only: the session plugin's own live turn report; 'unknown' without one. */
  activity?: 'running' | 'idle' | 'waiting' | 'unknown';
  /** The mission this session was last attached to (inactive history keeps its mission context). */
  lastMissionId?: string;
};
type Bridged = ClaudeLiveSession & { roleId: string; activity?: ClaudeCatalogueRow['activity'] };
type CatalogueOptions = {
  transport: NativeClaudeTransport;
  managed: () => Set<string>;
  bridged: () => Promise<Bridged[]>;
  resuming: () => ClaudeLiveSession[];
  resumeEnabled: () => Promise<boolean>;
  originDirectory?: string;
  chatActivityAt?: (id: string) => string | undefined;
};

const rowView = (row: ClaudeArchiveSession, state: ClaudeCatalogueRow['state'],
  input: ClaudeCatalogueRow['input'], roleId?: string, chatActivityAt?: string): ClaudeCatalogueRow => ({
  id: row.id,
  title: safeLine(row.title ?? '', 160) || (row.cwd ? safeLine(basename(row.cwd), 160) : '') || 'Claude Code session',
  ...(row.cwd ? { cwd: row.cwd } : {}),
  updatedAt: new Date(Number.isFinite(row.timestamp) && Math.abs(row.timestamp) <= 8.64e15 ? row.timestamp : 0).toISOString(),
  state, input, ...(roleId ? { roleId } : {}),
  ...(chatActivityAt === undefined ? {} : { chatActivityAt }),
  ...(state === 'inactive' ? (() => { const lastMissionId = lastMissionForNative('claude', row.id); return lastMissionId ? { lastMissionId } : {}; })() : {}),
});

export function exactClaudeId(id: string) {
  if (!NATIVE_CLAUDE_UUID.test(id)) throw new FleetError('invalid_request', 'Expected a Claude session UUID');
  return id;
}

type Cursor = { source: 'origins' | 'archive'; offset: number };
function decodeCursor(cursor: string | undefined): Cursor {
  if (cursor === undefined) return { source: 'origins', offset: 0 };
  if (!/^[a-z0-9_-]{1,24}$/i.test(cursor)) throw new FleetError('invalid_request', 'Invalid Claude catalogue cursor');
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const parsed = /^2:(origins|archive):(0|[1-9]\d{0,6})$/.exec(decoded);
  if (!parsed) throw new FleetError('invalid_request', 'Invalid Claude catalogue cursor');
  return { source: parsed[1] === 'origins' ? 'origins' : 'archive', offset: Number(parsed[2]) };
}

export class ClaudeSessionCatalogue {
  private readonly nativeSelections = new Set<string>();
  constructor(private readonly options: CatalogueOptions) {}

  private nativeOrigins(): string[] {
    const directory = this.options.originDirectory;
    if (!directory) return [];
    try {
      return readdirSync(directory, { withFileTypes: true })
        .flatMap(file => file.isFile() && file.name.endsWith('.json') && NATIVE_CLAUDE_UUID.test(file.name.slice(0, -5))
          ? [file.name.slice(0, -5)] : []).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  /** Preserve native provenance before a verified native archive is reopened by the Agent SDK. */
  async rememberNativeOrigin(id: string) {
    exactClaudeId(id);
    if (this.options.managed().has(id) || isNativeHidden('claude', id)) throw new FleetError('resource_not_found', 'No such native Claude session');
    const directory = this.options.originDirectory;
    if (!directory) return;
    const path = join(directory, id + '.json');
    if (existsSync(path)) return;
    if (!this.nativeSelections.has(id)) {
      // The exact-session metadata API accepts programmatic sessions too.
      // Prove provenance with the SDK's native-only catalogue on a cold lookup.
      const batch = 1000;
      for (let offset = 0;; offset += batch) {
        const rows = await this.options.transport.archive(offset, batch);
        if (rows.some(row => row.id === id)) break;
        if (rows.length < batch) throw new FleetError('resource_not_found', 'No such native Claude session');
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicPrivateWrite(path, { id });
  }

  private rememberSelection(id: string) {
    if (this.nativeSelections.size >= 2048) this.nativeSelections.delete(this.nativeSelections.values().next().value!);
    this.nativeSelections.add(id);
  }

  private assertVisible(id: string) {
    if (this.options.managed().has(id) || isNativeHidden('claude', id))
      throw new FleetError('resource_not_found', 'No such native Claude session');
  }

  private savedRow(row: ClaudeArchiveSession, enabled: boolean, partial?: boolean): ClaudeCatalogueRow {
    const reason = partial ? 'roster_unavailable' : !enabled ? 'resume_disabled'
      : !row.cwd || !isAbsolute(row.cwd) ? 'directory_unavailable' : undefined;
    return {
      ...rowView(row, 'inactive', reason ? 'unavailable' : 'resume', undefined, this.options.chatActivityAt?.(row.id)),
      ...(reason ? { reason } : {}),
    };
  }

  async active() {
    const managed = this.options.managed();
    const [roster, bridged] = await Promise.all([
      this.options.transport.live().catch(() => undefined),
      this.options.bridged(),
    ]);
    const live = new Map<string, ClaudeCatalogueRow>();
    const resuming = this.options.resuming();
    const starting = new Set(resuming.filter(row => row.starting).map(row => row.id));
    for (const row of [...(roster ?? []), ...resuming]) {
      if (isNativeHidden('claude', row.id)) continue;
      if (!managed.has(row.id)) live.set(row.id, { ...rowView(row, 'active', 'unavailable', undefined, this.options.chatActivityAt?.(row.id)), activity: 'unknown', reason: starting.has(row.id) ? 'starting' : 'not_connected' });
    }
    for (const row of bridged) {
      if (isNativeHidden('claude', row.id)) continue;
      if (!managed.has(row.id)) live.set(row.id, { ...rowView(row, 'active', 'bridge', row.roleId, this.options.chatActivityAt?.(row.id)), activity: row.activity ?? 'unknown' });
    }
    return {
      sessions: [...live.values()].sort((a, b) => (b.chatActivityAt ?? b.updatedAt).localeCompare(a.chatActivityAt ?? a.updatedAt) || a.id.localeCompare(b.id)),
      ...(roster === undefined ? { partial: true, reason: 'roster_unavailable' as const } : {}),
    };
  }

  async inactive(limit: number, cursor: string | undefined) {
    const position = decodeCursor(cursor);
    const [active, enabled] = await Promise.all([this.active(), this.options.resumeEnabled()]);
    const hidden = new Set(this.options.managed());
    for (const row of active.sessions) hidden.add(row.id);
    const sessions: ClaudeCatalogueRow[] = [];
    const append = (row: ClaudeArchiveSession) => {
      if (hidden.has(row.id) || isNativeHidden('claude', row.id)) return;
      hidden.add(row.id);
      sessions.push(this.savedRow(row, enabled, active.partial));
    };
    const origins = this.nativeOrigins();
    if (position.source === 'origins') {
      for (let scanned = 0; scanned < 100 && position.offset < origins.length && sessions.length < limit; scanned++) {
        const id = origins[position.offset++];
        if (hidden.has(id)) continue;
        const row = await this.options.transport.session(id);
        if (row?.id === id) append(row);
      }
      if (position.offset >= origins.length) {
        position.source = 'archive';
        position.offset = 0;
      }
    }
    if (position.source === 'archive') for (const id of origins) hidden.add(id);
    // SDK offsets advance by metadata examined, including filtered live and
    // managed rows. A cursor can continue after a page of filtered entries.
    let more = true;
    for (let scanned = 0; position.source === 'archive' && scanned < 5 && sessions.length < limit && more; scanned++) {
      const requested = limit - sessions.length + 1;
      const rows = await this.options.transport.archive(position.offset, requested);
      more = rows.length >= requested;
      for (const row of rows) {
        if (sessions.length === limit) { more = true; break; }
        position.offset++;
        if (!hidden.has(row.id)) this.rememberSelection(row.id);
        append(row);
      }
    }
    const managed = this.options.managed();
    return { sessions: sessions.filter(row => !managed.has(row.id) && !isNativeHidden('claude', row.id)),
      ...(active.partial ? { partial: true, reason: active.reason } : {}), ...(more ? { nextCursor: Buffer.from(`2:${position.source}:${position.offset}`).toString('base64url') } : {}) };
  }

  /** The current catalogue row of one exact session, active first; never another session's row. */
  async session(id: string): Promise<{ session: ClaudeCatalogueRow }> {
    exactClaudeId(id);
    this.assertVisible(id);
    const active = await this.active();
    const live = active.sessions.find(row => row.id === id);
    this.assertVisible(id);
    if (live) return { session: live };
    const saved = await this.options.transport.session(id);
    if (!saved || saved.id !== id) throw new FleetError('resource_not_found', 'No such native Claude session');
    const enabled = await this.options.resumeEnabled();
    this.assertVisible(id);
    return { session: this.savedRow(saved, enabled, active.partial) };
  }

  async archived(id: string) {
    exactClaudeId(id);
    this.assertVisible(id);
    const row = await this.options.transport.session(id);
    this.assertVisible(id);
    if (row && row.id !== id) throw new FleetError('resource_not_found', 'No such native Claude session');
    return row;
  }

  async transcript(id: string, limit: number) {
    const row = await this.archived(id);
    if (!row) {
      if ((await this.active()).sessions.some(session => session.id === id)) return { messages: [] };
      throw new FleetError('resource_not_found', 'No such saved Claude session');
    }
    const page = await this.options.transport.transcript(id, row.cwd, limit);
    this.assertVisible(id);
    return page;
  }
}
