import { readdir, readlink, stat, readFile, open } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { constants } from 'node:fs';
import { withCodex } from './native-codex-wake.js';
import { defaultCodexHome, defaultCodexSocket } from './native-codex-daemon.js';
import { isNativeHidden } from './session-hidden.js';
import type { NativeParticipation } from './native-participation.js';

// Linux Desktop embeds a separate stdio server. An open rollout is evidence of
// presence only. Never resume the thread, claim a participant or route input to it.
export async function desktopFiles(home: string, proc = '/proc') {
  const files = new Map<string,string>();
  for (const pid of await readdir(proc).catch(() => [] as string[])) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = join(proc,pid);
    try {
      if ((await readFile(join(dir,'comm'),'utf8')).trim() !== 'codex' ||
          (await stat(dir)).uid !== process.getuid?.()) continue;
      const exe = await readlink(join(dir,'exe'));
      if (!/\/(chatgpt|codex)\/resources\/codex$/i.test(exe)) continue;
      const args = (await readFile(join(dir,'cmdline'),'utf8')).split('\0');
      if (!args.includes('app-server') || args.includes('--listen')) continue;
      for (const fd of await readdir(join(dir,'fd'))) {
        const path = await readlink(join(dir,'fd',fd)).catch(() => '');
        const match = /^(?:\d{4}\/\d\d\/\d\d\/)rollout-[\dT:-]+-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/.exec(relative(join(home,'sessions'),path));
        if (!match) continue;
        // A transient history preview also opens the rollout, but only for reading.
        const flags = /^flags:\s+([0-7]+)/m.exec(await readFile(join(dir,'fdinfo',fd),'utf8').catch(()=>''));
        if (flags && (parseInt(flags[1],8) & 3) !== 0) files.set(match[1],path);
      }
    } catch { /* process exited or is not accessible */ }
  }
  return files;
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
