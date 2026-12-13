import type { FastifyInstance, FastifyReply } from 'fastify';
import type { CodexSessionResume } from '../application/codex-session-resume.js';
import { FleetError } from '../application/errors.js';
import type { WebAuth } from './auth.js';

/** Saved native Codex sessions and their resume from Ours (the Codex counterpart of the native Claude routes). */
export type NativeCodexRoutes = { resume: CodexSessionResume };
const prefix = '/api/v1/native/codex/sessions';

async function supported<T>(reply: FastifyReply, run: () => T | Promise<T>) {
  try { return await run(); }
  catch (error) {
    if (error instanceof FleetError && error.code === 'capability_unavailable')
      return reply.code(422).send({ error: error.toJSON() });
    throw error;
  }
}

export function registerNativeCodexRoutes(app: FastifyInstance, auth: WebAuth, service: NativeCodexRoutes) {
  app.get<{ Querystring: { state?: string; limit?: string } }>(prefix, async (request, reply) => {
    auth.authenticate(request);
    const { state = 'inactive', limit } = request.query;
    if (state !== 'inactive') throw new FleetError('invalid_request', 'Running Codex sessions are listed with the roles; state must be inactive');
    if (limit !== undefined && (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100))
      throw new FleetError('invalid_request', 'limit must be an integer from 1 to 100');
    return supported(reply, () => service.resume.inactive(limit === undefined ? 50 : Number(limit)));
  });
  app.post<{ Params: { id: string }; Body: { requestId?: unknown } }>(`${prefix}/:id/resume`, (request, reply) => {
    auth.authenticate(request, true);
    return supported(reply, async () => {
      const result = await service.resume.start(request.params.id, request.body?.requestId);
      reply.code(202);
      return result;
    });
  });
  app.get<{ Params: { id: string; requestId: string } }>(`${prefix}/:id/resume/:requestId`, request => {
    auth.authenticate(request);
    return service.resume.receipt(request.params.id, request.params.requestId);
  });
}
