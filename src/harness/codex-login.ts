import { CodexAppServer } from './codex-subscription-cli.js';
import { FleetError } from '../application/errors.js';
import { BaseLogin, allowedLoginUrl } from '../subscriptions/login.js';
import { profileEnv, type SubscriptionBinaries } from '../subscriptions/cli.js';
import { HOME_ENV } from './subscription-profiles.js';

/** Codex device-code login through the app-server's supported account API. */
export class CodexDeviceLogin extends BaseLogin {
  private server?: CodexAppServer;
  private codexLoginId?: string;
  /** Resolves true when the app-server reports a successful login. */
  completed: Promise<boolean>;

  constructor(owner: string, bins: SubscriptionBinaries, home: string, profileId: string, changed?: () => void) {
    super('codex', owner, 'device_code', Date.now(), changed);
    this.completed = (async () => {
      try {
        this.server = await CodexAppServer.start(bins.codex, profileEnv(HOME_ENV.codex, profileId, home));
        if (this.state !== 'starting') { this.server.close(); return false; }
        const completion = new Promise<boolean>(resolve => {
          this.server!.onNotification((method, params) => {
            const p = params as { loginId?: string | null; success?: boolean; error?: string | null };
            if (method === 'account/login/completed' && (!p.loginId || p.loginId === this.codexLoginId)) {
              if (!p.success) this.error = 'sign-in was not completed';
              resolve(Boolean(p.success));
            }
          });
        });
        const started = await this.server.call<{ type: string; loginId?: string; verificationUrl?: string; userCode?: string }>(
          'account/login/start', { type: 'chatgptDeviceCode' });
        if (this.state !== 'starting') { this.server.close(); return false; }
        const url = started.verificationUrl && allowedLoginUrl('codex', started.verificationUrl);
        if (!url || !started.userCode) { this.end('failed', 'the CLI returned an unexpected sign-in address'); return false; }
        this.codexLoginId = started.loginId;
        this.url = url;
        this.userCode = String(started.userCode).slice(0, 32);
        this.state = 'awaiting_user';
        this.changed();
        const ok = await Promise.race([completion, this.done.then(() => false)]);
        if (this.state === 'awaiting_user') { this.state = 'verifying'; this.changed(); }
        return ok;
      } catch {
        this.end('failed', 'could not start the sign-in');
        return false;
      }
    })();
  }

  submitCode(): void { throw new FleetError('invalid_request', 'device-code logins need no code from Fleet'); }

  protected stop(): void {
    if (this.server && this.codexLoginId && this.state === 'cancelled')
      void this.server.call('account/login/cancel', { loginId: this.codexLoginId }, 3_000).catch(() => {});
    setTimeout(() => this.server?.close(), 500).unref?.();
  }
}
