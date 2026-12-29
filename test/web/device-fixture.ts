import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { WebAuth } from '../../src/web/auth.js';
import type { SealedPeer } from '../../src/sealed/index.js';
import type { WorkspaceDeviceStore } from '../../src/web/workspace-devices.js';

export const deviceKey = () => randomBytes(32).toString('base64url');
export function pair(store: WorkspaceDeviceStore, label = 'fixture', issuer: string | null = null) {
  const publicKey = deviceKey(), code = store.mint(issuer);
  return { publicKey, device: store.pair(publicKey, { ...code, label }) };
}
/** Stands for the sealed channel in gateway tests: names the key a connection proved. Real channels are tested in test/sealed. */
export const PEER = 'x-test-peer';
export const peer = (auth: WebAuth) => (request: IncomingMessage): SealedPeer | undefined => {
  const publicKey = request.headers[PEER];
  if (typeof publicKey !== 'string') return undefined;
  const device = auth.identifyWorkspaceDevice(publicKey);
  return device ? { publicKey, deviceId: device.id } : { publicKey, pairing: true };
};
