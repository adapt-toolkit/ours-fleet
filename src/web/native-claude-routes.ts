import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ClaudeSessionCatalogue } from '../application/claude-session-catalogue.js';
import type { ClaudeSessionResume } from '../application/claude-session-resume.js';
import { FleetError } from '../application/errors.js';
import type { WebAuth } from './auth.js';

export type NativeClaudeRoutes = { catalogue: ClaudeSessionCatalogue; resume: ClaudeSessionResume };
const prefix = '/api/v1/native/claude/sessions';
const limitOf = (value: unknown, fallback: number, max: number) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d{0,2}$/.test(value) || Number(value) > max)
    throw new FleetError('invalid_request', `limit must be an integer from 1 to ${max}`);
  return Number(value);
};

async function supported<T>(reply: FastifyReply, run: () => T | Promise<T>) {
  try { return await run(); }
  catch (error) {
    if (error instanceof FleetError && error.code === 'capability_unavailable')
      return reply.code(422).send({ error: error.toJSON() });
    throw error;
  }
}

export function registerNativeClaudeRoutes(app: FastifyInstance, auth: WebAuth, service: NativeClaudeRoutes) {
  app.get<{ Querystring: { state?: string; cursor?: string; limit?: string } }>(prefix, async (request, reply) => {
    auth.authenticate(request);
    const { state = 'active', cursor, limit } = request.query;
    if (state !== 'active' && state !== 'inactive') throw new FleetError('invalid_request', 'state must be active or inactive');
    return supported(reply, () => {
      if (state === 'inactive') return service.catalogue.inactive(limitOf(limit, 50, 100), cursor);
      if (cursor !== undefined || limit !== undefined) throw new FleetError('invalid_request', 'Pagination applies to inactive Claude sessions');
      return service.catalogue.active();
    });
  });
  app.get<{ Params: { id: string } }>(`${prefix}/:id`, (request, reply) => {
    auth.authenticate(request);
    return supported(reply, () => service.catalogue.session(request.params.id));
  });
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(`${prefix}/:id/transcript`, (request, reply) => {
    auth.authenticate(request);
    return supported(reply, () => service.catalogue.transcript(request.params.id, limitOf(request.query.limit, 200, 200)));
  });
  app.post<{ Params: { id: string }; Body: { requestId?: unknown; text?: unknown } }>(`${prefix}/:id/resume`, (request, reply) => {
    auth.authenticate(request, true);
    return supported(reply, async () => {
      const result = await service.resume.start(request.params.id, request.body?.requestId, request.body?.text);
      reply.code(202);
      return result;
    });
  });
  app.get<{ Params: { id: string; requestId: string } }>(`${prefix}/:id/resume/:requestId`, request => {
    auth.authenticate(request);
    return service.resume.receipt(request.params.id, request.params.requestId);
  });
}
