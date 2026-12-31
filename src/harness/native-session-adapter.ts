import { FleetError } from '../application/errors.js';
import type { NativeActivity, NativeParticipation } from '../native-participation.js';
import type { NativeConversationTransport } from '../application/native-conversation.js';

export type Participant = ReturnType<NativeParticipation['list']>[number];
export type Locator = NonNullable<ReturnType<NativeParticipation['participant']>>;
export type Grant = NonNullable<ReturnType<NativeParticipation['authorization']>>;

export interface NativeCatalogueSources {
  native: import('../application/native-conversations.js').NativeConversations;
  directory: string;
}

export type NativeSessionRuntime =
  import('../application/native-session-service.js').NativeSessionDriver & {
    finish(target: {
      id: string;
      role: string;
      native: NativeCatalogueSources['native'];
    }): import('../application/lifecycle-policy.js').NativeStopTarget['finish'];
    adoptLegacy?(): Promise<void>;
    close(): Promise<void>;
  };

export interface NativeSessionAdapter {
  saved(sources: NativeCatalogueSources): NativeSessionRuntime;
  beforeInput?(registry: NativeParticipation, row: Participant): Promise<void>;
  binding(locator: Locator, grant: Grant): string | undefined;
  project(
    registry: NativeParticipation,
    row: Participant,
    bound: boolean,
    hosted: boolean,
  ): {
    waiting: boolean;
    capabilities: {
      inputAvailable: boolean;
      activity: NativeActivity;
      permissions: boolean;
      permissionsObserved: boolean;
      interruptAvailable: boolean;
      finishAvailable: boolean;
      nativeClient?: 'terminal' | 'claude-app' | 'codex-app';
    };
  };
  open(context: {
    locator: Locator;
    grant: Grant;
    directory: string;
    row: Participant;
    guard: () => void;
    hosted: () => boolean;
  }):
    | {
        native: NativeConversationTransport;
        permissionStatuses?: boolean;
        permissionsHosted?: () => boolean;
      }
    | undefined;
}

export function limitOf(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d{0,2}$/.test(value) || Number(value) > max)
    throw new FleetError('invalid_request', `limit must be an integer from 1 to ${max}`);
  return Number(value);
}
