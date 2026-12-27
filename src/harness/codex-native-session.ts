import { limitOf } from './native-session-adapter.js';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { NativeCodexConversation } from '../application/native-codex-conversation.js';
import type { NativeConversationTransport } from '../application/native-conversation.js';
import { FleetError } from '../application/errors.js';
import { discoverDesktop } from '../codex-desktop.js';
import { readCodexApprovals } from '../native-codex-approvals.js';
import type { NativeParticipation } from '../native-participation.js';
import { isNativeHidden } from '../session-hidden.js';
import type { Grant, NativeSessionAdapter, Participant } from './native-session-adapter.js';
import { nativeTraits } from './native-traits.js';

export const codexSessionAdapter: NativeSessionAdapter = {
  saved({ codex }) {
    return {
      label: 'Codex',
      states: ['inactive'],
      async list({ state = 'inactive', limit }) {
        if (state !== 'inactive')
          throw new FleetError(
            'invalid_request',
            'Running Codex sessions are listed with the roles; state must be inactive',
          );
        const page = await codex.inactive(limitOf(limit, 50, 100));
        return {
          ...page,
          sessions: page.sessions.map((row) => ({ ...row, input: 'resume' as const })),
        };
      },
      resume: ({ id, requestId, guard, confirmUnknownOwner }) =>
        confirmUnknownOwner
          ? codex.start(id, requestId, guard, true)
          : codex.start(id, requestId, guard),
      receipt: (id, requestId) => codex.receipt(id, requestId),
    };
  },
  binding: (_locator, grant) => grant.codexSocket,
  project(registry, row, bound) {
    const directory = bound && registry.conversationDirectory('codex', row.nativeId);
    const approvals = directory
      ? readCodexApprovals(join(directory, 'codex-approvals'))
      : undefined;
    const permissions = !!approvals?.answers;
    return {
      waiting: !!approvals?.asks.length,
      capabilities: {
        inputAvailable: bound,
        activity: row.activity ?? 'unknown',
        permissions,
        permissionsObserved: permissions,
        interruptAvailable: bound,
        finishAvailable: bound,
        nativeClient: 'terminal',
      },
    };
  },
  open({ grant, directory, row, guard }) {
    if (!grant.codexSocket) return;
    return {
      native: new NativeCodexConversation(
        grant.codexSocket,
        row.nativeId,
        row.cid,
        row.name,
        guard,
        join(directory, 'codex-approvals'),
      ),
    };
  },
};

type DesktopRow = Awaited<ReturnType<typeof discoverDesktop>>[number];
/** Unregistered desktop threads have no Ours participant and can only expose history. */
export class CodexDesktopSessions {
  private rows: DesktopRow[] = [];
  async refresh(registry?: NativeParticipation) {
    this.rows = registry ? await discoverDesktop(registry).catch(() => []) : [];
  }
  list(registry: NativeParticipation, active: Participant[]) {
    if (!this.rows.length) return [];
    const grant = registry.authorization();
    return this.rows.filter(
      (row) =>
        grant?.codexDesktop &&
        grant.codexSocket &&
        row.grant === grant.grant &&
        !active.some((a) => a.nativeId === row.nativeId) &&
        registry.desktopAllowed(row.nativeId) &&
        !isNativeHidden('codex', row.nativeId),
    );
  }
  key(row: DesktopRow, grant: Grant) {
    return JSON.stringify([row.grant, row.path, row.nativeId, grant.grant, grant.codexSocket]);
  }
  open(row: DesktopRow, grant: Grant, guard: () => void): NativeConversationTransport | undefined {
    if (!grant.codexSocket || !grant.codexDesktop || grant.grant !== row.grant) return;
    const source = new NativeCodexConversation(
      grant.codexSocket,
      row.nativeId,
      '',
      row.name,
      guard,
    );
    let cachedRead: { version: string; data: Awaited<ReturnType<typeof source.read>> } | undefined;
    return {
      read: async () => {
        guard();
        const info = await stat(row.path);
        const version = [info.ino, info.size, info.mtimeMs].join(':');
        guard();
        if (cachedRead?.version !== version)
          cachedRead = { version, data: await source.read(row.path) };
        guard();
        return {
          ...cachedRead.data,
          status:
            this.rows.find((r) => r.name === row.name)?.activity === 'running' ? 'busy' : 'idle',
        };
      },
      submit: async () => {
        throw new FleetError('capability_unavailable', nativeTraits.codex.readOnly);
      },
    };
  }
}
