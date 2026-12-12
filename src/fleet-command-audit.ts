import { erasedArg, redactErasedContent, writePrivacyFilteredLedger } from './erased-resources.js';
import { existsSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { replaceFileAtomically } from './atomic-file.js';
import { isSensitiveConfigKey } from './sensitive-config.js';
import { mandatoryConfigurationFits, type AgentLaunchConfiguration } from './lifecycle-summary.js';
import {
  MARKDOWN_MAX_BYTES, MARKDOWN_MAX_CODE_POINTS, markdownCode, markdownProse,
} from './rooms-tasks/markdown.js';
import type { SessionBackendId } from './config.js';

export type FleetCommandDecision = 'allow' | 'deny' | 'unsupported';
export type FleetCommandOutcomeClass =
  | 'success' | 'validation' | 'denied' | 'runtime' | 'timeout' | 'proxy' | 'delivery';

const SESSION_BACKENDS = new Set<SessionBackendId>(['acp', 'codex-app-server']);

export class FleetCliExit extends Error {
  constructor(readonly exitCode: number, readonly outcomeClass: FleetCommandOutcomeClass = 'runtime',
    readonly effect: 'not_started' | 'completed' | 'unknown' = 'unknown') {
    super(`fleet CLI exited ${exitCode}`);
  }
}

export type FleetAuditPresentation =
  | { kind: 'agent_started'; eventId: string; id: string; name: string; lifetime: 'permanent' | 'temporary'; brain: string;
      role: string; harness: string; session: SessionBackendId; model?: string; permissions?: string;
      parent: string; actionId: string; inherited: string[];
      configuration?: AgentLaunchConfiguration }
  | { kind: 'task'; operation: 'create' | 'start' | 'work' | 'block' | 'unblock' | 'review'
      | 'done' | 'cancel' | 'finish' | 'delete' | 'settling'; eventId: string; id: string; title?: string; previousState?: string;
      newState: string; template?: string; roomId?: string;
      roomName?: string; reason?: string; revision?: string; list?: string;
      agents: Array<{ name: string; brain?: string; role: string; permissions?: string;
        configuration?: AgentLaunchConfiguration }> }
  | { kind: 'room'; operation: 'create' | 'activate' | 'close' | 'delete';
      eventId: string; id: string; previousState?: string; newState: string;
      revision?: string; name?: string; template?: string; taskId?: string;
      anonymous?: boolean; memberCount?: number; ownerAttached?: boolean;
      participants: Array<{ name: string; id?: string; brain?: string; role: string; permissions?: string;
        configuration?: AgentLaunchConfiguration }> }
  | { kind: 'lifecycle_failure'; eventId: string; resource: 'Agent' | 'Task' | 'Room'; id: string; label?: string; state: string;
      category: 'provision_failed' | 'provision_pending' | 'readiness_failed' | 'settlement_failed' | 'settlement_pending'
        | 'cleanup_failed' | 'cleanup_pending' };

/** Commands are Owner-silent unless they record one of these semantic lifecycle kinds. */
export const FLEET_LIFECYCLE_EVENT_KINDS = Object.freeze([
  'agent_started', 'task', 'room', 'lifecycle_failure',
] as const);

/** Stable semantic dedupe basis: resource kind + stable resource ID + transition/action ID. */
export function lifecycleEventDigestBasis(value: FleetAuditPresentation): string {
  const resourceKind = value.kind === 'lifecycle_failure' ? value.resource : value.kind;
  return `${resourceKind}\0${value.id}\0${value.eventId}`;
}

let verifiedCaller: { caller: string; stateDir: string } | undefined;
/** The managed agent the supervisor authenticated for this CLI process (fleet_audit_begin) and its state directory. */
export function setVerifiedFleetCaller(caller: string, stateDir: string): void { verifiedCaller = { caller, stateDir }; }
export function verifiedFleetCaller(): { caller: string; stateDir: string } | undefined { return verifiedCaller; }

let collection: { resourceIds: Record<string, string>; presentations: FleetAuditPresentation[];
  failure?: { class: FleetCommandOutcomeClass; effect: 'not_started' | 'completed' | 'unknown' } } | undefined;
export function beginFleetAuditCollection(): void { collection = { resourceIds: {}, presentations: [] }; }
let lifecycleCheckpoint: ((presentations: FleetAuditPresentation[]) => Promise<void>) | undefined;
export function setFleetAuditLifecycleCheckpoint(
  checkpoint: ((presentations: FleetAuditPresentation[]) => Promise<void>) | undefined,
): void { lifecycleCheckpoint = checkpoint; }
/**
 * Deliver already-recorded lifecycle events while a managed command is still
 * running. On a failed checkpoint the events remain in the final audit batch,
 * so a temporary Owner-channel outage loses timing, never the notice itself.
 */
export async function checkpointFleetAuditPresentations(): Promise<void> {
  if (!collection || !lifecycleCheckpoint || !collection.presentations.length) return;
  const pending = collection.presentations.splice(0);
  try { await lifecycleCheckpoint(structuredClone(pending)); }
  catch { collection.presentations.unshift(...pending); }
}
export function recordFleetAuditResource(kind: 'agent' | 'task' | 'room', id: string | undefined): void {
  if (id && collection) collection.resourceIds[kind] = id;
}
type FleetAuditPresentationInput = FleetAuditPresentation extends infer T
  ? T extends FleetAuditPresentation ? Omit<T, 'eventId'> & { eventId?: string } : never : never;

const PRESENTATION_LABEL_MAX_CODE_POINTS = 160;
const PRESENTATION_LABEL_MAX_BYTES = 640;
const PRESENTATION_LABEL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/gu;
const PRESENTATION_LABEL_SPOOFING = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;

/** Immutable, single-line human label captured before mutable Task/Room state can disappear. */
export function fleetPresentationLabel(value: unknown): string | undefined {
  const normalized = String(value ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(PRESENTATION_LABEL_SPOOFING, '�')
    .replace(PRESENTATION_LABEL_CONTROLS, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!normalized) return undefined;
  if (Array.from(normalized).length <= PRESENTATION_LABEL_MAX_CODE_POINTS
      && Buffer.byteLength(normalized, 'utf8') <= PRESENTATION_LABEL_MAX_BYTES) return normalized;
  let bounded = '';
  for (const point of normalized) {
    const candidate = `${bounded}${point}…`;
    if (Array.from(candidate).length > PRESENTATION_LABEL_MAX_CODE_POINTS
        || Buffer.byteLength(candidate, 'utf8') > PRESENTATION_LABEL_MAX_BYTES) break;
    bounded += point;
  }
  return `${bounded.replace(/\s+$/u, '')}…`;
}

export function recordFleetAuditPresentation(value: FleetAuditPresentationInput): void {
  if (collection && (FLEET_LIFECYCLE_EVENT_KINDS as readonly string[]).includes(value.kind)) {
    const basis = value.eventId ?? (value.kind === 'agent_started' ? value.actionId
      : value.kind === 'task' || value.kind === 'room'
        ? `${value.operation}:${value.revision ?? `${value.previousState ?? 'none'}:${value.newState}`}`
        : `${value.category}:${value.state}`);
    const labels = value.kind === 'task'
      ? { title: fleetPresentationLabel(value.title), roomName: fleetPresentationLabel(value.roomName),
        reason: fleetPresentationLabel(value.reason) }
      : value.kind === 'room'
        ? { name: fleetPresentationLabel(value.name) }
        : value.kind === 'lifecycle_failure'
          ? { label: fleetPresentationLabel(value.label) }
          : {};
    const presentation = redactErasedContent(structuredClone({ ...value, ...labels, eventId: basis })) as FleetAuditPresentation;
    const digest = lifecycleEventDigestBasis(presentation);
    if (!collection.presentations.some(existing => lifecycleEventDigestBasis(existing) === digest))
      collection.presentations.push(presentation);
    if (value.kind === 'task') collection.resourceIds.task = value.id;
    if (value.kind === 'room') collection.resourceIds.room = value.id;
    if (value.kind === 'agent_started') collection.resourceIds.agent = value.id;
  }
}
export function recordFleetAuditFailure(
  failure: { class: FleetCommandOutcomeClass; effect: 'not_started' | 'completed' | 'unknown' },
): void { if (collection) collection.failure = failure; }
export function consumeFleetAuditCollection(): { resourceIds?: Record<string, string>;
  presentations?: FleetAuditPresentation[]; failure?: { class: FleetCommandOutcomeClass;
    effect: 'not_started' | 'completed' | 'unknown' } } {
  const current = collection; collection = undefined;
  return {
    ...(current && Object.keys(current.resourceIds).length ? { resourceIds: current.resourceIds } : {}),
    ...(current?.presentations.length ? { presentations: current.presentations } : {}),
    ...(current?.failure ? { failure: current.failure } : {}),
  };
}

export interface FleetCommandClassification {
  command: string;
  route: string;
  decision: FleetCommandDecision;
}

export interface FleetAuditAttempt {
  erased?: boolean;
  version: 1;
  correlationId: string;
  requestId: string;
  caller: string;
  invokedAt: string;
  classification: FleetCommandClassification;
  argv: string[];
  invocation: 'sending' | 'delivered' | 'uncertain';
  outcome?: {
    completedAt: string;
    class: FleetCommandOutcomeClass;
    exitCode?: number;
    effect: 'not_started' | 'completed' | 'unknown';
    delivery: 'sending' | 'delivered' | 'uncertain';
    resourceIds?: Record<string, string>;
    presentations?: FleetAuditPresentation[];
  };
}

const SAFE_READ = new Set(['docs', 'version', 'config', 'ls', 'peek', 'logs', 'status', 'doctor']);
const AGENT_SURFACES: Record<string, ReadonlySet<string>> = {
  spawn: new Set(['<none>']),
  ours: new Set(['tools', 'call']),
  template: new Set(['list', 'show', 'validate']),
  task: new Set(['create', 'list', 'lists', 'list-create', 'list-rename', 'list-delete', 'move',
    'show', 'start', 'block', 'unblock', 'review', 'done', 'cancel', 'delete', 'work', 'finish',
    'progress', 'review-package']),
  room: new Set(['create', 'list', 'show', 'open', 'members', 'delete', 'close']),
};
export const fleetProxyCommandInventory = Object.freeze(Object.fromEntries(
  Object.entries(AGENT_SURFACES).map(([surface, commands]) => [surface, [...commands]])));
const DENIED = new Set([
  'up', 'down', 'restart', 'force-restart', 'attach', 'send', 'loops', 'owner-channel',
  'watchdog-run', 'watchdog-report', 'rm', 'init', 'migrate-agent-templates', 'migrate-role-defaults', 'migrate-assistant', 'web',
]);
export const fleetProxyTopLevelInventory = Object.freeze({
  safeRead: [...SAFE_READ], agent: Object.keys(AGENT_SURFACES), public: [
    'up', 'down', 'restart', 'force-restart', 'attach', 'send', 'loops', 'owner-channel',
    'watchdog-run', 'watchdog-report', 'rm', 'init', 'web',
  ], denied: [...DENIED],
  hidden: ['_run', '_run-temp', '_run-temp-worker', '_run-watchdog', '_run-watchdogs'], aliases: ['man'],
});

// `--managed-configuration <file>` is the pinned managed entry form (src/managed-cli.ts).
const globalValueOptions = new Set(['-c', '--configuration', '--managed-configuration']);

/** Classify before Commander parsing. Unknown and internal paths fail closed. */
export function classifyFleetArgv(argv: readonly string[]): FleetCommandClassification {
  let command = '';
  let commandIndex = -1;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') { command = argv[index + 1] ?? ''; commandIndex = index + 1; break; }
    if (globalValueOptions.has(arg)) { index++; continue; }
    if (arg.startsWith('--configuration=') || arg.startsWith('-c=')) continue;
    if (arg.startsWith('-c') && arg.length > 2) continue;
    if (arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V')
      return { command: arg, route: 'supervisor-proxy/read-only', decision: 'allow' };
    if (!arg.startsWith('-')) { command = arg; commandIndex = index; break; }
  }
  if (!command)
    return { command: '<none>', route: 'supervisor-proxy/unsupported', decision: 'unsupported' };
  if (command.startsWith('_'))
    return { command, route: 'supervisor-proxy/internal', decision: 'deny' };
  if (SAFE_READ.has(command) || command === 'man')
    return { command, route: 'supervisor-proxy/read-only', decision: 'allow' };
  if (AGENT_SURFACES[command]) {
    const sub = argv[commandIndex + 1] ?? '<none>';
    if (sub === '--help' || sub === '-h')
      return { command: `${command} ${sub}`, route: 'supervisor-proxy/read-only', decision: 'allow' };
    if (sub.startsWith('_'))
      return { command: `${command} ${sub}`, route: 'supervisor-proxy/internal', decision: 'deny' };
    if (command !== 'spawn' && !AGENT_SURFACES[command]!.has(sub))
      return { command: `${command} ${sub}`, route: `supervisor-proxy/${command}`, decision: 'allow' };
    return { command: sub.startsWith('-') ? command : `${command} ${sub}`,
      route: `supervisor-proxy/${command}`, decision: 'allow' };
  }
  // The proxy is attribution and routing, not a product permission boundary.
  // Commander validates every public command. Hidden process entry points above
  // remain guarded because recursively invoking them breaks the supervisor protocol.
  return { command, route: 'supervisor-proxy/public', decision: 'allow' };
}

const marker = (value: string): string => value === '' ? '[REDACTED:empty]' : '[REDACTED:value]';
/**
 * The pinned configuration of a managed entry (src/managed-cli.ts) is recorded
 * as a fingerprint, not as its path: diagnostics must tell which configuration a
 * row ran under without the ledger holding the path itself.
 */
export const managedPinMarker = (configuration: string): string =>
  `[PIN:${createHash('sha256').update(configuration).digest('hex').slice(0, 16)}]`;
const sensitiveValueFlags = new Set([
  '--identity', '--invite', '--token', '--api-token', '--password', '--password-file',
  '--env', '--brief', '--brief-file', '--bio-file', '--persona-file', '--isolation-file', '--loops-file',
  '--configuration', '-c', '--managed-configuration', '--public-invite', '--public-invite-file', '--invite-file',
  '--args-file', '--summary-file', '--text', '--message', '--summary', '--reason', '--goal', '--cwd',
  '--identity-cid', '--owner-cid', '--contact-cid', '--codex-config', '--add-dir',
  '--text-file', '--markdown', '--markdown-file', '--attach',
]);

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    let changed = false;
    if (url.username || url.password) { url.username = 'REDACTED'; url.password = 'REDACTED'; changed = true; }
    for (const key of [...url.searchParams.keys()])
      if (isSensitiveConfigKey(key)) { url.searchParams.set(key, marker(url.searchParams.get(key) ?? '')); changed = true; }
    return changed ? url.toString() : value;
  } catch { return value; }
}

function redactInline(value: string): string {
  if (!value.startsWith('inline:')) return redactUrl(value);
  const source = value.slice('inline:'.length);
  try {
    const parsed = JSON.parse(source) as unknown;
    const walk = (node: unknown, key?: string): unknown => {
      if (key && isSensitiveConfigKey(key)) return typeof node === 'string' ? marker(node) : '[REDACTED:value]';
      if (Array.isArray(node)) return node.map(child => walk(child));
      if (node && typeof node === 'object') return Object.fromEntries(
        Object.entries(node as Record<string, unknown>).map(([childKey, child]) =>
          [childKey, walk(child, childKey)]));
      return typeof node === 'string' ? redactUrl(node) : node;
    };
    return `inline:${JSON.stringify(walk(parsed))}`;
  } catch { return 'inline:[REDACTED:invalid-definition]'; }
}

/** Faithful ordered argv with deterministic structural redaction. */
export function redactFleetArgv(argv: readonly string[]): string[] {
  const result = [...argv];
  for (let index = 0; index < result.length; index++) {
    const arg = result[index]!;
    if (arg.startsWith('-c=') || (arg.startsWith('-c') && arg.length > 2 && !arg.startsWith('--')) ) {
      const prefix = arg.startsWith('-c=') ? '-c=' : '-c';
      result[index] = `${prefix}${marker(arg.slice(prefix.length))}`; continue;
    }
    const equal = /^(--[^=]+)=(.*)$/su.exec(arg);
    if (equal && sensitiveValueFlags.has(equal[1]!)) { result[index] = `${equal[1]}=${marker(equal[2]!)}`; continue; }
    if (index === 0 && arg === '--managed-configuration' && result.length > 1) {
      result[1] = managedPinMarker(result[1]!); index++; continue;
    }
    if (sensitiveValueFlags.has(arg) && index + 1 < result.length) {
      result[index + 1] = marker(result[index + 1]!); index++; continue;
    }
    result[index] = redactInline(arg);
  }
  // `send <role> <text...>` has positional content. Locate it using the same
  // global-option scan as classification, never absolute argv offsets.
  let commandIndex = -1;
  for (let index = 0; index < result.length; index++) {
    const arg = result[index]!;
    if (globalValueOptions.has(arg)) { index++; continue; }
    if (arg.startsWith('--configuration=') || arg.startsWith('-c=') || (arg.startsWith('-c') && arg.length > 2)) continue;
    if (!arg.startsWith('-')) { commandIndex = index; break; }
  }
  if (result[commandIndex] === 'send')
    for (let index = commandIndex + 2; index < result.length; index++) result[index] = marker(result[index]!);
  return result;
}

interface AuditFile { version: 1; attempts: FleetAuditAttempt[] }

/** Durable write-once attempt ledger; contains redacted argv only. */
export class FleetCommandAuditStore {
  private attempts: FleetAuditAttempt[] = [];
  constructor(private readonly path: string, private readonly deps: {
    now(): Date; uuid(): string;
  } = { now: () => new Date(), uuid: () => randomUUID() }) {
    if (!existsSync(path)) return;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as AuditFile;
    if (parsed.version !== 1 || !Array.isArray(parsed.attempts)) throw new Error('invalid fleet command audit ledger');
    this.attempts = parsed.attempts;
    let recovered = false;
    for (const attempt of this.attempts) {
      if (attempt.invocation === 'sending') { attempt.invocation = 'uncertain'; recovered = true; }
      if (attempt.outcome?.delivery === 'sending') { attempt.outcome.delivery = 'uncertain'; recovered = true; }
    }
    if (recovered) this.persist();
  }
  list(): readonly FleetAuditAttempt[] { return redactErasedContent(this.attempts).map(item => structuredClone(item)); }
  begin(requestId: string, caller: string, argv: readonly string[]): FleetAuditAttempt {
    this.attempts = redactErasedContent(this.attempts);
    const existing = this.attempts.find(item => item.caller === caller && item.requestId === requestId);
    if (existing) {
      if (JSON.stringify(existing.argv) !== JSON.stringify(existing.erased ? redactFleetArgv(argv).map(erasedArg) : redactFleetArgv(argv)))
        throw new Error('fleet command request ID was reused with different argv');
      return structuredClone(existing);
    }
    const attempt: FleetAuditAttempt = { version: 1, correlationId: this.deps.uuid(), requestId,
      caller, invokedAt: this.deps.now().toISOString(), classification: classifyFleetArgv(argv),
      argv: redactFleetArgv(argv), invocation: 'sending' };
    this.attempts.push(attempt); this.persist(); return structuredClone(attempt);
  }
  invocation(correlationId: string, caller: string, delivery: 'delivered' | 'uncertain'): FleetAuditAttempt {
    const attempt = this.owned(correlationId, caller);
    if (attempt.invocation !== 'sending' && attempt.invocation !== delivery)
      throw new Error('conflicting fleet command invocation delivery state');
    attempt.invocation = delivery; this.persist();
    return structuredClone(attempt);
  }
  finish(correlationId: string, caller: string, outcome: Omit<NonNullable<FleetAuditAttempt['outcome']>, 'completedAt' | 'delivery'>): FleetAuditAttempt {
    this.attempts = redactErasedContent(this.attempts);
    outcome = redactErasedContent({ outcome }).outcome;
    const attempt = this.owned(correlationId, caller);
    if (!attempt.outcome) attempt.outcome = { ...outcome, completedAt: this.deps.now().toISOString(), delivery: 'sending' };
    else {
      const prior = { class: attempt.outcome.class, effect: attempt.outcome.effect,
        ...(attempt.outcome.exitCode === undefined ? {} : { exitCode: attempt.outcome.exitCode }),
        ...(attempt.outcome.resourceIds ? { resourceIds: attempt.outcome.resourceIds } : {}),
        ...(attempt.outcome.presentations ? { presentations: attempt.outcome.presentations } : {}) };
      if (JSON.stringify(prior) !== JSON.stringify(outcome))
        throw new Error('conflicting fleet command outcome for existing correlation');
    }
    this.persist(); return structuredClone(attempt);
  }
  outcome(correlationId: string, caller: string, delivery: 'delivered' | 'uncertain'): FleetAuditAttempt {
    const attempt = this.owned(correlationId, caller);
    if (!attempt.outcome) throw new Error('fleet command audit outcome was not recorded');
    if (attempt.outcome.delivery !== 'sending' && attempt.outcome.delivery !== delivery)
      throw new Error('conflicting fleet command outcome delivery state');
    attempt.outcome.delivery = delivery; this.persist(); return structuredClone(attempt);
  }
  private owned(correlationId: string, caller: string): FleetAuditAttempt {
    const attempt = this.attempts.find(item => item.correlationId === correlationId);
    if (!attempt || attempt.caller !== caller) throw new Error('unknown or cross-role fleet command correlation');
    return attempt;
  }
  private persist(): void {
    this.attempts = redactErasedContent(this.attempts);
    writePrivacyFilteredLedger(this.path, { version: 1, attempts: this.attempts } satisfies AuditFile);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SAFE_RESOURCE_ID = /^[\p{L}\p{N}][\p{L}\p{N}._:@-]{0,159}$/u;
const OUTCOMES = new Set<FleetCommandOutcomeClass>(
  ['success', 'validation', 'denied', 'runtime', 'timeout', 'proxy', 'delivery']);
const EFFECTS = new Set(['not_started', 'completed', 'unknown']);
export function validateFleetAuditBegin(value: unknown): asserts value is { requestId: string; argv: string[] } {
  const input = value as { requestId?: unknown; argv?: unknown } | undefined;
  if (!input || Object.keys(input).some(key => !['requestId', 'argv'].includes(key))
      || typeof input.requestId !== 'string' || !UUID.test(input.requestId)
      || !Array.isArray(input.argv) || input.argv.length > 256
      || !input.argv.every(arg => typeof arg === 'string' && Buffer.byteLength(arg) <= 16_384)
      || Buffer.byteLength(JSON.stringify(input.argv)) > 48 * 1024)
    throw new Error('invalid fleet audit begin fields');
}
export function validateFleetAuditFinish(value: unknown): asserts value is {
  correlationId: string; class: FleetCommandOutcomeClass; exitCode?: number;
  effect: 'not_started' | 'completed' | 'unknown'; resourceIds?: Record<string, string>;
  presentations?: FleetAuditPresentation[];
} {
  const input = value as Record<string, unknown> | undefined;
  const allowed = ['correlationId', 'class', 'exitCode', 'effect', 'resourceIds', 'presentations'];
  const resources = input?.resourceIds;
  if (!input || Object.keys(input).some(key => !allowed.includes(key))
      || typeof input.correlationId !== 'string' || !UUID.test(input.correlationId)
      || !OUTCOMES.has(input.class as FleetCommandOutcomeClass) || !EFFECTS.has(String(input.effect))
      || (input.exitCode !== undefined && (!Number.isSafeInteger(input.exitCode) || Number(input.exitCode) < 0 || Number(input.exitCode) > 255))
      || (resources !== undefined && (!resources || typeof resources !== 'object' || Array.isArray(resources)
        || Object.entries(resources).some(([key, id]) => !['agent', 'task', 'room'].includes(key)
          || typeof id !== 'string' || !SAFE_RESOURCE_ID.test(id))))
      || (input.presentations !== undefined && (!Array.isArray(input.presentations)
        || input.presentations.length > 128 || !input.presentations.every(validPresentation))))
    throw new Error('invalid fleet audit finish fields');
}

const APPROVAL_MODES = new Set(['ask', 'auto', 'allow', 'deny']);
const FILESYSTEM_MODES = new Set(['read-only', 'workspace', 'unrestricted']);
const UNATTENDED_MODES = new Set(['deny', 'wait']);
const FLEET_PERMISSION_MODES = new Set(['ask', 'auto', 'allow']);
const PRESENTATION_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

/**
 * Exact-key validation of a current-version launch configuration. A partial
 * v1 configuration is rejected; a legacy presentation simply omits the field.
 */
function validConfiguration(value: unknown): value is AgentLaunchConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  const text = (v: unknown, max = 256) => typeof v === 'string' && v.length <= max
    && !PRESENTATION_TEXT.test(v);
  const exact = (record: Record<string, unknown>, keys: string[]) =>
    Object.keys(record).every(key => keys.includes(key));
  const record = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const origin = (v: unknown): boolean => {
    if (!record(v)) return false;
    if (v.kind === 'named') return exact(v, ['kind', 'ref']) && text(v.ref, 160);
    if (v.kind === 'inline') return exact(v, ['kind', 'fingerprint'])
      && (v.fingerprint === undefined || (typeof v.fingerprint === 'string' && /^[a-f0-9]{12}$/.test(v.fingerprint)));
    return v.kind === 'unknown' && exact(v, ['kind']);
  };
  const count = (v: unknown) => v === undefined
    || (Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 4_096);
  return exact(c, ['version', 'template', 'role', 'brain', 'harness', 'session', 'model',
    'effort', 'mission', 'approval', 'filesystem', 'unattended', 'permissionMode', 'monitor', 'isolation', 'loops'])
    && c.version === 1 && origin(c.role) && origin(c.brain)
    && text(c.harness, 64) && SESSION_BACKENDS.has(c.session as SessionBackendId)
    && (c.model === null || text(c.model, 160))
    && (c.template === undefined || text(c.template, 160))
    && (c.effort === undefined || text(c.effort, 32))
    // The builder caps the mission label at 80 code points; enforce the same
    // invariant here so the per-line budget proof holds for wire input too.
    && (c.mission === undefined || (text(c.mission) && Array.from(String(c.mission)).length <= 80))
    && APPROVAL_MODES.has(String(c.approval))
    && FILESYSTEM_MODES.has(String(c.filesystem))
    // Retired (D6): accepted only from records written before it was removed.
    && (c.unattended === undefined || UNATTENDED_MODES.has(String(c.unattended)))
    && record(c.permissionMode)
    && exact(c.permissionMode, ['fleetMode', 'nativeMode'])
    && FLEET_PERMISSION_MODES.has(String(c.permissionMode.fleetMode))
    && text(c.permissionMode.nativeMode, 160)
    && record(c.monitor) && exact(c.monitor, ['mode', 'interrupt'])
    && ['fleet', 'native'].includes(String(c.monitor.mode))
    && (typeof c.monitor.interrupt === 'boolean' || c.monitor.interrupt === 'after_tool')
    && (c.isolation === undefined || (record(c.isolation)
      && exact(c.isolation, ['requested', 'on_unavailable', 'network', 'read_mounts', 'write_mounts'])
      && ['auto', 'bubblewrap', 'podman', 'none'].includes(String(c.isolation.requested))
      && (c.isolation.on_unavailable === undefined || ['warn', 'strict'].includes(String(c.isolation.on_unavailable)))
      && (c.isolation.network === undefined || ['broker', 'deny', 'allow', 'allowlist'].includes(String(c.isolation.network)))
      && count(c.isolation.read_mounts) && count(c.isolation.write_mounts)))
    && (c.loops === undefined || (record(c.loops)
      && exact(c.loops, ['source', 'policy', 'entries'])
      && ['agent-template', 'cli', 'omitted'].includes(String(c.loops.source))
      && c.loops.policy === 'skip-if-busy'
      && Array.isArray(c.loops.entries) && c.loops.entries.length <= 64
      && c.loops.entries.every(entry => record(entry)
        && exact(entry, ['name', 'enabled', 'intervalMs', 'initialDelayMs', 'jitterMs', 'prompt'])
        && text(entry.name, 64) && typeof entry.enabled === 'boolean'
        && [entry.intervalMs, entry.initialDelayMs, entry.jitterMs].every(Number.isSafeInteger)
        && record(entry.prompt) && exact(entry.prompt, ['bytes', 'sha256'])
        && Number.isSafeInteger(entry.prompt.bytes) && Number(entry.prompt.bytes) >= 0
        && typeof entry.prompt.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.prompt.sha256))))
    // Escaping and code-fence growth can push a per-field-valid configuration
    // past the line budget; a v1 configuration whose complete mandatory
    // rendering cannot fit is invalid, never silently trimmed.
    && mandatoryConfigurationFits(c as unknown as AgentLaunchConfiguration);
}

function validPresentation(value: unknown): value is FleetAuditPresentation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const configured = (record: Record<string, unknown>) =>
    record.configuration === undefined || validConfiguration(record.configuration);
  const safe = (v: unknown) => typeof v === 'string' && SAFE_RESOURCE_ID.test(v);
  const text = (v: unknown) => typeof v === 'string' && v.length <= 256
    && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v);
  const presentationLabel = (v: unknown) => typeof v === 'string'
    && fleetPresentationLabel(v) === v;
  const exact = (record: Record<string, unknown>, keys: string[]) =>
    Object.keys(record).every(key => keys.includes(key));
  const transition = (allowed: Record<string, readonly string[]>) =>
    typeof p.operation === 'string' && typeof p.newState === 'string'
      && allowed[p.operation]?.includes(`${String(p.previousState ?? 'none')}→${p.newState}`);
  if (p.kind === 'agent_started') return exact(p, ['kind', 'eventId', 'id', 'name', 'lifetime', 'brain', 'role',
    'harness', 'session', 'model', 'permissions', 'parent', 'actionId', 'inherited', 'configuration'])
    && safe(p.eventId) && safe(p.id) && safe(p.name) && ['permanent', 'temporary'].includes(String(p.lifetime))
    && text(p.brain) && text(p.role) && safe(p.harness)
    && SESSION_BACKENDS.has(p.session as SessionBackendId) && safe(p.parent) && safe(p.actionId)
    && (p.model === undefined || text(p.model)) && (p.permissions === undefined || text(p.permissions))
    && Array.isArray(p.inherited) && p.inherited.every(text) && configured(p);
  if (p.kind === 'task') return exact(p, ['kind', 'operation', 'eventId', 'id', 'title', 'previousState',
    'newState', 'template', 'roomId', 'roomName', 'reason', 'revision', 'list', 'agents'])
    && ['create', 'start', 'work', 'block', 'unblock', 'review', 'done',
      'cancel', 'finish', 'delete', 'settling'].includes(String(p.operation)) && safe(p.eventId) && safe(p.id) && safe(p.newState)
    && transition({ create: ['none→backlog', 'none→provisioning', 'none→active'],
      start: ['backlog→provisioning'], work: ['provisioning→active'],
      block: ['backlog→backlog', 'provisioning→provisioning', 'active→active', 'review→review'],
      unblock: ['backlog→backlog', 'provisioning→provisioning', 'active→active', 'review→review'],
      review: ['active→review'], done: ['review→done'], finish: ['active→done', 'review→done'],
      cancel: ['backlog→cancelled', 'provisioning→cancelled', 'active→cancelled', 'review→cancelled'],
      delete: [
        'backlog→deleting', 'provisioning→deleting', 'active→deleting', 'review→deleting',
        'done→deleting', 'cancelled→deleting', 'failed→deleting',
        'backlog→deleted', 'provisioning→deleted', 'active→deleted', 'review→deleted',
        'done→deleted', 'cancelled→deleted', 'failed→deleted',
      ], settling: ['active→active', 'review→review', 'backlog→backlog',
        'provisioning→provisioning'] })
    && (p.title === undefined || presentationLabel(p.title))
    && (p.roomName === undefined || presentationLabel(p.roomName))
    && (p.reason === undefined || presentationLabel(p.reason))
    && (p.previousState === undefined || safe(p.previousState))
    && (p.template === undefined || text(p.template)) && (p.roomId === undefined || safe(p.roomId))
    && (p.list === undefined || text(p.list)) && (p.revision === undefined || text(p.revision))
    && Array.isArray(p.agents) && p.agents.length <= 64
    && p.agents.every(a => a && typeof a === 'object'
      && exact(a as Record<string, unknown>, ['name', 'brain', 'role', 'permissions', 'configuration'])
      && safe((a as Record<string, unknown>).name)
      && text((a as Record<string, unknown>).role)
      && ((a as Record<string, unknown>).brain === undefined || text((a as Record<string, unknown>).brain))
      && ((a as Record<string, unknown>).permissions === undefined || text((a as Record<string, unknown>).permissions))
      && configured(a as Record<string, unknown>));
  if (p.kind === 'room') return exact(p, ['kind', 'operation', 'eventId', 'id', 'previousState', 'newState',
    'revision', 'name', 'template', 'taskId', 'anonymous', 'memberCount', 'ownerAttached', 'participants'])
    && ['create', 'activate', 'close', 'delete'].includes(String(p.operation))
    && safe(p.eventId) && safe(p.id) && safe(p.newState)
    && transition({ create: ['none→provisioning'], activate: ['provisioning→active'],
      close: ['active→closing', 'provisioning→closing'],
      delete: ['closing→deleted'] })
    && (p.previousState === undefined || safe(p.previousState))
    && (p.name === undefined || presentationLabel(p.name)) && (p.template === undefined || text(p.template))
    && (p.taskId === undefined || safe(p.taskId)) && (p.revision === undefined || text(p.revision))
    && (p.anonymous === undefined || typeof p.anonymous === 'boolean')
    && (p.ownerAttached === undefined || typeof p.ownerAttached === 'boolean')
    && (p.memberCount === undefined || (Number.isSafeInteger(p.memberCount)
      && Number(p.memberCount) >= 0 && Number(p.memberCount) <= 64))
    && Array.isArray(p.participants) && p.participants.length <= 64
    && p.participants.every(a => a && typeof a === 'object'
      && exact(a as Record<string, unknown>, ['name', 'id', 'brain', 'role', 'permissions', 'configuration'])
      && safe((a as Record<string, unknown>).name)
      && text((a as Record<string, unknown>).role)
      && ((a as Record<string, unknown>).id === undefined || safe((a as Record<string, unknown>).id))
      && ((a as Record<string, unknown>).brain === undefined || text((a as Record<string, unknown>).brain))
      && ((a as Record<string, unknown>).permissions === undefined || text((a as Record<string, unknown>).permissions))
      && configured(a as Record<string, unknown>));
  if (p.kind === 'lifecycle_failure') return exact(p, ['kind', 'eventId', 'resource', 'id', 'label', 'state', 'category'])
    && ['Agent', 'Task', 'Room'].includes(String(p.resource))
    && safe(p.eventId) && safe(p.id) && safe(p.state)
    && (p.label === undefined || presentationLabel(p.label))
    && ['provision_failed', 'provision_pending', 'readiness_failed', 'settlement_failed',
      'settlement_pending', 'cleanup_failed', 'cleanup_pending'].includes(String(p.category));
  return false;
}

export function validateFleetAuditPresentations(value: unknown): asserts value is FleetAuditPresentation[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 128
      || !value.every(validPresentation))
    throw new Error('invalid Fleet lifecycle presentations');
}

const messageCodePoints = (value: string): number => Array.from(value).length;
const messageBytes = (value: string): number => Buffer.byteLength(value, 'utf8');
const withinMessageBounds = (value: string): boolean =>
  messageCodePoints(value) <= MARKDOWN_MAX_CODE_POINTS && messageBytes(value) <= MARKDOWN_MAX_BYTES;

function titleCase(value: string): string {
  return value ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value;
}

function commaInteger(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function renderStructuredMessage(
  headline: string,
  fields: Array<[label: string, value: string]>,
  action?: string,
): string {
  return `${headline}`
    + fields.map(([label, value]) => `\n- **${label}:** ${value}`).join('')
    + (action ? `\n\n${action}` : '');
}

function structuredMessage(
  headline: string,
  fields: Array<[label: string, value: string | undefined]>,
  action?: string,
): string {
  const visible = fields.filter((field): field is [string, string] => field[1] !== undefined);
  const render = (selected: Array<[string, string]>) => renderStructuredMessage(headline, selected, action);
  const complete = render(visible);
  if (withinMessageBounds(complete)) return complete;
  const marker: [string, string] = ['Details omitted', 'Additional lifecycle details'];
  const selected: Array<[string, string]> = [];
  for (const field of visible) {
    if (!withinMessageBounds(render([...selected, field, marker]))) break;
    selected.push(field);
  }
  const bounded = render([...selected, marker]);
  if (!withinMessageBounds(bounded)) throw new Error('mandatory lifecycle presentation exceeds message bounds');
  return bounded;
}

function originFields(
  label: 'Role' | 'Brain', origin: AgentLaunchConfiguration['role'],
): Array<[string, string]> {
  if (origin.kind === 'named') return [[label, `Preset ${markdownCode(origin.ref)}`]];
  if (origin.kind === 'inline') return [
    [label, 'Inline definition'],
    ...(origin.fingerprint ? [[`${label} fingerprint`, markdownCode(origin.fingerprint)] as [string, string]] : []),
  ];
  return [[label, 'Unknown']];
}

function interruptSummary(value: AgentLaunchConfiguration['monitor']['interrupt']): string {
  return value === false ? 'off' : value === true ? 'on' : markdownProse(value);
}

function agentConfigurationFieldGroups(configuration: AgentLaunchConfiguration): {
  mandatory: Array<[string, string | undefined]>;
  optional: Array<Array<[string, string | undefined]>>;
  tail: Array<[string, string | undefined]>;
} {
  const optional: Array<Array<[string, string | undefined]>> = [
    [['Monitor mode', markdownProse(configuration.monitor.mode)],
      ['Interrupt', interruptSummary(configuration.monitor.interrupt)]],
  ];
  if (configuration.isolation) optional.push([
    ['Isolation', markdownProse(configuration.isolation.requested)],
    ['Network', configuration.isolation.network ? markdownProse(configuration.isolation.network) : undefined],
    ['If unavailable', configuration.isolation.on_unavailable
      ? configuration.isolation.on_unavailable === 'strict' ? 'Fail' : 'Warn' : undefined],
    ['Read-only mounts', String(configuration.isolation.read_mounts ?? 0)],
    ['Read-write mounts', String(configuration.isolation.write_mounts ?? 0)],
  ]);
  for (const entry of configuration.loops?.entries ?? []) optional.push([
    ['Loop', markdownCode(entry.name)],
    ['Loop status', entry.enabled ? 'Enabled' : 'Disabled'],
    ['Loop interval', `${commaInteger(entry.intervalMs)} ms`],
    ['Loop delay', `${commaInteger(entry.initialDelayMs)} ms`],
    ['Loop jitter', `${commaInteger(entry.jitterMs)} ms`],
    ['Loop prompt size', `${entry.prompt.bytes} B`],
    ['Loop prompt hash', markdownCode(entry.prompt.sha256.slice(0, 12))],
  ]);
  return { mandatory: [
    ['Template', configuration.template ? markdownCode(configuration.template) : undefined],
    ...originFields('Role', configuration.role),
    ['Mission', configuration.mission ? `“${markdownProse(configuration.mission)}”` : undefined],
    ...originFields('Brain', configuration.brain),
    ['Harness', markdownCode(configuration.harness)],
    ['Model', configuration.model === null ? 'Harness default' : markdownCode(configuration.model)],
    ['Effort', configuration.effort ? markdownProse(configuration.effort) : undefined],
    ['Approval', markdownProse(configuration.approval)],
    ['Filesystem', markdownProse(configuration.filesystem)],
    ['Wait', configuration.unattended ? markdownProse(configuration.unattended) : undefined],
    ['Fleet mode', markdownProse(configuration.permissionMode.fleetMode)],
    ['Native mode', markdownProse(configuration.permissionMode.nativeMode)],
  ], optional, tail: [
    ['Loop policy', configuration.loops ? 'Skip if busy' : undefined],
    ['Loop source', configuration.loops
      ? markdownProse(configuration.loops.source.replace(/-/g, ' ')) : undefined],
  ] };
}

function boundedAgentMessage(
  headline: string,
  prefix: Array<[string, string | undefined]>,
  optionalGroups: Array<Array<[string, string | undefined]>>,
  suffix: Array<[string, string | undefined]>,
  action: string,
): string {
  const visible = (fields: Array<[string, string | undefined]>) =>
    fields.filter((field): field is [string, string] => field[1] !== undefined);
  const requiredPrefix = visible(prefix);
  const requiredSuffix = visible(suffix);
  const groups = optionalGroups.map(visible).filter(group => group.length > 0);
  const marker: [string, string] = ['Details omitted', 'Additional optional Agent configuration'];
  const render = (optional: Array<[string, string]>, omitted: boolean) => renderStructuredMessage(
    headline, [...requiredPrefix, ...optional, ...(omitted ? [marker] : []), ...requiredSuffix], action);
  const all = groups.flat();
  const complete = render(all, false);
  if (withinMessageBounds(complete)) return complete;
  const included: Array<[string, string]> = [];
  for (const group of groups) {
    const candidate = render([...included, ...group], true);
    if (!withinMessageBounds(candidate)) break;
    included.push(...group);
  }
  const bounded = render(included, true);
  if (!withinMessageBounds(bounded)) throw new Error('mandatory Agent presentation exceeds message bounds');
  return bounded;
}

/** Compact Owner presentation. It intentionally has no command, argv, environment, or correlation data. */
export function renderFleetLifecycleEvent(value: FleetAuditPresentation): string {
  if (value.kind === 'lifecycle_failure') {
    const label = markdownProse(value.label ?? value.id);
    if (value.category === 'provision_failed') return structuredMessage(
      `⚠️ Couldn’t prepare ${value.resource} “${label}”`,
      [['Status', 'Provisioning failed'], ['Resource', value.resource], [`${value.resource} ID`, markdownCode(value.id)]],
      `**Next:** Check the Fleet service logs, correct the configuration, then run the same ${value.resource === 'Room' ? 'create' : 'start'} command again.`,
    );
    if (value.category === 'provision_pending') return structuredMessage(
      `⏳ ${value.resource} “${label}” is still getting ready`,
      [['Status', 'Waiting for Agents'], ['Resource', value.resource], [`${value.resource} ID`, markdownCode(value.id)]],
      value.resource === 'Task'
        ? `**Next:** Check member readiness, then run ${markdownCode(`task start ${value.id}`)}.`
        : '**Next:** Check member readiness, then repeat the same Room command.',
    );
    if (value.category === 'readiness_failed') return structuredMessage(
      `⚠️ Agent didn’t become ready: ${label}`,
      [['Status', 'Readiness failed'], ['Agent ID', markdownCode(value.id)]],
      '**Next:** Check the Agent log, correct its configuration, then create it again.',
    );
    if (value.resource === 'Task') return structuredMessage(
      `⚠️ Task cleanup is incomplete: ${label}`,
      [['Status', 'Finish pending'], ['Task ID', markdownCode(value.id)]],
      '**Next:** Check the Fleet service logs, then repeat the same `done`, `finish`, or `cancel` command.',
    );
    return structuredMessage(
      `⚠️ Room cleanup is incomplete: ${label}`,
      [['Status', 'Deletion pending'], ['Room ID', markdownCode(value.id)]],
      '**Next:** Check the Fleet service logs, then repeat the same confirmed Room delete command.',
    );
  }
  if (value.kind === 'agent_started') {
    const prefix: Array<[string, string | undefined]> = [
      ['Started by', markdownProse(value.parent)],
      ['Lifetime', titleCase(value.lifetime)],
    ];
    if (value.configuration) {
      const configuration = agentConfigurationFieldGroups(value.configuration);
      return boundedAgentMessage(`🚀 Agent launched: ${markdownProse(value.name)}`,
        [...prefix, ...configuration.mandatory], configuration.optional,
        [...configuration.tail, ['Agent ID', markdownCode(value.id)]],
        'Launch was accepted; harness and room-seat readiness converge separately.');
    }
    return structuredMessage(
      `🚀 Agent launched: ${markdownProse(value.name)}`,
      [...prefix,
        ['Resolved details', 'Unavailable'] as [string, string],
        ['Role', markdownProse(value.role)] as [string, string],
        ['Brain', markdownProse(value.brain)] as [string, string],
        ...(value.permissions ? [['Permissions', markdownProse(value.permissions)] as [string, string]] : []),
        ['Agent ID', markdownCode(value.id)]],
      'Launch was accepted; harness and room-seat readiness converge separately.',
    );
  }
  if (value.kind === 'task') {
    const title = markdownProse(value.title ?? value.id);
    const id = markdownCode(value.id);
    const list = value.list ? markdownProse(value.list) : undefined;
    if (value.operation === 'create' && value.newState === 'backlog') return structuredMessage(
      '✅ Task added to Backlog',
      [['Task', `“${title}”`], ['Task ID', id], ['List', list],
        ['Template', value.template ? markdownCode(value.template) : undefined]],
    );
    if (value.operation === 'create' || value.operation === 'start' || value.operation === 'work')
      return structuredMessage(
        `🚀 Task started: ${title}`,
        [['Status', 'Active'], ['List', list], ['Room', value.roomId
          ? markdownProse(value.roomName ?? value.roomId) : undefined],
        ['Room ID', value.roomId ? markdownCode(value.roomId) : undefined],
        ['Team', `${value.agents.length} Agent${value.agents.length === 1 ? '' : 's'} ready`], ['Task ID', id]],
        'The task room and its Agents are ready to work.',
      );
    if (value.operation === 'block') return structuredMessage(
      `⛔ Task blocked: ${title}`,
      [['Status', titleCase(value.newState)], ['Blocked', 'Yes'],
        ['Reason', value.reason ? markdownProse(value.reason) : undefined], ['Task ID', id]],
    );
    if (value.operation === 'unblock') return structuredMessage(
      `✅ Task unblocked: ${title}`,
      [['Status', titleCase(value.newState)], ['Task ID', id]],
    );
    if (value.operation === 'review') return structuredMessage(
      `🔎 Task ready for review: ${title}`,
      [['List', list], ['Task ID', id]],
    );
    if (value.operation === 'done' || value.operation === 'finish') return structuredMessage(
      `🎉 Task completed: ${title}`,
      [['Status', 'Done'], ['List', list], ['Task ID', id]],
      'The task room and temporary Agents have been cleaned up.',
    );
    if (value.operation === 'cancel') return structuredMessage(
      `🚫 Task cancelled: ${title}`,
      [['Status', 'Cancelled'], ['List', list], ['Task ID', id]],
      'The task room and temporary Agents have been cleaned up.',
    );
    if (value.operation === 'delete' && value.newState === 'deleting') return structuredMessage(
      `🗑️ Task deletion started: ${title}`,
      [['Current status', 'Deleting'], ['Task ID', id]],
      'Fleet is removing the linked room and temporary Agents in the background.',
    );
    if (value.operation === 'delete') return structuredMessage(
      `🗑️ Task deleted: ${title}`, [['Task ID', id]], 'Temporary Agents were cleaned up.');
    return structuredMessage(`⚠️ Task cleanup is incomplete: ${title}`,
      [['Status', 'Finish pending'], ['Task ID', id]],
      '**Next:** Check the Fleet service logs, then repeat the same `done`, `finish`, or `cancel` command.');
  }
  const name = markdownProse(value.name ?? value.id);
  if (value.operation === 'activate') return structuredMessage(
    `🏠 Room ready: ${name}`,
    [['Status', 'Active'], ['Template', value.template ? markdownCode(value.template) : undefined],
      ['Team', `${value.memberCount ?? value.participants.length} Agent${(value.memberCount ?? value.participants.length) === 1 ? '' : 's'} ready`],
      ['Room ID', markdownCode(value.id)]],
  );
  if (value.operation === 'delete') return structuredMessage(
    `🗑️ Room deleted: ${name}`, [['Room ID', markdownCode(value.id)]], 'Temporary Agents were cleaned up.');
  if (value.operation === 'close') return structuredMessage(
    `🗑️ Room deletion started: ${name}`, [['Current status', 'Deleting'], ['Room ID', markdownCode(value.id)]]);
  return structuredMessage(
    `⏳ Room “${name}” is still getting ready`,
    [['Status', 'Waiting for Agents'], ['Resource', 'Room'], ['Room ID', markdownCode(value.id)]],
    '**Next:** Check member readiness, then repeat the same Room command.',
  );
}
