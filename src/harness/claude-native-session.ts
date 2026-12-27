import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  NativeParticipation,
  managedSessionIds,
  nativeHostProfile,
} from '../native-participation.js';
import { claudeChatActivityAt } from '../application/native-claude-conversation.js';
import { ClaudeSessionCatalogue } from './claude-session-catalogue.js';
import { ClaudeSessionResume } from './claude-session-resume.js';
import { InstalledNativeClaude, nativeClaudeProfileDirectory } from './native-claude-sdk.js';
import type { NativeSessionDriver } from '../application/native-session-service.js';
import type { NativeSessionRuntime } from './native-session-adapter.js';
import { nativeTraits } from './native-traits.js';
import { FleetError } from '../application/errors.js';
import { limitOf } from './native-session-adapter.js';
import { join } from 'node:path';
import {
  NativeClaudeConversation,
  claudeFeedReplyPath,
} from '../application/native-claude-conversation.js';
import type { NativeSessionAdapter } from './native-session-adapter.js';

/** A terminal Claude plugin requests its own exit. A hosted runtime ends its hold. */
export function finishClaude(
  claude: Pick<ClaudeSessionResume, 'finish'>,
): NativeSessionRuntime['finish'] {
  return ({ id, role, native }) =>
    async (actionId, verify) => {
      verify();
      if (await claude.finish(id)) return { state: 'succeeded' };
      const session = await native.session(role);
      if (!session) throw new FleetError('role_not_found', 'Native participant is disconnected.');
      verify();
      // The plugin accepts a narrower identifier alphabet than the journal.
      const key = /^[A-Za-z0-9_-]{8,200}$/.test(actionId)
        ? actionId
        : createHash('sha256').update(actionId).digest('hex');
      return session.finishNative(key);
    };
}

export function claudeDriver(
  catalogue: ClaudeSessionCatalogue,
  claude: ClaudeSessionResume,
): NativeSessionDriver {
  return {
    harness: nativeTraits.claude.roleHarness,
    label: 'Claude Code',
    states: ['active', 'inactive'],
    async list({ state = 'active', cursor, limit }) {
      if (state === 'inactive') return catalogue.inactive(limitOf(limit, 50, 100), cursor);
      if (state !== 'active')
        throw new FleetError('invalid_request', 'state must be active or inactive');
      if (cursor !== undefined || limit !== undefined)
        throw new FleetError('invalid_request', 'Pagination applies to inactive Claude sessions');
      return catalogue.active();
    },
    detail: (id) => catalogue.session(id),
    transcript: (id, limit) => catalogue.transcript(id, limitOf(limit, 200, 200)),
    resume: ({ id, requestId, text, guard }) => claude.start(id, requestId, text, guard),
    receipt: (id, requestId) => claude.receipt(id, requestId),
  };
}

export const claudeSessionAdapter: NativeSessionAdapter = {
  saved({ native, directory }) {
    const nativeClaudeTransport = new InstalledNativeClaude();
    const nativeClaudeRoot = join(
      directory,
      'claude-archive',
      createHash('sha256').update(nativeClaudeProfileDirectory()).digest('hex'),
    );
    const catalogue: ClaudeSessionCatalogue = new ClaudeSessionCatalogue({
      transport: nativeClaudeTransport,
      managed: managedSessionIds,
      resuming: () => resume.active(),
      originDirectory: join(nativeClaudeRoot, 'native-origins'),
      chatActivityAt: claudeChatActivityAt,
      resumeEnabled: async () => {
        try {
          return !!(await native.participation()).authorization();
        } catch {
          return false;
        }
      },
      bridged: async () => {
        if (!existsSync(directory)) return [];
        const participation = await native.participation();
        const verified = await Promise.all(
          participation
            .list()
            .filter((row) => row.harness === 'claude')
            .map(async (row) => {
              const roleId = await participation.chatReadyClaudeRole(row.nativeId);
              return roleId === row.name
                ? {
                    id: row.nativeId,
                    roleId,
                    title: row.title,
                    cwd: row.cwd,
                    timestamp: row.lastSeen,
                    activity: participation.claudeActivity(row.nativeId),
                  }
                : undefined;
            }),
        );
        return verified.flatMap((row) => row ?? []);
      },
    });
    const resume = new ClaudeSessionResume(
      join(nativeClaudeRoot, 'resumes'),
      nativeClaudeTransport,
      catalogue,
      () => native.participation(),
      {},
      native,
    );

    let nextLegacyAdoption = 0;
    return {
      ...claudeDriver(catalogue, resume),
      finish: finishClaude(resume),
      close: () => resume.close(),
      async adoptLegacy() {
        const registry = new NativeParticipation(await nativeHostProfile());
        // Sessions that joined before activation proofs: adopt each with the process Claude's own roster names for it.
        const legacy = registry.legacyClaudeSessions();
        if (legacy.length > 0 && Date.now() >= nextLegacyAdoption) {
          nextLegacyAdoption = Date.now() + 30_000;
          const roster = await nativeClaudeTransport.live().catch(() => []);
          for (const id of legacy) {
            const pid = roster.find((row) => row.id === id)?.pid;
            if (pid) await registry.adoptLegacyClaude(id, pid).catch(() => false);
          }
        }
      },
    };
  },
  binding: (locator) => locator.activation,
  project(registry, { nativeId }, bound, hosted) {
    const activity = bound ? registry.claudeActivity(nativeId) : 'unknown';
    const permissionsObserved = hosted || (bound && registry.claudePermissionsObserved(nativeId));
    const nativeClient = bound && registry.claudeClient(nativeId);
    return {
      waiting: permissionsObserved && activity === 'waiting',
      capabilities: {
        inputAvailable: bound && registry.claudeInputAvailable(nativeId),
        activity,
        permissions: hosted || (bound && registry.claudePermissionsAnswered(nativeId)),
        permissionsObserved,
        interruptAvailable: bound && registry.claudeInterruptAvailable(nativeId),
        finishAvailable: bound && registry.claudeFinishAvailable(nativeId),
        ...(nativeClient ? { nativeClient } : {}),
      },
    };
  },
  open({ directory, locator, guard, hosted }) {
    return {
      permissionStatuses: true,
      permissionsHosted: hosted,
      native: new NativeClaudeConversation(
        join(directory, 'bridge'),
        locator.nativeId,
        guard,
        undefined,
        undefined,
        undefined,
        claudeFeedReplyPath(locator.nativeId),
        locator.activation,
      ),
    };
  },
};
