import { createRequire } from 'node:module';
import type { DatabaseSync as SQLiteDatabase } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { FleetError } from '../application/errors.js';
const opaque = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
/** Only failure of the paired device check may end the App's saved link. */
export class WorkspaceDeviceAuthError extends FleetError {
  constructor(message = 'this device is not linked, or its link was removed') { super('unauthorized', message); }
}
/** A link code is for typing or scanning now, not for keeping. */
export const PAIRING_CODE_TTL = 5 * 60_000;
const DEVICE_LIMIT = 128, PENDING_CODE_LIMIT = 32, LAST_USED_STEP = 60_000;
/** The raw 32-byte public key a device proves when it opens its channel. */
const PUBLIC_KEY = /^[\w-]{43}$/;
/** A linked device. It has no expiry: only removal ends it, however long it stays unused. */
export interface WorkspaceDevice { id: string; label: string; createdAt: number; lastUsedAt: number; revokedAt: number | null }
/**
 * The devices that may open this workspace, by public key, and the codes that add one. Nothing here
 * is a credential a device presents: the channel proves its key, so there is nothing to renew, to
 * expire or to steal from this file.
 */
export class WorkspaceDeviceStore {
  private readonly db: SQLiteDatabase;
  readonly workspaceId: string;
  constructor(dir = join(stateRoot(), 'web'), private readonly now: () => number = Date.now) {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const path=join(dir,'workspace-devices.db'); this.db=new DatabaseSync(path);
    // Links of earlier versions stay in their own tables, unread: they give no access here, and the
    // version that made them still finds them.
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paired_devices(id TEXT PRIMARY KEY,publicKey TEXT NOT NULL UNIQUE,label TEXT NOT NULL,createdAt INTEGER NOT NULL,lastUsedAt INTEGER NOT NULL,revokedAt INTEGER,issuer TEXT);
      CREATE TABLE IF NOT EXISTS pairing_codes(hash TEXT PRIMARY KEY,expiresAt INTEGER NOT NULL,issuer TEXT);`);
    this.workspaceId=this.metadata('workspaceId',opaque());
  }
  private metadata(key: string, initial: string): string {
    this.db.prepare('INSERT OR IGNORE INTO metadata VALUES(?,?)').run(key,initial);
    return String(this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)!.value);
  }
  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result=run(); this.db.exec('COMMIT'); return result; }
    catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  /**
   * This computer's own private key, made once. It lives and dies with the devices that trust it:
   * a lost file ends every link, and each device is then linked again with a new code.
   */
  hostKey(create: () => string): string {
    const kept=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('hostKey');
    return kept ? String(kept.value) : this.metadata('hostKey',create());
  }
  mint(issuer: string | null = null): { enrollment: string; workspaceId: string; expiresAt: number } {
    const now=this.now(), enrollment=opaque(), expiresAt=now+PAIRING_CODE_TTL;
    return this.transaction(() => {
      if(issuer!==null && !this.valid(issuer)) throw new WorkspaceDeviceAuthError();
      this.db.prepare('DELETE FROM pairing_codes WHERE expiresAt<=?').run(now);
      const count=Number(this.db.prepare('SELECT count(*) AS n FROM pairing_codes').get()!.n);
      if(count>=PENDING_CODE_LIMIT) throw new FleetError('rate_limited','too many pending device links');
      this.db.prepare('INSERT INTO pairing_codes VALUES(?,?,?)').run(hash(enrollment),expiresAt,issuer);
      return {enrollment,workspaceId:this.workspaceId,expiresAt};
    });
  }
  /**
   * Link the device that proved this key. A device whose answer was lost asks again: its key is
   * already linked, so it gets the same device and spends nothing. A removed key stays removed.
   */
  pair(publicKey: string, input: { enrollment: unknown; workspaceId: unknown; label: unknown }): WorkspaceDevice {
    if(!PUBLIC_KEY.test(publicKey)) throw new FleetError('invalid_request','device key is not valid');
    if(input.workspaceId!==this.workspaceId || typeof input.enrollment!=='string' || !PUBLIC_KEY.test(input.enrollment)) throw new FleetError('forbidden','invalid device link code');
    const label=typeof input.label==='string' ? input.label.trim() : '';
    if(!label || label.length>100 || /[\x00-\x1f\x7f]/.test(label)) throw new FleetError('invalid_request','device name must contain 1–100 printable characters');
    const now=this.now(),enrollment=hash(input.enrollment);
    return this.transaction(() => {
      const known=this.db.prepare('SELECT * FROM paired_devices WHERE publicKey=?').get(publicKey);
      if(known) {
        if(known.revokedAt!==null) throw new FleetError('forbidden','this device was removed; link it again as a new one');
        return this.device(known);
      }
      const code=this.db.prepare('DELETE FROM pairing_codes WHERE hash=? AND expiresAt>? RETURNING issuer').get(enrollment,now);
      if(!code) throw new FleetError('forbidden','device link code is expired or already used');
      const issuer=code.issuer===null ? null : String(code.issuer);
      if(Number(this.db.prepare('SELECT count(*) AS n FROM paired_devices WHERE revokedAt IS NULL').get()!.n)>=DEVICE_LIMIT) throw new FleetError('rate_limited','authorized device limit reached; remove a device you no longer use');
      const id=opaque();
      this.db.prepare('INSERT INTO paired_devices VALUES(?,?,?,?,?,NULL,?)').run(id,publicKey,label,now,now,issuer);
      return {id,label,createdAt:now,lastUsedAt:now,revokedAt:null};
    });
  }
  private device(row: Record<string, unknown>): WorkspaceDevice {
    return {id:String(row.id),label:String(row.label),createdAt:Number(row.createdAt),lastUsedAt:Number(row.lastUsedAt),revokedAt:row.revokedAt===null ? null : Number(row.revokedAt)};
  }
  /** The linked device behind a key its channel proved; undefined when there is none, or none any more. */
  identify(publicKey: string): WorkspaceDevice | undefined {
    const row=this.db.prepare('SELECT * FROM paired_devices WHERE publicKey=? AND revokedAt IS NULL').get(publicKey);
    return row && this.device(row);
  }
  /** The linked device with this id, noting its use at most once a minute. */
  use(id: string): WorkspaceDevice {
    const now=this.now(),row=this.db.prepare('SELECT * FROM paired_devices WHERE id=? AND revokedAt IS NULL').get(id);
    if(!row) throw new WorkspaceDeviceAuthError();
    if(now-Number(row.lastUsedAt)>=LAST_USED_STEP) this.db.prepare('UPDATE paired_devices SET lastUsedAt=? WHERE id=?').run(now,id);
    return this.device(row);
  }
  valid(id: string): boolean {return Boolean(this.db.prepare('SELECT 1 FROM paired_devices WHERE id=? AND revokedAt IS NULL').get(id));}
  list(): WorkspaceDevice[] {return this.db.prepare('SELECT * FROM paired_devices ORDER BY revokedAt IS NOT NULL, createdAt DESC LIMIT 256').all().map(row=>this.device(row));}
  /** Ends the device and the codes it made that nobody has used. False when it was not linked. */
  revoke(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM pairing_codes WHERE issuer=?').run(id);
      return this.db.prepare('UPDATE paired_devices SET revokedAt=? WHERE id=? AND revokedAt IS NULL').run(this.now(),id).changes>0;
    });
  }
  /** Retire every link without changing the installation's stable host ID or other data. */
  revokeAll(): void {
    this.transaction(() => { this.db.prepare('UPDATE paired_devices SET revokedAt=? WHERE revokedAt IS NULL').run(this.now()); this.db.exec('DELETE FROM pairing_codes'); });
  }
  close(): void {this.db.close();}
}
