import { FleetError } from './errors.js';

type ListQuery = { state?: string; limit?: string; cursor?: string };
type ResumeInput = {
  id: string;
  requestId: unknown;
  text?: unknown;
  confirmUnknownOwner: boolean;
  guard: () => void;
};
type ResumeReceipt = {
  id: string;
  requestId: string;
  settled: boolean;
  roleId?: string;
  error?: string;
  state: 'starting' | 'ready' | 'failed' | 'submitted' | 'delivery_unknown';
};

export type CatalogueReason =
  | 'roster_unavailable'
  | 'resume_disabled'
  | 'directory_unavailable'
  | 'not_connected'
  | 'input_unavailable'
  | 'starting'
  | 'external_owner'
  | 'ownership_unknown'
  | 'integration_missing'
  | 'history_unavailable'
  | 'partial_listing';

export interface SessionCapabilities {
  history: boolean;
  activate: boolean;
  input: boolean;
  interrupt: boolean;
  finish: boolean;
  permissions: boolean;
}

interface LiveSession {
  harness: string;
  name: string;
  nativeId: string;
  inputAvailable?: boolean;
  interruptAvailable?: boolean;
  finishAvailable?: boolean;
  permissions?: boolean;
}

export interface CatalogueSession {
  id: string;
  title: string;
  cwd?: string;
  updatedAt: string;
  chatActivityAt?: string;
  lastMissionId?: string;
  state: 'active' | 'inactive' | 'elsewhere' | 'unknown';
  input: 'bridge' | 'resume' | 'unavailable';
  roleId?: string;
  activity?: 'idle' | 'running' | 'waiting' | 'unknown';
  reason?: CatalogueReason;
  confirmUnknownOwner?: boolean;
  reopenFailed?: true;
}
export interface SessionRow extends CatalogueSession {
  adapter: string;
  capabilities: SessionCapabilities;
}
export interface CataloguePage {
  sessions: CatalogueSession[];
  partial?: boolean;
  nextCursor?: string;
  reason?: CatalogueReason;
}
export interface NativeSessionDriver {
  label: string;
  states: readonly ('active' | 'inactive')[];
  list(query: ListQuery): Promise<CataloguePage>;
  resume(input: ResumeInput): Promise<ResumeReceipt>;
  receipt(id: string, requestId: string): ResumeReceipt;
  detail?(id: string): Promise<{ session: CatalogueSession }>;
  transcript?(
    id: string,
    limit?: string,
  ): Promise<{
    messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; at?: string }>;
  }>;
}

/** Discovery and history address the original native ID. Live controls belong
 * to the joined role and use its current capability snapshot. */
export class NativeSessionService {
  private readonly drivers: ReadonlyMap<string, NativeSessionDriver>;
  constructor(
    drivers: Record<string, NativeSessionDriver>,
    private readonly live: () => readonly LiveSession[] = () => [],
  ) {
    this.drivers = new Map(Object.entries(drivers));
  }
  private driver(key: string) {
    const driver = this.drivers.get(key);
    if (!driver)
      throw new FleetError('capability_unavailable', 'This session type is unavailable.');
    return driver;
  }
  routes() {
    return Array.from(this.drivers, ([key, d]) => ({
      key,
      label: d.label,
      states: d.states,
      detail: !!d.detail,
      transcript: !!d.transcript,
    }));
  }
  private row(key: string, row: CatalogueSession, roles: readonly LiveSession[]): SessionRow {
    const driver = this.driver(key);
    const live =
      row.input === 'bridge' && row.roleId
        ? roles.find((r) => r.harness === key && r.nativeId === row.id && r.name === row.roleId)
        : undefined;
    const reason =
      row.reason ??
      (row.input === 'bridge' && !live
        ? 'not_connected'
        : row.input !== 'resume' && !live?.inputAvailable
          ? 'input_unavailable'
          : undefined);
    return {
      ...row,
      adapter: key,
      ...(reason ? { reason } : {}),
      capabilities: {
        history: !!driver.transcript,
        activate: row.input === 'resume',
        input: !!live?.inputAvailable,
        interrupt: !!live?.interruptAvailable,
        finish: !!live?.finishAvailable,
        permissions: !!live?.permissions,
      },
    };
  }
  async list(key: string, query: ListQuery) {
    const page = await this.driver(key).list(query);
    const roles = page.sessions.some((row) => row.input === 'bridge') ? this.live() : [];
    return { ...page, sessions: page.sessions.map((row) => this.row(key, row, roles)) };
  }
  async detail(key: string, id: string) {
    const driver = this.driver(key);
    if (!driver.detail)
      throw new FleetError('capability_unavailable', 'Session details are unavailable.');
    const { session } = await driver.detail(id);
    if (session.id !== id) throw new FleetError('stale_state', 'The selected session changed.');
    return { session: this.row(key, session, session.input === 'bridge' ? this.live() : []) };
  }
  transcript(key: string, id: string, limit?: string) {
    const driver = this.driver(key);
    if (!driver.transcript)
      throw new FleetError('capability_unavailable', 'Transcript is unavailable.');
    return driver.transcript(id, limit);
  }
  async resume(
    key: string,
    id: string,
    requestId: unknown,
    text: unknown,
    guard: () => void,
    confirmUnknownOwner = false,
  ) {
    guard();
    return this.driver(key).resume({
      id,
      requestId,
      text,
      guard,
      confirmUnknownOwner: confirmUnknownOwner === true,
    });
  }
  receipt(key: string, id: string, requestId: string) {
    return this.driver(key).receipt(id, requestId);
  }
}
