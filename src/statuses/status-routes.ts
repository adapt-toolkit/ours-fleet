import { welcomeFeed, seeWelcome } from './welcome-feed.js';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { FleetError } from '../application/errors.js';
import type { AuditSink } from '../web/audit.js';
import type { WebAuth } from '../web/auth.js';
import { sessionAuthority } from '../web/session-authority.js';
import { SessionManagement } from '../application/session-management.js';
import type { WebServices } from '../web/server.js';
import { matchesCard } from '../assistant-chat/notification-binding.js';
import { openChat } from '../assistant-chat/store.js';
import { loadFile } from '../assistant-chat/files.js';
import { stateRoot } from '../paths.js';
import { sessionIdentityCid } from './status-ledger.js';
export { sessionIdentityCid };
import { StatusAnswerService, type AnswerDeliveryPort } from './status-answers.js';
import { AlreadyAnsweredError, ANSWER_PROMPT_MAX_BYTES, findStatus, markStatusSeen, markStatusesSeen, statusAwaitsOwner, statusSeen, StatusError, type StatusRecord } from './status-store.js';
import { exactProjectedItem, feedScope, listFeed, markFeedItemSeen } from './status-feed.js';
import { findDeliveredFile } from '../file-delivery/store.js';

/** The managed runtime CID its supervisor recorded for the agent's bridge; undefined when the agent is gone. */

export function deliveryPort(services: Pick<WebServices, 'repository' | 'session' | 'nativeParticipantCid'>,
  // Stored answers keep the accepting actor. Each browser attempt rechecks its own grant.
  guard:()=>void = ()=>{}) {
  return {
    async identityCid(roleId) {
      const role = await services.repository.get(roleId);
      // A native terminal participant's author role is its unique participant name; a managed role always wins, and
      // its different CID then refuses delivery rather than routing the answer to another identity.
      if (!role) return services.nativeParticipantCid ? services.nativeParticipantCid(roleId) : undefined;
      const stateDir = services.repository.stateDir(role);
      return stateDir ? sessionIdentityCid(stateDir) : undefined;
    },
    async submit(roleId, prompt, verify?: () => void) {
      return new SessionManagement(services,roleId,() => { guard(); verify?.(); }).submitBound({ commandId: prompt.commandId, text: prompt.text, actorBrowserSession: prompt.actor,
        expectedIdentityCid: prompt.identityCid, source: 'owner_admin_console', ...(prompt.feedReply ? { feedReply: prompt.feedReply } : {}) });
    },
  } satisfies AnswerDeliveryPort;
}

/** Status errors in the web error vocabulary; an already-answered question carries the accepted answer. */
export function statusFleetError(error: unknown): unknown {
  if (error instanceof AlreadyAnsweredError)
    return new FleetError('conflict', error.message, { details: { reason: 'already_answered', status: JSON.stringify(publicStatus(error.status)) } });
  if (!(error instanceof StatusError)) return error;
  const code = error.code === 'not_found' ? 'resource_not_found' : error.code === 'limit_exceeded' ? 'invalid_request' : error.code;
  return new FleetError(code, error.message);
}
/** The stored envelope plus the derived Owner state the cards render. */
export const publicStatus = (status: StatusRecord) => {
  // Legacy clients interpret telegram_only as an item absent from the feed.
  const { personal: _personal, telegram_only: _telegram, version: _version, request_key: _key, seen_revision: _seen, seen_notified: _notified, notification_events: _events, attachment_stores: _stores, ...visible } = status;
  const link=_personal?{personalMessageId:_personal.id}:{};
  const answer = visible.answer;
  if (answer) {
    const { feed_reply: _feedReply, delivery_actor: _actor, ...publicAnswer } = answer;
    return { ...link, ...visible, answer: publicAnswer, seen: statusSeen(status), awaits_owner: statusAwaitsOwner(status) };
  }
  return { ...link, ...visible, seen: statusSeen(status), awaits_owner: statusAwaitsOwner(status) };
};

/** Owner answer and Try again routes for Fleet agents' questions. Both require an authenticated, CSRF-checked browser. */
export function registerStatusAnswerRoutes(app: FastifyInstance, services: WebServices, auth: WebAuth, digestKey: Buffer, audit: Pick<AuditSink, 'record'>,
  answers = new StatusAnswerService(deliveryPort(services))): void {
  const digest = (value: string) => createHmac('sha256', digestKey).update(value).digest('hex').slice(0, 24);

  app.post<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId/comment', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => key !== 'commandId' && key !== 'text' && key !== 'authorIdentityCid')
        || typeof body.commandId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(body.commandId)
        || typeof body.authorIdentityCid !== 'string' || !OURS_ADDRESS.test(body.authorIdentityCid)
        || typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > ANSWER_PROMPT_MAX_BYTES)
      throw new FleetError('invalid_request', 'A command ID, status author identity and comment text of up to 32 KiB are required.');
    const { statusId } = request.params;
    const status = findStatus(statusId) ?? exactProjectedItem(statusId);
    if (!status) throw new FleetError('resource_not_found', 'status not found');
    const author = status.author;
    if (!author?.role || !author.identity_cid)
      throw new FleetError('capability_unavailable', 'This status has no verifiable author session.');
    if (canonicalAddress(body.authorIdentityCid) !== canonicalAddress(author.identity_cid))
      throw new FleetError('conflict', 'This status has a different author. Reload the Feed card.');
    const authority=sessionAuthority(auth,session);
    const port = deliveryPort(services,authority.guard);
    const bound = await port.identityCid(author.role);
    if (!bound || canonicalAddress(bound) !== canonicalAddress(author.identity_cid))
      throw new FleetError('conflict', 'This status author no longer has the same agent session.');
    const receipt = await port.submit(author.role, { commandId: body.commandId, text: body.text, actor: digest(session.id),
      identityCid: canonicalAddress(author.identity_cid), feedReply: { statusId } });
    await audit.record({ requestId: request.id, browser: session.id, roleId: author.role,
      action: 'session.submit_prompt', result: receipt.state, bytes: Buffer.byteLength(body.text), digest: digest(body.text) });
    authority.checkResponse();
    return reply.code(202).send(receipt);
  });

  app.post<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId/answer', async request => {
    const session = auth.authenticate(request, true);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const allowed = ['expectedRevision', 'submissionId', 'secret', 'selection', 'text', 'surface'];
    if (typeof body !== 'object' || Object.keys(body).some(key => !allowed.includes(key))) throw new FleetError('invalid_request', 'unexpected answer field');
    if (body.surface !== undefined && body.surface !== 'feed' && body.surface !== 'session') throw new FleetError('invalid_request', 'surface must be feed or session');
    try {
      const authority = sessionAuthority(auth, session);
      const status = await answers.answer(request.params.statusId, {
        expectedRevision: body.expectedRevision as number, submissionId: body.submissionId as string,
        ...(body.secret === undefined ? {} : { secret: body.secret as string }),
        ...(body.selection === undefined ? {} : { selection: body.selection as string[] }),
        ...(body.text === undefined ? {} : { text: body.text as string }),
        ...(body.surface === undefined ? {} : { surface: body.surface as 'feed' | 'session' }),
      }, digest(session.id), authority.guard);
      authority.checkResponse();
      return { status: publicStatus(status) };
    } catch (error) { throw statusFleetError(error); }
  });

  app.get<{ Querystring: Record<string, string | undefined> }>('/api/v1/statuses', async request => {
    auth.authenticate(request);
    const { scope, agent, task, after, limit, filter } = request.query;
    const extra = Object.keys(request.query).filter(key => !['scope', 'agent', 'task', 'after', 'limit', 'filter'].includes(key));
    if (extra.length) throw new FleetError('invalid_request', `unexpected query ${extra[0]}`);
    // `filter=eligible`: only unseen statuses and open questions or requests, counted and paged as their own set.
    if (filter !== undefined && filter !== 'eligible') throw new FleetError('invalid_request', 'filter must be eligible');
    try {
      return listFeed(feedScope({ scope, agent, task }), { ...(after === undefined ? {} : { after }), ...(limit === undefined ? {} : { limit: Number(limit) }),
        ...(filter === 'eligible' ? { eligible: true } : {}) });
    } catch (error) { throw statusFleetError(error); }
  });

  app.get<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId', async request => {
    auth.authenticate(request);
    if (request.params.statusId.startsWith('welcome:')) {
      const status = welcomeFeed().find(item => item.status_id === request.params.statusId);
      if (!status) throw new FleetError('resource_not_found', 'status not found');
      return { status };
    }
    const status = findStatus(request.params.statusId);
    if (!status) throw new FleetError('resource_not_found', 'status not found');
    return { status: publicStatus(status) };
  });

  /**
   * A file attached to a status. It is served for as long as the status lists it, independently of the
   * author's current session, and only when the stored bytes still match the metadata recorded at publish.
   */
  app.get<{ Params: { statusId: string; attachmentId: string } }>('/api/v1/statuses/:statusId/attachments/:attachmentId', async (request, reply) => {
    auth.authenticate(request);
    const status = findStatus(request.params.statusId);
    const attachment = status?.attachments?.find(a => a.id === request.params.attachmentId);
    if (status?.personal && attachment) {
      if(!matchesCard(status,true))throw new FleetError('resource_not_found','status file unavailable');
      const s=openChat(stateRoot());
      try{
        const file=loadFile(s,status.personal.scope,status.personal.id,attachment.id);
        reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff')
          .header('Content-Security-Policy',"default-src 'none'; sandbox")
          .header('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/'/g,'%27'));
        return reply.type('application/octet-stream').send(file.bytes);
      }catch{throw new FleetError('resource_not_found','status file unavailable')}finally{s.close()}
    }
    const store = attachment && status?.attachment_stores?.[attachment.id];
    if (!attachment || !store) throw new FleetError('resource_not_found', 'status file not found');
    let found: Awaited<ReturnType<typeof findDeliveredFile>>;
    try {
      found = await findDeliveredFile(store, attachment.id, { name: attachment.name, mimeType: attachment.media_type, size: attachment.size, sha256: attachment.sha256 });
    } catch (error) {
      // Bytes or record that no longer match what the status recorded are never served, and say so.
      if ((error as Error)?.message === 'ARTIFACT_INTEGRITY_FAILED')
        throw new FleetError('conflict', 'status file changed', { details: { reason: 'file_changed' } });
      throw new FleetError('resource_not_found', 'status file unavailable');
    }
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(found.record.name).replace(/'/g, '%27')}`);
    return reply.type('application/octet-stream').send(found.bytes);
  });

  app.post('/api/v1/statuses/seen', async request => {
    auth.authenticate(request, true);
    const body = request.body as { items: { status_id: string; revision: number }[] };
    if (!body || Object.keys(body).some(key => key !== 'items')) throw new FleetError('invalid_request', 'expected { items }');
    try { return markStatusesSeen(body.items); } catch (error) { throw statusFleetError(error); }
  });

  /** The Owner displayed this revision as the current feed card or its session card came on screen. */
  app.post<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId/seen', async request => {
    auth.authenticate(request, true);
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body !== 'object' || Object.keys(body).some(key => key !== 'revision')) throw new FleetError('invalid_request', 'expected { revision }');
    try {
      if (request.params.statusId.startsWith('welcome:')) return seeWelcome(request.params.statusId, body.revision as number);
      const projected = /^(progress|review):/.test(request.params.statusId);
      if (projected) return markFeedItemSeen(request.params.statusId, body.revision as number);
      const result = markStatusSeen(request.params.statusId, body.revision as number);
      return { status: publicStatus(result.status), changed: result.changed };
    } catch (error) { throw statusFleetError(error); }
  });

  app.post<{ Params: { statusId: string } }>('/api/v1/statuses/:statusId/answer/deliver', async request => {
    const session = auth.authenticate(request, true);
    try {
      const authority = sessionAuthority(auth, session);
      const status = await answers.retry(request.params.statusId, digest(session.id), authority.guard);
      authority.checkResponse();
      return { status: publicStatus(status) };
    }
    catch (error) { throw statusFleetError(error); }
  });
}
