import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Values } from './model-settings.js';

// Session-local. A fresh session, even in the same role directory, cannot inherit this override.
export function selectedModel(dir: string, backend: string, session: string, defaults: unknown) {
  const path = join(dir, '.session-model.json');
  return {
    read(): Values | undefined {
      if (!existsSync(path)) return;
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (
        value.session !== session ||
        value.backend !== backend ||
        JSON.stringify(value.defaults) !== JSON.stringify(defaults)
      )
        return;
      const { model, effort } = value;
      for (const v of [model, effort])
        if (v !== undefined && (typeof v !== 'string' || !v || v.length > 256))
          throw Error('Invalid saved session setting');
      return { model, effort };
    },
    write(values: Values) {
      const tmp = path + '.' + randomUUID();
      writeFileSync(tmp, JSON.stringify({ backend, session, defaults, ...values }), {
        flag: 'wx',
        mode: 0o600,
      });
      renameSync(tmp, path);
    },
  };
}
