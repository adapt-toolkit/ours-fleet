import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ClaudeStatus {
  loggedIn: boolean;
  email?: string;
  plan?: string;
  org?: string;
  authMethod?: string;
}

/** `claude auth status --json` (documented: exit 0 when logged in, 1 otherwise). */
export function claudeAuthStatus(bin: string, env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<ClaudeStatus> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['auth', 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('claude auth status timed out')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; if (out.length > 64 * 1024) child.kill('SIGKILL'); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(out) as Record<string, unknown>; } catch { /* non-JSON: rely on exit code */ }
      const str = (v: unknown) => typeof v === 'string' && v ? v.slice(0, 120) : undefined;
      resolve({
        loggedIn: code === 0 && parsed.loggedIn !== false,
        email: str(parsed.email), plan: str(parsed.subscriptionType), org: str(parsed.orgName),
        authMethod: str(parsed.authMethod),
      });
    });
  });
}

/**
 * Login expiry timestamps from the Claude credentials file. Field names are
 * observed (Claude Code 2.1.x), not a documented contract, so absence is normal.
 * Only the two numbers are kept; the parsed object is discarded immediately.
 */
export function claudeLoginExpiry(home: string): { accessExpiresAt?: number; refreshExpiresAt?: number } {
  try {
    const oauth = (JSON.parse(readFileSync(join(home, '.credentials.json'), 'utf8')) as {
      claudeAiOauth?: { expiresAt?: unknown; refreshTokenExpiresAt?: unknown };
    }).claudeAiOauth;
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    return { accessExpiresAt: num(oauth?.expiresAt), refreshExpiresAt: num(oauth?.refreshTokenExpiresAt) };
  } catch { return {}; }
}
