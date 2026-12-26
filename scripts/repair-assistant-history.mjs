// One proven Assistant handoff only. Run from a built checkout, offline.
// See scripts/repair-assistant-history.md. No network, worker or delivery APIs.
import { createRequire } from 'node:module';
import { join, resolve, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  mkdirSync,
  chmodSync,
  unlinkSync,
} from 'node:fs';
import { replaceFileAtomically, withSynchronousFileLock } from '../dist/atomic-file.js';
import { binderKey } from '../dist/agent-ours/state.js';
import { digest } from '../dist/assistant-chat/store.js';
import { checkPeriod, movePeriod } from '../dist/assistant-chat/restore-period.js';
import { OURS_ADDRESS } from '../dist/ours-address.js';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const member = 'supervisor/members/permanent-Assistant.json';
const gate = 'assistant-chat/repair-203.pending';
const stamp = 'assistant-chat/assistant-owner.json';
const binding = 'agents/Assistant/.personal-chat.json';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const check = (v, reason = 'unverified handoff') => {
  if (!v) throw Error(reason);
};
const hash = (data) => createHash('sha256').update(data).digest('hex');
function safe(root, name) {
  const p = resolve(root, name);
  check(p.startsWith(root + '/') && realpathSync(dirname(p)) === dirname(p));
  if (existsSync(p)) check(lstatSync(p).isFile());
  return p;
}
const read = (root, name) => JSON.parse(readFileSync(safe(root, name), 'utf8'));
const write = (p, v) =>
  replaceFileAtomically(p, JSON.stringify(v) + '\n', 0o600, {}, { durable: true });
function files(root, dir) {
  const p = join(root, dir);
  if (!existsSync(p)) return [];
  check(realpathSync(p) === p);
  return readdirSync(p).sort();
}
function workspace(root) {
  const db = new DatabaseSync(safe(root, 'web/workspace-devices.db'), { readOnly: true });
  try {
    const id = db.prepare("SELECT value FROM metadata WHERE key='workspaceId'").get()?.value;
    check(typeof id === 'string' && id.length);
    return id;
  } finally {
    db.close();
  }
}
function period(root, daemon) {
  const entry = read(root, member);
  const inc = entry.incarnation;
  check(
    entry.kind === 'permanent' && entry.name === 'Assistant' && !entry.retiring && uuid.test(inc),
  );
  const proofPath = 'assistant-chat/agents/' + inc + '.json';
  const proof = read(root, proofPath),
    owner = read(root, stamp),
    config = read(root, binding);
  const { cid, scope, instance } = proof;
  check(
    proof.roleId === 'Assistant' &&
      proof.version === 1 &&
      proof.incarnation === inc &&
      OURS_ADDRESS.test(cid) &&
      cid.startsWith('Assistant@') &&
      uuid.test(instance) &&
      scope?.startsWith('ap_') &&
      uuid.test(scope.slice(3)) &&
      owner.owner === inc + ':' + instance &&
      owner.scope === scope &&
      config.scope === scope &&
      config.cid === cid &&
      Number.isSafeInteger(config.since),
  );
  const vault = 'private-ours/' + binderKey(daemon, 'Assistant');
  const pin = read(root, vault + '/identity-pin.json');
  const identity = read(root, vault + '/instance.json');
  const state = read(root, vault + '/state.json');
  check(
    identity.role === 'Assistant' &&
      identity.temporary === false &&
      identity.instance === instance &&
      pin.daemon === daemon &&
      pin.cid === cid &&
      pin.name === 'Assistant' &&
      state.version === 1 &&
      state.name === 'Assistant' &&
      state.lifetime === 'permanent' &&
      !state.room &&
      !state.admissionIntent &&
      state.instance === instance &&
      state.daemon === daemon &&
      state.cid === cid &&
      state.action &&
      state.generation === proof.generation &&
      state.generation > 0,
  );
  const retired = files(root, vault).filter((x) => x.startsWith('retired-'));
  return { inc, cid, proof, owner, config, proofPath, instance, scope, vault, state, retired };
}
function verify(root, before, daemon, offline) {
  const a = period(before, daemon),
    b = period(root, daemon);
  check(a.inc === b.inc && a.cid === b.cid && a.instance !== b.instance && a.scope !== b.scope);
  const ws = workspace(before);
  check(ws === workspace(root));
  check(a.state.phase === 'SERVING' && ['SERVING', 'RELEASED'].includes(b.state.phase));
  if (offline) check(b.state.phase === 'RELEASED', 'offline handoff required');
  check(!a.config.archives?.length && b.config.archives?.length === 1);
  const archived = b.config.archives[0];
  check(
    archived.cid === a.cid &&
      archived.scope === a.scope &&
      archived.since === a.config.since &&
      b.config.since >= a.config.since,
  );
  const extra = 'retired-' + a.instance;
  check(!a.retired.includes(extra) && digest([...a.retired, extra].sort()) === digest(b.retired));
  const retired = read(root, b.vault + '/' + extra + '/state.json');
  const former = read(root, b.vault + '/' + extra + '/instance.json');
  check(
    former.role === 'Assistant' && former.instance === a.instance && former.temporary === false,
  );
  check(
    retired.phase === 'RELEASED' &&
      !retired.room &&
      !retired.admissionIntent &&
      ['version', 'instance', 'cid', 'daemon', 'name', 'lifetime', 'action', 'generation'].every(
        (k) => retired[k] === a.state[k],
      ),
  );
  const pair = digest([
    ws,
    daemon,
    a.cid,
    a.inc,
    a.instance,
    b.instance,
    a.scope,
    b.scope,
    a.state.action,
    b.state.action,
    a.config.since,
    b.config.since,
  ]);
  return { pair, a, b, ws };
}

function prepare(root, db, { a, b, ws }) {
  const plan = [];
  function stage(step, name, value) {
    const p = safe(root, name);
    const previous = existsSync(p) ? readFileSync(p, 'utf8') : null;
    plan.push({ step, name, previous, value });
  }
  const intents = (s) => 'assistant-chat/intents/' + digest(['personal', ws, s, b.cid]) + '.json';
  if (existsSync(join(root, intents(b.scope)))) {
    const old = existsSync(join(root, intents(a.scope)))
      ? read(root, intents(a.scope))
      : { requests: {}, answers: {}, edits: {} };
    const recent = read(root, intents(b.scope));
    const groups = ['requests', 'answers', 'edits', 'followups'];
    const reserved = new Set(groups.flatMap((k) => Object.keys(old[k] ?? {})));
    for (const [key, items] of Object.entries(recent)) {
      check(
        groups.includes(key) && items && !Array.isArray(items) && typeof items === 'object',
        'unexpected intent structure',
      );
      for (const id of Object.keys(items)) {
        check(
          !reserved.has(id) &&
            /^ap1_[a-f0-9]{32}$/.test(id) &&
            db
              .prepare("SELECT 1 FROM entries WHERE scope=? AND id=? AND side='owner'")
              .get(b.scope, id),
          'intent collision',
        );
      }
      old[key] = { ...old[key], ...items };
    }
    stage('intent', intents(a.scope), old);
  }
  const author = 'statuses/' + b.cid;
  const cards = new Map(
    db
      .prepare('SELECT statusId,id,seq FROM entries WHERE scope=? AND statusId IS NOT NULL')
      .all(b.scope)
      .map((x) => [x.statusId, x]),
  );
  for (const file of files(root, author).filter((x) => x.endsWith('.json'))) {
    const path = author + '/' + file,
      record = read(root, path);
    if (record.personal?.scope !== b.scope) continue;
    const row = cards.get(record.status_id);
    check(
      record.author?.identity_cid === b.cid &&
        row &&
        record.personal.id === row.id &&
        record.personal.seq === row.seq,
      'card mismatch',
    );
    cards.delete(record.status_id);
    record.personal.scope = a.scope;
    stage('card', path, record);
  }
  check(!cards.size, 'missing status');
  for (const f of db
    .prepare('SELECT id,sha256,size FROM files WHERE scope=? AND ready=1 AND removed=0')
    .all(b.scope)) {
    check(uuid.test(f.id));
    const bytes = readFileSync(safe(root, 'assistant-chat/files/' + f.id));
    check(bytes.length === f.size && hash(bytes) === f.sha256, 'attachment mismatch');
  }
  stage('binding', binding, { ...a.config, restoredFrom: b.scope });
  stage('owner', stamp, { ...b.owner, scope: a.scope });
  stage('proof', b.proofPath, { ...b.proof, scope: a.scope });
  return plan;
}

function discover(root) {
  const match = [];
  for (const key of files(root, 'private-ours').filter((k) => /^[a-f0-9]{64}$/.test(k))) {
    const p = 'private-ours/' + key + '/identity-pin.json';
    if (!existsSync(join(root, p))) continue;
    const pin = read(root, p);
    if (pin.name === 'Assistant' && key === binderKey(pin.daemon, pin.name)) match.push(pin.daemon);
  }
  check(match.length === 1 && uuid.test(match[0]));
  return match[0];
}
function inspect(db, t) {
  const { a, b } = t;
  const counts = (s) =>
    Number(db.prepare('SELECT count(*) AS n FROM entries WHERE scope=?').get(s).n);
  return { pair: t.pair, original: counts(a.scope), recent: counts(b.scope) };
}
function recover(root, db, receipt, fault) {
  const { pair, manifest, signature } = receipt;
  check(
    manifest === 'assistant-chat/repair-203/' + pair + '/' + manifest.split('/').at(-1) &&
      /^[a-f0-9-]+\.json$/.test(manifest.split('/').at(-1)),
  );
  const plan = read(root, manifest);
  check(digest(plan) === signature && plan.pair === pair, 'invalid staged files');
  const current = read(root, member);
  check(current.incarnation === plan.inc && current.kind === 'permanent' && !current.retiring);
  const state = read(root, plan.vault + '/state.json');
  check(state.instance === plan.instance && state.phase === 'RELEASED', 'offline handoff required');
  for (const op of plan.ops) {
    const path = safe(root, op.name);
    const value = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (value === JSON.stringify(op.value) + '\n') continue;
    check(value === op.previous, 'external state changed');
    write(path, op.value);
    fault(op.step);
  }
  db.prepare('UPDATE repair_203 SET done=1 WHERE pair=?').run(pair);
  unlinkSync(safe(root, gate));
  fault('done');
  return { status: 'complete' };
}
function apply(root, before, daemon, pair, fault) {
  check(
    !existsSync(join(root, 'web/control.sock')) &&
      !existsSync(join(root, 'agents/Assistant/.control.sock')),
    'offline handoff required',
  );
  const db = new DatabaseSync(safe(root, 'assistant-chat/chat.db'));
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='repair_203'").get()) {
      const row = db.prepare('SELECT * FROM repair_203').get();
      check(row?.pair === pair, 'repair pair mismatch');
      if (row.done) {
        if (existsSync(join(root, gate))) {
          check(read(root, gate).pair === pair);
          unlinkSync(safe(root, gate));
        }
        return { status: 'complete' };
      }
      check(read(root, gate).pair === pair);
      return recover(root, db, row, fault);
    }
    const t = verify(root, before, daemon, true);
    check(t.pair === pair, 'repair pair mismatch');
    if (existsSync(join(root, gate))) check(read(root, gate).pair === pair);
    const folder = 'assistant-chat/repair-203/' + pair;
    mkdirSync(join(root, folder), { mode: 0o700, recursive: true });
    const id = randomUUID();
    const backup = safe(root, folder + '/' + id + '.db');
    const baseline = db.prepare('PRAGMA data_version').get().data_version;
    db.prepare('VACUUM INTO ?').run(backup);
    chmodSync(backup, 0o600);
    const copy = new DatabaseSync(backup, { readOnly: true });
    try {
      check(copy.prepare('PRAGMA integrity_check').get().integrity_check === 'ok');
      check(!copy.prepare('PRAGMA foreign_key_check').get());
    } finally {
      copy.close();
    }
    db.exec('BEGIN IMMEDIATE');
    check(
      db.prepare('PRAGMA data_version').get().data_version === baseline,
      'external state changed',
    );
    check(verify(root, before, daemon, true).pair === pair);
    const { a, b } = t;
    const manifest = folder + '/' + id + '.json';
    const plan = {
      pair,
      inc: b.inc,
      vault: b.vault,
      instance: b.instance,
      ops: prepare(root, db, t),
    };
    const signature = digest(plan);
    write(safe(root, manifest), plan);
    fault('prepared');
    const counts = inspect(db, t);
    movePeriod(db, b.scope, a.scope);
    const after = inspect(db, t);
    check(!after.recent && after.original === counts.original + counts.recent);
    db.exec(
      'CREATE TABLE repair_203(pair TEXT PRIMARY KEY,manifest TEXT,signature TEXT,done INTEGER)',
    );
    db.prepare('INSERT INTO repair_203 VALUES(?,?,?,0)').run(pair, manifest, signature);
    write(safe(root, gate), { pair });
    fault('before-commit');
    db.exec('COMMIT');
    fault('commit');
    return recover(root, db, { pair, manifest, signature }, fault);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}

export function repair({ root, before, pair, fault = () => {} }) {
  check(root === realpathSync(root) && before === realpathSync(before) && root !== before);
  const daemon = discover(before);
  const path = safe(root, 'assistant-chat/chat.db');
  check(existsSync(path));
  if (!pair) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('BEGIN');
      const t = verify(root, before, daemon, false);
      checkPeriod(db, t.b.scope, t.a.scope);
      prepare(root, db, t);
      return { status: 'preview', ...inspect(db, t) };
    } finally {
      db.close();
    }
  }
  check(/^[0-9a-f]{64}$/.test(pair));
  const inc = read(before, member).incarnation;
  check(uuid.test(inc));
  return withSynchronousFileLock(join(root, 'assistant-chat/agents/' + inc + '.json.lock'), () =>
    withSynchronousFileLock(join(root, binding + '.lock'), () =>
      apply(root, before, daemon, pair, fault),
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [mode, root, before, pair] = process.argv.slice(2);
  try {
    check((mode === '--dry-run' && !pair) || (mode === '--offline' && pair), 'bad arguments');
    console.log(JSON.stringify(repair({ root, before, pair })));
  } catch (error) {
    const reason = [
      'offline handoff required',
      'request collision',
      'intent collision',
      'active delivery lease',
      'external state changed',
      'attachment mismatch',
      'missing status',
      'card mismatch',
      'repair pair mismatch',
    ];
    console.error(
      reason.includes(error.message)
        ? error.message
        : 'Cannot verify repair inputs or complete operation. Keep services stopped and inspect the protected state.',
    );
    process.exitCode = 1;
  }
}
