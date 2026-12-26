import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import type { Admission, Outcome } from '../application/owner-operations.js';
import { harnessCapabilities } from '../application/harness-capabilities.js';
import { chatConfig, privateTranscriptBlocked } from '../assistant-chat/binding.js';
import type { CreateRoleSessionRequest } from '../application/role-creation-service.js';
import { ROLE_NAME_RE } from '../config.js';
import { brainChecks } from './owner-shared.js';
import { restartAgent, saveAgentSettings, verify, view } from './assistant-settings.js';
import { requireChoice, requireTarget, matchRole } from './owner-consent.js';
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
    const current = chatConfig();
    if (!current || current.scope !== a.scope || current.cid !== a.cid) forbid();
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
        token.optional().parse(p.name),
      );
      return done;
    case 'session.resume': {
      const result =
        z.enum(['claude', 'codex']).parse(p.harness) === 'claude'
          ? await s.nativeClaude!.resume.start(id, key, p.text)
          : await s.nativeCodex!.resume.start(id, key);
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
      if ('ref' in request.brain) requireChoice(a, request.brain.ref);
      else requireChoice(a, model, effort);
      if (risks.elevated || risks.identity !== 'missing') requireTarget(a);
      if (risks.identity !== 'missing') requireChoice(a, 'reuse');
      if (risks.elevated) {
        if (permissions.approval === 'allow') requireChoice(a, 'allow');
        if (permissions.filesystem === 'unrestricted') requireChoice(a, 'unrestricted');
      }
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
      requireTarget(
        matchRole(
          a,
          (await s.query.list(true)).map((r) => r.role.id),
        ),
      );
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
      requireChoice(a, choice.model, choice.effort);
      const current = await view(s, id);
      if (current.saved.harness !== choice.harness)
        requireChoice(a, choice.harness === 'claude-code' ? 'claude' : choice.harness);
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
      if (operation === 'stop') {
        const native = await s.nativeLifecycle?.stop(id, key);
        if (native) return { state: native.state, roleId: id, actionId: key };
      }
      if (
        operation === 'start' &&
        (await s.query.list(true)).some((x) => x.role.id === id && x.role.nativeParticipation)
      )
        invalid();
      const receipt = await s.commands.execute({
        roleId: id,
        action: operation,
        actionId: key,
        confirmation: id,
        guard,
      });
      return { state: receipt.state, roleId: id, actionId: receipt.actionId };
    }
    case 'session.hide': {
      if (id === 'Assistant') forbid();
      const hidden = await s.sessionRemoval!.removeRole(id, key);
      if (!hidden) return fail();
      return { ...done, roleId: id };
    }
  }
  const control = await s.session(id);
  switch (action) {
    case 'live.settings':
    case 'live.change': {
      const change =
        action === 'live.change'
          ? z
              .object({
                kind: z.enum(['model', 'effort']),
                value: token,
                generation: token,
                revision: token,
              })
              .strict()
              .parse(p)
          : undefined;
      if (change) requireChoice(a, change.value);
      if (!control.configureModel) return fail();
      const settings = await control.configureModel(change, {
        codexModels: s.codexModels,
        claudeModels: s.claudeModels,
      });
      if (settings.error) return { state: 'rejected', code: settings.error };
      return { ...done, ...settings };
    }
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
    case 'session.native': {
      if (!control.changeNativeSettings) return fail();
      const field = z.enum(['model', 'effort', 'approvals', 'sandbox', 'profile']).parse(p.field);
      const value = token.parse(p.value);
      requireChoice(a, value);
      if (field === 'approvals' || field === 'sandbox') {
        requireTarget(a);
        if (id === 'Assistant') forbid();
      }
      const { state } = await control.changeNativeSettings({
        commandId,
        sessionGeneration: token.parse(p.generation),
        [field]: value,
      });
      return { state };
    }
    case 'session.command': {
      if (!control.runNativeCommand || privateTranscriptBlocked(id)) return fail();
      const command = token.parse(p.command);
      requireChoice(a, command);
      const { state } = await control.runNativeCommand({
        commandId,
        sessionGeneration: token.parse(p.generation),
        command,
        args: z.string().max(4096).optional().parse(p.args),
      });
      return { state };
    }
    default:
      return fail();
  }
}
