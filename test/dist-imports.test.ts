import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { it } from 'vitest';

// Each root must load in a fresh module graph. Importing the CLI first can hide a TDZ cycle.
it('loads every built module in isolation', () => {
  const files = readdirSync('dist', { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.js')).sort();
  if (!files.includes('index.js')) throw new Error('Missing built Fleet library');
  for (const name of files) {
    const url = pathToFileURL(join('dist', name)).href;
    execFileSync(process.execPath, ['--input-type=module', '-e',
      `await import(${JSON.stringify(url)}); process.exit(0)`], { timeout: 10000, stdio: 'pipe' });
  }
}, 240000);
