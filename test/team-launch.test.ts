import { agentId } from './fixtures/agent-id.mjs';
import '../src/harness/codex.js';
import '../src/harness/claude-code.js';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse, stringify } from 'yaml';
import { generateSetup, publishSetup } from '../src/init-wizard.js';
import { effectiveModelForRole, recordModelFailure } from '../src/model-recovery.js';
import { compileTeam } from '../src/application/team-plan.js';
import {
  prepareTeamInputs,
  launchInputs,
  teamGuard,
  preflightTeam,
} from '../src/application/team-launch.js';
import { TaskLayouts, layoutDefinitionHash } from '../src/application/task-layouts.js';
import {
  createTask,
  getTask,
  updateTaskContribution,
  startTask,
  beginTaskDeletionIntent,
} from '../src/rooms-tasks/task-state.js';
import { RoomLayoutService, layoutRunPath } from '../src/rooms-tasks/layout-service.js';
import type { RoomLayoutState } from '../src/rooms-tasks/layout.js';
let root: string, config: string, taskId: string, state: RoomLayoutState;
const account = { email: 'test@example.invalid' };
const probe = vi.fn(async () => ({ reason: 'ready', checkedAt: Date.now() }));
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'team-launch-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME']) vi.stubEnv(key, undefined);
  config = join(root, 'fleet.yaml');
  const chosen = {
    harness: 'codex',
    session: 'acp',
    model: 'gpt-6.1-sol',
    effort: 'medium',
  } as const;
  await publishSetup(
    config,
    generateSetup({
      assistantName: 'Max', subscriptions: ['codex'],
      assignmentStrategy: 'one-model',
      models: { development: chosen, review: chosen, coordination: chosen },
    }),
  );
  const doc = parse(readFileSync(config, 'utf8'));
  doc.rooms = {
    owner: { expected_cid: agentId('owner') + '@' + '0'.repeat(64) },
    defaults: { attach_owner: false },
  };
  writeFileSync(config, stringify(doc));
  writeFileSync(join(root, 'team-consent.json'), '{old damaged grants');
  const task = createTask({
    title: 'Build',
    origin: { type: 'web' },
    start: false,
    assistant_intent: true,
    idempotency_key: 'assistant-' + '0'.repeat(64),
  });
  taskId = task.task_id;
  const { plan, source } = compileTeam(
    task,
    { kind: 'team' },
    await prepareTeamInputs(config, { kind: 'team' }, {}, undefined, async () => account),
  );
  updateTaskContribution(taskId, (t) => {
    t.assistant_team = plan;
    t.layout = {
      name: 'assistant-team',
      definition_hash: layoutDefinitionHash(source),
      run_id: 'task-' + taskId,
    };
    return { value: undefined, changed: true };
  });
  const taskRecord = startTask(taskId);
  const layouts = new TaskLayouts(config);
  await Promise.all([layouts.ensureRun(taskRecord), layouts.ensureRun(taskRecord)]);
  state = new RoomLayoutService(config).open('task-' + taskId, true).snapshot();
  probe.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const guard = () => teamGuard('task-' + taskId, config, { check: probe });
it('pins configured roles and checks only the seat about to dispatch', async () => {
  expect(Object.keys(state.participants)).toEqual(['developer', 'critic', 'local_coordinator']);
  await guard()(state, 'spawn:developer');
  expect(probe.mock.calls).toHaveLength(1);
  expect(getTask(taskId).state).toBe('provisioning');
});
it.each([
  'external',
  'additional',
  'retired',
  'credential',
  'limit',
  'cancel',
])('rejects %s drift before a seat launches', async (change) => {
  if (change === 'external') state.participants.developer.owned = false;
  if (change === 'additional') state.participants.foo = { owned: true };
  if (change === 'retired') state.participants.critic.retired = true;
  if (change === 'credential') vi.stubEnv('OPENAI_API_KEY', 'untrusted');
  if (change === 'limit') {
    const doc = parse(readFileSync(config, 'utf8'));
    doc.tasks = { team_limit: 2 };
    writeFileSync(config, stringify(doc));
  }
  if (change === 'cancel')
    beginTaskDeletionIntent(taskId, { kind: 'local_control', surface: 'cli' });
  await expect(guard()(state, 'spawn:developer')).rejects.toThrow();
  expect(probe).not.toHaveBeenCalled();
});
it('accepts a member removed on purpose but no other change to the roster', async () => {
  // Members are recorded with their launched instance; only then can they be removed.
  const { allocateLayoutMemberName } = await import('../src/rooms-tasks/layout-member-retirement.js');
  const agent = allocateLayoutMemberName('task-' + taskId, 'critic', [{ label: 'Critic', source: 'template_ref' }]);
  state.participants.critic = { owned: true, retired: true, removed: { at: 'now' }, left_rooms: true,
    instance: { supervisor: state.controller, agent, temporary: true, launch: 'l', cid: 'c', session: 's' } };
  await guard()(state, 'spawn:developer');
  expect(probe).toHaveBeenCalledOnce();
  state.participants.critic.instance = undefined;
  await expect(guard()(state, 'spawn:developer')).rejects.toThrow();
});
it('rechecks cancellation while the account probe is pending', async () => {
  probe.mockImplementationOnce(async () => {
    beginTaskDeletionIntent(taskId, { kind: 'local_control', surface: 'cli' });
    return { reason: 'ready', checkedAt: Date.now() };
  });
  await expect(guard()(state, 'spawn:developer')).rejects.toThrow();
});
it.each(['deleted', 'expired', 'retired'] as const)(
  'checks the seat after a successful probe and before dispatch (%s)',
  async (change) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const beforeLaunch = await guard()(state, 'spawn:developer');
      expect(beforeLaunch).toBeTypeOf('function');
      beforeLaunch!();
      if (change === 'deleted')
        beginTaskDeletionIntent(taskId, { kind: 'local_control', surface: 'cli' });
      if (change === 'expired') clock.mockReturnValue(now + 15000);
      if (change === 'retired') state.participants.developer.retired = true;
      if (change === 'expired') expect(() => beforeLaunch!()).not.toThrow();
      else expect(() => beforeLaunch!()).toThrow();
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  },
);
it('reports a non-ready subscription without exposing account details', async () => {
  probe.mockResolvedValueOnce({ reason: 'sign_in', checkedAt: Date.now() });
  await expect(guard()(state, 'spawn:developer')).rejects.toThrow('development:sign_in');
});
import { checkTeamSession } from '../src/application/team-launch.js';
import { allocateLayoutMemberName } from '../src/rooms-tasks/layout-member-retirement.js';
import { readSubscriptionState, updateSubscriptionState } from '../src/subscriptions/store.js';

it('rejects selecting another subscription and returning to the first while queued', async () => {
  const recheck = await guard()(state, 'spawn:developer');
  const initial = readSubscriptionState().providers.codex.activeProfileId;
  await updateSubscriptionState((s) => {
    s.providers.codex.profiles.push({ id: 'other', label: 'Other', createdAt: '' });
    s.providers.codex.activeProfileId = 'other';
  });
  await updateSubscriptionState((s) => {
    s.providers.codex.activeProfileId = initial;
  });
  expect(() => recheck!()).toThrow();
  expect(probe).toHaveBeenCalledTimes(1);
});
function member() {
  const runId = 'task-' + taskId,
    participant = 'developer';
  const name = allocateLayoutMemberName(runId, participant, [
    { label: 'Developer', source: 'template_ref' },
  ]);
  const role = launchInputs(config).cfg.resolveAgentDefinition!(
    name,
    state.agent_templates!.Developer,
  );
  const owner = {
    taskId,
    creationActionId: runId + ':' + participant,
    layout: { runId, participant },
  };
  const pin = {
    profileId: readSubscriptionState().providers.codex.activeProfileId,
    provider: 'codex' as const,
    pinnedAt: new Date().toISOString(),
  };
  const save = () => writeFileSync(layoutRunPath(runId), JSON.stringify(state));
  const launched = () => {
    state.participants.developer.instance = {
      agent: name,
      temporary: true,
      supervisor: state.controller,
      cid: 'cid',
      launch: 'launch',
      session: 'session',
    };
    save();
  };
  const check = (r = role, p = pin) => checkTeamSession(owner, r, p, config, { check: probe });
  return { runId, name, role, owner, pin, save, launched, check };
}
it('checks provider pin and account before the first boot of a member', async () => {
  const { role, pin, check } = member();
  await check();
  expect(probe).toHaveBeenCalledTimes(1);
  await expect(check(role, { ...pin, profileId: 'changed' })).rejects.toThrow('team_launch_profile');
  await expect(check({ ...role, name: 'other', identity: 'other' })).rejects.toThrow(
    'team_launch_binding',
  );
  probe.mockResolvedValueOnce({ reason: 'quota', checkedAt: Date.now() });
  await expect(check()).rejects.toThrow('development:quota');
});
/** Make everything the team was approved against differ from what was saved. */
function upgradeAndChangeSettings() {
  // The older version sealed the plan and worded the generated layout differently.
  updateTaskContribution(taskId, (t) => {
    Object.assign(t.assistant_team!, { seal: 'a'.repeat(64), defaultsHash: 'b'.repeat(64) });
    for (const seat of t.assistant_team!.seats)
      Object.assign(seat, { version: 'c'.repeat(64), grant: 'd'.repeat(64) });
    t.layout!.definition_hash = 'e'.repeat(64);
    return { value: undefined, changed: true };
  });
  state.definition.description = 'Assistant team';
  state.definition.rooms.task.contract = 'Wording of an older version';
  const template = join(root, 'fleet/agent_templates/Developer.yaml');
  writeFileSync(
    template,
    readFileSync(template, 'utf8').replace(
      /brain:.*/,
      'brain: { inline: { harness: codex, session: acp, model: gpt-6.1-sol, effort: low } }',
    ),
  );
  const preset = join(root, 'fleet/brains/development.yaml');
  writeFileSync(preset, readFileSync(preset, 'utf8').replace('medium', 'low'));
  const doc = parse(readFileSync(config, 'utf8'));
  doc.tasks = { ...doc.tasks, team_limit: 1 };
  writeFileSync(config, stringify(doc));
}
it('restarts a launched member when the definitions differ from what was sealed', async () => {
  const { role, pin, launched, check } = member();
  await check();
  upgradeAndChangeSettings();
  state.rooms.task = {
    state: 'provisioning',
    ready: [],
    spec: { ...state.definition.rooms.task, goal: 'Goal of an older version' },
  };
  launched();
  probe.mockClear();
  probe.mockResolvedValue({ reason: 'account_changed', checkedAt: Date.now() });
  try {
    await check();
    // Its saved launch settings are used as they are, whatever the current ones resolve to.
    await check({ ...role, model: 'other', permissions: { ...role.permissions, approval: 'ask' } });
    await check(role, { ...pin, profileId: 'switched' });
    expect(probe).not.toHaveBeenCalled();
    // Identity binding is not part of the removed check.
    await expect(check({ ...role, name: 'other', identity: 'other' })).rejects.toThrow(
      'team_launch_binding',
    );
  } finally {
    probe.mockImplementation(async () => ({ reason: 'ready', checkedAt: Date.now() }));
  }
});
it('launches the remaining seats of an older mission from its saved definitions', async () => {
  const { save } = member();
  upgradeAndChangeSettings();
  const doc = parse(readFileSync(config, 'utf8'));
  doc.tasks = { ...doc.tasks, team_limit: 4 };
  writeFileSync(config, stringify(doc));
  await updateSubscriptionState((s) => {
    s.providers.codex.profiles.push({ id: 'other', label: 'Other', createdAt: '' });
    s.providers.codex.activeProfileId = 'other';
  });
  save();
  await preflightTeam(taskId, config);
  await guard()(state, 'reconcile:spawn:developer');
  await expect(guard()(state, 'spawn:developer')).resolves.toBeTypeOf('function');
  expect(probe).toHaveBeenLastCalledWith(
    'development',
    expect.objectContaining({
      retained: { value: (state.agent_templates!.Developer.brain as { inline: unknown }).inline },
    }),
  );
});
it('creates the run of an approved mission saved by an older version', async () => {
  const run = layoutRunPath('task-' + taskId);
  rmSync(run);
  updateTaskContribution(taskId, (t) => {
    Object.assign(t.assistant_team!, { seal: 'a'.repeat(64), defaultsHash: 'b'.repeat(64) });
    for (const seat of t.assistant_team!.seats) {
      // Plans from before selections were saved only recorded a preset version.
      delete seat.selection;
      Object.assign(seat, { version: 'c'.repeat(64), grant: 'd'.repeat(64) });
    }
    t.layout!.definition_hash = 'e'.repeat(64);
    return { value: undefined, changed: true };
  });
  await new TaskLayouts(config).ensureRun(getTask(taskId));
  expect(existsSync(run)).toBe(true);
  // The saved run stays consistent for later reuse.
  await new TaskLayouts(config).ensureRun(getTask(taskId));
});
it('accepts a slow account check after verifying current state', async () => {
  probe.mockResolvedValueOnce({ reason: 'ready', checkedAt: Date.now() - 16000 });
  await expect(guard()(state, 'spawn:developer')).resolves.toBeTypeOf('function');
});
it('counts occupied seats and rejects foreign instances', async () => {
  state.participants.critic.instance = {
    supervisor: 'foreign',
    agent: 'unrelated',
    temporary: true,
    launch: 'old',
    cid: 'other',
    session: 'old',
  };
  await expect(guard()(state, 'spawn:developer')).rejects.toThrow();
});

it('validates the existing plan without probing every pending seat', async () => {
  await preflightTeam(taskId, config, { check: probe });
  expect(probe).not.toHaveBeenCalled();
});

it('treats a historical Telegram route as audit context only', async () => {
  updateTaskContribution(taskId, (t) => {
    t.assistant_telegram_route = 'a'.repeat(64);
    return { value: undefined, changed: true };
  });
  await expect(guard()(state, 'spawn:developer')).resolves.toBeTypeOf('function');
  expect(probe).toHaveBeenCalledTimes(1);
});

it('pins an explicit conversation choice through validation and continue without touching the old file', async () => {
  const request = { kind: 'single' };
  const choice = { harness: 'codex', session: 'acp', model: 'gpt-6.1-sol', effort: 'low' } as const;
  const prepare = (plan?: import('../src/application/team-plan.js').TeamPlan) =>
    prepareTeamInputs(
      config,
      request,
      plan ? {} : { development: choice },
      plan,
      async () => account,
    );
  const task = getTask(taskId);
  const selected = compileTeam(task, request, await prepare());
  expect(selected.plan.seats[0].selection).toEqual(choice);
  expect(selected.templates.Developer.brain).toEqual({ inline: choice });
  expect(compileTeam(task, request, await prepare(selected.plan)).plan).toEqual(selected.plan);
  expect(compileTeam(task, request, launchInputs(config, selected.plan)).plan).toEqual(
    selected.plan,
  );
  expect(JSON.stringify(selected.plan)).not.toContain(account.email);
  expect(readFileSync(join(root, 'team-consent.json'), 'utf8')).toBe('{old damaged grants');
});
it('plans a saved seat whose recorded preset version no longer matches', async () => {
  const existing = structuredClone(getTask(taskId).assistant_team!);
  const seat = existing.seats.find((s) => s.purpose === 'development')!;
  delete seat.selection;
  seat.version = 'obsolete-template';
  const request = { kind: 'team' };
  const input = await prepareTeamInputs(config, request, {}, existing, async () => account);
  expect(compileTeam(getTask(taskId), request, input).plan.seats).toHaveLength(3);
});

import * as spawn from '../src/spawn.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { binderKey } from '../src/agent-ours/state.js';
import { privateRuntimeRoot } from '../src/agent-ours/service.js';
import { existsSync, readdirSync } from 'node:fs';
import { tempArchiveForCreationAction } from '../src/temp-lifecycle.js';
vi.mock('../src/application/team-probes.js', async (original) => ({
  ...(await original<typeof import('../src/application/team-probes.js')>()),
  createTeamReadiness: () => ({ check: probe }),
}));

it.each([1, 2, 3, 4, 5, 'replacement'] as const)(
  'reconciles a pre-launch refusal at creation check %s only after clean rollback',
  async (at) => {
    const real = spawn.spawnTemp;
    const launch = vi.fn(() => {
      throw Error('launcher entered');
    });
    const run = 'task-' + taskId;
    const layouts = new TaskLayouts(config);
    const snapshot = () => new RoomLayoutService(config).open(run, true).snapshot();
    let name = '';
    let checks = 0;
    let changed = false;
    const effect = vi
      .spyOn(spawn, 'spawnTemp')
      .mockImplementation((opts, bin, _launch, creation) => {
        name = opts.name;
        return real(opts, bin, launch, {
          ...creation,
          guard: () => {
            if (++checks === (typeof at === 'number' ? at : 5)) {
              if (at === 'replacement') {
                const path = join(agentDir(name, true), '.temp-supervisor.json');
                const current = JSON.parse(readFileSync(path, 'utf8'));
                writeFileSync(path, JSON.stringify({ ...current, launchId: 'other' }));
              }
              const doc = parse(readFileSync(config, 'utf8'));
              doc.tasks = { team_limit: 2 };
              writeFileSync(config, stringify(doc));
              changed = true;
            }
            creation!.guard!();
          },
        });
      });
    const original = readFileSync(config, 'utf8');
    try {
      await expect(layouts.initializeRooms(getTask(taskId))).rejects.toThrow(
        'team_plan_capacity',
      );
      expect(changed).toBe(true);
      if (at === 'replacement') {
        expect(launch).not.toHaveBeenCalled();
        expect(snapshot().uncertain).toBe('spawn:developer');
        expect(
          JSON.parse(readFileSync(join(agentDir(name, true), '.temp-supervisor.json'), 'utf8'))
            .launchId,
        ).toBe('other');
        return;
      }
      expect(launch).not.toHaveBeenCalled();
      expect(existsSync(agentDir(name, true))).toBe(false);
      const unlaunched = join(stateRoot(), 'recovery', 'unlaunched');
      const descriptor = join(
        privateRuntimeRoot(),
        'launches',
        binderKey('temporary', name) + '.json',
      );
      expect.soft(existsSync(descriptor)).toBe(false);
      expect.soft(existsSync(unlaunched) ? readdirSync(unlaunched) : []).toEqual([]);
      expect(tempArchiveForCreationAction(name, run + ':developer')).toBeUndefined();
      expect(snapshot().uncertain).toBeUndefined();
      if (at === 5) {
        writeFileSync(config, original);
        probe.mockClear();
        await expect(layouts.initializeRooms(getTask(taskId))).rejects.toThrow('launcher entered');
        expect(probe).toHaveBeenCalledTimes(1);
        expect(launch).toHaveBeenCalledOnce();
        expect(JSON.parse(readFileSync(descriptor, 'utf8'))).toMatchObject({
          role: name,
          action: run + ':developer',
        });
        expect(snapshot().uncertain).toBe('spawn:developer');
        await expect(
          layouts.withTeamRevision(taskId, (discard) => discard(getTask(taskId))),
        ).rejects.toThrow('intent_team_locked');
      } else {
        await layouts.withTeamRevision(taskId, (discard) => discard(getTask(taskId)));
        expect(existsSync(layoutRunPath(run))).toBe(false);
      }
    } finally {
      effect.mockRestore();
    }
  },
  30000,
);

it.each(['before', 'starting_temp'] as const)(
  'refuses a first supervisor launch if task deletion starts %s',
  async (at) => {
    const runId = 'task-' + taskId;
    const participant = 'developer';
    const name = allocateLayoutMemberName(runId, participant, [
      { label: 'Developer', source: 'template_ref' },
    ]);
    const creationActionId = runId + ':' + participant;
    const remove = () => beginTaskDeletionIntent(taskId, { kind: 'local_control', surface: 'cli' });
    if (at === 'before') remove();
    const launch = vi.fn(async () => {});
    await expect(
      spawn.spawnTemp(
        {
          name,
          temp: true,
          configPath: config,
          surface: 'cli',
          agentDefinition: state.agent_templates!.Developer,
          taskOwner: { taskId, layout: { runId, participant }, creationActionId },
          creationActionId,
        },
        '/invalid',
        launch,
        {
          onStage: (stage) => {
            if (stage === at) remove();
          },
        },
      ),
    ).rejects.toThrow('TASK_SUPERVISOR_RETIRED');
    expect(launch).not.toHaveBeenCalled();
    expect(existsSync(agentDir(name, true))).toBe(false);
  },
);

const resumeLauncher = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/temp-lifecycle.js', async (original) => ({
  ...(await original<typeof import('../src/temp-lifecycle.js')>()),
  makeTempSupervisorLauncher: () => resumeLauncher,
}));

it('resumes only a still active task supervisor', async () => {
  const runId = 'task-' + taskId;
  const participant = 'developer';
  const name = allocateLayoutMemberName(runId, participant, [
    { label: 'Developer', source: 'template_ref' },
  ]);
  const creationActionId = runId + ':' + participant;
  await spawn.spawnTemp(
    {
      name,
      temp: true,
      configPath: config,
      surface: 'cli',
      agentDefinition: state.agent_templates!.Developer,
      taskOwner: { taskId, layout: { runId, participant }, creationActionId },
      creationActionId,
    },
    '/invalid',
    async () => {},
  );
  resumeLauncher.mockClear();
  await spawn.resumeTaskSupervisor(name, '/invalid');
  expect(resumeLauncher).toHaveBeenCalledWith(
    '/invalid',
    ['_run-temp', name],
    agentDir(name, true),
  );
  beginTaskDeletionIntent(taskId, { kind: 'local_control', surface: 'cli' });
  await expect(spawn.resumeTaskSupervisor(name, '/invalid')).rejects.toThrow(
    'TASK_SUPERVISOR_RETIRED',
  );
  expect(resumeLauncher).toHaveBeenCalledOnce();
});

it.each(['before', 'starting_temp', 'after-guard'] as const)(
  'rolls back a layout spawn without uncertainty on deletion at %s',
  async (at) => {
    const real = spawn.spawnTemp;
    const launch = vi.fn(async () => {
      throw Error('launcher entered');
    });
    const run = 'task-' + taskId;
    const layouts = new TaskLayouts(config);
    let name = '';
    let starting = false,
      removed = false;
    const remove = () => {
      beginTaskDeletionIntent(taskId, { kind: 'local_control', surface: 'cli' });
      removed = true;
    };
    const effect = vi
      .spyOn(spawn, 'spawnTemp')
      .mockImplementation((opts, bin, _launch, creation) => {
        name = opts.name;
        if (at === 'before') remove();
        return real(opts, bin, launch, {
          ...creation,
          onStage(stage) {
            if (stage === 'starting_temp') {
              starting = true;
              if (at === 'starting_temp') remove();
            }
          },
          guard() {
            creation!.guard!();
            if (starting && at === 'after-guard') remove();
          },
        });
      });
    try {
      await expect(layouts.initializeRooms(getTask(taskId))).rejects.toThrow();
      expect(removed).toBe(true);
      expect(launch).not.toHaveBeenCalled();
      expect(existsSync(agentDir(name, true))).toBe(false);
      expect(
        existsSync(join(privateRuntimeRoot(), 'launches', binderKey('temporary', name) + '.json')),
      ).toBe(false);
      expect(tempArchiveForCreationAction(name, run + ':developer')).toBeUndefined();
      const saved = new RoomLayoutService(config).open(run, true).snapshot();
      expect(saved.uncertain).toBeUndefined();
      expect(saved.participants.developer.instance).toBeUndefined();
    } finally {
      effect.mockRestore();
    }
  },
  30000,
);
it('launches a named Brain with its ordered fallback models pinned to the seat', async () => {
  const preset = join(root, 'fleet/brains/development.yaml');
  const definition = parse(readFileSync(preset, 'utf8'));
  delete definition.model;
  const chain = ['gpt-6.1-sol', 'backup'];
  const prepare = async (models: string[]) => {
    writeFileSync(preset, stringify({ ...definition, model_chain: models }));
    const request = { kind: 'single' };
    const input = await prepareTeamInputs(
      config, request, { development: 'development' }, undefined, async () => account,
    );
    return compileTeam(getTask(taskId), request, input);
  };
  const { templates, plan } = await prepare(chain);
  const role = launchInputs(config).cfg.resolveAgentDefinition!('Member', templates.Developer);
  expect(role.model_chain).toEqual(chain);
  expect(effectiveModelForRole(root, role)).toBe(chain[0]);
  recordModelFailure(root, role, {
    class: 'model-entitlement-or-quota', confidence: 'high', source: 'acp',
    observedAt: new Date().toISOString(),
  }, 1);
  expect(effectiveModelForRole(root, role)).toBe(chain[1]);
  const changed = await prepare([chain[0], 'another']);
  expect(changed.plan.seats[0].version).not.toBe(plan.seats[0].version);
  await expect(prepare([chain[0], chain[0]])).rejects.toThrow();
});
