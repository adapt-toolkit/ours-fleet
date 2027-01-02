import { it, expect, vi } from 'vitest';
import type { Admission, Operation } from '../src/application/owner-operations.js';
import { agentAction } from '../src/web/owner-agents.js';
import { missionAction } from '../src/web/owner-missions.js';
import type { WebServices } from '../src/web/server.js';

const settings = vi.hoisted(() => ({
  view: vi.fn(),
  saveAgentSettings: vi.fn(),
  restartAgent: vi.fn(),
}));
vi.mock('../src/application/agent-profile.js', () => settings);
vi.mock('../src/assistant-chat/binding.js', async (original) => ({
  ...(await original<typeof import('../src/assistant-chat/binding.js')>()),
  chatEnabled: () => true,
  chatConfig: () => ({cid:'cid',scope:'personal'}),
  transcriptAccess: () => ()=>true,
  privateTranscriptBlocked: () => false,
}));
vi.mock('../src/application/agent-actor.js', async (original) => ({
  ...(await original<typeof import('../src/application/agent-actor.js')>()),
  validManagedActor: () => true,
}));
vi.mock('../src/application/owner-operations.js', async (original) => ({
  ...(await original<typeof import('../src/application/owner-operations.js')>()),
  appOwner: () => undefined,
  workScope: () => ({scope:'workspace',owner:'owner'}),
}));
const catalog = vi.hoisted(() => vi.fn());
vi.mock('../src/application/harness-capabilities.js', async (original) => ({
  ...(await original<typeof import('../src/application/harness-capabilities.js')>()),
  harnessCapabilities: catalog,
}));
const questions = vi.hoisted(() => vi.fn());
vi.mock('../src/statuses/mission-questions.js', async (original) => ({
  ...(await original<typeof import('../src/statuses/mission-questions.js')>()),
  askingAgent: (author: { role: string; identity_cid: string }) => ({ role: author.role, identityCid: author.identity_cid }),
  askAboutMission: questions,
}));

type TestCase = [
  Operation['action'],
  string,
  unknown[],
  Record<string, unknown>,
  unknown?,
  boolean?,
];
const key = 'operation-id',
  target = 'Atlas',
  taskId = 'private-id',
  confirmation = target;
const live = { generation: 'g', revision: 'r', kind: 'effort', value: 'high' };
const saved = { harness: 'codex', model: 'test', effort: 'low', revision: 'r' };
const actor = { kind: 'local_control', surface: 'mcp' },
  input = { actor, taskId },
  receipt = { state: 'accepted', actionId: key };
const command = { commandId: key, sessionGeneration: 'g' };
const role = { roleId: target },
  anyFunction = expect.any(Function);
const task = { task_id: taskId, layout: { name: 'team' } };
const agentCases: TestCase[] = [
  ['agent.cancelFresh','commands.execute',
    [{roleId:target,action:'cancel_fresh',expectedRequest:'pending-id',actionId:key,confirmation,guard:anyFunction}],
    {confirmation,expectedRequest:'pending-id'},receipt,true],
  ...(['start', 'stop', 'restart', 'fresh'] as const).map((name): TestCase => [
    ('agent.' + name) as Operation['action'],
    'commands.execute',
    [
      {
        roleId: target,
        action: { start: 'start', stop: 'stop', restart: 'restart_resume', fresh: 'restart_fresh' }[
          name
        ],
        actionId: key,
        confirmation,
        guard: anyFunction,
      },
    ],
    { confirmation },
    receipt,
    name === 'fresh',
  ]),
  [
    'agent.delete',
    'removal.remove',
    [{ role: target, confirmed: true, confirmation, coordinatorAcknowledged: true, actionId: key, guard: anyFunction }],
    {},
    { role: target, dependents:['Worker'] },
    true,
  ],
  ['agent.removal', 'removal.previewWeb', [target], {}, { role: target }],
  ['agent.settings', 'settings.view', [expect.objectContaining({id:target,guard:anyFunction})], {}, saved],
  [
    'agent.save',
    'settings.saveAgentSettings',
    [expect.objectContaining({id:target,guard:anyFunction}), saved, anyFunction],
    saved,
    { revision: 'new' },
  ],
  [
    'agent.apply',
    'settings.restartAgent',
    [
      expect.objectContaining({id:target,guard:anyFunction}),
      { actionId: key, confirmation, revision: 'r', fresh: true },
      anyFunction,
    ],
    { confirmation, revision: 'r', fresh: true },
    receipt,
    true,
  ],
  [
    'live.change',
    'control.configureModel',
    [live, { codexModels: undefined, claudeModels: undefined }, expect.any(Function)],
    live,
    {},
  ],
  [
    'live.settings',
    'control.configureModel',
    [undefined, { codexModels: undefined, claudeModels: undefined }, expect.any(Function)],
    {},
    {},
  ],
  [
    'session.permission',
    'control.respondPermissionV2',
    [{ ...command, permissionId: 'p', optionId: 'deny' }],
    { confirmation, generation: 'g', permissionId: 'p', optionId: 'deny', confirmValue: 'deny' },
    receipt,
    true,
  ],
  ['session.interrupt', 'control.interruptV2', [key, expect.any(Function)], {}, receipt],
  ['session.update', 'control.applyIntegrationUpdate', [command, expect.any(Function)], { generation: 'g' }, receipt],
  [
    'session.native',
    'control.changeNativeSettings',
    [{ ...command, access: 'auto' }, expect.any(Function)],
    { generation: 'g', confirmation, field: 'access', value: 'auto', confirmValue: 'auto' },
    receipt,
    true,
  ],
  [
    'session.command',
    'control.runNativeCommand',
    [{ ...command, command: 'status', args: 'arg' }, expect.any(Function), {codexModels:undefined,claudeModels:undefined}],
    { generation: 'g', command: 'status', args: 'arg' },
    receipt,
  ],
  ['session.removed', 'sessionRemoval.list', [], {}, []],
  ['session.restore', 'sessionRemoval.restore', [target], {}],
  ['session.hide', 'sessionRemoval.removeRole', [target, key, expect.any(Function)], {}, true],
  [
    'session.hideNative',
    'sessionRemoval.removeNative',
    ['codex', target, 'name', expect.any(Function)],
    { harness: 'codex', name: 'name' },
  ],
  ['session.resume', 'nativeSessions.resume', ['codex',target,key,undefined,expect.any(Function)], { harness: 'codex' }, receipt],
  ['agents', 'query.list', [true], {}, []],
  [
    'choices',
    'catalog.get',
    [{ codexModels: undefined, claudeModels: undefined }],
    {},
    { harnesses: [] },
  ],
];
const missions: TestCase[] = [
  ['task.start', 'taskRooms.startTask', [{ ...input, deferLayoutStart: true }], {}, task],
  ['task.block', 'taskRooms.blockTask', [{ ...input, reason: 'why' }], { reason: 'why', waitsFor: 'other' }],
  ['task.unblock', 'taskRooms.unblockTask', [input], {}],
  ['task.review', 'taskRooms.reviewTask', [input], {}],
  ['task.finish', 'taskRooms.finishTask', [input], {}, { task }],
  ['task.cancel', 'taskRooms.cancelTask', [input], {}, { task }],
  [
    'task.delete',
    'taskRooms.requestTaskDeletion',
    [input],
    { confirmation },
    { status: 'pending' },
    true,
  ],
  [
    'task.files',
    'taskRooms.removeTaskWorkingFiles',
    [input],
    { confirmation },
    { result: 'removed' },
    true,
  ],
  [
    'task.ask',
    'questions.ask',
    [
      { role: 'Assistant', identityCid: 'cid' },
      taskId,
      { title: 'Which region?', body: 'EU or US', interaction: { mode: 'text' } },
      key,
    ],
    { title: 'Which region?', body: 'EU or US', interaction: { mode: 'text' } },
    { status: { status_id: 'st_1', title: 'Which region?' }, outcome: 'asked' },
  ],
  ['session.attach', 'links.attach', [{ taskId, ...role, requestId: key }], role, receipt],
  ['session.detach', 'links.detach', [{ taskId, ...role, requestId: key }], role, receipt],
  ['session.linkStatus', 'links.receipt', [target], {}, receipt],
  [
    'room.close',
    'taskRooms.launchTaskLayoutOperation',
    [{ ...input, operation: 'close-room', room: 'hub' }],
    { room: 'hub' },
    receipt,
  ],
  [
    'room.open',
    'taskRooms.launchTaskLayoutOperation',
    [{ ...input, operation: 'open', room: 'hub' }],
    { room: 'hub' },
    receipt,
  ],
  ['room.cleanup', 'taskRooms.retryTaskLayoutCleanup', [input], {}, receipt],
  [
    'list.delete',
    'taskRooms.deleteTaskList',
    [{ actor, name: target, destination: 'Other' }],
    { confirmation, destination: 'Other' },
    undefined,
    true,
  ],
  [
    'list.rename',
    'taskRooms.renameTaskList',
    [{ actor, name: target, newName: 'New' }],
    { newName: 'New' },
  ],
  ['list.suggest', 'taskRooms.suggestTaskListPrefix', [target], {}, 'AT'],
  [
    'list.prefix',
    'taskRooms.setTaskListPrefix',
    [{ actor, name: target, prefix: 'AT' }],
    { prefix: 'AT' },
  ],
  [
    'layout.delete',
    'roomLayouts.remove',
    [target, 'r'],
    { revision: 'r', confirmation },
    undefined,
    true,
  ],
  [
    'layout.save',
    'roomLayouts.save',
    [target, 'r', { name: 'team' }],
    { revision: 'r', definition: { name: 'team' } },
    { revision: 'new' },
  ],
  [
    'layout.validate',
    'roomLayouts.validate',
    [{ name: 'team' }],
    { definition: { name: 'team' } },
    { definition: {}, issues: [] },
  ],
  [
    'task.layout',
    'taskRooms.setTaskLayout',
    [{ ...input, layout: 'team', expectedLayout: null }],
    { layout: 'team', expectedLayout: null },
  ],
  ['task.rooms', 'taskRooms.taskLayout', [taskId], {}, { rooms: [], participants: [] }],
  ['member.get', 'taskRooms.memberRequest', [taskId, 'member'], { requestId: 'member' },
    {state:'succeeded', taskId, requestId:'member', roleId:'Reviewer'}],
  ['task.get', 'taskRooms.getTask', [taskId], {}, { task }],
  ['tasks', 'taskRooms.listTasks', [{ list: 'Backlog' }], { list: 'Backlog' }, [task]],
  ['lists', 'taskRooms.listTaskLists', [], {}, []],
  ['layouts', 'roomLayouts.list', [], {}, []],
  ['templates', 'taskRooms.listTemplates', [], {}, []],
];
for (const [cases, handler] of [
  [agentCases, agentAction],
  [missions, missionAction],
] as const) {
  for (const [action, path, args, params, value, protectedTarget] of cases) {
    it(
      action + ' calls ' + path + ' with the requested arguments and propagates refusal',
      async () => {
        vi.clearAllMocks();
        const links = {},
          control = {};
        const services: any = {
          commands: {},
          removal: {},
          query: { list: async () => [] },
          control,
          session: vi.fn(async () => control),
          settings,
          sessionRemoval: {},
          nativeSessions: {},
          catalog: { get: catalog },
          questions: { ask: questions },
          links,
          roomLayouts: {},
          taskRooms: {
            sessionMissions: () => links,
            getTask: () => ({ task }),
            launchTaskProvisioning: vi.fn(async () => ({ kind: 'ready' })),
            launchTaskDeletionWorker: vi.fn(async () => ({ deleted: true })),
          },
        };
        const parts = path.split('.'),
          member = parts.pop()!;
        const group = parts.reduce((o, k) => o[k], services);
        const service = (group[member] = (
          ['settings', 'catalog', 'questions'].includes(parts[0]!) ? group[member] : vi.fn()
        ).mockReturnValue(value));
        const execute = (words: string, given = params) =>
          handler(
            services as WebServices,
            {
              input: { action, target, params: given },
              scope:'personal',
              ...(action === 'session.native' || action === 'session.permission' ? {
                actor: {role:'Assistant', task:false, temporary:false, workspaceOwner:true, personalScope:'personal'},
                scope:'workspace', owner:'owner',
              } : {}),
              cid: 'cid',
              canonicalTarget: taskId,

            } as Admission,
            key,
            vi.fn(),
          );
        if (protectedTarget) {
          await expect(execute('', { ...params, confirmation: 'SomeoneElse' })).rejects.toMatchObject({
            code: 'invalid_request',
          });
          expect(service).not.toHaveBeenCalled();
        }
        if (action === 'session.native' || action === 'session.permission') {
          await expect(execute('Atlas workspace-write deny', { ...params, confirmValue: 'other' }))
            .rejects.toMatchObject({code: 'forbidden'});
          expect(service).not.toHaveBeenCalled();
        }
        const result = await execute('');
        expect(result.state).toMatch(/^(accepted|succeeded)$/);
        if (action === 'agent.delete') expect(result.dependents).toEqual(['Worker']);
        expect(service).toHaveBeenCalledTimes(1);
        expect(service).toHaveBeenCalledWith(...args);
        if (parts[0] === 'control') expect(services.session).toHaveBeenCalledWith(target);
        if (action === 'member.get') {
          service.mockReturnValue({
            taskId,
            state: 'failed',
            requestId: 'member',
            roleId: 'Reviewer',
            retryable: true,
            reason: 'check_expired',
            error: 'private text',
          });
          expect(await execute('')).toEqual({
            state: 'failed',
            requestId: 'member',
            roleId: 'Reviewer',
            taskId,
            retryable: true,
            reason: 'check_expired',
          });
          service.mockReturnValue({
            taskId,
            state: 'attention',
            requestId: 'member',
            roleId: 'Reviewer',
            retryable: true,
            reason: 'check_expired',
            error: 'private text',
          });
          expect(await execute('')).toEqual({
            state: 'attention',
            requestId: 'member',
            roleId: 'Reviewer',
            taskId,
          });
          service.mockReturnValue({
            state: 'failed',
            taskId: 'other',
            requestId: 'member',
            roleId: 'Private',
          });
          expect(await execute('')).toEqual({ state: 'uncertain', code: 'unconfirmed' });
        }
        if (action === 'task.start')
          expect(services.taskRooms.launchTaskProvisioning).toHaveBeenCalledWith(taskId);
        if (action === 'task.delete')
          expect(services.taskRooms.launchTaskDeletionWorker).toHaveBeenCalledWith({
            taskId,
            waitMs: 5000,
          });
        service.mockImplementation(() => {
          throw Error('refusal');
        });
        await expect(execute('')).rejects.toThrow('refusal');
      },
    );
  }
}
it('reports failed room provisioning separately from pending work', async () => {
  const api = {
    getTask: () => ({ task }),
    startTask: async () => task,
    launchTaskProvisioning: async () => ({ kind: 'failed', task: { state: 'failed' } }),
  };
  const a = {
    input: { action: 'task.start', target, params: {} },
    canonicalTarget: taskId,
  } as Admission;
  expect(
    await missionAction({ taskRooms: api } as unknown as WebServices, a, key, vi.fn()),
  ).toMatchObject({ state: 'failed', taskId });
});
it('closes the explicit room independently of the conversation text', async () => {
  const launchTaskLayoutOperation = vi.fn();
  const a = {
    input: { action: 'room.close', target, params: { room: 'other' } },
    canonicalTarget: taskId,

  } as Admission;
  await expect(
    missionAction(
      { taskRooms: { launchTaskLayoutOperation } } as unknown as WebServices,
      a,
      key,
      vi.fn(),
    ),
  ).resolves.toMatchObject({ state: 'accepted', taskId });
  expect(launchTaskLayoutOperation).toHaveBeenCalledWith({ ...input, operation: 'close-room', room: 'other' });
});

it('applies saved settings with retained context without confirmation or a message', async () => {
  settings.restartAgent.mockResolvedValueOnce(receipt);
  const result = await agentAction({} as never, {
    input:{action:'agent.apply',target,params:{revision:'r',fresh:false}},
  } as unknown as Admission,key,vi.fn());
  expect(result).toMatchObject({state:'accepted'});
  expect(settings.restartAgent).toHaveBeenLastCalledWith(expect.objectContaining({id:target}),
    {actionId:key,confirmation:target,revision:'r',fresh:false},anyFunction);
});
