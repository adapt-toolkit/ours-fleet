import { profileHarnesses } from '../harness/subscription-profiles.js';
import { z } from 'zod';
import { type Admission, type Outcome } from '../application/owner-operations.js';
import { FleetError } from '../application/errors.js';
import { digest } from '../assistant-chat/store.js';
import { mentions } from '../application/owner-source.js';
import { WATCHDOG_DEFAULT_INTERVAL_MS } from '../watchdog/config.js';
import { requireBoundOwner } from './owner-agents.js';
import { requireChoice, requireTarget } from './owner-consent.js';
import type { WebServices } from './server.js';
import { SessionCatalog, pinSelection } from '../application/session-catalog.js';
import type { DraftNode } from './topology-draft-store.js';
import type { ConfigPreviewResult } from './fleet-config-service.js';

// Adapter check names and details can contain private text. Only expose known categories.
const checkCategories = new Set([
  'install', 'service', 'service definitions', 'node', 'cloudflared', 'config', 'roles', 'yaml',
  'brain catalog', 'daemon recovery', 'cowork', 'rooms', 'template', 'ours daemon', 'linger',
  'user bus', 'permissions', 'unattended floor', 'managed CLI setup', 'auth proxy secrets',
  'auth proxy', 'isolation', 'hermes runtime', 'acp', 'codex native', 'codex ACP runtime',
  'codex-app-server', 'codex', 'claude', 'hermes',
]);
function checkSummary({ preflight, blockedBy = [] }: ConfigPreviewResult) {
  const warnings = new Set<string>();
  for (const check of preflight.checks) {
    if (check.ok || blockedBy.some(reason => reason === check.name)) continue;
    const category = check.name.split(':', 1)[0]!;
    warnings.add(checkCategories.has(category) ? category : 'other');
  }
  return {
    preflight: preflight.ok,
    canSave: !blockedBy.length,
    ...(blockedBy.length ? { reason: blockedBy[0] } : {}),
    warnings: [...warnings],
  };
}

const token = z.string().trim().min(1).max(256);
const done = { state: 'succeeded' };
const stale = (): never => {
  throw new FleetError('stale_state', 'Check the latest revision');
};
const deny = (): never => {
  throw new FleetError('forbidden', 'Explicit authority required');
};
const unavailable = (): never => {
  throw new FleetError('capability_unavailable', 'Feature unavailable');
};
const safeTasks = z.object({
  team_limit: z.int().positive().optional(),
  default_room_template: token.optional(),
});
const permissions = z.strictObject({
  approval: z.enum(['allow', 'ask', 'deny', 'auto']),
  filesystem: z.enum(['read-only', 'workspace', 'unrestricted']),
});
const agentSettings = z.strictObject({
  coordinator: token.optional(),
  permissions: permissions.optional(),
});
const edit = z.strictObject({
  revision: token,
  changes: z.record(z.string(), z.unknown()),
  confirmation: token.optional(),
  previewHash: token.optional(),
});

// Apply changes to the current document on the server. No manifest, prompt,
// environment, secret, configuration pathname or raw diff crosses the bridge.
async function configuration(s: WebServices, a: Admission, changed: () => void): Promise<Outcome> {
  const { action, target, params } = a.input;
  const service = s.configuration ?? unavailable();
  const current = service.read(true);
  const model = structuredClone(current.model);
  const { revision } = current;
  if (action === 'config.get')
    return {
      ...done,
      revision,
      tasks: safeTasks.parse(model.manifest.tasks ?? {}),
      agents: Object.keys(model.agents),
      roles: Object.keys(model.roles ?? {}),
      brains: Object.keys(model.brains ?? {}),
      agentTemplates: Object.keys(model.agent_templates),
      templateRoles: Object.fromEntries(
        Object.entries(model.agent_templates).flatMap(([name, template]) => {
          const ref = (template.role as { ref?: unknown } | undefined)?.ref;
          return typeof ref === 'string' && Object.hasOwn(model.roles ?? {}, ref)
            ? [[name, ref]]
            : [];
        }),
      ),
      roomTemplates: Object.keys(model.room_templates ?? {}),
    };
  const p = edit.parse(params);
  if (p.revision !== revision) stale();
  const saving = action === 'config.save';
  if (saving) requireTarget(a);
  if (!Object.keys(p.changes).length) deny();
  if (target === 'tasks') {
    const changes = safeTasks.strict().parse(p.changes);
    if (saving) for (const value of Object.values(changes)) requireChoice(a, String(value));
    model.manifest.tasks = { ...(model.manifest.tasks ?? {}), ...changes };
  } else {
    if (!Object.hasOwn(model.agents, target)) return unavailable();
    const changes = agentSettings.parse(p.changes);
    if (saving && changes.coordinator) requireChoice(a, changes.coordinator);
    if (changes.permissions) {
      if (target === 'Assistant') deny();
      if (saving) requireChoice(a, changes.permissions.approval, changes.permissions.filesystem);
    }
    Object.assign(model.agents[target]!, changes);
  }
  const preview = await service.preview(revision, model);
  const previewHash = digest([target, revision, p.changes, preview.impact]);
  if (!saving)
    return {
      ...done,
      previewHash,
      revision,
      valid: preview.valid,
      ...checkSummary(preview),
      restart: preview.impact.required,
      roles: preview.impact.roles,
    };
  if (p.previewHash !== previewHash) return stale();
  const result = await service.write(revision, model, () => requireBoundOwner(a));
  changed();
  s.events?.publish('configuration.changed', { revision: result.newRevision });
  return { ...done, revision: result.newRevision, preflight: result.preflight.ok };
}

const nodeId = z.string().regex(/^(agent|watchdog|loop):[A-Za-z0-9_-]{1,64}$/);
const field = z.enum([
  'mission',
  'bio',
  'persona',
  'coordinator',
  'prompt',
  'interval',
  'initial_delay',
  'jitter',
  'enabled',
  'harness',
  'session',
  'model',
]);
const sketch = z.strictObject({
  revision: token,
  position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  fields: z
    .partialRecord(field, z.union([z.string().max(16384), z.boolean(), z.number()]))
    .optional(),
  edges: z
    .array(z.strictObject({ kind: z.enum(['targets', 'watches', 'oversees']), to: nodeId }))
    .max(500)
    .optional(),
});
// Read the actual normalized mapping, including implicit targets and defaults.
function scheduleEffect(node: DraftNode, model: import('./fleet-config-service.js').EditableFleetModel) {
  if (node.kind === 'agent') return;
  const watchdog = node.kind === 'watchdog';
  const section = z.record(z.string(), z.unknown()).parse(model.manifest[watchdog ? 'watchdogs' : 'loops']);
  const spec = z.record(z.string(), z.unknown()).parse(section[node.id.split(':')[1]!]);
  const allIncludingFuture = watchdog && spec.watch === undefined;
  const agents = allIncludingFuture ? Object.keys(model.agents).sort()
    : z.array(token).parse(watchdog ? spec.watch : spec.roles);
  const instruction = z.string().optional().parse(spec.prompt) ?? null;
  return {
    allIncludingFuture, agents, instruction, hasInstruction: instruction !== null,
    interval: token.parse(spec.interval ?? (watchdog ? String(WATCHDOG_DEFAULT_INTERVAL_MS / 60000) + 'm' : undefined)),
    enabled: spec.enabled !== false,
    coordinator: token.optional().parse(spec.coordinator),
    initialDelay: token.optional().parse(spec.initial_delay),
    jitter: token.optional().parse(spec.jitter),
  };
}
function requireSchedule(a: Admission, value: NonNullable<ReturnType<typeof scheduleEffect>>) {
  requireChoice(a, value.interval);
  if (value.allIncludingFuture) {
    if (!['all current and future agents','все текущие и будущие агенты','всех текущих и будущих агентов'].some(t => mentions(a.words,t))) deny();
  } else requireChoice(a, ...value.agents);
  for (const extra of [value.coordinator, value.initialDelay, value.jitter]) if (extra) requireChoice(a, extra);
  if (!value.enabled && !['disabled','отключён','выключен'].some(t => mentions(a.words,t))) deny();
  if (value.instruction !== null && !a.words.includes(digest(['instruction', value.instruction]))) deny();
}
function agentEffect(node: DraftNode, model: import('./fleet-config-service.js').EditableFleetModel) {
  if (node.kind !== 'agent') return;
  const text = z.string().optional();
  const entry = z.object({
    role: z.object({inline: z.object({mission: text, bio: text, persona: text})}),
    brain: z.object({inline: z.object({harness: text, model: text, session: text})}),
    coordinator: text,
  }).parse(model.agents[node.id.slice('agent:'.length)]);
  return {...entry.role.inline, ...entry.brain.inline, coordinator: entry.coordinator};
}
const promotion = z.strictObject({
  configRevision: token,
  draftRevision: token,
  confirmation: token.optional(),
  previewHash: token.optional(),
});
export async function management(
  s: WebServices,
  a: Admission,
  changed: () => void,
): Promise<Outcome> {
  const { action, target, params } = a.input;
  if (action.startsWith('config.')) return configuration(s, a, changed);
  const drafts = s.topologyDrafts ?? unavailable();
  const current = drafts.read();
  if (current.problem) return stale();
  if (action === 'topology.get') {
    const { nodes, edges } = await (s.topology ?? unavailable())();
    if (drafts.read().revision !== current.revision) return stale();
    return {
      ...done,
      configRevision: s.configuration?.read().revision,
      revision: current.revision,
      writable: current.writable,
      positions: current.draft.positions,
      nodes: nodes.map(({ id, kind, origin, valid, complete }) => ({
        id,
        kind,
        origin,
        valid,
        complete,
      })),
      edges: edges.map(({ kind, from, to }) => ({ kind, from, to })),
    };
  }
  nodeId.parse(target);
  if (!current.writable) return deny();
  if (action === 'topology.draft') {
    const p = sketch.parse(params);
    if (p.revision !== current.revision) return stale();
    if (!p.position && !p.fields && !p.edges) return deny();
    const draft = structuredClone(current.draft);
    if (p.position) draft.positions[target] = p.position;
    if (p.fields || p.edges) {
      const kind = target.split(':')[0] as DraftNode['kind'];
      let row = draft.drafts.nodes.find((n) => n.id === target);
      if (!row) {
        row = { id: target, kind, fields: {} };
        draft.drafts.nodes.push(row);
      }
      if (p.fields) Object.assign(row.fields, p.fields);
      if (p.edges)
        draft.drafts.edges = [
          ...draft.drafts.edges.filter((edge) => edge.from !== target),
          ...p.edges.map((e) => ({ ...e, from: target })),
        ];
    }
    const result = await drafts.write(p.revision, draft);
    changed();
    s.events?.publish('topology.draft.changed', { revision: result.revision });
    return { ...done, revision: result.revision };
  }
  const service = s.topologyPromote ?? unavailable();
  const { configRevision, draftRevision, previewHash } = promotion.parse(params);
  const entry = current.draft.drafts.nodes.find((n) => n.id === target);
  const selection = pinSelection(entry && entry.kind !== 'loop' && typeof entry.fields.harness === 'string'
    ? [entry.fields.harness] : []);
  let verified: (() => void) | undefined;
  const fence = () => {
    selection.assertSelected();
    verified?.();
    const observed = drafts.read();
    if (observed.problem || observed.revision !== draftRevision) stale();
  };
  fence();
  const input = { ids: [target], configRevision, draftRevision };
  const preview = await service.preview(input);
  fence();
  const signature = digest([input, preview.normalizedModel, preview.impact, selection.revision]);
  if (
    !entry ||
    entry.id === 'agent:Assistant' ||
    entry.fields.cwd !== undefined ||
    entry.fields.identity !== undefined
  )
    return deny();
  const schedule = scheduleEffect(entry, preview.normalizedModel);
  if (action === 'topology.preview')
    return {
      ...done,
      previewHash: signature,
      valid: preview.valid,
      ...checkSummary(preview),
      restart: preview.impact.required,
      affected: [...new Set([...preview.impact.roles, ...(schedule?.agents ?? [])])],
      schedule,
      agent: agentEffect(entry, preview.normalizedModel),
      links: current.draft.drafts.edges.filter((e) => e.from === target).map((e) => e.to),
    };
  if (action !== 'topology.promote' || previewHash !== signature)
    return stale();
  requireTarget(a);
  if (schedule) requireSchedule(a, schedule);
  if (entry.kind !== 'loop') {
    const harness = z.enum(profileHarnesses).parse(entry.fields.harness);
    const model = token.parse(entry.fields.model);
    const session = token.optional().parse(entry.fields.session);
    requireChoice(a, harness, model);
    const choice = await new SessionCatalog(s).verify({ harness, model, session }, true, fence);
    verified = choice.assertSelected;
  }
  fence();
  const result = await service.promote(input, () => {
    fence();
    requireBoundOwner(a);
  });
  changed();
  s.events?.publish('configuration.changed', { revision: result.newRevision });
  s.events?.publish('topology.draft.changed', { revision: result.draftRevision });
  return { ...done, revision: result.newRevision, preflight: result.preflight.ok, pending: !result.draftsCleared };
}
