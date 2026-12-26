import { timingSafeEqual } from 'node:crypto';
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Wire } from '../agent-ours/wire.js';
import { verifiedChatBinding } from '../assistant-chat/binding.js';
import { proof } from '../assistant-chat/owner-tool.js';
import { type Admission, operation } from '../application/owner-operations.js';
import { agentDir } from '../paths.js';
import { socketPath } from '../socket-path.js';

// Web accepts no caller-supplied path, role, parameters or source evidence.
// The permanent supervisor rechecks the exact live turn on redemption.
export async function redeem(ticket: string, signature: string): Promise<Admission> {
  const dir = agentDir('Assistant'),
    bridge = join(dir, '.ours-bridge');
  const { role, cid, generation, capability, socket } = JSON.parse(
    readFileSync(join(bridge, 'descriptor.json'), 'utf8'),
  );
  if (
    role !== 'Assistant' ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    socket !== socketPath(join(bridge, 'g' + generation + '.sock')) ||
    !/^[a-f0-9]{64}$/.test(ticket) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(Buffer.from(proof(capability, ticket)), Buffer.from(signature))
  )
    throw Error('forbidden');
  const runtime = { dir, role, cid, generation, capability, task: false };
  if (!verifiedChatBinding(runtime)) throw Error('forbidden');
  const wire = new Wire(connect(socket));
  try {
    return await new Promise<Admission>((resolve, reject) => {
      const close = () => reject(Error('unconfirmed'));
      wire.socket.setTimeout(4500, () => wire.close());
      wire.onClose = close;
      wire.onFrame = (frame) => {
        const { kind, claim } = frame as { kind: string; claim: Admission };
        if (
          kind !== 'owner-claim' ||
          claim.generation !== generation ||
          claim.cid !== cid ||
          claim.scope !== verifiedChatBinding(runtime)?.scope ||
          !/^[a-f0-9]{64}$/.test(claim.owner)
        )
          throw Error('forbidden');
        resolve({ ...claim, input: operation.parse(claim.input) });
      };
      void wire.send({ kind: 'hello', generation, capability, ownerTicket: ticket }).catch(close);
    });
  } finally {
    wire.close();
  }
}
