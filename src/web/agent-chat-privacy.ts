import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import {
  profileContext,
  agentChatSettings,
  changeChatSettings,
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
import {displayName} from '../assistant-chat/display-name.js';
import type { WebAuth } from './auth.js';

// The same directory update that removes legacy access must also retire any
// mounted transcript in an already-open App. Do not send CIDs or raw worker IDs.
export function withChatModes<T extends { role: { id: string } }>(rows: T[]) {
  const cache: Parameters<typeof resolveAgentChat>[2] = new Map();
  return rows.map((row) => {
    const id = row.role?.id;
    if (id === 'Assistant') {
      try {
        const name = displayName(profileContext(id)).name;
        return name ? {...row, displayName:name} : row;
      } catch { return row; }
    }
    if (!id || !privateTranscriptBlocked(id)) return row;
    const chat = publicAgentChat(resolveAgentChat(id, false, cache));
    return { ...row, agentChat: chat.mode === 'legacy' ? { mode: 'unavailable' } : chat };
  });
}
export function livePersonalScope(roleId: string) {
  if (roleId === 'Assistant') return chatEnabled() ? chatConfig() : undefined;
  const state = resolveAgentChat(roleId);
  return state.mode === 'personal' ? state.binding : undefined;
}

const legacy =
  /^\/api\/v1\/roles\/:id\/(?:conversation(?:-stream)?|input|output|logs|files|attachments|artifacts|live-presence|native-commands)(?:\/|$)/;
function hidden(request: FastifyRequest) {
  const route = request.routeOptions.url;
  if (!route || !legacy.test(route)) return false;
  const id = (request.params as { id: string }).id;
  if (!privateTranscriptBlocked(id)) return false;
  if (route.endsWith('/live-presence')) {
    const expected = (request.body as { scopeToken?: string })?.scopeToken;
    if (expected && livePersonalScope(id)?.scope === expected) return false;
  }
  return true;
}

export function registerAgentPrivacy(app: FastifyInstance, auth: WebAuth) {
  const path = '/api/v1/agents/:id/personal/mode';
  app.get<{ Params: { id: string } }>(path, async (request) => {
    auth.authenticate(request);
    return agentChatSettings(request.params.id);
  });
  app.post<{ Params: { id: string } }>(path, async (request) => {
    auth.authenticate(request, true);
    return changeChatSettings(request.params.id, request.body);
  });
  const checks = new WeakMap<FastifyRequest, () => boolean>();
  app.addHook('preHandler', async (request) => {
    const route = request.routeOptions.url;
    if (!route || !legacy.test(route)) return;
    if (!hidden(request)) {
      if (!route.endsWith('/live-presence'))
        checks.set(request, transcriptAccess((request.params as { id: string }).id));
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
