import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = mkdtempSync(join(tmpdir(), 'pf-packed-contract-'));
try {
  const packed = JSON.parse(execFileSync('npm', [
    'pack', '--json', '--ignore-scripts', '--pack-destination', scratch,
  ], { cwd: root, encoding: 'utf8' }))[0];
  const archive = join(scratch, packed.filename);
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const version = JSON.parse(readFileSync(join(root, 'package.json'))).version;
  assert.equal(packed.version, version);
  assert(packed.files.some(file => file.path === 'bin/pagefeather.mjs'));
  execFileSync('npm', ['install', '--prefix', scratch, '--cache', join(scratch, 'cache'),
    '--offline', '--ignore-scripts', '--no-audit', '--no-fund', archive], { cwd: scratch, stdio: 'pipe' });
  const entry = realpathSync(join(scratch, 'node_modules/.bin/pagefeather'));
  assert(entry.startsWith(join(realpathSync(scratch), 'node_modules/pagefeather/')));
  const run = args => spawnSync(process.execPath, [entry, ...args], {
    cwd: scratch, env: { HOME: scratch, PATH: process.env.PATH }, encoding: 'utf8', timeout: 15000,
  });
  const cases = [
    { args: ['--version'], code: 0, stream: 'stdout', expected: version },
    { args: ['--help'], code: 0, stream: 'stdout', expected: 'pagefeather' },
    { args: ['unknown'], code: 2, stream: 'stderr', expected: 'unknown' },
  ];
  for (const test of cases) {
    const result = run(test.args);
    assert.ifError(result.error);
    assert.equal(result.status, test.code, test.args.join(' '));
    assert(result[test.stream].includes(test.expected), test.args.join(' '));
  }
  // Exercise the installed bin without contacting Cloudflare. Only KV key reads are valid.
  const shim = 'data:text/javascript,' + encodeURIComponent(`
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input);
      if (url.origin !== 'https://api.cloudflare.com' || !url.pathname.endsWith('/keys') ||
          (init.method ?? 'GET') !== 'GET') throw Error('Unexpected request');
      const names = JSON.parse(process.env.FIXTURE_NAMES);
      return Response.json({ success: true, result: names.map(name => ({ name })) });
    };
  `);
  for (const names of [[], ['z.example.org', 'a.example.org', 'z.example.org']]) {
    const expected = [...new Set(names)].sort();
    for (const json of [false, true]) {
      const args = ['site', 'list', '--edge', 'cloudflare-wfp', ...(json ? ['--json'] : [])];
      const result = spawnSync(process.execPath, ['--import', shim, entry, ...args], {
        cwd: scratch, encoding: 'utf8', timeout: 15000,
        env: { HOME: scratch, FIXTURE_NAMES: JSON.stringify(names), CLOUDFLARE_API_TOKEN: 'offline',
          CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), WFP_SAAS_ZONE_ID: 'b'.repeat(32), WFP_KV_ID: 'c'.repeat(32) },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), json ? { schema: 1, ok: true, code: 0,
        command: 'site list', site: null, result: { output: expected }, error: null } : expected);
    }
  }
  console.log(JSON.stringify({ version, sha256: digest, files: packed.files.map(file => file.path),
    cases: cases.map(({ args, code }) => ({ args, code, status: 'passed' })) }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
