import type { NativeConversations } from './native-conversations.js';

/** One pass per lease interval. File watchers cannot observe a lease expiring
 * without a write. Only the displayed data, not a heartbeat timestamp, is news. */
export function nativeMembershipMonitor(
  sessions: Pick<NativeConversations, 'refreshMembership' | 'retireEndedPermissions'>,
  adoptLegacy: () => Promise<void>,
  changed: () => void,
) {
  let checking = false;
  let membership: string | undefined;
  let generations: string | undefined;
  return async () => {
    if (checking) return;
    checking = true;
    try {
      await adoptLegacy();
      const rows = await sessions.refreshMembership();
      const projected = JSON.stringify(
        rows
          .map((row) => [
            row.name,
            row.harness,
            row.nativeId,
            row.cid,
            'path' in row ? null : row.generation,
            row.title,
            row.cwd,
            row.activity,
            row.permissions,
            row.permissionsObserved,
            row.inputAvailable,
            row.interruptAvailable,
            row.finishAvailable,
            row.nativeClient,
            row.nativeRuntime,
          ])
          .sort(),
      );
      if (projected !== membership) {
        changed();
        membership = projected;
      }
      const current = JSON.stringify(
        rows.flatMap((row) => ('path' in row ? [] : [[row.name, row.cid, row.generation]])).sort(),
      );
      if (current !== generations) {
        sessions.retireEndedPermissions();
        generations = current;
      }
    } finally {
      checking = false;
    }
  };
}
