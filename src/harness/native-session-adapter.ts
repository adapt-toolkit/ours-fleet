import type { NativeActivity, NativeParticipation } from '../native-participation.js';
import type { NativeConversationTransport } from '../application/native-conversation.js';

export type Participant = ReturnType<NativeParticipation['list']>[number];
export type Locator = NonNullable<ReturnType<NativeParticipation['participant']>>;
export type Grant = NonNullable<ReturnType<NativeParticipation['authorization']>>;

export interface NativeSessionAdapter {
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
