import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { defaultConfigPath, stateRoot } from '../paths.js';
import { splitRootFor } from '../config.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';

// Keep an immutable initial population per configuration. An existing catalog
// entry with no enrollment field also predates the opt-in boundary.
function baseline(config: string) {
  const key = createHash('sha256').update(resolve(config)).digest('hex');
  return join(stateRoot(), 'supervisor', 'chat-population', key + '.json');
}
function read(path: string): string[] {
  const row = JSON.parse(readFileSync(path, 'utf8'));
  if (
    row.version !== 1 ||
    !Array.isArray(row.roles) ||
    row.roles.some((x: unknown) => typeof x !== 'string')
  )
    throw Error('CHAT_POPULATION_INVALID');
  return row.roles;
}
function save(path: string, roles: string[]) {
  replaceFileAtomically(path, JSON.stringify({ version: 1, roles }), 0o600, {}, { durable: true });
}

export function captureChatPopulation(config = defaultConfigPath()) {
  const path = baseline(config);
  withSynchronousFileLock(path + '.lock', () => {
    if (existsSync(path)) {
      read(path);
      return;
    }
    const root = join(splitRootFor(config), 'agents');
    if (!existsSync(root) && existsSync(config)) return;
    const names = existsSync(root)
      ? readdirSync(root)
          .filter((n) => /\.ya?ml$/.test(n))
          .map((n) => n.replace(/\.ya?ml$/, ''))
      : [];
    save(path, names.sort());
  });
}

export function newPersonalAgent(name: string, config = defaultConfigPath()) {
  if (name === 'Assistant') return false;
  const path = baseline(config);
  return existsSync(path) && !read(path).includes(name);
}

// A removed member's exemption belongs to that incarnation only. Retirement
// is already durable and serialized under the member lock at this point.
export function retireChatExemption(name: string, config = defaultConfigPath()) {
  const path = baseline(config);
  if (!existsSync(path)) return;
  withSynchronousFileLock(path + '.lock', () => {
    const names = read(path);
    if (names.includes(name))
      save(
        path,
        names.filter((n) => n !== name),
      );
  });
}
