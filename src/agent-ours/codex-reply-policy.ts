import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { canAddCodexReply } from '../harness/codex-app-server-proxy.js';
import { record } from './reply-policy.js';

type Config = Record<string, unknown>;

// Never forward TOML or its diagnostics. An unreadable layer cannot establish
// permission to add a grant. A missing file simply contributes no settings.
function layer(path: string): Config {
  if (!lstatSync(path, { throwIfNoEntry: false })) return {};
  const st = statSync(path);
  if (!st.isFile() || st.size > 2 * 1024 * 1024) throw Error('invalid_layer');
  return parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
}

function permits(config: Config) {
  if (config.mcp_servers === undefined) return true;
  const servers = record(config.mcp_servers);
  if (servers !== config.mcp_servers) return false;
  const ours = servers.ours;
  if (ours === undefined) return true;
  const server = record(ours);
  return server === ours && canAddCodexReply(server);
}

/** Check the selected subscription's home and project layers before overlaying the bridge.
 * Any explicit restriction wins. Codex remains responsible for its own configuration. */
export function mayGrantCodexReply(
  env: Record<string, string>,
  cwd: string,
  chosenProfile: unknown,
  systemFile = '/etc/codex/config.toml',
) {
  try {
    if (!env.CODEX_HOME && !env.HOME) return false;
    const home = resolve(cwd, env.CODEX_HOME || join(env.HOME!, '.codex'));
    const user = layer(join(home, 'config.toml'));
    const layers = [layer(systemFile), user];
    let dir = lstatSync(cwd, { throwIfNoEntry: false }) ? realpathSync(cwd) : resolve(cwd);
    for (;;) {
      const project = join(dir, '.codex');
      if (project !== home && dir !== env.HOME) layers.push(layer(join(project, 'config.toml')));
      if (
        dir === dirname(dir) ||
        dir === env.HOME ||
        lstatSync(join(dir, '.git'), { throwIfNoEntry: false })
      )
        break;
      dir = dirname(dir);
    }
    const profile = chosenProfile ?? user.profile;
    if (profile !== undefined) {
      if (typeof profile !== 'string' || !/^[-a-zA-Z0-9_.]+$/.test(profile)) return false;
      layers.push(layer(join(home, profile + '.config.toml')));
      for (const root of layers) {
        const selected = record(root.profiles)[profile];
        if (selected !== undefined && (record(selected) !== selected || !permits(record(selected))))
          return false;
      }
    }
    return layers.every(permits);
  } catch {
    return false;
  }
}
