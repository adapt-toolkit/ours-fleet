import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWebServer } from '../src/web/server.js';
import { FleetEventBus } from '../src/web/events.js';
import { agentAction } from '../src/web/owner-agents.js';
import { directWords } from '../src/application/owner-source.js';
import type { Admission } from '../src/application/owner-operations.js';

const auth = vi.hoisted(() => ({ valid: true }));
vi.mock('../src/assistant-chat/binding.js', async (original) => ({
  ...(await original<typeof import('../src/assistant-chat/binding.js')>()),
  chatConfig: () => (auth.valid ? { cid: 'owner', scope: 'one' } : undefined),
  privateTranscriptBlocked: () => false,
}));
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'live-parity-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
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
            words: directWords('Atlas status task medium'),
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
      action: 'session.native',
      target: 'Atlas',
      params: { generation: 'g', field, value: 'protected', confirmation: 'Atlas' },
    };
    for (const words of ['Atlas', 'protected']) {
      await expect(
        agentAction(
          { session } as never,
          { input, words: directWords(words), cid: 'owner', scope: 'one' } as Admission,
          key,
          vi.fn(),
        ),
      ).rejects.toMatchObject({ code: 'forbidden' });
      expect(session).not.toHaveBeenCalled();
    }
  },
);
