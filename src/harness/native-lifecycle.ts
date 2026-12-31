import type { NativeConversations } from '../application/native-conversations.js';
import type { NativeStopTarget } from '../application/lifecycle-policy.js';
import { FleetError } from '../application/errors.js';
import type { NativeSessionRuntime } from './native-session-adapter.js';

export function nativeStopResolver(
  native: NativeConversations,
  drivers: Record<string, Pick<NativeSessionRuntime, 'finish'>>,
) {
  return async (role: string): Promise<NativeStopTarget | undefined> => {
    await native.initialize();
    const row = native.list().find((candidate) => candidate.name === role);
    if (!row) return;
    if ('path' in row)
      throw new FleetError(
        'capability_unavailable',
        'Close this read-only session in its own application.',
      );
    const { nativeId: id, cid, generation, harness } = row;
    const registry = await native.participation();
    const grant = registry.authorization()?.grant;
    if (!grant || !id || !cid)
      throw new FleetError('capability_unavailable', 'Cannot verify native session ownership.');
    const adapter = Object.hasOwn(drivers, harness) && drivers[harness];
    if (!adapter)
      throw new FleetError('capability_unavailable', 'This session type is unavailable.');
    const finish = adapter.finish({ id, role, native });
    return {
      matches: (expected) =>
        expected.harness === harness &&
        expected.nativeId === id &&
        expected.cid === cid &&
        expected.generation === generation,
      verify() {
        const current = native.list().find((candidate) => candidate.name === role);
        if (
          registry.authorization()?.grant !== grant ||
          !current ||
          'path' in current ||
          current.harness !== harness ||
          current.nativeId !== id ||
          current.cid !== cid ||
          current.generation !== generation
        )
          throw new FleetError(
            'stale_state',
            'The native session changed. Refresh before continuing.',
          );
      },
      finish,
    };
  };
}
