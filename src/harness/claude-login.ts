import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { FleetError } from '../application/errors.js';
import { BaseLogin, allowedLoginUrl } from '../subscriptions/login.js';
import { profileEnv, type SubscriptionBinaries } from '../subscriptions/cli.js';
import { HOME_ENV } from './subscription-profiles.js';

/** Claude paste codes are opaque `code#state` strings; refuse anything else. */
const PASTE_CODE_RE = /^[A-Za-z0-9._~#-]{8,512}$/;
const URL_RE = /https:\/\/[^\s\x07\x1b"'<>\\]+/;

/** `claude auth login` inside script(1): prints an authorize URL, then reads a paste code. */
export class ClaudeLogin extends BaseLogin {
  private child?: ChildProcessWithoutNullStreams;
  private output = '';
  private submitted = false;
  private continued = false;
  /** Resolves with the CLI exit status once it exits. */
  exited: Promise<number | null>;

  constructor(owner: string, bins: SubscriptionBinaries, home: string, profileId: string, changed?: () => void) {
    super('claude', owner, 'paste_code', Date.now(), changed);
    const darwin = process.platform === 'darwin';
    const args = darwin
      ? ['-q', '/dev/null', bins.claude, 'auth', 'login']
      : ['-qefc', `${shellQuote(bins.claude)} auth login`, '/dev/null'];
    // BSD script accepts a real pipe, but rejects Node's socket-backed stdin.
    // Own the pipeline as one process group so cancellation also stops cat.
    const child = spawn(darwin ? '/bin/sh' : bins.script, darwin
      ? ['-c', '/bin/cat 3>&- | { "$@" 3>&-; result=$?; printf "%s\\n" "$result" >&3; exit "$result"; }', 'fleet-claude-login', bins.script, ...args] : args, {
      detached: darwin,
      env: profileEnv(HOME_ENV.claude, profileId, home),
      stdio: darwin ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    // The terminal has exited; release cat's input so the shell can finish.
    // Only the shell owns fd 3. Final close remains the authoritative status.
    if (darwin) child.stdio[3]?.once('data', () => child.stdin.end());
    this.child = child;
    child.stdin.on('error', () => { /* CLI exited; handled by 'close' */ });
    const onData = (chunk: Buffer) => {
      if (this.output.length < 64 * 1024) this.output += chunk.toString('utf8');
      if (!this.url) {
        const match = URL_RE.exec(this.output);
        if (match) {
          const url = allowedLoginUrl('claude', match[0]);
          if (!url) { this.end('failed', 'the CLI returned an unexpected sign-in address'); return; }
          this.url = url;
          this.state = 'awaiting_user';
          this.changed();
        }
      }
      // Claude asks for Enter after success; the answer carries no secret.
      if (this.submitted && !this.continued && /press enter/i.test(this.output)) {
        this.continued = true;
        child.stdin.write('\r');
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    this.exited = new Promise(resolve => {
      child.once('error', () => { this.end('failed', 'could not start the sign-in'); resolve(null); });
      child.once('close', code => { this.child = undefined; resolve(code); });
    });
  }

  submitCode(code: string): void {
    if (this.state !== 'awaiting_user' || this.submitted)
      throw new FleetError('conflict', 'this login is not waiting for a code');
    if (!PASTE_CODE_RE.test(code)) throw new FleetError('invalid_request', 'that does not look like a sign-in code');
    this.submitted = true;
    this.state = 'verifying';
    this.changed();
    this.output = '';
    this.child?.stdin.write(`${code}\r`);
  }

  protected stop(): void {
    if (process.platform === 'darwin' && this.child?.pid) {
      try { process.kill(-this.child.pid, 'SIGTERM'); } catch { /* already exited */ }
    } else this.child?.kill('SIGTERM');
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
