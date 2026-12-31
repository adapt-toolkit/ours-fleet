import { RoleTurnArbiter } from '../src/session/arbiter.js';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AcpSession, type AcpSessionOptions } from '../src/session/acp.js';
import {
  RoleControlServer, controlRequest, controlSocketPath, controlTokenPath, livenessNote,
} from '../src/session/control.js';
import { ACP_CANCEL_DEADLINE_EXCEEDED, SessionControlError } from '../src/session/types.js';
import type { SessionEvent } from '../src/session/types.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-agent.mjs');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(
  approval: 'ask' | 'allow' | 'deny' = 'allow',
  extra: {
    activePermissionEffect?: 'immediate' | 'next_turn';
    requireMode?: boolean;
    permissionTimeoutMs?: number;
    inheritEnvironment?: boolean;
    validateStartupResponse?: AcpSessionOptions['validateStartupResponse'];
    modeId?: string; env?: Record<string, string>; log?(line: string): void;
    cancelGraceMs?: number;
    cancelTerminateGraceMs?: number;
    afterToolBoundaryTimeoutMs?: number;
    unattended?: 'deny' | 'wait';
    confirmPermissionMode?: (value: string) => { fleetMode: 'ask' | 'auto' | 'allow'; nativeMode: string };
    permissionMode?: { fleetMode: 'ask' | 'auto' | 'allow'; nativeMode: string };
    configSelections?: Array<{ configId: string; value: string }>;
    accessModes?: AcpSessionOptions['accessModes'];
  } = {},
) {
  const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-'));
  dirs.push(stateDir);
  return AcpSession.start({
    name: 'A',
    argv: [process.execPath, fixture],
    cwd: stateDir,
    env: extra.env ?? {},
    stateDir,
    mode: 'fresh',
    permissions: {
      approval, filesystem: 'workspace', unattended: extra.unattended ?? 'deny',
    },
    modeId: extra.modeId,
    activePermissionEffect: extra.activePermissionEffect,
    requireMode: extra.requireMode,
    permissionTimeoutMs: extra.permissionTimeoutMs,
    inheritEnvironment: extra.inheritEnvironment,
    validateStartupResponse: extra.validateStartupResponse,
    configSelections: extra.configSelections,
    accessModes: extra.accessModes,
    permissionMode: extra.permissionMode,
    confirmPermissionMode: extra.confirmPermissionMode,
    log: extra.log ?? (() => {}),
    ...(extra.cancelGraceMs !== undefined ? { cancelGraceMs: extra.cancelGraceMs } : {}),
    ...(extra.cancelTerminateGraceMs !== undefined
      ? { cancelTerminateGraceMs: extra.cancelTerminateGraceMs } : {}),
    ...(extra.afterToolBoundaryTimeoutMs !== undefined
      ? { afterToolBoundaryTimeoutMs: extra.afterToolBoundaryTimeoutMs } : {}),
  });
}

async function waitForRunning(session: AcpSession): Promise<void> {
  for (let i = 0; i < 50 && !session.eventsSince(0)
    .some(event => event.kind === 'state' && event.status === 'running'); i++)
    await new Promise(resolve => setTimeout(resolve, 10));
}

describe('AcpSession', () => {
  it('refuses a fresh fallback when durable task context requires resume', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-resume-')); dirs.push(stateDir);
    writeFileSync(join(stateDir, '.acp-session-id'), 'retained-session\n');
    await expect(AcpSession.start({ name: 'Task', argv: [process.execPath, fixture], cwd: stateDir,
      env: {}, stateDir, mode: 'resume', requireResume: true,
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' }, log: () => {},
    })).rejects.toThrow('TASK_CONTEXT_RESUME_UNAVAILABLE');
    expect(readFileSync(join(stateDir, '.acp-session-id'), 'utf8')).toBe('retained-session\n');
  });

  it('initializes ACP v1, streams typed events, and completes a prompt', async () => {
    const session = await start();
    const result = await session.submitPrompt('hello');
    expect(result).toMatchObject({
      accepted: true, outcome: 'completed', succeeded: true, detail: 'end_turn',
      output: 'echo:hello',
    });
    const turnEvents = session.eventsSince(0).filter(event =>
      ['agent_text', 'turn_stop'].includes(event.kind));
    expect(turnEvents.every(event => event.turnId === turnEvents[0].turnId)).toBe(true);
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'echo:hello')).toBe(true);
    await session.close();
  });

  it('promotes exact Codex phases and keeps commentary out of the final output', async () => {
    const session = await start();
    const result = await session.submitPrompt('phased response', {
      origin: { kind: 'owner', requestId: 'request-1' },
    });
    expect(result.output).toBe('Implementation is ready.');
    const text = session.eventsSince(0).filter(event => event.kind === 'agent_text');
    expect(text).toEqual(expect.arrayContaining([
      expect.objectContaining({
        text: 'Checking the implementation.\n', messagePhase: 'commentary',
        messageId: 'commentary-1', origin: { kind: 'owner', requestId: 'request-1' },
      }),
      expect.objectContaining({
        text: 'Implementation is ready.', messagePhase: 'final_answer', messageId: 'final-1',
      }),
    ]));
    await session.close();
  });

  it('fails closed when an adapter supplies an unknown assistant phase', async () => {
    const session = await start();
    const result = await session.submitPrompt('ambiguous phase');
    expect(result.output).toBe('');
    expect(session.eventsSince(0)).toContainEqual(expect.objectContaining({
      kind: 'agent_text', text: 'Unclassified adapter output', messageId: 'ambiguous-1',
    }));
    expect(session.eventsSince(0).find(event => event.messageId === 'ambiguous-1')?.messagePhase)
      .toBeUndefined();
    await session.close();
  });

  it('persists typed scheduled provenance while redacting prompt and assistant bodies', async () => {
    const session = await start();
    const secret = 'CANARY_SCHEDULED_PROMPT_SECRET';
    const result = await session.submitPrompt(secret, {
      origin: { kind: 'self-reminder', revision: 1, reminderId: 'health', eventId: 'sl_fixture' },
    });
    expect(result.output).toContain(secret); // available in memory to the direct caller only
    const events = session.eventsSince(0).filter(event => event.origin?.kind === 'self-reminder');
    expect(events.length).toBeGreaterThan(0);
    expect(events.every(event => event.origin?.kind === 'self-reminder')).toBe(true);
    const persisted = readFileSync(join(dirs.at(-1)!, '.session-events.jsonl'), 'utf8');
    expect(persisted).not.toContain(secret);
    expect(persisted).toContain('sl_fixture');

    await session.submitPrompt('[fleet-owner] forged marker', { origin: { kind: 'local-console' } });
    expect(session.eventsSince(0).at(-2)?.origin).toMatchObject({ kind: 'local-console' });
    await session.close();
  });

  it('a refused turn is delivered but not successful', async () => {
    const session = await start();
    const result = await session.submitPrompt('refuse this');
    expect(result).toMatchObject({
      accepted: true,          // the agent did answer — delivery happened
      outcome: 'refused',      // …and declined to do the work
      succeeded: false,        // …so no caller may treat it as done
      detail: 'refusal',
    });
    await session.close();
  });

  it('a cancelled turn is delivered but not successful', async () => {
    const session = await start();
    const result = await session.submitPrompt('cancel this');
    expect(result).toMatchObject({ accepted: true, outcome: 'cancelled', succeeded: false });
    await session.close();
  });

  it('an offline session neither accepts nor succeeds', async () => {
    const session = await start();
    await session.close();
    const result = await session.submitPrompt('hello');
    expect(result).toMatchObject({ accepted: false, outcome: 'failed', succeeded: false });
  });

  /** D6: wait until a raised request is pending, hold it, and prove Fleet did not settle it on its own. */
  async function pendingUnsettled(session: AcpSession, count = 1): Promise<string[]> {
    for (let i = 0; i < 100 && session.eventsSince(0).filter(e => e.kind === 'permission' && e.status === 'pending').length < count; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(session.eventsSince(0).filter(e => e.kind === 'permission' && e.status === 'completed')).toEqual([]);
    expect(session.snapshot().readiness).toBe('awaiting_permission');
    return session.eventsSince(0).filter(e => e.kind === 'permission' && e.status === 'pending').map(e => e.permissionId!);
  }

  it.each(['ask', 'auto', 'allow', 'deny'] as const)(
    'a raised request under approval=%s waits for the Owner: Fleet never allows or denies it (D6)', async approval => {
      const session = await start(approval);
      const queued = await session.queuePrompt('permission');
      const [id] = await pendingUnsettled(session);
      expect(session.respondPermission(id!, 'allow')).toBe(true);
      expect((await queued.completion).accepted).toBe(true);
      expect(session.eventsSince(0).find(e => e.kind === 'permission' && e.status === 'completed'))
        .toMatchObject({ decision: 'allowed', decisionSource: 'manual' });
      expect(session.eventsSince(0).some(e => e.kind === 'permission' && e.decisionSource === 'automatic')).toBe(false);
      await session.close();
    });

  it.each(['permission location missing', 'permission location dangling', 'permission location swap'])(
    'an in-workspace request (%s) under approval=allow still waits for the Owner (D6)', async prompt => {
      const session = await start('allow');
      const workspace = dirs.at(-1)!;
      if (prompt.endsWith('dangling')) symlinkSync(join(workspace, 'not-created-yet.txt'), join(workspace, 'dangling.txt'));
      if (prompt.endsWith('swap')) { mkdirSync(join(workspace, 'inside')); symlinkSync(join(workspace, 'inside'), join(workspace, 'swap')); }
      const queued = await session.queuePrompt(prompt);
      const [id] = await pendingUnsettled(session);
      expect(session.respondPermission(id!, 'reject')).toBe(true);
      await queued.completion;
      expect(session.eventsSince(0).find(e => e.kind === 'permission' && e.status === 'completed'))
        .toMatchObject({ decision: 'denied', decisionSource: 'manual' });
      await session.close();
    });

  it('does not auto-allow a nonexistent target through a symlink escaping the workspace', async () => {
    const session = await start('allow', { unattended: 'wait' });
    const outside = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-outside-'));
    dirs.push(outside);
    symlinkSync(outside, join(dirs.at(-2)!, 'escape'));
    const queued = await session.queuePrompt('permission location escape');
    for (let i = 0; i < 50 && !session.snapshot().pendingPermissionId; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.eventsSince(0)).toContainEqual(expect.objectContaining({
      kind: 'permission', status: 'pending', title: 'Fixture edit',
    }));
    expect(session.respondPermission(session.snapshot().pendingPermissionId!, 'reject')).toBe(true);
    await queued.completion;
    await session.close();
  });

  it('does not auto-allow an in-workspace dangling symlink to an absent outside target', async () => {
    const session = await start('allow', { unattended: 'wait' });
    const workspace = dirs.at(-1)!;
    const outside = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-dangling-outside-'));
    dirs.push(outside);
    symlinkSync(join(outside, 'created.txt'), join(workspace, 'dangling.txt'));

    const queued = await session.queuePrompt('permission location dangling');
    for (let i = 0; i < 50 && !session.snapshot().pendingPermissionId; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.eventsSince(0)).toContainEqual(expect.objectContaining({
      kind: 'permission', status: 'pending', title: 'Fixture edit',
    }));
    expect(session.respondPermission(session.snapshot().pendingPermissionId!, 'reject')).toBe(true);
    await queued.completion;
    await session.close();
  });

  it('fails closed on a symlink loop while canonicalizing a location', async () => {
    const session = await start('allow', { unattended: 'wait' });
    symlinkSync('loop', join(dirs.at(-1)!, 'loop'));
    const queued = await session.queuePrompt('permission location loop');
    for (let i = 0; i < 50 && !session.snapshot().pendingPermissionId; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.snapshot().pendingPermissionId).toBeTruthy();
    expect(session.respondPermission(session.snapshot().pendingPermissionId!, 'reject')).toBe(true);
    await queued.completion;
    await session.close();
  });

  it('with no controller attached, an ask request waits for the Owner instead of being denied (D6)', async () => {
    const session = await start('ask');          // no controller attached
    const prompt = session.submitPrompt('permission');
    let permission = session.eventsSince(0).find(event => event.kind === 'permission');
    for (let i = 0; i < 50 && !permission; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      permission = session.eventsSince(0).find(event => event.kind === 'permission');
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(session.eventsSince(0).filter(e => e.kind === 'permission' && e.status === 'completed')).toEqual([]);
    expect(session.snapshot().readiness).toBe('awaiting_permission');
    expect(session.respondPermission(permission!.permissionId!, 'allow')).toBe(true);
    expect((await prompt).succeeded).toBe(true);
    expect(session.eventsSince(0).find(e => e.kind === 'permission' && e.status === 'completed'))
      .toMatchObject({ decision: 'allowed', decisionSource: 'manual' });
    await session.close();
  });

  it('persists each Owner decision to .session-events.jsonl, one per request, with no policy (approval=deny, D6)', async () => {
    const session = await start('deny');
    const queued = await session.queuePrompt('permission twice');
    const ids = await pendingUnsettled(session, 2);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(session.respondPermission(id, 'reject')).toBe(true);
    await queued.completion;
    const persisted = readFileSync(join(dirs.at(-1)!, '.session-events.jsonl'), 'utf8')
      .trim().split('\n').map(l => JSON.parse(l) as SessionEvent)
      .filter(e => e.kind === 'permission' && e.status === 'completed');
    expect(persisted).toHaveLength(2);
    expect(persisted.every(e => e.decisionSource === 'manual' && e.decision === 'denied'
      && e.optionId === 'reject' && e.policy === undefined)).toBe(true);
    await session.close();
  });

  it('keeps ask-mode permission pending for an attached controller', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const prompt = session.submitPrompt('permission');
    let permission = session.eventsSince(0).find(event => event.kind === 'permission');
    for (let i = 0; i < 20 && !permission; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      permission = session.eventsSince(0).find(event => event.kind === 'permission');
    }
    expect(permission?.permissionId).toBeTruthy();
    expect(session.snapshot().readiness).toBe('awaiting_permission');
    expect(session.respondPermission(permission!.permissionId!, 'allow')).toBe(true);
    expect((await prompt).accepted).toBe(true);
    session.setControllerAttached(false);
    await session.close();
  });

  it('delivers the configured permission mode via session/set_mode after session/new', async () => {
    const session = await start('allow', { modeId: 'bypassPermissions' });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'mode:bypassPermissions')).toBe(true);
    await session.close();
  });

  it.each([undefined, JSON.stringify({ currentModeId: 'other',
    availableModes: [{ id: 'other', name: 'Other' }] })])(
    'rejects a required mode absent from advertised modes (%s)', async modes => {
      await expect(start('allow', { modeId: 'required', requireMode: true,
        env: modes ? { ACP_FIXTURE_MODES: modes } : {},
      })).rejects.toThrow("did not advertise required session mode 'required'");
      expect(existsSync(join(dirs.at(-1)!, '.acp-session-id'))).toBe(false);
    });

  it('rejects a missing required mode id', async () => {
    await expect(start('allow', { requireMode: true }))
      .rejects.toThrow('requires a non-empty modeId');
  });

  it('fails startup without persisting an id when an advertised required mode is refused', async () => {
    await expect(start('allow', { modeId: 'required', requireMode: true, env: {
      ACP_FIXTURE_MODES: JSON.stringify({ currentModeId: 'default', availableModes: [
        { id: 'default', name: 'Default' }, { id: 'required', name: 'Required' },
      ] }),
      ACP_FIXTURE_SET_MODE_FAIL: '1',
    } })).rejects.toThrow("refused required session mode 'required'");
    expect(existsSync(join(dirs.at(-1)!, '.acp-session-id'))).toBe(false);
  });

  it('applies an advertised required mode before returning a ready session', async () => {
    const session = await start('allow', { modeId: 'required', requireMode: true, env: {
      ACP_FIXTURE_MODES: JSON.stringify({ currentModeId: 'default', availableModes: [
        { id: 'default', name: 'Default' }, { id: 'required', name: 'Required' },
      ] }),
    } });
    try {
      expect(session.eventsSince(0)).toContainEqual(expect.objectContaining({
        kind: 'agent_text', text: 'mode:required',
      }));
      expect(session.snapshot().readiness).toBe('idle');
      expect(readFileSync(join(dirs.at(-1)!, '.acp-session-id'), 'utf8')).toBe('fixture-session\n');
    } finally { await session.close(); }
  });

  it.each([false, true])('preserves session-id persistence timing during pending mode application (required=%s)', async requireMode => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-mode-gate-'));
    dirs.push(stateDir);
    const requestLog = join(stateDir, 'requests');
    const gate = join(stateDir, 'release-mode');
    const startup = AcpSession.start({
      name: 'A', argv: [process.execPath, fixture], cwd: stateDir, stateDir, mode: 'fresh',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      env: { ACP_FIXTURE_REQUEST_LOG: requestLog, ACP_FIXTURE_SET_MODE_GATE: gate,
        ACP_FIXTURE_MODES: JSON.stringify({ currentModeId: 'required',
          availableModes: [{ id: 'required', name: 'Required' }] }),
      }, modeId: 'required', requireMode, log: () => {},
    });
    try {
      await vi.waitFor(() => {
        expect(existsSync(requestLog)).toBe(true);
        expect(readFileSync(requestLog, 'utf8')).toContain('session/set_mode');
      });
      expect(existsSync(join(stateDir, '.acp-session-id'))).toBe(!requireMode);
    } finally {
      writeFileSync(gate, 'release');
      await (await startup).close();
    }
  });

  it('awaits fresh startup validation before briefing, readiness and session-id persistence', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-validator-'));
    dirs.push(stateDir);
    const requestLog = join(stateDir, 'requests');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const validating = new Promise<void>(resolve => { entered = resolve; });
    const startup = AcpSession.start({
      name: 'A', argv: [process.execPath, fixture], cwd: stateDir, stateDir, mode: 'fresh',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      env: { ACP_FIXTURE_REQUEST_LOG: requestLog, ACP_FIXTURE_CURRENT_MODEL_ID: 'selected-model' },
      log: () => {},
      validateStartupResponse: async (initialized, created) => {
        expect(initialized.agentInfo).toEqual({ name: 'fixture-agent', version: 'test-artifact' });
        expect(created.models?.currentModelId).toBe('selected-model');
        expect(created._meta?.provider).toBe('fixture-provider');
        entered();
        await gate;
        throw new Error('incompatible startup report');
      },
    });
    let returned = false;
    const briefing = startup.then(async session => {
      returned = true;
      try { await session.submitPrompt('briefing'); } finally { await session.close(); }
    });
    const outcome = briefing.then(() => undefined, error => error);
    // Bound the signal wait so a missing validator fails instead of hanging the suite.
    await Promise.race([validating, briefing.catch(() => undefined)]);
    try {
      expect(returned).toBe(false);
      expect(existsSync(join(stateDir, '.acp-session-id'))).toBe(false);
    } finally { release(); }
    expect(await outcome).toMatchObject({ message: 'incompatible startup report' });
    expect(readFileSync(requestLog, 'utf8')).not.toContain('session/prompt');
    expect(existsSync(join(stateDir, '.acp-session-id'))).toBe(false);
  });

  it.each([undefined, true, false])('controls final child environment inheritance (%s)', async inheritEnvironment => {
    vi.stubEnv('ACP_TEST_PARENT_SECRET', 'parent-only-sentinel');
    let session: AcpSession | undefined;
    try {
      session = await start('allow', { inheritEnvironment, env: {
        ACP_FIXTURE_ECHO_SESSION_PARAMS: '1', ACP_FIXTURE_ECHO_ENV: '1',
        ACP_TEST_EXPLICIT: 'explicit-value',
      } });
      const echoed = session.eventsSince(0).find(event => event.text?.startsWith('new-params:'));
      const params = JSON.parse(echoed!.text!.slice('new-params:'.length));
      expect(params.environmentSentinel).toBe(inheritEnvironment === false ? null : 'parent-only-sentinel');
      expect(params.explicitEnvironment).toBe('explicit-value');
    } finally { await session?.close(); vi.unstubAllEnvs(); }
  });

  it('applies ordered required session config before mode and refreshes runtime metadata', async () => {
    const options = JSON.stringify([
      { id: 'model', name: 'Model', category: 'model', type: 'select',
        currentValue: 'default', options: [{ value: 'default', name: 'Default' },
          { value: 'brain-model', name: 'Brain model' }] },
      { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select',
        currentValue: 'low', options: [{ value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }] },
    ]);
    const session = await start('allow', {
      env: { ACP_FIXTURE_CONFIG_OPTIONS: options },
      configSelections: [
        { configId: 'model', value: 'brain-model' },
        { configId: 'reasoning_effort', value: 'high' },
      ],
      modeId: 'plan',
    });
    const applied = session.eventsSince(0).filter(event => event.kind === 'agent_text')
      .map(event => event.text).filter(text => text?.startsWith('config:') || text?.startsWith('mode:'));
    expect(applied).toEqual([
      'config:model=brain-model', 'config:reasoning_effort=high', 'mode:plan',
    ]);
    expect(session.snapshot()).toMatchObject({
      runtimeModel: { value: 'brain-model', label: 'Brain model' },
      reasoningEffort: { value: 'high', label: 'High' },
    });
    await session.close();
  });

  it.each(['low', 'high'] as const)(
    'observes distinct %s reasoning effort at ACP runtime', async effort => {
      const options = JSON.stringify([{
        id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level',
        type: 'select', currentValue: 'medium', options: [
          { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      }]);
      const session = await start('allow', {
        env: { ACP_FIXTURE_CONFIG_OPTIONS: options },
        configSelections: [{ configId: 'reasoning_effort', value: effort }],
      });
      expect(session.snapshot().reasoningEffort).toEqual({
        value: effort, label: effort === 'low' ? 'Low' : 'High',
      });
      await session.close();
    },
  );

  it('retains the advertised ACP reasoning default when no Brain effort is selected', async () => {
    const options = JSON.stringify([{
      id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level',
      type: 'select', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }],
    }]);
    const session = await start('allow', { env: { ACP_FIXTURE_CONFIG_OPTIONS: options } });
    expect(session.snapshot().reasoningEffort).toEqual({ value: 'medium', label: 'Medium' });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text?.startsWith('config:reasoning_effort=')))
      .toBe(false);
    await session.close();
  });

  it('accepts reasoning verified by the ACP model id when no reasoning option is advertised', async () => {
    const options = JSON.stringify([{
      id: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: 'gpt-6-astra', options: [{ value: 'gpt-6-astra', name: 'GPT-6 Astra' }],
    }]);
    const session = await start('allow', {
      env: {
        ACP_FIXTURE_CONFIG_OPTIONS: options,
        ACP_FIXTURE_CURRENT_MODEL_ID: 'gpt-6-astra[medium]',
      },
      configSelections: [
        { configId: 'model', value: 'gpt-6-astra' },
        { configId: 'reasoning_effort', value: 'medium' },
      ],
    });
    expect(session.snapshot().reasoningEffort).toEqual({ value: 'medium' });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text?.startsWith('config:reasoning_effort=')))
      .toBe(false);
    await session.close();
  });

  it('rejects a model-id reasoning default that differs from the required Brain effort', async () => {
    await expect(start('allow', {
      env: { ACP_FIXTURE_CURRENT_MODEL_ID: 'gpt-6-astra[low]' },
      configSelections: [{ configId: 'reasoning_effort', value: 'medium' }],
    })).rejects.toThrow("did not advertise required session config option 'reasoning_effort'");
  });

  it('fails closed when a required session config is missing or refused', async () => {
    await expect(start('allow', {
      configSelections: [{ configId: 'model', value: 'brain-model' }],
    })).rejects.toThrow("did not advertise required session config option 'model'");
    const options = JSON.stringify([{ id: 'model', name: 'Model', category: 'model',
      type: 'select', currentValue: 'default', options: [] }]);
    await expect(start('allow', {
      env: { ACP_FIXTURE_CONFIG_OPTIONS: options, ACP_FIXTURE_SET_CONFIG_FAIL: '1' },
      configSelections: [{ configId: 'model', value: 'brain-model' }],
    })).rejects.toThrow("refused required session config option 'model'");
    await expect(start('allow', {
      env: { ACP_FIXTURE_CONFIG_OPTIONS: options, ACP_FIXTURE_IGNORE_CONFIG: '1' },
      configSelections: [{ configId: 'model', value: 'brain-model' }],
    })).rejects.toThrow("did not apply required session config option 'model'");
  });

  it('issues no session/set_config_option when no config selection is configured', async () => {
    const options = JSON.stringify([{ id: 'model', name: 'Model', category: 'model',
      type: 'select', currentValue: 'default', options: [] }]);
    const session = await start('allow', { env: { ACP_FIXTURE_CONFIG_OPTIONS: options } });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text?.startsWith('config:'))).toBe(false);
    await session.close();
  });

  it('does not persist a closed session id when required config startup fails', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-'));
    dirs.push(stateDir);
    const common = {
      name: 'A', argv: [process.execPath, fixture], cwd: stateDir, stateDir, mode: 'fresh' as const,
      permissions: { approval: 'allow' as const, filesystem: 'workspace' as const,
        unattended: 'deny' as const },
      configSelections: [{ configId: 'model', value: 'brain-model' }], log: () => {},
    };
    await expect(AcpSession.start({ ...common, env: {} }))
      .rejects.toThrow("did not advertise required session config option 'model'");
    expect(existsSync(join(stateDir, '.acp-session-id'))).toBe(false);

    const options = JSON.stringify([{ id: 'model', name: 'Model', category: 'model',
      type: 'select', currentValue: 'default',
      options: [{ value: 'brain-model', name: 'Brain model' }] }]);
    const retried = await AcpSession.start({
      ...common, env: { ACP_FIXTURE_CONFIG_OPTIONS: options },
    });
    expect(readFileSync(join(stateDir, '.acp-session-id'), 'utf8')).toBe('fixture-session\n');
    expect(retried.snapshot().runtimeModel).toEqual({ value: 'brain-model', label: 'Brain model' });
    await retried.close();
  });

  it('reports adapter-resolved effective and native modes in the live snapshot', async () => {
    const permissionMode = { fleetMode: 'allow' as const, nativeMode: 'bypassPermissions' };
    const session = await start('allow', { permissionMode });
    expect(session.snapshot().permissionMode).toEqual(permissionMode);
    await session.close();
  });

  it('issues no session/set_mode when no mode is configured', async () => {
    const session = await start('allow');
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text?.startsWith('mode:'))).toBe(false);
    await session.close();
  });

  it('delivers the permission mode after loading a persisted session too', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-'));
    dirs.push(stateDir);
    writeFileSync(join(stateDir, '.acp-session-id'), 'fixture-session\n');
    const session = await AcpSession.start({
      name: 'A',
      argv: [process.execPath, fixture],
      cwd: stateDir,
      env: { ACP_FIXTURE_LOAD_SESSION: '1' },
      stateDir,
      mode: 'resume',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      modeId: 'plan',
      log: () => {},
    });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'mode:plan')).toBe(true);
    await session.close();
  });

  it('reapplies required session config after loading a persisted session', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-'));
    dirs.push(stateDir);
    writeFileSync(join(stateDir, '.acp-session-id'), 'fixture-session\n');
    const options = JSON.stringify([{ id: 'effort', name: 'Effort', category: 'thought_level',
      type: 'select', currentValue: 'low', options: [{ value: 'high', name: 'High' }] }]);
    const session = await AcpSession.start({
      name: 'A', argv: [process.execPath, fixture], cwd: stateDir,
      env: { ACP_FIXTURE_LOAD_SESSION: '1', ACP_FIXTURE_CONFIG_OPTIONS: options },
      stateDir, mode: 'resume',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      configSelections: [{ configId: 'effort', value: 'high' }], log: () => {},
    });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'config:effort=high')).toBe(true);
    expect(session.snapshot().reasoningEffort).toEqual({ value: 'high', label: 'High' });
    await session.close();
  });

  it('reapplies required session config after resuming a persisted session', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-'));
    dirs.push(stateDir);
    writeFileSync(join(stateDir, '.acp-session-id'), 'fixture-session\n');
    const options = JSON.stringify([{ id: 'model', name: 'Model', category: 'model',
      type: 'select', currentValue: 'default',
      options: [{ value: 'brain-model', name: 'Brain model' }] }]);
    const session = await AcpSession.start({
      name: 'A', argv: [process.execPath, fixture], cwd: stateDir,
      env: { ACP_FIXTURE_RESUME_SESSION: '1', ACP_FIXTURE_CONFIG_OPTIONS: options },
      stateDir, mode: 'resume',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      configSelections: [{ configId: 'model', value: 'brain-model' }], log: () => {},
    });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'config:model=brain-model')).toBe(true);
    expect(session.snapshot().runtimeModel).toEqual({ value: 'brain-model', label: 'Brain model' });
    await session.close();
  });

  it('a failed session/set_mode logs loudly but leaves the session usable', async () => {
    const logs: string[] = [];
    const session = await start('allow', {
      modeId: 'bypassPermissions',
      env: { ACP_FIXTURE_SET_MODE_FAIL: '1' },
      log: line => logs.push(line),
    });
    expect(logs.some(l => l.includes('set_mode') && l.includes('agent default'))).toBe(true);
    const result = await session.submitPrompt('hello');
    expect(result).toMatchObject({ succeeded: true, output: 'echo:hello' });
    await session.close();
  });

  it('queues a prompt behind a running turn instead of waiting for it', async () => {
    const session = await start();
    const busy = session.submitPrompt('block 1500');        // a turn that runs for 1.5s
    await new Promise(r => setTimeout(r, 50));              // let it actually start

    const started = Date.now();
    const queued = await session.queuePrompt('second');
    const elapsed = Date.now() - started;

    expect(queued.promptId).toBeTruthy();
    expect(queued.queuedBehind).toBeGreaterThan(0);          // it can see the busy turn
    expect(elapsed).toBeLessThan(500);                       // …and did not wait for it
    expect(session.snapshot().alive).toBe(true);

    const busyResult = await busy;
    const queuedResult = await queued.completion;
    expect(busyResult).toMatchObject({ succeeded: true, output: 'echo:block 1500' });
    expect(queuedResult).toMatchObject({ succeeded: true, output: 'echo:second' });
    await session.close();
  });

  it('queuePrompt on a dead session is a typed offline error', async () => {
    const session = await start();
    await session.close();
    const error = await session.queuePrompt('hi').then(() => null, e => e as SessionControlError);
    expect(error).toBeInstanceOf(SessionControlError);
    expect(error!.kind).toBe('offline');
  });

  it('exposes prompt submission and snapshots over the role control socket', async () => {
    const session = await start();
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    const snapshot = await controlRequest(stateDir, { command: 'snapshot' });
    expect(snapshot.ok).toBe(true);
    expect(snapshot.result).toMatchObject({ backend: 'acp', alive: true });
    const prompt = await controlRequest(stateDir, { command: 'submit_prompt', text: 'control' });
    expect(prompt.ok).toBe(true);
    expect(prompt.result).toMatchObject({ state: 'queued' });
    await control.close();
    await session.close();
  });

  it('queues a Fleet notice with a technical origin, never as owner or human input', async () => {
    const session = await start();
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const queue = vi.spyOn(session, 'queuePrompt');
      const status = await controlRequest(stateDir, { command: 'status' });
      expect((status.result as { features: string[] }).features).toContain('fleet_notice_v1');
      const unknown = await controlRequest(stateDir, { command: 'fleet_notice', notice: 'other', text: 'x' });
      expect(unknown).toMatchObject({ ok: false, kind: 'rejected' });
      const oversized = await controlRequest(stateDir, { command: 'fleet_notice', notice: 'owner_channel', text: 'x'.repeat(4097) });
      expect(oversized).toMatchObject({ ok: false, kind: 'rejected' });
      expect(queue).not.toHaveBeenCalled();
      const queued = await controlRequest(stateDir, { command: 'fleet_notice', notice: 'owner_channel', text: 'Primary channel changed.' });
      expect(queued).toMatchObject({ ok: true, result: { state: 'queued' } });
      expect(queue).toHaveBeenCalledWith('[fleet-notice:owner_channel] Primary channel changed.', {
        origin: { kind: 'fleet-monitor' }, interrupt: false, steer: false,
      });
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('routes typed spawn requests only through the attached live role spawner', async () => {
    const session = await start();
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const unavailable = await controlRequest(stateDir, {
        command: 'fleet_spawn', spawn: { name: 'Worker' },
      });
      expect(unavailable).toMatchObject({ ok: false, kind: 'rejected' });

      const spawn = vi.fn(async options => ({
        caller: 'Coordinator', role: options.name, lifetime: 'temporary' as const,
        statePath: '/state/Worker', harness: 'codex', session: 'acp' as const,
        model: 'gpt-test', monitor: { mode: 'fleet' as const, interrupt: true },
        inherited: ['harness', 'session'], creationActionId: 'action-1',
        brainSummary: 'ref:B (inherited)', roleSummary: 'ref:R (inherited)',
      }));
      control.setFleetSpawner(spawn);
      const response = await controlRequest(stateDir, {
        command: 'fleet_spawn', spawn: { name: 'Worker', temp: true },
      });
      expect(response).toMatchObject({
        ok: true, result: { caller: 'Coordinator', role: 'Worker', lifetime: 'temporary' },
      });
      expect(spawn).toHaveBeenCalledWith({ name: 'Worker', temp: true });
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('scopes owner-channel management to the authenticated role socket and attached live handle', async () => {
    const session = await start();
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const unavailable = await controlRequest(stateDir, {
        command: 'owner_channel_manage', ownerChannel: { action: 'owner_list' },
      });
      expect(unavailable).toMatchObject({ ok: false, kind: 'rejected' });
      expect(unavailable.error).toMatch(/disabled or unavailable/);

      const manage = vi.fn(async () => ({
        action: 'owner_list' as const, integrity: { ok: true },
        owners: [{ cid: 'A'.repeat(64), source: 'baseline' as const, effective: true }],
      }));
      control.setOwnerChannel({
        start: async () => {}, drain: async () => {}, close: async () => {}, manage,
      });
      const response = await controlRequest(stateDir, {
        command: 'owner_channel_manage', ownerChannel: { action: 'owner_list' },
      });
      expect(response.ok).toBe(true);
      expect(manage).toHaveBeenCalledWith({ action: 'owner_list' });

      const forged = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const socket = createConnection(controlSocketPath(stateDir));
        let body = '';
        socket.setEncoding('utf8');
        socket.once('error', reject);
        socket.on('data', chunk => { body += chunk; });
        socket.once('end', () => resolve(JSON.parse(body.trim()) as Record<string, unknown>));
        socket.once('connect', () => socket.end(JSON.stringify({
          version: 1, id: 'forged-task-open', token: 'wrong-token',
          command: 'owner_channel_manage',
          ownerChannel: { action: 'task_open', requestId: 'a'.repeat(64) },
        }) + '\n'));
      });
      expect(forged).toMatchObject({ ok: false, error: 'unauthorized' });
      expect(manage).toHaveBeenCalledTimes(1);

      control.setOwnerChannel(undefined);
      const draining = await controlRequest(stateDir, {
        command: 'owner_channel_manage', ownerChannel: { action: 'contact_list' },
      });
      expect(draining).toMatchObject({ ok: false, kind: 'rejected' });
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('steers a live prompt instead of waiting behind it', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const active = session.submitPrompt('permission');
    for (let i = 0; i < 20 && session.snapshot().readiness !== 'awaiting_permission'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const steered = await session.submitPrompt('important message', { steer: true });
    expect(steered).toMatchObject({
      accepted: true, outcome: 'inconclusive', detail: 'injected',
    });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'steer:important message')).toBe(true);
    await session.interrupt();
    expect(await active).toMatchObject({ outcome: 'cancelled', cancellationSource: 'local-console' });
    session.setControllerAttached(false);
    await session.close();
  });

  it('defers an after_tool wake until terminal ACP tool evidence, then steers without cancellation', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-tool-gate-')); dirs.push(gateDir);
    const gate = join(gateDir, 'held'); writeFileSync(gate, 'held');
    const session = await start('allow', { env: { ACP_FIXTURE_TOOLWAIT_HOLD_FILE: gate } });
    let active: ReturnType<AcpSession['submitPrompt']> | undefined;
    let pending: ReturnType<AcpSession['submitPromptAfterTool']> | undefined;
    try {
      active = session.submitPrompt('toolwait 120');
      await vi.waitFor(() => expect(session.eventsSince(0).some(event =>
        event.kind === 'tool_call' && event.toolCallId === 'wait-tool' && event.status === 'in_progress')).toBe(true));
      expect(session.eventsSince(0).some(event =>
        event.kind === 'tool_call' && event.toolCallId === 'wait-tool' && event.status === 'completed')).toBe(false);
      pending = session.submitPromptAfterTool('safe wake', {
        origin: { kind: 'fleet-monitor' }, steer: true,
      });
      await vi.waitFor(() => expect(session.eventsSince(0).filter(event => event.kind === 'monitor_delivery')
        .map(event => event.status)).toEqual(['deferred']));
      expect(session.eventsSince(0).some(event =>
        event.kind === 'tool_call' && event.toolCallId === 'wait-tool' && event.status === 'completed')).toBe(false);
      rmSync(gate);
      const delivered = await pending;
      expect(delivered).toMatchObject({
        accepted: true, detail: 'injected',
        safeBoundary: { state: 'after_tool', activeToolCount: 0 },
      });
      expect(session.eventsSince(0).filter(event => event.kind === 'monitor_delivery')
        .map(event => event.status)).toEqual(['deferred', 'after_tool']);
      expect(session.eventsSince(0).some(event =>
        event.kind === 'turn_stop' && event.cancellationSource === 'fleet-monitor')).toBe(false);
      expect(await active).toMatchObject({ outcome: 'completed' });

      const ledger = readFileSync(join(dirs.at(-1)!, '.conversation', 'events-000001.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line));
      const toolCompleted = ledger.findIndex(event =>
        event.kind === 'tool.upsert' && event.payload?.status === 'completed');
      const boundary = ledger.findIndex(event =>
        event.kind === 'monitor.delivery' && event.payload?.state === 'after_tool');
      expect(toolCompleted).toBeGreaterThanOrEqual(0);
      expect(boundary).toBeGreaterThan(toolCompleted);
      expect(JSON.stringify(ledger.filter(event => event.kind === 'monitor.delivery')))
        .not.toContain('safe wake');
    } finally {
      rmSync(gate, { force: true });
      await session.close();
      await active?.catch(() => {});
      await pending?.catch(() => {});
    }
  });

  it('steers an after_tool wake directly when no tool or permission is active', async () => {
    const session = await start();
    const result = await session.submitPromptAfterTool('idle wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    expect(result).toMatchObject({
      accepted: true, detail: 'startedNewTurn',
      safeBoundary: { state: 'direct', waitedMs: 0, activeToolCount: 0 },
    });
    expect(session.eventsSince(0).some(event => event.kind === 'monitor_delivery'
      && event.status === 'direct')).toBe(true);
    await session.close();
  });

  it('never settles a pending permission for after_tool and waits through its reserved tool', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const active = session.submitPrompt('permission');
    for (let i = 0; i < 50 && session.snapshot().readiness !== 'awaiting_permission'; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const permission = session.eventsSince(0).find(event =>
      event.kind === 'permission' && event.status === 'pending')!;
    let delivered = false;
    const wake = session.submitPromptAfterTool('permission-safe wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    }).then(result => { delivered = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(delivered).toBe(false);
    expect(session.eventsSince(0).filter(event =>
      event.kind === 'permission' && event.status === 'completed')).toHaveLength(0);
    const allow = permission.options!.find(option => option.kind.startsWith('allow'))!;
    expect(session.respondPermission(permission.permissionId!, allow.optionId)).toBe(true);
    expect(await active).toMatchObject({ outcome: 'completed' });
    expect(await wake).toMatchObject({ safeBoundary: { state: 'after_tool' } });
    expect(session.eventsSince(0)).toContainEqual(expect.objectContaining({
      kind: 'permission', status: 'completed', decision: 'allowed', decisionSource: 'manual',
    }));
    session.setControllerAttached(false);
    await session.close();
  });

  it('releases a denied permission reservation and steers without adding an automatic decision', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const active = session.submitPrompt('permission');
    for (let i = 0; i < 50 && session.snapshot().readiness !== 'awaiting_permission'; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const permission = session.eventsSince(0).find(event =>
      event.kind === 'permission' && event.status === 'pending')!;
    const wake = session.submitPromptAfterTool('denied-permission wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    const reject = permission.options!.find(option => option.kind.startsWith('reject'))!;
    expect(session.respondPermission(permission.permissionId!, reject.optionId)).toBe(true);
    expect(await active).toMatchObject({ outcome: 'completed' });
    expect(await wake).toMatchObject({ safeBoundary: { state: 'after_tool' } });
    const settled = session.eventsSince(0).filter(event =>
      event.kind === 'permission' && event.status === 'completed');
    expect(settled).toEqual([expect.objectContaining({
      decision: 'denied', decisionSource: 'manual',
    })]);
    session.setControllerAttached(false);
    await session.close();
  });

  it('keeps after_tool deferred until every duplicate permission reservation settles', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const active = session.submitPrompt('permission twice');
    for (let i = 0; i < 50 && session.eventsSince(0)
      .filter(event => event.kind === 'permission' && event.status === 'pending').length < 2; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const permissions = session.eventsSince(0).filter(event =>
      event.kind === 'permission' && event.status === 'pending');
    expect(permissions).toHaveLength(2);

    let delivered = false;
    const wake = session.submitPromptAfterTool('duplicate-permission-safe wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    }).then(result => { delivered = true; return result; });
    const firstReject = permissions[0].options!.find(option => option.kind === 'reject_once')!;
    expect(session.respondPermission(permissions[0].permissionId!, firstReject.optionId)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 40));
    const deliveredAfterFirst = delivered;
    const snapshotAfterFirst = session.snapshot();

    const secondReject = permissions[1].options!.find(option => option.kind === 'reject_once')!;
    expect(session.respondPermission(permissions[1].permissionId!, secondReject.optionId)).toBe(true);
    const wakeResult = await wake;
    const activeResult = await active;

    expect(deliveredAfterFirst).toBe(false);
    expect(snapshotAfterFirst).toMatchObject({
      readiness: 'awaiting_permission', pendingPermissionId: permissions[1].permissionId,
    });
    expect(wakeResult).toMatchObject({
      safeBoundary: { state: 'after_tool', activeToolCount: 0 },
    });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'agent_text' && event.text === 'steer:duplicate-permission-safe wake')).toBe(true);
    expect(session.eventsSince(0).some(event => event.cancellationSource === 'fleet-monitor')).toBe(false);
    expect(activeResult).toMatchObject({ outcome: 'completed' });
    session.setControllerAttached(false);
    await session.close();
  });

  it('uses real scheduled-loop reservation IDs internally while emitting only redacted IDs', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    let activeCompleted = false;
    const active = session.submitPrompt('permission linger 150', {
      origin: { kind: 'self-reminder', revision: 1, reminderId: 'health', eventId: 'scheduled_permission' },
    }).then(result => { activeCompleted = true; return result; });
    for (let i = 0; i < 50 && session.snapshot().readiness !== 'awaiting_permission'; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const permission = session.eventsSince(0).find(event =>
      event.kind === 'permission' && event.status === 'pending')!;
    expect(permission).toMatchObject({
      toolCallId: 'scheduled-loop-tool', title: 'Fixture edit',
    });

    const wake = session.submitPromptAfterTool('scheduled permission wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    const reject = permission.options!.find(option => option.kind === 'reject_once')!;
    expect(session.respondPermission(permission.permissionId!, reject.optionId)).toBe(true);
    expect(await wake).toMatchObject({ safeBoundary: { state: 'after_tool', activeToolCount: 0 } });
    expect(activeCompleted).toBe(false);

    const sessionEvents = readFileSync(join(dirs.at(-1)!, '.session-events.jsonl'), 'utf8');
    const conversationEvents = readFileSync(
      join(dirs.at(-1)!, '.conversation', 'events-000001.jsonl'), 'utf8');
    expect(sessionEvents).toContain('scheduled-loop-tool');
    expect(conversationEvents).toContain('scheduled-loop-tool');
    expect(sessionEvents).not.toContain('fixture-tool');
    expect(conversationEvents).not.toContain('fixture-tool');

    expect(await active).toMatchObject({ outcome: 'completed' });
    session.setControllerAttached(false);
    await session.close();
  });

  it('redacts real scheduled-loop lifecycle IDs from events and the durable conversation', async () => {
    const session = await start();
    await session.submitPrompt('rich scheduled lifecycle', {
      origin: { kind: 'self-reminder', revision: 1, reminderId: 'health', eventId: 'scheduled_rich' },
    });

    const rawSessionEvents = readFileSync(join(dirs.at(-1)!, '.session-events.jsonl'), 'utf8');
    const rawConversationEvents = readFileSync(
      join(dirs.at(-1)!, '.conversation', 'events-000001.jsonl'), 'utf8');
    const sessionToolEvents = rawSessionEvents.trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.kind === 'tool_call' || event.kind === 'tool_update');
    const conversationToolEvents = rawConversationEvents.trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.kind === 'tool.upsert');

    expect(sessionToolEvents).toHaveLength(2);
    expect(sessionToolEvents.map(event => event.toolCallId)).toEqual([
      'scheduled-loop-tool', 'scheduled-loop-tool',
    ]);
    expect(conversationToolEvents).toHaveLength(2);
    expect(conversationToolEvents.map(event => event.toolCallId)).toEqual([
      'scheduled-loop-tool', 'scheduled-loop-tool',
    ]);
    expect(conversationToolEvents.map(event => event.payload.toolCallId)).toEqual([
      'scheduled-loop-tool', 'scheduled-loop-tool',
    ]);
    expect(rawSessionEvents).toContain('scheduled-loop-tool');
    expect(rawConversationEvents).toContain('scheduled-loop-tool');
    expect(rawSessionEvents).not.toContain('rich-tool');
    expect(rawConversationEvents).not.toContain('rich-tool');

    await session.close();
  });

  it('queues multiple after_tool wakes on one tool boundary without cancellation', async () => {
    const session = await start();
    // The tool must still be running when both wakes are queued below. The fixture
    // completes it on a timer of its own, so leave a wide margin: at 100ms a loaded
    // runner finished the tool first and both wakes were (correctly) delivered direct.
    const active = session.submitPrompt('toolwait 1500');
    for (let i = 0; i < 50 && !session.eventsSince(0)
      .some(event => event.kind === 'tool_call' && event.status === 'in_progress'); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const first = session.submitPromptAfterTool('first safe wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    const second = session.submitPromptAfterTool('second safe wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    const results = await Promise.all([first, second]);
    expect(results).toEqual([
      expect.objectContaining({ safeBoundary: expect.objectContaining({ state: 'after_tool' }) }),
      expect.objectContaining({ safeBoundary: expect.objectContaining({ state: 'after_tool' }) }),
    ]);
    expect(session.eventsSince(0).filter(event => event.kind === 'agent_text'
      && event.text?.startsWith('steer:')).map(event => event.text)).toEqual([
      'steer:first safe wake', 'steer:second safe wake',
    ]);
    expect(session.eventsSince(0).some(event => event.cancellationSource === 'fleet-monitor')).toBe(false);
    await active;
    await session.close();
  });

  it('uses visible non-cancelling steering when an active tool exceeds the after_tool bound', async () => {
    const session = await start('allow', { afterToolBoundaryTimeoutMs: 40 });
    const active = session.submitPrompt('late');
    for (let i = 0; i < 50 && !session.eventsSince(0)
      .some(event => event.kind === 'tool_call' && event.status === 'in_progress'); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const wake = await session.submitPromptAfterTool('timeout wake', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    expect(wake).toMatchObject({
      accepted: true, detail: 'injected',
      safeBoundary: { state: 'timeout', activeToolCount: 1 },
    });
    expect(session.eventsSince(0)).toContainEqual(expect.objectContaining({
      kind: 'monitor_delivery', status: 'timeout', activeToolCount: 1,
    }));
    expect(session.eventsSince(0).some(event => event.kind === 'permission'
      && event.decisionSource === 'automatic')).toBe(false);
    await session.interrupt('owner');
    expect(await active).toMatchObject({ outcome: 'cancelled', cancellationSource: 'owner' });
    await session.close();
  });

  it('queues a delayed monitor boundary delivery behind the Owner turn that replaced its original turn', async () => {
    const session = await start('allow', { afterToolBoundaryTimeoutMs: 2_000 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const boundary = vi.spyOn(session as any, 'waitForToolBoundary').mockImplementation(async () => { await gate; return true; });
    try {
      const original = session.submitPrompt('late');
      await expect.poll(() => session.eventsSince(0).some(event => event.kind === 'tool_call' && event.status === 'in_progress')).toBe(true);
      const wake = session.submitPromptAfterTool('delayed mail', { origin: { kind: 'fleet-monitor' }, steer: true });
      await expect.poll(() => boundary.mock.calls.length).toBe(1);
      await session.interrupt('local-console');
      expect((await original).outcome).toBe('cancelled');
      const voice = await session.queuePrompt('block 400', { origin: { kind: 'owner-admin-console' } });
      await expect.poll(() => session.snapshot().activePromptSource).toBe('owner-admin-console');
      release();
      expect((await voice.completion).succeeded).toBe(true);
      expect((await wake).succeeded).toBe(true);
      const events = session.conversationPage({ limit: 100 }).events;
      const voiceFinished = events.findIndex(event => event.kind === 'turn.completed' && event.promptId === voice.promptId);
      const mailStarted = events.findIndex(event => event.kind === 'prompt.started' && event.source === 'fleet_monitor');
      expect(voiceFinished).toBeGreaterThan(-1);
      expect(mailStarted).toBeGreaterThan(voiceFinished);
      expect(session.eventsSince(0).filter(event => event.kind === 'turn_stop' && event.cancellationSource === 'fleet-monitor')).toHaveLength(0);
    } finally { release(); boundary.mockRestore(); await session.close(); }
  });

  it('lets an explicit human interrupt bypass an after_tool wait immediately', async () => {
    const session = await start('allow', { afterToolBoundaryTimeoutMs: 2_000 });
    const active = session.submitPrompt('late');
    for (let i = 0; i < 50 && !session.eventsSince(0)
      .some(event => event.kind === 'tool_call' && event.status === 'in_progress'); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    const wake = session.submitPromptAfterTool('wake after owner interrupt', {
      origin: { kind: 'fleet-monitor' }, steer: true,
    });
    await session.interrupt('local-console');
    expect(await active).toMatchObject({ outcome: 'cancelled', cancellationSource: 'local-console' });
    expect(await wake).toMatchObject({ safeBoundary: { state: 'after_tool' } });
    expect(session.eventsSince(0).filter(event => event.kind === 'turn_stop'
      && event.cancellationSource === 'fleet-monitor')).toHaveLength(0);
    await session.close();
  });

  it('cancels a live prompt before interrupting delivery starts a new turn', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const active = session.submitPrompt('permission');
    for (let i = 0; i < 20 && session.snapshot().readiness !== 'awaiting_permission'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const delivered = session.submitPrompt('wake', { interrupt: true, steer: true });
    expect((await active).outcome).toBe('cancelled');
    expect(await delivered).toMatchObject({
      accepted: true, outcome: 'inconclusive', detail: 'startedNewTurn',
    });
    session.setControllerAttached(false);
    await session.close();
  });

  it('escalates an ignored cancellation by restarting the adapter, failing the turn exactly once', async () => {
    const session = await start('allow', { cancelGraceMs: 200 });
    const queued = await session.queuePrompt('stubborn block 60000');
    await waitForRunning(session);
    // An explicit interrupt that had to force recovery still SUCCEEDED: the
    // turn is over. Only the outcome says how, so no consumer reports a failure.
    await expect(session.interrupt('owner')).resolves.toEqual({
      state: 'forced', reasonCode: ACP_CANCEL_DEADLINE_EXCEEDED,
    });

    // The adapter never honors the cancel; after the grace period the session
    // must recover by force instead of leaving the turn (and its owner) hung.
    const result = await queued.completion;
    expect(result).toMatchObject({ succeeded: false, outcome: 'failed' });
    // SIGTERM delivery is asynchronous; wait for the adapter's exit record.
    for (let i = 0; i < 100 && session.exitResult() === null; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.isAlive()).toBe(false);
    expect(session.exitResult()).not.toBeNull();
    expect(session.exitResult()?.detail).toContain(ACP_CANCEL_DEADLINE_EXCEEDED);
    await expect(session.queuePrompt('owner turn arriving during restart')).rejects.toMatchObject({
      kind: 'control-unavailable', reasonCode: ACP_CANCEL_DEADLINE_EXCEEDED,
    });

    const events = session.eventsSince(0);
    const escalations = events.filter(event =>
      event.kind === 'error' && event.status === ACP_CANCEL_DEADLINE_EXCEEDED);
    expect(escalations).toHaveLength(1);
    // The escalated turn terminates through the failure path only: no
    // turn_stop means no second, contradictory completion was produced.
    expect(events.filter(event => event.kind === 'turn_stop')).toHaveLength(0);
    await session.close();
  });

  it('hard-kills an adapter that ignores both cancellation and SIGTERM within a second bound', async () => {
    const startedAt = Date.now();
    const session = await start('allow', {
      cancelGraceMs: 50, cancelTerminateGraceMs: 75,
      env: { ACP_FIXTURE_IGNORE_SIGTERM: '1' },
    });
    const queued = await session.queuePrompt('stubborn block 60000');
    await waitForRunning(session);
    await expect(session.interrupt('owner')).resolves.toMatchObject({
      state: 'forced', reasonCode: ACP_CANCEL_DEADLINE_EXCEEDED,
    });
    expect(session.isAlive()).toBe(true);
    for (let i = 0; i < 100 && session.isAlive(); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    expect(session.isAlive()).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect((await queued.completion).detail).toContain(ACP_CANCEL_DEADLINE_EXCEEDED);
    expect(session.exitResult()).toMatchObject({ signal: 'SIGKILL' });
    await session.close();
  });

  it('settles an in-flight turn when the adapter dies without ever answering', async () => {
    const session = await start('allow');
    const queued = await session.queuePrompt('block 60000');
    await waitForRunning(session);

    // The adapter is gone mid-turn. Nothing will ever answer that request, so
    // the turn must terminate here: a completion that never settles is what
    // held a scheduled run `active` — and every later tick skipped_busy —
    // for the rest of the process's life.
    process.kill(session.pid, 'SIGKILL');
    const result = await Promise.race([
      queued.completion,
      new Promise(resolve => setTimeout(() => resolve('NEVER_SETTLED'), 3_000)),
    ]);
    expect(result).toMatchObject({ succeeded: false, outcome: 'failed' });
    for (let i = 0; i < 100 && session.exitResult() === null; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.isAlive()).toBe(false);
    await session.close();
  });

  it('does not leave a cancellation waiting when the adapter dies inside the grace', async () => {
    const session = await start('allow', { cancelGraceMs: 2_000 });
    const queued = await session.queuePrompt('stubborn block 60000');
    await waitForRunning(session);

    const interrupted = session.interrupt('owner');
    // Killed by something else entirely while the cancel was still in grace.
    setTimeout(() => process.kill(session.pid, 'SIGKILL'), 50);
    const outcome = await Promise.race([
      interrupted,
      new Promise(resolve => setTimeout(() => resolve('NEVER_SETTLED'), 3_000)),
    ]);
    expect(outcome).toEqual({ state: 'settled' });
    expect((await queued.completion).succeeded).toBe(false);
    await session.close();
  });

  it('never escalates a cancellation the adapter honors within the grace period', async () => {
    const session = await start('allow', { cancelGraceMs: 200 });
    const queued = await session.queuePrompt('block 60000');
    await waitForRunning(session);
    await session.interrupt('owner');
    expect(await queued.completion).toMatchObject({
      accepted: true, outcome: 'cancelled', succeeded: false, cancellationSource: 'owner',
    });

    // Well past the grace period the adapter must still be alive and undamaged.
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(session.isAlive()).toBe(true);
    expect(session.eventsSince(0).some(event =>
      event.kind === 'error' && event.text?.includes('ignored cancellation'))).toBe(false);
    // …and fully usable: the next turn completes normally.
    expect(await session.submitPrompt('hello')).toMatchObject({
      succeeded: true, output: 'echo:hello',
    });
    await session.close();
  });

  it('an escalation armed for one turn cannot fire into a later turn', async () => {
    const session = await start('allow', { cancelGraceMs: 200 });
    const first = await session.queuePrompt('block 60000');
    await waitForRunning(session);
    await session.interrupt('owner');
    expect((await first.completion).outcome).toBe('cancelled');

    // A new turn starts after the cancelled one; the old grace timer must not
    // kill the adapter out from under it.
    const second = session.submitPrompt('block 300');
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(session.isAlive()).toBe(true);
    expect(await second).toMatchObject({ succeeded: true });
    expect(session.eventsSince(0).some(event =>
      event.kind === 'error' && event.text?.includes('ignored cancellation'))).toBe(false);
    await session.close();
  });

  it('marks only a fleet-monitor interruption with internal provenance', async () => {
    const session = await start('ask');
    session.setControllerAttached(true);
    const active = session.submitPrompt('permission');
    for (let i = 0; i < 20 && session.snapshot().readiness !== 'awaiting_permission'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const delivered = session.submitPrompt('wake', {
      interrupt: true, steer: true, interruptSource: 'fleet-monitor',
    });
    expect(await active).toMatchObject({
      outcome: 'cancelled', cancellationSource: 'fleet-monitor',
    });
    expect(await delivered).toMatchObject({
      accepted: true, outcome: 'inconclusive', detail: 'startedNewTurn',
    });
    session.setControllerAttached(false);
    await session.close();
  });
});

describe('role control failures are typed', () => {
  it('reports a forced cancellation to the control plane as accepted, not failed', async () => {
    const session = await start('allow', { cancelGraceMs: 120 });
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const queued = await session.queuePrompt('stubborn block 60000');
      await waitForRunning(session);

      // The adapter ignores the cancel, so recovery is forced. The turn IS
      // cancelled, so `interrupt` must not reach the operator as an error —
      // that is what made commands, control and web report a failed stop.
      const response = await controlRequest(stateDir, { command: 'interrupt' }, 5_000);
      expect(response.ok).toBe(true);
      expect(response.error).toBeUndefined();
      expect(response.result).toEqual({
        state: 'forced', reasonCode: ACP_CANCEL_DEADLINE_EXCEEDED,
      });

      expect((await queued.completion).succeeded).toBe(false);
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('carries the forced outcome into an idempotent interrupt_v2 receipt', async () => {
    const session = await start('allow', { cancelGraceMs: 120 });
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const queued = await session.queuePrompt('stubborn block 60000');
      await waitForRunning(session);
      const receipt = await controlRequest(
        stateDir, { command: 'interrupt_v2', version: 3, commandId: 'cmd-forced' }, 5_000);
      expect(receipt.ok).toBe(true);
      expect(receipt.result).toMatchObject({
        accepted: true, commandId: 'cmd-forced',
        state: 'forced', reasonCode: ACP_CANCEL_DEADLINE_EXCEEDED,
      });
      // A replay of the same command id returns the recorded receipt verbatim
      // rather than re-cancelling a session that is already being reclaimed.
      const replay = await controlRequest(
        stateDir, { command: 'interrupt_v2', version: 3, commandId: 'cmd-forced' }, 5_000);
      expect(replay.result).toEqual(receipt.result);
      expect((await queued.completion).succeeded).toBe(false);
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('reports a cooperative cancellation as settled', async () => {
    const session = await start('allow', { cancelGraceMs: 2_000 });
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const queued = await session.queuePrompt('block 60000');
      await waitForRunning(session);
      const response = await controlRequest(stateDir, { command: 'interrupt' }, 5_000);
      expect(response.ok).toBe(true);
      expect(response.result).toEqual({ state: 'settled' });
      expect((await queued.completion).outcome).toBe('cancelled');
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('accepts a prompt into a busy session promptly, and says how deep the queue is', async () => {
    const session = await start();
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const busy = session.submitPrompt('block 1500');
      await new Promise(r => setTimeout(r, 50));

      const started = Date.now();
      const response = await controlRequest(
        stateDir, { command: 'submit_prompt', text: 'while busy' }, 1_000);
      expect(response.ok).toBe(true);                       // NOT an error, NOT a timeout
      expect(response.result).toMatchObject({ state: 'queued' });
      expect((response.result as { queuedBehind: number }).queuedBehind).toBeGreaterThan(0);
      expect(Date.now() - started).toBeLessThan(500);       // returned promptly

      await busy;
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('an absent control socket is control-unavailable, not offline', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-noctl-'));
    dirs.push(stateDir);
    const error = await controlRequest(stateDir, { command: 'status' })
      .then(() => null, e => e as SessionControlError);
    expect(error).toBeInstanceOf(SessionControlError);
    expect(error!.kind).toBe('control-unavailable');
  });

  /** A stand-in control plane, so a failing socket can be produced on demand. */
  async function stubControlPlane(onConnect: (socket: Socket) => void) {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-stub-'));
    dirs.push(stateDir);
    writeFileSync(controlTokenPath(stateDir), 'token\n');
    const live = new Set<Socket>();
    const server = createServer(socket => {
      live.add(socket);
      socket.on('close', () => live.delete(socket));
      onConnect(socket);
    });
    await new Promise<void>(r => { server.listen(controlSocketPath(stateDir), r); });
    return {
      stateDir,
      async close() {
        for (const socket of live) socket.destroy();
        await new Promise<void>(r => { server.close(() => r()); });
      },
    };
  }

  it('a server that never answers is a timeout, not a dead agent', async () => {
    const stub = await stubControlPlane(() => { /* accept, then say nothing */ });
    try {
      const error = await controlRequest(stub.stateDir, { command: 'status' }, 150)
        .then(() => null, e => e as SessionControlError);
      expect(error!.kind).toBe('timeout');
      expect(error!.message).toContain('did not answer');
    } finally {
      await stub.close();
    }
  });

  it('a malformed response is a backend failure', async () => {
    const stub = await stubControlPlane(socket => socket.write('not json at all\n'));
    try {
      const error = await controlRequest(stub.stateDir, { command: 'status' }, 2_000)
        .then(() => null, e => e as SessionControlError);
      expect(error!.kind).toBe('backend');
      expect(error!.message).toContain('malformed control response');
    } finally {
      await stub.close();
    }
  });

  it('an explicit refusal is rejected, and says the role is running', async () => {
    const session = await start();
    const stateDir = dirs.at(-1)!;
    const control = new RoleControlServer(stateDir, session, () => {});
    await control.start();
    try {
      const response = await controlRequest(
        stateDir, { command: 'respond_permission', permissionId: 'stale', optionId: 'allow' });
      expect(response.ok).toBe(false);
      expect(response.kind).toBe('rejected');
      expect(livenessNote('rejected', 'A')).toContain('is running');
    } finally {
      await control.close();
      await session.close();
    }
  });

  it('only offline claims the agent is gone', () => {
    expect(livenessNote('offline', 'A')).toContain('confirmed offline');
    for (const kind of ['control-unavailable', 'timeout', 'backend'] as const)
      expect(livenessNote(kind, 'A')).not.toContain('confirmed offline');
    expect(livenessNote('timeout', 'A')).toContain('busy agent looks exactly like this');
  });
});

// ── defect 3: what a role declares has to reach session/new ─────────────────
//
// `mcpServers` was hard-coded to `[]` on new, resume and load, and `_meta` was
// never sent at all — so a role's own MCP servers had no route to an ACP session,
// and the `--settings` overlay that carries `harness_options.plugins` had none
// either (the adapter owns the launched argv). These assert the wire, not
// the adapter: the fixture echoes back the params it was actually given.
describe('session/new carries the role\'s declared servers and agent options', () => {
  const params = async (over: Partial<Parameters<typeof AcpSession.start>[0]> = {}) => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-acp-'));
    dirs.push(stateDir);
    const session = await AcpSession.start({
      name: 'A',
      argv: [process.execPath, fixture],
      cwd: stateDir,
      env: { ACP_FIXTURE_ECHO_SESSION_PARAMS: '1' },
      stateDir,
      mode: 'fresh',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      permissionMetadataSource: 'codex-acp',
      scrubObsoleteOursAutostart: true,
      log: () => {},
      ...over,
    });
    const echoed = session.eventsSince(0)
      .find(e => e.kind === 'agent_text' && e.text?.startsWith('new-params:'));
    await session.close();
    return JSON.parse((echoed as { text: string }).text.slice('new-params:'.length));
  };

  it('sends the declared servers and the agent _meta options', async () => {
    expect(await params({
      mcpServers: [{ name: 'ours', command: 'ours-mcp', args: ['proxy'], env: [] }],
      sessionMeta: { claudeCode: { options: { strictMcpConfig: true } } },
    })).toEqual({
      mcpServers: [{ name: 'ours', command: 'ours-mcp', args: ['proxy'], env: [] }],
      _meta: { claudeCode: { options: { strictMcpConfig: true } } },
      oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'],
      disableInheritedMcp: '0',
    });
  });

  it('sends protocol-required [] when the role declared nothing', async () => {
    expect(await params()).toEqual({
      mcpServers: [], _meta: null, oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'], disableInheritedMcp: '0',
    });
  });

  it('clears a stale explicit-empty signal for an inherited role', async () => {
    expect(await params({ env: {
      ACP_FIXTURE_ECHO_SESSION_PARAMS: '1',
      OURS_FLEET_CODEX_DISABLE_INHERITED_MCP: '1',
    } })).toEqual({
      mcpServers: [], _meta: null, oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'],
      disableInheritedMcp: '0',
    });
  });

  it.each(['', '0', '1'])('actively scrubs managed OURS_AUTOSTART=%j and exposes ours tools',
    async value => {
      expect(await params({ env: {
        ACP_FIXTURE_ECHO_SESSION_PARAMS: '1', OURS_AUTOSTART: value,
      } })).toMatchObject({
        oursAutostart: null, oursMcpTools: ['choose_identity', 'get_messages'],
      });
    });

  it('does not scrub an arbitrary non-managed ACP child', async () => {
    expect(await params({
      env: { ACP_FIXTURE_ECHO_SESSION_PARAMS: '1', OURS_AUTOSTART: 'custom' },
      scrubObsoleteOursAutostart: false,
    })).toMatchObject({ oursAutostart: 'custom', oursMcpTools: [] });
  });

  it('isolates opposite MCP intents across concurrent role processes', async () => {
    const [inherited, disabled] = await Promise.all([
      params(),
      params({ mcpServers: [] }),
    ]);
    expect(inherited).toEqual({
      mcpServers: [], _meta: null, oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'], disableInheritedMcp: '0',
    });
    expect(disabled).toEqual({
      mcpServers: [], _meta: null, oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'], disableInheritedMcp: '1',
    });
  });

  it('sends an explicit empty list to disable every inherited MCP server', async () => {
    expect(await params({
      mcpServers: [], permissionMetadataSource: 'codex-acp',
    })).toEqual({
      mcpServers: [], _meta: null, oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'], disableInheritedMcp: '1',
    });
  });

  it('never marks an explicit empty list for an unauthenticated/custom ACP agent', async () => {
    expect(await params({ mcpServers: [], permissionMetadataSource: undefined })).toEqual({
      mcpServers: [], _meta: null, oursAutostart: null,
      oursMcpTools: ['choose_identity', 'get_messages'], disableInheritedMcp: null,
    });
  });

  it('starts a temporary Codex-role contract before its first turn with required mcpServers', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-temp-codex-'));
    dirs.push(stateDir);
    const session = await AcpSession.start({
      name: 'tmp-contract-role', argv: [process.execPath, fixture], cwd: stateDir,
      env: { ACP_FIXTURE_REQUIRE_MCP_SERVERS: '1' }, stateDir, mode: 'fresh',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      permissionMetadataSource: 'codex-acp', scrubObsoleteOursAutostart: true, log: () => {},
    });
    expect(await session.submitPrompt('first turn')).toMatchObject({
      succeeded: true, output: 'echo:first turn',
    });
    await session.close();
  });
});

describe.each(['resume', 'load'] as const)('session/%s carries required MCP state', method => {
  it.each([
    ['absent', undefined, '0'],
    ['explicit empty', [], '1'],
    ['one server', [{ name: 'ours', command: 'ours-mcp', args: ['proxy'], env: [] }], '0'],
  ] as const)('%s', async (_label, mcpServers, disableInheritedMcp) => {
    const stateDir = mkdtempSync(join(tmpdir(), `ours-fleet-acp-${method}-`));
    dirs.push(stateDir);
    writeFileSync(join(stateDir, '.acp-session-id'), 'fixture-session\n');
    const session = await AcpSession.start({
      name: 'A', argv: [process.execPath, fixture], cwd: stateDir,
      env: {
        ACP_FIXTURE_ECHO_SESSION_PARAMS: '1',
        ACP_FIXTURE_REQUIRE_MCP_SERVERS: '1',
        ...(method === 'resume'
          ? { ACP_FIXTURE_RESUME_SESSION: '1' }
          : { ACP_FIXTURE_LOAD_SESSION: '1' }),
      },
      stateDir, mode: 'resume',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
      permissionMetadataSource: 'codex-acp',
      scrubObsoleteOursAutostart: true,
      ...(mcpServers === undefined ? {} : { mcpServers: [...mcpServers] }),
      log: () => {},
    });
    const prefix = `${method}-params:`;
    const echoed = session.eventsSince(0)
      .find(event => event.kind === 'agent_text' && event.text?.startsWith(prefix));
    expect(JSON.parse((echoed as { text: string }).text.slice(prefix.length))).toEqual({
      mcpServers: mcpServers ?? [], disableInheritedMcp,
    });
    await session.close();
  });
});

it.each(['effort','reasoning_effort'])('retains the live ACP %s selection for that session only', async id=>{
  const dir=mkdtempSync(join(tmpdir(),'acp-choices-'));
  dirs.push(dir);
  const options=[{id,name:'Effort',type:'select',category:'thought_level',currentValue:'low',
    options:['low','high'].map(value=>({value,name:value}))}];
  const open=(mode:'fresh'|'resume')=>AcpSession.start({name:'A',stateDir:dir,mode,
    argv:[process.execPath,fixture],cwd:dir,env:{ACP_FIXTURE_CONFIG_OPTIONS:JSON.stringify(options),ACP_FIXTURE_RESUME_SESSION:'1'},
    permissions:{approval:'allow',filesystem:'workspace'},log:()=>{},configSelections:[{configId:id,value:'low'}]});
  const first=await open('fresh');
  let generation:string;
  try {
    const current=await first.configureModel();
    generation=current.generation;
    const updated=await first.configureModel({generation,revision:current.revision,kind:'effort',value:'high'});
    expect(updated.fields[0].value).toBe('high');
    expect(updated.error).toBeUndefined();
  }finally{await first.close();}
  const second=await open('resume');
  try{
    const resumed=await second.configureModel();
    expect(resumed.fields[0].value).toBe('high');
    expect(resumed.generation).not.toBe(generation);
  }finally{await second.close();}
});

it('isolates a single identified startup message from an unlabelled ACP preamble', async () => {
  const session = await start();
  try {
    const origin = { kind: 'startup' } as const;
    const message = '{"request_key":"hello:12345678-1234-1234-1234-123456789012","public_greeting":"Hello"}';
    expect((await session.submitPrompt('split introduction', { origin })).output).toBe(message);
    expect((await session.submitPrompt('split introduction extra', { origin })).output).toBe('');
    expect((await session.submitPrompt('split introduction')).output).toBe('private preamble' + message);
  } finally { await session.close(); }
});

it.each([false, true])('exposes and verifies only supported live permission choices (ignored=%s)', async ignored => {
  const session = await start('ask', {
    modeId: 'default',
    confirmPermissionMode(nativeMode) {
      if (!['default', 'bypassPermissions'].includes(nativeMode)) throw Error('unsupported');
      return { nativeMode, fleetMode: nativeMode === 'default' ? 'ask' : 'allow' };
    },
    env: {
      ACP_FIXTURE_IGNORE_CONFIG: ignored ? '1' : '0',
      ACP_FIXTURE_CONFIG_OPTIONS: JSON.stringify([{
        id:'mode', name:'Mode', category:'mode', type:'select', currentValue:'default',
        options:['default','bypassPermissions','unknown'].map(value => ({value, name:value})),
      }]),
    },
  });
  try {
    const {generation, revision, fields} = await session.configureModel();
    expect(fields).toMatchObject([{kind:'permission', value:'default', scope:'session',
      options:[{value:'default'},{value:'bypassPermissions'}]}]);
    const edit = {generation, revision, kind:'permission' as const, value:'bypassPermissions'};
    expect((await session.configureModel({...edit, value:'unknown'})).error).toBe('unsupported');
    expect((await session.configureModel({...edit, generation:'old'})).error).toBe('stale');
    const changed = await session.configureModel(edit);
    expect(changed.error).toBe(ignored ? 'unconfirmed' : undefined);
    expect(session.snapshot().permissionMode?.nativeMode).toBe(ignored ? 'default' : edit.value);
    if (!ignored) expect((await session.configureModel(edit)).error).toBe('stale');
  } finally { await session.close(); }
});

it('offers one live mode for each access choice and keeps the mode a session is already in', async () => {
  const fleet = { default: 'ask', plan: 'ask', acceptEdits: 'auto', auto: 'auto', bypassPermissions: 'allow' } as const;
  for (const [current, values] of [['default', ['default', 'auto', 'bypassPermissions']], ['acceptEdits', ['default', 'acceptEdits', 'bypassPermissions']]] as const) {
    const session = await start('ask', {
      modeId: current, accessModes: { ask: ['default'], auto: ['auto'], allow: ['bypassPermissions'] },
      confirmPermissionMode: nativeMode => ({ nativeMode, fleetMode: fleet[nativeMode as keyof typeof fleet] }),
      env: { ACP_FIXTURE_CONFIG_OPTIONS: JSON.stringify([{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: current,
        options: Object.keys(fleet).map(value => ({ value, name: value })) }]) },
    });
    try {
      const { fields: [field] } = await session.configureModel();
      expect(field).toMatchObject({ value: current,
        options: values.map((value, i) => ({ value, label: ['Ask before changes', 'Auto', 'Allow'][i] })) });
    } finally { await session.close(); }
  }
});

it.each(['refused', 'timeout'])('reports a live mode change that was %s without guessing the active mode', async result => {
  const session = await start('ask', {
    modeId:'default', permissionTimeoutMs:150,
    confirmPermissionMode: nativeMode => ({nativeMode, fleetMode:'ask'}),
    env:{
      ACP_FIXTURE_MODE_EDIT:result,
      ACP_FIXTURE_CONFIG_OPTIONS:JSON.stringify([{
        id:'mode', category:'mode', name:'Mode', type:'select', currentValue:'default',
        options:['default','plan'].map(value => ({value, name:value})),
      }]),
    },
  });
  try {
    const {generation,revision} = await session.configureModel();
    const response = await session.configureModel({generation,revision,kind:'permission',value:'plan'});
    expect(response.error).toBe(result === 'refused' ? 'rejected' : 'unconfirmed');
    const expected = result === 'refused' ? 'default' : undefined;
    expect(response.fields[0].value).toBe(expected);
    if(result === 'timeout') await new Promise(resolve=>setTimeout(resolve,300));
    const current = await session.configureModel();
    expect(current.fields[0].value).toBe(expected);
    expect(current.fields[0].options.map(option=>option.value)).toEqual(['default','plan']);
    expect(session.snapshot().permissionMode?.nativeMode).toBe(expected);
    expect(session.snapshot().confirmed?.includes('permissions')).toBe(result === 'refused');
  } finally { await session.close(); }
});

it('reports busy without changing session access during a running turn', async () => {
  const session = await start('ask', {
    modeId: 'default',
    confirmPermissionMode: nativeMode => ({ nativeMode, fleetMode: 'ask' }),
    env: { ACP_FIXTURE_CONFIG_OPTIONS: JSON.stringify([{
      id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
      options: ['default', 'plan'].map(value => ({ value, name: value })),
    }]) },
  });
  try {
    const turn = session.submitPrompt('block 1500');
    await waitForRunning(session);
    expect(session.snapshot().readiness).toBe('running');
    const { generation, revision } = await session.configureModel();
    const result = await session.configureModel({ generation, revision, kind: 'permission', value: 'plan' });
    expect(result.error).toBe('busy');
    await turn;
    expect((await session.configureModel()).fields.find(f => f.kind === 'permission')?.value).toBe('default');
  } finally { await session.close(); }
});

const modeOptions = {
  modeId:'default', activePermissionEffect:'immediate' as const,
  confirmPermissionMode: (nativeMode:string)=>({ nativeMode, fleetMode:'ask' as const }),
  env:{ ACP_FIXTURE_CONFIG_OPTIONS: JSON.stringify([{
    id:'mode', name:'Mode', category:'mode', type:'select', currentValue:'default',
    options:['default','plan'].map(value => ({value, name:value})),
  }]) },
};
it('preserves a conflicting independent mode update over the outstanding request reply', async () => {
  const session = await start('ask', {...modeOptions,
    env:{...modeOptions.env, ACP_FIXTURE_MODE_EDIT:'self-change'}});
  try {
    const turn = session.submitPrompt('block 650');
    await waitForRunning(session);
    const {generation,revision} = await session.configureModel();
    const result = await session.configureModel({generation,revision,kind:'permission',value:'plan'});
    expect(result.error).toBe('unconfirmed');
    await turn;
    expect(result.fields[0].value).toBe('default');
    expect(session.snapshot().permissionMode?.nativeMode).toBe('default');
  } finally { await session.close(); }
});

it('rejects overlapping edits during active work and ignores a timed-out reply',async()=>{
  const session = new RoleTurnArbiter(await start('ask',{...modeOptions,permissionTimeoutMs:150,
    env:{...modeOptions.env, ACP_FIXTURE_MODE_EDIT:'timeout'}}));
  try {
    const {generation,revision}=await session.configureModel!();
    const prompt=await session.queuePrompt('permission');
    await vi.waitFor(()=>expect(session.snapshot().readiness).toBe('awaiting_permission'));
    const id=session.snapshot().pendingPermissionId!;
    const change={generation,revision,kind:'permission' as const,value:'plan'};
    const first=session.configureModel!(change);
    expect((await session.configureModel!(change)).error).toBe('busy');
    expect((await first).error).toBe('unconfirmed');
    await new Promise(resolve=>setTimeout(resolve,300));
    expect((await session.configureModel!()).fields[0].value).toBeUndefined();
    expect(session.respondPermission(id,'reject')).toBe(true);
    await prompt.completion;
  } finally { await session.close(); }
});

it('keeps an existing permission request independent and answerable after a live edit', async () => {
  const session=new RoleTurnArbiter(await start('ask',modeOptions));
  try {
    const {generation,revision}=await session.configureModel!();
    const prompt=await session.queuePrompt('permission');
    await vi.waitFor(()=>expect(session.snapshot().readiness).toBe('awaiting_permission'));
    const id=session.snapshot().pendingPermissionId!;
    const changed=await session.configureModel!({generation,revision,kind:'permission',value:'plan'});
    expect(changed.error).toBeUndefined();
    expect(session.snapshot()).toMatchObject({pendingPermissionIds:[id],readiness:'awaiting_permission',permissionMode:{nativeMode:'plan'}});
    expect(session.respondPermission(id,'reject')).toBe(true);
    expect((await prompt.completion).accepted).toBe(true);
  }finally{await session.close();}
});
it('expires an edit waiting behind admission without writing after the caller received busy',async()=>{
  const inner=await start('ask',modeOptions);
  const session=new RoleTurnArbiter(inner);
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve});
  const queue=inner.queuePrompt.bind(inner);
  vi.spyOn(inner,'queuePrompt').mockImplementationOnce(async(...args)=>{await held;return queue(...args)});
  try {
    const {generation,revision}=await session.configureModel!();
    const stalled=session.queuePrompt('hold');
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const result=session.configureModel!({generation,revision,kind:'permission',value:'plan'});
    await vi.advanceTimersByTimeAsync(3100);
    expect((await result).error).toBe('busy');
    vi.useRealTimers();
    release();
    await (await stalled).completion;
    expect((await session.configureModel!()).revision).toBe(revision);
  }finally{vi.useRealTimers();release();await session.close();}
});
