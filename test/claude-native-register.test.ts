import { expect, it } from 'vitest';
// @ts-expect-error plain ESM plugin module without types
import { register } from '../contrib/claude-native/hooks/register.js';

/** Drives the plugin's session.start handler with a fake plugin context and records whether it starts the watcher. */
async function sessionStart(event: { isInteractive: boolean; surface?: string | null }, entrypoint?: string, envFails = false, nested: string[] = []) {
  const handlers: Record<string, Function> = {};
  register((name: string, handler: Function) => { handlers[name] = handler; });
  const spawned: string[][] = [];
  const $ = {
    env: { get: async (name: string) => { if (envFails) throw Error('no env api'); return name === 'CLAUDE_CODE_ENTRYPOINT' ? entrypoint : nested.includes(name) ? '1' : undefined; } },
    settings: { read: async () => ({}) },
    session: { id: async () => 'session-1', info: async () => ({ transcriptPath: '/dev/null' }), messages: async () => [] },
    process: {
      run: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
      spawn: ({ argv }: { argv: string[] }) => { spawned.push(argv); return (async function* () {})(); },
    },
    ui: { log: () => {} },
    prompt: { submit: async () => ({}) },
  };
  await handlers['session.start']($, event, async () => 'started');
  await new Promise(resolve => setTimeout(resolve, 0));
  return spawned.filter(argv => argv.includes('claude-watch'));
}

it('starts the Fleet watcher in the terminal REPL and the Claude desktop app, not in other or nested non-interactive runs', async () => {
  expect(await sessionStart({ isInteractive: true, surface: 'repl' })).toHaveLength(1);
  // Claude desktop: a long-lived stream-json session that reports isInteractive false.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop')).toHaveLength(1);
  // A one-shot `claude -p` started from a desktop session's commands inherits the entrypoint, but also its markers.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', false, ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'])).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', false, ['CLAUDECODE'])).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', false, ['CLAUDE_CODE_CHILD_SESSION'])).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'sdk-ts')).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null }, 'cli')).toHaveLength(0);
  expect(await sessionStart({ isInteractive: false, surface: null })).toHaveLength(0);
  // A host without the env API keeps the previous interactive-only behaviour.
  expect(await sessionStart({ isInteractive: false, surface: null }, 'claude-desktop', true)).toHaveLength(0);
});
