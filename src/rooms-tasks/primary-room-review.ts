import { memberSettings } from './member-review.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { canonicalJson } from '../canonical-json.js';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import { pinSelection } from '../application/session-catalog.js';
import { requireLocalLaunch } from '../application/team-authority.js';
import { configurationFingerprint } from '../application/creation-admission.js';
import type { TaskRoomActor } from '../application/task-room-service.js';
import type { FleetConfig, AgentTemplateDefinition } from '../config.js';
import { getTask } from './task-state.js';
import type { TaskRecord, TemplateSnapshot, RoomOrchestrationRecord } from './types.js';
import { sha256Text } from './member-startup.js';
import { readLaunchSnapshot } from './launch-snapshot.js';
import { reviewedSeat } from './reviewed-addition.js';
import type { MemberReview } from './member-review.js';
import { canonicalAgentLoops, resolveAgentLoops } from '../loops/config.js';

export interface RoomReviewRequest {
  confirmation?: string;
  /** Re-check the authenticated sender on the same connection at the effect boundary. */
  assertOwner?: () => void;
}

export class RoomChoiceRequired extends Error {
  readonly name = 'RoomChoiceRequired';
  constructor(
    readonly confirmation: string,
    lines: string[],
  ) {
    super(
      [
        'Review the room members before starting.',
        ...lines,
        'To accept, repeat this command with --confirm-members=' + confirmation,
      ].join('\n'),
    );
  }
}

const digest = (x: unknown) => sha256Text(canonicalJson(x));
const publicValue = (x: string) => JSON.stringify(x).replace(/[\u202a-\u202e\u2066-\u2069]/gu, '');
// The durable JSON representation omits optional undefined fields.
function unsealed({ launch_snapshot_hash: _, ...plan }: TemplateSnapshot) {
  return JSON.parse(JSON.stringify(plan));
}

export function taskReviewTarget(task: TaskRecord, room?: RoomOrchestrationRecord) {
  return {
    operation: 'task.start' as const,
    task: task.task_id,
    created: task.created_at,
    room: room?.room_id,
    cid: room?.room_identity_cid,
    roomCreated: room?.created_at,
  };
}

export type PrimaryRoomReview = NonNullable<Awaited<ReturnType<typeof reviewPrimaryRoom>>>;

// Only a fresh manual action can use an approved selection. A stored choice
// never authorizes a worker or a proxy. The command supplies the target.
export async function reviewPrimaryRoom(input: {
  /** A direct mission launch already supplies the full plan. Standalone
   * rooms and explicit confirmation codes use the legacy review protocol. */
  mission?: boolean;
  /** A detached worker must hold the accepted start and match its selection. */
  deferred?: { selection: string; assertCurrent: () => void };
  review?: RoomReviewRequest;
  actor: TaskRoomActor;
  cfg: FleetConfig;
  template?: TemplateSnapshot;
  definitions?: Record<string, AgentTemplateDefinition>;
  target:
    | ReturnType<typeof taskReviewTarget>
    | { operation: 'task.create'; title: string; list: string }
    | { operation: 'room.create'; name: string };
  action: object;
}) {
  const { actor, cfg, template, target, action } = input;
  if ((!input.mission && !input.review) || !template?.members.length) return;
  const review = input.review ?? {};
  const direct = input.mission && review.confirmation === undefined;
  const worker = actor.kind === 'internal_worker';
  if (worker && (!direct || !input.deferred || target.operation !== 'task.start'))
    throw Error('A worker cannot originate a member launch.');
  const manual = () => {
    requireLocalLaunch(
      !(
        worker || (actor.kind === 'local_control' && (direct || actor.surface === 'cli')) ||
        (actor.kind === 'authenticated_owner' && !!actor.cid && !!review.assertOwner)
      ),
    );
    input.deferred?.assertCurrent();
    review.assertOwner?.();
  };
  manual();
  const version = direct ? undefined : configurationFingerprint(cfg.files);
  const defs = template.launch_snapshot_hash
    ? readLaunchSnapshot(template.launch_snapshot_hash)
    : (input.definitions ?? cfg.agentTemplates);
  // Some pre-snapshot rooms only have a per-slot template fingerprint.
  // Keep the freshly reviewed matching material in this command alone.
  const legacy = new Map<string, AgentTemplateDefinition>();
  const choices = template.members.map((member) => {
    const definition = defs?.[member.launch_definition_id ?? member.agent_template];
    if (
      !cfg.resolveAgentDefinition ||
      !definition ||
      member.agent_template_hash !== digest(definition)
    )
      throw Error('Review the current room member definitions before starting.');
    if (!template.launch_snapshot_hash && !member.launch_definition_id && !input.definitions)
      legacy.set(member.slot, structuredClone(definition));
    const identity = 'RoomMember_' + member.slot;
    const role = cfg.resolveAgentDefinition(identity, { ...definition, identity });
    const choice = memberSettings(role);
    const { approval, filesystem } = role.permissions;
    // Task plans seal per-slot lookup keys and canonicalize loops. Standalone
    // rooms may still have the original template form. Compare the effective
    // definition including its schedule, never storage keys or display data.
    const { loops, ...base } = definition;
    const schedule = loops ? canonicalAgentLoops(resolveAgentLoops(loops, role, member.slot)) : {};
    return {
      slot: member.slot,
      count: member.count,
      role: member.role,
      template: member.agent_template,
      rolePreset: member.role_preset ?? null,
      brainPreset: member.brain_preset ?? null,
      definition: digest({ base, schedule }),
      choice,
      permissions: { approval, filesystem },
    };
  });
  const account = pinSelection(choices.map((c) => c.choice.harness));
  const plan = digest(unsealed(template));
  // The reusable preference contains no task, room or authorization to
  // launch. Every code is separately bound to one exact manual command.
  const scope = { actor, configuration: cfg.files[0] };
  const inputs = {
    template: {
      name: template.name,
      version: template.version,
      room: template.room ?? null,
      contract: template.contract ?? null,
    },
    choices,
    owner: cfg.rooms?.owner.expected_cid,
    subscription: account.revision ?? null,
  };
  const selection = digest({ scope, ...inputs });
  const launchSelection = digest({ plan, ...inputs });
  if (input.deferred && input.deferred.selection !== launchSelection)
    throw Error('The saved mission settings changed. Retry Start with the current settings.');
  const key = digest({ scope, target });
  const binding = digest({ key, selection, plan, action });
  const assertCurrent = () => {
    manual();
    account.assertSelected();
    if (!direct && version !== configurationFingerprint(cfg.files)) throw Error('Room launch inputs changed.');
  };
  const root = join(stateRoot(), 'room-choices');
  if (!direct) mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, 'pending-' + key + '.json');
  const approval = join(root, 'approved-' + selection + '.json');
  const approved = () =>
    existsSync(approval) && JSON.parse(readFileSync(approval, 'utf8')).approved === selection;
  if (!direct) await withFileLock(path + '.lock', () => {
    assertCurrent();
    if (review.confirmation === undefined && approved()) return;
    if (
      review.confirmation &&
      existsSync(path) &&
      JSON.parse(readFileSync(path, 'utf8')).pending ===
        digest({ binding, confirmation: review.confirmation })
    ) {
      // Consume first. If approval cannot be recorded, a new review is safe.
      unlinkSync(path);
      replaceFileAtomically(approval, JSON.stringify({ approved: selection }), 0o600);
      return;
    }
    const confirmation = randomBytes(12).toString('hex');
    replaceFileAtomically(
      path,
      JSON.stringify({ pending: digest({ binding, confirmation }) }),
      0o600,
    );
    throw new RoomChoiceRequired(
      confirmation,
      choices.map(({ choice, permissions }, i) => {
        const m = template.members[i];
        return [
          publicValue(m.slot) + ' × ' + m.count,
          publicValue(m.role_preset?.id ?? m.role_label ?? m.role),
          publicValue(m.agent_template),
          ...(m.brain_preset ? [publicValue(m.brain_preset.id)] : []),
          publicValue(choice.harness),
          publicValue(choice.session),
          [choice.model ?? 'default model', ...choice.fallbacks].map(publicValue).join(' → '),
          publicValue(choice.effort ?? 'default effort'),
          'approval ' + permissions.approval,
          'filesystem ' + permissions.filesystem,
        ].join(' · ');
      }),
    );
  });
  const guard = () => {
    assertCurrent();
    if (!direct && !approved()) throw Error('Room selection changed.');
  };
  guard();
  let bound = false;
  return {
    guard, launchSelection,
    layoutSeat(task: TaskRecord, id: string, roleId: string, definition: AgentTemplateDefinition): MemberReview {
      const index = template.members.findIndex(m => m.launch_definition_id === id);
      const sealed = defs?.[id];
      const check = () => {
        const current = getTask(task.task_id);
        if (!current.layout || current.layout.run_id !== task.layout?.run_id ||
            current.layout.definition_hash !== task.layout?.definition_hash ||
            current.assistant_intent || current.deletion || current.terminal_intent ||
            current.state !== 'provisioning' || current.room_id || !current.execution_plan ||
            digest(unsealed(current.execution_plan.snapshot)) !== plan ||
            (target.operation === 'task.start' && (current.task_id !== target.task || current.created_at !== target.created)) ||
            (target.operation === 'task.create' && current.title !== target.title))
          throw Error('Task reservation changed.');
      };
      check();
      if (index < 0 || !sealed ||
          digest({ ...sealed, ...(!sealed.cwd && task.workspace ? { cwd: task.workspace.path } : {}) }) !== digest(definition))
        throw Error('Mission template does not match the reviewed member.');
      const { choice, permissions } = choices[index];
      return { roleId, preview: { ...choice, permissions, previewHash: selection },
        guard() { guard(); check(); }, assertReservation: check };
    },
    checkTask(room: RoomOrchestrationRecord) {
      if (!room.task_id) return;
      guard();
      const task = getTask(room.task_id);
      if (
        !room.room_identity_cid ||
        task.room_id !== room.room_id ||
        task.room_identity_cid !== room.room_identity_cid ||
        task.terminal_intent ||
        task.deletion ||
        task.assistant_intent ||
        !room.template_snapshot ||
        digest(unsealed(room.template_snapshot)) !== plan
      )
        throw Error('Task room changed.');
    },
    bind(room: RoomOrchestrationRecord) {
      guard();
      if (
        bound ||
        !room.template_snapshot ||
        (!room.template_snapshot.launch_snapshot_hash && legacy.size !== choices.length) ||
        digest(unsealed(room.template_snapshot)) !== plan
      )
        throw Error('Room plan changed.');
      bound = true;
      const template = structuredClone(room.template_snapshot);
      const used = new Set<string>();
      // Provisioning acquires its locks asynchronously. A later owner of
      // the same room ID must never receive this command's invitations.
      const checkRoom = (current?: RoomOrchestrationRecord) => {
        guard();
        if (
          !current ||
          current.state !== 'provisioning' ||
          current.close ||
          current.room_id !== room.room_id ||
          current.created_at !== room.created_at ||
          !room.room_identity_cid ||
          current.room_identity_cid !== room.room_identity_cid ||
          current.task_id !== room.task_id ||
          current.owner_seat_cid !== room.owner_seat_cid ||
          !current.template_snapshot ||
          canonicalJson(current.template_snapshot) !== canonicalJson(template)
        )
          throw Error('Room reservation changed.');
        if (room.task_id) {
          const task = getTask(room.task_id);
          if (
            task.room_id !== current.room_id ||
            task.room_identity_cid !== current.room_identity_cid ||
            task.deletion ||
            task.terminal_intent ||
            task.assistant_intent ||
            task.layout ||
            task.state !== 'provisioning' ||
            (target.operation === 'task.start' &&
              (target.task !== task.task_id ||
                target.created !== task.created_at ||
                (target.room &&
                  digest({ scope, target: taskReviewTarget(task, current) }) !== key)))
          )
            throw Error('Task reservation changed.');
        }
      };
      const launch = (
        slot: string,
        roleId: string,
        attempt: number,
        binPath: string,
        configPath?: string,
      ) => {
        guard();
        const index = choices.findIndex((c) => c.slot === slot);
        if (index < 0 || used.has(roleId) || !room.room_identity_cid)
          throw Error('Unexpected room member.');
        used.add(roleId);
        const preview: MemberReview['preview'] = {
          ...choices[index].choice,
          permissions: choices[index].permissions,
          previewHash: selection,
        };
        return reviewedSeat({
          mode: 'primary',
          legacyDefinition: legacy.get(slot),
          index,
          attempt,
          template,
          roleId,
          preview,
          binPath,
          configPath,
          taskId: room.task_id,
          roomId: room.room_id,
          surface: actor.kind === 'local_control' ? 'cli' : 'web',
          guard,
          assertReservation: guard,
          original: room,
        });
      };
      return { checkRoom, launch };
    },
  };
}
