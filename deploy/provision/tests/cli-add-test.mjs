// Offline test of `site add` output and the site token file (pagefeather#1779). The REAL provisionSite and installWordPress
// run against a fake Cloudflare API (fetchImpl); only the network is faked. No live call.
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addCommand, parseArgs, installFinishHint } from '../cli.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };

const dir = mkdtempSync(join(tmpdir(), 'cli-add-test-'));
const bundle = join(dir, 'bundle');
const { mkdirSync } = await import('node:fs');
mkdirSync(bundle);
writeFileSync(join(bundle, 'index-a-lean.js'), 'export default {}');

function fakeApi({ installFails = false } = {}) {
  const calls = [];
  const res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body });
    if (method === 'POST' && url.endsWith('/_install')) {
      return installFails ? res({}, 503) : res({ out: '{"installed":true,"user_id":1}' });
    }
    if (method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) return res({ success: true, result: { id: 'OCKVID', title: 'oc' } });
    if (method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(url)) return res({ success: false, errors: [{ code: 10009 }] }, 404);
    if (method === 'GET' && /\/scripts\/[^/]+$/.test(url)) return res({ success: false, errors: [{ code: 10090 }] }, 404);
    if (method === 'GET' && /\/hyperdrive\/configs\/[^/]+$/.test(url)) return res({ success: true, result: { id: 'HD', caching: { disabled: true } } });
    return res({ success: true, result: {} });
  };
  return { fetchImpl, calls, mutating: () => calls.filter((c) => c.method !== 'GET') };
}
const env = (extra = {}) => ({ WFP_KV_ID: 'KV', WFP_NAMESPACE: 'wp-wfp', WFP_SAAS_ZONE_ID: 'ZONE', WP_HOSTNAME: 'atest.skyphusionwp.dev', A_BUNDLE_DIR: bundle, POST_CHECK: '0', ...extra });
const parsedFor = (tokenFile) => ({ cmd: 'add', kind: 'a', name: 'atest', hyperdrive: 'HD', placement: 'none', tokenFile });
async function run(api, tokenFile, extraEnv) {
  const outs = [], errs = [];
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tokenFile), env(extraEnv),
    { out: (s) => outs.push(s), err: (s) => errs.push(s), provisionOverrides: { installRetries: 1, installIntervalMs: 0 } });
  return { r, outText: outs.join('\n'), errText: errs.join('\n') };
}
const count = (hay, needle) => hay.split(needle).length - 1;

// parse
ok('--token-file parses on add', parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'h', '--placement', 'none', '--token-file', '/tmp/t']).tokenFile === '/tmp/t');
ok('--token-file with no path is refused', await rej(() => parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'h', '--token-file'])) !== null);
ok('--token-file is refused on remove (an unknown flag)', await rej(() => parseArgs(['remove', 'x', '--token-file', '/tmp/t'])) !== null);

// good install
{
  const api = fakeApi();
  const tf = join(dir, 'good.token');
  const { r, outText, errText } = await run(api, tf);
  const s = JSON.parse(outText);
  const pw = s.admin && s.admin.password;
  const tokenInFile = readFileSync(tf, 'utf8').trim();
  const deploy = api.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-atest$/.test(c.url));
  const meta = JSON.parse(await deploy.body.get('metadata').text());
  const deployedToken = meta.bindings.find((b) => b.type === 'secret_text' && b.name === 'SPIKE_TOKEN').text;
  ok('good: exit code 0 and installed true', r.exitCode === 0 && s.installed === true);
  ok('good: stdout carries the admin URL, user and a password of 12 or more characters', s.admin.url === 'https://atest.skyphusionwp.dev/wp-admin/' && s.admin.user === 'admin' && typeof pw === 'string' && pw.length >= 12);
  ok('good: the password appears exactly once in all output, with the shown-once note', count(outText + '\n' + errText, pw) === 1 && /shown only once/.test(s.adminPasswordNote));
  ok('good: the token file is mode 0600', (statSync(tf).mode & 0o777) === 0o600);
  ok('good: the token file holds the token that was deployed as SPIKE_TOKEN', /^[0-9a-f]{48}$/.test(tokenInFile) && tokenInFile === deployedToken);
  ok('good: the token is in neither stdout nor stderr nor any request URL', !(outText + errText).includes(tokenInFile) && !api.calls.some((c) => c.url.includes(tokenInFile)));
  ok('good: stdout names the token file (path only)', s.siteTokenFile === tf);
}

// failed install
{
  const api = fakeApi({ installFails: true });
  const tf = join(dir, 'bad.token');
  const { r, outText, errText } = await run(api, tf);
  const s = JSON.parse(outText);
  const tokenInFile = readFileSync(tf, 'utf8').trim();
  ok('failed install: exit code is non-zero', r.exitCode !== 0);
  ok('failed install: stdout says installed false and prints NO password', s.installed === false && s.admin.password === undefined && !outText.includes('"password"'));
  ok('failed install: stderr says the install FAILED', /install FAILED/.test(errText));
  ok('failed install: stderr names the HTTP step, the host and the token file', /POST https:\/\/atest\.skyphusionwp\.dev\/_install/.test(errText) && errText.includes(tf));
  ok('failed install: the token is not in any output, and the hint reads it from its file', !(outText + errText).includes(tokenInFile) && /\$\(cat '/.test(errText));
  ok('failed install: the token file is still 0600 (the way to finish needs it)', (statSync(tf).mode & 0o777) === 0o600);
}
// failed install with no token file: the hint says the token is gone and how to get one
{
  const api = fakeApi({ installFails: true });
  const { r, errText } = await run(api, undefined);
  ok('no token file + failed install: non-zero and names site remove and --token-file', r.exitCode !== 0 && /site remove atest --delete-data/.test(errText) && /--token-file/.test(errText));
}
// an existing token file is refused before anything is made
{
  const api = fakeApi();
  const tf = join(dir, 'exists.token');
  writeFileSync(tf, 'keep me');
  const msg = await rej(() => run(api, tf));
  ok('existing token file: refused, nothing mutated, file untouched', /already exists/.test(msg || '') && api.mutating().length === 0 && readFileSync(tf, 'utf8') === 'keep me');
}
ok('installFinishHint quotes a path with a space', installFinishHint('x', 'h.example', "/a b/t").includes("'/a b/t'"));

rmSync(dir, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
