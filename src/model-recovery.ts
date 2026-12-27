import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically } from './atomic-file.js';
import type { ResolvedRole } from './config.js';

export type FailureClass =
  | 'model-entitlement-or-quota'
  | 'transient-rate-limit'
  | 'overload'
  | 'authentication'
  | 'policy'
  | 'unknown-api-error';

export interface FailureEvidence {
  class: FailureClass;
  httpStatus?: number;
  model?: string;
  confidence: 'low' | 'medium' | 'high';
  source: 'claude-pane' | 'acp' | 'codex-app-server' | 'auth-proxy';
  observedAt: string;
}

export interface ModelRecoveryLedger {
  schemaVersion: 1;
  chainFingerprint: string;
  declaredModel: string;
  effectiveModel: string;
  index: number;
  evidenceCount: number;
  evidenceSource?: FailureEvidence['source'];
  lastEvidenceAt?: string;
  transitionedAt?: string;
  heldDown: boolean;
  reconciledAt: string;
}

export type RecoveryAction =
  | { kind: 'none'; ledger: ModelRecoveryLedger }
  | { kind: 'advance'; from: string; to: string; ledger: ModelRecoveryLedger }
  | { kind: 'hold'; model: string; ledger: ModelRecoveryLedger };

const fingerprint = (chain: string[]): string =>
  createHash('sha256').update(JSON.stringify(chain)).digest('hex');
const invalidRecovery = (part: string) => new Error('Invalid model recovery ' + part +
  '. Stop the agent, review the configured model chain, move .model-recovery.json aside in the agent state directory, then restart to use the first model.');
const pathOf = (dir: string) => join(dir, '.model-recovery.json');

export function classifyFailureText(
  text: string,
  source: FailureEvidence['source'] = 'claude-pane',
  observedAt = new Date().toISOString(),
): FailureEvidence | undefined {
  const tail = text.split('\n').slice(-30).join('\n');
  const status = tail.match(/\b(?:HTTP\s*)?(401|403|429|529)\b/i)?.[1];
  const httpStatus = status ? Number(status) : undefined;
  const base = { httpStatus, source, observedAt };
  if (httpStatus === 529 || /\boverload(?:ed)?\b/i.test(tail))
    return { ...base, class: 'overload', confidence: 'high' };
  if (httpStatus === 401 || httpStatus === 403 || /\binvalid (?:api )?key\b/i.test(tail))
    return { ...base, class: 'authentication', confidence: 'high' };
  if (/\bpolicy|usage policy|content policy\b/i.test(tail))
    return { ...base, class: 'policy', confidence: 'high' };
  if (httpStatus === 429) {
    const entitlement = /\b(model|subscription|plan)\b.{0,80}\b(not (?:available|included|enabled|covered)|unsupported|access)\b/i.test(tail)
      || /\b(quota|usage limit|billing limit)\b.{0,80}\b(exceeded|reached|unavailable)\b/i.test(tail);
    return {
      ...base,
      class: entitlement ? 'model-entitlement-or-quota' : 'transient-rate-limit',
      confidence: entitlement ? 'high' : 'medium',
    };
  }
  if (/\bAPI Error\b/i.test(tail))
    return { ...base, class: 'unknown-api-error', confidence: 'low' };
  return undefined;
}

export function reconcileModelRecovery(
  dir: string,
  role: ResolvedRole,
  now = new Date().toISOString(),
): ModelRecoveryLedger | undefined {
  const chain = role.model_chain;
  // Removing the chain returns to the configured model. A later re-add
  // must not inherit a stale fallback or hold.
  if (!chain) {
    for (const path of [pathOf(dir), join(dir, '.model-status')])
      if (existsSync(path)) rmSync(path, { force: true });
    return;
  }
  const existing = readRecovery(dir);
  if (existing?.chainFingerprint === fingerprint(chain)) {
    if (existing.declaredModel !== chain[0] || chain[existing.index] !== existing.effectiveModel)
      throw invalidRecovery('selection');
    return existing;
  }
  return resetModelRecovery(dir, role, now);
}

export function resetModelRecovery(dir: string, role: ResolvedRole, now = new Date().toISOString()): ModelRecoveryLedger | undefined {
  const chain = role.model_chain;
  if (!chain) return reconcileModelRecovery(dir, role, now);
  const ledger: ModelRecoveryLedger = {
    schemaVersion: 1,
    chainFingerprint: fingerprint(chain),
    declaredModel: chain[0],
    effectiveModel: chain[0],
    index: 0,
    evidenceCount: 0,
    heldDown: false,
    reconciledAt: now,
  };
  writeModelRecovery(dir, ledger);
  rmSync(join(dir, '.model-status'), { force: true });
  return ledger;
}

export function recordModelFailure(
  dir: string,
  role: ResolvedRole,
  evidence: FailureEvidence,
  threshold = 3,
): RecoveryAction {
  const ledger = reconcileModelRecovery(dir, role, evidence.observedAt);
  if (!ledger) throw new Error('model recovery requires model_chain');
  if (ledger.heldDown || (evidence.model !== undefined && evidence.model !== ledger.effectiveModel))
    return { kind: 'none', ledger };
  if (evidence.class !== 'model-entitlement-or-quota' || evidence.confidence !== 'high')
    return { kind: 'none', ledger: clearEvidence(dir, ledger) };
  const next = {
    ...ledger,
    evidenceCount: ledger.evidenceCount + 1,
    evidenceSource: evidence.source,
    lastEvidenceAt: evidence.observedAt,
  };
  if (next.evidenceCount < threshold) {
    writeModelRecovery(dir, next);
    return { kind: 'none', ledger: next };
  }
  if (next.index + 1 >= role.model_chain!.length) {
    const held = { ...next, heldDown: true, transitionedAt: evidence.observedAt };
    writeModelRecovery(dir, held);
    writeStatus(dir, held);
    return { kind: 'hold', model: held.effectiveModel, ledger: held };
  }
  const advanced = {
    ...next,
    index: next.index + 1,
    effectiveModel: role.model_chain![next.index + 1],
    evidenceCount: 0,
    transitionedAt: evidence.observedAt,
  };
  writeModelRecovery(dir, advanced);
  writeStatus(dir, advanced);
  return { kind: 'advance', from: ledger.effectiveModel, to: advanced.effectiveModel, ledger: advanced };
}

export function effectiveModelForRole(dir: string, role: ResolvedRole): string | undefined {
  return reconcileModelRecovery(dir, role)?.effectiveModel ?? role.model;
}

export function modelRecoveryHeld(dir: string): boolean {
  try { return readRecovery(dir)?.heldDown === true; }
  catch { return true; }
}

function readRecovery(dir: string): ModelRecoveryLedger | undefined {
  let raw: string;
  try { raw = readFileSync(pathOf(dir), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const invalid = invalidRecovery('ledger');
  let value: ModelRecoveryLedger;
  try { value = JSON.parse(raw); } catch { throw invalid; }
  if (value?.schemaVersion !== 1 || typeof value.heldDown !== 'boolean'
      || typeof value.chainFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.chainFingerprint)
      || typeof value.declaredModel !== 'string' || typeof value.effectiveModel !== 'string'
      || !Number.isSafeInteger(value.index) || value.index < 0
      || !Number.isSafeInteger(value.evidenceCount) || value.evidenceCount < 0) throw invalid;
  return value;
}

// A completed turn breaks the streak but must never reverse a transition.
export function recordModelSuccess(dir: string, role: ResolvedRole): void {
  if (!role.model_chain) return;
  const ledger = readRecovery(dir);
  if (ledger && !ledger.heldDown && ledger.chainFingerprint === fingerprint(role.model_chain)
      && ledger.effectiveModel === role.model) clearEvidence(dir, ledger);
}

function clearEvidence(dir: string, ledger: ModelRecoveryLedger): ModelRecoveryLedger {
  if (!ledger.evidenceCount) return ledger;
  const updated = { ...ledger, evidenceCount: 0 };
  writeModelRecovery(dir, updated);
  return updated;
}

const writeModelRecovery = (dir: string, ledger: ModelRecoveryLedger) =>
  replaceFileAtomically(pathOf(dir), `${JSON.stringify(ledger, null, 2)}\n`);
const writeStatus = (dir: string, ledger: ModelRecoveryLedger) =>
  replaceFileAtomically(join(dir, '.model-status'), `${JSON.stringify({
    schemaVersion: 1,
    reason: 'model-entitlement-or-quota',
    declaredModel: ledger.declaredModel,
    effectiveModel: ledger.effectiveModel,
    heldDown: ledger.heldDown,
    transitionedAt: ledger.transitionedAt,
  }, null, 2)}\n`);
