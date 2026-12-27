import { claudeSessionAdapter } from './claude-native-session.js';
import { codexSessionAdapter, CodexDesktopSessions } from './codex-native-session.js';
import type { NativeHarness } from '../native-participation.js';
import type { NativeSessionAdapter } from './native-session-adapter.js';

export const nativeSessions: Record<NativeHarness, NativeSessionAdapter> = {
  claude: claudeSessionAdapter,
  codex: codexSessionAdapter,
};
export { CodexDesktopSessions as DesktopSessions };
