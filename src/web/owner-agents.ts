import { validManagedActor } from '../application/agent-actor.js';
import { profileHarnesses } from '../harness/subscription-profiles.js';
import { SESSION_BACKENDS } from '../session/backends.js';
import { SessionManagement, modelChange } from '../application/session-management.js';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { workspaceAssistant, workScope, type Admission, type Outcome } from '../application/owner-operations.js';
import { SessionCatalog } from '../application/session-catalog.js';
import { chatConfig, transcriptAccess } from '../assistant-chat/binding.js';
import type { CreateRoleSessionRequest } from '../application/role-creation-service.js';
import { ROLE_NAME_RE } from '../config.js';
import {restartSummary} from '../application/lifecycle-summary.js';
import { requireChoice, requireTarget, requireExactTarget } from './owner-consent.js';
import type { WebServices } from './server.js';

const token = z.string().trim().min(1).max(256);
const harness = z.enum(profileHarnesses);
const saved = z
  .object({ harness, model: token, effort: token.nullable(), revision: token })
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
  throw new FleetError('forbidden', 'Specific Owner consent required');
};

export function boundOwner(a: Admission) {
  if (a.actor) {
    if (!validManagedActor({ ...a.actor, cid: a.cid, generation: a.generation })) return false;
    if (!a.actor.workspaceOwner) return true;
    if (!workspaceAssistant(a.actor)) return false;
    const expected = workScope(a.actor.role, a.actor.temporary, a.cid, true);
    return expected.scope === a.scope && expected.owner === a.owner;
  }
  const current = chatConfig();
  return !!current && current.scope === a.scope && current.cid === a.cid;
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
      const request = p.request as CreateRoleSessionRequest;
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
      // The actual create rechecks at admission, including after a prior preview.
      const preview = await s.creation.preview(request,{catalog,guard,checkAccount:action === 'agent.preview'});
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
      if (risks.elevated || risks.identity !== 'missing') {
        if (a.actor) forbid();
        requireTarget(a);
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
      requireExactTarget(a);
      if (id === 'Assistant') forbid();
      const result = await s.removal!.remove({
        role: id,
        confirmed: true,
        confirmation: id,
        coordinatorAcknowledged: p.coordinatorAcknowledged === true,
        actionId: key, guard,
      });
      markChanged();
      s.events?.publish('role.removed', { role: id }, id);
      return { ...done, roleId: result.role,
        ...(result.restorable ? { restorable: true, actionId: key } : {}) };
    }
    case 'agent.settings':
      return { ...done, ...(await session.profile()) };
    case 'agent.save': {
      const choice = saved.parse(p);
      const result = await session.save(choice, markChanged);
      return { ...done, revision: result.revision };
    }
    case 'agent.apply': {
      if (p.fresh === true) requireExactTarget(a);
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
      requireExactTarget(a);
      const receipt=await s.commands.execute({
        roleId:id,action:'cancel_fresh',actionId:key,confirmation:id,expectedRequest:token.parse(p.expectedRequest),guard,
      });
      return {state:receipt.state,roleId:id,actionId:receipt.actionId};
    }
    case 'agent.start':
    case 'agent.stop':
    case 'agent.restart':
    case 'agent.fresh': {
      const operation = (
        {
          'agent.start': 'start',
          'agent.stop': 'stop',
          'agent.restart': 'restart_resume',
          'agent.fresh': 'restart_fresh',
        } as const
      )[action];
      if (operation === 'restart_fresh') requireExactTarget(a);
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
      if (id === 'Assistant') forbid();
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
      // The bound Owner can manage models without opening the transcript.
      let change;
      if (action === 'live.change' && p.kind === 'permission') {
        // Only a verified direct Owner delivery can authorize an explicit mode
        // change. A workspace ticket, proposal or model edit is insufficient.
        if (a.actor || !a.words.length || a.input.confirmedProposal || id === 'Assistant') forbid();
        requireExactTarget(a);
        const {confirmation, confirmValue, ...selection} = p;
        if (confirmValue !== selection.value) forbid();
        change = modelChange(selection);
      } else if (action === 'live.change') change = modelChange(p);
      const settings = await session.model(change);
      if (settings.error) return {
        state: action === 'live.change' && settings.error === 'unconfirmed' ? 'uncertain' : 'rejected',
        code: settings.error,
      };
      return { ...done, ...settings };
    }
    case 'session.native': {
      const field = z.enum(['model', 'effort', 'approvals', 'sandbox', 'profile']).parse(p.field);
      const value = token.parse(p.value);
      if (field === 'approvals' || field === 'sandbox' || field === 'profile') {
        requireTarget(a);
        requireChoice(a,value);
        if (id === 'Assistant') forbid();
      }
      const { state } = await terminal().native({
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
      requireTarget(a);
      if(id==='Assistant')return fail();
      await session.permission(token.parse(p.permissionId),{
        commandId,sessionGeneration:token.parse(p.generation),optionId:token.parse(p.optionId),
      });
      return {state:'accepted'};
    default:
      return fail();
  }
}
