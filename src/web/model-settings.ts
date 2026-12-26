import type { FastifyInstance, FastifyRequest } from 'fastify';
import { modelChange } from '../application/live-session-service.js';
import type { Change, Settings } from '../session/model-settings.js';

export function registerModelSettings(
  app: FastifyInstance,
  route: string,
  handle: (req: FastifyRequest, change?: Change) => Promise<Settings>,
) {
  app.get(route, (req) => handle(req));
  app.post(route, (req) => {
    return handle(req, modelChange((req.body as { change?: unknown })?.change));
  });
}
