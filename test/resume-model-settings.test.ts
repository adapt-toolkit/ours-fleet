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
it('rechecks Owner authority after waiting for the model admission lock', async () => {
  const session = await open(directory(), 'fresh', {});
  try {
    const queue = new RoleTurnArbiter(session);
    const { generation, revision } = await queue.configureModel!();
    let allowed = true;
    const pending = queue.configureModel!(
      { generation, revision, kind: 'effort', value: 'high' },
      () => { if (!allowed) throw Error('revoked'); },
    );
    allowed = false;
    await expect(pending).rejects.toThrow('revoked');
    expect((await queue.configureModel!()).revision).toBe(revision);
  } finally {
    await session.close();
  }
});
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
const delayed = { FIXTURE_DELAY: '3800' };
const waitForReply = () => new Promise((resolve) => setTimeout(resolve, 1200));
it('updates the live header and saved choice after a late reply, including on resume', async () => {
  const dir = directory();
  const live = await open(dir, 'fresh', delayed);
  try {
    const { generation, revision } = await live.configureModel();
    const result = await live.configureModel({
      generation,
      revision,
      kind: 'model',
      value: 'haiku',
    });
    expect(result.error).toBe('unconfirmed');
    await waitForReply();
    expect(live.snapshot().runtimeModel?.value).toBe('haiku');
    expect((await live.configureModel()).fields[0].value).toBe('haiku');
  } finally {
    await live.close();
  }
  const resumed = await open(dir, 'resume', delayed);
  try {
    expect((await resumed.configureModel()).warning).toBe('saved_unconfirmed');
    await waitForReply();
    expect(resumed.snapshot().runtimeModel?.value).toBe('haiku');
    expect((await resumed.configureModel()).warning).toBeUndefined();
  } finally {
    await resumed.close();
  }
}, 15000);
it('ignores a late reply after a newer confirmed change', async () => {
  const live = await open(directory(), 'fresh', delayed);
  try {
    const { generation, revision } = await live.configureModel();
    expect(
      (await live.configureModel({ generation, revision, kind: 'effort', value: 'high' })).error,
    ).toBe('unconfirmed');
    await apply(live, 'effort', 'low');
    await waitForReply();
    expect((await live.configureModel()).fields[1].value).toBe('low');
  } finally {
    await live.close();
  }
}, 9000);
