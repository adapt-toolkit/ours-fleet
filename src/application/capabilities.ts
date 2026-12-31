import { isSessionBackend } from '../session/backends.js';
import type { RoleRecord, RoleCapabilities, RoleStatus } from './types.js';
import { lifecycleDriver } from './lifecycle-policy.js';
import { sessionBackendCapabilities } from '../session/types.js';

export function canResumeWorker(role:{harness:string;session:string},status:RoleStatus|undefined) {
  const session=status?.session;
  return status?.supervisor.liveness==='running' && session?.reachability==='online' &&
    session.evidence==='authoritative' && !!session.generation && !!session.sessionId &&
    session.backend===role.session && session.runningHarness===role.harness;
}

export interface CapabilityContext {
  controlProtocolVersion?: number;
}

export function roleCapabilities(
  role: RoleRecord, status: RoleStatus, context: CapabilityContext = {},
): RoleCapabilities {
  const backend = role.configuredBackend
    ?? (isSessionBackend(role.detectedBackend)
      ? role.detectedBackend : undefined);
  const driver=lifecycleDriver(role);
  const online = status.session.reachability === 'online';
  const session = backend ? sessionBackendCapabilities(backend, role.config?.harness) : undefined;
  const protocolVersion = context.controlProtocolVersion ?? 1;
  const inactive = status.overall === 'offline'
    || (!online && status.supervisor.liveness === 'stopped');
  return {
    protocolVersion,
    inventory: true,
    status: true,
    output: {
      recent: Boolean(session?.streaming),
      stream: Boolean(session?.streaming) && protocolVersion >= 2,
      structured: Boolean(session?.durableConversation),
      replayCursor: Boolean(session?.durableConversation) && protocolVersion >= 2,
    },
    input: {
      text: online && Boolean(session?.promptInput),
      interrupt: online && Boolean(session?.interrupt),
      steering: online && Boolean(session?.steering),
    },
    permissions: {
      observe: Boolean(session?.permissions),
      respond: online && Boolean(session?.permissions),
    },
    lifecycle: {
      // A retained standalone session can restart only on its current conversation.
      start: role.durableSession ? status.supervisor.liveness === 'stopped'
        : role.lifetime === 'permanent' && status.supervisor.liveness !== 'running',
      stop: role.durableSession ? status.supervisor.liveness === 'running'
        : role.lifetime === 'permanent' && !inactive && status.supervisor.liveness !== 'stopped',
      restartResume: driver.resume && (role.durableSession
        ? !!role.config && role.contextResume!==false && !role.taskId && !role.missionAssociation &&
          !role.nativeParticipation && canResumeWorker(role.config,status)
        : !inactive),
      restartFresh: !!driver.replacement && !inactive,
      remove: false,
    },
    logs: { tail: true, follow: status.supervisor.backend !== 'none', cursor: status.supervisor.backend !== 'none' },
  };
}
