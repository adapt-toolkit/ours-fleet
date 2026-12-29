vi.mock('../src/application/agent-actor.js',async original=>({
  ...(await original<typeof import('../src/application/agent-actor.js')>()),validManagedActor:()=>auth.valid,
}));
vi.mock('../src/application/owner-operations.js',async original=>({
  ...(await original<typeof import('../src/application/owner-operations.js')>()),
  appOwner:()=>undefined,
  workScope:()=>({owner:'synthetic',scope:'one'}),
}));
import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWebServer } from '../src/web/server.js';
import { FleetEventBus } from '../src/web/events.js';
import { agentAction } from '../src/web/owner-agents.js';
import type { Admission } from '../src/application/owner-operations.js';

const auth = vi.hoisted(() => ({ valid: true, personal: false }));
vi.mock('../src/assistant-chat/binding.js', async (original) => ({
  ...(await original<typeof import('../src/assistant-chat/binding.js')>()),
  chatEnabled:()=>true,
  chatConfig: () => (auth.valid ? { cid: 'owner', scope: 'one' } : undefined),
  privateTranscriptBlocked: () => auth.personal,
  transcriptAccess: () => () => !auth.personal,
}));
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'live-parity-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  auth.personal = false;
  auth.valid = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const key = 'settings-action',
  sessionGeneration = 'g';
const common = { commandId: key, sessionGeneration };
const model = { generation: 'g', revision: 'r', kind: 'model', value: 'allowed' };
const cases = [
  ['model-settings', 'live.change', 'configureModel', { change: model }, model],
  [
    'native-settings',
    'session.native',
    'changeNativeSettings',
    { ...common, effort: 'medium' },
    { generation: 'g', field: 'effort', value: 'medium' },
  ],
  [
    'native-commands',
    'session.command',
    'runNativeCommand',
    { ...common, command: 'status', args: 'task' },
    { generation: 'g', command: 'status', args: 'task' },
  ],
] as const;
for (const [route, action, method, body, params] of cases) {
  it.each([false, true])(
    'live-change-parity ' + action + ' after lookup revocation=%s',
    async (revoke) => {
      const invoke = vi.fn(async (..._args: unknown[]) => ({ state: 'accepted' }));
      const services = {
        session: async () => {
          if (revoke) auth.valid = false;
          return { [method]: invoke };
        },
        repository: { get: async () => undefined, list: async () => [] },
        commands: { get: () => undefined },
        query: { list: async () => [] },
        events: new FleetEventBus(),
        audit: { record: async () => {} },
      } as never;
      const web = await buildWebServer(
        services,
        { origin: 'http://127.0.0.1', host: '127.0.0.1' },
        {
          auth: {
            authenticate: () => ({ id: 's' }),
            sessionValid: () => auth.valid,
            validateBoundary() {},
            bindTransport: () => () => {},
            shutdown() {},
          } as never,
        },
      );
      try {
        const res = await web.app.inject({
          method: 'POST',
          url: '/api/v1/roles/Atlas/' + route,
          payload: body,
        });
        auth.valid = true;
        const owner = agentAction(
          services,
          {
            input: { action, target: 'Atlas', params },
            cid: 'owner',
            scope: 'one',

          } as Admission,
          key,
          vi.fn(),
        );
        if (revoke) {
          await expect(owner).rejects.toMatchObject({ code: 'forbidden' });
          expect(res.json().error.code).toBe('unauthorized');
          expect(invoke).not.toHaveBeenCalled();
        } else {
          await owner;
          expect(res.statusCode).toBeLessThan(300);
          expect(invoke).toHaveBeenCalledTimes(2);
          expect(invoke.mock.calls[0][0]).toEqual(invoke.mock.calls[1][0]);
        }
      } finally {
        await web.app.close();
      }
    },
  );
}

it('rechecks authority after describe and never sends the guard through the control socket', async () => {
  const { RoleSessionControlAdapter } = await import('../src/application/session-control.js');
  const { FleetError } = await import('../src/application/errors.js');
  const request = vi.fn(async () => ({ ok: true, result: { fields: [] } }));
  const adapter = new RoleSessionControlAdapter(root, request as never);
  let valid = true;
  const guard = () => {
    if (!valid) throw new FleetError('forbidden', 'revoked');
  };
  vi.spyOn(adapter, 'describe').mockImplementation(async () => {
    valid = false;
    return { features: ['model_settings_v1'] } as never;
  });
  await expect(adapter.configureModel(model as never, {}, guard)).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect(request).not.toHaveBeenCalled();
  valid = true;
  vi.mocked(adapter.describe).mockResolvedValue({ features: ['model_settings_v1'] } as never);
  await adapter.configureModel(model as never, {}, guard);
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(root, { command: 'model_settings', change: model }, 5000);
});

it.each(['profile', 'approvals', 'sandbox'])(
  'requires the named target and chosen value for %s',
  async (field) => {
    const session = vi.fn();
    const input = {
      action: 'session.native',requestId:'native-uncertain',
      target: 'Atlas',
      params: { generation: 'g', field, value: 'protected', confirmation: 'Atlas' },
    };
    for (const words of ['Atlas', 'protected']) {
      await expect(
        agentAction(
          { session } as never,
          { input, cid: 'owner', scope: 'one' } as Admission,
          key,
          vi.fn(),
        ),
      ).rejects.toMatchObject({ code: 'forbidden' });
      expect(session).not.toHaveBeenCalled();
    }
  },
);

for (const target of ['Assistant', 'Personal']) {
  it.each(['live.settings', 'live.change'])(
    'permits %s for the bound owner of ' + target + ' without transcript rights',
    async (action) => {
      auth.personal = true;
      const configureModel = vi.fn(async () => ({ fields: [], generation: 'g', revision: 'r' }));
      const input = { action, target, params: action === 'live.change' ? model : {} };
      const admitted = {
        input,

        cid: 'owner',
        scope: 'one',
      } as Admission;
      const invoke = (revoke: boolean) =>
        agentAction(
          {
            session: async () => {
              if (revoke) auth.valid = false;
              return { configureModel };
            },
          } as never,
          admitted,
          key,
          vi.fn(),
        );
      await expect(invoke(false)).resolves.toMatchObject({ state: 'succeeded' });
      await expect(invoke(true)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(invoke(false)).rejects.toMatchObject({ code: 'forbidden' });
      expect(configureModel).toHaveBeenCalledOnce();
      auth.valid = true;
      for (const [_, blocked, , __, params] of cases.slice(1)) {
        const session = vi.fn();
        await expect(
          agentAction(
            { session } as never,
            {
              ...admitted,

              input: { action: blocked, target, params },
            } as Admission,
            key,
            vi.fn(),
          ),
        ).rejects.toMatchObject({ code: 'forbidden' });
        expect(session).not.toHaveBeenCalled();
      }
    },
  );
}

it('records the actual outcome if browser access is revoked after dispatch', async () => {
  const { NativeConversation } = await import('../src/application/native-conversation.js');
  const sent = vi.fn(async (runId: string, command: string, args?: string) => {
    auth.valid = false;
    return { runId, command, args, state: 'waiting' as const, at: 1 };
  });
  const session = new NativeConversation({
    id: 'Claude',
    cid: agentId('Claude') + '@' + 'a'.repeat(64),
    directory: root,
    harness: 'claude',
    connected: () => true,
    native: {
      submit: async () => {},
      runCommand: sent,
      read: async () => ({
        status: 'idle',
        messages: [],
        queued: [],
        finished: [],
        commands: [
          { name: 'effort', source: 'builtin', description: 'level', scope: 'session_and_default' },
        ],
        settings: { model: 'private-model', effort: 'low' },
      }),
    },
  });
  const audit = vi.fn(async () => {});
  const services = {
    session: async () => session,
    claudeModels: async () => ({
      state: 'known',
      models: [{ id: 'private-model', efforts: ['high'] }],
    }),
    repository: { get: async () => undefined, list: async () => [] },
    commands: { get: () => undefined },
    query: { list: async () => [] },
    events: new FleetEventBus(),
    audit: { record: audit },
  } as never;
  const web = await buildWebServer(
    services,
    { origin: 'http://127.0.0.1', host: '127.0.0.1' },
    {
      auth: {
        authenticate: () => ({ id: 's' }),
        sessionValid: () => auth.valid,
        validateBoundary() {},
        bindTransport: () => () => {},
        shutdown() {},
      } as never,
    },
  );
  try {
    await session.sync();
    const url = '/api/v1/roles/Claude/model-settings';
    const { generation, revision } = (await web.app.inject({ method: 'GET', url })).json();
    const result = await web.app.inject({
      method: 'POST',
      url,
      payload: { change: { kind: 'effort', value: 'high', generation, revision } },
    });
    expect(sent).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'session.model_settings', result: 'unconfirmed' }),
    );
    expect(result.json().error).toMatchObject({
      code: 'unauthorized',
      retryable: false,
      details: { submitted: true },
    });
    expect(result.body).not.toContain('private-model');
  } finally {
    await web.app.close();
    session.close();
  }
});

it('normalizes setting arguments before the owner journal without collapsing arbitrary text', async () => {
  const { runOnce } = await import('../src/application/owner-operations.js');
  const work = vi.fn(async () => ({ state: 'accepted' }));
  const invoke = (command: string, args: string) =>
    runOnce(
      {
        actor:{role:'Assistant',task:false,temporary:false,workspaceOwner:true,personalScope:'one'},
    owner: 'synthetic', cid:'owner', scope:'one',
        input: {
          action: 'session.command', requestId: 'command-' + command,
          target: 'Atlas',
          source: 'message',
          params: { command, args, generation: 'g' },
        },
      } as unknown as Admission,
      work,
    );
  for (const name of ['model', 'effort', 'compact']) {
    const first = await invoke(name, ' value ');
    expect((await invoke(name, 'value')).receipt).toBe(first.receipt);
  }
  await invoke('plugin', ' x ');
  await expect(invoke('plugin', 'x')).rejects.toMatchObject({code:'idempotency_conflict'});
  expect(work).toHaveBeenCalledTimes(4);
});

it.each([undefined, 'unconfirmed'])(
  'keeps the Owner receipt even if the runtime is revoked after dispatch (%s)',
  async (error) => {
    const { executeOwner } = await import('../src/web/owner-runner.js');
    const { lookupReceipt } = await import('../src/application/owner-operations.js');
    const configureModel = vi.fn(async () => {
      auth.valid = false;
      return { fields: [], revision: 'sensitive', error };
    });
    const record = vi.fn(async (_item: { requestId: string }) => {});
    const services = { session: async () => ({ configureModel }), audit: { record } } as never;
    const admission = {
      actor:{role:'Assistant',task:false,temporary:false,workspaceOwner:true,personalScope:'one'},
    owner: 'synthetic',
      cid: 'owner',
      scope: 'one',
      input: { action: 'live.change', requestId:'revoked-change', target: 'Personal', params: model },
    } as unknown as Admission;
    expect(await executeOwner(services, admission)).toEqual({
      state: 'uncertain',
      code: 'unconfirmed',
    });
    const receipt = record.mock.calls[0][0].requestId;
    const state = error ? 'uncertain' : 'succeeded';
    expect(lookupReceipt(receipt, 'synthetic')).toMatchObject({ state, receipt });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ result: state }));
    auth.valid = true;
    expect(await executeOwner(services, admission)).toMatchObject({ state, receipt });
    expect(configureModel).toHaveBeenCalledOnce();
  },
);
it('keeps custom command text intact and trims only semantic arguments at dispatch', async () => {
  const { SessionManagement } = await import('../src/application/session-management.js');
  const runNativeCommand = vi.fn();
  const live = new SessionManagement(
    { session: async () => ({ runNativeCommand }) } as never,
    'Atlas',
    vi.fn(),
  );
  for (const [command, args] of [
    ['/effort', 'high'],
    ['model', 'high'],
    ['compact', 'high'],
    ['custom', ' high '],
  ]) {
    await live.command({ ...common, command, args: ' high ' });
    expect(runNativeCommand.mock.calls.at(-1)?.[0]).toEqual({
      ...common,
      command: command.replace(/^\//, ''),
      args,
    });
  }
});

it.each([false, true])(
  'preserves the unconfirmed native permission audit when access is revoked=%s',
  async (revoke) => {
    const { NativeConversation } = await import('../src/application/native-conversation.js');
    const updateSettings = vi.fn(
      async (_commandId: string, _fields: unknown, guard?: () => void) => {
        guard?.();
        if (revoke) auth.valid = false;
        return 'unconfirmed' as const;
      },
    );
    let report: Record<string, unknown> = { settings: { sandbox: 'readOnly' }, settingsAt: 1 };
    const session = new NativeConversation({
      id: 'Atlas',
      cid: agentId('Atlas') + '@' + 'a'.repeat(64),
      directory: root,
      harness: 'codex',
      connected: () => true,
      native: {
        submit: async () => {},
        updateSettings,
        read: async () => ({
          status: 'idle',
          messages: [],
          queued: [],
          finished: [],
          ...report,
          settingsOptions: { sandbox: [{ value: 'readOnly' }, { value: 'dangerFullAccess' }] },
        }),
      },
    });
    const audit = vi.fn(async () => {});
    const services = {
      session: async () => session,
      repository: { get: async () => undefined, list: async () => [] },
      commands: { get: () => undefined },
      query: { list: async () => [] },
      events: new FleetEventBus(),
      audit: { record: audit },
    } as never;
    const web = await buildWebServer(
      services,
      { origin: 'http://127.0.0.1', host: '127.0.0.1' },
      {
        auth: {
          authenticate: () => ({ id: 's' }),
          sessionValid: () => auth.valid,
          validateBoundary() {},
          bindTransport: () => () => {},
          shutdown() {},
        } as never,
      },
    );
    try {
      await session.sync();
      const snapshot = () => session.conversationSnapshot();
      const payload = {
        commandId: 'command-01',
        sessionGeneration: snapshot().sessionGeneration,
        sandbox: 'dangerFullAccess',
      };
      const result = await web.app.inject({
        method: 'POST',
        url: '/api/v1/roles/Atlas/native-settings',
        payload,
      });
      expect(updateSettings).toHaveBeenCalledOnce();
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'session.native_settings', result: 'unconfirmed' }),
      );
      if (revoke) {
        expect(audit).not.toHaveBeenCalledWith(expect.objectContaining({ result: 'rejected' }));
        expect(result.json().error).toMatchObject({
          code: 'unauthorized',
          retryable: false,
          details: { submitted: true },
        });
        expect(result.body).not.toContain('dangerFullAccess');
      } else
        expect(result.json()).toMatchObject({ state: 'unconfirmed', commandId: payload.commandId });
      if (!revoke) {
        const check = async (commandId: string) =>
          (
            await web.app.inject({
              method: 'GET',
              url: '/api/v1/roles/Atlas/native-settings?commandId=' + commandId,
            })
          ).json();
        expect(await check(payload.commandId)).toMatchObject({
          known: true,
          sessionGeneration: payload.sessionGeneration,
          nativeSettingsChange: { state: 'unconfirmed' },
        });
        expect(await check('absent')).toMatchObject({ known: false });
        expect(updateSettings).toHaveBeenCalledOnce();
      }
      report = { settingsAt: Date.now() + 1, settings: { model: 'unrelated' } };
      await session.sync();
      expect(snapshot().nativeSettingsChange?.state).toBe('unconfirmed');
      report = { settingsAt: Date.now() + 2, settings: { sandbox: 'dangerFullAccess' } };
      await session.sync();
      expect(snapshot().nativeSettingsChange?.state).toBe('applied');
    } finally {
      await web.app.close();
      session.close();
    }
  },
);

it('does not retry or report rejection after an uncertain native permission update through Assistant', async () => {
  const { executeOwner } = await import('../src/web/owner-runner.js');
  const changeNativeSettings = vi.fn(async () => ({ state: 'unconfirmed' }));
  const audit = vi.fn(async () => {});
  const services = {
    session: async () => ({ changeNativeSettings }),
    audit: { record: audit },
  } as never;
  const admission = {
    actor:{role:'Assistant',task:false,temporary:false,workspaceOwner:true,personalScope:'one'},
    owner: 'synthetic',
    cid: 'owner',
    scope: 'one',

    input: {
      action: 'session.native',requestId:'native-uncertain',
      target: 'Atlas',
      source: 'message',
      params: { field: 'approvals', generation: 'g', value: 'never', confirmation: 'Atlas' },
    },
  } as unknown as Admission;
  const result = await executeOwner(services, admission);
  expect(result).toMatchObject({ state: 'uncertain', code: 'unconfirmed' });
  expect(await executeOwner(services, admission)).toEqual(result);
  expect(changeNativeSettings).toHaveBeenCalledOnce();
  expect(audit).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'agent.session.native', result: 'uncertain' }),
  );
});
