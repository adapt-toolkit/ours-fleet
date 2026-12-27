import type { NativeHarness } from '../native-participation.js';
import type { NativePermissionPolicy } from '../session/native-requests.js';
import { codexPermissions } from './codex-native-permissions.js';
import { claudePermissions } from './claude-native-permissions.js';

export const nativePermissions: Record<NativeHarness, NativePermissionPolicy> = {
  claude: claudePermissions,
  codex: codexPermissions,
};
