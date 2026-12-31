import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import { SessionManagement } from '../application/session-management.js';
import type { Input, Restart } from '../application/agent-profile.js';
import { restartSummary } from '../application/lifecycle-summary.js';
import { digest } from '../assistant-chat/store.js';
import { chatEnabled, type ChatConfig } from '../assistant-chat/binding.js';
import { registerModelSettings } from './model-settings.js';
import type { WebServices } from './server.js';
const legacyRoute = '/api/v1/assistant-chat/settings';
const invalid = (message: string) => new FleetError('invalid_request', message);
const stale = () => new FleetError('stale_state', 'Settings changed. Reload before continuing.');
const unavailable = () =>
  new FleetError('capability_unavailable', 'Chat settings are unavailable on this host.');
export function registerAssistantSettings(
  app: FastifyInstance,
  services: WebServices,
  current: (r: FastifyRequest, write?: boolean) => ChatConfig,
  profileReplies: WeakMap<FastifyRequest, () => void>,
  route = legacyRoute,
  targetRole: (req: FastifyRequest) => string = () => 'Assistant',
) {
  const personal = route !== legacyRoute;
  const receiptKey = (scope: string, id: string, actionId: string) =>
    personal ? digest([scope, id, actionId]) : actionId;
  function check(req: FastifyRequest, write = false) {
    const chat = current(req, write);
    if (!personal && !chatEnabled()) throw unavailable();
    if (!write && (req.query as { scopeToken?: string }).scopeToken !== chat.scope) throw stale();
    return chat.scope;
  }
  function target(req: FastifyRequest, write = false) {
    const scope = check(req, write);
    const id = targetRole(req);
    return {
      scope,
      id,
      session: new SessionManagement(
        services,
        id,
        () => {
          if (check(req, write) !== scope || targetRole(req) !== id) throw stale();
        },
        (verify) => profileReplies.set(req, verify),
      ),
    };
  }
  app.get(route, (req) => target(req).session.profile());
  app.post(route, (req) => target(req, true).session.save(req.body as Input));
  registerModelSettings(app, route + '/model-settings', (req, change) => {
    const { scope, session } = target(req, !!change);
    return session.model(change, { kind: 'profile', scope });
  }, targetRole);
  app.post(route + '/restart', async (req, reply) => {
    const { scope, id, session } = target(req, true);
    const receipt = await session.apply(req.body as Restart, (key) => receiptKey(scope, id, key));
    const actionId = (req.body as Restart).actionId;
    reply.code(202);
    return restartSummary(actionId, receipt);
  });
  app.post(route + '/cancel-fresh', async (req, reply) => {
    const scope = check(req, true),
      id = targetRole(req);
    const { actionId, confirmation, expectedRequest } = req.body as {
      actionId?: string;
      confirmation?: string;
      expectedRequest?: string;
    };
    if (typeof actionId !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(actionId))
      throw invalid('Invalid action ID.');
    const guard = () => {
      if (check(req, true) !== scope) throw stale();
    };
    const result = await services.commands.execute({
      roleId: id,
      action: 'cancel_fresh',
      actionId: receiptKey(scope, id, actionId),
      confirmation,
      expectedRequest,
      guard,
    });
    reply.code(202);
    return restartSummary(actionId, result);
  });
  if (personal)
    app.get(route + '/actions/:actionId', async (req) => {
      const scope = check(req),
        id = targetRole(req);
      const { actionId } = req.params as { actionId: string };
      const receipt = services.commands.get(receiptKey(scope, id, actionId));
      if (
        !receipt ||
        receipt.roleId !== id ||
        (!receipt.action.startsWith('restart_') && receipt.action !== 'cancel_fresh')
      )
        throw new FleetError('resource_not_found', 'Restart not found.');
      return restartSummary(actionId, receipt);
    });
}
