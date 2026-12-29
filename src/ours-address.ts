import { parseAddress } from '@ours.network/sdk/agents';

/**
 * An Ours address is `<agentId>@<principal CID>`: 32 lowercase hexadecimal characters, then 64. It never
 * contains a name, so it stays the same when the agent is renamed. Fleet stores it in canonical form, with
 * the CID in lower case.
 */
export const OURS_ADDRESS = /^[a-f0-9]{32}@[a-fA-F0-9]{64}$/;

export function principalCidOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

/** The agent's ID, or undefined when the value is not an address. */
export function agentIdOf(address: string | undefined): string | undefined {
  return address === undefined ? undefined : parseAddress(address)?.agentId;
}

export function canonicalAddress(address: string): string {
  if (!OURS_ADDRESS.test(address)) return address;
  return `${address.slice(0, address.lastIndexOf('@'))}@${principalCidOf(address)}`;
}

export function samePrincipal(left: string, right: string): boolean {
  return OURS_ADDRESS.test(left) && OURS_ADDRESS.test(right)
    && principalCidOf(left) === principalCidOf(right);
}
