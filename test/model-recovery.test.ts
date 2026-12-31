import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renameSync, mkdtempSync, existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyFailureText, effectiveModelForRole, modelRecoveryHeld, recordModelFailure, resetModelRecovery, recordModelSuccess,
} from '../src/model-recovery.js';
import type { ResolvedRole } from '../src/config.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ours-fleet-model-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const role = (): ResolvedRole => ({
  name: 'A',
  harness: 'claude-code',
  session: 'acp',
  permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
  permissionsDeclared: true,
  identity: 'A',
  sourceFile: 'fleet.yaml',
  model: 'primary',
  model_chain: ['primary', 'fallback'],
  monitor: {
    mode: 'fleet', enabled: true, wake_sources: [], batch_ms: 0,
    inject: 'notification', interrupt: false, turn_fail_threshold: 2,
  },
});

describe('model recovery', () => {
  it.each([
    ['API Error: HTTP 429 rate limit exceeded', 'transient-rate-limit'],
    ['API Error: HTTP 529 overloaded', 'overload'],
    ['API Error: HTTP 401 invalid api key', 'authentication'],
    ['API Error: usage policy refusal', 'policy'],
    ['API Error: unknown', 'unknown-api-error'],
    ['API Error: HTTP 429 model primary is not included in this subscription plan',
      'model-entitlement-or-quota'],
  ] as const)('classifies %s without broadening recovery', (text, expected) => {
    expect(classifyFailureText(text)?.class).toBe(expected);
  });

  it('advances only after sustained high-confidence evidence and holds at exhaustion', () => {
    const evidence = classifyFailureText(
      'API Error: HTTP 429 model primary is not included in this subscription plan',
      'claude-pane',
      '2026-07-31T12:00:00.000Z',
    )!;
    expect(recordModelFailure(dir, role(), { ...evidence, model: 'primary' }, 2).kind).toBe('none');
    const advance = recordModelFailure(dir, role(), { ...evidence, model: 'primary' }, 2);
    expect(advance).toMatchObject({ kind: 'advance', from: 'primary', to: 'fallback' });
    expect(effectiveModelForRole(dir, role())).toBe('fallback');
    expect(recordModelFailure(dir, role(), { ...evidence, model: 'fallback' }, 2).kind).toBe('none');
    expect(recordModelFailure(dir, role(), { ...evidence, model: 'fallback' }, 2).kind).toBe('hold');
    expect(modelRecoveryHeld(dir)).toBe(true);
    expect(readFileSync(join(dir, '.model-recovery.json'), 'utf8')).not.toContain('subscription plan');
  });

  const failure = classifyFailureText('HTTP 429 quota exceeded', 'acp')!;
  it('only counts sustained failures of the selected model', () => {
    recordModelFailure(dir, role(), failure, 2);
    recordModelSuccess(dir, role());
    expect(recordModelFailure(dir, role(), failure, 2).kind).toBe('none');
    recordModelFailure(dir, role(), classifyFailureText('HTTP 429 retry later')!, 2);
    expect(recordModelFailure(dir, role(), failure, 2).kind).toBe('none');
    expect(recordModelFailure(dir, role(), { ...failure, model: 'override' }, 2).kind).toBe('none');
    expect(recordModelFailure(dir, role(), failure, 2).kind).toBe('advance');
    expect(JSON.parse(readFileSync(join(dir, '.model-status'), 'utf8'))).toMatchObject({
      declaredModel: 'primary', effectiveModel: 'fallback', reason: failure.class,
    });
    expect(resetModelRecovery(dir, role())?.effectiveModel).toBe('primary');
    expect(existsSync(join(dir, '.model-status'))).toBe(false);
  });

  it('removing the chain clears an exhausted hold and keeps re-addition on the primary', () => {
    recordModelFailure(dir, role(), failure, 1);
    expect(recordModelFailure(dir, role(), failure, 1).kind).toBe('hold');
    const single = { ...role(), model_chain: undefined };
    expect(effectiveModelForRole(dir, single)).toBe(single.model);
    expect(modelRecoveryHeld(dir)).toBe(false);
    expect(existsSync(join(dir, '.model-status'))).toBe(false);
    expect(effectiveModelForRole(dir, role())).toBe('primary');
  });

  it.each(['{', '{}', 'null'])('does not silently reset damaged authorization %s', raw => {
    const path = join(dir, '.model-recovery.json');
    writeFileSync(path, raw);
    expect(() => effectiveModelForRole(dir, role())).toThrow(/stop.*move.*\.model-recovery\.json.*restart/i);
    expect(modelRecoveryHeld(dir)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(raw);
    renameSync(path,path+'.saved');
    expect(effectiveModelForRole(dir, role())).toBe('primary');
    expect(readFileSync(path+'.saved','utf8')).toBe(raw);
    expect(modelRecoveryHeld(dir)).toBe(false);
  });

  it('reconciles deterministically when the declared chain changes', () => {
    effectiveModelForRole(dir, role());
    const changed = role();
    changed.model = 'new-primary';
    changed.model_chain = ['new-primary'];
    expect(effectiveModelForRole(dir, changed)).toBe('new-primary');
    expect(modelRecoveryHeld(dir)).toBe(false);
  });
});
