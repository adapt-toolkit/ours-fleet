import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json.js';
import type { PermissionRequestedPayload } from './conversation-types.js';
export type NativeChoice = {
  suggestion?: number;
  message?: string;
  stop?: true;
  offered?: number;
  scope?: 'session';
};
export type NativeSavedDefault = {
  state: 'confirmed' | 'unchanged' | 'unconfirmed';
  source?: 'user' | 'project' | 'local';
  key?: string;
  already?: true;
};
export type NativeCommandRun = {
  runId: string;
  command: string;
  args?: string;
  state: 'waiting' | 'running' | 'done' | 'failed' | 'expired';
  text?: string;
  error?: string;
  at: number;
  before?: string | null;
  saved?: NativeSavedDefault;
  prior?: string;
  after?: string;
};
type Suggestion = {
  type: string;
  items: string[];
  destination: string;
  change?: string;
  behavior?: string;
};
type OfferedChoice = { kind: string; detail?: string; allow?: false };
export type AskChoices = {
  tool?: string;
  suggestions?: Suggestion[];
  more?: true;
  feedback?: true;
  stop?: true;
  choices?: OfferedChoice[];
};

export interface NativePermissionPolicy {
  name: string;
  ended: string;
  reconnecting: 'unreachable' | 'reconnecting';
  direct: boolean;
  options(ask: AskChoices): PermissionRequestedPayload['options'];
  choice(
    optionId: string,
    kind: string,
    ask: AskChoices | undefined,
    note?: string,
  ): { decision: 'allow' | 'deny'; choice: NativeChoice };
  savedReason?(outcome: { saved?: string; where?: string }): string | undefined;
}

// Match the complete offer even if long labels render identically. Exclude
// connection flags and timestamps which may legitimately change on retry.
export function permissionOfferKey(ask: AskChoices & { title: string }) {
  const { tool, title, suggestions, choices, more, feedback, stop } = ask;
  return createHash('sha256')
    .update(canonicalJson({ tool, title, suggestions, choices, more, feedback, stop }))
    .digest('hex');
}
