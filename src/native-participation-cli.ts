import {createHash} from 'node:crypto';
import {NativeClaudeConversation,type ClaudePulse} from './application/native-claude-conversation.js';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Command, InvalidArgumentError } from 'commander';
import { inspectCodexThread, listLoadedCodexThreads, readCodexIdentity, validateCodexSocket, verifyCodexBinding, wakeCodexThread } from './native-codex-wake.js';
import { NativeParticipation, nativeHostProfile, nativeParticipationRoot, parseCurrentIdentity, wakePrompt, type NativeHarness, type NativeToolRead } from './native-participation.js';

function harness(value: string): NativeHarness {
  if (value === 'claude' || value === 'codex') return value;
  throw new InvalidArgumentError('Choose claude or codex.');
}

function nativeId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new InvalidArgumentError('Expected a native session UUID.');
  }
  return value;
}

async function hookInput(): Promise<{ session: string; event: string;title?:string;cwd?:string }> {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 128 * 1024) throw new Error('Native hook payload exceeded 128 KiB.');
  }
  const value = JSON.parse(input) as { session_id?: unknown; hook_event_name?: unknown;session_title?:unknown;cwd?:unknown };
  if (typeof value.hook_event_name !== 'string') throw new Error('Expected a native hook event.');
  return { session: nativeId(value.session_id), event: value.hook_event_name,...(typeof value.session_title==='string'?{title:value.session_title}:{}),...(typeof value.cwd==='string'?{cwd:value.cwd}:{}) };
}

export function claudeNativeHooks(executable: string, entry: string) {
  function hook(asyncRewake = false) {
    return { type: 'command', command: executable, args: [entry, 'participation', 'hook'],
      ...(asyncRewake ? { asyncRewake, timeout: 86_400 } : { timeout: 30 }) };
  }
  return { hooks: {
    SessionStart: [{ hooks: [hook(true)] }],
    Stop: [{ hooks: [hook(true)] }],
    SessionEnd: [{ hooks: [hook()] }],
    UserPromptSubmit: [{ hooks: [hook()] }],
  } };
}

async function serveCodex(store: NativeParticipation): Promise<void> {
  const grant = store.authorization();
  if (!grant?.codexSocket) throw new Error('Enable participation with --codex first.');
  const socket = grant.codexSocket;
  const workers = new Map<string, {task:Promise<void>;controller:AbortController}>();
  // A thread whose watcher ended (refused, failed or left) is not restarted
  // automatically while it stays loaded; it is rediscovered only after Codex
  // unloads and loads it again.
  const settled = new Set<string>();
  let failure: Error | undefined;
  while (store.authorization()?.grant === grant.grant) {
    let ids: string[];
    try {
      ids = await listLoadedCodexThreads(socket,(id,metadata)=>store.setMetadata('codex',id,metadata));
    } catch (error) {
      failure = new Error(`The Codex App Server at ${socket} could not list its loaded threads: ${(error as Error).message}. `
        + 'Start Codex with its App Server, then run `ours-fleet participation serve-codex` again.');
      break;
    }
    for (const [id,worker] of workers) if(!ids.includes(id))worker.controller.abort();
    for (const id of settled) if (!ids.includes(id)) { settled.delete(id); store.clearRefusal('codex', id); }
    for (const id of ids) {
      if (workers.has(id) || settled.has(id)) continue;
      const controller=new AbortController();
      const task = watch(store, 'codex', nativeId(id),controller.signal)
        .catch((error: unknown) => {console.error(`Codex participant ${id}:`, (error as Error).message);})
        .finally(() => {workers.delete(id);settled.add(id);});
      workers.set(id, {task,controller});
    }
    await sleep(1000);
  }
  for(const worker of workers.values())worker.controller.abort();
  await Promise.all([...workers.values()].map(worker=>worker.task));
  if (failure) throw failure;
}

/**
 * Claude joins through the ours-fleet-native plugin, which reads the session's own identity with
 * current_identity over the session's live MCP connection. The hook only waits for that join.
 */
async function claudeJoined(store: NativeParticipation, session: string, grant: string, signal?: AbortSignal): Promise<boolean> {
  for (let waited = 0; !signal?.aborted && store.authorization()?.grant === grant; waited++) {
    if (store.joined('claude', session)) return true;
    const refusal = store.takeRefusal('claude', session);
    if (refusal) { console.error(refusal); process.exitCode = 1; return false; }
    if (store.refused('claude', session)) return false;
    if (waited === 60) {
      console.error(`Native participation: Claude session ${session} has not joined. Its identity is read by the ours-fleet-native plugin; `
        + 'install it with `claude plugin install ours-fleet-native --marketplace <ours-fleet package>/contrib --scope user`, then restart or resume this session.');
      process.exitCode = 1;
      return false;
    }
    await sleep(1000);
  }
  return false;
}

async function watch(store: NativeParticipation, host: NativeHarness, session: string, signal?:AbortSignal): Promise<void> {
  const grant = store.authorization();
  if (!grant) return;
  await store.watch(host, session, async () => {
    const socket = grant.codexSocket;
    let binding: { cid: string; name: string } | undefined;
    if (host === 'codex') {
      if (!socket || await inspectCodexThread(socket, session) === 'absent') return;
      // The thread's own live Ours integration reports its identity; Fleet never opens the attachment.
      const { text, error } = await readCodexIdentity(socket, session);
      const observed = parseCurrentIdentity(text);
      if (!await store.start(host, session, observed, observed ? undefined : error ?? text)) return;
      binding = observed;
    } else if (!await claudeJoined(store, session, grant.grant, signal)) return;
    while (!signal?.aborted && store.authorization()?.grant === grant.grant) {
      try {
        // The thread was unloaded: the conversation ended, so Fleet leaves it.
        if (host === 'codex' && socket && await inspectCodexThread(socket, session) === 'absent') break;
        const result = await store.poll(host, session,
          host === 'codex' && socket ? async wakeId => {
            if (!binding || !await verifyCodexBinding(socket, session, binding.cid, binding.name))
              throw new Error('The target Codex runtime no longer has the authorized Ours identity.');
            return wakeCodexThread(socket, session, wakeId);
          } : async () => true, signal);
        if (result === 'end') return;
        if (result === 'wake' && host === 'claude') {
          console.error(wakePrompt);
          process.exitCode = 2;
          return;
        }
      } catch (error) {
        if(signal?.aborted)break;
        // The first failure is terminal for this watcher: no retry, and Fleet leaves the session.
        store.recordRefusal(host, session, `Native participation stopped for ${host} session ${session}: ${(error as Error).message}. `
          + 'Fleet left this session and does not retry; resolve the cause, then '
          + (host === 'claude' ? 'restart or resume this Claude session to rejoin.' : 'reload the Codex thread to rejoin.'));
        console.error(store.takeRefusal(host, session));
        if (host === 'claude') process.exitCode = 1;
        break;
      }
      await sleep(1000);
    }
    await store.leave(host, session, false, grant.grant);
  });
}

export function registerNativeParticipationCommands(program: Command): void {
  const participation = program.command('participation')
    .description('Experiment for ordinary terminal sessions that join Fleet voluntarily');
  const store = async () => new NativeParticipation(await nativeHostProfile());
  participation.command('enable')
    .description('Authorize automatic registration and peer-triggered wake under one Human')
    .requiredOption('--human-cid <cid>', 'Human root CID from this Ours MCP profile')
    .requiredOption('--authorize-registration-and-wake', 'explicitly grant both capabilities')
    .option('--codex', 'discover sessions on the standard local Codex App Server')
    .option('--codex-socket <absolute-path>', 'private socket of the App Server serving the Codex terminal')
    .action(async ({ humanCid, codex, codexSocket }: { humanCid: string; codex?: boolean; codexSocket?: string }) => {
      if (codex && codexSocket) throw new Error('Choose --codex or --codex-socket, not both.');
      if (codex) codexSocket = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'),
        'app-server-control', 'app-server-control.sock');
      if (codexSocket) validateCodexSocket(codexSocket);
      await (await store()).authorize(humanCid, codexSocket);
    });
  participation.command('disable').description('Revoke the local grant and withdraw its sessions')
    .action(async () => (await store()).disable());
  participation.command('ls').description('List currently connected native participants')
    .option('--json', 'output JSON')
    .action(async ({ json }: { json?: boolean }) => {
      const rows = (await store()).list();
      if (json) console.log(JSON.stringify(rows));
      else if (rows.length === 0) console.log('No connected native participants.');
      else for (const row of rows) console.log(`${row.name}\t${row.harness}\t${row.cid}`);
    });
  participation.command('leave').description('Withdraw one session while keeping its native conversation open')
    .argument('<harness>', 'claude or codex', harness)
    .argument('<session-id>', 'native session UUID', nativeId)
    .action(async (host: NativeHarness, session: string) => (await store()).leave(host, session));
  participation.command('hooks').description('Print Claude Code user-scope hook configuration')
    .argument('<harness>', 'claude', harness)
    .action((host: NativeHarness) => {
      if (host !== 'claude') throw new Error('Codex discovery uses participation serve-codex.');
      console.log(JSON.stringify(claudeNativeHooks(process.execPath, realpathSync(resolve(process.argv[1]))), null, 2));
    });
  participation.command('hook', { hidden: true })
    .action(async () => {
      const { event, session, title, cwd } = await hookInput();
      const registry = await store();
      if(event!=='SessionEnd')registry.setMetadata('claude',session,{title,cwd});
      if (event === 'SessionEnd') await registry.leave('claude', session, false);
      else if (event === 'SessionStart' || event === 'Stop') await watch(registry, 'claude', session);
    });
  participation.command('claude-bridge',{hidden:true}).argument('<session-id>','native session UUID',nativeId).action(async(session:string)=>{
    let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>1024*1024)throw Error('Claude bridge payload too large');}
    const registry=await store(),grant=registry.authorization();
    const state=JSON.parse(input) as ClaudePulse&{identity?:{text?:string;error?:string};reads?:Array<{id:string;value:NativeToolRead}>};
    if(grant&&!registry.joined('claude',session)&&!registry.refused('claude',session)){
      // Join with the identity the plugin read through this session's own MCP connection (current_identity).
      if(!state.identity){console.log(JSON.stringify({identity:'required'}));return;}
      const observed=parseCurrentIdentity(state.identity.text);
      await registry.start('claude',session,observed,observed?undefined:state.identity.error??state.identity.text);
    }
    const row=registry.list().find(r=>r.harness==='claude'&&registry.participant(r.name)?.nativeId===session);
    if(!row||!grant){console.log('{}');return;}
    // An answer to an on-demand App read (peer contacts/history) is a side call, not a pulse.
    if(Array.isArray(state.reads)){for(const answer of state.reads)await registry.answerRead(session,answer.id,answer.value);console.log('{}');return;}
    if(typeof state.transcriptPath!=='string'||!['idle','busy','waiting'].includes(state.status)||typeof state.correlations!=='object'||!Array.isArray(state.finished))throw Error('Invalid Claude bridge state');
    const key=`${grant.rootCid}:${row.cid}:${grant.grant}`;
    const guard=()=>{if(registry.authorization()?.grant!==grant.grant||!registry.list().some(r=>r.cid===row.cid))throw Error('Native participation withdrawn');};
    const bridge=new NativeClaudeConversation(join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex'),'bridge'),session,guard);
    const reply=await bridge.pulse(state);
    // The normal pulse runs first; at most one waiting read is claimed (once) and handed over with it.
    // The pulse was awaited: re-check consent right at the one-time handoff.
    let granted=true;try{guard();}catch{granted=false;}
    const read=granted&&(state as {canRead?:unknown}).canRead===true?registry.claimRead(session):undefined;
    console.log(JSON.stringify(read?{...reply,read}:reply));
  });
  participation.command('serve-codex')
    .description('Discover native conversations on the authorized local Codex App Server and wake them on mail')
    .action(async () => serveCodex(await store()));
}
