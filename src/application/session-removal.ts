import {continueRemoval,type NativeRemovalTarget,type RemovalTarget} from './removal-journal.js';
import { randomUUID } from 'node:crypto';
import {
  hiddenSession, hideSession, listHiddenSessions, nativeSessionKey, roleSessionKey, unhideSession, type HiddenSession,
} from '../session-hidden.js';
import { FleetError } from './errors.js';
import { listAssociations, readAssociation, type AssociationReceipt, type SessionAssociation } from './session-missions.js';
import type { RoleRecord, RoleStatus } from './types.js';

// Older callers omit the expectation. New clients pin the selected native
// activation or explicitly request a managed session with null.
function checkRemovalTarget(expected: unknown, actual?: RoleRecord['nativeParticipation']) {
  if (expected === undefined) return;
  if (expected === null && !actual) return;
  if (expected !== null) {
    const target = expected as Partial<NativeRemovalTarget>;
    if (typeof expected !== 'object' || (target.harness !== 'claude' && target.harness !== 'codex') ||
        typeof target.nativeId !== 'string' || !target.nativeId.trim() ||
        (target.generation !== undefined && (typeof target.generation !== 'string' || !target.generation.trim()))) {
      throw new FleetError('invalid_request', 'Invalid removal target.');
    }
    if (actual && actual.harness === target.harness && actual.nativeId === target.nativeId &&
        actual.generation === target.generation) return;
  }
  throw new FleetError('stale_state', 'The session changed before removal. Refresh and try again.');
}

type Outcome = { state: 'succeeded' | 'failed' | 'uncertain'; reason?: string };
export interface RemovedSessionView { key: string; name: string; harness: string; removedAt: string; restorable: boolean; origin: 'ours' | 'native' }

export interface SessionRemovalDeps {
  /** The current listing (`query.list(true)`); hidden sessions are already left out of it. */
  rows(): Promise<Array<{ role: RoleRecord; status: RoleStatus }>>;
  /** Stop through the same command service, bound to the selected session. */
  finish(roleId:string,actionId:string,guard?:()=>void,native?:NativeRemovalTarget):Promise<Outcome>;
  /** A retry may only inspect the Stop journal, never submit another Finish. */
  observeFinish?(roleId:string,actionId:string,guard?:()=>void,native?:NativeRemovalTarget): Promise<Outcome>;
  /** Detach from a mission (SessionMissionService.detach); absent when rooms are not configured. */
  detach?(input: { requestId: string; roleId: string; taskId: string }, guard?: () => void): Promise<Omit<AssociationReceipt, 'hash'>>;
  /** End a live native registration if one is left, keeping the session's identity and keys. */
  forgetNative?(harness: 'claude' | 'codex', nativeId: string,expected?:NativeRemovalTarget): Promise<void>;
  /** A durable Ours session whose saved state is gone can no longer be restored. */
  managedStateExists?(roleId: string): boolean;
}

const NATIVE_ID: Record<'claude' | 'codex', RegExp> = {
  claude: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  codex: /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/,
};

/**
 * Remove a session from Ours, reversibly, whatever started it (a session started in Ours, a native Claude or Codex
 * session): Finish it if it runs (an unconfirmed Finish fails the remove, nothing changes), detach it from its mission
 * (a failed detach fails the remove), then hide it. Hiding keeps the session's Ours identity, keys, mission history and
 * saved record; it never deletes the harness transcript (Claude JSONL, Codex rollout), never calls `thread/delete` and
 * never signals a process. A hidden session is in no list and is not registered again by hooks or serve-codex until
 * Restore, which unhides it as the same identity: standalone, not running, in no mission.
 *
 * Configured agents keep their own destructive Delete (RoleRemovalService); `removeRole` answers undefined for them.
 */
export class SessionRemovalService {
  constructor(private readonly deps: SessionRemovalDeps) {}

  async removeRole(roleId: string, actionId: string = randomUUID(),guard?:()=>void, expectedNative?: unknown): Promise<{ removed: true; key: string; restorable: true } | undefined> {
    return continueRemoval(roleId,actionId,guard,
      async previous => {
        if (previous) {
          checkRemovalTarget(expectedNative, previous.origin === 'ours' ? undefined : previous);
          return previous;
        }
        const row = (await this.deps.rows()).find(item => item.role.id === roleId);
        if (!row) return undefined;
        const { role, status } = row;
        const name = role.config?.name?.trim() || role.id;
        const native = role.nativeParticipation;
        try {
          checkRemovalTarget(expectedNative, native);
        } catch (error) {
          if (!(error instanceof FleetError)) throw error;
          throw new FleetError(error.code,error.message,{details:{finish:'not_started'}});
        }
        if (native) {
          if (!native.nativeId) throw new FleetError('capability_unavailable', `${name} can't be removed from Ours yet.`,{details:{finish:'not_started'}});
          return {...native,nativeId:native.nativeId,name,roleId};
        }
        if (!role.durableSession) return undefined;
        return {origin:'ours', roleId, name, harness:role.config?.harness ?? role.configuredBackend ?? 'unknown',
          stopped:status.supervisor.liveness === 'stopped'};
      },
      async (record, observeOnly) => {
        const finish = observeOnly ? this.deps.observeFinish : this.deps.finish;
        const native = record.origin === 'ours' ? undefined : {
          harness:record.harness,nativeId:record.nativeId,cid:record.cid,...(record.generation?{generation:record.generation}:{})
        };
        this.confirmed(record.name, await finish?.call(this.deps,roleId,actionId,guard,native));
      },
      async record => {
        if (record.origin === 'ours') return this.hideManaged(record,guard);
        await this.hideNative(record.harness,record.nativeId,record.name,record.cid,record.roleId,guard,record.generation);
      },
      record => ({removed:true as const,restorable:true as const,
        key:record.origin === 'ours' ? roleSessionKey(roleId) : nativeSessionKey(record.harness,record.nativeId)}));
  }

  private async hideManaged({roleId,name,harness}:RemovalTarget,guard?:()=>void) {
    const checkStopped=async()=>{
      const current=(await this.deps.rows()).find(item=>item.role.id===roleId);
      guard?.();
      if(!current?.role.durableSession || current.role.nativeParticipation || current.status.supervisor.liveness!=='stopped')
        throw new FleetError('stale_state','The session changed before removal. Refresh and try again.');
    };
    const links=this.links({roleId});
    if(links.length)await checkStopped();
    await this.detachAll(links,name,guard);
    await checkStopped();
    hideSession({key:roleSessionKey(roleId),origin:'ours',harness,name,roleId});
  }

  /** Remove an inactive native session (no role row): the same steps, minus the Finish. */
  async removeNative(harness: 'claude' | 'codex', nativeId: string, name?: string,guard?:()=>void) {
    if (!NATIVE_ID[harness].test(nativeId)) throw new FleetError('invalid_request', `Invalid ${harness === 'claude' ? 'Claude' : 'Codex'} session id`);
    const live = (await this.deps.rows()).find(item => item.role.nativeParticipation?.harness === harness && item.role.nativeParticipation.nativeId === nativeId);
    if (live) throw new FleetError('conflict', 'This session is running. Remove it from its row so it is finished first.');
    return this.hideNative(harness, nativeId, name?.trim() || (harness === 'claude' ? 'Claude session' : 'Codex session'),undefined,undefined,guard);
  }

  list(): RemovedSessionView[] {
    return listHiddenSessions().map(record => ({ key: record.key, name: record.name, harness: record.harness,
      removedAt: record.removedAt, origin: record.origin, restorable: this.restorable(record) }));
  }

  /** Unhide as the same identity and key: standalone, not running, no mission rejoin, no automatic start. */
  restore(key: string) {
    const record = hiddenSession(key);
    if (!record) throw new FleetError('resource_not_found', 'No such removed session');
    if (!this.restorable(record)) throw new FleetError('conflict', `${record.name} can no longer be restored.`);
    unhideSession(key);
    return { restored: true as const, key, name: record.name, harness: record.harness, origin: record.origin,
      ...(record.roleId ? { roleId: record.roleId } : {}), ...(record.nativeId ? { nativeId: record.nativeId } : {}) };
  }

  private restorable(record: HiddenSession): boolean {
    // Only a record that is genuinely retired is not restorable: a durable session whose saved state is gone.
    if (record.origin === 'ours' && record.roleId && this.deps.managedStateExists) return this.deps.managedStateExists(record.roleId);
    return true;
  }

  private async hideNative(harness: 'claude' | 'codex', nativeId: string, name: string, cid?: string, roleId?: string,guard?:()=>void,generation?:string) {
    const checkInactive=async()=>{
      const rows=await this.deps.rows();
      guard?.();
      for(const {role} of rows){
        const current=role.nativeParticipation;
        const sameSession=current?.harness===harness && current.nativeId===nativeId;
        if(!sameSession && role.id!==roleId)continue;
        // The native observer can lag behind a proven end. A different or
        // unknown activation never inherits that proof.
        if(generation && sameSession && role.id===roleId && current.cid===cid && current.generation===generation)continue;
        throw new FleetError('stale_state','The session is still active or has changed. Refresh and try again.');
      }
    };
    const links=this.links({roleId,native:{harness,nativeId}});
    if(links.length)await checkInactive();
    await this.detachAll(links,name,guard);
    await checkInactive();
    const key = nativeSessionKey(harness, nativeId);
    // Hidden first, so a hook or serve-codex pass racing this removal cannot register it again.
    hideSession({ key, origin: 'native', harness, name, nativeId, ...(cid ? { cid } : {}), ...(roleId ? { roleId } : {}) });
    try { await this.deps.forgetNative?.(harness,nativeId,cid?{harness,nativeId,cid,generation}:undefined); }
    catch (error) {
      unhideSession(key);
      if(error instanceof FleetError)throw error;
      throw new FleetError('backend_failure', `Couldn't remove ${name} from Ours: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { removed: true as const, key, restorable: true as const };
  }

  private confirmed(name: string, outcome: Outcome | undefined) {
    if (outcome?.state === 'succeeded') return;
    if (outcome?.state === 'failed')
      throw new FleetError('backend_failure', `Couldn't finish ${name}${outcome.reason ? `: ${outcome.reason}` : ''}. Nothing was removed.`, { details: { finish: 'failed' } });
    throw new FleetError('backend_failure', `Couldn't confirm ${name} finished. Nothing was removed.`, { details: { finish: 'uncertain' } });
  }

  private links(of: { roleId?: string; native?: { harness: 'claude' | 'codex'; nativeId: string } }): SessionAssociation[] {
    const found = new Map<string, SessionAssociation>();
    const own = of.roleId ? readAssociation(of.roleId) : undefined;
    if (own) found.set(own.roleId, own);
    if (of.native) for (const link of listAssociations())
      if (link.native?.harness === of.native.harness && link.native.nativeId === of.native.nativeId) found.set(link.roleId, link);
    return [...found.values()];
  }

  private async detachAll(links: SessionAssociation[], name: string,guard?:()=>void) {
    for (const link of links) {
      guard?.();
      if (!this.deps.detach) throw new FleetError('capability_unavailable', `${name} is in a mission and missions are unavailable. Nothing was removed.`);
      const receipt = await this.deps.detach({ requestId: `remove-${randomUUID().replaceAll('-', '')}`.slice(0, 80), roleId: link.roleId, taskId: link.taskId }, guard);
      if (receipt.state === 'succeeded') continue;
      const code = (receipt.error?.code ?? 'backend_failure') as ConstructorParameters<typeof FleetError>[0];
      throw new FleetError(code, `Couldn't detach ${name} from its mission${receipt.error?.message ? `: ${receipt.error.message}` : ''}. Nothing was removed.`,
        { details: { requestId: receipt.requestId, ...(receipt.state === 'running' ? { settling: true, status: 'checking' } : {}) } });
    }
  }
}
