import { randomBytes } from 'node:crypto';
import { byProvider } from '../harness/subscription-profiles.js';
import type { SubscriptionProvider } from './store.js';

/**
 * A short-lived, browser-owned login. The URL comes from the official CLI and
 * is shown only if its origin is on the provider's allowlist; the user's code
 * goes to the CLI's stdin exactly once and is never stored.
 */
export type LoginState = 'starting' | 'awaiting_user' | 'verifying' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export interface LoginView {
  loginId: string;
  provider: SubscriptionProvider;
  kind: 'paste_code' | 'device_code';
  state: LoginState;
  url?: string;
  /** Device code to type at `url`; only exposed while the user still needs it. */
  userCode?: string;
  expiresAt: string;
  error?: string;
}

export const LOGIN_TTL_MS = 10 * 60_000;

export function allowedLoginUrl(provider: SubscriptionProvider, raw: string): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  return byProvider[provider].loginHosts.some(host => host === url.hostname) ? url.toString() : undefined;
}

export interface LoginHandle {
  view(): LoginView;
  /** Browser session that started the login; only it may act on it. */
  readonly owner: string;
  submitCode(code: string): void;
  cancel(): void;
  /** Resolves when the CLI has finished (success or not). */
  readonly done: Promise<boolean>;
}

export abstract class BaseLogin implements LoginHandle {
  readonly loginId = randomBytes(16).toString('hex');
  readonly expiresAt: number;
  state: LoginState = 'starting';
  url?: string;
  userCode?: string;
  error?: string;
  done!: Promise<boolean>;
  protected finish!: (ok: boolean) => void;
  private readonly timer: NodeJS.Timeout;

  constructor(
    readonly provider: SubscriptionProvider, readonly owner: string,
    readonly kind: LoginView['kind'], now = Date.now(), protected readonly changed: () => void = () => {},
  ) {
    this.expiresAt = now + LOGIN_TTL_MS;
    this.done = new Promise(resolve => { this.finish = resolve; });
    this.timer = setTimeout(() => this.end('expired', 'login timed out'), LOGIN_TTL_MS);
    this.timer.unref?.();
  }

  view(): LoginView {
    const live = this.state === 'starting' || this.state === 'awaiting_user';
    return {
      loginId: this.loginId, provider: this.provider, kind: this.kind, state: this.state,
      url: live ? this.url : undefined,
      userCode: this.state === 'awaiting_user' ? this.userCode : undefined,
      expiresAt: new Date(this.expiresAt).toISOString(),
      error: this.error,
    };
  }

  abstract submitCode(code: string): void;
  protected abstract stop(): void;

  cancel(): void { this.end('cancelled'); }

  protected end(state: LoginState, error?: string): void {
    if (['succeeded', 'failed', 'cancelled', 'expired'].includes(this.state)) return;
    this.state = state;
    this.error = error?.slice(0, 200);
    this.userCode = undefined;
    clearTimeout(this.timer);
    this.stop();
    this.finish(state === 'succeeded');
    this.changed();
  }

  /** Called by the service after verifying the new home. */
  complete(ok: boolean, error?: string): void { this.end(ok ? 'succeeded' : 'failed', error); }
}
