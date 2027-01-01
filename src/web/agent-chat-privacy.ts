import { randomUUID } from 'node:crypto';
import { renamePersistentAgent } from '../application/agent-name.js';
import { chosenAgentName } from '../application/agent-display-name.js';
import { applyChatMode } from '../application/chat-mode.js';
import type { WebServices } from './server.js';
import { sessionAuthority } from './session-authority.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import {
  agentChatSettings,
  resolveAgentChat,
  publicAgentChat,
} from '../assistant-chat/agent-scope.js';
import {
  chatConfig,
  chatEnabled,
  privateTranscriptBlocked,
  transcriptAccess,
} from '../assistant-chat/binding.js';
import { currentResourcePayload } from './resource-views.js';
import type { WebAuth } from './auth.js';

// The same directory update that removes legacy access must also retire any
// mounted transcript in an already-open App. Do not send CIDs or raw worker IDs.
export function withChatModes<T extends { role: { id: string } }>(rows: T[]) {
  const cache: Parameters<typeof resolveAgentChat>[2] = new Map();
  return rows.map((row) => {
    const id = row.role?.id;
    if (!id || !privateTranscriptBlocked(id)) return row;
    const agentName = chosenAgentName(id);
    const named = agentName ? { ...row, agentName } : row;
    if (id === 'Assistant') return named;
    return { ...named, agentChat: publicAgentChat(resolveAgentChat(id, false, cache)) };
  });
}
export function livePersonalScope(roleId: string) {
  if (roleId === 'Assistant') return chatEnabled() ? chatConfig() : undefined;
  const state = resolveAgentChat(roleId);
  return state.mode === 'personal' ? state.binding : undefined;
}

const legacy =
  /^\/api\/v1\/roles\/:id\/(?:conversation(?:-stream)?|input|output|logs|files|attachments|artifacts|live-presence|native-commands|native-settings|model-settings)(?:\/|$)/;
// The open personal conversation may use these routes. Its scope token is the proof.
const scoped = new Set(['/api/v1/roles/:id/live-presence', '/api/v1/roles/:id/files/read']);
function hidden(request: FastifyRequest) {
  const route = request.routeOptions.url;
  if (!route || !legacy.test(route)) return false;
  const id = (request.params as { id: string }).id;
  if (!privateTranscriptBlocked(id)) return false;
  if (scoped.has(route)) {
    const expected = (request.body as { scopeToken?: string })?.scopeToken;
    if (expected && livePersonalScope(id)?.scope === expected) return false;
  }
  return true;
}

export function registerAgentPrivacy(app: FastifyInstance, auth: WebAuth, services: Pick<WebServices,'commands'|'audit'>) {
  app.post<{ Params: { id: string } }>('/api/v1/agents/:id/name', async (request) => {
    const authority = sessionAuthority(auth, auth.authenticate(request, true));
    const { id } = request.params;
    const result = await renamePersistentAgent(id, (request.body as { name?: unknown } | null)?.name, authority.guard);
    await services.audit?.record({ requestId: request.id, roleId: id, action: 'agent.rename', result: 'succeeded' });
    return result;
  });
  const path = '/api/v1/agents/:id/personal/mode';
  app.get<{ Params: { id: string } }>(path, async (request) => {
    auth.authenticate(request);
    return agentChatSettings(request.params.id);
  });
  app.post<{ Params: { id: string } }>(path, async (request) => {
    const authority=sessionAuthority(auth,auth.authenticate(request,true));
    const result=await applyChatMode(services.commands,request.params.id,request.body,randomUUID(),authority,()=>{});
    authority.checkResponse();
    return { ...agentChatSettings(request.params.id), application:result.application };
  });
  const checks = new WeakMap<FastifyRequest, () => boolean>();
  app.addHook('preHandler', async (request) => {
    const route = request.routeOptions.url;
    if (!route || !legacy.test(route)) return;
    if (!hidden(request)) {
      // A private agent got here by its scope: delivery repeats that check instead.
      const { id } = request.params as { id: string };
      if (!route.endsWith('/live-presence') && !privateTranscriptBlocked(id))
        checks.set(request, transcriptAccess(id));
      return;
    }
    auth.authenticate(request, request.method !== 'GET' && request.method !== 'HEAD');
    throw new FleetError('forbidden', 'Use the personal conversation');
  });
  // A historical read, attachment or gzip operation may have started before
  // the Owner switched modes. Check once more at the delivery boundary.
  app.addHook('preSerialization', async (request, _reply, payload) => {
    if (request.routeOptions.url === '/api/v1/previews')
      checks.set(request, () => currentResourcePayload(payload));
    return payload;
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode >= 400 || (checks.get(request)?.() ?? !hidden(request))) return payload;
    const preview = request.routeOptions.url === '/api/v1/previews';
    reply
      .removeHeader('Content-Encoding')
      .removeHeader('Content-Length')
      .removeHeader('Content-Disposition');
    reply.code(preview ? 409 : 403).type('application/json');
    return JSON.stringify({
      error: { code: preview ? 'conflict' : 'forbidden', message: 'Conversation changed' },
    });
  });
}
