import { transcriptPage } from '../application/native-transcript.js';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { FleetError } from '../application/errors.js';
import type { CataloguePage, CatalogueSession } from '../application/native-session-service.js';
import { lastMissionForNative } from '../application/session-missions.js';
import { codexOwnershipSnapshot, discoverDesktop, type CodexOwnership } from '../codex-desktop.js';
import { managedSessionIds, type NativeParticipation } from '../native-participation.js';
import {
  readCodexHistory,
  visibleCodexMessage,
  type CodexMessageItem,
} from '../native-codex-history.js';
import {
  codexActivity,
  hasOursIntegration,
  interactive,
  loadedThreads,
  readThread,
  withCodex,
} from '../native-codex-wake.js';
import {
  clearCodexArchived,
  codexArchived,
  codexArchivedIds,
  isNativeHidden,
} from '../session-hidden.js';
import { nativeTraits } from './native-traits.js';

type Request = (method: string, params: object) => Promise<unknown>;
type Thread = NonNullable<Awaited<ReturnType<typeof readThread>>> & {
  id: string;
  preview?: string;
  updatedAt?: number;
  path?: string;
  turns?: Array<{ startedAt?: number; items: CodexMessageItem[] }>;
};
function missing(): never {
  throw new FleetError('resource_not_found', 'No such native Codex session');
}
function verifyThread(thread: Thread | undefined, id: string): asserts thread is Thread {
  if (!thread || !interactive(thread, id)) missing();
}
function next(page: { nextCursor?: string | null }, cursor?: string) {
  const value = page.nextCursor;
  if (value == null) return {};
  if (typeof value !== 'string' || !value || value.length > 2048 || value === cursor)
    throw new FleetError(
      'capability_unavailable',
      'Codex returned an invalid continuation. Refresh the session list.',
    );
  return { nextCursor: value };
}
function summary(row: Thread) {
  const lastMissionId = lastMissionForNative('codex', row.id);
  return {
    id: row.id,
    title: (row.name?.trim() || row.preview?.trim() || 'Codex session').slice(0, 300),
    ...(row.cwd ? { cwd: row.cwd } : {}),
    updatedAt: new Date((row.updatedAt ?? 0) * 1000).toISOString(),
    ...(lastMissionId ? { lastMissionId } : {}),
  };
}

function activation(
  ownership: CodexOwnership,
  active: boolean,
): Pick<CatalogueSession, 'state' | 'input' | 'reason' | 'confirmUnknownOwner'> {
  if (ownership === 'elsewhere')
    return { state: 'elsewhere', input: 'unavailable', reason: 'external_owner' };
  if (ownership === 'unknown')
    return {
      state: active ? 'active' : 'unknown',
      input: 'resume',
      reason: 'ownership_unknown',
      confirmUnknownOwner: true,
    };
  return { state: active ? 'active' : 'inactive', input: 'resume' };
}

const externalHistory = {
  code: 'external_history_unavailable',
  message: 'Close this conversation in the other window before reading its history here.',
};
export const withdrawn = {
  code: 'participation_withdrawn',
  message: 'This conversation was disconnected from Ours with leave. Continue in Codex.',
};
const blockedInput = {
  input: {
    code: 'external_owner',
    message:
      'Another window is writing to this conversation. Close it before sending new messages.',
  },
};
const desktopOnly = {
  code: 'desktop_read_only',
  message: 'Reply to this conversation in Codex Desktop.',
};

/** Each operation uses one grant snapshot. No catalogue read calls thread/resume. */
export class CodexSessionCatalogue {
  constructor(
    private registry: NativeParticipation,
    private socket: string,
    private grant: string,
    private ownership: (registry: NativeParticipation, id: string) => Promise<CodexOwnership>,
  ) {}
  private async read<T>(
    id: string | undefined,
    run: (request: Request, verify: () => void, home?: string) => Promise<T>,
  ) {
    const auth = this.registry.authorization();
    const verify = () => {
      const now = this.registry.authorization();
      if (
        !this.grant ||
        now?.grant !== this.grant ||
        now.codexSocket !== this.socket ||
        now.codexHome !== auth?.codexHome ||
        now.codexDesktop !== auth?.codexDesktop
      )
        throw new FleetError('forbidden', 'Native session authorization changed.');
      if (id && (managedSessionIds().has(id) || isNativeHidden('codex', id))) missing();
    };
    verify();
    try {
      const data = await withCodex(this.socket, async (request) => {
        verify();
        return run(request, verify, auth?.codexHome);
      });
      verify();
      return data;
    } catch (error) {
      verify();
      if (error instanceof FleetError) throw error;
      throw new FleetError(
        'capability_unavailable',
        id
          ? 'Codex could not read this conversation.'
          : 'Codex could not list sessions. Open Codex and try again.',
        { retryable: true },
      );
    }
  }

  private joined(id: string) {
    return this.registry.list().find((row) => row.harness === 'codex' && row.nativeId === id);
  }
  private async activeRow(
    request: Request,
    thread: Thread,
    owner: CodexOwnership,
  ): Promise<CatalogueSession> {
    const row = { ...summary(thread), activity: codexActivity(thread.status) };
    const joined = this.joined(thread.id);
    if (joined)
      return {
        ...row,
        state: 'active',
        roleId: joined.name,
        input: 'bridge',
        ...(owner === 'elsewhere' ? { unavailable: blockedInput } : {}),
      };
    if (owner !== 'elsewhere' && !(await hasOursIntegration(request, thread.id)))
      return { ...row, state: 'active', input: 'unavailable', reason: 'integration_missing' };
    return { ...row, ...activation(owner, true) };
  }

  private async desktopRows(): Promise<CatalogueSession[]> {
    if (!this.registry.authorization()?.codexDesktop) return [];
    return (await discoverDesktop(this.registry))
      .filter((row) => this.registry.desktopAllowed(row.nativeId) && !this.joined(row.nativeId))
      .map((row) => ({
        id: row.nativeId,
        roleId: row.name,
        title: row.title,
        updatedAt: new Date(row.lastSeen).toISOString(),
        activity: row.activity,
        state: 'active',
        input: 'unavailable',
        reason: desktopOnly,
      }));
  }

  private protect(row: CatalogueSession, desktop: boolean): CatalogueSession {
    const allowed = this.registry.desktopAllowed(row.id);
    if (allowed && row.input === 'bridge' && this.joined(row.id)?.name === row.roleId) {
      return desktop ? { ...row, unavailable: blockedInput } : row;
    }
    if (desktop || row.state === 'elsewhere') {
      // An occupancy signal does not grant access to Desktop data.
      return {
        id: row.id,
        title: desktop ? 'Codex session' : row.title,
        updatedAt: row.updatedAt,
        state: 'elsewhere',
        input: 'unavailable',
        reason: allowed ? 'external_owner' : withdrawn,
        ...(desktop ? { unavailable: { history: externalHistory } } : {}),
      };
    }
    if (!allowed) {
      const { confirmUnknownOwner, roleId, ...info } = row;
      return { ...info, input: 'unavailable', reason: withdrawn };
    }
    return row;
  }

  private async checkHistory(id: string) {
    const owners = await codexOwnershipSnapshot(this.registry);
    if (!owners.desktop(id) || this.joined(id)) return;
    if (
      !this.registry.authorization()?.codexDesktop ||
      !this.registry.desktopAllowed(id) ||
      !(await this.desktopRows()).some((row) => row.id === id) ||
      !this.registry.desktopAllowed(id)
    )
      throw new FleetError('capability_unavailable', externalHistory.message, {
        details: { reason: externalHistory.code },
      });
  }

  async list(active: boolean, limit: number, cursor?: string): Promise<CataloguePage> {
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 2048))
      throw new FleetError('invalid_request', 'Invalid Codex catalogue cursor');
    return this.read(undefined, async (request, verify) => {
      const [owners, desktop] = await Promise.all([
        codexOwnershipSnapshot(this.registry),
        this.desktopRows(),
      ]);
      const loaded = new Set(active ? [] : await loadedThreads(request));
      const visibleDesktop = new Map(desktop.map((row) => [row.id, row]));
      const sessions: CatalogueSession[] = [];
      const seen = new Set<string>();
      const managed = managedSessionIds();
      const available = (id: string) =>
        nativeTraits.codex.validId.test(id) &&
        !loaded.has(id) &&
        !managed.has(id) &&
        !visibleDesktop.has(id) &&
        !isNativeHidden('codex', id);
      let partial = false;
      let continuation;
      if (active) {
        const page = (await request('thread/loaded/list', { limit, cursor: cursor ?? null })) as {
          data: string[];
          nextCursor?: string | null;
        };
        continuation = next(page, cursor);
        for (const id of page.data) {
          if (!available(id) || seen.has(id)) continue;
          seen.add(id);
          try {
            const thread = (await readThread(request, id)) as Thread;
            if (!interactive(thread, id)) continue;
            sessions.push(await this.activeRow(request, thread, owners.state(id)));
          } catch {
            partial = true;
          }
        }
      } else {
        const page = (await request('thread/list', {
          archived: false,
          sourceKinds: ['cli', 'vscode'],
          limit,
          cursor: cursor ?? null,
          sortKey: 'updated_at',
          sortDirection: 'desc',
        })) as { data: Thread[]; nextCursor?: string | null };
        continuation = next(page, cursor);
        const marked = new Set(codexArchivedIds());
        verify();
        for (const thread of page.data) {
          const id = thread.id;
          if (
            !available(id) ||
            seen.has(id) ||
            thread.ephemeral ||
            (thread.source !== undefined && !interactive(thread, id))
          )
            continue;
          seen.add(id);
          if (marked.has(id)) clearCodexArchived(id);
          sessions.push({ ...summary(thread), ...activation(owners.state(id), false) });
        }
        // Only Fleet's failed unarchives are eligible. Never enumerate unrelated archived threads.
        if (!cursor)
          for (const id of marked) {
            if (seen.has(id) || !available(id)) continue;
            try {
              const thread = (await readThread(request, id)) as Thread;
              if (interactive(thread, id))
                sessions.push({
                  ...summary(thread),
                  ...activation(owners.state(id), false),
                  reopenFailed: true,
                });
            } catch {
              partial = true;
            }
          }
      }
      const current = managedSessionIds();
      const joined = new Set(
        this.registry
          .list()
          .filter((row) => row.harness === 'codex')
          .map((row) => row.nativeId),
      );
      return {
        ...continuation,
        ...(partial ? { partial: true, reason: 'partial_listing' as const } : {}),
        sessions: [
          ...(active && !cursor
            ? desktop.filter((row) => this.registry.desktopAllowed(row.id))
            : []),
          ...sessions.map((row) => this.protect(row, owners.desktop(row.id))),
        ]
          .filter(
            (row) =>
              !current.has(row.id) &&
              !isNativeHidden('codex', row.id) &&
              (active || !joined.has(row.id)),
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      };
    });
  }

  async session(id: string) {
    return this.read(id, async (request) => {
      const owners = await codexOwnershipSnapshot(this.registry);
      if (owners.desktop(id) && !this.joined(id)) {
        const desktop = (await this.desktopRows()).find((row) => row.id === id);
        if (desktop && this.registry.desktopAllowed(id)) return { session: desktop };
        const meta = (await readThread(request, id)) as Thread;
        verifyThread(meta, id);
        return {
          session: this.protect(
            {
              id,
              title: 'Codex session',
              updatedAt: summary(meta).updatedAt,
              state: 'elsewhere',
              input: 'unavailable',
            },
            true,
          ),
        };
      }
      const loaded = (await loadedThreads(request)).includes(id);
      const thread = (await readThread(request, id)) as Thread;
      verifyThread(thread, id);
      const owner = await this.ownership(this.registry, id);
      const session =
        loaded || this.joined(id)
          ? await this.activeRow(request, thread, owner)
          : {
              ...summary(thread),
              ...activation(owner, false),
              ...(codexArchived(id) ? { reopenFailed: true as const } : {}),
            };
      return { session: this.protect(session, owners.desktop(id)) };
    });
  }

  async transcript(id: string, limit: number) {
    return this.read(id, async (request, verify, home) => {
      await this.checkHistory(id);
      verify();
      const fetch = async (includeTurns: boolean) => {
        const { thread } = (await request('thread/read', { threadId: id, includeTurns })) as {
          thread: Thread;
        };
        verifyThread(thread, id);
        verify();
        return thread;
      };
      let thread: Thread;
      try {
        thread = await fetch(true);
      } catch (error) {
        if (!/list_turns is not supported/.test(String(error))) throw error;
        thread = await fetch(false);
        if (!home || !thread.path || !isAbsolute(thread.path)) throw Error('Missing history path');
        const folder = codexArchived(id) ? 'archived_sessions' : 'sessions';
        const root = await realpath(join(home, folder));
        const path = await realpath(thread.path);
        const subpath = relative(root, path);
        if (!subpath || subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath))
          throw Error('History outside authorized root');
        verify();
        const saved = await readCodexHistory(path, id);
        await this.checkHistory(id);
        return transcriptPage(saved.messages.reverse(), limit);
      }
      if (!Array.isArray(thread.turns)) throw Error('Missing history');
      const turns = thread.turns;
      function* messages() {
        for (let i = turns.length - 1; i >= 0; i--) {
          const turn = turns[i];
          for (let j = turn.items.length - 1; j >= 0; j--) {
            const message = visibleCodexMessage(turn.items[j], turn.startedAt);
            if (message) yield message;
          }
        }
      }
      await this.checkHistory(id);
      return transcriptPage(messages(), limit);
    });
  }
}
