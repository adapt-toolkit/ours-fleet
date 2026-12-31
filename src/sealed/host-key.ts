import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';

// The fixed start of a PKCS #8 Ed25519 private key (RFC 8410); the 32-byte seed follows.
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

export const encodeKey = (raw: Uint8Array) => Buffer.from(raw).toString('base64url');

/**
 * Makes the computer's sealed-transport identity: the Ed25519 seed as base64url. This is the
 * private key itself and must stay in private storage on the computer.
 */
export function createHostKey(): string {
  const { d } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  return d!;
}

export function hostSeed(key: string): Buffer {
  const seed = Buffer.from(key, 'base64url');
  if (seed.length !== 32 || encodeKey(seed) !== key)
    throw new Error('The sealed host key is damaged');
  return seed;
}

/** The raw 32-byte public key as base64url; devices pin exactly this value. */
export function hostPublicKey(key: string): string {
  const der = Buffer.concat([PKCS8_ED25519, hostSeed(key)]);
  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return createPublicKey(privateKey).export({ format: 'jwk' }).x!;
}

/** Short form of a public key for people to compare; never an input to a security decision. */
export function fingerprint(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex');
  return digest.slice(0, 32).match(/.{4}/g)!.join(' ');
}
