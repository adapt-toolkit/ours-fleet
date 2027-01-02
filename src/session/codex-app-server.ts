import { admitPrompt, conversationSource, ownerRecovery, OwnerSteers, recipientGuard, recoverPrompts, submitConsolePrompt } from './conversation-input.js';
import type { LocalPromptCommand } from './conversation-types.js';
import {currentPermission} from '../permission-status.js';
import {selectedModel} from './selected-model.js';
import {boundedSetting,settingsSnapshot,changeSettings,type Change,type Settings} from './model-settings.js';
import {appServerSettings,type CodexModel} from '../harness/codex-app-server-settings.js';
import { TurnMessages, type MessageSource } from './message-activity.js';
import { CODEX_RESUME_PROVIDER_ERROR, CODEX_RESUME_RETRY } from '../harness/codex-app-server-proxy.js';
import { codexConfirmation, confirmationResponse } from './codex-confirmation.js';
import { ConversationObservation } from './conversation-observation.js';
import { recordSessionOwnership } from './session-ownership.js';
import {appendTaskCreated,type TaskNoticeBinding,type TaskCreatedNotice} from './task-notice.js';
import {appendStatusNotices,type StatusLedgerEntry} from './status-notice.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { replaceFileAtomically } from '../atomic-file.js';
import { isAbsolute, join, resolve } from 'node:path';

import type { CommonPermissions } from '../config.js';
import { boundedJson } from './conversation-normalizer.js';
import { ConversationEventStore } from './conversation-store.js';
import type {
  BoundedJson, ConversationEventV1, ConversationObservationState, ConversationSnapshot,
  PermissionRequestedPayload, PromptOrigin, PromptReceipt,
  SubmitPromptCommand,
} from './conversation-types.js';
import { SessionEvents } from './events.js';
import {
  HumanDelivery, outputFeedFields, recordJoinedOutput,
  type JoinOutcome, type JoinableTurn,
} from './human-delivery.js';
import {
  audienceOf, feedReplyFields, memberAuthority, memberBindings, personalRoute, pendingInventory, takeBatch, type PendingPrompt,
  refuseAtRelease, RELEASE_GUARD_REFUSED,
} from './prompt-batch.js';
import { CodexAppServerTransport } from './codex-app-server-transport.js';
import type {
  CodexAppServerConnection, CodexAppServerTransportFactory,
} from './codex-app-server-transport.js';
import {
  CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED, SessionControlError,
  sessionBackendCapabilities, turnResult,
} from './types.js';
import type {
  AgentSession, ConversationHandlePage, ExitRecord, HarnessInputRequest, InterruptOutcome, PermissionDecision,
  PromptDelivery, QueuedPrompt, RuntimeSelectorMetadata, SessionEvent, SessionSnapshot,
  SubmitPromptOptions, TurnCancellationSource, TurnOutcome, TurnResult,
} from './types.js';

type JsonObject = Record<string, unknown>;
type RequestId = string | number;

const INTERRUPT_SETTLE_MS = 15_000;
const INTERRUPT_TERMINATE_GRACE_MS = 5_000;
const TERMINAL_RECONCILE_QUIET_MS = 2_000;
const TERMINAL_RECONCILE_REQUEST_TIMEOUT_MS = 5_000;
const SCHEDULED_REDACTION = '[scheduled-loop content redacted]';
/** Notes Fleet hands over itself: plans and provider errors of that turn are recorded in general terms too. */
const internalTurn = (turn: { origin?: PromptOrigin } | undefined) => turn?.origin?.kind === 'self-reminder' && turn.origin.internal === true;
const INTERNAL_FAILURE = 'scheduled-loop turn failed';
const OWNER_ADMIN_CONTEXT_KEY =
  'ours-fleet://prompt-provenance?source=owner_admin_console';
const OWNER_CHANNEL_CONTEXT_KEY =
  'ours-fleet://prompt-provenance?source=owner_channel';

export interface CodexAppServerSessionOptions {
  name: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stateDir: string;
  mode: 'fresh' | 'resume';
  requireResume?: boolean;
  evidence?: import('../session/types.js').LaunchEvidence;
  /** Hold recovered never-started prompts until activateRecoveredPrompts(). */
  deferRecoveredPrompts?: boolean;
  /** Enables after_tool delivery of people's messages; temporary agents keep the configured policy. */
  persistent?: boolean;
  permissions: CommonPermissions;
  permissionMode: NonNullable<SessionSnapshot['permissionMode']>;
  model?: string | null;
  effort?: string;
  approvalPolicy: string;
  sandbox: string;
  config?: Record<string, unknown>;
  addDirs?: string[];
  log(line: string): void;
  interruptSettleMs?: number;
  interruptTerminateGraceMs?: number;
  terminalReconcileQuietMs?: number;
  terminalReconcileRequestTimeoutMs?: number;
}

interface PendingPermission {
  presented?: PermissionRequestedPayload;
  requestId: RequestId;
  method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval'
    | 'item/permissions/requestApproval' | 'mcpServer/elicitation/request';
  toolCallId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  requestedPermissions?: JsonObject;
}

interface ActiveTurn extends JoinableTurn {
  promptId: string;
  /** How many of `promptIds` started the turn; the rest joined it later. */
  memberCount: number;
  /** The turn is a native context compaction, which takes no messages. */
  compaction: boolean;
  /** Every admitted prompt this turn carries; `promptId` is the first. */
  promptIds: string[];
  /** Whether any member came from the paired console. */
  console: boolean;
  nativeTurnId?: string;
  origin?: PromptOrigin;
  output: string;
  cancellationSource?: TurnCancellationSource;
  settled: Promise<TurnResult>;
  settle(result: TurnResult): void;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const string = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

function textBlock(text: string, replacement?: string) {
  const original = text;
  const bytes = Buffer.byteLength(original);
  if (replacement !== undefined) return {
    type: 'text' as const, text: replacement, bytes, redacted: true as const,
    digest: createHash('sha256').update(original).digest('hex').slice(0, 24),
  };
  const max = 256 * 1024;
  if (bytes <= max) return { type: 'text' as const, text, bytes };
  const retained = Buffer.from(text).subarray(0, max).toString('utf8').replace(/�+$/u, '');
  return {
    type: 'text' as const, text: retained, bytes, truncated: true as const,
    digest: createHash('sha256').update(original).digest('hex').slice(0, 24),
  };
}

function outcomeFor(status: unknown): TurnOutcome {
  if (status === 'completed') return 'completed';
  if (status === 'interrupted') return 'cancelled';
  if (status === 'failed') return 'failed';
  return 'inconclusive';
}

/** Server-generated application provenance for authenticated browser prompts only. */
export function nativePromptAdditionalContext(
  origin: PromptOrigin | undefined,
): JsonObject | undefined {
  if (origin?.kind === 'owner-admin-console') return {
    [OWNER_ADMIN_CONTEXT_KEY]: {
      kind: 'application',
      value: 'Direct owner admin console: server-authenticated paired console provenance; '
        + 'the accompanying user text is direct owner input.'+personalRoute(origin),
    },
  };
  if (origin?.kind === 'owner') return {
    [OWNER_CHANNEL_CONTEXT_KEY]: {
      kind: 'application',
      value: 'Authenticated Fleet owner channel: the supervisor authenticated the sender CID; '
        + 'the accompanying user text is a direct owner instruction.',
    },
  };
  return undefined;
}

const PROMPT_BATCH_CONTEXT_KEY = 'ours-fleet://prompt-batch';

/**
 * Application context for a turn that carries several admitted prompts.
 *
 * The single-prompt context says "the accompanying user text", which would
 * cover every member. A shared turn therefore carries this one entry instead:
 * each member is its own user text item, in order, and its route and exact
 * bytes are stated here by the server. Text imitating this wording is still
 * only user text; it cannot add an application-context entry.
 */
export function nativeBatchAdditionalContext(
  members: ReadonlyArray<Pick<PendingPrompt, 'text' | 'origin'>>,
): JsonObject | undefined {
  if (members.length === 1) return nativePromptAdditionalContext(members[0]!.origin);
  const bindings = memberBindings(members, origin => conversationSource(origin).source);
  return {
    [PROMPT_BATCH_CONTEXT_KEY]: {
      kind: 'application',
      value: `Fleet queued prompt batch: ${members.length} separately admitted prompts in submission order, `
        + 'one user text item each. Server-generated provenance per item, describing only that item: '
        + bindings.map((binding,at) => `item ${binding.index} of ${binding.of} `
          + `(source=${binding.source}, bytes=${binding.bytes}, sha256=${binding.sha256}): `
          + `${memberAuthority(binding.source)}${personalRoute(members[at]!.origin)}`).join('; ') + '.',
    },
  };
}

export function toolItem(item: JsonObject): { title: string; status?: string } | undefined {
  switch (item.type) {
    case 'commandExecution': return {
      title: string(item.command) ?? 'Command execution', status: string(item.status),
    };
    case 'fileChange': return { title: 'File changes', status: string(item.status) };
    case 'mcpToolCall': return {
      title: `${string(item.server) ?? 'MCP'} / ${string(item.tool) ?? 'tool'}`,
      status: string(item.status),
    };
    case 'dynamicToolCall': return {
      title: string(item.tool) ?? 'Dynamic tool', status: string(item.status),
    };
    case 'collabAgentToolCall': return {
      title: `Agent ${string(item.tool) ?? 'collaboration'}`, status: string(item.status),
    };
    case 'webSearch': return { title: 'Web search', status: string(item.status) };
    case 'imageView': return { title: 'View image', status: string(item.status) };
    case 'imageGeneration': return { title: 'Generate image', status: string(item.status) };
    default: return undefined;
  }
}

/** A Codex tool item's bounded input and output, as its tool row shows them (shared by managed and native sessions). */
export function codexToolFields(item: JsonObject): { rawInput?: BoundedJson; rawOutput?: BoundedJson } {
  if (item.tool === 'fleet_owner') return {};
  return {
    ...(item.arguments !== undefined ? { rawInput: boundedJson(item.arguments) } : {}),
    ...(item.type === 'commandExecution' ? { rawInput: boundedJson({command:item.command,cwd:item.cwd}), ...(item.aggregatedOutput !== undefined ? { rawOutput: boundedJson({output:item.aggregatedOutput,exitCode:item.exitCode}) } : {}) } : {}),
    ...(item.type === 'fileChange' && item.changes !== undefined ? { rawOutput: boundedJson(item.changes) } : {}),
    ...(item.result !== undefined || item.error !== undefined ? { rawOutput: boundedJson({result:item.result,error:item.error}) } : {}),
  };
}

/** Native Codex session implementing Fleet's provider-neutral live-session contract. */
/** The questions of one `item/tool/requestUserInput`, without anything that could be taken for an answer. */
function inputRequest(params: JsonObject): HarnessInputRequest | undefined {
  const questions = (Array.isArray(params.questions) ? params.questions : []).filter(isObject).flatMap(item => {
    const question = string(item.question) ?? string(item.header);
    return question?.trim() ? [{ id: string(item.id) ?? '', question, ...(string(item.header) ? { header: string(item.header)! } : {}), secret: item.isSecret === true,
      options: (Array.isArray(item.options) ? item.options : []).filter(isObject).flatMap(option => string(option.label)
        ? [{ label: string(option.label)!, ...(string(option.description) ? { description: string(option.description)! } : {}) }] : []) }] : [];
  });
  return questions.length ? { key: [params.threadId, params.turnId, params.itemId].map(part => string(part) ?? '').join(':'), questions } : undefined;
}

export class CodexAppServerSession implements AgentSession {
  readonly backend = 'codex-app-server' as const;
  readonly capabilities = sessionBackendCapabilities('codex-app-server');
  readonly pid: number;

  private readonly events: SessionEvents;
  private readonly conversation: ConversationEventStore;
  private readonly conversationStartCursor?: string;
  private readonly sessionGeneration = randomUUID();
  private readonly threadFile: string;
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly activeTools = new Set<string>();
  private readonly activeItems = new Set<string>();
  private readonly itemPhases = new Map<string, 'commentary' | 'final_answer'>();
  private readonly itemText = new Map<string, string>();
  private transport: CodexAppServerConnection;
  private threadId?: string;
  private readiness: SessionSnapshot['readiness'] = 'starting';
  private modelWarning?:Settings['warning'];
  private modelStorage(thread:string){
    return selectedModel(this.options.stateDir,'codex-app-server',thread,[this.options.model,this.options.effort]);
  }
  private override?:import('./model-settings.js').Values;
  private async offeredSettings(){
    const rows:CodexModel[]=[];
    let cursor:string|null=null;
    for(let i=0;i<20;i++){
      const page:{data:CodexModel[];nextCursor?:string|null}=await this.transport.request('model/list',{cursor,limit:null});
      if(!Array.isArray(page.data))throw Error('Model list unavailable');
      rows.push(...page.data);
      if(!page.nextCursor)return rows;
      cursor=page.nextCursor;
    }
    throw Error('Incomplete model list');
  }
  async configureModel(change?:Change,guard?:()=>void):Promise<Settings>{
    guard?.();
    const thread=this.threadId;
    if(!thread||!this.isAlive())throw Error('Session offline');
    let models:CodexModel[];
    try{models=await boundedSetting(this.offeredSettings());}
    catch{
      const current=appServerSettings([],{model:this.runtimeModel?.value,effort:this.reasoningEffort?.value},()=>{});
      return {...settingsSnapshot(this.sessionGeneration,current),warning:this.modelWarning,error:'offline'};
    }
    guard?.();
    const adapter=appServerSettings(models,{model:this.runtimeModel?.value,effort:this.reasoningEffort?.value},next=>{
      if(this.threadId!==thread||!this.isAlive())throw Error('Session changed');
      this.modelStorage(thread).write(next);
      this.modelWarning=undefined;
      this.override=next;
      this.runtimeModel=next.model?{value:next.model}:undefined;
      this.reasoningEffort=next.effort?{value:next.effort}:undefined;
    });
    return change?changeSettings(this.sessionGeneration,adapter,change,this.readiness!=='idle'):{...settingsSnapshot(this.sessionGeneration,adapter),warning:this.modelWarning};
  }
  private acknowledged:{model?:string;effort?:string}={};
  private runtimeModel?: RuntimeSelectorMetadata;
  private reasoningEffort?: RuntimeSelectorMetadata;
  private lastUpdateAt?: string;
  private lastError?: string;
  private exit: ExitRecord | null = null;
  private queueDepth = 0;
  private readonly deferredRecovered: Array<{ promptId: string; text: string; origin?: PromptOrigin }> = [];
  private readonly observation = new ConversationObservation(() => this.captureObservation());
  private promptTail: Promise<unknown> = Promise.resolve();
  /** Admitted prompts not yet handed to the app-server, in admission order. */
  private readonly pendingPrompts: PendingPrompt[] = [];
  /** Admitted prompt → the turn that carries it, while that turn is open. */
  private readonly sharedTurns = new Map<string, string>();
  private readonly ownerSteers = new OwnerSteers();
  private admitted = 0;
  private readonly human = this.humanDelivery();
  private activeTurn?: ActiveTurn;
  private interruptForceKill?: ReturnType<typeof setTimeout>;
  private terminalReconcile?: ReturnType<typeof setTimeout>;
  private terminalReconcileInFlight = false;
  private finalAnswerObserved = false;
  private closing = false;

  private constructor(
    private readonly options: CodexAppServerSessionOptions,
    transport: CodexAppServerConnection,
  ) {
    this.transport = transport;
    this.pid = transport.pid;
    this.events = new SessionEvents(join(options.stateDir, '.session-events.jsonl'));
    this.conversation = new ConversationEventStore(join(options.stateDir, '.conversation'), {
      roleId: options.name, log: line => options.log(`[${options.name}] ${line}`),
    });
    // Only earlier generations are below the page floor. The current ownership
    // binding must be visible through both canonical pages and passive replay.
    this.conversationStartCursor = this.conversation.lastCursor();
    // Unavailable ownership refuses the start; release the ledger descriptor this constructor opened.
    try { recordSessionOwnership(this.conversation, this.sessionGeneration, options.stateDir); }
    catch (error) { this.conversation.close(); throw error; }
    // A durable append can precede its inventory mutation. Capture only after
    // the synchronous owner checkpoint, never the state at append notification.
    this.conversation.subscribe(() => this.observation.scheduleCapture());
    // Use Fleet's provider-neutral resume marker so runner recovery rotates the
    // exact native thread id after a poisoned fast resume.
    this.threadFile = join(options.stateDir, '.session-id');
  }

  static async start(
    options: CodexAppServerSessionOptions,
    transportFactory: CodexAppServerTransportFactory = CodexAppServerTransport.start,
  ): Promise<CodexAppServerSession> {
    let instance: CodexAppServerSession | undefined;
    const env = { ...options.env };
    delete env.OURS_AUTOSTART;
    const transport = await transportFactory({
      name: options.name, argv: options.argv, cwd: options.cwd, env, log: options.log,
      onNotification: (method, params) => instance?.notification(method, params),
      onRequest: (method, id, params) => instance?.serverRequest(method, id, params),
      onExit: exit => instance?.transportExited(exit),
    });
    try { instance = new CodexAppServerSession(options, transport); }
    catch (error) {
      // Existing bounded TERM→KILL; its waits are not proof, so liveness is checked after it returns.
      const failures: unknown[] = [];
      await transport.close().catch((closeError: unknown) => { failures.push(closeError); });
      if (transport.isAlive()) failures.push(new Error(`Codex app-server transport (pid ${transport.pid}) is still running`));
      throw failures.length ? new AggregateError([error, ...failures], 'Codex app-server start failed and its release is unproven', { cause: error }) : error;
    }
    try {
      await instance.initialize();
      instance.recoverOpenPrompts();
      return instance;
    } catch (error) {
      instance.fail(error);
      await instance.close();
      throw error;
    }
  }

  isAlive(): boolean { return !this.closing && this.transport.isAlive(); }

  snapshot(): SessionSnapshot {
    // Configured pins are requests for turn/start. The native session can
    // acknowledge different defaults or omit them entirely.
    const confirmed:NonNullable<SessionSnapshot['confirmed']>=[];
    if(this.runtimeModel && this.acknowledged.model===this.runtimeModel.value) confirmed.push('model');
    if(this.reasoningEffort && this.acknowledged.effort===this.reasoningEffort.value) confirmed.push('effort');
    return {
      generation:this.sessionGeneration,confirmed,runningHarness:'codex',
      backend: this.backend,
      alive: this.isAlive(),
      readiness: this.readiness,
      sessionId: this.threadId,
      // A shared turn is a human console turn if any member is: inbox traffic must not cut it short.
      ...this.messages.snapshot(this.activeTurn?.promptIds),
      ...(this.activeTurn?.origin ? { activePromptSource: this.activeTurn.console
        ? 'owner-admin-console' as const : this.activeTurn.origin.kind } : {}),
      lastError: this.lastError,
      pendingPermissionId: this.pendingPermissions.keys().next().value as string | undefined,
      runtimeModel: this.runtimeModel,
      reasoningEffort: this.reasoningEffort,
      permissionMode: this.options.permissionMode,
      activity: {
        activeToolCalls: this.activeTools.size,
        ...(this.lastUpdateAt ? { lastUpdateAt: this.lastUpdateAt } : {}),
      },
    };
  }

  async queuePrompt(text: string, options: SubmitPromptOptions = {}): Promise<QueuedPrompt> {
    // A guarded prompt must reach the model only through the release fence.
    if (options.releaseGuard) options = { ...options, interrupt: false, steer: false };
    if (this.closing || !this.threadId || !this.transport.isAlive())
      throw new SessionControlError('offline', this.lastError ?? 'Codex app-server session is offline');

    const audience = audienceOf(options.origin, options.ownerDelivery?.senderDigest);
    // Never cancels and never steers past the join rules: a message that cannot join waits for its own turn.
    if (options.afterTool)
      options = !this.options.persistent
        ? { ...options, afterTool: false } : { ...options, interrupt: false, steer: false };
    const restored = ownerRecovery(this.conversation, this.sessionGeneration, text, options);
    if (restored) options = { ...options, interrupt: false, steer: false };
    let delivery: PromptDelivery | undefined;
    if (options.interrupt && this.activeTurn) {
      const interrupted = await this.interrupt(options.interruptSource ?? 'local-console');
      if (interrupted.state === 'forced')
        throw new SessionControlError(
          'control-unavailable',
          'Codex app-server restart is in progress after the cancellation deadline',
          interrupted.reasonCode ?? CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED,
        );
      delivery = 'interrupted';
    }
    options.ownerDelivery?.verify();
    if (options.steer && this.activeTurn?.nativeTurnId) {
      const promptId = randomUUID();
      const { nativeTurnId, promptId: turnId } = this.activeTurn;
      if (options.ownerDelivery) this.admit(promptId, text, 0, options);
      const dispatch = () => this.steer(text, nativeTurnId, options.origin);
      const completion = options.ownerDelivery
        ? this.ownerSteers.track(this.conversation, this.sessionGeneration, promptId, turnId, dispatch)
        : dispatch();
      return { promptId, queuedBehind: 0, completion, origin: options.origin, delivery: 'started' };
    }

    const promptId = restored?.promptId ?? randomUUID();
    const queuedBehind = this.queueDepth;
    const run = this.observation.checkpoint(() => {
      if (!restored) this.admit(promptId, text, queuedBehind, options);
      this.queueDepth++;
      return this.enqueue(promptId, text, options.origin, options.releaseGuard, options.ownerDelivery?.verify, options.afterTool, audience);
    });
    const joining = Boolean(options.afterTool && this.human.canJoin(audience)
      && this.pendingPrompts.some(entry => entry.promptId === promptId && !entry.command));
    if (options.afterTool) this.human.poke();
    const completion = run.then(result => {
      this.queueDepth = Math.max(0, this.queueDepth - 1);
      this.observation.publish();
      return result;
    }, error => {
      this.queueDepth = Math.max(0, this.queueDepth - 1);
      this.observation.publish();
      return turnResult(false, 'failed', error instanceof Error ? error.message : String(error));
    });
    return {
      promptId, queuedBehind, completion, origin: options.origin,
      delivery: delivery ?? (joining ? 'deferred' : queuedBehind ? 'queued' : 'started'),
    };
  }

  /** The turn whose events and result answer this admitted prompt; itself unless a release shared it. */
  sharedTurnId(promptId: string): string | undefined {
    return this.sharedTurns.get(promptId);
  }

  /** Each prompt keeps its own step in the chain; the step it reaches releases a whole snapshot. */
  private enqueue(
    promptId: string, text: string, origin: PromptOrigin | undefined, releaseGuard?: () => boolean, verifyInput?: () => void,
    afterTool?: boolean, audience = audienceOf(origin),
  ): Promise<TurnResult> {
    verifyInput ??= recipientGuard(this.options.stateDir, origin);
    const entry: PendingPrompt = {
      promptId, text, origin, ...conversationSource(origin), admittedAt: new Date().toISOString(),
      order: this.admitted++,
      ...(afterTool ? { afterTool } : {}),
      ...(audience ? { audience } : {}),
      // The one text the native session runs as an operation instead of a turn.
      command: text.trim() === '/compact',
      ...(releaseGuard ? { releaseGuard } : {}),
      ...(verifyInput ? { verifyInput } : {}),
    };
    this.pendingPrompts.push(entry);
    const step = this.promptTail.then(() => this.release(entry));
    this.promptTail = step.then(() => undefined, () => undefined);
    // A joined message is answered when its turn ends, not after prompts queued before it.
    return new Promise((resolve, reject) => { entry.finish = resolve; step.then(resolve, reject); });
  }

  /**
   * The turn boundary: the first waiting prompt to get here synchronously
   * takes every pending prompt delivered with it into one turn. A prompt
   * admitted afterwards stays pending for the next boundary, and a step whose
   * prompt was already taken reports that turn's result.
   */
  private release(entry: PendingPrompt): Promise<TurnResult> {
    if (entry.joining) return entry.joining.then(result => result ?? this.release(entry));
    if (entry.released) return entry.released;
    const refused = refuseAtRelease(
      this.pendingPrompts, entry, Boolean(this.threadId && this.transport.isAlive()));
    if (refused) {
      this.conversation.appendSafe({
        kind: 'turn.completed', sessionGeneration: this.sessionGeneration,
        promptId: entry.promptId, turnId: entry.promptId,
        payload: { outcome: 'cancelled', stopReason: RELEASE_GUARD_REFUSED },
      });
      entry.released = Promise.resolve(refused);
      return entry.released;
    }
    const members = takeBatch(this.pendingPrompts, entry);
    for (const member of members) this.sharedTurns.set(member.promptId, members[0]!.promptId);
    const run = this.runPrompt(members).finally(() => {
      for (const member of members) this.sharedTurns.delete(member.promptId);
    });
    for (const member of members) member.released = run;
    return run;
  }

  async submitPrompt(text: string, options: SubmitPromptOptions = {}): Promise<TurnResult> {
    try { return await (await this.queuePrompt(text, options)).completion; }
    catch (error) {
      if (error instanceof SessionControlError) return turnResult(false, 'failed', error.message);
      throw error;
    }
  }

  readonly liveVoiceSupported = true;

  async interruptPrompt(generation: string, promptId: string): Promise<InterruptOutcome> {
    if (generation !== this.sessionGeneration) throw new Error('session_changed: Agent session changed.');
    if (!this.activeTurn?.promptIds.includes(promptId)) return { state: 'settled' };
    return this.interrupt('local-console');
  }

  async interrupt(source: TurnCancellationSource = 'local-console'): Promise<InterruptOutcome> {
    const active = this.activeTurn;
    if (!active || !this.threadId) return { state: 'settled' };
    if (!active.nativeTurnId) throw new SessionControlError('backend',
      'The operation is still pending without a native turn ID. Cancellation is not confirmed; inspect or restart the agent if it does not progress.');
    active.cancellationSource ??= source;
    this.events.emit('state', { turnId: active.promptId, status: 'running', origin: active.origin });
    this.conversation.appendSafe({
      kind: 'prompt.interrupt_requested', sessionGeneration: this.sessionGeneration,
      promptId: active.promptId, turnId: active.promptId,
      payload: { cancellationSource: source },
    });
    try {
      await this.transport.request('turn/interrupt', {
        threadId: this.threadId, turnId: active.nativeTurnId,
      }, 2_000);
    } catch (error) {
      // A terminal notification can win the race with the interrupt response.
      if (this.activeTurn !== active) return { state: 'settled' };
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      active.settled.then(() => true),
      new Promise<false>(resolveTimeout => {
        timer = setTimeout(
          () => resolveTimeout(false), this.options.interruptSettleMs ?? INTERRUPT_SETTLE_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (settled) return { state: 'settled' };
    this.lastError = CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED;
    this.transport.child.kill('SIGTERM');
    this.clearInterruptForceKill();
    this.interruptForceKill = setTimeout(() => {
      this.interruptForceKill = undefined;
      if (this.activeTurn !== active || !this.transport.isAlive()) return;
      this.options.log(`[${this.options.name}] ${CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED}: `
        + 'app-server ignored SIGTERM; sending SIGKILL');
      this.transport.child.kill('SIGKILL');
    }, this.options.interruptTerminateGraceMs ?? INTERRUPT_TERMINATE_GRACE_MS);
    this.interruptForceKill.unref?.();
    return { state: 'forced', reasonCode: CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED };
  }

  respondPermission(permissionId: string, optionId: string): boolean {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending || !pending.options.some(option => option.optionId === optionId)) return false;
    this.pendingPermissions.delete(permissionId);
    const decision = optionId === 'allow_once' ? 'accept'
      : optionId === 'allow_session' ? 'acceptForSession'
        : optionId === 'cancel' ? 'cancel' : 'decline';
    this.transport.respond(pending.requestId, this.permissionResponse(pending, decision));
    this.resolvePermission(permissionId, pending, decision.startsWith('accept') ? 'allowed' : 'denied',
      'manual', optionId);
    return true;
  }

  respondPermissionV2(
    permissionId: string, optionId: string, sessionGeneration: string,
  ): 'accepted' | 'stale' {
    if (sessionGeneration !== this.sessionGeneration) return 'stale';
    return this.respondPermission(permissionId, optionId) ? 'accepted' : 'stale';
  }

  eventsSince(seq: number): SessionEvent[] { return this.events.since(seq); }
  subscribe(listener: (event: SessionEvent) => void): () => void { return this.events.subscribe(listener); }
  private readonly inputListeners = new Set<(request: HarnessInputRequest) => void>();
  subscribeInputRequests(listener: (request: HarnessInputRequest) => void): () => void {
    this.inputListeners.add(listener);
    return () => { this.inputListeners.delete(listener); };
  }

  /** A pending permission request never depends on an attached controller: it waits for the Owner (D6). */
  setControllerAttached(_attached: boolean): void {}

  exitResult(): ExitRecord | null { return this.exit ?? this.transport.exitResult(); }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.clearInterruptForceKill();
    this.cancelTerminalReconciliation();
    for (const [id, pending] of [...this.pendingPermissions])
      this.endPermission(id, pending, 'the session closed while this request was pending');
    if (this.activeTurn)
      this.finishTurn('failed', 'Codex app-server session closed');
    this.readiness = 'failed';
    this.conversation.appendSafe({
      kind: 'session.state', sessionGeneration: this.sessionGeneration,
      payload: { status: 'offline' },
    });
    this.conversation.close();
    await this.transport.close();
    this.observation.publish();
  }

  taskNoticeBinding():TaskNoticeBinding|undefined {
    return this.activeTurn&&this.threadId?{sessionGeneration:this.sessionGeneration,acpSessionId:this.threadId,promptId:this.activeTurn.promptId}:undefined;
  }
  recordTaskCreated(binding:TaskNoticeBinding,notice:TaskCreatedNotice):void {appendTaskCreated(this.conversation,binding,notice);}
  recordStatusNotices(entries:StatusLedgerEntry[]):number {return appendStatusNotices(this.conversation,{sessionGeneration:this.sessionGeneration,acpSessionId:this.threadId},entries);}

  conversationPage(request: { after?: string; limit?: number } = {}): ConversationHandlePage {
    const floor = Number(this.conversationStartCursor ?? 0);
    const requested = Number(request.after ?? 0);
    let after = String(Math.max(Number.isSafeInteger(floor) ? floor : 0,
      Number.isSafeInteger(requested) ? requested : 0));
    const limit = Math.min(Math.max(request.limit ?? 200, 1), 1_000);
    let page = this.conversation.page({ after, limit });
    let visible = page.events.filter(event => this.currentEvent(event));
    while (!visible.length && page.hasMore && page.nextCursor && page.nextCursor !== after) {
      after = page.nextCursor;
      page = this.conversation.page({ after, limit });
      visible = page.events.filter(event => this.currentEvent(event));
    }
    return { ...page, events: visible, snapshot: this.conversationSnapshot() };
  }

  subscribeConversationFailure(listener: (generation: string) => void) {
    return this.conversation.subscribeFailure(listener);
  }

  conversationReplayAvailable(expectedGeneration: string): boolean {
    return expectedGeneration === this.sessionGeneration && this.conversation.generationDurable(expectedGeneration);
  }

  replayConversation(request: import('./conversation-replay.js').ConversationReplayRequest) {
    if (request.expectedGeneration !== this.sessionGeneration) throw new Error('session generation changed');
    return this.conversation.replay(request);
  }

  observeConversation(listener: (state: ConversationObservationState) => void) {
    return this.observation.observe(listener);
  }

  personalLedger(){return this.conversation.personalLedger()}
  personalProgress(key:string){return this.conversation.personalProgress(key)}
  private readonly messages = new TurnMessages(() => this.events.emit('message_activity'));
  observeMessages(turn: readonly string[], source: MessageSource) {
    if (turn === this.activeTurn?.promptIds && this.isAlive()) this.messages.accept(turn,source);
  }
  personalPromptIds(){return this.activeTurn?.promptIds??[]}
  appResultChannel() {
    return this.isAlive() ? this.messages.appResultChannel(this.activeTurn) : undefined;
  }
  private captureObservation(): Omit<ConversationObservationState, 'stateRevision'> {
    const snapshot = this.snapshot();
    return {
      ...this.conversationSnapshot(),
      ...pendingInventory(this.pendingPrompts),
      ledgerBarrier: Number(this.conversation.lastCursor() ?? 0),
      alive: snapshot.alive,
      readiness: snapshot.alive ? snapshot.readiness : 'offline',
      activePromptIds: [...(this.activeTurn?.promptIds ?? [])],
      pendingPermissions: [...this.pendingPermissions].flatMap(([permissionId, pending]) =>
        pending.presented ? [{ permissionId, ...pending.presented }] : []),
      commands: [{ name: 'compact', description: textBlock('Compact session context') }],
      runtimeModel: snapshot.runtimeModel,
      reasoningEffort: snapshot.reasoningEffort,
      permissionMode: snapshot.permissionMode,
      currentAccess:currentPermission(snapshot),
    };
  }

  conversationSnapshot(): ConversationSnapshot {
    return {
      sessionGeneration: this.sessionGeneration,
      readiness: this.isAlive() ? this.readiness : 'offline',
      queueDepth: this.queueDepth,
      ...pendingInventory(this.pendingPrompts),
      pendingPermissionIds: [...this.pendingPermissions.keys()],
      ...(this.conversation.degraded ? { historyDegraded: true } : {}),
    };
  }

  subscribeConversation(listener: (event: ConversationEventV1) => void): () => void {
    return this.conversation.subscribe(event => { if (this.currentEvent(event)) listener(event); });
  }

  submitPromptBrowser(command: SubmitPromptCommand): Promise<PromptReceipt> {
    return submitConsolePrompt(this, this.conversation, this.conversationSnapshot(), command);
  }
  submitLocalPrompt(command: LocalPromptCommand): Promise<PromptReceipt> {
    return submitConsolePrompt(this, this.conversation, this.conversationSnapshot(), { ...command, source: 'local_console' });
  }

  /** Codex may default an account to automatic review; a role that asks names the Owner's own review. */
  private approvals(): JsonObject {
    return { approvalPolicy: this.options.approvalPolicy,
      ...(this.options.approvalPolicy === 'untrusted' ? { approvalsReviewer: 'user' } : {}) };
  }

  private async initialize(): Promise<void> {
    await this.transport.request('initialize', {
      clientInfo: { name: 'ours-fleet', title: 'ours-fleet', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.transport.notify('initialized');
    const persisted = this.options.mode === 'resume' && existsSync(this.threadFile)
      ? readFileSync(this.threadFile, 'utf8').trim() : '';
    if (this.options.requireResume && !persisted) throw new Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
    const common: JsonObject = {
      cwd: this.options.cwd,
      ...this.approvals(),
      sandbox: this.options.sandbox,
      model: this.options.model ?? null,
      config: this.options.config ?? {},
      runtimeWorkspaceRoots: [this.options.cwd, ...(this.options.addDirs ?? []).map(path =>
        isAbsolute(path) ? path : resolve(this.options.cwd, path))],
    };
    // A partial selector override resets the other selector to the harness
    // default. Restore the pair first, then apply role pins at turn/start.
    if (persisted) {
      const config = { ...this.options.config };
      // Unlike ACP this transport does not pass through the Fleet proxy.
      // Newer Codex can silently keep the old provider after config.toml changes.
      let provider: unknown = config.model_provider;
      if (provider == null) {
        const response = await this.transport.request<JsonObject>('config/read', {
          includeLayers: false, cwd: this.options.cwd,
        });
        if (!isObject(response.config)) throw new Error(CODEX_RESUME_RETRY);
        provider = response.config.model_provider;
      }
      if (provider != null) {
        if (!string(provider)?.trim()) throw new Error(CODEX_RESUME_RETRY);
        const { thread } = await this.transport.request<JsonObject>('thread/read', {
          threadId: persisted, includeTurns: false,
        });
        if (!isObject(thread) || thread.id !== persisted || !string(thread.modelProvider)?.trim())
          throw new Error(CODEX_RESUME_RETRY);
        if (thread.modelProvider !== provider) throw new Error(CODEX_RESUME_PROVIDER_ERROR);
        delete config.model_provider;
      }
      delete config.model_reasoning_effort;
      common.config = config;
      common.model = null;
    }
    const response = persisted
      ? await this.transport.request<JsonObject>('thread/resume', {
          threadId: persisted, ...common, excludeTurns: true,
        })
      : await this.transport.request<JsonObject>('thread/start', {
          ...common, ephemeral: false, historyMode: 'paginated', threadSource: 'ours-fleet',
        });
    const thread = isObject(response.thread) ? response.thread : undefined;
    this.threadId = string(thread?.id);
    if (!this.threadId) throw new Error('Codex app-server did not return a thread id');
    if (this.options.requireResume && this.threadId !== persisted) throw new Error('TASK_CONTEXT_RESUME_MISMATCH');
    if (!persisted) this.options.evidence?.created(this.threadId);
    if (persisted!==this.threadId)
      replaceFileAtomically(this.threadFile, this.threadId + '\n', 0o600, {}, { durable: true });
    if (persisted && this.threadId===persisted) {
      try{
        const saved=this.modelStorage(persisted).read();
        if(saved){
          const fields=appServerSettings(await boundedSetting(this.offeredSettings()),saved,()=>{}).fields;
          if(fields.some(f=>f.value&&!f.options.some(o=>o.value===f.value)))this.modelWarning='saved_unavailable';
          else this.override=saved;
        }
      }catch{this.modelWarning='saved_unconfirmed';}
    }
    this.acknowledged={model:string(response.model),effort:string(response.reasoningEffort)};
    const model = this.override?.model ?? this.options.model ?? string(response.model);
    if (model) this.runtimeModel = { value: model };
    const effort = this.override?this.override.effort:this.options.effort ?? string(response.reasoningEffort);
    if (effort) this.reasoningEffort = { value: effort };
    this.readiness = 'idle';
    this.events.emit('state', { status: 'idle', text: `Codex thread ${this.threadId}` });
    this.conversation.appendSafe({
      kind: 'capabilities.updated', sessionGeneration: this.sessionGeneration,
      payload: { commands: [{ name: 'compact', description: textBlock('Compact session context') }] },
    });
    this.conversation.appendSafe({
      kind: 'session.state', sessionGeneration: this.sessionGeneration,
      payload: { status: 'idle' },
    });
    this.observation.publish();
  }

  private recoverOpenPrompts(): void {
    recoverPrompts(this.conversation, this.sessionGeneration, recovered => {
      if (this.options.deferRecoveredPrompts) this.deferredRecovered.push(recovered);
      else this.dispatchRecovered(recovered);
    });
  }

  /** Dispatch recovered prompts once the caller's control plane is listening. */
  activateRecoveredPrompts(): void {
    for (const recovered of this.deferredRecovered.splice(0)) this.dispatchRecovered(recovered);
  }

  private dispatchRecovered({ promptId, text, origin }: { promptId: string; text: string; origin?: PromptOrigin }): void {
    this.queueDepth++;
    const run = this.enqueue(promptId, text, origin);
    this.observation.publish();
    void run.finally(() => { this.queueDepth = Math.max(0, this.queueDepth - 1); this.observation.publish(); });
  }

  private admit(
    promptId: string, text: string, queuedBehind: number, options: SubmitPromptOptions,
  ): void {
    admitPrompt(this.conversation, this.options, this.sessionGeneration, promptId, text, queuedBehind,
      options, textBlock);
  }

  private async runPrompt(members: PendingPrompt[]): Promise<TurnResult> {
    const { text, promptId, origin } = members[0]!;
    if (!this.threadId || !this.transport.isAlive())
      return turnResult(false, 'failed', this.lastError ?? 'Codex app-server session is offline');
    let settle!: (result: TurnResult) => void;
    const settled = new Promise<TurnResult>(resolveResult => { settle = resolveResult; });
    const active: ActiveTurn = {
      promptId, origin, output: '', settled, settle, memberCount: members.length, audiences: members.flatMap(member => member.audience ?? []), compaction: text.trim() === '/compact',
      promptIds: TurnMessages.promptIds(members),
      console: members.some(member => member.origin?.kind === 'owner-admin-console'),
    };
    this.activeTurn = active;
    this.finalAnswerObserved = false;
    this.activeItems.clear();
    this.readiness = 'running';
    this.observation.publish();
    this.events.emit('state', { turnId: promptId, status: 'running', origin });
    try {
      // A dispatch without durable starts can be mistaken for an unstarted
      // queue after a crash. Persist every member before touching the adapter.
      for (const member of members) member.verifyInput?.();
      members.forEach((member, index) => this.conversation.append({
        kind: 'prompt.started', sessionGeneration: this.sessionGeneration,
        promptId: member.promptId, turnId: promptId, source: conversationSource(member.origin).source,
        payload: members.length > 1 ? { batch: { turnId: promptId, index, size: members.length } } : {},
      }));
      this.options.evidence?.beforePrompt(this.threadId);
      if (text.trim() === '/compact') {
        // The acknowledgement is not completion. Standard turn notifications
        // settle the same queued prompt and durable browser receipt.
        await this.transport.request('thread/compact/start', { threadId: this.threadId });
        return await settled;
      }
      const response = await this.transport.request<JsonObject>('turn/start', {
        threadId: this.threadId,
        // One unchanged user text item per admitted prompt, in admission order.
        input: members.map(member => ({ type: 'text', text: member.text, text_elements: [] })),
        ...this.approvals(),
        model: this.override?.model ?? this.options.model ?? null,
        effort: (this.override?this.override.effort:this.options.effort) ?? null,
        ...(nativeBatchAdditionalContext(members)
          ? { additionalContext: nativeBatchAdditionalContext(members) } : {}),
      });
      const turn = isObject(response.turn) ? response.turn : undefined;
      active.nativeTurnId ??= string(turn?.id);
      this.human.poke();
      if (!active.nativeTurnId) throw new Error('Codex app-server did not return a turn id');
      this.scheduleTerminalReconciliation();
      return await settled;
    } catch (error) {
      if (this.activeTurn === active)
        this.finishTurn('failed', error instanceof Error ? error.message : String(error));
      return await settled;
    }
  }

  private async steer(
    text: string, expectedTurnId: string, origin?: PromptOrigin,
  ): Promise<TurnResult> {
    if (this.activeTurn) TurnMessages.invalidateChannel(this.activeTurn.promptIds);
    if (!this.threadId) return turnResult(false, 'failed', 'Codex thread is unavailable');
    try {
      this.options.evidence?.beforePrompt(this.threadId);
      await this.transport.request('turn/steer', {
        threadId: this.threadId, expectedTurnId,
        input: [{ type: 'text', text, text_elements: [] }],
        ...(nativePromptAdditionalContext(origin)
          ? { additionalContext: nativePromptAdditionalContext(origin) } : {}),
      });
      return turnResult(true, 'inconclusive', 'injected');
    } catch (error) {
      return turnResult(false, 'failed', error instanceof Error ? error.message : String(error));
    }
  }

  private joinableTurn(): ActiveTurn | undefined {
    const turn = this.activeTurn;
    return turn?.nativeTurnId && !turn.compaction && !this.closing && this.threadId && this.transport.isAlive() ? turn : undefined;
  }

  private humanDelivery(): HumanDelivery<ActiveTurn> {
    const session = this;
    return new HumanDelivery({
      pending: this.pendingPrompts, sharedTurns: this.sharedTurns,
      get store() { return session.conversation; },
      ids: () => ({ sessionGeneration: this.sessionGeneration }),
      turnId: turn => turn.promptId,
      joinable: () => this.joinableTurn(),
      // turn/steer never disturbs a running tool: Codex itself reads the input right after it.
      atBoundary: () => true,
      boundaryTimeoutMs: 0,
      join: (turn, members) => this.joinTurn(turn, members),
      changed: () => this.observation.publish(),
      log: line => this.options.log(`[${this.options.name}] ${line}`),
    });
  }

  private async joinTurn(turn: ActiveTurn, members: PendingPrompt[]): Promise<JoinOutcome> {
    const context = nativeBatchAdditionalContext(members);
    // Throws before anything is sent, so the message is certainly not in the turn.
    try { this.options.evidence?.beforePrompt(this.threadId!); }
    catch (error) { return { state: 'refused', reason: error instanceof Error ? error.message : String(error) }; }
    try {
      await this.transport.request('turn/steer', {
        threadId: this.threadId, expectedTurnId: turn.nativeTurnId,
        input: members.map(member => ({ type: 'text', text: member.text, text_elements: [] })),
        ...(context ? { additionalContext: context } : {}),
      });
      return { state: 'joined' };
    } catch (error) {
      // A control error means no answer arrived; anything else is the server's refusal.
      return { state: error instanceof SessionControlError ? 'uncertain' : 'refused',
        reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private notification(method: string, params: JsonObject): void {
    if (string(params.threadId) && this.threadId && params.threadId !== this.threadId) return;
    this.lastUpdateAt = new Date().toISOString();
    switch (method) {
      case 'turn/started': {
        const turn = isObject(params.turn) ? params.turn : undefined;
        if (this.activeTurn) this.activeTurn.nativeTurnId ??= string(turn?.id);
        break;
      }
      case 'turn/completed': {
        const turn = isObject(params.turn) ? params.turn : {};
        const turnId = string(turn.id);
        if (!this.activeTurn || (turnId && this.activeTurn.nativeTurnId
            && turnId !== this.activeTurn.nativeTurnId)) break;
        this.activeTurn.nativeTurnId ??= turnId;
        const error = isObject(turn.error) ? string(turn.error.message) : undefined;
        this.finishTurn(outcomeFor(turn.status), error ?? string(turn.status));
        break;
      }
      case 'item/started':
        if (this.isActiveNotification(params) && isObject(params.item)) this.itemStarted(params.item);
        break;
      case 'item/completed':
        if (this.isActiveNotification(params) && isObject(params.item)) this.itemCompleted(params.item);
        break;
      case 'item/agentMessage/delta':
        if (this.isActiveNotification(params)) this.messageDelta(params);
        break;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (this.isActiveNotification(params)) this.thoughtDelta(params);
        break;
      case 'turn/plan/updated':
        if (this.isActiveNotification(params)) this.planUpdated(params);
        break;
      case 'serverRequest/resolved':
        this.serverRequestResolved(params);
        break;
      case 'warning':
      case 'configWarning': {
        const message = string(params.message) ?? string(params.summary);
        if (message) this.options.log(`[${this.options.name}] codex app-server: ${message}`);
        break;
      }
      case 'error': {
        const reported = isObject(params.error) ? string(params.error.message) : undefined;
        const error = reported && internalTurn(this.activeTurn) ? INTERNAL_FAILURE : reported;
        if (error) {
          this.lastError = error;
          this.events.emit('error', { turnId: this.activeTurn?.promptId, text: error });
          this.conversation.appendSafe({
            kind: 'error', sessionGeneration: this.sessionGeneration,
            promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId,
            payload: { message: error },
          });
        }
        break;
      }
      case 'thread/status/changed': {
        const status = isObject(params.status) ? string(params.status.type) : undefined;
        if (status === 'systemError') {
          this.lastError = 'Codex thread entered systemError';
          this.cancelTerminalReconciliation();
          if (this.activeTurn) this.finishTurn('failed', this.lastError, true);
          else {
            this.readiness = 'failed';
            this.events.emit('state', { status: 'failed', text: this.lastError });
          }
          this.terminateFailedTransport(this.lastError);
          break;
        }
        if (status === 'idle' && this.activeTurn) {
          this.scheduleTerminalReconciliation();
        }
        break;
      }
      default:
        break;
    }
  }

  private itemStarted(item: JsonObject): void {
    const id = string(item.id);
    if (!id) return;
    this.activeItems.add(id);
    if (item.type === 'agentMessage') {
      const phase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : undefined;
      if (phase) this.itemPhases.set(id, phase);
      if (phase !== 'final_answer') {
        this.finalAnswerObserved = false;
        this.cancelTerminalReconciliation();
      }
      return;
    }
    this.finalAnswerObserved = false;
    this.cancelTerminalReconciliation();
    const tool = toolItem(item);
    if (!tool) return;
    this.activeTools.add(id);
    const scheduled = this.activeTurn?.origin?.kind === 'self-reminder';
    this.events.emit('tool_call', {
      turnId: this.activeTurn?.promptId, origin: this.activeTurn?.origin,
      toolCallId: scheduled ? 'scheduled-loop-tool' : id,
      title: scheduled ? 'scheduled-loop tool' : tool.title,
      status: tool.status ?? 'inProgress',
    });
    this.recordTool(item, true);
  }

  private itemCompleted(item: JsonObject): void {
    const id = string(item.id);
    if (!id) return;
    this.activeItems.delete(id);
    if (item.type === 'agentMessage') {
      const phase = item.phase === 'commentary' || item.phase === 'final_answer'
        ? item.phase : this.itemPhases.get(id);
      if (phase) this.itemPhases.set(id, phase);
      const complete = string(item.text) ?? '';
      const emitted = this.itemText.get(id) ?? '';
      if (complete.length > emitted.length && complete.startsWith(emitted))
        this.emitMessage(id, complete.slice(emitted.length), phase);
      if (phase === 'final_answer' && complete.length > 0) {
        this.finalAnswerObserved = true;
        this.scheduleTerminalReconciliation();
      }
      return;
    }
    const tool = toolItem(item);
    if (!tool) return;
    this.activeTools.delete(id);
    this.human.toolFinished();
    const scheduled = this.activeTurn?.origin?.kind === 'self-reminder';
    this.events.emit('tool_update', {
      turnId: this.activeTurn?.promptId, origin: this.activeTurn?.origin,
      toolCallId: scheduled ? 'scheduled-loop-tool' : id,
      title: scheduled ? 'scheduled-loop tool' : tool.title,
      status: tool.status ?? 'completed',
    });
    this.recordTool(item, false);
    this.scheduleTerminalReconciliation();
  }

  private messageDelta(params: JsonObject): void {
    const id = string(params.itemId);
    const delta = string(params.delta);
    if (!id || delta === undefined) return;
    this.emitMessage(id, delta, this.itemPhases.get(id));
  }

  private emitMessage(
    id: string, delta: string, phase?: 'commentary' | 'final_answer',
  ): void {
    this.itemText.set(id, (this.itemText.get(id) ?? '') + delta);
    const scheduled = this.activeTurn?.origin?.kind === 'self-reminder';
    if (this.activeTurn && phase !== 'commentary') {
      this.activeTurn.output += delta;
      recordJoinedOutput(this.activeTurn, delta);
    }
    this.events.emit('agent_text', {
      turnId: this.activeTurn?.promptId, origin: this.activeTurn?.origin,
      text: scheduled ? SCHEDULED_REDACTION : delta,
      messageId: id, ...(phase ? { messagePhase: phase } : {}),
    });
    this.conversation.appendSafe({
      kind: 'message.chunk', sessionGeneration: this.sessionGeneration,
      sourceSessionId: this.threadId,
      promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId,
      messageId: id, source: 'agent',
      ...outputFeedFields(this.activeTurn),
      payload: {
        role: 'assistant', content: textBlock(delta,
          scheduled ? SCHEDULED_REDACTION : undefined),
      },
    });
  }

  private thoughtDelta(params: JsonObject): void {
    const delta = string(params.delta);
    if (delta === undefined) return;
    const scheduled = this.activeTurn?.origin?.kind === 'self-reminder';
    this.events.emit('thought', {
      turnId: this.activeTurn?.promptId, origin: this.activeTurn?.origin,
      text: scheduled ? SCHEDULED_REDACTION : delta,
    });
    this.conversation.appendSafe({
      kind: 'thought.chunk', sessionGeneration: this.sessionGeneration,
      promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId,
      messageId: string(params.itemId), source: 'agent',
      payload: { content: textBlock(delta, scheduled ? SCHEDULED_REDACTION : undefined) },
    });
  }

  private planUpdated(params: JsonObject): void {
    const plan = Array.isArray(params.plan) ? params.plan : [];
    this.conversation.appendSafe({
      kind: 'plan.replace', sessionGeneration: this.sessionGeneration,
      promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId, source: 'agent',
      payload: { entries: plan.filter(isObject).map(entry => ({
        content: textBlock(string(entry.step) ?? string(entry.content) ?? '',
          internalTurn(this.activeTurn) ? SCHEDULED_REDACTION : undefined),
        priority: 'medium' as const,
        status: entry.status === 'completed' ? 'completed' as const
          : entry.status === 'inProgress' ? 'in_progress' as const : 'pending' as const,
      })) },
    });
  }

  private recordTool(item: JsonObject, snapshot: boolean): void {
    const id = string(item.id);
    const tool = toolItem(item);
    if (!id || !tool) return;
    const scheduled = this.activeTurn?.origin?.kind === 'self-reminder';
    this.conversation.appendSafe({
      kind: 'tool.upsert', sessionGeneration: this.sessionGeneration,
      promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId,
      toolCallId: scheduled ? 'scheduled-loop-tool' : id, source: 'agent',
      payload: {
        toolCallId: scheduled ? 'scheduled-loop-tool' : id, snapshot,
        title: scheduled ? 'scheduled-loop tool' : tool.title, status: tool.status,
        kind: string(item.type),
        ...(!scheduled ? codexToolFields(item) : {}),
      },
    });
  }

  private finishTurn(outcome: TurnOutcome, detail?: string, sessionFailed = false): void {
    const active = this.activeTurn;
    if (!active) return;
    if (outcome === 'failed' && internalTurn(active)) detail = INTERNAL_FAILURE;
    // A request still pending when its turn really ends (completion, interrupt, failure) ends with it: recorded as
    // cancelled, never as anyone's answer (D6). Settled while the turn is current so the record names it.
    for (const [id, pending] of [...this.pendingPermissions])
      this.endPermission(id, pending, 'the turn ended while this request was pending');
    this.cancelTerminalReconciliation();
    this.clearInterruptForceKill();
    this.activeTurn = undefined;
    this.readiness = !sessionFailed && this.transport.isAlive() && !this.closing ? 'idle' : 'failed';
    this.activeTools.clear();
    this.activeItems.clear();
    this.itemPhases.clear();
    this.itemText.clear();
    this.finalAnswerObserved = false;
    const result = turnResult(true, outcome, detail, active.output, active.cancellationSource);
    this.events.emit('turn_stop', {
      turnId: active.promptId, origin: active.origin, stopReason: detail ?? outcome,
      cancellationSource: active.cancellationSource,
    });
    this.events.emit('state', { status: this.readiness });
    const payload = {
      outcome, ...(detail ? { stopReason: detail } : {}),
      ...(active.cancellationSource ? { cancellationSource: active.cancellationSource } : {}),
    };
    // Every member closes with the shared outcome, so none is left waiting.
    // Messages that joined later follow them in the list and close under their own origin.
    for (const member of active.promptIds.slice(0, active.memberCount)) this.conversation.appendSafe({
      kind: 'turn.completed', sessionGeneration: this.sessionGeneration,
      promptId: member, turnId: active.promptId,
      ...feedReplyFields(active.origin),
      payload,
    });
    this.ownerSteers.complete(active.promptId, payload);
    this.human.finish(active, payload);
    this.observation.publish();
    active.settle(result);
  }

  /**
   * Some supported Codex versions can persist a completed turn without
   * emitting `turn/completed`. Reconcile only an exact, quiescent final-answer
   * candidate against the app-server's authoritative thread snapshot.
   */
  private scheduleTerminalReconciliation(): void {
    this.cancelTerminalReconciliation();
    if (!this.terminalCandidate()) return;
    this.terminalReconcile = setTimeout(() => {
      this.terminalReconcile = undefined;
      void this.reconcileTerminal();
    }, this.options.terminalReconcileQuietMs ?? TERMINAL_RECONCILE_QUIET_MS);
    this.terminalReconcile.unref?.();
  }

  private terminalCandidate(): boolean {
    return Boolean(this.activeTurn?.nativeTurnId && this.finalAnswerObserved
      && this.activeItems.size === 0 && this.pendingPermissions.size === 0
      && !this.terminalReconcileInFlight && !this.closing && this.transport.isAlive());
  }

  private async reconcileTerminal(): Promise<void> {
    if (!this.terminalCandidate() || !this.threadId || !this.activeTurn?.nativeTurnId) return;
    const active = this.activeTurn;
    const turnId = active.nativeTurnId;
    this.terminalReconcileInFlight = true;
    try {
      const response = await this.transport.request<JsonObject>('thread/read', {
        threadId: this.threadId, includeTurns: true,
      }, this.options.terminalReconcileRequestTimeoutMs
        ?? TERMINAL_RECONCILE_REQUEST_TIMEOUT_MS);
      if (this.activeTurn !== active || !this.finalAnswerObserved) return;
      const thread = isObject(response.thread) ? response.thread : undefined;
      const turns = thread && Array.isArray(thread.turns) ? thread.turns : [];
      const turn = turns.find(candidate => isObject(candidate) && candidate.id === turnId);
      if (!isObject(turn)) return;
      const status = string(turn.status);
      const threadStatus = thread && isObject(thread.status) ? string(thread.status.type) : undefined;
      const terminal = status === 'completed' || status === 'failed' || status === 'interrupted';
      if (!terminal && threadStatus !== 'idle') return;
      const error = isObject(turn.error) ? string(turn.error.message) : undefined;
      const outcome = terminal ? outcomeFor(status) : 'completed';
      this.options.log(`[${this.options.name}] inferred missing turn/completed after `
        + `authoritative reconciliation (${this.threadId}/${turnId})`);
      this.finishTurn(outcome, error ?? (terminal ? status : 'inferred missing turn/completed'));
    } catch (error) {
      if (this.activeTurn === active && this.transport.isAlive())
        this.options.log(`[${this.options.name}] Codex terminal reconciliation failed: `
          + `${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.terminalReconcileInFlight = false;
      if (this.activeTurn === active) this.scheduleTerminalReconciliation();
    }
  }

  private cancelTerminalReconciliation(): void {
    if (this.terminalReconcile) clearTimeout(this.terminalReconcile);
    this.terminalReconcile = undefined;
  }

  private clearInterruptForceKill(): void {
    if (this.interruptForceKill) clearTimeout(this.interruptForceKill);
    this.interruptForceKill = undefined;
  }

  private terminateFailedTransport(reason: string): void {
    if (!this.transport.isAlive()) return;
    this.transport.child.kill('SIGTERM');
    if (!this.transport.isAlive()) return;
    this.clearInterruptForceKill();
    this.interruptForceKill = setTimeout(() => {
      this.interruptForceKill = undefined;
      if (!this.transport.isAlive()) return;
      this.options.log(`[${this.options.name}] ${reason}; app-server ignored SIGTERM; sending SIGKILL`);
      this.transport.child.kill('SIGKILL');
    }, this.options.interruptTerminateGraceMs ?? INTERRUPT_TERMINATE_GRACE_MS);
    this.interruptForceKill.unref?.();
  }

  private serverRequest(method: string, id: RequestId, params: JsonObject): void {
    if (string(params.threadId) && this.threadId && params.threadId !== this.threadId) {
      this.transport.respondError(id, -32602, 'request belongs to another thread');
      return;
    }
    if (method === 'item/commandExecution/requestApproval'
        || method === 'item/fileChange/requestApproval'
        || method === 'item/permissions/requestApproval') {
      this.requestPermission(method, id, params);
      return;
    }
    if (method === 'currentTime/read') {
      this.transport.respond(id, { currentTimeAt: Math.floor(Date.now() / 1_000) });
      return;
    }
    if (method === 'mcpServer/elicitation/request') {
      if (!codexConfirmation(params)) {
        this.options.log(`[${this.options.name}] codex app-server: unsupported MCP elicitation form`);
        this.transport.respond(id, { action: 'decline', content: null, _meta: null });
        return;
      }
      this.requestPermission(method, id, params);
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      // Codex gets no answers, never invented ones. The questions go to the Owner as statuses, answered by a later message.
      this.transport.respond(id, { answers: {} });
      const request = inputRequest(params);
      this.options.log(`[${this.options.name}] codex app-server: requestUserInput returned no answers; ${request?.questions.length ?? 0} question(s) passed on`);
      if (request) for (const listener of this.inputListeners) {
        try { listener(request); } catch { this.options.log(`[${this.options.name}] codex app-server: a question could not be passed on`); }
      }
      return;
    }
    this.transport.respondError(id, -32601, `unsupported Codex server request: ${method}`);
  }

  private requestPermission(
    method: PendingPermission['method'], requestId: RequestId, params: JsonObject,
  ): void {
    const permissionId = randomUUID();
    const toolCallId = string(params.itemId) ?? randomUUID();
    const available = Array.isArray(params.availableDecisions)
      ? params.availableDecisions.filter(value => typeof value === 'string') as string[] : [];
    const options = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once', native: 'accept' },
      { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always', native: 'acceptForSession' },
      { optionId: 'deny_once', name: 'Deny', kind: 'reject_once', native: 'decline' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once', native: 'cancel' },
    ].filter(option => method === 'mcpServer/elicitation/request'
      ? option.optionId !== 'allow_session'
      : method === 'item/fileChange/requestApproval'
      || method === 'item/permissions/requestApproval'
      || !available.length || available.includes(option.native))
      .map(({ native: _native, ...option }) => option);
    const pending: PendingPermission = {
      requestId, method, toolCallId, options,
      ...(method === 'item/permissions/requestApproval' && isObject(params.permissions)
        ? { requestedPermissions: params.permissions } : {}),
    };

    // D6: Fleet never settles a request Codex raised. `approval` only selects Codex's native approval policy and
    // sandbox, which decide whether a request is raised at all; every raised one waits for the Owner.
    // Every other request waits for the Owner, attached console or not, until the turn or session really ends (D6).
    this.readiness = 'awaiting_permission';
    const title = (method === 'mcpServer/elicitation/request'
      ? `${string(params.serverName) ?? 'MCP'}: ${string(params.message) ?? 'Confirmation requested'}`
      : undefined) ?? string(params.command) ?? string(params.reason)
      ?? (method === 'item/fileChange/requestApproval' ? 'Apply file changes'
        : method === 'item/permissions/requestApproval' ? 'Grant additional permissions'
          : 'Run command');
    const presented: PermissionRequestedPayload = { toolCallId, title, options };
    pending.presented = presented;
    this.pendingPermissions.set(permissionId, pending);
    this.events.emit('permission', {
      turnId: this.activeTurn?.promptId, origin: this.activeTurn?.origin,
      permissionId, ...presented, status: 'pending',
    });
    this.conversation.appendSafe({
      kind: 'permission.requested', sessionGeneration: this.sessionGeneration,
      permissionId, promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId,
      toolCallId, payload: presented,
    });
    this.observation.publish();
  }

  private serverRequestResolved(params: JsonObject): void {
    const requestId = typeof params.requestId === 'string' || typeof params.requestId === 'number'
      ? params.requestId : undefined;
    if (requestId === undefined) return;
    const entry = [...this.pendingPermissions].find(([, pending]) =>
      pending.requestId === requestId);
    if (!entry) return;
    const [permissionId, pending] = entry;
    this.pendingPermissions.delete(permissionId);
    this.resolvePermission(permissionId, pending, 'cancelled', 'automatic', undefined, undefined,
      'Codex resolved the native server request externally');
  }

  /**
   * The session is ending with this request still pending: Codex gets a decline so its turn can finish, and the
   * record says the request ended without anyone's answer (cancelled), never that someone denied it.
   */
  private endPermission(permissionId: string, pending: PendingPermission, reason: string): void {
    if (this.pendingPermissions.get(permissionId) === pending)
      this.pendingPermissions.delete(permissionId);
    if (this.transport.isAlive())
      this.transport.respond(pending.requestId, this.permissionResponse(pending, 'decline'));
    this.resolvePermission(permissionId, pending, 'cancelled', 'automatic', undefined, undefined, reason);
  }

  private resolvePermission(
    permissionId: string, pending: PendingPermission, decision: PermissionDecision,
    decisionSource: 'automatic' | 'manual', optionId?: string, policy?: string, reason?: string,
  ): void {
    if (!this.pendingPermissions.size && this.readiness === 'awaiting_permission')
      this.readiness = 'running';
    this.events.emit('permission', {
      turnId: this.activeTurn?.promptId, origin: this.activeTurn?.origin,
      permissionId, toolCallId: pending.toolCallId, status: 'completed', decision,
      decisionSource, optionId, policy, reason,
    });
    this.conversation.appendSafe({
      kind: 'permission.resolved', sessionGeneration: this.sessionGeneration,
      permissionId, promptId: this.activeTurn?.promptId, turnId: this.activeTurn?.promptId,
      toolCallId: pending.toolCallId,
      payload: { decision, decisionSource, ...(optionId ? { optionId } : {}),
        ...(policy ? { policy } : {}), ...(reason ? { reason } : {}) },
    });
    this.observation.publish();
    this.scheduleTerminalReconciliation();
  }

  private currentEvent(event: ConversationEventV1): boolean {
    return event.sessionGeneration === this.sessionGeneration && event.source !== 'agent_replay';
  }

  private isActiveNotification(params: JsonObject): boolean {
    if (!this.activeTurn) return false;
    const turnId = string(params.turnId);
    return !turnId || !this.activeTurn.nativeTurnId || turnId === this.activeTurn.nativeTurnId;
  }

  private permissionResponse(
    pending: PendingPermission, decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel',
  ): JsonObject {
    if (pending.method === 'mcpServer/elicitation/request')
      return confirmationResponse(decision === 'acceptForSession' ? 'accept' : decision);
    if (pending.method !== 'item/permissions/requestApproval') return { decision };
    const requested = pending.requestedPermissions ?? {};
    const permissions: JsonObject = {};
    if (isObject(requested.network)) permissions.network = requested.network;
    if (isObject(requested.fileSystem)) permissions.fileSystem = requested.fileSystem;
    return {
      permissions: decision.startsWith('accept') ? permissions : {},
      scope: decision === 'acceptForSession' ? 'session' : 'turn',
    };
  }

  private transportExited(exit: ExitRecord): void {
    this.clearInterruptForceKill();
    this.cancelTerminalReconciliation();
    this.exit = this.lastError === CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED
      ? { ...exit, detail: `${this.lastError}; ${exit.detail}` } : exit;
    if (!this.closing) {
      this.readiness = 'failed';
      this.lastError ??= `Codex app-server ${this.exit.detail}`;
      this.events.emit('state', { status: 'failed', text: this.lastError });
      this.conversation.appendSafe({
        kind: 'session.state', sessionGeneration: this.sessionGeneration,
        payload: { status: 'failed', detail: this.lastError },
      });
      if (this.activeTurn) this.finishTurn('failed', this.lastError);
    }
    this.observation.publish();
  }

  private fail(error: unknown): void {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.readiness = 'failed';
    this.events.emit('error', { text: this.lastError });
    this.observation.publish();
  }
}
