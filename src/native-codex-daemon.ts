import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

export type CodexDaemonGrant = { grant: string; codexSocket?: string; codexHome?: string };
export type CodexDaemonRun = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; signal: AbortSignal; killSignal: 'SIGKILL'; maxBuffer: number }) => Promise<unknown>;
export type CodexDaemonOptions = { authorization: () => CodexDaemonGrant | undefined; home: string; platform?: NodeJS.Platform; now?: () => number; run?: CodexDaemonRun; log?: (line: string) => void };

export const defaultCodexHome = () => normalize(process.env.CODEX_HOME ?? join(homedir(), '.codex'));
export const defaultCodexSocket = (home: string) => join(home, 'app-server-control', 'app-server-control.sock');
const run: CodexDaemonRun = (command, args, options) => new Promise((resolve, reject) => {
  execFile(command, args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** Owns only a bounded public daemon-start attempt, never the shared daemon's lifetime. */
export class CodexDaemonRecovery {
  private readonly grant: string | undefined;
  private busy = false;
  private retryAt = 0;
  private delay = 30_000;
  constructor(private readonly options: CodexDaemonOptions) { this.grant = options.authorization()?.grant; }

  private authorized(): boolean {
    const current = this.options.authorization();
    return ['linux', 'darwin'].includes(this.options.platform ?? process.platform)
      && isAbsolute(this.options.home) && normalize(this.options.home) === this.options.home
      && !!this.grant && !!current && current.grant === this.grant && current.codexHome === this.options.home
      && current.codexSocket === defaultCodexSocket(this.options.home);
  }

  /** Startup-only command: an absent, replaced, custom or legacy address-only grant cannot start anything. */
  async start(signal?: AbortSignal): Promise<boolean> {
    if (this.busy || signal?.aborted || !this.authorized()) return false;
    this.busy = true;
    const controller = new AbortController();
    const stop = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    // Revocation cancels this CLI attempt. It never stops a shared daemon that other clients may be using.
    const grantWatch = setInterval(() => { if (!this.authorized()) controller.abort(); }, 250);
    grantWatch.unref?.();
    try {
      await (this.options.run ?? run)('codex', ['app-server', 'daemon', 'start'], {
        env: { ...process.env, CODEX_HOME: this.options.home }, timeout: 30_000,
        signal: controller.signal, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      });
      return !controller.signal.aborted && this.authorized();
    } finally {
      clearInterval(grantWatch);
      signal?.removeEventListener('abort', stop);
      this.busy = false;
    }
  }

  /** Only a missing/refused authorized default socket admits recovery; protocol or permission errors never do. */
  async recover(error: unknown, signal?: AbortSignal): Promise<boolean> {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const socket = (error as { codexSocket?: unknown } | undefined)?.codexSocket;
    const now = this.options.now ?? Date.now;
    if ((code !== 'ENOENT' && code !== 'ECONNREFUSED') || socket !== defaultCodexSocket(this.options.home)
      || this.busy || signal?.aborted
      || !this.authorized() || now() < this.retryAt) return false;
    try { return await this.start(signal); }
    catch (error) {
      this.options.log?.(`Codex default daemon start failed: ${String((error as Error).message).slice(0, 300)}`);
      return false;
    } finally {
      this.retryAt = now() + this.delay;
      this.delay = Math.min(600_000, this.delay * 2);
    }
  }

  /** A successful provider read, not a process heartbeat, resets the recovery budget. */
  connected(): void { this.retryAt = 0; this.delay = 30_000; }
}
