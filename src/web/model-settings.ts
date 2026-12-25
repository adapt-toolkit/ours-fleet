import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import type { Change, Settings } from '../session/model-settings.js';

export function registerModelSettings(
  app: FastifyInstance,
  route: string,
  handle: (req: FastifyRequest, change?: Change) => Promise<Settings>,
) {
  app.get(route, (req) => handle(req));
  app.post(route, (req) => {
    const c = (req.body as { change?: Change })?.change;
    if (
      !c ||
      !['model', 'effort'].includes(c.kind) ||
      [c.value, c.generation, c.revision].some(
        (v) => typeof v !== 'string' || !v || v.length > 256,
      ) ||
      Object.keys(c).some((k) => !['generation', 'revision', 'kind', 'value'].includes(k))
    )
      throw new FleetError('invalid_request', 'Invalid model setting.');
    return handle(req, c);
  });
}
