/** An Ours address has a case-sensitive identity name and a hexadecimal Principal CID. */
export const OURS_ADDRESS = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]{1,64}@[a-f0-9]{64}$/iu;

export function principalCidOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

export function canonicalAddress(address: string): string {
  if (!OURS_ADDRESS.test(address)) return address;
  return `${address.slice(0, address.lastIndexOf('@'))}@${principalCidOf(address)}`;
}

export function samePrincipal(left: string, right: string): boolean {
  return OURS_ADDRESS.test(left) && OURS_ADDRESS.test(right)
    && principalCidOf(left) === principalCidOf(right);
}
