import { timingSafeEqual } from 'node:crypto';
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Wire } from '../agent-ours/wire.js';
import { verifiedChatBinding } from '../assistant-chat/binding.js';
import { proof } from '../assistant-chat/owner-tool.js';
import { type Admission, operation, canPerformWork, workRequest, workScope } from '../application/owner-operations.js';
import { withAgentLaunch } from '../application/team-authority.js';
import { canonicalAddress } from '../ours-address.js';
import { agentDir } from '../paths.js';
import { socketPath } from '../socket-path.js';

interface Redeemed extends Admission {
  runAsAgent?: <T>(work: () => Promise<T>) => Promise<T>;
}

// The authenticated ticket selects a supervisor in this workspace. The
// signature binds its lifetime, role and nonce. The claim comes only from
// that supervisor, after a second check of the runtime and generation.
export async function redeem(ticket: string, signature: string): Promise<Redeemed> {
  const match = /^(?:([tp])\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.)?([a-f0-9]{64})$/.exec(ticket);
  if (!match) throw Error('forbidden');
  const [, lifetime, name, nonce] = match;
  const temporary = lifetime === 't';
  const dir = agentDir(name ?? 'Assistant', temporary),
    bridge = join(dir, '.ours-bridge');
  const { role, cid, generation, capability, socket } = JSON.parse(
    readFileSync(join(bridge, 'descriptor.json'), 'utf8'),
  );
  if (
    role !== (name ?? 'Assistant') ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    socket !== socketPath(join(bridge, 'g' + generation + '.sock')) ||
    !capability || typeof capability !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(Buffer.from(proof(capability, ticket)), Buffer.from(signature))
  )
    throw Error('forbidden');
  const runtime = { dir, role, cid, generation, capability, task: false };
  if (!lifetime && !verifiedChatBinding(runtime)) throw Error('forbidden');
  const wire = new Wire(connect(socket));
  try {
    return await new Promise<Redeemed>((resolve, reject) => {
      const close = () => reject(Error('unconfirmed'));
      wire.socket.setTimeout(4500, () => wire.close());
      wire.onClose = close;
      wire.onFrame = (frame) => {
        const { kind, claim } = frame as { kind: string; claim: Admission };
        if (
          kind !== 'owner-claim' ||
          claim.generation !== generation ||
          claim.cid !== canonicalAddress(cid) ||
          (lifetime
            ? claim.actor?.role !== role || claim.actor?.temporary !== temporary || typeof claim.actor?.task !== 'boolean'
            : claim.actor !== undefined || claim.scope !== verifiedChatBinding(runtime)?.scope) ||
          !/^[a-f0-9]{64}$/.test(claim.owner)
        )
          throw Error('forbidden');
        if (lifetime) {
          const personal = claim.actor?.workspaceOwner && !temporary && !claim.actor.task
            ? verifiedChatBinding(runtime) : undefined;
          if (claim.actor?.workspaceOwner && !personal) throw Error('forbidden');
          const expected = workScope(role, temporary, claim.cid, personal?.scope);
          if (claim.owner !== expected.owner || claim.scope !== expected.scope) throw Error('forbidden');
        }
        const input = operation.parse(claim.input);
        if (lifetime ? !canPerformWork(input, !!claim.actor?.workspaceOwner) : workRequest(input)) throw Error('forbidden');
        resolve({
          ...claim, input,
          runAsAgent: lifetime ? work => withAgentLaunch({ ...runtime, task: claim.actor!.task }, work) : undefined,
        });
      };
      void wire.send({ kind: 'hello', generation, capability, ownerTicket: nonce }).catch(close);
    });
  } finally {
    wire.close();
  }
}
