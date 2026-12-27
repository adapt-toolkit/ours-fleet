import type { NativeHarness } from '../native-participation.js';

export const nativeTraits = {
  claude: {
    observedEffort: true,
    backend: 'acp',
    roleHarness: 'claude-code',
    name: 'Claude',
    label: 'Claude Code session',
    validId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    readOnly: 'Send messages in the original Claude session',
    unavailable:
      'History is available; load the Ours native Claude plugin to send input to this session',
    feedUnavailable: 'Feed replies require the updated native Claude bridge.',
  },
  codex: {
    observedEffort: false,
    backend: 'codex-app-server',
    roleHarness: 'codex',
    name: 'Codex',
    label: 'Codex session',
    validId: /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/,
    readOnly: 'Send messages in Codex Desktop',
    unavailable:
      'History is available; reconnect the Codex App Server to send input to this session',
    feedUnavailable: 'Feed replies are unavailable for this Codex session.',
  },
} as const satisfies Record<NativeHarness, object>;
