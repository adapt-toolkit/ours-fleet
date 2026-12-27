import { readdir, readlink, realpath, stat, readFile, open } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { constants } from 'node:fs';
import { withCodex } from './native-codex-wake.js';
import { defaultCodexHome, defaultCodexSocket } from './native-codex-daemon.js';
import { isNativeHidden } from './session-hidden.js';
import type { NativeParticipation } from './native-participation.js';

// Process evidence is local to the approved CLI home. Only explicitly opted-in
// Desktop discovery can expose file paths. A read-only preview is not a writer.
async function scanWriters(home: string, proc: string, desktopOnly: boolean) {
  const files = new Map<string, string>();
  const desktop = new Set<string>();
  let complete = true;
  const uncertain = new Set<string>();
  const sessions = await realpath(join(home, 'sessions')).catch(() => undefined);
  if (!sessions) return { files, desktop, complete: false, uncertain };
  const missing = (e: unknown) => ['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '');
  const pids = await readdir(proc).catch(() => { complete = false; return []; });
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = join(proc, pid);
    try {
      if ((await readFile(join(dir, 'comm'), 'utf8')).trim() !== 'codex') continue;
      const uid = process.getuid?.();
      if ((await stat(dir)).uid !== uid) {
        // A non-dumpable task may have a root-owned proc directory.
        const actual = /^Uid:\s+(\d+)/m.exec(await readFile(join(dir,'status'),'utf8'));
        if (!actual || Number(actual[1]) === uid) complete = false;
        continue;
      }
      const args = (await readFile(join(dir, 'cmdline'), 'utf8')).split('\0');
      const isDesktop = args.includes('app-server') &&
        /\/(chatgpt|codex)\/resources\/codex$/i.test(await readlink(join(dir,'exe')).catch(()=> ''));
      if (desktopOnly && !isDesktop) continue;
      // The shared App Server already reports its loaded threads on the control socket.
      if (args[1] === 'app-server') {
        const index = args.findIndex(a => a === '--listen' || a.startsWith('--listen='));
        const listen = index < 0 ? undefined : args[index] === '--listen' ? args[index+1] : args[index].slice(9);
        if (listen === 'unix://' || listen === 'unix://' + defaultCodexSocket(home)) continue;
      }
      for (const fd of await readdir(join(dir, 'fd'))) {
        const path = await readlink(join(dir, 'fd', fd)).catch(e => {
          if (!missing(e)) complete = false;
          return '';
        });
        if (!path) continue;
        const match = /^(?:\d{4}\/\d\d\/\d\d\/)?rollout-[\dT:-]+-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/.exec(relative(sessions, path));
        if (!match) continue;
        const flags = /^flags:\s+([0-7]+)/m.exec(await readFile(join(dir, 'fdinfo', fd), 'utf8').catch(() => ''));
        if (isDesktop && (!flags || (parseInt(flags[1], 8) & 3) !== 0)) desktop.add(match[1]);
        if (!flags) uncertain.add(match[1]);
        else if ((parseInt(flags[1], 8) & 3) !== 0) files.set(match[1], path);
      }
    } catch (e) { if (!missing(e)) complete = false; }
  }
  return { files, desktop, complete, uncertain };
}

export async function desktopFiles(home: string, proc = '/proc') {
  return (await scanWriters(home, proc, true)).files;
}

export type CodexOwnership = 'free' | 'elsewhere' | 'unknown';

export async function codexWriters(home: string, proc = '/proc') {
  const { files, desktop, complete, uncertain } = await scanWriters(home, proc, false);
  return {
    desktop: (id: string) => desktop.has(id),
    state(id: string): CodexOwnership {
      if (files.has(id)) return 'elsewhere';
      return complete && !uncertain.has(id) ? 'free' : 'unknown';
    },
  };
}

export async function codexOwnershipSnapshot(registry: NativeParticipation) {
  const grant = registry.authorization();
  const home = defaultCodexHome();
  if (process.platform !== 'linux' || grant?.codexHome !== home ||
      grant.codexSocket !== defaultCodexSocket(home)) return { state: (_id: string) => 'unknown' as const, desktop: (_id: string) => false };
  return codexWriters(home);
}

export async function codexOwnership(registry: NativeParticipation, id: string): Promise<CodexOwnership> {
  return (await codexOwnershipSnapshot(registry)).state(id);
}

export async function desktopOpen(registry: NativeParticipation) {
  const grant = registry.authorization();
  const home = defaultCodexHome();
  if (process.platform !== 'linux' || !grant?.codexDesktop || grant.codexHome !== home ||
      grant.codexSocket !== defaultCodexSocket(home)) return new Map<string,string>();
  return desktopFiles(home);
}

async function activity(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.()) throw Error('Invalid rollout');
    const buffer = Buffer.alloc(Math.min(info.size,65536));
    await file.read(buffer,0,buffer.length,info.size-buffer.length);
    for (const line of buffer.toString().split('\n').reverse()) {
      if (!line.includes('event_msg')) continue;
      try {
        const event = JSON.parse(line);
        if (event.type !== 'event_msg') continue;
        if (['task_complete','turn_aborted','turn_complete'].includes(event.payload.type)) return 'idle' as const;
        if (['task_started','agent_message','user_message','token_count'].includes(event.payload.type)) return 'running' as const;
      } catch { /* incomplete line */ }
    }
    return 'unknown' as const;
  } finally { await file.close(); }
}

export async function discoverDesktop(registry: NativeParticipation) {
  const grant = registry.authorization();
  const files = await desktopOpen(registry);
  if (!files.size || !grant?.codexSocket || !grant.codexDesktop) return [];
  return withCodex(grant.codexSocket, async request => {
    const rows = [];
    for (const [id,path] of files) {
      if (!registry.desktopAllowed(id) || isNativeHidden('codex',id)) continue;
      try {
        const {thread} = await request('thread/read',{threadId:id,includeTurns:false}) as {
          thread:{id:string;path:string;source:string;ephemeral?:boolean;status:{type:string};name?:string;cwd?:string;preview?:string}
        };
        if (thread.id !== id || thread.path !== path || thread.source !== 'vscode' ||
            thread.ephemeral || thread.status.type !== 'notLoaded') continue;
        rows.push({name:'desktop-'+id, nativeId:id, path, grant:grant.grant, harness:'codex' as const,
          title:(thread.name?.trim() || thread.preview?.trim() || 'Codex Desktop').slice(0,160),
          cwd:thread.cwd, lastSeen:Date.now(), activity:await activity(path), cid:'',
          inputAvailable:false, interruptAvailable:false, finishAvailable:false,
          permissions:false, permissionsObserved:false, nativeRuntime:'external' as const, nativeClient:'codex-app' as const});
      } catch { /* closing or still being initialized */ }
    }
    return rows;
  });
}
