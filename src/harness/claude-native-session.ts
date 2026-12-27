import { join } from 'node:path';
import {
  NativeClaudeConversation,
  claudeFeedReplyPath,
} from '../application/native-claude-conversation.js';
import type { NativeSessionAdapter } from './native-session-adapter.js';

export const claudeSessionAdapter: NativeSessionAdapter = {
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
