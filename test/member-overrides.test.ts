import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../src/harness/codex.js';
import { parseGroupedMemberArgs, prepareExecutionPlan, readMembersFile } from '../src/rooms-tasks/member-overrides.js';
import type { FleetConfig } from '../src/config.js';
import type { TemplateDefinition } from '../src/rooms-tasks/types.js';
import { cliMemberOverrides } from '../src/rooms-tasks/cli.js';

const template: TemplateDefinition = { name: 'pair', version: 1, description: 'pair', members: [
  { slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' },
] };
const cfg = { roles: [], vars: {}, defaults: {}, files: [], startStaggerMs: 0, diagnostics: [],
  watchdogs: [], loops: [], agentTemplates: { Dev: {
    role: { inline: { mission: 'base' } }, brain: { inline: { harness: 'codex', model: 'gpt-5.6-sol' } },
  } }, rolePresets: { Reviewer: { mission: 'review' } },
  brainPresets: { Fast: { harness: 'codex', model: 'gpt-5.6-sol', effort: 'low' } },
  resolveAgentDefinition: (id: string, value: any) => ({ name: id,
    harness: value.brain.inline.harness, harness_options: value.brain.inline.harness_options,
    permissions: { approval: 'allow', filesystem: 'unrestricted', unattended: 'wait' },
    monitor: { mode: 'fleet' }, session: 'acp', role: value.role, brain: value.brain }),
} as unknown as FleetConfig;

describe('typed room member overrides', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  it('requires an explicit model for an unconfigured mission template, then accepts the selected Brain', () => {
    const pending = { ...cfg, agentTemplates: { Dev: { role: cfg.agentTemplates!.Dev.role } } };
    expect(() => prepareExecutionPlan(template, pending)).toThrow('Choose a Brain for dev before starting it');
    const plan = prepareExecutionPlan(template, pending, { dev: { brain: 'Fast' } });
    expect(plan.launchDefinitions['dev:Dev'].brain).toEqual({ inline: cfg.brainPresets!.Fast });
    expect(pending.agentTemplates.Dev).not.toHaveProperty('brain');
  });

  it('resolves Brain and Role presets inline with immutable provenance', () => {
    const plan = prepareExecutionPlan(template, cfg, { dev: { brain: 'Fast', role: 'Reviewer' } });
    expect(plan.launchDefinitions['dev:Dev']).toMatchObject({
      role: { inline: { mission: 'review' } },
      brain: { inline: { harness: 'codex', model: 'gpt-5.6-sol', effort: 'low' } },
    });
    expect(plan.snapshot.members[0]).toMatchObject({
      brain_preset: { id: 'Fast', hash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      role_preset: { id: 'Reviewer', hash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
  });

  it('rejects unsafe or malformed effective definitions before sealing', () => {
    expect(() => prepareExecutionPlan(template, cfg, { dev: { overrides: { identity: 'stolen' } } }))
      .toThrow('cannot override identity');
    expect(() => prepareExecutionPlan(template, cfg, { dev: { effort: 'impossible' } }))
      .toThrow();
    expect(() => prepareExecutionPlan(template, cfg, { dev: {
      overrides: { permissions: { filesystem: 'root' as never } },
    } })).toThrow('permissions.filesystem');
  });

  it('preserves explicit custom-template and per-member monitor overrides key by key', () => {
    const monitored = { ...cfg, agentTemplates: structuredClone(cfg.agentTemplates) };
    monitored.agentTemplates!.Dev.monitor = {
      mode: 'native', interrupt: false, batch_ms: 123,
    } as never;
    const custom = prepareExecutionPlan(template, monitored);
    expect(custom.launchDefinitions['dev:Dev'].monitor)
      .toEqual({ mode: 'native', interrupt: false, batch_ms: 123 });

    const member = prepareExecutionPlan(template, monitored, { dev: {
      overrides: { monitor: { interrupt: true } },
    } });
    expect(member.launchDefinitions['dev:Dev'].monitor)
      .toEqual({ mode: 'native', interrupt: true, batch_ms: 123 });
  });

  it('parses ordered Brain and Role fields and rejects fields before a member', () => {
    expect(parseGroupedMemberArgs(['--member', 'dev', '--brain', 'Fast', '--role', 'Reviewer']))
      .toEqual({ dev: { brain: 'Fast', role: 'Reviewer' } });
    expect(() => parseGroupedMemberArgs(['--brain', 'Fast'])).toThrow('must follow --member');
  });

  it('seals normalized Agent Template loops and supports an explicit member disable', () => {
    const withLoops = { ...cfg, agentTemplates: structuredClone(cfg.agentTemplates) };
    withLoops.agentTemplates!.Dev.loops = { progress: {
      interval: '1m', initial_delay: '0s', prompt: 'LOOP_PROMPT_CANARY',
    } };
    const inherited = prepareExecutionPlan(template, withLoops);
    expect(inherited.launchDefinitions['dev:Dev'].loops).toEqual({ progress: {
      enabled: true, interval: '1m', initial_delay: '0s', jitter: '0s',
      prompt: 'LOOP_PROMPT_CANARY',
    } });
    expect(inherited.snapshot.members[0].loop_source).toBe('agent-template');
    expect(JSON.stringify(inherited.snapshot)).not.toContain('LOOP_PROMPT_CANARY');
    expect(inherited.snapshot.members[0].agent_projection).toMatchObject({
      loops: { progress: { prompt: { bytes: 18, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } } },
    });

    const disabled = prepareExecutionPlan(template, withLoops, { dev: { loops: false } });
    expect(disabled.launchDefinitions['dev:Dev'].loops).toBeUndefined();
    expect(disabled.snapshot.members[0].loop_source).toBe('cli');
    expect(disabled.overrides.dev.loops).toBe(false);
  });

  it('rejects contradictory generic and typed loop overrides', () => {
    expect(() => prepareExecutionPlan(template, cfg, { dev: {
      overrides: { loops: { hidden: { interval: '1m', prompt: 'x' } } },
    } })).toThrow('overrides.loops is unsupported');
  });

  it('accepts and ignores the retired unattended key in members files; the CLI flag is gone (D6)', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-members-')); roots.push(root);
    const file = join(root, 'members.yaml');
    writeFileSync(file, 'members:\n  dev:\n    brain: Fast\n    unattended: deny\n', { mode: 0o600 });
    const members = readMembersFile(file);
    const plan = prepareExecutionPlan(template, cfg, members);
    expect(JSON.stringify(plan.launchDefinitions['dev:Dev'])).not.toContain('unattended');
    expect(() => parseGroupedMemberArgs(['--member', 'dev', '--unattended', 'deny'])).toThrow("unknown member option '--unattended'");
  });

  it('accepts bounded owned members files at 0644/0664 (M1) and refuses symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-members-')); roots.push(root);
    const file = join(root, 'members.yaml');
    writeFileSync(file, 'members:\n  dev:\n    brain: Fast\n', { mode: 0o600 });
    expect(readMembersFile(file)).toEqual({ dev: { brain: 'Fast' } });
    for (const mode of [0o644, 0o664]) {
      chmodSync(file, mode);
      expect(readMembersFile(file)).toEqual({ dev: { brain: 'Fast' } });
    }
    const link = join(root, 'link.yaml'); symlinkSync(file, link);
    expect(() => readMembersFile(link)).toThrow('trusted regular file');
  });

  it('rejects mixing grouped members with a members file before reading it', () => {
    expect(() => cliMemberOverrides('/missing.yaml', ['--member', 'dev']))
      .toThrow('--members-file cannot be combined');
  });
});
