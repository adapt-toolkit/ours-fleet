import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { NativeConversations } from '../application/native-conversations.js';
import {
  NativeParticipation,
  managedSessionIds,
  nativeHostProfile,
  nativeParticipationRoot,
} from '../native-participation.js';
import { claudeChatActivityAt } from '../application/native-claude-conversation.js';
import { ClaudeSessionCatalogue } from './claude-session-catalogue.js';
import { ClaudeSessionResume } from './claude-session-resume.js';
import { CodexSessionResume } from './codex-session-resume.js';
import { nativeStopResolver, savedSessionService } from './native-lifecycle.js';
import { InstalledNativeClaude, nativeClaudeProfileDirectory } from './native-claude-sdk.js';
import { createHash } from 'node:crypto';

export function createNativeRuntime(native: NativeConversations) {
  const nativeClaudeTransport = new InstalledNativeClaude();
  const nativeClaudeRoot = join(
    nativeParticipationRoot(),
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
      if (!existsSync(nativeParticipationRoot())) return [];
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
  const codexResume = new CodexSessionResume(
    join(nativeParticipationRoot(), 'codex-resumes'),
    () => native.participation(),
    native,
  );

  let nextLegacyAdoption = 0;
  return {
    saved: savedSessionService(catalogue, resume, codexResume, native),
    resolveNative: nativeStopResolver(native, resume, codexResume),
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
    async close() {
      try {
        await resume.close();
      } finally {
        await codexResume.close();
      }
    },
  };
}
