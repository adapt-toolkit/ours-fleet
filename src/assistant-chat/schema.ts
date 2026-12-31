import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically } from '../atomic-file.js';

// Keep node:sqlite optional for hosts that have not enabled the personal conversation.
export function openDatabase(dir:string) {
 const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
 mkdirSync(dir,{recursive:true,mode:0o700});
 const path=join(dir,'chat.db'), marker=join(dir,'initialized');
 const existing=existsSync(marker);
 if(existing && !existsSync(path)) throw Error('chat history missing');
 const db=new DatabaseSync(path);
 try {
  if(!existing)chmodSync(path,0o600);
  db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
  const version=db.prepare('PRAGMA user_version').get()!.user_version;
  if(version!==3 && version!==2 && version!==1 && (existing || version!==0))throw Error('unsupported chat version');
  if(version===0){
   db.exec(`PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS counter(seq INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE IF NOT EXISTS entries(
     id TEXT PRIMARY KEY,scope TEXT NOT NULL,seq INTEGER NOT NULL UNIQUE,side TEXT NOT NULL,
     text TEXT NOT NULL,files TEXT NOT NULL,at INTEGER NOT NULL,seen INTEGER NOT NULL,
     createdCursor INTEGER,statusId TEXT UNIQUE,version TEXT,delivery TEXT,promptId TEXT, UNIQUE(scope,seq));
    CREATE INDEX IF NOT EXISTS active_delivery ON entries(scope,delivery);
    CREATE INDEX IF NOT EXISTS prompt ON entries(scope,promptId);
    CREATE INDEX IF NOT EXISTS unread ON entries(scope,seen,seq);
    CREATE TABLE IF NOT EXISTS requests(scope TEXT,side TEXT,key TEXT,digest TEXT,result TEXT,PRIMARY KEY(scope,side,key));
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY REFERENCES entries(id),scope TEXT,kind TEXT,payload TEXT,recipient TEXT,
      due INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,error TEXT);
    CREATE INDEX IF NOT EXISTS pending ON jobs(scope,kind,due);
    CREATE TABLE IF NOT EXISTS capacity(scope TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS trimmed(scope TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS changes(cursor INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT,id TEXT,at INTEGER);
    CREATE INDEX IF NOT EXISTS delta ON changes(scope,cursor);
    CREATE INDEX IF NOT EXISTS expiration ON changes(at);
    CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY,scope TEXT,side TEXT,name TEXT,mime TEXT,size INTEGER,sha256 TEXT,created INTEGER,
     ready INTEGER DEFAULT 0,removed INTEGER DEFAULT 0,ref TEXT);
    CREATE INDEX IF NOT EXISTS staged ON files(scope,ref);
    PRAGMA user_version=1; COMMIT;`);
  }
  if(version===1 || version===0)db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS shared_replies(
      scope TEXT, promptId TEXT, id TEXT REFERENCES entries(id), PRIMARY KEY(scope,promptId,id));
    PRAGMA user_version=2; COMMIT;`);
  // Keep the v2 writer contract for rolling upgrades and rollback. SQLite
  // triggers also maintain the projection for a worker still running v2.
  const projected=()=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='unread_summary'").get();
  if(version===3||!projected()){
   db.exec('BEGIN IMMEDIATE');
   // A concurrent first open can finish the migration while this connection waits.
   if(!projected()){
    db.exec(`CREATE INDEX IF NOT EXISTS delayed_push ON jobs(scope) WHERE kind='push' AND error IS NOT NULL;
     CREATE TABLE unread_summary(
      scope TEXT PRIMARY KEY, count INTEGER NOT NULL CHECK(count>=0),
      firstSeq INTEGER, revision INTEGER NOT NULL CHECK(revision>=0));
     INSERT INTO unread_summary SELECT scope,count(*),min(seq),count(*) FROM entries WHERE seen=0 GROUP BY scope;`);
    const add=`INSERT INTO unread_summary VALUES(NEW.scope,1,NEW.seq,1)
      ON CONFLICT(scope) DO UPDATE SET count=count+1,revision=revision+1,
      firstSeq=CASE WHEN firstSeq IS NULL OR firstSeq>NEW.seq THEN NEW.seq ELSE firstSeq END;`;
    const remove=`UPDATE unread_summary SET count=count-1,revision=revision+1,
      firstSeq=CASE WHEN firstSeq=OLD.seq THEN
        (SELECT seq FROM entries WHERE scope=OLD.scope AND seen=0 ORDER BY seq LIMIT 1)
        ELSE firstSeq END WHERE scope=OLD.scope;`;
    db.exec(`CREATE TRIGGER unread_add AFTER INSERT ON entries WHEN NEW.seen=0 BEGIN ${add} END;
     CREATE TRIGGER unread_delete AFTER DELETE ON entries WHEN OLD.seen=0 BEGIN ${remove} END;
     CREATE TRIGGER unread_change AFTER UPDATE OF seen ON entries WHEN NEW.seen=1 AND OLD.seen=0 BEGIN ${remove} END;
     CREATE TRIGGER unread_restore AFTER UPDATE OF seen ON entries WHEN NEW.seen=0 AND OLD.seen=1 BEGIN ${add} END;
     `);
   }
   if(version===3)db.exec('PRAGMA user_version=2');
   db.exec('COMMIT');
  }
  if(!existing)replaceFileAtomically(marker,'1',0o600,{}, {durable:true});
  return {db,path};
 } catch(error){db.close();throw error}
}
