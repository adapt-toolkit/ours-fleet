import { nativeTraits } from './native-traits.js';
import { FleetError } from '../application/errors.js';
import { limitOf } from './native-session-adapter.js';
import { join } from 'node:path';
import {
  NativeClaudeConversation,
  claudeFeedReplyPath,
} from '../application/native-claude-conversation.js';
import type { NativeSessionAdapter } from './native-session-adapter.js';

export const claudeSessionAdapter: NativeSessionAdapter = {
  saved({ catalogue, claude }) {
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
