import { CodexSessionResume } from './codex-session-resume.js';
import { finishCodexThread } from '../native-codex-wake.js';
import type { NativeSessionDriver } from '../application/native-session-service.js';
import type { NativeSessionRuntime } from './native-session-adapter.js';
import { limitOf } from './native-session-adapter.js';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { NativeCodexConversation } from '../application/native-codex-conversation.js';
import type { NativeConversationTransport } from '../application/native-conversation.js';
import { FleetError } from '../application/errors.js';
import { codexOwnership, discoverDesktop } from '../codex-desktop.js';
import { readCodexApprovals } from '../native-codex-approvals.js';
import type { NativeParticipation } from '../native-participation.js';
import { isNativeHidden } from '../session-hidden.js';
import type { Grant, NativeSessionAdapter, Participant } from './native-session-adapter.js';
import { nativeTraits } from './native-traits.js';

/** A hosted Codex thread drops the hold before checking unload. External
 * threads may be unloaded only through the authorized App Server socket. */
export function finishCodex(
  codex: Pick<CodexSessionResume, 'finish'>,
): NativeSessionRuntime['finish'] {
  return ({ id, native }) =>
    async (_actionId, verify) => {
      verify();
      const hosted = await codex.finish(id);
      if (hosted !== 'not_hosted') return hosted;
      const registry = await native.participation();
      verify();
      const socket = registry.authorization()?.codexSocket;
      if (!socket)
        throw new FleetError('capability_unavailable', 'Finish this session in your terminal.');
      return finishCodexThread(socket, id).catch(() => ({ state: 'uncertain' as const }));
    };
}

export function codexDriver(codex: CodexSessionResume): NativeSessionDriver {
  return {
    harness: nativeTraits.codex.roleHarness,
    label: 'Codex',
    states: ['active', 'inactive'],
    async list({ state = 'inactive', limit, cursor, view }) {
      const size = limitOf(limit, 50, 100);
      if (state === 'active') return codex.active(size, cursor);
      if (state === 'inactive') {
        const page = await codex.inactive(size, cursor);
        if (view === '2') return page;
        // Old tabs reject the entire page on any other state. Activation always
        // performs its own fresh ownership check, even for these legacy rows.
        return {
          ...page,
          sessions: page.sessions
            .filter((row) => row.state !== 'elsewhere')
            .map((row) => ({ ...row, state: 'inactive' as const })),
        };
      }
      throw new FleetError('invalid_request', 'state must be active or inactive');
    },
    detail: (id) => codex.session(id),
    transcript: (id, limit) => codex.transcript(id, limitOf(limit, 200, 200)),
    resume: ({ id, requestId, guard, confirmUnknownOwner }) =>
      confirmUnknownOwner
        ? codex.start(id, requestId, guard, true)
        : codex.start(id, requestId, guard),
    receipt: (id, requestId) => codex.receipt(id, requestId),
  };
}

export const codexSessionAdapter: NativeSessionAdapter = {
  saved({ native, directory }) {
    const codexResume = new CodexSessionResume(
      join(directory, 'codex-resumes'),
      () => native.participation(),
      native,
    );

    return {
      ...codexDriver(codexResume),
      finish: finishCodex(codexResume),
      close: () => codexResume.close(),
    };
  },
  async beforeInput(registry, row) {
    if ((await codexOwnership(registry, row.nativeId)) === 'elsewhere')
      throw new FleetError('conflict', 'This conversation is open elsewhere.', {
        details: { reason: 'active_session' },
      });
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
