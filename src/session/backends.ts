import type { AgentSessionCapabilities } from './types.js';

/** The wire enum and persisted config share the same validated transport IDs. */
export const SESSION_BACKENDS = ['acp', 'codex-app-server'] as const;
export type SessionBackendId = (typeof SESSION_BACKENDS)[number];

/** Whether a provider supplies message phases is a wire capability. It does
 * not follow from the presence of the CLI or from its configured model. */
const acpPhases = new Set<string>(['codex']);
const common = {
  streaming: true,
  durableConversation: true,
  promptInput: true,
  interrupt: true,
  permissions: true,
  resume: true,
};
interface Transport {
  conversationFile: string;
  sharesRunnerId: boolean;
  /** Only ACP events carry the history binding across runner generations.
   * An App Server thread marker can be a placeholder before thread creation. */
  resumeHistory: boolean;
  capabilities(harness?: string): AgentSessionCapabilities;
}
const transports: Record<SessionBackendId, Transport> = {
  acp: {
    conversationFile: '.acp-session-id',
    sharesRunnerId: false,
    resumeHistory: true,
    capabilities: (harness) => ({
      ...common,
      steering: false,
      toolBoundaryDelivery: true,
      messagePhases: acpPhases.has(harness ?? ''),
    }),
  },
  'codex-app-server': {
    conversationFile: '.session-id',
    sharesRunnerId: true,
    resumeHistory: false,
    capabilities: () => ({
      ...common,
      steering: true,
      toolBoundaryDelivery: false,
      messagePhases: true,
    }),
  },
};

export function isSessionBackend(value: unknown): value is SessionBackendId {
  return typeof value === 'string' && Object.hasOwn(transports, value);
}
export function sessionTransport(value: unknown): Readonly<Transport> {
  if (!isSessionBackend(value)) throw Error('UNKNOWN_SESSION_TRANSPORT');
  return transports[value];
}
export function sessionBackendCapabilities(backend: SessionBackendId, harness?: string) {
  return sessionTransport(backend).capabilities(harness);
}
