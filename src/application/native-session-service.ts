import { FleetError } from './errors.js';

type ListQuery = { view?: string; state?: string; limit?: string; cursor?: string };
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

export interface ActionReason {
  code: string;
  /** Ready to display. Never forward provider errors or command output. */
  message: string;
}
const reasons = {
  roster_unavailable:
    'The list of running sessions is unavailable. Try again before starting this conversation.',
  resume_disabled: 'Enable native participation to resume this conversation.',
  directory_unavailable: 'The original working directory is unavailable.',
  not_connected: 'The session is open but its Ours connection is unavailable.',
  input_unavailable: 'This session cannot accept messages from Ours right now.',
  starting: 'The session is starting.',
  external_owner: 'This conversation is open in another window.',
  ownership_unknown:
    'Ours cannot check whether another window is using this conversation. Check before resuming.',
  integration_missing: 'The session is running without a connection to Ours.',
  history_unavailable: 'This session does not provide saved messages.',
  partial_listing: 'Some sessions could not be read. Refresh the list to try again.',
  already_active: 'This conversation is already open.',
  activation_required: 'Open this conversation before using its live controls.',
  interrupt_unavailable: 'This session does not support interruption from Ours.',
  finish_unavailable: 'This session cannot be closed from Ours.',
  permissions_unavailable: 'This session cannot accept permission decisions from Ours.',
};
export type CatalogueReason = keyof typeof reasons | ActionReason;
function describe(reason: CatalogueReason): ActionReason {
  return typeof reason === 'string' ? { code: reason, message: reasons[reason] } : reason;
}

type Capability = { available: true } | { available: false; reason: ActionReason };
type Action = 'history' | 'activate' | 'input' | 'interrupt' | 'finish' | 'permissions';
export type SessionCapabilities = Record<Action, Capability>;

interface LiveSession {
  harness: string;
  name: string;
  nativeId: string;
  inputAvailable?: boolean;
  interruptAvailable?: boolean;
  finishAvailable?: boolean;
  permissions?: boolean;
}

/** Pages describe discovery sources. The row state describes the session now. */
export interface CatalogueSession {
  unavailable?: Partial<Record<Action, ActionReason>>;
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
export interface SessionRow extends Omit<CatalogueSession, 'unavailable' | 'reason'> {
  warning?: ActionReason;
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
  harness: string;
  label: string;
  states: readonly ('active' | 'inactive')[];
  list(query: ListQuery): Promise<CataloguePage>;
  resume(input: ResumeInput): Promise<ResumeReceipt>;
  receipt(id: string, requestId: string): ResumeReceipt;
  detail?(id: string): Promise<{ session: CatalogueSession }>;
  transcript?(
    id: string,
    limit?: string,
  ): Promise<import('./native-transcript.js').CatalogueTranscript>;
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
      harness: d.harness,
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
    const { unavailable, reason, ...fields } = row;
    const inputReason =
      reason ??
      (row.input === 'bridge' && !live
        ? 'not_connected'
        : row.input === 'resume'
          ? 'activation_required'
          : 'input_unavailable');
    const controlReason = !live ? inputReason : undefined;
    function capability(action: Action, available: boolean, fallback: CatalogueReason): Capability {
      const explicit = unavailable?.[action];
      return !explicit && available
        ? { available: true }
        : { available: false, reason: explicit ?? describe(fallback) };
    }
    return {
      ...fields,
      adapter: key,
      ...(row.confirmUnknownOwner ? { warning: describe(reason ?? 'ownership_unknown') } : {}),
      capabilities: {
        history: capability('history', !!driver.transcript, 'history_unavailable'),
        activate: capability(
          'activate',
          row.input === 'resume',
          live ? 'already_active' : inputReason,
        ),
        input: capability('input', !!live?.inputAvailable, inputReason),
        interrupt: capability(
          'interrupt',
          !!live?.interruptAvailable,
          controlReason ?? 'interrupt_unavailable',
        ),
        finish: capability(
          'finish',
          !!live?.finishAvailable,
          controlReason ?? 'finish_unavailable',
        ),
        permissions: capability(
          'permissions',
          !!live?.permissions,
          controlReason ?? 'permissions_unavailable',
        ),
      },
    };
  }
  async list(key: string, query: ListQuery) {
    const page = await this.driver(key).list(query);
    const roles = page.sessions.some((row) => row.input === 'bridge') ? this.live() : [];
    return {
      ...page,
      reason: page.reason ? describe(page.reason) : undefined,
      sessions: page.sessions.map((row) => this.row(key, row, roles)),
    };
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
