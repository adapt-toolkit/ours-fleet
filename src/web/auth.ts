import { WorkspaceDeviceStore, WorkspaceDeviceAuthError } from './workspace-devices.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { FleetError } from '../application/errors.js';
import { TrustedDeviceStore, type TrustedDeviceIssue } from './device-store.js';
import { verifyPassword, type WebAccessConfig } from './access.js';

export interface BrowserSession {
  id: string;
  csrf: string;
  createdAt: number;
  lastSeenAt: number;
  absoluteExpiresAt: number;
}

export interface AuthResult {
  session: BrowserSession;
  device: TrustedDeviceIssue;
}

interface Ticket {
  value: string;
  sessionId: string;
  purpose: 'events' | 'conversation';
  roleId?: string;
  expiresAt: number;
}
/** A linked device's authority has no end of its own; this is the last moment a date can name. */
const NO_EXPIRY = 8_640_000_000_000_000;
/** Headers cloudflared and Cloudflare's edge put on everything that came through a tunnel. */
const TUNNEL_HEADERS = ['cf-ray', 'cf-connecting-ip', 'cf-visitor', 'cdn-loop', 'cf-warp-tag-id'];
/** True for a request that was readable to whoever runs the tunnel: it carries no authority here. */
export const throughTunnel = (headers: Record<string, unknown>): boolean => TUNNEL_HEADERS.some(name => headers[name] !== undefined);

const token = (bytes = 32) => randomBytes(bytes).toString('base64url');
const same = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export class WebAuth {
  private _bootstrapSecret = token(32);
  private bootstrapExpiresAt = Date.now() + 5 * 60_000;
  private bootstrapUsed = false;
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly sessionDevices = new Map<string, string>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly rates = new Map<string, { count: number; resetAt: number }>();
  private readonly transports = new Map<string, Set<() => void>>();
  private readonly sockets = new Map<string, Set<WebSocket>>();
  /** In memory only: how this process's own gateway names the device a sealed channel proved. */
  private readonly deviceTokens = new Map<string, string>();
  private readonly deviceTokenOf = new Map<string, string>();
  private readonly deviceEnded = new Set<(id: string) => void>();

  constructor(
    private _origin: string,
    private _host: string,
    private readonly now: () => number = Date.now,
    private readonly devices = new TrustedDeviceStore(),
    private readonly access: WebAccessConfig = { version: 1, mode: 'pairing' },
    private readonly workspaceDevices?: WorkspaceDeviceStore,
    readonly appOrigin?: string,
    /** The bound account deployment's path on appOrigin; absent for the root deployment. */
    readonly accountBasePath?: '/nightly',
  ) {}
  get bootstrapSecret(): string { return this._bootstrapSecret; }
  get origin(): string { return this._origin; }
  get host(): string { return this._host; }
  get mode(): WebAccessConfig['mode'] { return this.access.mode; }
  get secureCookies(): boolean { return this._origin.startsWith('https:'); }
  private allowedOrigins = new Set<string>();
  private allowedHosts = new Set<string>();
  setBoundary(origin: string, host: string, aliases: { origins?: string[]; hosts?: string[] } = {}): void {
    this._origin = origin;
    this._host = host;
    this.allowedOrigins = new Set([origin, ...(aliases.origins ?? [])]);
    this.allowedHosts = new Set([host, ...(aliases.hosts ?? [])]);
  }
  /** Mint a replacement for an operator-triggered reauthentication ceremony. */
  mintBootstrap(): string {
    this._bootstrapSecret = token(32);
    this.bootstrapExpiresAt = this.now() + 5 * 60_000;
    this.bootstrapUsed = false;
    return this._bootstrapSecret;
  }

  /** True when this installation is bound to an account workspace, and so has a tunnel others control. */
  get workspaceBound(): boolean { return Boolean(this.workspaceDevices && this.appOrigin); }

  validateBoundary(request: FastifyRequest, requireOrigin: boolean): void {
    // Whoever runs the tunnel chooses where it leads and which Host it names. Nothing it carries
    // readably is served, whichever listener of this process it reaches.
    if (this.workspaceBound && throughTunnel(request.headers)) throw new FleetError('forbidden', 'this workspace answers through its sealed channel only');
    const host = request.headers.host;
    const hosts = this.allowedHosts.size ? this.allowedHosts : new Set([this.host]);
    const origins = this.allowedOrigins.size ? this.allowedOrigins : new Set([this.origin]);
    if (!host || !hosts.has(host)) throw new FleetError('forbidden',
      `This address is not configured for the fleet console. Open ${this.origin} or set --public-origin.`);
    if (requireOrigin && !this.sealedDevice(request) && (!request.headers.origin || !origins.has(request.headers.origin)))
      throw new FleetError('forbidden', 'request Origin does not match the configured control-panel origin');
    const fetchSite = request.headers['sec-fetch-site'];
    if (fetchSite && !['same-origin', 'none'].includes(String(fetchSite)))
      throw new FleetError('forbidden', 'cross-site request rejected');
  }

  exchange(request: FastifyRequest): AuthResult {
    this.validateBoundary(request, true);
    if (this.access.mode !== 'pairing')
      throw new FleetError('forbidden', 'one-time pairing is disabled for this access mode');
    this.consumeRate('bootstrap', 10, 60_000);
    const authorization = request.headers.authorization ?? '';
    const supplied = authorization.startsWith('Bootstrap ') ? authorization.slice(10) : '';
    if (this.bootstrapUsed || this.now() > this.bootstrapExpiresAt || !same(this._bootstrapSecret, supplied))
      throw new FleetError('unauthorized', 'bootstrap credential is invalid or expired');
    this.bootstrapUsed = true;
    const device = this.devices.issue();
    return { session: this.createSession(device.id), device };
  }

  login(request: FastifyRequest, password: string): AuthResult {
    this.validateBoundary(request, true);
    this.consumeRate('password-login', 10, 60_000);
    if (!verifyPassword(this.access, password))
      throw new FleetError('unauthorized', 'invalid control-panel password');
    const device = this.devices.issue();
    return { session: this.createSession(device.id), device };
  }

  anonymous(request: FastifyRequest): BrowserSession {
    this.validateBoundary(request, true);
    if (this.access.mode !== 'none') throw new FleetError('forbidden', 'unprotected access is disabled');
    return this.createSession('unprotected');
  }

  resume(request: FastifyRequest): AuthResult {
    this.validateBoundary(request, true);
    if (this.access.mode === 'none') throw new FleetError('forbidden', 'trusted devices are disabled');
    this.consumeRate('device-resume', 30, 60_000);
    const current = parseCookies(request.headers.cookie ?? '').ofs_device;
    const device = current ? this.devices.rotate(current) : undefined;
    if (!device) throw new FleetError('unauthorized', 'trusted device is missing, expired, or revoked');
    return { session: this.createSession(device.id), device };
  }

  authenticate(request: FastifyRequest, mutation = false): BrowserSession {
    if (String(request.headers.authorization ?? '').startsWith('Bearer ')) {
      const deviceId = this.sealedDevice(request);
      if (!deviceId) throw new WorkspaceDeviceAuthError();
      this.validateBoundary(request, mutation);
      const device = this.requireWorkspaceDevices().use(deviceId);
      const id = `workspace:${device.id}`;
      const session = { id, csrf: '', createdAt: device.createdAt, lastSeenAt: this.now(), absoluteExpiresAt: NO_EXPIRY };
      this.sessions.set(id,session); this.sessionDevices.set(id,id);
      if (mutation) this.consumeRate(`mutation:${id}`,120,60000);
      return session;
    }
    this.validateBoundary(request, mutation);
    const id = parseCookies(request.headers.cookie ?? '').ofs_session;
    const session = id ? this.sessions.get(id) : undefined;
    const now = this.now();
    if (!session || !this.sessionValid(session)) {
      if (id) this.removeSession(id);
      throw new FleetError('unauthorized', 'browser session is missing or expired');
    }
    if (mutation) {
      const supplied = String(request.headers['x-csrf-token'] ?? '');
      if (!same(session.csrf, supplied)) throw new FleetError('forbidden', 'invalid CSRF token');
      this.consumeRate(`mutation:${session.id}`, 120, 60_000);
    }
    session.lastSeenAt = now;
    return session;
  }

  /** The device named by this process's own gateway. The name never leaves this computer. */
  private sealedDevice(request: Pick<FastifyRequest, 'headers'>): string | undefined {
    const authorization = String(request.headers.authorization ?? '');
    return authorization.startsWith('Bearer ') ? this.deviceTokens.get(authorization.slice(7)) : undefined;
  }
  /** For the gateway only: the credential that stands for a device whose channel is open now. */
  deviceToken(id: string): string {
    if (!this.workspaceDevices?.valid(id)) throw new WorkspaceDeviceAuthError();
    let value = this.deviceTokenOf.get(id);
    if (!value) { value = token(); this.deviceTokenOf.set(id, value); this.deviceTokens.set(value, id); }
    return value;
  }

  /** Check a transport's opening lease without refreshing cookie idle activity. */
  sessionValid(session: Pick<BrowserSession, 'id' | 'absoluteExpiresAt'>): boolean {
    const current = this.sessions.get(session.id), now = this.now();
    if (!current || now >= session.absoluteExpiresAt) return false;
    if (session.id.startsWith('workspace:')) return Boolean(this.workspaceDevices?.valid(session.id.slice(10)));
    return now < current.absoluteExpiresAt && now - current.lastSeenAt < 30 * 60_000;
  }

  logout(request: FastifyRequest): void {
    this.logoutSession(this.authenticate(request, true));
  }

  logoutSession(session: Pick<BrowserSession, 'id' | 'absoluteExpiresAt'>): void {
    if (!this.sessionValid(session)) throw new FleetError('unauthorized','Session has expired');
    const deviceId = this.sessionDevices.get(session.id);
    if (session.id.startsWith('workspace:')) { this.revokeWorkspaceDevice(session.id.slice(10)); return; }
    if (deviceId && deviceId !== 'unprotected') this.devices.revokeId(deviceId);
    this.removeSession(session.id);
  }

  mintTicket(
    request: FastifyRequest, purpose: Ticket['purpose'], roleId?: string,
  ): { ticket: string; expiresAt: string } {
    const session = this.authenticate(request, true);
    const value = token();
    const ticket: Ticket = {
      value, sessionId: session.id, purpose, roleId,
      expiresAt: Math.min(this.now() + 30_000, session.absoluteExpiresAt),
    };
    this.tickets.set(value, ticket);
    return { ticket: value, expiresAt: new Date(ticket.expiresAt).toISOString() };
  }

  consumeTicket(
    request: FastifyRequest, value: string, purpose: Ticket['purpose'], roleId?: string,
  ): BrowserSession {
    this.validateBoundary(request, true);
    const ticket = this.tickets.get(value);
    this.tickets.delete(value);
    if (!ticket || ticket.expiresAt < this.now() || ticket.purpose !== purpose
        || ticket.roleId !== roleId)
      throw new FleetError('unauthorized', 'WebSocket ticket is invalid, expired, or already used');
    const session = this.sessions.get(ticket.sessionId);
    if (!session || (session.id.startsWith('workspace:') && !this.workspaceDevices?.valid(session.id.slice(10)))) throw new FleetError('unauthorized', 'browser session expired');
    return session;
  }

  /** Whether the authority behind a session still stands; a device's ends only by removal. */
  private lapsed(sessionId: string): boolean {
    const current = this.sessions.get(sessionId);
    return !current || (sessionId.startsWith('workspace:') ? !this.workspaceDevices?.valid(sessionId.slice(10)) : current.absoluteExpiresAt <= this.now());
  }

  bindSocket(session: Pick<BrowserSession, 'id'>, socket: WebSocket): void {
    const sessionId = session.id;
    let sockets = this.sockets.get(sessionId);
    if (!sockets) { sockets = new Set(); this.sockets.set(sessionId, sockets); }
    sockets.add(socket);
    const expiry = setInterval(() => { if (this.lapsed(sessionId)) this.removeSession(sessionId); },1000);
    expiry.unref();
    socket.once('close', () => { clearInterval(expiry); sockets?.delete(socket); });
  }

  /** Raw service streams share the same logout/revocation boundary as native sockets. */
  bindTransport(session: Pick<BrowserSession, 'id'>, close: () => void): () => void {
    const sessionId = session.id;
    let transports = this.transports.get(sessionId);
    if (!transports) { transports = new Set(); this.transports.set(sessionId, transports); }
    transports.add(close);
    const expiry = setInterval(() => { if (this.lapsed(sessionId)) this.removeSession(sessionId); },1000);
    expiry.unref();
    return () => { clearInterval(expiry); transports.delete(close); if (!transports.size) this.transports.delete(sessionId); };
  }

  clearSessions(): void {
    for (const transports of this.transports.values()) for (const close of transports) close();
    this.transports.clear();
    for (const sockets of this.sockets.values())
      for (const socket of sockets) socket.close(4401, 'authentication revoked');
    this.sockets.clear();
    this.sessions.clear();
    this.sessionDevices.clear();
    this.tickets.clear();
  }

  revokeAllTrustedDevices(): number {
    const count = this.devices.revokeAll();
    const linked = this.workspaceDevices?.list().filter(device => device.revokedAt === null) ?? [];
    this.workspaceDevices?.revokeAll();
    for (const device of linked) this.endWorkspaceDevice(device.id);
    this.clearSessions();
    return count;
  }

  /** Public readiness identity; accountBasePath tells deployments sharing appOrigin apart and is omitted for the root one. */
  workspaceIdentity() { return {workspaceId:this.requireWorkspaceDevices().workspaceId,...(this.accountBasePath?{accountBasePath:this.accountBasePath}:{})}; }
  workspaceEnrollment(issuer: string | null = null) { return this.requireWorkspaceDevices().mint(issuer?.startsWith('workspace:') ? issuer.slice(10) : null); }
  /** Link the device whose key opened this channel. A device already linked gets the same answer again. */
  pairWorkspaceDevice(publicKey: string, input: { enrollment?: unknown; workspaceId?: unknown; label?: unknown }) {
    this.consumeRate('workspace-enrollment',30,60000);
    const devices = this.requireWorkspaceDevices();
    return { device: devices.pair(publicKey,{enrollment:input.enrollment,workspaceId:input.workspaceId,label:input.label}), workspaceId: devices.workspaceId };
  }
  identifyWorkspaceDevice(publicKey: string) { return this.workspaceDevices?.identify(publicKey); }
  listWorkspaceDevices() { return this.requireWorkspaceDevices().list(); }
  /** Called for each device whose link ended, so that its open channels close with it. */
  onDeviceEnded(listener: (id: string) => void): () => void { this.deviceEnded.add(listener); return () => { this.deviceEnded.delete(listener); }; }
  /** Ends the link first, then everything the device has open. False when it was not linked. */
  revokeWorkspaceDevice(id: string): boolean {
    const ended = this.requireWorkspaceDevices().revoke(id);
    this.endWorkspaceDevice(id);
    return ended;
  }
  /** Ends a device's authority at once; endWorkspaceDevice() then closes what it still has open. */
  retireWorkspaceDevice(id: string): boolean { return this.requireWorkspaceDevices().revoke(id); }
  endWorkspaceDevice(id: string): void {
    const value = this.deviceTokenOf.get(id);
    this.deviceTokenOf.delete(id);
    if (value) this.deviceTokens.delete(value);
    this.removeSession(`workspace:${id}`);
    for (const listener of this.deviceEnded) listener(id);
  }
  private requireWorkspaceDevices(): WorkspaceDeviceStore {
    if (!this.workspaceDevices) throw new FleetError('capability_unavailable','workspace device access is not configured');
    return this.workspaceDevices;
  }
  shutdown(): void { this.clearSessions(); this.workspaceDevices?.close(); }

  private createSession(deviceId: string): BrowserSession {
    const now = this.now();
    const session = {
      id: token(), csrf: token(), createdAt: now, lastSeenAt: now,
      absoluteExpiresAt: now + 8 * 60 * 60_000,
    };
    this.sessions.set(session.id, session);
    this.sessionDevices.set(session.id, deviceId);
    return session;
  }

  private removeSession(id: string): void {
    for (const close of this.transports.get(id) ?? []) close();
    this.transports.delete(id);
    this.sessions.delete(id);
    this.sessionDevices.delete(id);
    for (const [ticket, value] of this.tickets)
      if (value.sessionId === id) this.tickets.delete(ticket);
    for (const socket of this.sockets.get(id) ?? []) socket.close(4401, 'authentication revoked');
    this.sockets.delete(id);
  }

  private consumeRate(key: string, limit: number, windowMs: number): void {
    const now = this.now();
    let rate = this.rates.get(key);
    if (!rate || rate.resetAt <= now) {
      rate = { count: 0, resetAt: now + windowMs };
      this.rates.set(key, rate);
    }
    rate.count++;
    if (rate.count > limit)
      throw new FleetError('rate_limited', 'request rate limit exceeded', {
        retryable: true, details: { retryAfterMs: rate.resetAt - now },
      });
  }
}

export function parseCookies(cookie: string): Record<string, string> {
  return Object.fromEntries(cookie.split(';').flatMap(part => {
    const index = part.indexOf('=');
    if (index < 0) return [];
    return [[part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]];
  }));
}
