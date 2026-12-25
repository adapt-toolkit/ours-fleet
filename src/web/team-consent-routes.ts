import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TeamConsent } from '../application/team-consent.js';

export function registerTeamConsentRoutes(
  app: FastifyInstance,
  consent: TeamConsent,
  authorize: (request: FastifyRequest, mutation: boolean) => unknown,
) {
  const path = '/api/v1/team-consent';
  app.get(path, async (request) => {
    authorize(request, false);
    return consent.read();
  });
  app.post(path, { bodyLimit: 8192 }, async (request) => {
    authorize(request, true);
    return consent.changeChecked(request.body);
  });
}
