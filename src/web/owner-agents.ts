import { deliveryPort } from '../statuses/status-routes.js';
import { livePersonalScope } from './agent-chat-privacy.js';
import { pendingPermissions } from './pending-permissions.js';
import { validManagedActor } from '../application/agent-actor.js';
import { profileHarnesses } from '../harness/subscription-profiles.js';
import { SESSION_BACKENDS } from '../session/backends.js';
import { SessionManagement, modelChange } from '../application/session-management.js';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { memberProblem } from '../application/member-choice.js';
import { OwnerChoiceError, appOwner, isAgentPermission, workspaceAssistant, workScope, type Admission, type Outcome } from '../application/owner-operations.js';
import { renamePersistentAgent } from '../application/agent-name.js';
import { SessionCatalog } from '../application/session-catalog.js';
import { chatEnabled, chatConfig, transcriptAccess } from '../assistant-chat/binding.js';
import type { CreateRoleSessionRequest } from '../application/role-creation-service.js';
import { ROLE_NAME_RE } from '../config.js';
import {restartSummary} from '../application/lifecycle-summary.js';
import { checkTarget } from './owner-consent.js';
import type { WebServices } from './server.js';

const token = z.string().trim().min(1).max(256);
const harness = z.enum(profileHarnesses);
const saved = z
  .object({ harness, model: token, effort: token.nullable(), revision: token,
    permissions: z.strictObject({
      approval: z.enum(['allow', 'auto', 'ask']),
      filesystem: z.enum(['workspace', 'read-only', 'unrestricted']),
    }).optional(),
  })
  .strict();
const selection = z.union([
  z.object({ ref: token }).strict(),
  z
    .object({
      inline: z
        .object({
          harness,
          session: z.enum(SESSION_BACKENDS),
          model: token,
          effort: token.optional(),
        })
        .strict(),
    })
    .strict(),
]);
const done = { state: 'succeeded' };
const fail = (): never => {
  throw new FleetError('capability_unavailable', 'Action unavailable');
};
const invalid = (): never => {
  throw new FleetError('invalid_request', 'Invalid parameters');
};
const forbid = (): never => {
  throw new FleetError('forbidden', 'Operation unavailable for this target');
};

/** An agent a mission created stops with that mission or through its membership. Say so. */
async function assertStandalone(s: WebServices, id: string) {
  const row = (await s.query?.list(true))?.find(({ role }) => role.id === id);
  if (row?.role.missionOwned) throw memberProblem('mission_member');
}

export function boundOwner(a: Admission) {
  if (isAgentPermission(a.input)) {
    const current = chatEnabled() && chatConfig();
    if (!current || !a.actor?.workspaceOwner || a.actor.personalScope !== current.scope || current.cid !== a.cid)
      return false;
  }
  if (a.actor) {
    if (!validManagedActor({ ...a.actor, cid: a.cid, generation: a.generation })) return false;
    if (!a.actor.workspaceOwner && !['agent.preview', 'agent.create', 'privacy.get', 'privacy.change', 'receipt'].includes(a.input.action)) return true;
    if (!!a.actor.workspaceOwner !== workspaceAssistant(a.actor)) return false;
    const expected = workScope(a.actor.role, a.actor.temporary, a.cid, !!a.actor.workspaceOwner);
    return expected.scope === a.scope && expected.owner === a.owner;
  }
  const current = chatConfig();
  return chatEnabled() && !!current && current.scope === a.scope && current.cid === a.cid &&
    validManagedActor({role:'Assistant',temporary:false,cid:a.cid,generation:a.generation}) &&
    appOwner(a.cid) === a.owner;
}

export function requireBoundOwner(a: Admission): void {
  if (!boundOwner(a)) throw new FleetError('forbidden', 'The Owner chat changed.');
}

export async function agentAction(
  s: WebServices,
  a: Admission,
  key: string,
  markChanged: () => void,
): Promise<Outcome> {
  const {
    input: { action, target: id, params: p },
  } = a;
  const guard = () => requireBoundOwner(a);
  const confirmPermission = (value: string) => {
    checkTarget(a);
    // Only the session's advertised live choices are editable on Assistant.
    // Native controls and pending permission decisions remain separate.
    if (id.toLowerCase() === 'assistant' && !(action === 'live.change' && id === 'Assistant')) forbid();
    if (p.confirmValue !== undefined && p.confirmValue !== value) forbid();
  };
  const commandId = key;
  const session = new SessionManagement(s,id,guard);
  const catalog=new SessionCatalog(s);
  switch (action) {
    case 'agents':
      return {
        ...done,
        agents: (await s.query.list(true)).map(({ role, status }) => ({
          id: role.id,
          lifetime: role.lifetime,
          status: status.overall,
          reachability: status.session?.reachability,
          activity: status.session?.activity?.state,
          errorCode: status.session?.errorCode,
        })),
      };
    case 'choices': {
      const report = await catalog.describe();
      const snapshot = s.configuration?.read(true);
      const config = snapshot?.model;
      return {
        ...done,
        roles: Object.keys(config?.roles ?? {}),
        brains: Object.keys(config?.brains ?? {}),
        templates: Object.keys(config?.agent_templates ?? {}),
        configurationRevision: snapshot?.revision,
        templateRoles: Object.fromEntries(Object.entries(config?.agent_templates ?? {}).flatMap(([name, template]) => {
          const ref = (template.role as { ref?: unknown } | undefined)?.ref;
          return typeof ref === 'string' && Object.hasOwn(config?.roles ?? {}, ref) ? [[name, ref]] : [];
        })),
        harnesses: report.harnesses.map((h) => ({
          harness: h.harness,
          sessions: h.sessions,
          permissionChoices: h.permissionChoices,
          ready: h.ready,
          discovery: h.discovery?.state,
          models: h.models
            .filter((m) => m.available)
            .map((m) => ({ model: m.id, efforts: m.efforts })),
        })),
      };
    }
    case 'session.removed':
      return {
        ...done,
        sessions: s
          .sessionRemoval!.list()
          .map(({ name, key, harness }) => ({ name, key, harness })),
      };
    case 'session.restore':
      s.sessionRemoval!.restore(id);
      return done;
    case 'session.hideNative':
      await s.sessionRemoval!.removeNative(
        z.enum(['claude', 'codex']).parse(p.harness),
        id,
        token.optional().parse(p.name),guard,
      );
      return done;
    case 'session.resume': {
      if(!s.nativeSessions)return fail();
      const result=await s.nativeSessions.resume(token.parse(p.harness),id,key,p.text,guard);
      return { state: result.state, requestId: key, roleId: result.roleId };
    }
  }
  if (!ROLE_NAME_RE.test(id)) invalid();
  switch (action) {
    case 'agent.preview':
    case 'agent.create': {
      if (id.toLowerCase() === 'assistant') forbid();
      const request = { ...p.request as CreateRoleSessionRequest };
      if (request?.name !== id) invalid();
      selection.parse(request.brain);
      z.union([
        z.object({ ref: token }).strict(),
        z
          .object({
            inline: z
              .object({
                mission: z.string().optional(),
                persona: z.string().optional(),
                bio: z.string().optional(),
              })
              .strict(),
          })
          .strict(),
      ]).parse(request.role);
      z.object({
        approval: z.enum(['allow', 'ask', 'auto', 'deny']),
        filesystem: z.enum(['read-only', 'workspace', 'unrestricted']),
      })
        .strict()
        .parse(request.permissions);
      for (const flag of [
        request.highRiskAcknowledged,
        request.reuseExistingIdentityAcknowledged,
        request.unverifiedIdentityAcknowledged,
      ])
        z.boolean().optional().parse(flag);
      if (request.permissions.approval === 'allow' || request.permissions.filesystem === 'unrestricted')
        request.highRiskAcknowledged = true;
      // The actual create rechecks at admission, including after a prior preview.
      const preview = await s.creation.preview(request,{catalog,guard,checkAccount:action === 'agent.preview'});
      guard();
      const {
        name,
        harness,
        session,
        model,
        reasoningEffort: effort,
        lifetime,
        permissions,
      } = preview.effective;
      const risks = {
        elevated: permissions.approval === 'allow' || permissions.filesystem === 'unrestricted',
        identity: preview.identityBootstrap.existingIdentity,
        blockers: preview.prerequisites.length,
      };
      if (request.permissions.approval !== permissions.approval ||
          request.permissions.filesystem !== permissions.filesystem) forbid();
      if (action === 'agent.preview')
        return {
          ...done,
          name,
          harness,
          session,
          model,
          effort,
          lifetime,
          permissions,
          risks,
          previewHash: preview.previewHash,
        };
      if (p.previewHash !== undefined && p.previewHash !== preview.previewHash)
        throw new FleetError('stale_state', 'Preview changed');
      checkTarget(a);
      if (risks.identity !== 'missing') {
        if (a.actor && !a.actor.workspaceOwner)
          throw new OwnerChoiceError(risks.identity === 'unknown' ? 'identity_check_unavailable' : 'name_taken');
        if (risks.identity === 'unknown') {
          if (a.actor || !request.unverifiedIdentityAcknowledged) throw new OwnerChoiceError('identity_unverified');
        } else if (a.actor || !request.reuseExistingIdentityAcknowledged) {
          throw new OwnerChoiceError('identity_exists');
        }
      }
      const created = await s.creation.create(
        request,
        preview.previewHash,
        key,
        a.owner,
        {catalog,guard,checkAccount:true},
      );
      return { state: created.state, actionId: created.actionId, roleId: created.roleId };
    }
    case 'agent.removal': {
      const { role, lifetime, configured, confirmation, coordinatorProtection, selfProtected, restorable, dependents } =
        s.removal!.previewWeb(id);
      return {
        ...done,
        role,
        lifetime,
        configured,
        confirmation,
        coordinatorProtection,
        ...(restorable ? { restorable } : {}),
        ...(dependents ? { dependents } : {}),
        selfProtected: selfProtected || id === 'Assistant',
      };
    }
    case 'agent.delete': {
      checkTarget(a);
      if (id.toLowerCase() === 'assistant') forbid();
      const result = await s.removal!.remove({
        role: id,
        confirmed: true,
        confirmation: id,
        coordinatorAcknowledged: true,
        actionId: key, guard,
      });
      markChanged();
      s.events?.publish('role.removed', { role: id }, id);
      return { ...done, roleId: result.role,
        ...(result.dependents ? {dependents:result.dependents} : {}),
        ...(result.restorable ? { restorable: true, actionId: key } : {}) };
    }
    case 'agent.settings':
      return { ...done, ...(await session.profile()) };
    case 'agent.save': {
      const choice = saved.parse(p);
      if (choice.permissions) {
        checkTarget(a);
        if (!isAgentPermission(a.input)) forbid();
      }
      const result = await session.save(choice, markChanged);
      return { ...done, revision: result.revision, saved: result.saved };
    }
    case 'agent.rename': {
      const result = await renamePersistentAgent(id, z.strictObject({ name: z.string() }).parse(p).name, guard);
      markChanged();
      return { ...done, ...result };
    }
    case 'agent.apply': {
      if (p.fresh === true) checkTarget(a);
      const result = await session.apply(
        {
          actionId: key,
          confirmation: id,
          revision: token.parse(p.revision),
          fresh: z.boolean().parse(p.fresh),
        },
        (x) => x,
      );
      return { state: result.state, actionId: key, roleId: id };
    }
    case 'agent.cancelFresh': {
      checkTarget(a);
      const receipt=await s.commands.execute({
        roleId:id,action:'cancel_fresh',actionId:key,confirmation:id,expectedRequest:token.parse(p.expectedRequest),guard,
      });
      return {state:receipt.state,roleId:id,actionId:receipt.actionId};
    }
    case 'agent.start':
    case 'agent.stop':
    case 'agent.restart':
    case 'agent.fresh': {
      if (action === 'agent.stop') await assertStandalone(s, id);
      const operation = (
        {
          'agent.start': 'start',
          'agent.stop': 'stop',
          'agent.restart': 'restart_resume',
          'agent.fresh': 'restart_fresh',
        } as const
      )[action];
      if (operation === 'restart_fresh') checkTarget(a);
      const receipt = await s.commands.execute({
        roleId: id,
        action: operation,
        actionId: key,
        confirmation: id,
        guard,
      });
      return { ...restartSummary(receipt.actionId,receipt), roleId: id };
    }
    case 'session.hide': {
      if (id.toLowerCase() === 'assistant') forbid();
      await assertStandalone(s, id);
      const hidden = await s.sessionRemoval!.removeRole(id, key,guard);
      if (!hidden) return fail();
      return { ...done, roleId: id };
    }
  }
  const terminal = () => {
    const allowed = transcriptAccess(id);
    return new SessionManagement(s, id, () => {
      guard();
      if (!allowed()) forbid();
    });
  };
  switch (action) {
    case 'live.settings':
    case 'live.change': {
      if (action === 'live.settings' && p.pendingPermissions === true) {
        if (id.toLowerCase() === 'assistant') forbid();
        guard();
        const personal = livePersonalScope(id);
        const identity = deliveryPort(s);
        const cid = personal?.cid ?? await identity.identityCid(id);
        if (!cid) return fail();
        const {snapshot} = await (await s.session(id)).describe();
        const current = livePersonalScope(id);
        if (personal?.scope !== current?.scope || (current?.cid ?? await identity.identityCid(id)) !== cid)
          throw new FleetError('stale_state', 'Session identity changed');
        guard();
        const {cards,sessionGeneration} = pendingPermissions(id,cid,snapshot);
        // Titles, labels and scope strings may contain full commands.
        return {...done, pendingPermissions: cards.map(({permission}) => ({
          generation:sessionGeneration, permissionId:permission!.permission_id, detailsInApp:true,
          options:permission!.options.map(({option_id,kind}) => ({optionId:option_id,
            kind:['allow_once','allow_always','reject_once','reject_always'].includes(kind) ? kind : 'other'})),
        }))};
      }
      // The bound Owner can manage models without opening the transcript.
      let change;
      if (action === 'live.change' && p.kind === 'permission') {
        const {confirmation, confirmValue, ...selection} = p;
        change = modelChange(selection);
        confirmPermission(change.value);
      } else if (action === 'live.change') change = modelChange(p);
      const settings = await session.model(change);
      if (settings.error) return {
        state: action === 'live.change' && settings.error === 'unconfirmed' ? 'uncertain' : 'rejected',
        code: settings.error,
      };
      if (change?.kind === 'permission') {
        const field = settings.fields.find(field => field.kind === 'permission');
        if (settings.generation !== change.generation || field?.value !== change.value)
          return {state:'uncertain', code:'unconfirmed'};
        return { ...done, ...settings, effect: field.effect };
      }
      return { ...done, ...settings };
    }
    case 'session.native': {
      const field = z.enum(['model', 'effort', 'access']).parse(p.field);
      const value = token.parse(p.value);
      const permission = isAgentPermission(a.input);
      if (permission) confirmPermission(value);
      const { state } = await (permission ? session : terminal()).native({
        commandId,
        sessionGeneration: token.parse(p.generation),
        [field]: value,
      });
      return state === 'unconfirmed' ? { state: 'uncertain', code: 'unconfirmed' } : { state };
    }
    case 'session.command': {
      const command = token.parse(p.command);
      const { state } = await terminal().command({
        commandId,
        sessionGeneration: token.parse(p.generation),
        command,
        args: p.args,
      });
      return { state };
    }
  }
  switch (action) {
    case 'session.interrupt':
      await session.interrupt({commandId:key});
      return {state:'accepted'};
    case 'session.update': {
      const {state}=await session.updateIntegration({commandId,sessionGeneration:token.parse(p.generation)});
      return {state};
    }
    case 'session.permission':
      confirmPermission(token.parse(p.optionId));
      await session.permission(token.parse(p.permissionId),{
        commandId,sessionGeneration:token.parse(p.generation),optionId:token.parse(p.optionId),
      });
      return {state:'accepted'};
    default:
      return fail();
  }
}
