import type { NativeConversations } from '../application/native-conversations.js';
import { NativeSessionService } from '../application/native-session-service.js';
import { nativeParticipationRoot } from '../native-participation.js';
import { nativeStopResolver } from './native-lifecycle.js';
import type { NativeSessionAdapter } from './native-session-adapter.js';
import { nativeSessions } from './native-sessions.js';

export function createNativeRuntime(
  native: NativeConversations,
  adapters: Record<string, Pick<NativeSessionAdapter, 'saved'>> = nativeSessions,
) {
  const sources = { native, directory: nativeParticipationRoot() };
  const drivers = Object.fromEntries(
    Object.entries(adapters).map(([key, adapter]) => [key, adapter.saved(sources)]),
  );
  const all = Object.values(drivers);
  return {
    saved: new NativeSessionService(drivers, () => native.list()),
    resolveNative: nativeStopResolver(native, drivers),
    async adoptLegacy() {
      for (const driver of all) await driver.adoptLegacy?.();
    },
    async close() {
      const results = await Promise.allSettled(all.map(async (driver) => driver.close()));
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
