import { LiveSessionService, modelChange } from '../application/live-session-service.js';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import type { Admission, Outcome } from '../application/owner-operations.js';
import { harnessCapabilities } from '../application/harness-capabilities.js';
import { chatConfig, transcriptAccess } from '../assistant-chat/binding.js';
import type { CreateRoleSessionRequest } from '../application/role-creation-service.js';
import { ROLE_NAME_RE } from '../config.js';
import { brainChecks } from './owner-shared.js';
import {restartSummary} from '../application/lifecycle-summary.js';
import { restartAgent, saveAgentSettings, verify, view } from './assistant-settings.js';
import { requireChoice, requireTarget } from './owner-consent.js';
import type { WebServices } from './server.js';

const token = z.string().trim().min(1).max(256);
const harness = z.enum(['codex', 'claude-code']);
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
          session: z.enum(['acp', 'codex-app-server']),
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
  const current = chatConfig();
  return !!current && current.scope === a.scope && current.cid === a.cid;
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
  const guard = () => {
    if (!boundOwner(a)) throw new FleetError('forbidden', 'The Owner chat changed.');
  };
  const commandId = key;
  switch (action) {
    case 'agents':
      return {
        ...done,
        agents: (await s.query.list(true)).map(({ role, status }) => ({
          id: role.id,
          lifetime: role.lifetime,
          status: status.overall,
        })),
      };
    case 'choices': {
      const report = await harnessCapabilities({
        codexModels: s.codexModels,
        claudeModels: s.claudeModels,
      });
      const config = s.configuration?.read(true).model;
      return {
        ...done,
        roles: Object.keys(config?.roles ?? {}),
        brains: Object.keys(config?.brains ?? {}),
        templates: Object.keys(config?.agent_templates ?? {}),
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
      const { checkInlineBrain } = brainChecks(s);
      await checkInlineBrain(request);
      const preview = await s.creation.preview(request);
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
      if (p.previewHash !== preview.previewHash)
        throw new FleetError('stale_state', 'Preview changed');
      if (!model) forbid();
      if (risks.elevated || risks.identity !== 'missing') requireTarget(a);
      await verify(s, { harness, model, effort });
      guard();
      const created = await s.creation.create(
        request,
        preview.previewHash,
        key,
        a.owner,
        async (r) => {
          await checkInlineBrain(r);
          guard();
        },
      );
      return { state: created.state, actionId: created.actionId, roleId: created.roleId };
    }
    case 'agent.removal': {
      const { role, lifetime, configured, confirmation, coordinatorProtection, selfProtected } =
        s.removal!.previewWeb(id);
      return {
        ...done,
        role,
        lifetime,
        configured,
        confirmation,
        coordinatorProtection,
        selfProtected: selfProtected || id === 'Assistant',
      };
    }
    case 'agent.delete': {
      requireTarget(a);
      if (id === 'Assistant') forbid();
      const result = await s.removal!.removeWeb({
        role: id,
        confirmed: true,
        confirmation: id,
        coordinatorAcknowledged: p.coordinatorAcknowledged === true,
      });
      markChanged();
      s.events?.publish('role.removed', { role: id }, id);
      return { ...done, roleId: result.role };
    }
    case 'agent.settings':
      return { ...done, ...(await view(s, id)) };
    case 'agent.save': {
      const choice = saved.parse(p);
      const result = await saveAgentSettings(s, id, choice, guard, markChanged);
      return { ...done, revision: result.revision };
    }
    case 'agent.apply': {
      requireTarget(a);
      const result = await restartAgent(
        s,
        id,
        {
          actionId: key,
          confirmation: id,
          revision: token.parse(p.revision),
          fresh: z.boolean().parse(p.fresh),
        },
        guard,
        (x) => x,
      );
      return { state: result.state, actionId: key, roleId: id };
    }
    case 'agent.cancelFresh': {
      requireTarget(a);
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
      if (id === 'Assistant' || operation === 'restart_fresh') requireTarget(a);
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
    return new LiveSessionService(s, id, () => {
      guard();
      if (!allowed()) forbid();
    });
  };
  switch (action) {
    case 'live.settings':
    case 'live.change': {
      // The bound Owner can manage models without opening the transcript.
      const settings = await new LiveSessionService(s, id, guard).model(
        action === 'live.change' ? modelChange(p) : undefined,
      );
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
      requireChoice(a, command);
      const { state } = await terminal().command({
        commandId,
        sessionGeneration: token.parse(p.generation),
        command,
        args: p.args,
      });
      return { state };
    }
  }
  const control = await s.session(id);
  guard();
  switch (action) {
    case 'session.interrupt':
      if (!control.interruptV2) return fail();
      await control.interruptV2(key);
      return { state: 'accepted' };
    case 'session.update': {
      if (!control.applyIntegrationUpdate) return fail();
      const { state } = await control.applyIntegrationUpdate({
        commandId,
        sessionGeneration: token.parse(p.generation),
      });
      return { state };
    }
    case 'session.permission':
      requireTarget(a);
      if (!control.respondPermissionV2 || id === 'Assistant') return fail();
      await control.respondPermissionV2({
        commandId,
        sessionGeneration: token.parse(p.generation),
        permissionId: token.parse(p.permissionId),
        optionId: token.parse(p.optionId),
      });
      return { state: 'accepted' };
    default:
      return fail();
  }
}
