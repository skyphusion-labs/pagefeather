import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { copyPackage, repoRoot } from './lib.mjs';

test('changing only package version preserves the golden comparison and fixed removal dates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-golden-version-'));
  try {
    copyPackage(repoRoot, dir);
    const tests = join(dir, 'tests', 'package');
    mkdirSync(tests, { recursive: true });
    for (const file of ['lib.mjs', 'cli-golden-test.mjs', 'cli-golden.txt']) {
      copyFileSync(join(repoRoot, 'tests', 'package', file), join(tests, file));
    }
    const manifest = join(dir, 'package.json');
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    for (const version of ['0.6.0', pkg.version]) {
      writeFileSync(manifest, JSON.stringify({ ...pkg, version }));
      const run = spawnSync(process.execPath, [join(tests, 'cli-golden-test.mjs')], {
        encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 30000,
      });
      assert.equal(run.status, 0, version + ': ' + run.stdout + run.stderr);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
