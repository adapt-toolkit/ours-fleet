import { canonicalAddress, OURS_ADDRESS, principalCidOf } from '../ours-address.js';
import { socketPath } from '../socket-path.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifiedFleetCaller } from '../fleet-caller.js';
import { REMINDER_TOOL_NAMES } from '../reminders/tools.js';
import { inManagedEnvironment } from './team-authority.js';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { agentDir } from '../paths.js';
import { ROLE_NAME_RE } from '../config.js';
import { legacySupervisorIdentity } from './legacy-supervisor-identity.js';
import { FleetError } from './errors.js';

export interface SupervisorToolIdentity { address:string; generation:number; assertCurrent?: () => void }

export interface SupervisorToolRequest {
  tool: string;
  arguments?: Record<string, unknown>;
}

// The generic CLI/App bridge operates a named Ours identity. It does not
// prove that the agent itself requested a mission, authored a contribution
// or sent a personal reply. These tools run on the direct managed endpoint.
const proxiedFleetTools: ReadonlySet<string> = new Set(REMINDER_TOOL_NAMES);
const runtimeBound = (name: string) => name.startsWith('fleet_') && !proxiedFleetTools.has(name);

/** CLI and REST use the same fixed-identity MCP server as the agent harness. */
export class SupervisorOursTools {
  private async withClient<T>(role: string, work: (client: Client, identity: {
    name: string; address: string; principalCid: string; generation: number;
  }, verify: () => Promise<void>) => Promise<T>): Promise<T> {
    if (!ROLE_NAME_RE.test(role)) throw new FleetError('invalid_request', 'invalid agent name');
    // A managed CLI cannot act as a different role or the other lifetime of
    // a same-named role. The supervisor audit authenticated this process.
    const caller = verifiedFleetCaller();
    if (caller ? caller.caller !== role : inManagedEnvironment())
      throw new FleetError('forbidden', 'Use your own authenticated Ours identity.');
    const findCandidates = () => [false, true].map(temporary => ({ temporary, dir: agentDir(role, temporary) }))
      .map(row => ({ ...row, path: join(row.dir, '.ours-bridge', 'descriptor.json') }))
      .filter(row => existsSync(row.path));
    const candidates = findCandidates();
    if (candidates.length !== 1)
      throw new FleetError('capability_unavailable', 'agent supervisor endpoint is missing or ambiguous');
    const selected = candidates[0];
    if (caller && resolve(caller.stateDir) !== resolve(selected.dir))
      throw new FleetError('forbidden', 'Use your own authenticated Ours identity.');
    let descriptor: Record<string, any>;
    let identityName: string;
    try {
      descriptor = JSON.parse(readFileSync(selected.path, 'utf8'));
      identityName = readFileSync(join(selected.dir, '.identity'), 'utf8').trim();
      if (!descriptor || typeof descriptor !== 'object') throw new Error();
    } catch {
      throw new FleetError('capability_unavailable', 'supervisor identity metadata cannot be read');
    }
    const legacy = ['role', 'identity', 'cid'].every(key => descriptor[key] === undefined);
    const identity = legacy
      ? legacySupervisorIdentity(role, identityName, selected.temporary, descriptor.generation)
      : { name: identityName, cid: descriptor.cid as string, generation: descriptor.generation as number };
    const legacySocket = join(selected.dir, '.ours-bridge', `g${descriptor.generation}.sock`);
    if (legacy && descriptor.socket !== legacySocket && descriptor.socket !== socketPath(legacySocket))
      throw new FleetError('capability_unavailable', 'legacy supervisor socket does not match the selected agent');
    if ((!legacy && (descriptor.role !== role || descriptor.identity !== identityName))
        || !OURS_ADDRESS.test(identity.cid ?? '') || !Number.isSafeInteger(descriptor.generation) || descriptor.generation < 1)
      throw new FleetError('capability_unavailable', 'supervisor identity metadata is unavailable or mismatched');
    const verifySelection = () => {
      try {
        const current = findCandidates();
        const freshDescriptor = JSON.parse(readFileSync(selected.path, 'utf8'));
        if (current.length !== 1 || current[0].path !== selected.path
            || readFileSync(join(selected.dir, '.identity'), 'utf8').trim() !== identityName
            || ['role', 'identity', 'cid', 'socket', 'capability', 'generation']
              .some(key => freshDescriptor[key] !== descriptor[key])) throw new Error();
      } catch {
        throw new FleetError('capability_unavailable', 'selected supervisor assignment changed');
      }
    };
    const client = new Client({ name: 'ours-fleet-supervisor-tools', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../agent-ours/bridge.js', import.meta.url))],
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        FLEET_OURS_BRIDGE_DESCRIPTOR: selected.path,
        FLEET_OURS_BRIDGE_EXPECTED: JSON.stringify({ role: descriptor.role, identity: descriptor.identity, cid: descriptor.cid, generation: descriptor.generation,
          transportDigest: createHash('sha256').update(JSON.stringify([descriptor.socket, descriptor.capability, descriptor.generation])).digest('hex') }) },
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const verify = async () => {
        if (!legacy) { verifySelection(); return; }
        // The supervisor owns the binding. The authenticated bridge and pinned local
        // assignment are authoritative; current_identity is display text, not a protocol.
        const fresh = legacySupervisorIdentity(role, identityName, selected.temporary, descriptor.generation);
        if (!('proof' in identity) || fresh.proof !== identity.proof) throw new FleetError('capability_unavailable', 'legacy supervisor identity changed');
        verifySelection();
      };
      await verify();
      return await work(client, { name: identity.name, address: canonicalAddress(identity.cid), principalCid: principalCidOf(identity.cid), generation: identity.generation }, verify);
    } catch (error) {
      if (error instanceof FleetError) throw error;
      // Do not leak arguments, invites, capabilities, or raw transport errors.
      throw new FleetError('control_unavailable',
        'supervisor tool request failed; its outcome may be unknown, do not retry a mutation automatically', { retryable: false });
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  }

  /** Only the CLI's authenticated actor can use this fixed mode operation.
   * Keep generic named tool proxies closed to all runtime-bound tools. */
  assistantChat(mode: string, requestId: string) {
    const caller = verifiedFleetCaller();
    if (!caller) throw new FleetError('forbidden', 'Authenticated agent required.');
    if (!['on', 'pause', 'legacy', 'status'].includes(mode))
      throw new FleetError('invalid_request', 'Expected on, pause, legacy or status');
    return this.withClient(caller.caller, async (client, _identity, verify) => {
      const invoke = async (action: 'privacy.get'|'privacy.change', params: object) => {
        await verify();
        const result = await client.callTool({ name: 'fleet_owner', arguments: {
          request: { action, target: 'Assistant', params, requestId },
        } });
        const text = Array.isArray(result.content) && result.content[0]?.text;
        if (result.isError || typeof text !== 'string')
          throw new FleetError('control_unavailable','Check the current mode before retrying.');
        return JSON.parse(text) as { state:string; mode?:string; selected?:string; revision?:string;
          instance?:string; restartRequired?:boolean; application?:string; code?:string };
      };
      const current = await invoke('privacy.get', {});
      if (current.state !== 'succeeded' || mode === 'status') return current;
      const action = mode==='on' ? current.selected==='paused'?'resume':'enable' : mode;
      return invoke('privacy.change', {action, instance:current.instance, revision:current.revision});
    });
  }

  list(role: string) {
    return this.withClient(role, async (client, identity) => {
      const { tools, ...page } = await client.listTools();
      return { agent: role, identity, ...page, tools: tools.filter(tool => !runtimeBound(tool.name)) };
    });
  }

  call(role: string, request: SupervisorToolRequest, expected?: SupervisorToolIdentity) {
    if (!request || typeof request.tool !== 'string'
        || (request.arguments !== undefined && (!request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments))))
      throw new FleetError('invalid_request', 'tool and object arguments are required');
    const name = request.tool;
    if (runtimeBound(name))
      throw new FleetError('forbidden', 'Use the authenticated agent runtime or the direct Fleet operation.');
    const args = structuredClone(request.arguments ?? {});
    return this.withClient(role, async (client, identity, verify) => {
      if(expected && (expected.generation!==identity.generation || expected.address!==identity.address))
        throw new FleetError('stale_state','Agent identity changed');
      const { tools } = await client.listTools();
      if (!tools.some(tool => tool.name === name))
        throw new FleetError('forbidden', 'tool is not exposed by the fixed-identity supervisor');
      await verify();
      expected?.assertCurrent?.();
      const result = await client.callTool({ name, arguments: args });
      return { agent: role, identity, result };
    });
  }
}
