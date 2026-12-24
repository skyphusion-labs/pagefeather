// The files of the test Worker, by module name. There is no bundler: the Worker
// gets the same source files as the repository.
import { readFileSync } from 'node:fs';

export const MAIN_MODULE = 'race/worker.mjs';
export const COMPATIBILITY_DATE = '2026-07-01';
// The test Worker refuses each request after this time, in milliseconds.
export const WORKER_LIFE = 3600000;
const root = new URL('../', import.meta.url);

export function workerModules() {
  const found = {};
  const add = name => {
    if (found[name]) return;
    const source = found[name] = readFileSync(new URL(name, root), 'utf8');
    for (const [, from] of source.matchAll(/^import [^;]*? from '([^']+)';/gm)) {
      if (!from.startsWith('.')) throw new Error('The Worker cannot import ' + from);
      add(new URL(from, new URL(name, 'file:///')).pathname.slice(1));
    }
  };
  add(MAIN_MODULE);
  return found;
}
