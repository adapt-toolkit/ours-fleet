import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

import { FleetError } from '../application/errors.js';
import type { WebAuth } from '../web/auth.js';
import type { WebServices } from '../web/server.js';
import { StatusAnswerService, type AnswerDeliveryPort } from './status-answers.js';
import { AlreadyAnsweredError, StatusError, type StatusRecord } from './status-store.js';

/** The managed runtime CID its supervisor recorded for the agent's bridge; undefined when the agent is gone. */
export function sessionIdentityCid(stateDir: string): string | undefined {
  try {
    const cid = (JSON.parse(readFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), 'utf8')) as { cid?: unknown }).cid;
    return typeof cid === 'string' && /^[A-Fa-f0-9]{64}$/.test(cid) ? cid.toUpperCase() : undefined;
  } catch { return undefined; }
}

export function deliveryPort(services: Pick<WebServices, 'repository' | 'session'>): AnswerDeliveryPort {
  return {
    async identityCid(roleId) {
      const role = await services.repository.get(roleId);
      const stateDir = role && services.repository.stateDir(role);
      return stateDir ? sessionIdentityCid(stateDir) : undefined;
    },
    async submit(roleId, prompt) {
      const control = await services.session(roleId);
      if (!control.submitPromptV2) throw new FleetError('capability_unavailable', 'this agent session cannot receive answers');
      return control.submitPromptV2({ commandId: prompt.commandId, text: prompt.text, actorBrowserSession: prompt.actor, source: 'owner_admin_console' });
    },
  };
}

/** Status errors in the web error vocabulary; an already-answered question carries the accepted answer. */
export function statusFleetError(error: unknown): unknown {
  if (error instanceof AlreadyAnsweredError)
    return new FleetError('conflict', error.message, { details: { reason: 'already_answered', status: JSON.stringify(publicStatus(error.status)) } });
  if (!(error instanceof StatusError)) return error;
  const code = error.code === 'not_found' ? 'resource_not_found' : error.code === 'limit_exceeded' ? 'invalid_request' : error.code;
  return new FleetError(code, error.message);
}
export const publicStatus = (status: StatusRecord) => {
  const { version: _version, request_key: _key, ...visible } = status;
  return visible;
};

/** Owner answer and Try again routes for Fleet agents' questions. Both require an authenticated, CSRF-checked browser. */
export function registerStatusAnswerRoutes(app: FastifyInstance, services: WebServices, auth: WebAuth, digestKey: Buffer,
  answers = new StatusAnswerService(deliveryPort(services))): void {
  const actor = (sessionId: string) => createHmac('sha256', digestKey).update(sessionId).digest('hex').slice(0, 24);

  app.post<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId/answer', async request => {
    const session = auth.authenticate(request, true);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const allowed = ['expectedRevision', 'submissionId', 'selection', 'text', 'surface'];
    if (typeof body !== 'object' || Object.keys(body).some(key => !allowed.includes(key))) throw new FleetError('invalid_request', 'unexpected answer field');
    if (body.surface !== undefined && body.surface !== 'feed' && body.surface !== 'session') throw new FleetError('invalid_request', 'surface must be feed or session');
    try {
      const status = await answers.answer(request.params.statusId, {
        expectedRevision: body.expectedRevision as number, submissionId: body.submissionId as string,
        ...(body.selection === undefined ? {} : { selection: body.selection as string[] }),
        ...(body.text === undefined ? {} : { text: body.text as string }),
        ...(body.surface === undefined ? {} : { surface: body.surface as 'feed' | 'session' }),
      }, actor(session.id));
      return { status: publicStatus(status) };
    } catch (error) { throw statusFleetError(error); }
  });

  app.post<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId/answer/deliver', async request => {
    const session = auth.authenticate(request, true);
    try { return { status: publicStatus(await answers.retry(request.params.statusId, actor(session.id))) }; }
    catch (error) { throw statusFleetError(error); }
  });
}
