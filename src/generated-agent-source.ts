import { chmodSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { ApprovalMode, ApprovalSource } from './config.js';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

export const GENERATED_AGENT_SOURCE_MARKER = '.generated-agent-source.json';

interface GeneratedAgentSourceMarker {
  version: 1;
  configPath: string;
  agentPath: string;
  approval?: {source: ApprovalSource; value: ApprovalMode|null};
}

const normalized = (path: string): string => resolve(path);

/** Durable proof that Fleet itself created one exact Agent document. */
export function recordGeneratedAgentSource(
  stateDir: string, configPath: string, agentPath: string, source?: ApprovalSource, value: ApprovalMode|null=null,
): void {
  const marker: GeneratedAgentSourceMarker = {
    version: 1,
    configPath: normalized(configPath),
    agentPath: normalized(agentPath),
    ...(source ? {approval:{source,value}} : {}),
  };
  const path = join(stateDir, GENERATED_AGENT_SOURCE_MARKER);
  const temporary = join(stateDir, `.${GENERATED_AGENT_SOURCE_MARKER}.${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(marker)}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* never hide the original failure */ }
    throw error;
  }
}

/**
 * Verify exact generated-file ownership. Missing, malformed, or mismatched
 * state fails closed: shared v2 agents/ directories also contain hand-written
 * documents, so directory membership alone is never deletion authority.
 */
export function provesGeneratedAgentSource(
  stateDir: string, configPath: string | undefined, agentPath: string,
): boolean {
  if (!configPath) return false;
  const path = join(stateDir, GENERATED_AGENT_SOURCE_MARKER);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) return false;
    const marker = JSON.parse(readFileSync(path, 'utf8')) as Partial<GeneratedAgentSourceMarker>;
    return marker.version === 1
      && marker.configPath === normalized(configPath)
      && marker.agentPath === normalized(agentPath);
  } catch { return false; }
}

/** A generated file can be rewritten for unrelated edits. Compare only the
 * materialized approval. Old markers prove file ownership but no intent. */
export function generatedApprovalSource(
  dir:string, configPath:string, file:string, approval:ApprovalMode,
): ApprovalSource | undefined {
  if (!provesGeneratedAgentSource(dir, configPath, file)) return;
  try {
    const marker: GeneratedAgentSourceMarker = JSON.parse(readFileSync(join(dir, GENERATED_AGENT_SOURCE_MARKER),'utf8'));
    if (!marker.approval || !('value' in marker.approval)) return 'unknown';
    if (marker.approval.value!==approval) return 'explicit';
    const {source}=marker.approval;
    if (['builtin','inherited','explicit','unknown'].includes(source)) return source;
  } catch { /* No trustworthy attribution. */ }
  return 'unknown';
}
