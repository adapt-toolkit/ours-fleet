import { agentId } from './fixtures/agent-id.mjs';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleCreationService } from '../src/application/role-creation-service.js';
import { RoleCommandService } from '../src/application/role-command-service.js';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { spawnTemp, spawnPermanent, resumeTaskSupervisor } from '../src/spawn.js';
import { requestMemberAddition } from '../src/rooms-tasks/add-member.js';
import { provisionMembers } from '../src/rooms-tasks/provision.js';
import { verifiedFleetCaller } from '../src/fleet-caller.js';
vi.mock('../src/fleet-caller.js', async (original) => ({
  ...(await original<typeof import('../src/fleet-caller.js')>()),
  verifiedFleetCaller: vi.fn(),
}));
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'authority-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  vi.mocked(verifiedFleetCaller).mockReturnValue({ caller: 'AnyAgent', stateDir: root });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const launch = vi.fn();
const args = { name: 'Developer', temp: true };
const direct = () =>
  new RoleCreationService({
    journal: false,
    tempLauncher: launch,
    ops: {},
    binPath: '/invalid',
  } as never);
it.each([
  ['temp', () => spawnTemp(args, '/invalid', launch)],
  ['permanent', () => spawnPermanent({ ...args, temp: false }, {} as never)],
  ['create role from App', () => direct().create({} as never, 'preview', 'abcd', 'browser')],
  [
    'start durable session',
    () => new RoleCommandService({} as never).execute({ roleId: 'dev', action: 'start' }),
  ],
  [
    'restart',
    () => new RoleCommandService({} as never).execute({ roleId: 'dev', action: 'restart_resume' }),
  ],
  ['template', () => provisionMembers({ roomId: 'fake' } as never)],
  ['member', () => requestMemberAddition({} as never)],
  [
    'task',
    () => new TaskRoomApplicationService({} as never).ensureTaskWork({ taskId: 'fake' } as never),
  ],
  [
    'create unlabelled task',
    () => new TaskRoomApplicationService({} as never).createTask({ title: 'fake' } as never),
  ],
  ['resume', () => resumeTaskSupervisor('fake', '/invalid')],
] as const)(
  'rejects managed %s before configuration, reservation or effects',
  async (_, action) => {
    await expect(action()).rejects.toThrow('authenticated Fleet mission tools');
    expect(launch).not.toHaveBeenCalled();
  },
);
it('rejects a managed supervisor request independently of CLI context and declared task flags', async () => {
  vi.mocked(verifiedFleetCaller).mockReturnValue(undefined);
  await expect(
    direct().createManaged({ name: 'Assistant' } as never, { ...args, surface: 'cli' }),
  ).rejects.toThrow('authenticated Fleet mission tools');
  expect(launch).not.toHaveBeenCalled();
});

import { spawnSync } from 'node:child_process';
it.each([
  ['task', 'create', '--title', 'Draft', '--template', 'single'],
  ['room', 'create', '--name', 'Draft', '--template', 'single'],
])(
  'reports the actual permission failure for %s create',
  (...argv) => {
    const code = `import {Command} from 'commander';
 import {setVerifiedFleetCaller} from './dist/fleet-caller.js';
 import {registerTaskCommands,registerRoomCommands} from './dist/rooms-tasks/cli.js';
 setVerifiedFleetCaller('Assistant',process.env.OURS_FLEET_HOME);
 const cli=new Command();
 registerTaskCommands(cli,c=>c);registerRoomCommands(cli,c=>c);
 await cli.parseAsync(${JSON.stringify(argv)},{from:'user'});`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      'Use the authenticated Fleet mission tools to launch agents.',
    );
    expect(r.stderr).not.toContain('Retry once');
  },
  18000,
);

it('protects direct service launches when the SDK runs inside a managed process without a CLI identity', async () => {
  vi.mocked(verifiedFleetCaller).mockReturnValue(undefined);
  vi.stubEnv('OURS_FLEET_PROXY_STATE_DIR', root);
  const sdk = await import('../src/index.js');
  const restart = vi.fn();
  const api = new sdk.RoleCommandService({} as never);
  const kernel = new sdk.RoleLifecycleService({ restart, ops: {} } as never);
  await expect(direct().createDirect(args)).rejects.toThrow('authenticated Fleet mission tools');
  await expect(direct().create({} as never, 'preview', 'key', 'browser')).rejects.toThrow(
    'authenticated Fleet mission tools',
  );
  await expect(api.execute({ roleId: 'A', action: 'start' })).rejects.toThrow(
    'authenticated Fleet mission tools',
  );
  await expect(api.executeBatch({ roleIds: [], action: 'start' })).rejects.toThrow(
    'authenticated Fleet mission tools',
  );
  await expect(
    kernel.executeRestart({ roleIds: ['A'], mode: 'fresh', config: {} } as never),
  ).rejects.toThrow('authenticated Fleet mission tools');
  expect(restart).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

import { agentDir } from '../src/paths.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { withAgentLaunch, requireLocalLaunch } from '../src/application/team-authority.js';
import { validManagedActor } from '../src/application/agent-actor.js';
it('checks the actual workspace, lifetime, capability and generation inside an authenticated mission', async () => {
  const role = 'Researcher';
  const descriptor = { role, cid: agentId(role) + '@' + 'a'.repeat(64), generation: 3, capability: 'local' };
  const runtime = { ...descriptor, task: true, dir: agentDir(role, true) };
  const file = join(runtime.dir, '.ours-bridge', 'descriptor.json');
  mkdirSync(join(runtime.dir, '.ours-bridge'), { recursive: true });
  writeFileSync(file, JSON.stringify(descriptor));
  expect(validManagedActor({ ...descriptor, temporary: true })).toBe(true);
  expect(validManagedActor({ ...descriptor, temporary: false })).toBe(false);
  for (const bad of [{ dir: root }, { role: 'Other' }, { capability: 'fake' }])
    expect(() => withAgentLaunch({ ...runtime, ...bad }, async () => {})).toThrow('forbidden');
  await withAgentLaunch(runtime, async () => {
    requireLocalLaunch();
    await Promise.resolve();
    requireLocalLaunch();
    writeFileSync(file, JSON.stringify({ ...descriptor, generation: 4 }));
    expect(() => requireLocalLaunch()).toThrow('forbidden');
  });
  expect(() => requireLocalLaunch()).toThrow('authenticated Fleet mission tools');
});
