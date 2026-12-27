import type { HarnessAdapter } from './types.js';

const adapters = new Map<string, HarnessAdapter>();

export function registerAdapter(a: HarnessAdapter): void {
  if (typeof a.agentSession?.resolveBrain !== 'function')
    throw new Error(
      `harness adapter '${a.id}' must implement agentSession.resolveBrain(): translate neutral model/effort`);
  if (typeof a.agentSession?.modelEnvironmentVariable !== 'function')
    throw new Error(
      `harness adapter '${a.id}' must implement agentSession.modelEnvironmentVariable()`);
  // Enforced here rather than left to the type system: an adapter that silently
  // omits the capability is how the neutral-permission warnings ended up with no
  // caller and no reader.
  if (typeof a.translatePermissions !== 'function')
    throw new Error(
      `harness adapter '${a.id}' must implement translatePermissions(): either translate ` +
      `neutral permissions or return { supported: false, reason }`);
  if (typeof a.nativePermissionOverrides !== 'function')
    throw new Error(
      `harness adapter '${a.id}' must implement nativePermissionOverrides(): report the ` +
      `native permission settings a role states in harness_options, or {}`);
  adapters.set(a.id, a);
}

export function getAdapter(id: string): HarnessAdapter {
  const a = adapters.get(id);
  if (!a) throw new Error(`unknown harness '${id}'; registered: ${[...adapters.keys()].join(', ') || '(none)'}`);
  return a;
}

export function knownAdapters(): string[] {
  return [...adapters.keys()];
}

/**
 * The adapters ours-fleet ships. Tests register extras, so "everything in the
 * registry" is not the same question — this is the set doctor falls back to
 * when a broken configuration names no harness at all.
 */
const PRODUCTION_ADAPTERS = ['claude-code', 'codex', 'hermes'];

/** Production adapters actually registered in this process. */
export function productionAdapters(): string[] {
  return PRODUCTION_ADAPTERS.filter(id => adapters.has(id));
}

export function startsNewConversation(harness:string): boolean {
  const adapter=adapters.get(harness);
  return adapter?.conversationStart==='always-new' && adapter.supportsResume===false;
}

export function supportsCurrentChatFiles(harness: string, session: import('../session/backends.js').SessionBackendId): boolean {
  return adapters.get(harness)?.currentChatFiles?.includes(session) === true;
}

/** Only these static adapter check prefixes are safe for owner previews.
 * Never derive them from check results, plugin labels or account data. */
export const publicAdapterCheckCategories = [
  'hermes runtime', 'acp', 'codex native', 'codex ACP runtime',
  'codex-app-server', 'codex', 'claude', 'hermes',
] as const;
