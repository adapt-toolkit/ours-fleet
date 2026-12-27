import { FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV } from '../fleet-proxy.js';
import { MemberNotStarted, type MemberReview } from './member-review.js';
import { reviewedAddition } from './reviewed-addition.js';
import { requireManualLaunch } from '../application/team-authority.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import { canonicalJson } from '../canonical-json.js';
import { pinSelection } from '../application/session-catalog.js';
import type { FleetConfig, ResolvedRole } from '../config.js';
import { stateRoot } from '../paths.js';
import { allocateTaskMemberNames, getTask, TaskStateError } from './task-state.js';
import { getRoomRecord } from './room-state.js';
import { memberProblems, type MemberProblem } from '../application/member-choice.js';
import { MemberPermissionError, prepareExecutionPlan } from './member-overrides.js';
import { sealTemplateSnapshot } from './templates.js';
import { assertMemberNameAvailable, provisionMembers } from './provision.js';
import type { CoworkAdapter } from './cowork-adapter.js';
import type { TaskLayouts } from '../application/task-layouts.js';
import { EMPTY_TASK_LAYOUT, EMPTY_TASK_ROOM } from './empty-layout.js';
import { binderKey } from '../agent-ours/state.js';
import { privateRuntimeRoot } from '../agent-ours/service.js';
import { tempArchiveForCreationAction } from '../temp-lifecycle.js';
import { allocateLayoutMemberName, layoutOwnedMemberName } from './layout-member-retirement.js';
import { validLayoutKey } from './layout-config.js';

export class MemberAdditionRejected extends TaskStateError {
  readonly accepted = false;
  constructor(
    message: string,
    readonly reason: 'stale_state' | 'invalid_request' = 'invalid_request',
    readonly problem?: MemberProblem,
  ) {
    super(message);
  }
}
function refuse(problem: MemberProblem): never {
  throw new MemberAdditionRejected(memberProblems[problem], 'invalid_request', problem);
}

/** A one-off harness/model/effort for this member only; no Brain is saved. Omitted model/effort keep the harness default. */
export interface ManualBrain { harness: string; session?: string; model?: string; effort?: string }
/** `brain` omitted: the member uses its Agent Template's own Brain, unchanged. */
export interface AddMemberRequest { previewHash?: string; configurationRevision?: string; requestId: string; slot: string; role: string; brain?: string | { inline: ManualBrain }; agentTemplate: string }
const MANUAL_KEYS = ['harness', 'session', 'model', 'effort'];
const text = (v: unknown, max = 128): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
/** No Brain, a saved Brain name, or exactly one manual harness/model/effort. */
export function validMemberBrain(brain: unknown): brain is AddMemberRequest['brain'] {
  if (brain === undefined || text(brain)) return true;
  const inline = (brain as { inline?: unknown } | null)?.inline as Record<string, unknown> | undefined;
  return Boolean(brain) && typeof brain === 'object' && Object.keys(brain as object).join() === 'inline'
    && Boolean(inline) && typeof inline === 'object' && !Array.isArray(inline)
    && Object.keys(inline!).every(key => MANUAL_KEYS.includes(key)) && text(inline!.harness)
    && ['session', 'model', 'effort'].every(key => inline![key] === undefined || text(inline![key]));
}
/** The member override: a saved Brain by name, or the manual triple as this member's own inline Brain. */
function brainOverride(brain: AddMemberRequest['brain']) {
  if (brain === undefined) return {};
  if (typeof brain === 'string') return { brain };
  const { harness, session, model, effort } = brain.inline;
  return { overrides: { brain: { inline: { harness, session: session ?? 'acp',
    ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) } } } };
}
interface Receipt { reason?: MemberNotStarted['reason']; interruptedBeforeLaunch?:true; retryable?:true; target?:string; requestId:string; taskId:string; roleId:string; hash:string; state:'running'|'succeeded'|'attention'|'failed'; error?:string }
const running = new Set<string>();
function pathFor(taskId:string, requestId:string) {
  if (!/^[a-z0-9]{10,40}$/.test(taskId) || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new TaskStateError('Invalid task or request ID');
  return join(stateRoot(),'member-additions',taskId,requestId+'.json');
}
// The receipt belongs to the task's specific room incarnation. Older records
// still carry task and request IDs, but cannot authorize a new launch.
function memberTarget(task: ReturnType<typeof getTask>, layouts?: TaskLayouts) {
  const view = task.layout && layouts?.view(task);
  const mission = view?.rooms.find(room => room.key === EMPTY_TASK_ROOM);
  const classic = !task.layout && task.room_id ? getRoomRecord(task.room_id) : undefined;
  const roomId = mission?.room_id ?? classic?.room_id;
  const cid = mission?.identity_cid ?? classic?.room_identity_cid;
  if (!roomId || !cid || (task.layout
      ? task.layout.name !== EMPTY_TASK_LAYOUT || view?.run_id !== task.layout.run_id
      : classic?.task_id !== task.task_id || cid !== task.room_identity_cid))
    throw new TaskStateError('Member request target is unavailable');
  return createHash('sha256').update(canonicalJson([task.task_id, task.layout?.run_id ?? null, roomId, cid])).digest('hex');
}
export function memberAddition(taskId:string,requestId:string, layouts?: TaskLayouts, expectedHash?: string) {
  const task = getTask(taskId);
  const path=pathFor(taskId,requestId);
  if(!existsSync(path))throw new TaskStateError('Member request not found');
  const receipt=JSON.parse(readFileSync(path,'utf8')) as Receipt;
  const {hash, target, interruptedBeforeLaunch, ...view}=receipt;
  if (receipt.taskId !== taskId || receipt.requestId !== requestId
      || (target !== undefined && memberTarget(task, layouts) !== target))
    throw new TaskStateError('Member request target changed');
  if (expectedHash !== undefined && hash !== expectedHash)
    throw new TaskStateError('Request ID was already used with different settings');
  return receipt.state==='running'&&!running.has(path) ? {...view,state:'attention',error:'The server stopped observing this launch. Inspect the existing agent before any recovery.'} : view;
}
type Selection = Omit<AddMemberRequest, 'requestId' | 'previewHash'>;
export interface MemberPreview {
  harness: string;
  session: string;
  model: string | null;
  effort: string | null;
  fallbacks: string[];
  previewHash: string;
}

function validSelection(r: Selection): boolean {
  return (
    !!r &&
    typeof r.slot === 'string' &&
    /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(r.slot) &&
    [r.role, r.agentTemplate].every((v) => text(v)) &&
    validMemberBrain(r.brain)
  );
}

// Project only model choices. The resolved role (including env, instructions
// and private launch options) never becomes part of the preview response.
export function planMember(taskId: string, r: Selection, cfg: FleetConfig, layouts?: TaskLayouts) {
  if (!validSelection(r))
    throw new MemberAdditionRejected('Check the member name, Role, Agent Template and Brain.');
  const task = getTask(taskId);
  // Only for a preview or a request proven to have no receipt. An existing
  // receipt whose room disappeared must still fail closed as an unknown outcome.
  let target: string;
  try {
    target = memberTarget(task, layouts);
  } catch (error) {
    if (error instanceof TaskStateError) refuse('room_unavailable');
    throw error;
  }
  if (!Object.hasOwn(cfg.agentTemplates ?? {}, r.agentTemplate)) refuse('template_unavailable');
  if (!Object.hasOwn(cfg.rolePresets ?? {}, r.role)) refuse('role_unavailable');
  if (typeof r.brain === 'string' && !Object.hasOwn(cfg.brainPresets ?? {}, r.brain))
    refuse('brain_unavailable');
  const room = !task.layout && task.room_id ? getRoomRecord(task.room_id) : undefined;
  const layout = task.layout?.name === EMPTY_TASK_LAYOUT;
  let resolved: ResolvedRole | undefined;
  try {
    const plan = prepareExecutionPlan(
      {
        name: 'additional-member',
        version: 1,
        description: 'Additional task participant',
        ...(room ? { contract: room.template_snapshot?.contract } : {}),
        members: [
          {
            slot: r.slot,
            role: layout ? r.slot : r.role,
            count: 1,
            agent_template: r.agentTemplate,
          },
        ],
      },
      cfg,
      {
        [r.slot]: {
          role: r.role,
          ...brainOverride(r.brain),
          ...(layout && task.workspace ? { cwd: task.workspace.path } : {}),
        },
      },
      (role) => {
        resolved = role;
      },
    );
    if (!resolved) throw Error('missing role');
    const { harness, session, model, effort, model_chain } = resolved;
    const choice = {
      harness,
      session,
      model: model_chain?.[0] ?? model ?? null,
      fallbacks: model_chain?.slice(1) ?? [],
      effort: effort ?? null,
    };
    const account = pinSelection([harness]);
    const previewHash = createHash('sha256')
      .update(
        canonicalJson({
          target,
          slot: r.slot,
          role: r.role,
          template: r.agentTemplate,
          brain: r.brain ?? null,
          choice,
          definition: plan.planHash,
          configuration: r.configurationRevision ?? null,
          subscription: account.revision ?? null,
        }),
      )
      .digest('hex');
    return {
      plan,
      target,
      preview: { ...choice, previewHash },
      assertSelected: account.assertSelected,
    };
  } catch (error) {
    refuse(error instanceof MemberPermissionError ? error.problem : 'invalid_member_settings');
  }
}
// A late completion must not replace a different or already settled receipt.
function publishRunning(path: string, receipt: Receipt) {
  const initial = JSON.stringify(receipt) + '\n';
  replaceFileAtomically(path, initial, 0o600);
  publishFleetResourceCommit(path);
  running.add(path);
  return () => {
    try {
      if (readFileSync(path, 'utf8') !== initial) return;
      replaceFileAtomically(path, JSON.stringify(receipt) + '\n', 0o600);
      publishFleetResourceCommit(path);
    } finally {
      running.delete(path);
    }
  };
}

// Called synchronously under task and layout locks. A process that disappeared
// before recording spawn intent cannot own the slot after these checks.
export function settleUnstartedAddition(
  taskId: string,
  runId: string,
  slot: string,
  entry: { request_id: string; hash: string },
  layouts: TaskLayouts,
): void {
  const task = getTask(taskId);
  const path = pathFor(taskId, entry.request_id);
  const receipt = JSON.parse(readFileSync(path, 'utf8')) as Receipt;
  const name = layoutOwnedMemberName(runId, slot);
  if (
    task.layout?.run_id !== runId ||
    task.deletion ||
    task.terminal_intent ||
    task.assistant_intent ||
    !['active', 'review'].includes(task.state) ||
    running.has(path) ||
    receipt.requestId !== entry.request_id ||
    receipt.taskId !== taskId ||
    receipt.hash !== entry.hash ||
    !/^[a-f0-9]{64}$/.test(entry.hash) ||
    receipt.roleId !== name ||
    receipt.target !== memberTarget(task, layouts) ||
    task.member_roles.some((m) => m.name === name) ||
    existsSync(join(privateRuntimeRoot(), 'launches', binderKey('temporary', name) + '.json')) ||
    tempArchiveForCreationAction(name, runId + ':' + slot)
  )
    throw new TaskStateError('Cannot prove the member reservation is unstarted.');
  assertMemberNameAvailable(name);
  // A crash between the receipt and layout writes can resume this cleanup only.
  if (
    receipt.state === 'failed' &&
    receipt.retryable &&
    receipt.reason === 'check_failed' &&
    receipt.interruptedBeforeLaunch === true
  )
    return;
  if (receipt.state !== 'running') throw new TaskStateError('Member addition needs inspection.');
  receipt.state = 'failed';
  receipt.retryable = true;
  receipt.reason = 'check_failed';
  receipt.interruptedBeforeLaunch = true;
  receipt.error = 'The server stopped before launch. No agent started. Refresh and retry.';
  replaceFileAtomically(path, JSON.stringify(receipt) + '\n', 0o600, {}, { durable: true });
  publishFleetResourceCommit(path);
}

interface MemberInputs {
  cfg: FleetConfig;
  cowork?: CoworkAdapter;
  approve?: (preview: MemberPreview) => (() => void) | undefined;
}
export async function requestMemberAddition(input: {
  taskId: string;
  request: AddMemberRequest;
  configPath?: string;
  binPath: string;
  provision?: typeof provisionMembers;
  layouts?: TaskLayouts;
  guard?: () => void;
  prepare: (request: AddMemberRequest) => Promise<MemberInputs>;
}) {
  const { request: r, taskId } = input;
  requireManualLaunch();
  if (!validSelection(r))
    // No receipt lookup has happened yet: this request ID may already be accepted.
    throw new TaskStateError(
      'Slot, Role and Agent Template are required; Brain must be a saved Brain or a harness, model and effort',
    );
  const path = pathFor(taskId, r.requestId);
  const hash = createHash('sha256').update(canonicalJson(r)).digest('hex');
  mkdirSync(join(stateRoot(), 'member-additions', taskId), { recursive: true, mode: 0o700 });
  return withFileLock(path + '.lock', async () => {
    input.guard?.();
    if (existsSync(path)) return memberAddition(taskId, r.requestId, input.layouts, hash);
    // Never re-run an admission check, rebuild the Cowork client or read a
    // possibly edited manifest to discover an already accepted receipt.
    const { cfg, cowork, approve } = await input.prepare(r);
    const { plan, preview, target, assertSelected } = planMember(taskId, r, cfg, input.layouts);
    const recheck = approve?.(preview);
    function review(receipt: Receipt): MemberReview {
      const { roleId } = receipt;
      const expected = JSON.stringify(receipt) + '\n';
      const assertReservation = () => {
        if (
          !running.has(path) ||
          readFileSync(path, 'utf8') !== expected ||
          memberTarget(getTask(taskId), input.layouts) !== target
        )
          throw Error('Member receipt no longer describes this launch.');
      };
      return {
        assertReservation,
        roleId,
        preview: structuredClone(preview),
        guard() {
          requireManualLaunch(
            !!process.env[FLEET_PROXY_STATE_DIR_ENV] || !!process.env[FLEET_PROXY_CALLER_ENV],
          );
          if (!recheck) throw Error('A live Owner request is required.');
          recheck();
          assertSelected();
          const current = getTask(taskId);
          assertReservation();
          if (
            current.assistant_intent ||
            current.deletion ||
            current.terminal_intent ||
            !['active', 'review'].includes(current.state)
          )
            throw Error('Member receipt no longer describes this launch.');
        },
      };
    }
    function failed(receipt: Receipt, error: unknown) {
      if (error instanceof MemberNotStarted) {
        receipt.state = 'failed';
        receipt.retryable = true;
        receipt.reason = error.reason;
        receipt.error = error.message;
      } else {
        receipt.state = 'attention';
        receipt.error =
          'Member launch is not confirmed. Inspect the existing task and agent before recovery.';
      }
    }
    assertSelected();
    input.guard?.();
    const task = getTask(taskId);
    const room = task.room_id && getRoomRecord(task.room_id);
    if (task.layout?.name === EMPTY_TASK_LAYOUT && input.layouts) {
      if (!validLayoutKey(r.slot)) throw new MemberAdditionRejected('Invalid member name');
      const view = input.layouts.view(task);
      if (
        !['active', 'review'].includes(task.state) ||
        task.terminal_intent ||
        task.deletion?.status === 'pending' ||
        view?.rooms.find((room) => room.key === EMPTY_TASK_ROOM)?.state !== 'active' ||
        view.uncertain ||
        view.closing
      )
        throw new MemberAdditionRejected('Adding an agent requires an active task room');
      if (view.participants.some((p) => p.key === r.slot))
        throw new MemberAdditionRejected('This member slot already exists');
      if (r.slot === (cfg.rooms?.owner.role ?? 'Owner'))
        throw new MemberAdditionRejected('A member cannot use the Owner role');
      const definition = Object.values(plan.launchDefinitions)[0];
      const receipt: Receipt = {
        taskId,
        requestId: r.requestId,
        target,
        roleId: allocateLayoutMemberName(task.layout.run_id, r.slot, [
          { label: r.role, source: 'role_override' },
          { label: cfg.agentTemplateRoleRefs?.[r.agentTemplate], source: 'template_ref' },
          { label: r.slot, source: 'participant_key' },
        ]),
        hash,
        state: 'running',
      };
      const finish = publishRunning(path, receipt);
      void input.layouts
        .addMember(task, {
          key: r.slot,
          role: r.slot,
          requestId: r.requestId,
          hash,
          definition,
          review: review(receipt),
        })
        .then(() => {
          receipt.state = 'succeeded';
        })
        .catch((error) => failed(receipt, error))
        .finally(finish)
        .catch(() => {});
      return memberAddition(taskId, r.requestId, input.layouts);
    }
    if (
      !room ||
      !['active', 'review'].includes(task.state) ||
      task.terminal_intent ||
      room.state !== 'active' ||
      room.task_id !== taskId ||
      room.room_identity_cid !== task.room_identity_cid
    )
      throw new MemberAdditionRejected('Adding an agent requires an active task room');
    // Keyed tasks take the next durable role ordinal; unkeyed tasks keep the legacy one-per-slot name.
    const allocationKey = `add:${r.requestId}`;
    const roleId =
      allocateTaskMemberNames(
        taskId,
        [
          {
            allocationKey,
            candidates: [
              { label: r.role, source: 'role_override' },
              { label: cfg.agentTemplateRoleRefs?.[r.agentTemplate], source: 'template_ref' },
              { label: r.role, source: 'room_role' },
              { label: r.slot, source: 'slot' },
            ],
          },
        ],
        assertMemberNameAvailable,
      )?.[0] ?? `${taskId.slice(0, 8)}-${r.slot}-1`;
    if (room.member_seats.some((s) => s.role_name === roleId))
      throw new MemberAdditionRejected('This member slot already exists');
    const template = sealTemplateSnapshot(
      plan.snapshot,
      cfg.agentTemplates ?? {},
      plan.launchDefinitions,
    );
    const receipt: Receipt = {
      taskId,
      requestId: r.requestId,
      roleId,
      hash,
      target,
      state: 'running',
    };
    const reviewedLaunch =
      recheck &&
      reviewedAddition({
        taskId,
        roomId: room.room_id,
        configPath: input.configPath,
        binPath: input.binPath,
        template,
        ...review(receipt),
      });
    const finish = publishRunning(path, receipt);
    void (input.provision ?? provisionMembers)({
      cfg,
      cowork: cowork!,
      configPath: input.configPath,
      binPath: input.binPath,
      taskId,
      roomId: room.room_id,
      template,
      goal: task.title,
      brief: task.brief,
      append: true,
      allocationKey,
      reviewedLaunch,
    })
      .then((result) => {
        const seat = result.member_seats.find((s) => s.role_name === roleId);
        receipt.state =
          seat?.seat_state === 'active' &&
          getTask(taskId).member_roles.some((m) => m.name === roleId)
            ? 'succeeded'
            : 'attention';
        if (receipt.state === 'attention')
          receipt.error =
            'Admission is not confirmed. Inspect the existing launch; no automatic retry was made.';
      })
      .catch((error) => failed(receipt, error))
      .finally(finish)
      .catch(() => {});
    return memberAddition(taskId, r.requestId);
  });
}
