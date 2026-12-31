import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { claudeCodeAdapter } from '../src/harness/claude-code.js';
import { codexAdapter } from '../src/harness/codex.js';
import { hermesAdapter } from '../src/harness/hermes.js';
import { productionAdapters } from '../src/harness/registry.js';
import { dispatchOwnerCommand, type OwnerCommandContext } from '../src/owner-channel/commands.js';
import { ownerNotices } from '../src/owner-channel/notices.js';
import type { ResolvedRole } from '../src/config.js';

const shipped = [claudeCodeAdapter, codexAdapter, hermesAdapter];
it('covers every shipped harness', () => {
  expect(shipped.map(adapter => adapter.id).sort()).toEqual(productionAdapters().sort());
});

// A synthetic provider can opt into a local builtin without another
// provider switch in the shared dispatcher.
const synthetic = {
  id: 'preview-harness',
  agentSession: {
    resolveBrain: ({ model }: { model: string }) => ({ model }),
    prepareLaunch: () => ({ argv: ['synthetic'], localCommands: ['compact'] as const }),
  },
};

it.each([...shipped, synthetic])('honours only the local commands declared by $id', async adapter => {
  const brain = adapter.agentSession.resolveBrain({ model: 'example-model' });
  expect(brain.model).toBe('example-model');
  const role = {
    harness: adapter.id, model: brain.model, session: 'acp', monitor: { mode: 'fleet' },
    permissions: { approval: 'ask', filesystem: 'workspace' },
    session_options: { acp: { command: ['fixture-acp'] } },
  } as ResolvedRole;
  const launch = adapter.agentSession.prepareLaunch(role, { env: { HERMES_HOME: '/fixture' } });
  const reply = vi.fn(async () => {});
  const runHarnessCommand = vi.fn(async () => {});
  const context = { harness: adapter.id, localCommands: launch.localCommands, reply, runHarnessCommand };
  for (const command of ['/clear', '/compact', '/model another']) {
    await dispatchOwnerCommand(command, context as unknown as OwnerCommandContext);
    if (adapter === synthetic && command === '/compact') {
      expect(runHarnessCommand).toHaveBeenCalledWith(command);
      expect(reply).not.toHaveBeenCalled();
    } else {
      expect(reply).toHaveBeenCalledWith(ownerNotices.commandUnsupported(command.split(' ')[0], adapter.id));
      expect(runHarnessCommand).not.toHaveBeenCalled();
    }
    runHarnessCommand.mockClear();
    reply.mockClear();
  }
});

it('keeps subprocesses and paid probe policy outside shared subscription transport', () => {
  for (const path of ['subscriptions/cli', 'subscriptions/login', 'subscriptions/service', 'web/owner-accounts']) {
    const source = readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/node:child_process|--max-budget-usd|\bHaiku\b|\b0\.05\b|\.\.?\/harness\/(?:codex|claude)-/);
  }
});
