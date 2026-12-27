import { it, expect, vi } from 'vitest';
import type { Admission, Operation } from '../src/application/owner-operations.js';
import { directWords } from '../src/application/owner-source.js';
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
  chatConfig: () => ({cid:'cid'}),
  transcriptAccess: () => ()=>true,
  privateTranscriptBlocked: () => false,
}));
const catalog = vi.hoisted(() => vi.fn());
vi.mock('../src/application/harness-capabilities.js', async (original) => ({
  ...(await original<typeof import('../src/application/harness-capabilities.js')>()),
  harnessCapabilities: catalog,
}));
const review = vi.hoisted(() => vi.fn());
vi.mock('../src/rooms-tasks/task-review.js', async (original) => ({
  ...(await original<typeof import('../src/rooms-tasks/task-review.js')>()),
  setTaskReviewMarkdown: review,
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
    { confirmation, coordinatorAcknowledged: true },
    { role: target },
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
    { confirmation, generation: 'g', permissionId: 'p', optionId: 'deny' },
    receipt,
    true,
  ],
  ['session.interrupt', 'control.interruptV2', [key, expect.any(Function)], {}, receipt],
  ['session.update', 'control.applyIntegrationUpdate', [command, expect.any(Function)], { generation: 'g' }, receipt],
  [
    'session.native',
    'control.changeNativeSettings',
    [{ ...command, sandbox: 'workspace-write' }, expect.any(Function)],
    { generation: 'g', confirmation, field: 'sandbox', value: 'workspace-write' },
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
  ['task.block', 'taskRooms.blockTask', [{ ...input, reason: 'why' }], { reason: 'why' }],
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
    'task.report',
    'review.set',
    [
      taskId,
      {
        markdown: 'new',
        expectedMarkdown: 'old',
        author: { kind: 'agent', role: 'Assistant', identity_cid: 'cid', surface: 'mcp' },
      },
    ],
    { markdown: 'new', expectedMarkdown: 'old' },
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
  ['member.get', 'taskRooms.memberAddition', [taskId, 'member'], { requestId: 'member' },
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
          review: { set: review },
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
          ['settings', 'catalog', 'review'].includes(parts[0]!) ? group[member] : vi.fn()
        ).mockReturnValue(value));
        const execute = (words: string, given = params) =>
          handler(
            services as WebServices,
            {
              input: { action, target, params: given },
              cid: 'cid',
              canonicalTarget: taskId,
              words: directWords(words),
            } as Admission,
            key,
            vi.fn(),
          );
        const request = action==='session.native'?'Atlas status hub workspace-write':'Atlas status hub';
        if (protectedTarget) {
          await expect(action === 'session.native' || action === 'session.permission'
            ? execute('SomeoneElse status hub')
            : execute('', { ...params, confirmation: 'SomeoneElse' })).rejects.toMatchObject({
            code: 'forbidden',
          });
          expect(service).not.toHaveBeenCalled();
        }
        const result = await execute(action === 'session.native' || action === 'session.permission' ? request : '');
        expect(result.state).toMatch(/^(accepted|succeeded)$/);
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
          expect(await execute(request)).toEqual({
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
          expect(await execute(request)).toEqual({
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
          expect(await execute(request)).toEqual({ state: 'uncertain', code: 'unconfirmed' });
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
        await expect(execute(request)).rejects.toThrow('refusal');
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
    words: directWords('Atlas hub'),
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
    input:{action:'agent.apply',target,params:{revision:'r',fresh:false}}, words:[],
  } as unknown as Admission,key,vi.fn());
  expect(result).toMatchObject({state:'accepted'});
  expect(settings.restartAgent).toHaveBeenLastCalledWith(expect.objectContaining({id:target}),
    {actionId:key,confirmation:target,revision:'r',fresh:false},anyFunction);
});
