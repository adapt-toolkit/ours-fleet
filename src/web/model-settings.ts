import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import { modelChange } from '../application/session-management.js';
import type { Change, Settings } from '../session/model-settings.js';

export function registerModelSettings(
  app: FastifyInstance,
  route: string,
  handle: (req: FastifyRequest, change?: Change) => Promise<Settings>,
) {
  app.get(route, (req) => handle(req));
  app.post(route, (req) => {
    const body = req.body as { change?: unknown; confirmation?: unknown; confirmValue?: unknown };
    const change = modelChange(body?.change);
    if (change.kind === 'permission') {
      const {id, roleId} = req.params as {id?: string; roleId?: string};
      const target = id ?? roleId;
      if (!target || target === 'Assistant' || (body.confirmation !== undefined && body.confirmation !== target) || (body.confirmValue !== undefined && body.confirmValue !== change.value))
        throw new FleetError('forbidden', 'Permission target or value is unavailable.');
    }
    return handle(req, change);
  });
}
