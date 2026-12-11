import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { FleetError } from '../application/errors.js';
import { resolveBundledAcpAgent } from './acp-agent.js';
import { executableOnPath } from './codex-runtime.js';

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk');
const execute = promisify(execFile);
export const NATIVE_CLAUDE_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const nativeClaudeProfileDirectory = () => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
const claudeEnvironment = () => ({ ...process.env, CLAUDE_CONFIG_DIR: nativeClaudeProfileDirectory() });

export type ClaudeLiveSession = { id: string; cwd?: string; title?: string; timestamp: number; pid?: number };
export type ClaudeArchiveSession = { id: string; cwd?: string; title?: string; timestamp: number };
export type ClaudeTextMessage = { id: string; role: 'user' | 'assistant'; text: string; at?: string };
export type ClaudeResumeTurn = {
  id: string; cwd: string; activation: NonNullable<SDKUserMessage['uuid']>; text: string;
  signal: AbortSignal;
  beforeDispatch: (pid?: number) => Promise<void>;
  submitted: () => void;
};
export interface NativeClaudeTransport {
  live(): Promise<ClaudeLiveSession[]>;
  archive(offset: number, limit: number, includeProgrammatic?: boolean): Promise<ClaudeArchiveSession[]>;
  session(id: string): Promise<ClaudeArchiveSession | undefined>;
  transcript(id: string, cwd: string | undefined, limit: number): Promise<ClaudeTextMessage[]>;
  resume(turn: ClaudeResumeTurn): Promise<{ blocked?: string; failed?: string }>;
}

function sessionMetadata(row: SDKSessionInfo): ClaudeArchiveSession {
  return { id: row.sessionId, cwd: row.cwd, title: row.customTitle ?? row.summary, timestamp: row.lastModified };
}

/** Interact with the installed Claude profile through documented Claude CLI and Agent SDK APIs. */
export class InstalledNativeClaude implements NativeClaudeTransport {
  private sdkPromise?: Promise<ClaudeSdk>;

  private sdk() {
    if (!this.sdkPromise) this.sdkPromise = (async () => {
      const { manifestPath } = resolveBundledAcpAgent('@agentclientprotocol/claude-agent-acp', 'claude-agent-acp', 'claude-agent-acp');
      if (!manifestPath) throw new FleetError('capability_unavailable', 'The bundled Claude Agent SDK is unavailable');
      const path = createRequire(manifestPath).resolve('@anthropic-ai/claude-agent-sdk');
      return import(pathToFileURL(path).href) as Promise<ClaudeSdk>;
    })().catch(() => {
      this.sdkPromise = undefined;
      throw new FleetError('capability_unavailable', 'The bundled Claude Agent SDK is unavailable');
    });
    return this.sdkPromise;
  }

  private executable() {
    try { return executableOnPath('claude', process.env); }
    catch { throw new FleetError('capability_unavailable', 'An installed Claude Code CLI is required'); }
  }

  async live(): Promise<ClaudeLiveSession[]> {
    try {
      const { stdout } = await execute(this.executable(), ['agents', '--json'], {
        cwd: homedir(), env: claudeEnvironment(), timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      });
      const rows: unknown = JSON.parse(stdout);
      if (!Array.isArray(rows)) throw new Error('Invalid Claude session roster');
      return rows.flatMap(row => {
        if (!row || typeof row.sessionId !== 'string' || !NATIVE_CLAUDE_UUID.test(row.sessionId)
            || !['interactive', 'background'].includes(row.kind)) return [];
        return [{ id: row.sessionId, title: typeof row.name === 'string' ? row.name : undefined,
          cwd: typeof row.cwd === 'string' && isAbsolute(row.cwd) ? row.cwd : undefined,
          timestamp: typeof row.startedAt === 'number' && Number.isFinite(row.startedAt) ? row.startedAt : 0,
          pid: Number.isSafeInteger(row.pid) && row.pid > 0 ? row.pid as number : undefined }];
      });
    } catch { throw new FleetError('capability_unavailable', 'This Claude Code CLI could not provide its active session roster'); }
  }

  async archive(offset: number, limit: number, includeProgrammatic = false): Promise<ClaudeArchiveSession[]> {
    return (await (await this.sdk()).listSessions({ offset, limit, includeProgrammatic }))
      .filter(row => NATIVE_CLAUDE_UUID.test(row.sessionId)).map(sessionMetadata);
  }

  async session(id: string) {
    const row = await (await this.sdk()).getSessionInfo(id);
    return row?.sessionId === id ? sessionMetadata(row) : undefined;
  }

  async transcript(id: string, cwd: string | undefined, limit: number): Promise<ClaudeTextMessage[]> {
    const rows = await (await this.sdk()).getSessionMessages(id, cwd ? { dir: cwd } : undefined);
    const messages: ClaudeTextMessage[] = [];
    let remaining = 128 * 1024;
    for (let i = rows.length - 1; i >= 0 && messages.length < limit && remaining > 0; i--) {
      const row = rows[i];
      if (row.session_id !== id || !row.uuid || row.parent_tool_use_id || row.parent_agent_id
          || (row.type !== 'user' && row.type !== 'assistant')) continue;
      const message = row.message as { content?: unknown } | undefined;
      const content = message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '';
      if (!text) continue;
      const display = text.slice(0, Math.min(remaining, 32 * 1024));
      remaining -= display.length;
      const at = (row as { timestamp?: unknown }).timestamp;
      messages.push({ id: row.uuid, role: row.type, text: display, ...(typeof at === 'string' ? { at } : {}) });
    }
    return messages.reverse();
  }

  async resume(turn: ClaudeResumeTurn): Promise<{ blocked?: string; failed?: string }> {
    const sdk = await this.sdk();
    const executable = this.executable();
    const cwd = realpathSync(turn.cwd);
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    turn.signal.throwIfAborted();
    turn.signal.addEventListener('abort', abort, { once: true });
    let openInput!: (send: boolean) => void;
    const inputReady = new Promise<boolean>(resolve => { openInput = resolve; });
    const input = async function* (): AsyncGenerator<SDKUserMessage> {
      if (await inputReady) yield { type: 'user', uuid: turn.activation, session_id: turn.id,
        message: { role: 'user', content: turn.text }, parent_tool_use_id: null };
    };
    let blocked: string | undefined;
    let exact = false;
    let replayed = false;
    let acknowledged = false;
    let failed: string | undefined;
    const acknowledge = () => {
      if (exact && replayed && !acknowledged) {
        acknowledged = true;
        turn.submitted();
      }
    };
    const query = sdk.query({
      prompt: input(),
      options: {
        cwd, resume: turn.id, forkSession: false, abortController, pathToClaudeCodeExecutable: executable,
        settingSources: ['user', 'project', 'local'],
        env: { ...claudeEnvironment(), OURS_NATIVE_ACTIVATION: turn.activation },
        allowDangerouslySkipPermissions: false,
        extraArgs: { 'replay-user-messages': null },
        canUseTool: async () => {
          blocked = 'Claude required approval that cannot be granted from this view. Open the session in Claude Code to continue.';
          return { behavior: 'deny', message: blocked };
        },
        // The Agent SDK may skip SessionStart when reopening an existing
        // transcript. UserPromptSubmit gates the actual turn before the model.
        hooks: { UserPromptSubmit: [{ onFailure: 'block', hooks: [async event => {
          if (event.hook_event_name !== 'UserPromptSubmit' || event.session_id !== turn.id || realpathSync(event.cwd) !== cwd)
            return { decision: 'block', reason: 'The exact Claude session could not be verified' };
          exact = true;
          acknowledge();
          return {};
        }] }] },
      },
    });
    const timeout = setTimeout(() => abortController.abort(), 5 * 60_000);
    timeout.unref();
    try {
      const initialized = await query.initializationResult() as { pid?: number; current_permission_mode?: string; hooks_applied?: boolean };
      if (initialized.current_permission_mode === 'bypassPermissions' || initialized.hooks_applied !== true)
        throw new FleetError('capability_unavailable', 'Claude cannot resume this session with verified permissions');
      await turn.beforeDispatch(initialized.pid);
      turn.signal.throwIfAborted();
      openInput(true);
      for await (const event of query) {
        if (event.type === 'user' && event.uuid === turn.activation && event.session_id === turn.id) {
          replayed = true;
          acknowledge();
        }
        if (event.type !== 'result') continue;
        if ('permission_denials' in event && event.permission_denials.length > 0)
          blocked ??= 'Claude declined one or more operations under its permission rules. Open the session in Claude Code to continue.';
        if (event.is_error) failed = 'Claude did not finish this turn. Open the session in Claude Code for details.';
        break;
      }
      if (!acknowledged) failed ??= 'Claude did not verify and acknowledge the initiating message.';
      return { ...(blocked ? { blocked } : {}), ...(failed ? { failed } : {}) };
    } finally {
      clearTimeout(timeout);
      turn.signal.removeEventListener('abort', abort);
      openInput(false);
      query.close();
    }
  }
}
