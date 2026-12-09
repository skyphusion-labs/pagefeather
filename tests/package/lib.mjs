// Helpers for the package tests (pagefeather#2003). PKG_ROOT is the package folder under test: the repository root by
// default, or a copy that tests/package/mutations-test.mjs has changed on purpose.
import { readFileSync, readdirSync, statSync, mkdirSync, copyFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const pkgRoot = resolve(process.env.PKG_ROOT || repoRoot);
export const imp = (rel) => import(pathToFileURL(join(pkgRoot, rel)).href);

// Copy what `npm pack` ships (package.json files, and the three always-included names) into dest, keeping modes.
export function copyPackage(src, dest) {
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
  for (const f of [...pkg.files, 'package.json', 'VERSION', 'LICENSE', 'README.md']) {
    mkdirSync(dirname(join(dest, f)), { recursive: true });
    copyFileSync(join(src, f), join(dest, f));
  }
}

// name, size and mtime of every file and folder under dir: equal before and after means nothing was written there.
export function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n); const s = statSync(p);
      out.push(`${p.slice(dir.length)} ${s.isDirectory() ? 'dir' : s.size} ${s.mtimeMs}`);
      if (s.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.join('\n');
}

export function harness() {
  let pass = 0, fail = 0;
  return {
    ok(n, c, why = '') { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n, why); } },
    done() { console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`); process.exit(fail === 0 ? 0 : 1); },
  };
}
