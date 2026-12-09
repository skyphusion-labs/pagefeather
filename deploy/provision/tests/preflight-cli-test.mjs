// The real `cli.mjs add` process against a fake fetch (preflight-fetch-stub.mjs): a missing setting or a token with no
// DNS access must stop it BEFORE anything is made (pagefeather#1777, #1776). Asserts on the exit code, the message and
// the stub's request log: no request but a GET may be made.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'cli.mjs');
const stub = join(here, 'preflight-fetch-stub.mjs');
const dir = mkdtempSync(join(tmpdir(), 'preflight-cli-'));
const bundle = join(dir, 'b'); mkdirSync(bundle); writeFileSync(join(bundle, 'index-a-lean.js'), 'x');

function run(extraEnv) {
  const env = { PATH: process.env.PATH, HOME: dir, CLOUDFLARE_API_TOKEN: 'tok', WFP_SAAS_ZONE_ID: 'c'.repeat(32), WP_HOSTNAME: 'x.example.dev', ...extraEnv };
  const r = spawnSync(process.execPath, ['--import', stub, cli, 'add', '--kind', 'a', 'x', '--hyperdrive', 'h'.repeat(32), '--placement', 'none'], { env, encoding: 'utf8', timeout: 60000 });
  const calls = r.stderr.split('\n').filter((l) => l.startsWith('STUBCALL ')).map((l) => l.slice(9));
  return { code: r.status, err: r.stderr, calls, writes: calls.filter((c) => !c.startsWith('GET ')) };
}

{
  const r = run({ A_BUNDLE_DIR: bundle, STUB_ZONE_STATUS: '403' });
  ok('a token with no DNS access: exit 1, preflight message, names the permission', r.code === 1 && /preflight failed, nothing was made/.test(r.err) && /DNS, Edit/.test(r.err));
  ok('a token with no DNS access: the request log holds the zone read and NO write', r.calls.some((c) => /GET \/zones\/.*\/dns_records/.test(c)) && r.writes.length === 0);
  ok('the account and the KV id were found with no setting (derived lines on stderr)', /derived: CLOUDFLARE_ACCOUNT_ID=/.test(r.err) && /derived: WFP_KV_ID=/.test(r.err));
}
{
  const r = run({});
  // pagefeather#2004: a clone has a placeholder pin, so the fetch is refused BEFORE the account lookup: no Cloudflare call at all.
  ok('no bundle dir: exit 1, names A_BUNDLE_DIR, no pinned bundle, and NO Cloudflare call', r.code === 1 && /no pinned release bundle/.test(r.err) && /Set A_BUNDLE_DIR/.test(r.err) && r.calls.length === 0);
}
rmSync(dir, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
