import { canonicalAddress } from './ours-address.js';
import {ClaudeBridgeDeadlineError,NativeClaudeConversation,claimClaudeDecision,claudeDecisionLine,claudeFeedReplyPath,readClaudeDecision,unreportedClaudeDecisions,validFeedReplyReport,validPermissionReport,validReloadReport,validInterruptReport,validFinishReport,recordClaudeSessionEnd,type ClaudePulse} from './application/native-claude-conversation.js';
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, watch as watchDirectory } from 'node:fs';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexApprovalHolder, observeCodexApprovals } from './native-codex-approvals.js';
import { CodexDaemonRecovery, defaultCodexHome, defaultCodexSocket } from './native-codex-daemon.js';
import { Command, InvalidArgumentError } from 'commander';
import { inspectCodexThread, listLoadedCodexThreads, validateCodexSocket, verifyCodexBinding, wakeCodexThread } from './native-codex-wake.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createNativeFleetMcpServer } from './native-participation-mcp.js';
import { NativeParticipation, claudeNativeActivation, launchedByFleet, nativeHostProfile, wakePrompt, type NativeHarness } from './native-participation.js';
import { isNativeHidden } from './session-hidden.js';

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

async function hookInput(): Promise<{ session: string; event: string;title?:string;cwd?:string;reason?:string }> {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 128 * 1024) throw new Error('Native hook payload exceeded 128 KiB.');
  }
  const value = JSON.parse(input) as { session_id?: unknown; hook_event_name?: unknown;session_title?:unknown;cwd?:unknown;reason?:unknown };
  if (typeof value.hook_event_name !== 'string') throw new Error('Expected a native hook event.');
  return { session: nativeId(value.session_id), event: value.hook_event_name,...(typeof value.session_title==='string'?{title:value.session_title}:{}),...(typeof value.cwd==='string'?{cwd:value.cwd}:{}),...(typeof value.reason==='string'&&value.reason.length<=200?{reason:value.reason}:{}) };
}

/**
 * User-scope hooks also run inside sessions Fleet launched for managed roles. Those are managed agents, never
 * terminal sessions: nothing is registered, refreshed or withdrawn for them. The launch marker covers a session
 * whose id is not recorded yet (SessionStart can precede it); the recorded id covers a lost marker.
 */
export function managedHookSession(registry: Pick<NativeParticipation, 'managed'>, session: string,
  env: NodeJS.ProcessEnv = process.env): boolean {
  return launchedByFleet(env) || registry.managed(session);
}

/**
 * The Claude bridge's final admission boundary: claim a queued input only inside the live verification that this
 * session is still bound to the joined participant `cid` (directly after the check, before any cleanup).
 */
export function claudeHandoff(registry: Pick<NativeParticipation, 'withVerifiedSession'>, session: string, cid: string,
  deadlineAt?: number, generation?: string) {
  const handoff = (claim: () => void) => registry.withVerifiedSession('claude', session, self => {
    if (self.cid !== canonicalAddress(cid) || (generation && self.generation !== generation)) return false;
    claim(); return true;
  });
  return deadlineAt === undefined ? handoff : boundedHandoff(handoff, deadlineAt);
}

/** Verifications a bounded hand-off gave up on that are still running (they can no longer claim anything). */
let abandonedHandoffs = 0;
/** Bounded hand-offs that reached their deadline without a claim (the input stayed queued). */
let missedHandoffs = 0;
export const pendingAbandonedHandoffs = () => abandonedHandoffs;
export const missedHandoffDeadlines = () => missedHandoffs;
/** Why the last bounded hand-off ended without a claim, when it failed rather than timed out. */
let handoffFailure: string | undefined;
export const lastHandoffFailure = () => handoffFailure;

/**
 * The plugin aborts claude-bridge after a fixed budget, and a bridge killed inside pulse() leaves pulse.lock behind for
 * the next one. The live verification waits on the session lock, the daemon attach (serialized per session) and the
 * daemon, so it gets an absolute deadline: once it passes, the claim is refused synchronously and the result is
 * whether it was already made. A claim made inside the verification is always reported, even while its cleanup still
 * runs; an input that was not claimed stays queued for the next pulse.
 */
export function boundedHandoff(handoff: (claim: () => void) => Promise<boolean>, deadlineAt: number) {
  return (claim: () => void) => new Promise<boolean>(settle => {
    let open = true, claimed = false, done = false;
    const finish = (value: boolean) => { if (!done) { done = true; open = false; clearTimeout(timer); settle(value); } };
    const timer = setTimeout(() => {
      if (done) return;
      abandonedHandoffs++;
      if (!claimed) missedHandoffs++;
      finish(claimed);
    }, Math.max(0, deadlineAt - Date.now()));
    let late = false;
    handoff(() => {
      // Checked against the clock at the claim itself: a verification that completes in microtasks after the
      // deadline, or before a delayed timer runs, must not claim either.
      if (!open || Date.now() >= deadlineAt) {
        late = true;
        throw new ClaudeBridgeDeadlineError('The Claude bridge hand-off deadline passed; the input stays queued');
      }
      claim(); claimed = true;
    }).then(ok => { if (done) abandonedHandoffs--; finish(ok && claimed); },
      (error: unknown) => {
        if (done) { abandonedHandoffs--; return; }
        if (!claimed) {
          if (late) missedHandoffs++;
          else handoffFailure = String((error as Error)?.message ?? error).split('\n')[0]!.slice(0, 300);
        }
        finish(claimed);
      });
  });
}

export const CLAUDE_BRIDGE_BUDGET_MS = 7_000;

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

/**
 * launchd can only restart a job after every failed exit, so a job whose grant was revoked would be restarted forever.
 * The installer's LaunchAgent sets OURS_FLEET_LAUNCH_AGENT=1: there a missing Codex grant is a clean stop.
 */
export async function serveCodex(store: NativeParticipation, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const grant = store.authorization();
  if (!grant?.codexSocket) {
    const message = 'Enable participation with --codex first.';
    if (env.OURS_FLEET_LAUNCH_AGENT !== '1') throw new Error(message);
    console.error(message);
    return;
  }
  const recovery = new CodexDaemonRecovery({ authorization: () => store.authorization(), home: defaultCodexHome(),
    log: line => console.error(line) });
  const workers = new Map<string, {task:Promise<void>;controller:AbortController}>();
  const retryAfter = new Map<string,number>();
  let waiting: string | undefined;
  while (store.authorization()?.grant === grant.grant) {
    let ids: string[];
    try {
      ids = await listLoadedCodexThreads(grant.codexSocket,(id,metadata)=>store.setMetadata('codex',id,metadata));
      recovery.connected();
      waiting = undefined;
    } catch (error) {
      const reason = (error as Error).message;
      // A LaunchAgent logs to a plain file that nothing rotates: say why it waits once, not every 2.5 seconds.
      if (env.OURS_FLEET_LAUNCH_AGENT !== '1' || reason !== waiting) console.error('Waiting for the Codex App Server:', reason);
      waiting = reason;
      await recovery.recover(error);
      await sleep(2500);
      continue;
    }
    for (const [id,worker] of workers) if(!ids.includes(id))worker.controller.abort();
    for (const id of retryAfter.keys()) if (!ids.includes(id)) retryAfter.delete(id);
    for (const id of ids) {
      if (workers.has(id) || (retryAfter.get(id)??0)>Date.now()) continue;
      const controller=new AbortController();
      const task = watch(store, 'codex', nativeId(id),controller.signal).then(() => { retryAfter.set(id,Date.now()+30_000); })
        .catch((error: unknown) => {retryAfter.set(id,Date.now()+30_000);console.error('Codex participant:', (error as Error).message);})
        .finally(() => workers.delete(id));
      workers.set(id, {task,controller});
    }
    await sleep(1000);
  }
  for(const worker of workers.values())worker.controller.abort();
  await Promise.all([...workers.values()].map(worker=>worker.task));
}

async function watch(store: NativeParticipation, host: NativeHarness, session: string, signal?:AbortSignal): Promise<void> {
  const grant = store.authorization();
  if (!grant) return;
  const activation = host === 'claude' ? await claudeNativeActivation() : undefined;
  if (host === 'claude' && !activation) return;
  await store.watch(host, session, async () => {
    const socket = grant.codexSocket;
    if (host === 'codex' && (!socket || await inspectCodexThread(socket, session) === 'absent')) return;
    let binding: string | undefined;
    if (!await store.start(host, session, host === 'codex' && socket ? async address => {
      binding = address;
      return verifyCodexBinding(socket, session, address);
    } : undefined, activation)) return;
    const generation = store.runtimeGeneration(host, session);
    // Approval requests this Codex thread raises are held for one App decision while this worker runs.
    const approvals = new AbortController();
    const approvalDirectory = host === 'codex' ? store.conversationDirectory('codex', session) : undefined;
    const approving = host === 'codex' && socket && approvalDirectory ? (async () => {
      // One holder for the worker's life: requests survive a lost connection and are ended once, when the worker stops.
      const holder = new CodexApprovalHolder(join(approvalDirectory, 'codex-approvals'));
      try {
        while (!approvals.signal.aborted && !signal?.aborted) {
          await observeCodexApprovals(socket, session, holder, approvals.signal, line => console.error(line));
          if (!approvals.signal.aborted) await sleep(2000);
        }
      } finally { holder.end(); }
    })() : undefined;
    signal?.addEventListener('abort', () => approvals.abort(), { once: true });
    let unreachable = 0;
    while (!signal?.aborted && store.authorization()?.grant === grant.grant) {
      try {
        if (host === 'codex' && socket && await inspectCodexThread(socket, session) === 'absent') {
          if (++unreachable >= 3) break;
          await sleep(1000);
          continue;
        }
        const result = await store.poll(host, session,
          host === 'codex' && socket ? async wakeId => {
            if (!binding || !await verifyCodexBinding(socket, session, binding))
              throw new Error('The target Codex runtime no longer has the authorized Ours identity.');
            return wakeCodexThread(socket, session, wakeId);
          } : async () => true, signal, activation, generation);
        unreachable = 0;
        if (result === 'end') return;
        if (result === 'wake' && host === 'claude') {
          console.error(wakePrompt);
          process.exitCode = 2;
          return;
        }
      } catch (error) {
        if(signal?.aborted)break;
        if (++unreachable >= 3) {
          console.error('Native participation watcher stopped:', (error as Error).message);
          break;
        }
      }
      await sleep(1000);
    }
    approvals.abort();
    await approving;
    await store.leave(host, session, false, grant.grant, activation, generation);
  });
}

export function registerNativeParticipationCommands(program: Command,
  store = async () => new NativeParticipation(await nativeHostProfile())): void {
  const participation = program.command('participation')
    .description('Let ordinary Claude Code and Codex terminal sessions join Fleet voluntarily');
  participation.command('enable')
    .description('Authorize automatic registration and peer-triggered wake')
    .requiredOption('--authorize-registration-and-wake', 'explicitly grant both capabilities')
    .option('--codex', 'discover sessions on the standard local Codex App Server')
    .option('--codex-desktop', 'also show open Linux Codex Desktop chats read-only (requires --codex)')
    .option('--codex-socket <absolute-path>', 'private socket of the App Server serving the Codex terminal')
    .action(async ({ codex, codexSocket, codexDesktop }: { codexDesktop?: boolean; codex?: boolean; codexSocket?: string }) => {
      if (codexDesktop && !codex) throw Error('--codex-desktop requires --codex');
      if (codex && codexSocket) throw new Error('Choose --codex or --codex-socket, not both.');
      const home = codex ? defaultCodexHome() : undefined;
      if (home) codexSocket = defaultCodexSocket(home);
      if (codexSocket) {
        try { validateCodexSocket(codexSocket); }
        catch (error) {
          // Explicit default-daemon consent can precede its first start. Custom sockets still must validate now.
          if (!codex || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          if (!codexSocket.startsWith('/')) throw error;
        }
      }
      await (await store()).authorize(codexSocket, home, codexDesktop);
    });
  participation.command('start-codex')
    .description('Start the explicitly authorized default Codex daemon once, for this profile')
    .action(async () => {
      const registry = await store();
      await new CodexDaemonRecovery({ authorization: () => registry.authorization(), home: defaultCodexHome() }).start();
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
  participation.command('reset').description('Finish the cleanup an older release left unfinished, so the session can join again')
    .argument('<harness>', 'codex', harness)
    .argument('<session-id>', 'native session UUID', nativeId)
    .action(async (host: NativeHarness, session: string) => {
      if (host !== 'codex') throw new Error('Only a Codex session can be reset.');
      await (await store()).resetCleanup(session);
    });
  participation.command('hooks').description('Print Claude Code user-scope hook configuration')
    .argument('<harness>', 'claude', harness)
    .action((host: NativeHarness) => {
      if (host !== 'claude') throw new Error('Codex discovery uses participation serve-codex.');
      console.log(JSON.stringify(claudeNativeHooks(process.execPath, realpathSync(resolve(process.argv[1]))), null, 2));
    });
  participation.command('hook', { hidden: true })
    .action(async () => {
      const { event, session, title, cwd, reason } = await hookInput();
      const registry = await store();
      if (managedHookSession(registry, session)) return;
      const activation = await claudeNativeActivation();
      // Real session-end evidence, kept apart from the registration (which also leaves on withdraw or a lost grant):
      // an App Finish is confirmed only by this marker.
      if (event === 'SessionEnd') recordClaudeSessionEnd(session, { reason, activation });
      // Removed from Ours (hidden): its hooks never register or refresh it until Restore.
      if (isNativeHidden('claude', session)) return;
      if(event!=='SessionEnd')registry.setMetadata('claude',session,{title,cwd},activation);
      if (event === 'UserPromptSubmit') {
        const notice = await registry.identityNotice(session, activation).catch(() => undefined);
        if (notice) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: notice } }));
      }
      if (event === 'SessionEnd') await registry.leave('claude', session, false, undefined, activation);
      else if (event === 'SessionStart' || event === 'Stop') await watch(registry, 'claude', session);
    });
  // One-shot state exchange, run by the ours-fleet-native plugin on session events (not on a timer).
  participation.command('claude-bridge',{hidden:true}).argument('<session-id>','native session UUID',nativeId).action(async(session:string)=>{
    let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>1024*1024)throw Error('Claude bridge payload too large');}
    const registry=await store();
    if(managedHookSession(registry,session)){console.log('{}');return;}
    const joined=registry.claudeBridge(session);
    if(!joined || joined.activation !== await claudeNativeActivation()){console.log('{}');return;}
    const state=JSON.parse(input) as ClaudePulse;
    if(typeof state.transcriptPath!=='string'||!['idle','busy','waiting'].includes(state.status)||typeof state.correlations!=='object'||!Array.isArray(state.finished)||!validPermissionReport(state)||!validFeedReplyReport(state)||!validReloadReport(state)||!validInterruptReport(state)||!validFinishReport(state))throw Error('Invalid Claude bridge state');
    const guard=()=>{if(registry.claudeBridge(session)?.directory!==joined.directory)throw Error('Native participation withdrawn');};
    // Final admission boundary for App input (including Owner answers): the session's live Ours binding must still be
    // this participant when the plugin is handed the command; a rebound session keeps the input queued, unclaimed.
    // One budget for the whole exchange, measured from process start: waiting for pulse.lock and the live hand-off
    // verification both end before the plugin's own abort, so this process is never killed holding pulse.lock.
    const deadlineAt=Date.now()+CLAUDE_BRIDGE_BUDGET_MS-process.uptime()*1000;
    const bridge=new NativeClaudeConversation(joined.directory,session,guard,undefined,claudeHandoff(registry,session,joined.cid,deadlineAt,joined.generation),deadlineAt,claudeFeedReplyPath(session));
    const reply=async(stdout:string,stderr?:string,code=0)=>{
      if(stderr)await new Promise<void>(done=>process.stderr.write(stderr+'\n',()=>done()));
      await new Promise<void>(done=>process.stdout.write(stdout+'\n',()=>done()));
      // An abandoned verification may still wait on a lock or the daemon; it can no longer claim, so it must not keep
      // this process (and the plugin's call) running past the answer.
      if(code!==0||pendingAbandonedHandoffs()>0)process.exit(code);
    };
    let answer;
    try{answer=await bridge.pulse(state);}
    catch(error){if(error instanceof ClaudeBridgeDeadlineError){await reply('{}',error.message,75);return;}throw error;}
    // Not silent: an input that could not be verified in time stays queued, and the plugin shows why.
    if(!answer.command&&missedHandoffDeadlines()>0){await reply('{}','App input is waiting: verifying this session\'s Ours identity did not finish in time (session lock, daemon attach or daemon busy); the input stays queued and is retried on the next session event',75);return;}
    const failure=lastHandoffFailure();
    if(!answer.command&&failure){await reply('{}',`App input is waiting: verifying this session's Ours identity failed (${failure}); the input stays queued and is retried on the next session event`,75);return;}
    await reply(JSON.stringify(answer));
  });
  // The plugin waits for one decision on an exact held request here, so Claude's hook budget stands still meanwhile:
  // the App's or the terminal pane's decision (the first one written). `native`/`timeout` means only that this slice
  // ended undecided (the plugin re-arms it); `native`/`ended` that the Claude process exited or participation was
  // withdrawn. Prints the decision as JSON; never decides anything itself.
  const TOOL_USE_ID=/^[A-Za-z0-9_.-]{1,200}$/;
  const toolUseId=(value:string)=>{if(!TOOL_USE_ID.test(value))throw new InvalidArgumentError('invalid tool_use_id');return value;};
  const heldBridge=async(session:string)=>{
    const registry=await store();
    if(managedHookSession(registry,session))return undefined;
    const joined=registry.claudeBridge(session);
    return joined&&joined.activation===await claudeNativeActivation()?{registry,joined}:undefined;
  };
  participation.command('claude-permission-wait',{hidden:true}).argument('<session-id>','native session UUID',nativeId)
    .argument('<tool-use-id>','the held request',toolUseId).requiredOption('--timeout-ms <ms>','longest wait',value=>Number(value))
    .action(async(session:string,id:string,{timeoutMs}:{timeoutMs:number})=>{
      const parent=process.ppid,end=Date.now()+Math.min(Math.max(0,timeoutMs||0),9*60_000);
      const say=(row:object)=>new Promise<void>(done=>process.stdout.write(JSON.stringify(row)+'\n',()=>done()));
      const bridge=await heldBridge(session);
      if(!bridge){await say({toolUseId:id,decision:'native',by:'ended'});return;}
      for(;;){
        const decided=readClaudeDecision(bridge.joined.directory,id);
        if(decided){await say(decided);return;}
        if(process.ppid!==parent||bridge.registry.claudeBridge(session)?.directory!==bridge.joined.directory){await say({toolUseId:id,decision:'native',by:'ended'});return;}
        if(Date.now()>=end){
          // The slice ended undecided: nothing is written, so the request stays open and the plugin re-arms the wait.
          await say(readClaudeDecision(bridge.joined.directory,id)??{toolUseId:id,decision:'native',by:'timeout'});
          return;
        }
        await sleep(200);
      }
    });
  // The terminal pane's choice (or the plugin handing a request back on interruption): written only if no decision exists.
  participation.command('claude-permission-decide',{hidden:true}).argument('<session-id>','native session UUID',nativeId)
    .argument('<tool-use-id>','the held request',toolUseId)
    .argument('<decision>','allow, deny or native',value=>{if(!['allow','deny','native'].includes(value))throw new InvalidArgumentError('allow, deny or native');return value as 'allow'|'deny'|'native';})
    .option('--ended','the request was interrupted, not decided')
    .action(async(session:string,id:string,decision:'allow'|'deny'|'native',{ended}:{ended?:boolean})=>{
      const bridge=await heldBridge(session);
      // 4: Fleet cannot record it (the plugin keeps the choice itself); 3: a decision already exists and stands.
      if(!bridge){process.exitCode=4;return;}
      if(!claimClaudeDecision(bridge.joined.directory,{toolUseId:id,decision,by:ended?'ended':'terminal'}))process.exitCode=3;
    });
  // The plugin's one long-lived child per Claude session: it says "input" when the App queues a prompt and
  // keeps a heartbeat, so the plugin runs claude-bridge only when something happened. It also reports each held
  // request's decision as the first-wins decision file holds it ("decided <row>"), so an App-only answer reaches the
  // plugin's held request without any other activity in the session; each file is reported once.
  participation.command('claude-watch',{hidden:true}).argument('<session-id>','native session UUID',nativeId).action(async(session:string)=>{
    const registry=await store(),parent=process.ppid;
    // A managed agent's session never joins, so there is no registration to wait for.
    if(managedHookSession(registry,session))return;
    const say=(line:string)=>{process.stdout.write(line+'\n');};
    const activation = await claudeNativeActivation();
    if (!activation) return;
    let joined=registry.claudeBridge(session);
    // The SessionStart hook creates the session's identity; wait for that join while the grant stands. A session that
    // was already running when Ours was installed never ran that hook, but installing the plugin loads it into the
    // running session (S1 probe, Claude Code 2.1.341), and this child of that exact Claude process can then make the
    // same join: the registry's locked, idempotent start under the same grant and live activation (a closed or
    // differently-bound session is refused there). It is tried now and every 30 s until it holds. Mail wake for the
    // session still starts with its next hook event (the Stop hook's watcher).
    for(let attempt=0;!joined;attempt++){
      if(!registry.authorization()||process.ppid!==parent||registry.managed(session))return;
      if(attempt%15===0)await registry.start('claude',session,undefined,activation)
        .catch(error=>console.error(`Ours couldn't join this session yet: ${(error as Error)?.message??error}`));
      joined=registry.claudeBridge(session);
      if(!joined)await sleep(2000);
    }
    if (joined.activation !== activation) return;
    const directory=joined.directory;mkdirSync(directory,{recursive:true,mode:0o700});
    const unclaimed=()=>readdirSync(directory).filter(name=>/^input-[a-f0-9]+\.json$/.test(name)).some(name=>{
      try{return !(JSON.parse(readFileSync(join(directory,name),'utf8')) as {claimed?:boolean}).claimed;}catch{return false;}});
    const reported=new Set<string>();
    const decisions=()=>{for(const decided of unreportedClaudeDecisions(directory,reported))say(claudeDecisionLine(decided));};
    say('joined');
    decisions();
    const watcher=watchDirectory(directory,(_event,name)=>{
      if(name&&/^input-[a-f0-9]+\.json$/.test(String(name))&&unclaimed())say('input');
      // An Owner-requested update reload: the plugin exchanges state now; Fleet hands it over when the session is idle.
      else if(String(name)==='reload.json')say('input');
      // An App interrupt: the plugin exchanges state now and ends the turn it names, if that turn still runs.
      else if(String(name)==='interrupt.json'||String(name)==='finish.json')say('input');
      else if(name&&/^decision-[a-f0-9]{64}\.json$/.test(String(name)))decisions();
    });
    // The installer rewrites Claude's settings for each release (the hook launcher names the installed release): a change
    // makes the plugin exchange state, so the App learns of an installed Ours update without other session activity.
    const settingsPath=join(process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude'),'settings.json');
    const settingsAt=()=>{try{return statSync(settingsPath).mtimeMs;}catch{return 0;}};
    let settingsSeen=settingsAt();
    try{
      for(let tick=0;;tick++){
        if(registry.claudeBridge(session)?.directory!==joined.directory){say('left');return;}
        const settingsNow=settingsAt();
        if(settingsNow!==settingsSeen){settingsSeen=settingsNow;say('input');}
        // Orphaned when Claude exits without unloading the plugin.
        if(process.ppid!==parent)return;
        atomicPrivateWrite(join(directory,'alive.json'),{pid:process.pid,at:Date.now()});
        // A missed change notification is caught by this rescan.
        if(tick%6===5&&unclaimed())say('input');
        if(tick%6===5)decisions();
        await sleep(5000);
      }
    }finally{watcher.close();}
  });
  participation.command('mcp')
    .description('Serve the Fleet MCP tools for a native terminal session (stdio; started by Claude Code or Codex)')
    .action(async () => {
      const server = createNativeFleetMcpServer(await store());
      await server.connect(new StdioServerTransport());
    });
  participation.command('mcp-config').description('Print the MCP server registration for native terminal sessions')
    .argument('<harness>', 'claude or codex', harness)
    .action((host: NativeHarness) => {
      const command = process.execPath, entry = realpathSync(resolve(process.argv[1]));
      if (host === 'claude') console.log(JSON.stringify({ mcpServers: { 'ours-fleet': { type: 'stdio', command, args: [entry, 'participation', 'mcp'] } } }, null, 2));
      else console.log(`[mcp_servers.ours-fleet]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify([entry, 'participation', 'mcp'])}`);
    });
  participation.command('serve-codex')
    .description('Discover native conversations on the authorized local Codex App Server and wake them on mail')
    .action(async () => serveCodex(await store()));
}
