import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  FileLockOwnerUnverifiableError, replaceFileAtomically, withFileLock, type LockDeps, type WriteDeps,
} from '../src/atomic-file.js';
import { procIncarnationProbe } from '../src/process-incarnation.js';

// dist/cli.js et al are built once by vitest's globalSetup
// (test/global-setup.ts), before any test file runs — the pretrust-child.mjs
// fixture below imports compiled modules straight out of dist/.
const DIST = resolve('dist');
const CHILD = resolve('test/fixtures/pretrust-child.mjs');

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'ours-fleet-atomic-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Run one child process; resolves with its exit code (never rejects). */
const child = (projectPath: string, env: NodeJS.ProcessEnv = {}) =>
  new Promise<number>(res => {
    const c = execFile(
      process.execPath, [CHILD, DIST, home, projectPath],
      { env: { ...process.env, ...env } }, () => {});
    c.on('exit', code => res(code ?? -1));
  });

describe('withFileLock', () => {
  it('serialises a read-modify-write that would otherwise interleave', async () => {
    const lock = join(home, 'x.lock');
    const target = join(home, 'counter');
    writeFileSync(target, '0');
    // Each task reads, yields (the interleaving window), then writes back.
    await Promise.all(Array.from({ length: 25 }, () => withFileLock(lock, async () => {
      const n = Number(readFileSync(target, 'utf8'));
      await new Promise(r => setImmediate(r));
      writeFileSync(target, String(n + 1));
    })));
    expect(readFileSync(target, 'utf8')).toBe('25');
  });

  it('releases the lock when the body throws', async () => {
    const lock = join(home, 'y.lock');
    await expect(withFileLock(lock, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(readdirSync(home)).not.toContain('y.lock');
    await expect(withFileLock(lock, () => 'second caller gets in')).resolves.toBe('second caller gets in');
  });

  it('breaks a stale lock rather than deadlocking the fleet', async () => {
    const lock = join(home, 'z.lock');
    // A crashed holder: the lock dir exists with an old timestamp.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'ts'), '0');            // epoch — long stale
    await expect(withFileLock(lock, () => 'recovered')).resolves.toBe('recovered');
  });

  it('retires a stale claim and its successor without leaving private directories', async () => {
    const lock = join(home, 'retire.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, 'ts'), '');
    writeFileSync(join(lock, 'legacy'), 'previous holder');
    await withFileLock(lock, () => {
      expect(existsSync(join(lock, 'legacy'))).toBe(false);
      expect(existsSync(join(lock, 'owner.json'))).toBe(true);
    }, {}, 10);
    expect(readdirSync(home).filter(file => file.startsWith('retire.lock.retired.'))).toEqual([]);
    expect(existsSync(lock)).toBe(false);
  });

  it('does not steal or remove a live lock after the stale interval', async () => {
    const lock = join(home, 'live.lock');
    let clock = 0;
    let release!: () => void;
    const held = withFileLock(lock, () => new Promise<void>(resolve => { release = resolve; }),
      { now: () => clock, sleep: async () => { clock += 25; } }, 50);
    await new Promise(resolve => setImmediate(resolve));
    let entered = false;
    const waiter = withFileLock(lock, () => { entered = true; },
      { now: () => clock, sleep: async () => { clock += 25; await new Promise(resolve => setImmediate(resolve)); } }, 50);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(entered).toBe(false);
    release(); await held; await waiter;
    expect(entered).toBe(true);
  });

  describe('after a reboot or PID reuse', () => {
    /** A lock left by a holder that recorded these markers, still stamped long ago. */
    const leftover = (lock: string, owner: Record<string, unknown>) => {
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'ts'), '0');
      writeFileSync(join(lock, 'owner.json'), JSON.stringify({ token: 'old-holder', ...owner }));
    };
    const probe = (boot: string, start: string): LockDeps['incarnation'] =>
      ({ bootId: () => boot, startTime: () => start });
    /** Poll a bounded number of times, then abort: the lock must still be held. */
    const bounded = (): LockDeps => {
      let clock = 0, polls = 0;
      return { now: () => 1_000_000 + clock, sleep: async () => {
        clock += 25;
        if (++polls > 12) throw new Error('still waiting');
      } };
    };

    it('reclaims a lock whose live PID belongs to a different boot', async () => {
      const lock = join(home, 'boot.lock');
      leftover(lock, { pid: 4242, boot: 'previous-boot', start: '100' });
      await expect(withFileLock(lock, () => 'entered', {
        alive: () => true, incarnation: probe('current-boot', '100'),
      })).resolves.toBe('entered');
    });

    it('reclaims a lock whose live PID was reused by a later process in the same boot', async () => {
      const lock = join(home, 'reuse.lock');
      leftover(lock, { pid: 4242, boot: 'current-boot', start: '100' });
      await expect(withFileLock(lock, () => 'entered', {
        alive: () => true, incarnation: probe('current-boot', '9000'),
      })).resolves.toBe('entered');
    });

    it('never reclaims a live holder of the same incarnation, however old its stamp', async () => {
      const lock = join(home, 'same.lock');
      leftover(lock, { pid: 4242, boot: 'current-boot', start: '100' });
      let entered = false;
      await expect(withFileLock(lock, () => { entered = true; }, {
        ...bounded(), alive: () => true, incarnation: probe('current-boot', '100'),
      }, 50)).rejects.toThrow('still waiting');
      expect(entered).toBe(false);
      expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token).toBe('old-holder');
    });

    it('fails with a diagnostic, and keeps the lock, for a live legacy holder without markers', async () => {
      const lock = join(home, 'legacy.lock');
      leftover(lock, { pid: 4242 });
      let entered = false;
      const failure = await withFileLock(lock, () => { entered = true; }, {
        ...bounded(), alive: () => true, incarnation: probe('current-boot', '9000'),
      }, 50).catch(error => error);
      expect(failure).toBeInstanceOf(FileLockOwnerUnverifiableError);
      expect(failure.message).toContain(lock);
      expect(entered).toBe(false);
      expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token).toBe('old-holder');
    });

    it('keeps waiting on a live holder where the platform has no incarnation markers', async () => {
      const lock = join(home, 'nomarkers.lock');
      leftover(lock, { pid: 4242 });
      await expect(withFileLock(lock, () => {}, {
        ...bounded(), alive: () => true, incarnation: { bootId: () => undefined, startTime: () => undefined },
      }, 50)).rejects.toThrow('still waiting');
      expect(existsSync(join(lock, 'owner.json'))).toBe(true);
    });

    it('records the holder incarnation so a later boot can prove it ended', async () => {
      const lock = join(home, 'record.lock');
      const owner = await withFileLock(lock, () => JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')),
        { incarnation: probe('current-boot', '777') });
      expect(owner).toMatchObject({ pid: process.pid, boot: 'current-boot', start: '777' });
    });

    it('does not let a late reclaimer remove the lock its successor already claimed', async () => {
      const lock = join(home, 'successor.lock');
      leftover(lock, { pid: 4242, boot: 'previous-boot', start: '100' });
      let entered = false;
      // The late reclaimer observed the dead holder; before it re-reads inside
      // the reclaim section, a faster contender removes it and claims the lock.
      const failure = await withFileLock(lock, () => { entered = true; }, {
        ...bounded(), alive: () => true, incarnation: probe('current-boot', '100'),
        beforeReclaim: () => {
          rmSync(lock, { recursive: true, force: true });
          leftover(lock, { pid: 4343, boot: 'current-boot', start: '100' });
          writeFileSync(join(lock, 'owner.json'),
            JSON.stringify({ token: 'successor', pid: 4343, boot: 'current-boot', start: '100' }));
        },
      }, 50).catch(error => error);
      expect(failure?.message).toBe('still waiting');
      expect(entered).toBe(false);
      expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token).toBe('successor');
    });

    it('never displaces a live reclaimer stalled inside the reclaim section, however long it stalls', async () => {
      const lock = join(home, 'stalled.lock');
      const boot = procIncarnationProbe.bootId(), start = procIncarnationProbe.startTime(process.pid);
      if (!boot || !start) return; // markers are Linux-only
      leftover(lock, { pid: 4242, boot: `not-${boot}`, start: '100' });
      // A live reclaimer (this process, same incarnation) holds the section.
      mkdirSync(`${lock}.reclaim`);
      const claim = join(`${lock}.reclaim`, `${process.pid}-00000000-0000-4000-8000-000000000000.json`);
      writeFileSync(claim, JSON.stringify({ pid: process.pid, choosing: false, ticket: 1, boot, start }));
      // One full reclaim-section wait, then the first ordinary poll aborts.
      const failure = await withFileLock(lock, () => {}, {
        sleep: async () => { throw new Error('still waiting'); }, alive: pid => pid !== 4242,
      }, 50).catch(error => error);
      expect(failure?.message).toBe('still waiting');
      expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token).toBe('old-holder');
      expect(existsSync(claim)).toBe(true);
    }, 30_000);

    it('serializes many processes that find the same pre-reboot lock', async () => {
      const lock = join(home, 'many.lock');
      const count = join(home, 'count');
      writeFileSync(count, '0');
      const boot = procIncarnationProbe.bootId();
      if (!boot) return; // boot ids are Linux-only; other platforms stay PID-only
      // The recorded PID is alive (this test process) but from another boot.
      leftover(lock, { pid: process.pid, boot: `not-${boot}`, start: '1' });
      const moduleUrl = pathToFileURL(resolve('dist/atomic-file.js')).href;
      const code = `import {withFileLock as lock} from ${JSON.stringify(moduleUrl)}; import fs from 'node:fs';
        for (let i = 0; i < 5; i++) await lock(${JSON.stringify(lock)}, async () => {
          const inside = ${JSON.stringify(join(home, 'inside'))};
          if (fs.existsSync(inside)) throw Error('overlap');
          fs.writeFileSync(inside, 'yes');
          const n = Number(fs.readFileSync(${JSON.stringify(count)}, 'utf8'));
          await new Promise(r => setTimeout(r, 2));
          fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
          fs.unlinkSync(inside);
        });`;
      await Promise.all(Array.from({ length: 8 }, () => new Promise<void>((done, fail) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
        let error = ''; child.stderr.on('data', chunk => { error += chunk; });
        child.on('exit', code => code === 0 ? done() : fail(new Error(error || `exit ${code}`)));
      })));
      expect(readFileSync(count, 'utf8')).toBe('40');
      expect(existsSync(lock)).toBe(false);
      expect(readdirSync(home).filter(name => name.startsWith('many.lock.retired.'))).toEqual([]);
    }, 30_000);
  });

  it('publishes only fully populated claims when preparation is stalled', async () => {
    const lock = join(home, 'publish.lock');
    let prepared!: () => void; const preparedSignal = new Promise<void>(resolve => { prepared = resolve; });
    let publish!: () => void; const publishGate = new Promise<void>(resolve => { publish = resolve; });
    const first = withFileLock(lock, () => 'first', {
      beforePublish: async () => { prepared(); await publishGate; },
    });
    await preparedSignal;
    expect(() => readFileSync(join(lock, 'owner.json'), 'utf8')).toThrow(/ENOENT/);
    let releaseSecond!: () => void;
    const second = withFileLock(lock, () => new Promise<void>(resolve => { releaseSecond = resolve; }));
    await new Promise(resolve => setImmediate(resolve));
    expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'))).toMatchObject({ pid: process.pid });
    publish(); releaseSecond(); await second;
    await expect(first).resolves.toBe('first');
  });
});

describe('replaceFileAtomically', () => {
  it('can publish a new file without replacing a competing writer', () => {
    const file=join(home,'role.yaml');
    replaceFileAtomically(file,'first',0o600,{}, {exclusive:true});
    expect(()=>replaceFileAtomically(file,'second',0o600,{}, {exclusive:true})).toThrow(/EEXIST/);
    expect(readFileSync(file,'utf8')).toBe('first');
    expect(readdirSync(home)).toEqual(['role.yaml']);
  });
  it('replaces contents and leaves no temp file behind', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'old');
    replaceFileAtomically(target, 'new');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(readdirSync(home).filter(f => f.includes('.tmp'))).toEqual([]);
  });

  it('a reader never sees a partial file: content is always one whole version', () => {
    const target = join(home, 'big.json');
    const a = JSON.stringify({ v: 'a'.repeat(200_000) });
    const b = JSON.stringify({ v: 'b'.repeat(200_000) });
    replaceFileAtomically(target, a);
    replaceFileAtomically(target, b);
    const seen = readFileSync(target, 'utf8');
    expect([a, b]).toContain(seen);
    expect(() => JSON.parse(seen)).not.toThrow();
  });

  it('finishes a write the kernel stopped short', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'old');
    let firstWrite = true;
    const shortOnce: WriteDeps = {
      writeSync(fd, buffer, offset, length) {
        if (firstWrite) { firstWrite = false; return writeSync(fd, buffer, offset, Math.floor(length / 3)); }
        return writeSync(fd, buffer, offset, length);
      },
    };

    replaceFileAtomically(target, 'a complete replacement', 0o600, shortOnce);

    expect(readFileSync(target, 'utf8')).toBe('a complete replacement');
  });

  it('keeps the previous contents when the disk fills mid-write', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'the last good version');
    const fills: WriteDeps = {
      writeSync(fd, buffer, offset, length) {
        writeSync(fd, buffer, offset, Math.floor(length / 3));
        const error = new Error('ENOSPC: no space left on device, write') as NodeJS.ErrnoException;
        error.code = 'ENOSPC';
        throw error;
      },
    };

    expect(() => replaceFileAtomically(target, 'a replacement that cannot fit', 0o600, fills)).toThrow(/ENOSPC/);

    expect(readFileSync(target, 'utf8')).toBe('the last good version');
  });

  it('does not leave its temp file behind when the write fails', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'old');
    const fails: WriteDeps = {
      writeSync() {
        const error = new Error('ENOSPC: no space left on device, write') as NodeJS.ErrnoException;
        error.code = 'ENOSPC';
        throw error;
      },
    };

    expect(() => replaceFileAtomically(target, 'new', 0o600, fails)).toThrow(/ENOSPC/);

    expect(readdirSync(home).filter(f => f.includes('.tmp'))).toEqual([]);
  });

  it('fails a write that reports no progress instead of spinning on it', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'the last good version');
    const stalls: WriteDeps = { writeSync: () => 0 };

    expect(() => replaceFileAtomically(target, 'new', 0o600, stalls)).toThrow(/no progress/);

    expect(readFileSync(target, 'utf8')).toBe('the last good version');
    expect(readdirSync(home).filter(f => f.includes('.tmp'))).toEqual([]);
  });

  it('does not publish a temp file it could not close', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'the last good version');
    const fails: WriteDeps = {
      closeSync() {
        const error = new Error('EIO: i/o error, close') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      },
    };

    expect(() => replaceFileAtomically(target, 'new', 0o600, fails)).toThrow(/close/);

    expect(readFileSync(target, 'utf8')).toBe('the last good version');
    expect(readdirSync(home).filter(f => f.includes('.tmp'))).toEqual([]);
  });

  it('reports why the write failed even when the cleanup close also fails', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'the last good version');
    const fails: WriteDeps = {
      writeSync() {
        const error = new Error('ENOSPC: no space left on device, write') as NodeJS.ErrnoException;
        error.code = 'ENOSPC';
        throw error;
      },
      closeSync() { throw new Error('EIO: i/o error, close'); },
    };

    expect(() => replaceFileAtomically(target, 'new', 0o600, fails)).toThrow(/ENOSPC/);

    expect(readFileSync(target, 'utf8')).toBe('the last good version');
    expect(readdirSync(home).filter(f => f.includes('.tmp'))).toEqual([]);
  });

  it('does not publish a temp file it could not fsync', () => {
    const target = join(home, 'f.json');
    writeFileSync(target, 'the last good version');
    const fails: WriteDeps = {
      fsyncSync() {
        const error = new Error('EIO: i/o error, fsync') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      },
    };

    expect(() => replaceFileAtomically(target, 'new', 0o600, fails)).toThrow(/EIO/);

    expect(readFileSync(target, 'utf8')).toBe('the last good version');
    expect(readdirSync(home).filter(f => f.includes('.tmp'))).toEqual([]);
  });
});

describe('concurrent pre-trust across processes', () => {
  it('ten processes trusting ten paths lose no entry and no operator state', async () => {
    const claudeJson = join(home, '.claude.json');
    // Pre-existing operator state that must survive untouched.
    writeFileSync(claudeJson, JSON.stringify({
      projects: { '/operators/own/project': { keep: 'me', hasTrustDialogAccepted: true } },
      numStartups: 42,
      oauthAccount: { emailAddress: 'operator@example.com' },
    }, null, 2));

    const paths = Array.from({ length: 10 }, (_, i) => `/work/project-${i}`);
    const codes = await Promise.all(paths.map(p => child(p)));
    expect(codes.every(c => c === 0), codes.join(',')).toBe(true);

    const doc = JSON.parse(readFileSync(claudeJson, 'utf8'));
    // Every one of the ten entries is present — none lost to an interleave.
    for (const p of paths) {
      expect(doc.projects[p], p).toBeTruthy();
      expect(doc.projects[p].hasTrustDialogAccepted, p).toBe(true);
      expect(doc.projects[p].hasCompletedProjectOnboarding, p).toBe(true);
    }
    // …and the operator's unrelated state is exactly as it was.
    expect(doc.projects['/operators/own/project']).toEqual({ keep: 'me', hasTrustDialogAccepted: true });
    expect(doc.numStartups).toBe(42);
    expect(doc.oauthAccount).toEqual({ emailAddress: 'operator@example.com' });
    expect(Object.keys(doc.projects)).toHaveLength(11);

    expect(readdirSync(home).filter(f => f.endsWith('.lock'))).toEqual([]);
  }, 60_000);

  it('a process killed before its rename leaves the last good file intact', async () => {
    const claudeJson = join(home, '.claude.json');
    const good = JSON.stringify({ projects: { '/kept': { keep: true } }, numStartups: 7 }, null, 2);
    writeFileSync(claudeJson, good);

    const code = await child('/never-applied', { PRETRUST_ABORT_BEFORE_RENAME: '1' });
    expect(code).toBe(9);                                  // it really did die mid-flight

    // Untouched, byte for byte — an interrupted write cannot replace the last
    // good file with a partial one.
    expect(readFileSync(claudeJson, 'utf8')).toBe(good);

    // And the fleet is not wedged: the abandoned lock is broken and the next
    // pre-trust succeeds.
    expect(await child('/after-the-crash')).toBe(0);
    const doc = JSON.parse(readFileSync(claudeJson, 'utf8'));
    expect(doc.projects['/after-the-crash'].hasTrustDialogAccepted).toBe(true);
    expect(doc.projects['/kept']).toEqual({ keep: true });
    expect(doc.numStartups).toBe(7);
  }, 60_000);
});
