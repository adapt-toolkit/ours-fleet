import { afterEach, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { AcpSession } from '../src/session/acp.js';
import { RoleTurnArbiter } from '../src/session/arbiter.js';
const agent = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'settings-agent.mjs');
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const directory = () => {
  const d = mkdtempSync(join(tmpdir(), 'res-'));
  dirs.push(d);
  return d;
};
const open = (
  stateDir: string,
  mode: 'fresh' | 'resume',
  env: Record<string, string>,
  effort?: string,
) =>
  AcpSession.start({
    name: 'Test',
    stateDir,
    mode,
    harness: 'claude-code',
    argv: [process.execPath, agent],
    cwd: stateDir,
    env,
    permissions: { approval: 'allow', filesystem: 'workspace' },
    log: () => {},
    configSelections: effort ? [{ configId: 'effort', value: effort }] : [],
  });
const apply = async (s: AcpSession, kind: 'model' | 'effort', value: string) => {
  const { generation, revision } = await s.configureModel();
  expect((await s.configureModel({ generation, revision, kind, value })).error).toBeUndefined();
};
it.each(['dependent', 'withdrawn', 'newer'])(
  'recovers %s model choices on resume',
  async (scenario) => {
    const dir = directory();
    const first = await open(
      dir,
      'fresh',
      { FIXTURE_START: scenario === 'dependent' ? 'haiku' : 'opus' },
      scenario === 'newer' ? 'low' : undefined,
    );
    try {
      if (scenario === 'dependent') await apply(first, 'model', 'opus');
      if (scenario === 'withdrawn') await apply(first, 'model', 'haiku');
      else await apply(first, 'effort', 'high');
    } finally {
      await first.close();
    }
    const next = await open(
      dir,
      'resume',
      { FIXTURE_START: scenario === 'dependent' ? 'haiku' : 'opus', FIXTURE_MODELS: 'opus' },
      scenario === 'newer' ? 'medium' : undefined,
    );
    try {
      const state = await next.configureModel();
      expect(state.fields.map((f) => f.value)).toEqual([
        'opus',
        scenario === 'dependent' ? 'high' : 'medium',
      ]);
      if (scenario === 'withdrawn') expect(state).toMatchObject({ warning: 'saved_unavailable' });
    } finally {
      await next.close();
    }
  },
);
it('bounds silent adapters and releases prompt admission', async () => {
  const session = await open(directory(), 'fresh', { FIXTURE_HANG: 'yes' });
  try {
    const queue = new RoleTurnArbiter(session);
    const { generation, revision } = await queue.configureModel!();
    const result = queue.configureModel!({ generation, revision, kind: 'effort', value: 'high' });
    const prompt = queue.submitPrompt('test');
    expect((await result).error).toBe('unconfirmed');
    await prompt;
  } finally {
    await session.close();
  }
}, 9000);
