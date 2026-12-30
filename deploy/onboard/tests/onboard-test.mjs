// Offline tests for the onboarding orchestrator (issue #240). Every provider
// path runs with a fake CF fetch and a fake CLI runner, so no network, no az,
// no pscale, no terraform, no spend. Asserts: arg parsing, the per-provider
// origin + side-effect sequence, the SQL_MODE contract, the Azure reuse branch
// (no recreate), the PlanetScale direct-host guard, the Vultr small-plan warning,
// --dry-run leaking no secret, and that a password never reaches a log or stdout.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import assert from 'node:assert';
import { copyPackage, repoRoot } from '../../../tests/package/lib.mjs';
import { spawnSync } from 'node:child_process';
import { chmod, readFile, rm, stat, symlink, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CF_API } from '../../provision/cf.mjs';
import { WP_SQL_MODE, pemFingerprints, upgradeAzureTls, upgradePlanetscaleTls, PS_HOST_RE } from '../hyperdrive.mjs';
import { PS_CA_PEM, PS_CA_SHA256, PS_CA_NAME } from '../ps-ca.mjs';
import { AZURE_CA_PEM, AZURE_CA_SHA256, AZURE_CA_NAME } from '../azure-ca.mjs';
import { X509Certificate } from 'node:crypto';
import { SITE_CONNECTION_LIMIT, SITE_CONNECTION_HEADROOM, siteUserCap } from '../site-connections.mjs';
import { parseArgs, onboard, main, doorExitCode, resolveTlsUpgrade, azureConnectionLimit, AZ_HOST_RE, contractFile, PROVIDERS, azureHost, azureDatabaseFor, PS_ANYCAST_HOST, PS_DEFAULT_REGION, psUpgradePlacement } from '../onboard.mjs';
import { existsSync } from 'node:fs';
import { derivePlacement, placementFromHost, checkDbName, deriveAccount, deriveOrg, PS_REGION_PLACEMENT } from '../derive.mjs';

let pass = 0, fail = 0;
async function ok(n, fn) {
  try { const r = await fn(); if (r) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } }
  catch (e) { fail++; console.log('FAIL', n, '- threw -', e.message); }
}
await ok('Azure server-host boundaries agree with the conformance box', async () => {
  const job = await readFile(new URL('../../../tests/conformance/box-job.sh', import.meta.url), 'utf8');
  const [, pattern] = /^AZ_HOST_RE='([^']+)'/m.exec(job);
  const suffix = '.mysql.database.azure.com';
  const rows = [['ab', false], ['abc', true], ['a-b', true], ['a'.repeat(63), true],
    ['a'.repeat(64), false], ['-abc', false], ['abc-', false], ['ab.c', false]];
  const hosts = rows.map(([label]) => label + suffix).concat('abc.example.com');
  const shell = spawnSync('bash', ['-c',
    're=$1; shift; for host; do if [[ $host =~ $re ]]; then echo yes; else echo no; fi; done',
    'bash', pattern, ...hosts], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  const expected = rows.map(([, allowed]) => allowed).concat(false);
  assert.deepEqual(shell.stdout.trim().split('\n').map((result) => result === 'yes'), expected);
  assert.deepEqual(hosts.map((host) => AZ_HOST_RE.test(host)), expected);
  return true;
});
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
async function rejects(fn) { try { await fn(); return false; } catch { return true; } }

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, opts) => {
    const path = url.replace(CF_API, '');
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    calls.push({ method: opts.method, path, body });
    const { status = 200, obj } = handler(opts.method, path, body) || {};
    return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(obj ?? { success: true, result: null, errors: [] }) };
  };
  impl.calls = calls;
  return impl;
}
function fakeRun(impl) {
  const calls = [];
  const f = async (cmd, args, opt) => { calls.push({ cmd, args, opt }); return (impl && impl(cmd, args, opt)) || { code: 0, stdout: '', stderr: '' }; };
  f.calls = calls;
  return f;
}
// A CF handler that creates a config and echoes a stripped origin (no password,
// as real CF does), plus a planetScale signature on the signature route.
const CA_ID = 'ca000000000000000000000000000001';
function cfHandler(m, p, b) {
  if (p.endsWith('/createDatabaseSignature')) return { obj: { success: true, result: { account_id: 'ACCT', timestamp: 1, signature: 'sig' }, errors: [] } };
  if (m === 'GET' && p.split('?')[0].endsWith('/mtls_certificates')) return { obj: { success: true, result: [], errors: [] } };
  if (m === 'POST' && p.endsWith('/mtls_certificates')) return { obj: { success: true, result: { id: CA_ID, name: b.name, ca: true }, errors: [] } };
  if (m === 'POST' && p.endsWith('/hyperdrive/configs')) return { obj: { success: true, result: { id: '0123456789abcdef0123456789abcdef', name: b.name, origin: { scheme: 'mysql', host: b.origin.host, database: b.origin.database, user: b.origin.user }, caching: { disabled: true }, ...(b.origin_connection_limit !== undefined ? { origin_connection_limit: b.origin_connection_limit } : {}) }, errors: [] } };
  if (m === 'GET' && p.includes('/hyperdrive/configs/')) return { obj: { success: true, result: { id: p.split('/').pop(), origin: { host: 'srv1.mysql.database.azure.com', database: 'wpsite', user: 'u0123456789abcdef' } }, errors: [] } };
  return { obj: { success: true, result: null, errors: [] } };
}
function makeIo({ env = {}, fetchImpl, run, name = 'wp-site', out, dryRun = false }) {
  const logs = [];
  return {
    env, fetchImpl, run, name, out, dryRun, skipPreflight: true, // the preflight has its own suite: preflight-test.mjs
    log: (mm) => logs.push(String(mm)),
    acct: 'ACCT', token: 'TOKEN', mysqlTfDir: '/nonexistent',
    _logs: logs,
  };
}
const noSecret = (io, result, secret) =>
  !io._logs.join('\n').includes(secret) && !JSON.stringify(result).includes(secret);

// ---- parseArgs --------------------------------------------------------------
await ok('parseArgs accepts a provider and --name/--out/--dry-run', () => {
  const a = parseArgs(['external', '--name', 'wp-x', '--out', '/t/f', '--dry-run']);
  return a.provider === 'external' && a.opts.name === 'wp-x' && a.opts.out === '/t/f' && a.opts.dryRun === true;
});
await ok('parseArgs lists every provider', () =>
  JSON.stringify(PROVIDERS) === JSON.stringify(['aws', 'azure', 'external', 'gcp', 'planetscale', 'vultr']));
await ok('parseArgs rejects an unknown provider', () => throws(() => parseArgs(['mongo', '--name', 'x'])));
await ok('parseArgs rejects a missing provider with exit code 2, lists every provider, and names no default (#2301)', () => {
  try { parseArgs([]); return false; } catch (e) { return e.exitCode === 2 && PROVIDERS.every((p) => e.message.includes(p)) && /no default/.test(e.message) && !/the default/i.test(e.message); }
});
await ok('parseArgs rejects an unknown provider with exit code 2', () => { try { parseArgs(['mongo']); return false; } catch (e) { return e.exitCode === 2; } });
await ok('parseArgs rejects an unknown option (secrets are env-only)', () => throws(() => parseArgs(['external', '--password', 'p'])));

// ---- name validation --------------------------------------------------------
await ok('onboard rejects a bad config name', async () =>
  rejects(() => onboard('external', makeIo({ name: 'Bad_Name', fetchImpl: fakeFetch(cfHandler) }))));
await ok('onboard requires a name', async () =>
  rejects(() => onboard('external', makeIo({ name: undefined, fetchImpl: fakeFetch(cfHandler) }))));

// ---- external ---------------------------------------------------------------
await ok('external: creates a caching-disabled config and carries no SQL_MODE', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const io = makeIo({ env: { MYSQL_HOST: 'db.example.com', MYSQL_USER: 'wp', MYSQL_PASSWORD: 'extSecretPW', MYSQL_DATABASE: 'wordpress' }, fetchImpl });
  const r = await onboard('external', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST');
  return r.hyperdrive_id === '0123456789abcdef0123456789abcdef' && r.sql_mode === '' && r.host === 'db.example.com'
    && post.body.caching.disabled === true && post.body.origin.port === 3306
    && post.body.origin.password === 'extSecretPW'
    && noSecret(io, r, 'extSecretPW');
});
await ok('external: Access-tunnel origin (CR #141) has access fields and no port', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const io = makeIo({ env: { MYSQL_HOST: 'tun.example.com', MYSQL_USER: 'wp', MYSQL_PASSWORD: 'pw', MYSQL_DATABASE: 'wordpress', MYSQL_ACCESS_CLIENT_ID: 'cid', MYSQL_ACCESS_CLIENT_SECRET: 'csec' }, fetchImpl });
  await onboard('external', io);
  const o = fetchImpl.calls.find((c) => c.method === 'POST').body.origin;
  return o.access_client_id === 'cid' && !('port' in o);
});
await ok('external: a missing env var is rejected', async () =>
  rejects(() => onboard('external', makeIo({ env: { MYSQL_HOST: 'h' }, fetchImpl: fakeFetch(cfHandler) }))));

// ---- azure ------------------------------------------------------------------
// The site_db.py stand-in: it answers `create --database D --out F` as the real door does after its grants check passed, by
// writing the credential file. It records the argv and the child env, and what the file's directory was.
const ADMIN_USER = 'wpadminlogin', ADMIN_PW = 'AdminSecretPW0123456789012345678901234567';
const SITE_USER = 'u0123456789abcdef', SITE_PW = 'SitePasswordAbcdefghijklmnopqrstuvwx1234';
const AZ_HOST = 'srv1.mysql.database.azure.com';
const AZ_PLACEMENT = 'azure:westus2';
function siteDbRun(over = {}) {
  const calls = [];
  const f = async (cmd, args, opt) => {
    calls.push({ cmd, args, opt });
    if (cmd === 'python3' && args.includes('create')) {
      if (over.code) return { code: over.code, stdout: '', stderr: over.stderr || 'site_db: REFUSED: the grants guard refused the new user' };
      const out = args[args.indexOf('--out') + 1], database = args[args.indexOf('--database') + 1];
      f.outFile = out;
      await writeFile(out, JSON.stringify({ host: over.host || AZ_HOST, port: 3306, database: over.database || database, user: over.user || SITE_USER, password: over.password || SITE_PW }) + '\n', { mode: 0o600 });
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  f.calls = calls;
  return f;
}
const azEnv = (more = {}) => ({ AZ_MYSQL_HOST: AZ_HOST, AZ_MYSQL_ADMIN_USER: ADMIN_USER, AZ_MYSQL_ADMIN_PASSWORD: ADMIN_PW, CLOUDFLARE_API_TOKEN: 'cf-token-xyz', PLACEMENT: AZ_PLACEMENT, ...more });
const noAdmin = (io, r, extra = []) => [ADMIN_USER, ADMIN_PW, ...extra].every((v) => noSecret(io, r, v));

await ok('azure: the Hyperdrive origin is the per-site user and password from site_db.py, on the derived database; the admin login is nowhere in it (F8)', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  const io = makeIo({ env: azEnv(), fetchImpl, run });
  const r = await onboard('azure', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return r.sql_mode === '' && r.hyperdrive_id === '0123456789abcdef0123456789abcdef'
    && post.body.origin.user === SITE_USER && post.body.origin.password === SITE_PW && post.body.origin.database === 'wpsite' && post.body.origin.host === AZ_HOST
    && post.body.caching.disabled === true
    && !JSON.stringify(post.body).includes(ADMIN_USER) && !JSON.stringify(post.body).includes(ADMIN_PW)
    && r.user === SITE_USER && r.database === 'wpsite' && noAdmin(io, r, [SITE_PW]);
});
// ---- pagefeather#2583: the connection limit and the user cap, from one file
const hdPost = (f) => f.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
const capArg = (run) => { const a = run.calls.find((x) => x.cmd === 'python3').args; const i = a.indexOf('--max-connections'); return i < 0 ? null : a[i + 1]; };
await ok('#2583 the numbers: limit 60 (the Paid default), headroom 10, user cap 70', () =>
  SITE_CONNECTION_LIMIT === 60 && SITE_CONNECTION_HEADROOM === 10 && siteUserCap() === 70 && siteUserCap(20) === 30
  && [4, 101, 60.5, '60'].every((v) => throws(() => siteUserCap(v))));
await ok('#2583 one source: site_db.py reads the same default cap from site-connections.mjs as onboard uses', () => {
  const py = new URL('../../azure-mysql/', import.meta.url).pathname;
  const r = spawnSync('python3', ['-I', '-c', `import sys; sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(py)}); import site_db; print(site_db.default_max_connections())`], { encoding: 'utf8' });
  return r.status === 0 && Number(r.stdout.trim()) === siteUserCap();
});
await ok('#2583 azure create: the config gets origin_connection_limit 60 and site_db.py gets --max-connections 70; the read-back is logged', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  const io = makeIo({ env: azEnv(), fetchImpl, run });
  await onboard('azure', io);
  return hdPost(fetchImpl).body.origin_connection_limit === 60 && capArg(run) === '70'
    && io._logs.some((l) => l.includes('origin_connection_limit 60 (read back); the site user has MAX_USER_CONNECTIONS 70'));
});
await ok('#2583 AZ_CONNECTION_LIMIT=20 moves both: limit 20, user cap 30', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  await onboard('azure', makeIo({ env: azEnv({ AZ_CONNECTION_LIMIT: '20' }), fetchImpl, run }));
  return hdPost(fetchImpl).body.origin_connection_limit === 20 && capArg(run) === '30';
});
await ok('#2583 a bad AZ_CONNECTION_LIMIT stops the run before any request or command, also in a dry run', async () => {
  for (const v of ['4', '101', 'abc', '60.5', ' 60', '-5', '0x3c', '1e2', '060x']) {
    for (const dryRun of [false, true]) {
      const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
      let m = null;
      try { await onboard('azure', makeIo({ env: azEnv({ AZ_CONNECTION_LIMIT: v }), fetchImpl, run, dryRun })); } catch (e) { m = e.message; }
      if (!/AZ_CONNECTION_LIMIT must be a whole number from 5 to 100/.test(m || '') || fetchImpl.calls.length || run.calls.length) return false;
    }
  }
  return azureConnectionLimit({}) === 60 && azureConnectionLimit({ AZ_CONNECTION_LIMIT: '' }) === 60 && azureConnectionLimit({ AZ_CONNECTION_LIMIT: '100' }) === 100 && azureConnectionLimit({ AZ_CONNECTION_LIMIT: '5' }) === 5;
});
await ok('#2583 a config that reads back another limit is a logged note, not silence', async () => {
  const clamp = (m, p, b) => { const r = cfHandler(m, p, b); if (m === 'POST' && p.endsWith('/hyperdrive/configs')) r.obj.result.origin_connection_limit = 20; return r; };
  const io = makeIo({ env: azEnv(), fetchImpl: fakeFetch(clamp), run: siteDbRun() });
  await onboard('azure', io);
  return io._logs.some((l) => l.includes('asked for origin_connection_limit 60, the config reads 20') && l.includes('Approach A needs Workers Paid'));
});
await ok('#2583 azure --dry-run names the limit and the user cap', async () => {
  const r = await onboard('azure', makeIo({ env: azEnv(), fetchImpl: fakeFetch(cfHandler), run: siteDbRun(), dryRun: true }));
  return r.origin_connection_limit === 60 && r.max_user_connections === 70;
});
await ok('#2583 another provider (external) sends no origin_connection_limit', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  await onboard('external', makeIo({ env: { MYSQL_HOST: 'db.example.com', MYSQL_DATABASE: 'wp', MYSQL_USER: 'wp', MYSQL_PASSWORD: 'pw-secret-1' }, fetchImpl }));
  return hdPost(fetchImpl) && !('origin_connection_limit' in hdPost(fetchImpl).body);
});
await ok('azure: the admin login reaches only the site_db.py child; it gets no Cloudflare token; the credential directory is removed', async () => {
  const run = siteDbRun(), io = makeIo({ env: azEnv({ AZ_MYSQL_SSL_CA: '/ca.pem' }), fetchImpl: fakeFetch(cfHandler), run });
  await onboard('azure', io);
  const c = run.calls.filter((x) => x.cmd === 'python3');
  const e = c[0].opt.env;
  return c.length === 1 && c[0].args[0] === '-I' && c[0].args[1].endsWith('azure-mysql/site_db.py') && c[0].args[2] === 'create' && c[0].args.includes('wpsite')
    && e.AZ_MYSQL_ADMIN_USER === ADMIN_USER && e.AZ_MYSQL_ADMIN_PASSWORD === ADMIN_PW && e.AZ_MYSQL_HOST === AZ_HOST
    && !('CLOUDFLARE_API_TOKEN' in e) && !c[0].args.join(' ').includes(ADMIN_PW) && !existsSync(run.outFile);
});
await ok('azure: AZ_MYSQL_USER and AZ_MYSQL_PASSWORD (the old admin-as-site inputs) are ignored; the database default "wordpress" is gone', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  const io = makeIo({ env: azEnv({ AZ_MYSQL_USER: 'wpadmin', AZ_MYSQL_PASSWORD: 'OldAdminPW', AZ_MYSQL_DATABASE: 'wordpress' }), fetchImpl, run });
  await onboard('azure', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return post.body.origin.user === SITE_USER && post.body.origin.database === 'wpsite' && !JSON.stringify(post.body).includes('OldAdminPW') && !JSON.stringify(run.calls).includes('OldAdminPW');
});
await ok('azure: the out file carries AZ_DATABASE, AZ_USER and MADE_BY=onboard, and no admin login, password or host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-out-')), f = join(dir, 'onboard.env');
  const io = makeIo({ env: azEnv(), fetchImpl: fakeFetch(cfHandler), run: siteDbRun(), out: f });
  const r = await onboard('azure', io);
  const text = await readFile(f, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return text === `HYPERDRIVE_ID=0123456789abcdef0123456789abcdef\nSQL_MODE=\nPROVIDER=azure\nPLACEMENT=azure:westus2\nAZ_DATABASE=wpsite\nAZ_USER=${SITE_USER}\nMADE_BY=onboard\n`
    && ![ADMIN_USER, ADMIN_PW, SITE_PW, AZ_HOST].some((v) => text.includes(v)) && noAdmin(io, r, [SITE_PW]);
});
await ok('azure: no host is a clear stop, in a run, in a dry run and with an empty value; there is no default server', async () => {
  const noHost = { AZ_MYSQL_ADMIN_USER: ADMIN_USER, AZ_MYSQL_ADMIN_PASSWORD: ADMIN_PW, PLACEMENT: AZ_PLACEMENT };
  const msgs = [];
  for (const env of [noHost, { ...noHost, AZ_MYSQL_HOST: '' }]) {
    for (const dryRun of [false, true]) {
      const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
      try { await onboard('azure', makeIo({ env, fetchImpl, run, dryRun })); msgs.push(null); } catch (e) { msgs.push(e.message); }
      if (fetchImpl.calls.length || run.calls.length) return false;
    }
  }
  return msgs.every((m) => m && /needs the server host/.test(m) && /AZ_MYSQL_HOST/.test(m) && !/wpref/.test(m));
});
await ok('azure: the admin login is required (a run with only a host stops before any call)', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  let m = null;
  try { await onboard('azure', makeIo({ env: { AZ_MYSQL_HOST: AZ_HOST, PLACEMENT: AZ_PLACEMENT }, fetchImpl, run })); } catch (e) { m = e.message; }
  return /AZ_MYSQL_ADMIN_USER/.test(m || '') && !fetchImpl.calls.some((c) => c.method === 'POST') && run.calls.length === 0;
});
await ok('azure (F11): the host must be <server>.mysql.database.azure.com exactly; a PlanetScale host, a look-alike and a bare suffix are refused', () => {
  const bad = ['us-east.connect.psdb.cloud', 'x.mysql.database.azure.com.example.com', 'mysql.database.azure.com', 'evilmysql.database.azure.com', 'db.example.com', 'a b.mysql.database.azure.com', 'x.mysql.database.azure.com:3306', '-x.mysql.database.azure.com'];
  return bad.every((h) => throws(() => azureHost({ AZ_MYSQL_HOST: h }))) && azureHost({ AZ_MYSQL_HOST: ' SRV1.MySQL.Database.Azure.com ' }) === AZ_HOST;
});
await ok('azure: a refusal of site_db.py (exit 1) or a failure (exit 2) stops the run: no Hyperdrive config, nothing written, the temp dir gone', async () => {
  for (const code of [1, 2]) {
    const fetchImpl = fakeFetch(cfHandler), run = siteDbRun({ code }), dir = await mkdtemp(join(tmpdir(), 'az-out-')), f = join(dir, 'o.env');
    let m = null;
    try { await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run, out: f })); } catch (e) { m = e.message; }
    const wrote = existsSync(f);
    await rm(dir, { recursive: true, force: true });
    if (!m || !m.includes(`code ${code}`) || fetchImpl.calls.some((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs')) || wrote) return false;
  }
  return true;
});
await ok('azure (F8): a credential that is the admin login, or for another host or database, or of a bad shape, is refused before any config is made', async () => {
  for (const over of [{ user: ADMIN_USER }, { password: ADMIN_PW }, { host: 'other.mysql.database.azure.com' }, { database: 'otherdb' }, { user: 'BAD_user' }, { password: 'short' }]) {
    const fetchImpl = fakeFetch(cfHandler);
    let m = null;
    try { await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run: siteDbRun(over) })); } catch (e) { m = e.message; }
    if (!m || fetchImpl.calls.some((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'))) return false;
  }
  return true;
});
await ok('azure: the database name is derived from the config name by the same rule as site_db.py; a name that does not fit is a stop', () => {
  return azureDatabaseFor('wp-site') === 'wpsite' && azureDatabaseFor('9shop') === 'pf9shop' && azureDatabaseFor('a'.repeat(40)).length === 32
    && throws(() => azureDatabaseFor('a-')) && throws(() => azureDatabaseFor('-')) && throws(() => azureDatabaseFor(''));
});
await ok('azure --dry-run: no request, no command; the plan names the host, the database, the site_db.py steps and no server setting; no admin value', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  const io = makeIo({ env: azEnv(), fetchImpl, run, dryRun: true });
  const r = await onboard('azure', io);
  const t = JSON.stringify(r);
  return r.dryRun === true && r.host === AZ_HOST && r.database === 'wpsite' && /site_db\.py/.test(r.note) && /least-privilege grants/.test(r.note) && /sets no server parameter/.test(r.note)
    && !t.includes(ADMIN_USER) && !t.includes(ADMIN_PW) && fetchImpl.calls.length === 0 && run.calls.length === 0 && !/az mysql|relax/i.test(t);
});
const hdFails = (m, p, b) => (m === 'POST' && p.endsWith('/hyperdrive/configs') ? { status: 400, obj: { success: false, result: null, errors: [{ code: 2008, message: 'origin_connection_limit too high' }] } } : cfHandler(m, p, b));
await ok('#2583 S1: the Hyperdrive create fails -> site_db.py drop runs on the same database and user, with the admin env only, and the config error is still thrown', async () => {
  const run = siteDbRun(), io = makeIo({ env: azEnv(), fetchImpl: fakeFetch(hdFails), run });
  let m = null;
  try { await onboard('azure', io); } catch (e) { m = e.message; }
  const d = run.calls.filter((c) => c.cmd === 'python3' && c.args[2] === 'drop');
  return /origin_connection_limit too high/.test(m || '') && d.length === 1
    && d[0].args.slice(3).join(' ') === `--database wpsite --user ${SITE_USER}` && d[0].opt.env.AZ_MYSQL_HOST === AZ_HOST && !('CLOUDFLARE_API_TOKEN' in d[0].opt.env)
    && io._logs.some((l) => l.includes(`database wpsite and user ${SITE_USER} were dropped`));
});
await ok('#2583 S1: a drop that fails is logged with the hand command, and the config error is still thrown', async () => {
  const base = siteDbRun();
  const run = async (cmd, args, opt) => (args[2] === 'drop' ? (base.calls.push({ cmd, args, opt }), { code: 2, stdout: '', stderr: 'x' }) : base(cmd, args, opt));
  run.calls = base.calls;
  const io = makeIo({ env: azEnv(), fetchImpl: fakeFetch(hdFails), run });
  let m = null;
  try { await onboard('azure', io); } catch (e) { m = e.message; }
  return /origin_connection_limit too high/.test(m || '') && io._logs.some((l) => l.includes('failed (code 2); drop them by hand: site_db.py drop --database wpsite --user'));
});
await ok('azure: a stopped run (the Hyperdrive create fails) names the hand drop command with both names, writes no out file, leaves no credential file, and the error holds no password', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-out-')), f = join(dir, 'o.env');
  const fetchImpl = fakeFetch((m, p, b) => (m === 'POST' && p.endsWith('/hyperdrive/configs') ? { status: 400, obj: { success: false, result: null, errors: [{ code: 2008, message: `bad origin ${JSON.stringify(b.origin)}` }] } } : cfHandler(m, p, b)));
  const run = siteDbRun(), io = makeIo({ env: azEnv(), fetchImpl, run, out: f });
  let m = null;
  try { await onboard('azure', io); } catch (e) { m = e.message; }
  const wrote = existsSync(f), cred = existsSync(run.outFile);
  await rm(dir, { recursive: true, force: true });
  return m !== null && io._logs.some((l) => l.includes(`to undo by hand: site_db.py drop --database wpsite --user ${SITE_USER}`)) && !wrote && !cred
    && !m.includes(SITE_PW) && !io._logs.join('\n').includes(SITE_PW) && !m.includes(ADMIN_PW);
});
await ok('npm Azure: creates a least-privilege site and handles rejected or uncertain writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'az-pkg-'));
  try {
    copyPackage(repoRoot, root);
    const mod = await import(join(root, 'deploy', 'onboard', 'onboard.mjs'));
    for (const outcome of ['success', 'excess grants', 'Hyperdrive refusal', 'Hyperdrive uncertain']) {
      const calls = [];
      let schema = 0, users = 0;
      const fetchImpl = fakeFetch((method, path, body) => {
        if (outcome === 'Hyperdrive refusal') return hdFails(method, path, body);
        if (outcome === 'Hyperdrive uncertain' && method === 'POST' && path.endsWith('/hyperdrive/configs')) {
          return { status: 500 };
        }
        return cfHandler(method, path, body);
      });
      const run = async (cmd, argv, opts) => {
        const sql = opts.input?.trim();
        calls.push({ cmd, argv, opts, sql });
        if (!sql) return { code: 0, stdout: 'mysql  Ver 8.4.0 for macos' };
        let stdout = '';
        if (sql.startsWith('SELECT @@GLOBAL')) stdout = '500';
        else if (sql.startsWith('SELECT COUNT(*) FROM information_schema')) stdout = String(schema);
        else if (sql.startsWith('SELECT COUNT(*) FROM mysql.user')) stdout = String(users);
        else if (sql.startsWith('SELECT COALESCE')) stdout = '0';
        else if (sql.startsWith('CREATE DATABASE')) schema++;
        else if (sql.startsWith('CREATE USER')) users++;
        else if (sql.startsWith('DROP DATABASE')) schema--;
        else if (sql.startsWith('DROP USER')) users--;
        else if (sql.startsWith('SHOW GRANTS')) {
          const user = sql.match(/'(u[0-9a-f]+)'/)[1];
          const privs = 'SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES';
          stdout = "GRANT USAGE ON *.* TO `" + user + "`@`%`\nGRANT " + privs + (outcome === 'excess grants' ? ', EVENT' : '') + " ON `wpsite`.* TO `" + user + "`@`%`";
        } else if (sql.startsWith('SHOW CREATE USER')) {
          const user = sql.match(/'(u[0-9a-f]+)'/)[1];
          stdout = "CREATE USER '" + user + "'@'%' REQUIRE SSL WITH MAX_USER_CONNECTIONS 70";
        }
        return { code: 0, stdout };
      };
      const io = makeIo({ env: azEnv(), fetchImpl, run });
      let result, error;
      try { result = await mod.onboard('azure', io); } catch (e) { error = e; }
      const hd = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
      const user = calls.find((c) => c.sql?.startsWith('CREATE USER'));
      if (!user || user.cmd !== 'mysql' || !user.argv.includes('--ssl-mode=VERIFY_IDENTITY')
          || user.opts.env.MYSQL_PWD !== ADMIN_PW || user.opts.env.CLOUDFLARE_API_TOKEN
          || user.argv.includes(ADMIN_PW)) return false;
      if (outcome === 'excess grants') {
        if (!/grants/.test(error?.message || '') || hd || schema !== 0 || users !== 0) return false;
      } else if (outcome === 'Hyperdrive refusal') {
        if (!error || !hd || schema !== 0 || users !== 0 || !io._logs.some((line) => line.includes('Both read back gone'))) return false;
      } else if (outcome === 'Hyperdrive uncertain') {
        if (!error || !hd || schema !== 1 || users !== 1 || !io._logs.some((line) => line.includes('result is uncertain'))) return false;
      } else if (!result || hd?.body.origin.user === ADMIN_USER || hd?.body.origin.database !== 'wpsite'
          || !user.sql.includes(hd.body.origin.password) || !noAdmin(io, result, [hd.body.origin.password])) return false;
    }
    return true;
  } finally { await rm(root, { recursive: true, force: true }); }
});
await ok('azure: --host with no value, or followed by an option, is an error', () =>
  throws(() => parseArgs(['azure', '--name', 'x', '--host'])) && throws(() => parseArgs(['azure', '--host', '--dry-run'])));
await ok('azure: the run never writes a server parameter: no az command, no sql_mode write (F7)', async () => {
  const run = siteDbRun();
  await onboard('azure', makeIo({ env: azEnv({ AZ_RESOURCE_GROUP: 'rg', AZ_SERVER_NAME: 'srv' }), fetchImpl: fakeFetch(cfHandler), run }));
  return run.calls.every((c) => c.cmd === 'python3') && !JSON.stringify(run.calls).includes('sql_mode');
});
// #3151: an empty expansion must never select Azure database creation.
for (const dryRun of [false, true]) {
  for (const tlsUpgrade of [false, true]) {
    await ok(`#3749 azure malformed ID refuses before IO (dryRun=${dryRun}, tlsUpgrade=${tlsUpgrade})`, async () => {
      const id = 'a'.repeat(32);
      for (const value of [' ', '\t', '\n', id + '\n', id + ' ', id.slice(1), id + 'a', id.toUpperCase(), '/', '?', 'g'.repeat(32)]) {
        const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
        const io = makeIo({ env: azEnv({ HYPERDRIVE_ID: value }), fetchImpl, run, dryRun });
        await assert.rejects(onboard('azure', { ...io, tlsUpgrade }),
          { exitCode: 2, message: /HYPERDRIVE_ID must be 32 lowercase hexadecimal characters/ });
        assert.equal(fetchImpl.calls.length + run.calls.length, 0);
      }
      return true;
    });
    await ok(`#3151 azure empty HYPERDRIVE_ID refuses before IO (dryRun=${dryRun}, tlsUpgrade=${tlsUpgrade})`, async () => {
      const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
      const io = makeIo({ env: azEnv({ HYPERDRIVE_ID: '' }), fetchImpl, run, dryRun });
      await assert.rejects(onboard('azure', { ...io, tlsUpgrade }),
        { exitCode: 2, message: /HYPERDRIVE_ID is set but empty/ });
      return fetchImpl.calls.length === 0 && run.calls.length === 0;
    });
  }
}
await ok('#3151 azure dry run distinguishes an absent ID from reuse', async () => {
  const id = 'fedcba9876543210fedcba9876543210';
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun();
  const plan = env => onboard('azure', makeIo({ env, fetchImpl, run, dryRun: true }));
  const create = await plan(azEnv());
  const reuse = await plan(azEnv({ HYPERDRIVE_ID: id }));
  return create.database === azureDatabaseFor('wp-site') && !create.reuse_hyperdrive_id
    && reuse.reuse_hyperdrive_id === id && !reuse.database && fetchImpl.calls.length === 0 && run.calls.length === 0;
});
await ok('azure REUSE: with HYPERDRIVE_ID it verifies and does NOT recreate, runs no command, and the file has no MADE_BY', async () => {
  const fetchImpl = fakeFetch(cfHandler), run = siteDbRun(), dir = await mkdtemp(join(tmpdir(), 'az-out-')), f = join(dir, 'o.env');
  const id = 'fedcba9876543210fedcba9876543210';
  const io = makeIo({ env: { HYPERDRIVE_ID: id, PLACEMENT: AZ_PLACEMENT }, fetchImpl, run, out: f });
  const r = await onboard('azure', io);
  const text = await readFile(f, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return r.reused === true && r.hyperdrive_id === id && !fetchImpl.calls.some((c) => c.method === 'POST') && run.calls.length === 0 && !/MADE_BY|AZ_/.test(text)
    && fetchImpl.calls.find((c) => c.method === 'GET').path.endsWith(id);
});
await ok('azure REUSE: a missing or non-Azure origin host is refused before any write', async () => {
  const id = 'fedcba9876543210fedcba9876543210';
  for (const host of [undefined, 'db.example.com', 'srv1.mysql.database.azure.com.example.com']) {
    const fetchImpl = fakeFetch(() => ({ obj: { success: true, result: { id, origin: { host, user: SITE_USER } } } }));
    const run = siteDbRun();
    const io = makeIo({ env: { HYPERDRIVE_ID: id, PLACEMENT: AZ_PLACEMENT }, fetchImpl, run });
    let message;
    try { await onboard('azure', io); } catch (error) { message = error.message; }
    if (!/origin host must be/.test(message || '') || fetchImpl.calls.length !== 1
      || fetchImpl.calls[0].method !== 'GET' || run.calls.length !== 0) return false;
  }
  return true;
});
await ok('azure REUSE: a config that runs as the admin login is refused', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  let m = null;
  try { await onboard('azure', makeIo({ env: { HYPERDRIVE_ID: 'fedcba9876543210fedcba9876543210', AZ_MYSQL_ADMIN_USER: SITE_USER, PLACEMENT: AZ_PLACEMENT }, fetchImpl, run: siteDbRun() })); } catch (e) { m = e.message; }
  return /admin login/.test(m || '');
});
// ---- azure PLACEMENT (#2367) ----
await ok('azure (#2367): the out file carries PLACEMENT, from --placement or PLACEMENT; site add reads it from there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-pl-'));
  const texts = [];
  for (const placement of ['azure:westus2', 'azure:eastus']) {
    const f = join(dir, `o-${placement.slice(6)}.env`);
    await onboard('azure', makeIo({ env: azEnv({ PLACEMENT: placement }), fetchImpl: fakeFetch(cfHandler), run: siteDbRun(), out: f }));
    texts.push(await readFile(f, 'utf8'));
  }
  await rm(dir, { recursive: true, force: true });
  return texts[0].includes('\nPLACEMENT=azure:westus2\n') && texts[1].includes('\nPLACEMENT=azure:eastus\n');
});
await ok('azure (#2367): --placement is parsed, takes a value, and is for azure only', () => {
  const p = parseArgs(['azure', '--name', 'x', '--placement', 'azure:westus2']);
  return p.opts.placement === 'azure:westus2'
    && throws(() => parseArgs(['azure', '--placement'])) && throws(() => parseArgs(['azure', '--placement', '--dry-run']))
    && throws(() => parseArgs(['planetscale', '--placement', 'aws:us-east-1']));
});
await ok('azure (#2367): no PLACEMENT, or one that is not valid, is a refusal with exit code 2 before any request, command or database, in a run, a dry run and a reuse run', async () => {
  for (const bad of [undefined, '', 'westus2', 'azure:', 'azure:West US', 'azure:westus2\nX=1', 'azure:a']) {
    for (const extra of [{}, { dryRun: true }, { reuse: true }]) {
      const env = azEnv({ PLACEMENT: bad });
      if (bad === undefined) delete env.PLACEMENT;
      if (extra.reuse) env.HYPERDRIVE_ID = 'fedcba9876543210fedcba9876543210';
      const fetchImpl = fakeFetch(cfHandler), run = siteDbRun(), dir = await mkdtemp(join(tmpdir(), 'az-pl-')), f = join(dir, 'o.env');
      let e = null;
      try { await onboard('azure', makeIo({ env, fetchImpl, run, out: f, dryRun: Boolean(extra.dryRun) })); } catch (x) { e = x; }
      const wrote = existsSync(f);
      await rm(dir, { recursive: true, force: true });
      if (!e || e.exitCode !== 2 || !/PLACEMENT|--placement/.test(e.message) || fetchImpl.calls.length || run.calls.length || wrote) return false;
    }
  }
  return true;
});
await ok('azure (#2367): the dry-run plan names the placement', async () => {
  const r = await onboard('azure', makeIo({ env: azEnv(), fetchImpl: fakeFetch(cfHandler), run: siteDbRun(), dryRun: true }));
  return r.dryRun === true && r.placement === AZ_PLACEMENT;
});
await ok('azure --check: names what a run needs, offline; a missing host and a missing admin login fail it; nothing is made', async () => {
  const run = siteDbRun(), fetchImpl = fakeFetch(cfHandler);
  const good = await onboard('azure', { ...makeIo({ env: azEnv(), fetchImpl, run }), check: true });
  const bad = await onboard('azure', { ...makeIo({ env: {}, fetchImpl, run }), check: true });
  const text = JSON.stringify(good) + JSON.stringify(bad);
  return good.check === true && good.ok === true && bad.ok === false && bad.items.filter((i) => i.level === 'fail').length >= 2
    && !text.includes(ADMIN_PW) && fetchImpl.calls.length === 0 && run.calls.every((c) => c.args[0] === '--version');
});
// pagefeather#2428: --check judges the mysql client that site_db.py runs; a box without one fails, naming the package.
const noMysqlRun = (bin = 'mysql') => {
  const calls = [];
  const f = async (cmd, args, opt) => {
    calls.push({ cmd, args, opt });
    if (cmd === bin) throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    return { code: 0, stdout: '', stderr: '' };
  };
  f.calls = calls;
  return f;
};
await ok('azure --check (#2428): no mysql client on PATH FAILS the check, names mysql-client and the brew line, and makes nothing', async () => {
  const run = noMysqlRun(), fetchImpl = fakeFetch(cfHandler);
  const r = await onboard('azure', { ...makeIo({ env: azEnv(), fetchImpl, run }), check: true });
  const bad = r.items.filter((i) => i.level === 'fail');
  const text = JSON.stringify(r);
  return r.ok === false && bad.length === 1 && /mysql client is missing/.test(bad[0].msg) && /not found on PATH/.test(bad[0].msg)
    && /sudo apt-get install -y mysql-client/.test(bad[0].fix) && /brew install mysql-client/.test(bad[0].fix)
    && fetchImpl.calls.length === 0 && !text.includes(ADMIN_PW) && run.calls.every((c) => c.args[0] === '--version');
});
await ok('azure --check (#2428): PF_MYSQL_BIN is the client that is looked for (missing: fails and says so; present: passes)', async () => {
  const miss = await onboard('azure', { ...makeIo({ env: azEnv({ PF_MYSQL_BIN: '/opt/nope/mysql' }), fetchImpl: fakeFetch(cfHandler), run: noMysqlRun('/opt/nope/mysql') }), check: true });
  const run = siteDbRun();
  const here = await onboard('azure', { ...makeIo({ env: azEnv({ PF_MYSQL_BIN: '/opt/ok/mysql' }), fetchImpl: fakeFetch(cfHandler), run }), check: true });
  return miss.ok === false && miss.items.some((i) => i.level === 'fail' && /PF_MYSQL_BIN=\/opt\/nope\/mysql/.test(i.msg))
    && here.ok === true && run.calls.some((c) => c.cmd === '/opt/ok/mysql') && !run.calls.some((c) => c.cmd === 'mysql');
});
await ok('azure: PF_MYSQL_BIN reaches the site_db.py child (the check and the run name the same client)', async () => {
  const run = siteDbRun();
  await onboard('azure', makeIo({ env: azEnv({ PF_MYSQL_BIN: '/opt/ok/mysql' }), fetchImpl: fakeFetch(cfHandler), run }));
  return run.calls.find((c) => c.cmd === 'python3').opt.env.PF_MYSQL_BIN === '/opt/ok/mysql';
});
await ok('azure: parseArgs lists azure, keeps no default, takes --host only for azure, and allows --check', () => {
  const a = parseArgs(['azure', '--name', 'x', '--host', AZ_HOST]), c = parseArgs(['azure', '--check']);
  return a.opts.host === AZ_HOST && c.opts.check === true && throws(() => parseArgs(['external', '--host', 'h'])) && throws(() => parseArgs(['external', '--check']))
    && (() => { try { parseArgs([]); return false; } catch (e) { return e.exitCode === 2 && /azure/.test(e.message) && /no default/.test(e.message) && !/legacy/.test(e.message); } })();
});
// ---- vultr ------------------------------------------------------------------
function vultrRun(plan) {
  return fakeRun((cmd, args) => {
    if (cmd !== 'terraform') return { code: 0 };
    if (args[0] === 'output') {
      const which = args[2];
      const map = { host: 'mysql-site.skyphusion.org', user: 'wp', database: 'wordpress', password: 'vultrSecretPW' };
      return { code: 0, stdout: map[which] + '\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });
}
await ok('vultr: terraform apply then a config to the box host; password never logged', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = vultrRun('vc2-2c-4gb');
  const io = makeIo({ env: { VULTR_API_KEY: 'k', MYSQL_ZONE_ID: 'z', MYSQL_HOST: 'mysql-site.skyphusion.org', MYSQL_PLAN: 'vc2-2c-4gb' }, fetchImpl, run });
  const r = await onboard('vultr', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST');
  const applied = run.calls.some((c) => c.cmd === 'terraform' && c.args[0] === 'apply');
  return r.sql_mode === '' && post.body.origin.host === 'mysql-site.skyphusion.org'
    && post.body.origin.password === 'vultrSecretPW' && applied && noSecret(io, r, 'vultrSecretPW');
});
await ok('vultr: failed Terraform init keeps a bounded helper summary and stops before apply', async () => {
  const trace = 'provider trace detail';
  const summary = 'tf_init: terraform init in mysql failed after 4 attempts (registry or network error); giving up';
  for (const [stderr, detail] of [
    [`${trace}\n`.repeat(100), ''],
    [`tf_init: earlier attempt\n${trace}\n`.repeat(100) + `${summary}\r\n${trace}\n`, `: ${summary}`],
    [`tf_init: ${'x'.repeat(1500)}`, `: tf_init: ${'x'.repeat(1015)}`],
  ]) {
    const fetchImpl = fakeFetch(cfHandler);
    const run = fakeRun((cmd) => cmd === 'bash' ? { code: 7, stderr } : { code: 0 });
    const io = makeIo({ env: { VULTR_API_KEY: 'k', MYSQL_ZONE_ID: 'z', MYSQL_HOST: 'h' }, fetchImpl, run });
    try {
      await onboard('vultr', io);
      return false;
    } catch (error) {
      if (error.message !== `terraform init failed (code 7)${detail}`
        || io._logs.join('\n').includes(trace)
        || run.calls.length !== 1 || run.calls[0].cmd !== 'bash'
        || fetchImpl.calls.length !== 0) return false;
    }
  }
  return true;
});
await ok('vultr: a vc2-1c plan emits the flaky-under-load warning', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const io = makeIo({ env: { VULTR_API_KEY: 'k', MYSQL_ZONE_ID: 'z', MYSQL_HOST: 'h', MYSQL_PLAN: 'vc2-1c-2gb' }, fetchImpl, run: vultrRun('vc2-1c-2gb') });
  await onboard('vultr', io);
  return io._logs.some((l) => l.includes('WARNING') && l.includes('vc2-1c-2gb'));
});

// ---- planetscale ------------------------------------------------------------
function psRun() {
  return fakeRun((cmd, args) => {
    if (cmd === 'pscale' && args[0] === 'database') return { code: 0, stdout: '{"name":"wp-on-cf-a2"}', stderr: '' };
    if (cmd === 'pscale' && args[0] === 'password') return { code: 0, stdout: JSON.stringify({ username: 'psuser', plain_text: 'psSecretPW' }), stderr: '' };
    return { code: 0 };
  });
}
await ok('planetscale: CF-sign, pscale create, direct host, SQL_MODE set, signature piped', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = psRun();
  const io = makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'wp-on-cf-a2', PS_REGION: 'us-west' }, fetchImpl, run });
  const r = await onboard('planetscale', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  const dbCreate = run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'database');
  const sig = JSON.parse(dbCreate.opt.input);
  return r.sql_mode === WP_SQL_MODE && r.host === 'us-west.connect.psdb.cloud'
    && post.body.origin.host === 'us-west.connect.psdb.cloud'
    && post.body.origin.user === 'psuser' && post.body.origin.password === 'psSecretPW'
    && dbCreate.args.includes('--cloudflare-billing') && sig.signature === 'sig'
    && noSecret(io, r, 'psSecretPW');
});
await ok('planetscale: create WAITS for a ready database before the password, and the password names the org (ps1204)', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = psRun();
  const io = makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'site-db' }, fetchImpl, run });
  await onboard('planetscale', io);
  const iCreate = run.calls.findIndex((c) => c.cmd === 'pscale' && c.args[0] === 'database' && c.args[1] === 'create');
  const iPw = run.calls.findIndex((c) => c.cmd === 'pscale' && c.args[0] === 'password');
  const pw = run.calls[iPw];
  return iCreate >= 0 && iPw > iCreate && run.calls[iCreate].args.includes('--wait')
    && pw.args.includes('--org') && pw.args[pw.args.indexOf('--org') + 1] === 'org';
});
await ok('planetscale DEFAULT (ps1204, #1707): no PS_REGION gives us-east, the direct us-east host, never the anycast host', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = psRun();
  const io = makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'site-db' }, fetchImpl, run });
  const r = await onboard('planetscale', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  const dbCreate = run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'database');
  const region = dbCreate.args[dbCreate.args.indexOf('--region') + 1];
  return PS_DEFAULT_REGION === 'us-east' && region === 'us-east'
    && r.host === 'us-east.connect.psdb.cloud' && post.body.origin.host === 'us-east.connect.psdb.cloud'
    && r.host !== PS_ANYCAST_HOST && post.body.origin.host !== PS_ANYCAST_HOST;
});
await ok('planetscale: anycast spelling variants are refused before running the provider CLI', async () => {
  for (const host of ['AWS.connect.psdb.cloud', 'aws.connect.psdb.cloud.', ' aws.connect.psdb.cloud ']) {
    const args = [];
    await assert.rejects(onboard('planetscale', makeIo({
      env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_DIRECT_HOST: host },
      fetchImpl: fakeFetch(cfHandler), run: async (...call) => { args.push(call); return psRun()(...call); },
    })), /refusing the anycast host/);
    assert.deepEqual(args, []);
  }
  return true;
});
await ok('planetscale: refuses the anycast optimized host', async () =>
  rejects(() => onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_DIRECT_HOST: PS_ANYCAST_HOST }, fetchImpl: fakeFetch(cfHandler), run: psRun() }))));

// ---- dry-run ----------------------------------------------------------------
await ok('dry-run: plans without a fetch, a run, or a secret', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = fakeRun(() => ({ code: 0 }));
  const io = makeIo({ env: { MYSQL_HOST: 'h', MYSQL_USER: 'u', MYSQL_PASSWORD: 'drySecretPW', MYSQL_DATABASE: 'd' }, fetchImpl, run, dryRun: true });
  const r = await onboard('external', io);
  return r.dryRun === true && r.caching === 'disabled' && fetchImpl.calls.length === 0 && run.calls.length === 0 && !JSON.stringify(r).includes('drySecretPW');
});
await ok('dry-run: planetscale plan shows the SQL_MODE requirement', async () => {
  const io = makeIo({ env: { PSCALE_ORG: 'o', PS_DB_NAME: 'd' }, fetchImpl: fakeFetch(cfHandler), run: fakeRun(() => ({ code: 0 })), dryRun: true });
  const r = await onboard('planetscale', io);
  return r.sql_mode === WP_SQL_MODE && r.region === 'us-east' && r.direct_host === 'us-east.connect.psdb.cloud';
});

// ---- --out contract file ----------------------------------------------------
await ok('--out writes HYPERDRIVE_ID and SQL_MODE for Phase 2', async () => {
  const outPath = join(process.env.TMPDIR || '/tmp', `onboard-out-${process.pid}.env`);
  const fetchImpl = fakeFetch(cfHandler);
  const io = makeIo({ env: { PSCALE_ORG: 'o', PS_DB_NAME: 'd', PS_REGION: 'us-west' }, fetchImpl, run: psRun(), out: outPath });
  const r = await onboard('planetscale', io);
  const text = await readFile(outPath, 'utf8');
  await rm(outPath, { force: true });
  return text.includes(`HYPERDRIVE_ID=${r.hyperdrive_id}`) && text.includes(`SQL_MODE=${WP_SQL_MODE}`);
});

await ok('--out refuses an id with a newline, and writes no file', async () => {
  const outPath = join(process.env.TMPDIR || '/tmp', `onboard-evil-${process.pid}.env`);
  const evil = (m, p, b) => (m === 'POST' && p.endsWith('/hyperdrive/configs')
    ? { obj: { success: true, result: { id: 'x\nEVIL=1', name: b.name, origin: { scheme: 'mysql', host: b.origin.host, database: b.origin.database, user: b.origin.user }, caching: { disabled: true } }, errors: [] } }
    : cfHandler(m, p, b));
  const io = makeIo({ env: { PSCALE_ORG: 'o', PS_DB_NAME: 'd', PS_REGION: 'us-west' }, fetchImpl: fakeFetch(evil), run: psRun(), out: outPath });
  const threw = await rejects(() => onboard('planetscale', io));
  const wrote = await readFile(outPath, 'utf8').then(() => true, () => false);
  await rm(outPath, { force: true });
  return threw && !wrote;
});


// ---- #1721 (R1): admin role by name, and the --out file ---------------------
await ok('planetscale: the branch password is made with --role admin, BY NAME (R1)', async () => {
  const run = psRun();
  await onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'site-db' }, fetchImpl: fakeFetch(cfHandler), run }));
  const pw = run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'password');
  const i = pw.args.indexOf('--role');
  return i > 0 && pw.args[i + 1] === 'admin';
});

const HEXID = '0123456789abcdef0123456789abcdef';
async function outDir() { return mkdtemp(join(process.env.TMPDIR || tmpdir(), 'onboard-out-')); }
const psIo = (out, extra = {}) => makeIo({ env: { PSCALE_ORG: 'o', PS_DB_NAME: 'd', PS_REGION: 'us-west', ...extra }, fetchImpl: fakeFetch(cfHandler), run: psRun(), out });

await ok('--out writes HYPERDRIVE_ID, SQL_MODE and PROVIDER, mode 600, and no secret', async () => {
  const dir = await outDir(), f = join(dir, 'onboard.env');
  const old = process.umask(0); // a loose umask must not widen the file
  let io, r;
  try { io = psIo(f); r = await onboard('planetscale', io); } finally { process.umask(old); }
  const text = await readFile(f, 'utf8'); const st = await stat(f);
  await rm(dir, { recursive: true, force: true });
  return text === `HYPERDRIVE_ID=${HEXID}\nSQL_MODE=${WP_SQL_MODE}\nPROVIDER=planetscale\nPLACEMENT=aws:us-west-2\nPS_ORG=o\nPS_DATABASE=d\nMADE_BY=onboard\n` && (st.mode & 0o777) === 0o600
    && !text.includes('psSecretPW') && noSecret(io, r, 'psSecretPW');
});
await ok('--out refuses an existing file and leaves it as it was (exclusive create)', async () => {
  const dir = await outDir(), f = join(dir, 'onboard.env');
  await writeFile(f, 'KEEP=me\n', { mode: 0o644 });
  await chmod(f, 0o644); // Set the exact initial mode even under a restrictive umask (#3761).
  const threw = await rejects(() => onboard('planetscale', psIo(f)));
  const text = await readFile(f, 'utf8'); const st = await stat(f);
  await rm(dir, { recursive: true, force: true });
  return threw && text === 'KEEP=me\n' && (st.mode & 0o777) === 0o644;
});
await ok('--out is checked BEFORE any provider step: an existing file or a missing directory makes no database, password or config (N1)', async () => {
  const dir = await outDir(), f = join(dir, 'onboard.env');
  await writeFile(f, 'KEEP=me\n', { mode: 0o600 });
  const res = [];
  for (const out of [f, join(dir, 'nope', 'onboard.env')]) {
    const run = psRun(), fetchImpl = fakeFetch(cfHandler);
    const io = makeIo({ env: { PSCALE_ORG: 'o', PS_DB_NAME: 'd', PS_REGION: 'us-west' }, fetchImpl, run, out });
    const threw = await rejects(() => onboard('planetscale', io));
    res.push(threw && run.calls.length === 0 && fetchImpl.calls.length === 0);
  }
  await rm(dir, { recursive: true, force: true });
  return res.every(Boolean);
});
await ok('--out refuses a symlink and writes nothing through it', async () => {
  const dir = await outDir(), target = join(dir, 'target.env'), f = join(dir, 'onboard.env');
  await writeFile(target, 'TARGET=untouched\n', { mode: 0o600 });
  await symlink(target, f);
  const threw = await rejects(() => onboard('planetscale', psIo(f)));
  const text = await readFile(target, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return threw && text === 'TARGET=untouched\n';
});
await ok('--out refuses a path that is a directory, and a missing parent', async () => {
  const dir = await outDir(); await mkdir(join(dir, 'sub'));
  const a = await rejects(() => onboard('planetscale', psIo(join(dir, 'sub'))));
  const b = await rejects(() => onboard('planetscale', psIo(join(dir, 'nope', 'onboard.env'))));
  await rm(dir, { recursive: true, force: true });
  return a && b;
});
await ok('--out: no file is made when a value is refused (a non-hex id)', async () => {
  const dir = await outDir(), f = join(dir, 'onboard.env');
  const evil = (m, p, b) => (m === 'POST' && p.endsWith('/hyperdrive/configs')
    ? { obj: { success: true, result: { id: 'cfg-not-hex', name: b.name, origin: { scheme: 'mysql', host: b.origin.host, database: b.origin.database, user: b.origin.user }, caching: { disabled: true } }, errors: [] } }
    : cfHandler(m, p, b));
  const io = makeIo({ env: { PSCALE_ORG: 'o', PS_DB_NAME: 'd', PS_REGION: 'us-west' }, fetchImpl: fakeFetch(evil), run: psRun(), out: f });
  const threw = await rejects(() => onboard('planetscale', io));
  const made = await stat(f).then(() => true, () => false);
  await rm(dir, { recursive: true, force: true });
  return threw && !made;
});
await ok('contractFile: the mode is checked against the allowlist, the provider against the fixed set', () => {
  const base = { hyperdrive_id: HEXID, sql_mode: WP_SQL_MODE, provider: 'planetscale' };
  return contractFile(base).includes('PROVIDER=planetscale')
    && throws(() => contractFile({ ...base, sql_mode: 'NO_BACKSLASH_ESCAPES' }))
    && throws(() => contractFile({ ...base, sql_mode: 'ANSI_QUOTES' }))
    && throws(() => contractFile({ ...base, sql_mode: 'PIPES_AS_CONCAT' }))
    && throws(() => contractFile({ ...base, sql_mode: 'A\nB' }))
    && throws(() => contractFile({ ...base, provider: '__proto__' }))
    && throws(() => contractFile({ ...base, provider: 'constructor' }))
    && throws(() => contractFile({ ...base, hyperdrive_id: HEXID + '\nEVIL=1' }));
});
await ok('onboard.env is in .gitignore', async () => {
  const gi = await readFile(new URL('../../../.gitignore', import.meta.url), 'utf8');
  return gi.split('\n').includes('onboard.env');
});

// ---- psi1205 (#1745): derived values ----------------------------------------
// One unit test per derived value, and each "more than one" (and zero) case stops BEFORE anything is created.
const A1 = 'a'.repeat(32), A2 = 'b'.repeat(32);
const acctHandler = (list) => (m, p, b) => (m === 'GET' && p.startsWith('/accounts?') ? { obj: { success: true, result: list, result_info: { total_count: list.length }, errors: [] } } : cfHandler(m, p, b));
function derivIo({ env = {}, list = [{ id: A1, name: 'Acct One' }], orgs = ['solo-org'], name = 'my-store', out, noAcct = true } = {}) {
  const io = makeIo({ env, fetchImpl: fakeFetch(acctHandler(list)), run: orgRunWith(orgs), name, out });
  if (noAcct) io.acct = '';
  return io;
}
// A runner that answers `pscale org list` and delegates the rest to psRun's answers.
function orgRunWith(orgs) {
  return fakeRun((cmd, args) => {
    if (cmd === 'pscale' && args[0] === 'org') return { code: 0, stdout: JSON.stringify(orgs.map((n) => ({ name: n }))), stderr: '' };
    if (cmd === 'pscale' && args[0] === 'database') return { code: 0, stdout: '{"name":"x"}', stderr: '' };
    if (cmd === 'pscale' && args[0] === 'password') return { code: 0, stdout: JSON.stringify({ username: 'psuser', plain_text: 'psSecretPW' }), stderr: '' };
    return { code: 0 };
  });
}
const created = (io) => io.run.calls.some((c) => c.cmd === 'pscale' && (c.args[0] === 'database' || c.args[0] === 'password'))
  || io.fetchImpl.calls.some((c) => c.method === 'POST');

await ok('derive PLACEMENT: us-east gives aws:us-east-1, and every table value is a placement_check shape', () =>
  derivePlacement('us-east').value === 'aws:us-east-1' && derivePlacement('us-west').value === 'aws:us-west-2'
  && Object.values(PS_REGION_PLACEMENT).every((v) => /^(aws|gcp):[a-z0-9-]{2,40}$/.test(v)));
await ok('derive PLACEMENT: a region not in the table (and a prototype key) is a stop with a message, not a guess', () => {
  const a = derivePlacement('mars-1'), b = derivePlacement('constructor'), c = derivePlacement('azure-eastus2'), d = derivePlacement('');
  return [a, b, c, d].every((x) => !x.value && /not in the placement table/.test(x.stop) && /set PLACEMENT/.test(x.stop));
});
await ok('derive PS_DB_NAME: the PlanetScale name rules, and a bad name is refused', () =>
  checkDbName('my-store').value === 'my-store' && checkDbName('a').value === 'a' && checkDbName('a'.repeat(63)).value
  && ['', 'My-Store', '-a', 'a-', 'a b', 'a.b', 'a'.repeat(64), 'a;b', 'a\nb'].every((n) => !!checkDbName(n).stop));
await ok('derive account: exactly one visible account is derived (and its id is used for the calls)', async () => {
  const f = fakeFetch(acctHandler([{ id: A1, name: 'Acct One' }]));
  const r = await deriveAccount({ token: 'TOKEN', fetchImpl: f });
  return r.value === A1 && f.calls[0].path.startsWith('/accounts?');
});
await ok('derive account: MORE than one stops and lists the ids and names; ZERO stops', async () => {
  const two = await deriveAccount({ token: 'TOKEN', fetchImpl: fakeFetch(acctHandler([{ id: A1, name: 'One' }, { id: A2, name: 'Two' }])) });
  const none = await deriveAccount({ token: 'TOKEN', fetchImpl: fakeFetch(acctHandler([])) });
  const denied = await deriveAccount({ token: 'TOKEN', fetchImpl: fakeFetch(() => ({ status: 403, obj: { success: false, errors: [{ code: 9109, message: 'no' }] } })) });
  return !two.value && two.stop.includes(A1) && two.stop.includes('(One)') && two.stop.includes(A2) && two.stop.includes('(Two)') && /set CLOUDFLARE_ACCOUNT_ID/.test(two.stop)
    && !none.value && /no account/.test(none.stop) && !denied.value && /9109/.test(denied.stop);
});
await ok('derive account: a listing longer than one page counts as more than one', async () => {
  const f = fakeFetch(() => ({ obj: { success: true, result: [{ id: A1, name: 'One' }], result_info: { total_count: 3 }, errors: [] } }));
  const r = await deriveAccount({ token: 'TOKEN', fetchImpl: f });
  return !r.value && /3 accounts/.test(r.stop);
});
await ok('derive org: exactly one organization is derived; none and several stop (several are listed)', async () => {
  const one = await deriveOrg({ run: orgRunWith(['solo']), env: {} });
  const two = await deriveOrg({ run: orgRunWith(['org-a', 'org-b']), env: {} });
  const none = await deriveOrg({ run: orgRunWith([]), env: {} });
  const bad = await deriveOrg({ run: fakeRun(() => ({ code: 1, stdout: '', stderr: '' })), env: {} });
  return one.value === 'solo' && !two.value && two.stop.includes('org-a, org-b') && /set PSCALE_ORG/.test(two.stop)
    && !none.value && /no organization/.test(none.stop) && !bad.value && /pscale org list failed/.test(bad.stop);
});
await ok('onboard planetscale: with only the token, a login and --name, every value is derived, printed BEFORE the create, and used', async () => {
  const io = derivIo({ name: 'my-store' });
  const r = await onboard('planetscale', io);
  const create = io.run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'database' && c.args[1] === 'create');
  const post = io.fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/createDatabaseSignature'));
  const logs = io._logs.join('\n');
  const iLog = io._logs.findIndex((l) => l.includes('PLACEMENT=aws:us-east-1'));
  return create.args[2] === 'my-store' && create.args[create.args.indexOf('--org') + 1] === 'solo-org'
    && post.path === `/accounts/${A1}/hyperdrive/integrationsOperations/planetScale/createDatabaseSignature`
    && r.placement === 'aws:us-east-1' && iLog >= 0
    && logs.includes(`CLOUDFLARE_ACCOUNT_ID=${A1}`) && logs.includes('PSCALE_ORG=solo-org') && logs.includes('PS_DB_NAME=my-store')
    && logs.indexOf('derived: PLACEMENT') < logs.indexOf('pscale: database create')
    && noSecret(io, r, 'psSecretPW');
});
await ok('onboard planetscale: more than one account stops before anything is created, and lists them', async () => {
  const io = derivIo({ list: [{ id: A1, name: 'One' }, { id: A2, name: 'Two' }] });
  let msg = '';
  try { await onboard('planetscale', io); } catch (e) { msg = e.message; }
  return msg.includes(A1) && msg.includes(A2) && !created(io);
});
await ok('onboard planetscale: more than one organization stops before anything is created, and lists them', async () => {
  const io = derivIo({ orgs: ['org-a', 'org-b'] });
  let msg = '';
  try { await onboard('planetscale', io); } catch (e) { msg = e.message; }
  return msg.includes('org-a, org-b') && !created(io);
});
await ok('onboard planetscale: zero organizations and zero accounts each stop before anything is created', async () => {
  const a = derivIo({ orgs: [] }), b = derivIo({ list: [] });
  const ra = await rejects(() => onboard('planetscale', a)), rb = await rejects(() => onboard('planetscale', b));
  return ra && rb && !created(a) && !created(b);
});
await ok('onboard planetscale: a region not in the table stops with no request at all; an explicit PLACEMENT wins over it', async () => {
  const a = derivIo({ env: { PS_REGION: 'mars-1' } });
  const stopped = await rejects(() => onboard('planetscale', a));
  const b = derivIo({ env: { PS_REGION: 'mars-1', PLACEMENT: 'aws:eu-west-1' } });
  const r = await onboard('planetscale', b);
  return stopped && a.fetchImpl.calls.length === 0 && a.run.calls.length === 0 && r.placement === 'aws:eu-west-1';
});
await ok('onboard planetscale: a database name PlanetScale would refuse stops before any request (PS_DB_NAME or the name)', async () => {
  const a = derivIo({ env: { PS_DB_NAME: 'Bad Name' } });
  const stopped = await rejects(() => onboard('planetscale', a));
  return stopped && a.fetchImpl.calls.length === 0 && a.run.calls.length === 0;
});
await ok('onboard planetscale: an explicit PS_DB_NAME, PSCALE_ORG and CLOUDFLARE account still win; nothing is derived or listed', async () => {
  const io = derivIo({ env: { PS_DB_NAME: 'chosen-db', PSCALE_ORG: 'given-org' }, noAcct: false });
  await onboard('planetscale', io);
  const create = io.run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'database' && c.args[1] === 'create');
  return create.args[2] === 'chosen-db' && create.args[create.args.indexOf('--org') + 1] === 'given-org'
    && !io.run.calls.some((c) => c.args[0] === 'org') && !io.fetchImpl.calls.some((c) => c.path.startsWith('/accounts?'))
    && !io._logs.some((l) => l.includes('PS_DB_NAME=') || l.includes('PSCALE_ORG='));
});
await ok('--out carries PLACEMENT (derived from the region) next to HYPERDRIVE_ID, SQL_MODE and PROVIDER', async () => {
  const dir = await outDir(), f = join(dir, 'onboard.env');
  const io = derivIo({ out: f });
  const r = await onboard('planetscale', io);
  const text = await readFile(f, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return text === `HYPERDRIVE_ID=${HEXID}\nSQL_MODE=${WP_SQL_MODE}\nPROVIDER=planetscale\nPLACEMENT=aws:us-east-1\nPS_ORG=solo-org\nPS_DATABASE=my-store\nMADE_BY=onboard\n` && r.placement === 'aws:us-east-1';
});
await ok('contractFile: PLACEMENT is checked at the write (a newline or a shell word is refused); absent when none is given', () => {
  const base = { hyperdrive_id: HEXID, sql_mode: WP_SQL_MODE, provider: 'planetscale' };
  return !contractFile(base).includes('PLACEMENT') && contractFile({ ...base, placement: 'gcp:us-central1' }).endsWith('PLACEMENT=gcp:us-central1\n')
    && throws(() => contractFile({ ...base, placement: 'aws:us-east-1\nEVIL=1' })) && throws(() => contractFile({ ...base, placement: '$(id)' })) && throws(() => contractFile({ ...base, placement: '' }));
});
await ok('contractFile (#1749): PS_ORG, PS_DATABASE and MADE_BY=onboard ride along for a database onboard made, each checked at the write; absent for any other provider', () => {
  const base = { hyperdrive_id: HEXID, sql_mode: WP_SQL_MODE, provider: 'planetscale' };
  return !contractFile(base).includes('MADE_BY') && !contractFile({ ...base, provider: 'azure' }).includes('PS_ORG')
    && contractFile({ ...base, ps_org: 'my-org', ps_database: 'db_1' }).endsWith('PS_ORG=my-org\nPS_DATABASE=db_1\nMADE_BY=onboard\n')
    && throws(() => contractFile({ ...base, ps_org: 'o\nEVIL=1', ps_database: 'd' })) && throws(() => contractFile({ ...base, ps_org: 'o', ps_database: '--force' }))
    && throws(() => contractFile({ ...base, ps_org: 'o' })) && throws(() => contractFile({ ...base, ps_org: '$(id)', ps_database: 'd' }));
});
await ok('contractFile (#2306): AZ_DATABASE, AZ_USER and MADE_BY=onboard for an Azure site, each checked at the write; never with a PlanetScale record', () => {
  const base = { hyperdrive_id: HEXID, sql_mode: '', provider: 'azure' };
  return contractFile({ ...base, az_database: 'wpsite', az_user: SITE_USER }).endsWith('AZ_DATABASE=wpsite\nAZ_USER=u0123456789abcdef\nMADE_BY=onboard\n')
    && !contractFile(base).includes('AZ_') && throws(() => contractFile({ ...base, az_database: 'wp_site', az_user: SITE_USER })) && throws(() => contractFile({ ...base, az_database: 'wpsite' }))
    && throws(() => contractFile({ ...base, az_database: 'wpsite\nEVIL=1', az_user: SITE_USER })) && throws(() => contractFile({ ...base, provider: 'external', az_database: 'wpsite', az_user: SITE_USER }))
    && throws(() => contractFile({ ...base, ps_org: 'o', ps_database: 'd', az_database: 'wpsite', az_user: SITE_USER }));
});

await ok('dry-run planetscale: shows the derived database name and placement, with no request', async () => {
  const io = makeIo({ env: {}, fetchImpl: fakeFetch(cfHandler), run: fakeRun(() => ({ code: 0 })), dryRun: true, name: 'my-store' });
  const r = await onboard('planetscale', io);
  return r.database === 'my-store' && r.placement === 'aws:us-east-1' && io.fetchImpl.calls.length === 0 && io.run.calls.length === 0;
});
await ok('derive placementFromHost (#1766): a PlanetScale direct host gives the region placement; the anycast host, an unknown region and a non-PlanetScale host do not', () => {
  const a = placementFromHost('us-east.connect.psdb.cloud'), b = placementFromHost('US-WEST.connect.psdb.cloud.');
  const any = placementFromHost('aws.connect.psdb.cloud'), unk = placementFromHost('mars-1.connect.psdb.cloud');
  const non = [placementFromHost('db.example.com'), placementFromHost('us-east.connect.psdb.cloud.example.com'), placementFromHost('a.b.connect.psdb.cloud'), placementFromHost(''), placementFromHost(undefined)];
  return a.value === 'aws:us-east-1' && b.value === 'aws:us-west-2' && !any.value && /not in the placement table/.test(any.stop) && !unk.value && !!unk.stop
    && non.every((x) => !x.value && !x.stop);
});

// ---- azure: VERIFY_IDENTITY with the DigiCert Global Root G2 CA (pagefeather#2371) ---------------------------------------
const FAKE_PEM = '-----BEGIN CERTIFICATE-----\nAAECAwQFBgcICQ==\n-----END CERTIFICATE-----\n'; // some other certificate: other bytes, other fingerprint
const caList = (items) => (m, p, b) => (m === 'GET' && p.split('?')[0].endsWith('/mtls_certificates')) ? { obj: { success: true, result: items, errors: [] } } : cfHandler(m, p, b);
await ok('azure CA: the vendored PEM has the DigiCert Global Root G2 fingerprint (the node X509 parser and the Web Crypto path agree)', async () =>
  new X509Certificate(AZURE_CA_PEM.trim()).fingerprint256 === AZURE_CA_SHA256 && (await pemFingerprints(AZURE_CA_PEM)).join() === AZURE_CA_SHA256
  && AZURE_CA_SHA256 === 'CB:3C:CB:B7:60:31:E5:E0:13:8F:8D:D3:9A:23:F9:DE:47:FF:C3:5E:43:C1:14:4C:EA:27:D4:6A:5A:B1:CB:5F');
await ok('azure CA: a CA with the right fingerprint is reused (any name), nothing is uploaded, and the create body carries the mtls fields', async () => {
  const fetchImpl = fakeFetch(caList([{ id: 'ca00000000000000000000000000beef', name: 'someone-elses-name', ca: true, certificates: AZURE_CA_PEM }]));
  const io = makeIo({ env: azEnv(), fetchImpl, run: siteDbRun() });
  await onboard('azure', io);
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return !fetchImpl.calls.some((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates'))
    && post.body.mtls.ca_certificate_id === 'ca00000000000000000000000000beef' && post.body.mtls.sslmode === 'VERIFY_IDENTITY' && post.body.caching.disabled === true;
});
await ok('azure CA: a CA with another fingerprint is NOT reused: the vendored PEM is uploaded as pagefeather-azure-digicert-g2, ca true, and its id is used', async () => {
  const fetchImpl = fakeFetch(caList([{ id: 'ca00000000000000000000000000dead', name: AZURE_CA_NAME, ca: true, certificates: FAKE_PEM }]));
  await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run: siteDbRun() }));
  const up = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates'));
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return up && up.body.name === AZURE_CA_NAME && up.body.ca === true && (await pemFingerprints(up.body.certificates)).join() === AZURE_CA_SHA256
    && post.body.mtls.ca_certificate_id === CA_ID && post.body.mtls.sslmode === 'VERIFY_IDENTITY';
});
await ok('azure CA: a matching certificate that is not a CA (ca false) is not reused; no list at all uploads', async () => {
  const fetchImpl = fakeFetch(caList([{ id: 'ca00000000000000000000000000f00d', name: 'x', ca: false, certificates: AZURE_CA_PEM }]));
  await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run: siteDbRun() }));
  return fetchImpl.calls.some((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates'));
});
await ok('azure CA: a token without the permission stops BEFORE site_db.py makes a database, and the error names the permission', async () => {
  const fetchImpl = fakeFetch((m, p, b) => (p.split('?')[0].endsWith('/mtls_certificates') ? { status: 403, obj: { success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null } } : cfHandler(m, p, b)));
  const run = siteDbRun();
  let m = '';
  try { await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run })); } catch (e) { m = e.message; }
  return /SSL and Certificates, Write/.test(m) && !/permission, read and edit/.test(m) && run.calls.length === 0 && !fetchImpl.calls.some((c) => c.path.endsWith('/hyperdrive/configs'));
});
await ok('azure CA: a CA on PAGE 2 of the list is found (result_info is followed); a miss on page 1 does not upload a duplicate', async () => {
  const filler = Array.from({ length: 50 }, (_, i) => ({ id: `f${i}`, name: `f${i}`, ca: true, certificates: FAKE_PEM }));
  const fetchImpl = fakeFetch((m, p, b) => {
    if (m === 'GET' && p.split('?')[0].endsWith('/mtls_certificates')) {
      const page = Number(/page=(\d+)/.exec(p)[1]);
      return { obj: { success: true, result: page === 1 ? filler : [{ id: 'ca00000000000000000000000000cafe', name: 'x', ca: true, certificates: AZURE_CA_PEM }], result_info: { page, per_page: 50, total_pages: 2, total_count: 51 }, errors: [] } };
    }
    return cfHandler(m, p, b);
  });
  await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run: siteDbRun() }));
  const gets = fetchImpl.calls.filter((c) => c.method === 'GET' && c.path.includes('/mtls_certificates'));
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return gets.length === 2 && /page=1/.test(gets[0].path) && /page=2/.test(gets[1].path) && post.body.mtls.ca_certificate_id === 'ca00000000000000000000000000cafe'
    && !fetchImpl.calls.some((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates'));
});
await ok('azure CA: a certificate text that holds the root AND another certificate is not reused (exactly one certificate, exactly the root)', async () => {
  const fetchImpl = fakeFetch(caList([{ id: 'ca00000000000000000000000000b00b', name: 'bundle', ca: true, certificates: `${AZURE_CA_PEM.trim()}\n${FAKE_PEM}` }]));
  await onboard('azure', makeIo({ env: azEnv(), fetchImpl, run: siteDbRun() }));
  const post = fetchImpl.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return (await pemFingerprints(`${AZURE_CA_PEM.trim()}\n${FAKE_PEM}`)).length === 2
    && fetchImpl.calls.some((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates')) && post.body.mtls.ca_certificate_id === CA_ID;
});
await ok('azure CA: the out file and the log carry no certificate text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-out-')), f = join(dir, 'o.env');
  const io = makeIo({ env: azEnv(), fetchImpl: fakeFetch(cfHandler), run: siteDbRun(), out: f });
  await onboard('azure', io);
  const text = await readFile(f, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return !/BEGIN CERTIFICATE|ca_certificate|sslmode/i.test(text) && !io._logs.join('\n').includes('BEGIN CERTIFICATE');
});
await ok('azure REUSE: a config without VERIFY_IDENTITY gets one note line and is not changed; one with it gets none', async () => {
  const id = 'fedcba9876543210fedcba9876543210';
  const mk = (mtls) => fakeFetch((m, p, b) => (m === 'GET' && p.includes('/hyperdrive/configs/')) ? { obj: { success: true, result: { id, origin: { host: AZ_HOST, database: 'wpsite', user: SITE_USER }, ...(mtls ? { mtls } : {}) }, errors: [] } } : cfHandler(m, p, b));
  const f1 = mk(null), io1 = makeIo({ env: { HYPERDRIVE_ID: id, PLACEMENT: AZ_PLACEMENT }, fetchImpl: f1, run: siteDbRun() });
  await onboard('azure', io1);
  const f2 = mk({ ca_certificate_id: 'x', sslmode: 'VERIFY_IDENTITY' }), io2 = makeIo({ env: { HYPERDRIVE_ID: id, PLACEMENT: AZ_PLACEMENT }, fetchImpl: f2, run: siteDbRun() });
  await onboard('azure', io2);
  const notes = (io) => io._logs.filter((l) => /does not use VERIFY_IDENTITY/.test(l)).length;
  return notes(io1) === 1 && notes(io2) === 0 && [f1, f2].every((f) => f.calls.every((c) => c.method === 'GET'));
});

// ---- azure TLS upgrade of an existing config (pagefeather#2380) ----
const UP_ID = 'fedcba9876543210fedcba9876543210';
// A stateful CF mock: one config (mtls, host), a CA list, and knobs for the PATCH.
function upgradeMock(o = {}) {
  const { mtls = null, caList = [], patchStatus = 200, patchApplies = true } = o;
  const host = 'host' in o ? o.host : AZ_HOST; // an explicit undefined must stay undefined (the origin has no host key)
  const st = { mtls, patched: [] };
  const f = fakeFetch((m, p, b) => {
    if (m === 'GET' && p.includes('/hyperdrive/configs/')) return { obj: { success: true, result: { id: UP_ID, origin: { host, database: 'wpsite', user: SITE_USER }, ...(st.mtls ? { mtls: st.mtls } : {}) }, errors: [] } };
    if (m === 'PATCH' && p.endsWith(`/hyperdrive/configs/${UP_ID}`)) {
      st.patched.push(b);
      if (patchStatus !== 200) return { status: patchStatus, obj: { success: false, result: null, errors: [{ code: 2010, message: 'patch refused' }] } };
      if (patchApplies) st.mtls = b.mtls;
      return { obj: { success: true, result: { id: UP_ID, mtls: st.mtls }, errors: [] } };
    }
    if (m === 'GET' && p.split('?')[0].endsWith('/mtls_certificates')) return { obj: { success: true, result: caList, errors: [] } };
    return cfHandler(m, p, b);
  });
  f.st = st;
  return f;
}
const G2_CA = { id: 'ca0000000000000000000000000000aa', ca: true, certificates: AZURE_CA_PEM };
const upIo = (fetchImpl, over = {}) => makeIo({ env: { HYPERDRIVE_ID: UP_ID, PLACEMENT: AZ_PLACEMENT }, fetchImpl, run: siteDbRun(), ...over });
await ok('azure TLS upgrade: without the opt-in nothing is written (note only); with --tls-upgrade parseArgs accepts it for azure only', async () => {
  const f = upgradeMock();
  await onboard('azure', upIo(f));
  return f.calls.every((c) => c.method === 'GET') && parseArgs(['azure', '--tls-upgrade']).opts.tlsUpgrade === true
    && throws(() => parseArgs(['external', '--tls-upgrade'])) && throws(() => parseArgs(['azure', '--check', '--tls-upgrade']));
});
await ok('azure TLS upgrade: no-op when the config already has VERIFY_IDENTITY with the G2 CA (no PATCH, no upload)', async () => {
  const f = upgradeMock({ mtls: { ca_certificate_id: G2_CA.id, sslmode: 'VERIFY_IDENTITY' }, caList: [G2_CA] });
  const io = { ...upIo(f), tlsUpgrade: true };
  await onboard('azure', io);
  return !f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST') && io._logs.some((l) => /already uses VERIFY_IDENTITY/.test(l));
});
await ok('azure TLS upgrade: VERIFY_IDENTITY with a CA that is NOT the G2 root is upgraded, not skipped', async () => {
  const f = upgradeMock({ mtls: { ca_certificate_id: 'otherca', sslmode: 'VERIFY_IDENTITY' }, caList: [G2_CA] });
  await onboard('azure', { ...upIo(f), tlsUpgrade: true });
  return f.st.patched.length === 1 && f.st.patched[0].mtls.ca_certificate_id === G2_CA.id;
});
await ok('azure TLS upgrade: refuses a non-Azure host before any PATCH or upload', async () => {
  const f = upgradeMock({ host: 'db.example.com' });
  let m = null;
  try { await onboard('azure', { ...upIo(f), tlsUpgrade: true }); } catch (e) { m = e.message; }
  return /not an Azure MySQL host/.test(m || '') && !f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST');
});
await ok('azure TLS upgrade: the PATCH body is { mtls } only, with no password, origin or any other key; the CA is REUSED (no upload)', async () => {
  const f = upgradeMock({ caList: [G2_CA] });
  const io = { ...upIo(f, { env: { HYPERDRIVE_ID: UP_ID, PLACEMENT: AZ_PLACEMENT, AZ_MYSQL_ADMIN_PASSWORD: ADMIN_PW } }), tlsUpgrade: true };
  const r = await onboard('azure', io);
  const body = f.st.patched[0];
  return Object.keys(body).join() === 'mtls' && Object.keys(body.mtls).sort().join() === 'ca_certificate_id,sslmode'
    && !/password/i.test(JSON.stringify(body)) && !JSON.stringify(f.calls).includes(ADMIN_PW)
    && body.mtls.ca_certificate_id === G2_CA.id && body.mtls.sslmode === 'VERIFY_IDENTITY'
    && !f.calls.some((c) => c.method === 'POST') && r.reused === true && io._logs.some((l) => /upgraded to VERIFY_IDENTITY.*reused/.test(l));
});
await ok('azure TLS upgrade: with no CA on the account it uploads the vendored one once, then PATCHes it', async () => {
  const f = upgradeMock();
  await onboard('azure', { ...upIo(f), tlsUpgrade: true });
  const posts = f.calls.filter((c) => c.method === 'POST');
  return posts.length === 1 && posts[0].path.endsWith('/mtls_certificates') && f.st.patched[0].mtls.ca_certificate_id === CA_ID;
});
await ok('azure TLS upgrade: a read-back that does not show VERIFY_IDENTITY throws and claims no success', async () => {
  const f = upgradeMock({ caList: [G2_CA], patchApplies: false });
  const io = { ...upIo(f), tlsUpgrade: true };
  let m = null;
  try { await onboard('azure', io); } catch (e) { m = e.message; }
  return /did not take/.test(m || '') && !io._logs.some((l) => /upgraded to/.test(l));
});
await ok('azure TLS upgrade: a PATCH failure surfaces the Cloudflare error and claims no success', async () => {
  const f = upgradeMock({ caList: [G2_CA], patchStatus: 400 });
  const io = { ...upIo(f), tlsUpgrade: true };
  let m = null;
  try { await onboard('azure', io); } catch (e) { m = e.message; }
  return /patchHyperdriveMtls/.test(m || '') && /patch refused|2010/.test(m || '') && !io._logs.some((l) => /upgraded to/.test(l));
});
await ok('azure TLS upgrade: the dry run states the plan and makes no request', async () => {
  const f = upgradeMock();
  const r = await onboard('azure', { ...upIo(f, { dryRun: true }), tlsUpgrade: true });
  return r.dryRun === true && r.tls_upgrade === true && /PATCH only the mtls/.test(r.note) && f.calls.length === 0;
});
await ok('azure TLS upgrade: refused without HYPERDRIVE_ID or for another provider', async () => {
  const a = await rejects(() => onboard('azure', { ...makeIo({ env: azEnv(), fetchImpl: fakeFetch(cfHandler), run: siteDbRun() }), tlsUpgrade: true }));
  const b = await rejects(() => onboard('external', { ...makeIo({ env: { MYSQL_HOST: 'h', MYSQL_USER: 'u', MYSQL_PASSWORD: 'p', MYSQL_DATABASE: 'd' }, fetchImpl: fakeFetch(cfHandler) }), tlsUpgrade: true }));
  return a && b;
});

const awsEnv = {
  MYSQL_HOST: 'wp.cluster-abc123.us-east-1.rds.amazonaws.com', MYSQL_DATABASE: 'wordpress',
  MYSQL_USER: 'wpuser', MYSQL_PASSWORD: 'fixture-aws-password',
  MYSQL_PORT: '3307', MYSQL_CA_CERTIFICATE_ID: '01234567-89ab-cdef-0123-456789abcdef',
};
await ok('AWS onboarding creates only a MySQL Hyperdrive config with verified TLS', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = fakeRun();
  const io = makeIo({ env: awsEnv, fetchImpl, run });
  const r = await onboard('aws', io);
  const body = fetchImpl.calls[0]?.body;
  return r.provider === 'aws' && r.sql_mode === '' && fetchImpl.calls.length === 1 && run.calls.length === 0
    && body.origin.scheme === 'mysql' && body.origin.port === 3307 && body.caching.disabled === true
    && body.mtls.sslmode === 'VERIFY_IDENTITY' && body.mtls.ca_certificate_id === awsEnv.MYSQL_CA_CERTIFICATE_ID
    && !io._logs.join(' ').includes(awsEnv.MYSQL_PASSWORD);
});
await ok('AWS refuses invalid connection inputs before any request', async () => {
  for (const overrides of [{ MYSQL_CA_CERTIFICATE_ID: '' }, { MYSQL_PORT: '65536' }, { MYSQL_HOST: 'wp.cluster-ro-abc123.us-east-1.rds.amazonaws.com' }, { MYSQL_ACCESS_CLIENT_ID: 'access-fixture' }]) {
    const fetchImpl = fakeFetch(cfHandler);
    if (!(await rejects(() => onboard('aws', makeIo({ env: { ...awsEnv, ...overrides }, fetchImpl, run: fakeRun() })))) || fetchImpl.calls.length) return false;
  }
  return true;
});
await ok('Cloud SQL onboarding verifies the database CA when using a public IP', async () => {
  const env = { ...awsEnv, MYSQL_HOST: '203.0.113.10', MYSQL_PORT: '' };
  const fetchImpl = fakeFetch(cfHandler);
  const r = await onboard('gcp', makeIo({ env, fetchImpl, run: fakeRun() }));
  const body = fetchImpl.calls[0].body;
  return r.provider === 'gcp' && r.sql_mode === '' && fetchImpl.calls.length === 1
    && body.origin.host === env.MYSQL_HOST && body.origin.port === 3306
    && body.mtls.sslmode === 'VERIFY_CA' && body.mtls.ca_certificate_id === env.MYSQL_CA_CERTIFICATE_ID;
});
await ok('Cloud SQL DNS onboarding and its dry run use VERIFY_IDENTITY', async () => {
  const env = { ...awsEnv, MYSQL_HOST: 'mysql.example.com' };
  const fetchImpl = fakeFetch(cfHandler);
  const plan = await onboard('gcp', makeIo({ env, fetchImpl, run: fakeRun(), dryRun: true }));
  if (plan.tls !== 'VERIFY_IDENTITY' || fetchImpl.calls.length !== 0) return false;
  await onboard('gcp', makeIo({ env, fetchImpl, run: fakeRun() }));
  const body = fetchImpl.calls[0]?.body;
  return body?.origin.host === env.MYSQL_HOST && body.mtls.sslmode === 'VERIFY_IDENTITY'
    && body.mtls.ca_certificate_id === env.MYSQL_CA_CERTIFICATE_ID;
});

// ---- azure TLS upgrade: host check and AZ_TLS_UPGRADE (pagefeather#2399) ----
// One anchored AZ_HOST_RE everywhere. Privatelink names (x.privatelink.mysql.database.azure.com) are REFUSED: one label only.
// Upper case is REFUSED too: the API stores the name as given, and this door makes lower case names.
// Labels are srv1, never one character: AZ_HOST_RE needs 2 or more, so a one-letter label would be refused for the wrong reason.
const BAD_HOSTS = [
  ['suffix then a dot-label', 'srv1.mysql.database.azure.com.evil'], ['trailing dot', 'srv1.mysql.database.azure.com.'],
  ['port', 'srv1.mysql.database.azure.com:3306'], ['userinfo', 'u@srv1.mysql.database.azure.com'],
  ['path', 'evil.example/srv1.mysql.database.azure.com'], ['fragment', 'evil.example#.mysql.database.azure.com'],
  ['no dot before suffix', 'srvmysql.database.azure.com'], ['bare suffix', 'mysql.database.azure.com'],
  ['bare suffix, leading dot', '.mysql.database.azure.com'], ['trailing newline', 'srv1.mysql.database.azure.com\n'],
  ['trailing space', 'srv1.mysql.database.azure.com '], ['multi-label', 'a.srv1.mysql.database.azure.com'],
  ['privatelink', 'srv1.privatelink.mysql.database.azure.com'], ['upper case', 'SRV1.MYSQL.DATABASE.AZURE.COM'],
  ['null', null], ['undefined', undefined], ['array', ['srv1.mysql.database.azure.com']],
];
for (const [label, host] of BAD_HOSTS) {
  await ok(`azure TLS upgrade host refusal: ${label}: upgradeAzureTls makes exactly one GET; through onboard only GETs; no PATCH, no CA upload`, async () => {
    const f = upgradeMock({ host, caList: [G2_CA] });
    let m = null;
    try { await upgradeAzureTls({ token: 'TOKEN', acct: 'ACCT', fetchImpl: f }, UP_ID); } catch (e) { m = e.message; }
    const direct = /not an Azure MySQL host/.test(m || '') && f.calls.length === 1 && f.calls[0].method === 'GET' && f.st.patched.length === 0;
    const g = upgradeMock({ host, caList: [G2_CA] });
    let m2 = null;
    try { await onboard('azure', { ...upIo(g), tlsUpgrade: true }); } catch (e) { m2 = e.message; }
    return direct && /not an Azure MySQL host/.test(m2 || '') && g.calls.length > 0 && g.calls.every((c) => c.method === 'GET') && g.st.patched.length === 0;
  });
}
await ok('azure TLS upgrade host: a plain <server>.mysql.database.azure.com is accepted (the regex is not just closed)', async () => {
  const f = upgradeMock({ host: 'srv-1.mysql.database.azure.com', caList: [G2_CA] });
  await onboard('azure', { ...upIo(f), tlsUpgrade: true });
  return f.st.patched.length === 1 && AZ_HOST_RE.test('srv-1.mysql.database.azure.com');
});

// AZ_TLS_UPGRADE with main(): the merged env value is read in main, before the preflight and before any request.
async function runMain(argv, env) {
  const realFetch = globalThis.fetch, realLog = console.log, realErr = console.error, realExit = process.exitCode;
  let calls = 0, printed = 0, err = null;
  globalThis.fetch = async () => { calls++; return { status: 401, ok: false, text: async () => '{"success":false,"result":null,"errors":[]}' }; };
  console.log = () => { printed++; }; console.error = () => {};
  try { await main(argv, env); } catch (e) { err = e.message; }
  finally { globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; process.exitCode = realExit; }
  return { calls, printed, err };
}
const AZ_CHECK_ENV = { PATH: process.env.PATH, AZ_MYSQL_HOST: AZ_HOST, CLOUDFLARE_API_TOKEN: 'TOKEN', CLOUDFLARE_ACCOUNT_ID: 'ACCT' };
await ok('AZ_TLS_UPGRADE=1 with --check is refused, naming AZ_TLS_UPGRADE, with zero fetch calls and no report', async () => {
  const r = await runMain(['azure', '--check'], { ...AZ_CHECK_ENV, AZ_TLS_UPGRADE: '1' });
  return /AZ_TLS_UPGRADE/.test(r.err || '') && /--check/.test(r.err) && r.calls === 0 && r.printed === 0;
});
for (const [label, v] of [['unset', undefined], ['empty', ''], ['0', '0']]) {
  await ok(`AZ_TLS_UPGRADE ${label} with --check runs the check (a report is printed)`, async () => {
    const env = { ...AZ_CHECK_ENV }; if (v !== undefined) env.AZ_TLS_UPGRADE = v;
    const r = await runMain(['azure', '--check'], env);
    return r.err === null && r.printed === 1 && resolveTlsUpgrade({ check: true }, env) === false;
  });
}
for (const v of ['true', 'yes', ' 1', '1 ', '01', 'on']) {
  await ok(`AZ_TLS_UPGRADE=${JSON.stringify(v)} is refused (only unset, empty, 0 or 1), with or without --check, zero fetch calls`, async () => {
    const a = await runMain(['azure', '--check'], { ...AZ_CHECK_ENV, AZ_TLS_UPGRADE: v });
    const b = await runMain(['azure', '--name', 'wp-site'], { ...AZ_CHECK_ENV, HYPERDRIVE_ID: UP_ID, AZ_TLS_UPGRADE: v });
    return [a, b].every((r) => /AZ_TLS_UPGRADE must be unset, empty, 0 or 1/.test(r.err || '') && r.calls === 0 && r.printed === 0);
  });
}
await ok('AZ_TLS_UPGRADE=1 turns the upgrade on (env form); the flag still works; both off by default', async () => {
  return resolveTlsUpgrade({}, { AZ_TLS_UPGRADE: '1' }) === true && resolveTlsUpgrade({ tlsUpgrade: true }, {}) === true
    && resolveTlsUpgrade({}, {}) === false && resolveTlsUpgrade({}, { AZ_TLS_UPGRADE: '0' }) === false;
});
await ok('AZ_TLS_UPGRADE=1 left exported makes onboard planetscale throw (loud, never silent), with zero fetch calls', async () => {
  const r = await runMain(['planetscale', '--name', 'wp-site'], { PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: 'TOKEN', CLOUDFLARE_ACCOUNT_ID: 'ACCT', AZ_TLS_UPGRADE: '1' });
  const f = fakeFetch(cfHandler);
  const direct = await rejects(() => onboard('planetscale', { ...makeIo({ env: {}, fetchImpl: f }), tlsUpgrade: true }));
  return /AZ_TLS_UPGRADE=1 is for the azure provider only/.test(r.err || '') && r.calls === 0 && direct && f.calls.length === 0;
});

// ---- planetscale TLS: ISRG Root X1 with VERIFY_IDENTITY (pagefeather#3103) ----
const PS_HOST = 'us-east.connect.psdb.cloud';
const X1_CA = { id: 'ca0000000000000000000000000000x1', ca: true, certificates: PS_CA_PEM };
const G2_ON_ACCT = { id: 'ca0000000000000000000000000000g2', ca: true, certificates: AZURE_CA_PEM };
const psNewIo = (fetchImpl, run = psRun(), out) => makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'wp-site' }, fetchImpl, run, out });
const psUpIo = (fetchImpl, run = psRun(), out) => ({ ...makeIo({ env: { HYPERDRIVE_ID: UP_ID }, fetchImpl, run, out }), tlsUpgrade: true });
await ok('planetscale CA: the vendored PEM is ISRG Root X1, pinned 96BCEC06...08C6 (the node X509 parser and the Web Crypto path agree)', async () => {
  const x = new X509Certificate(PS_CA_PEM.trim());
  return x.fingerprint256 === PS_CA_SHA256 && (await pemFingerprints(PS_CA_PEM)).join() === PS_CA_SHA256
    && PS_CA_SHA256.replace(/:/g, '').toLowerCase() === '96bcec06264976f37460779acf28c5a7cfe8a3c0aae11a8ffcee05c0bddf08c6'
    && x.subject.includes('CN=ISRG Root X1') && x.ca === true && PS_CA_NAME === 'pagefeather-isrg-root-x1';
});
await ok('planetscale new config: no CA on the account uploads X1 once (ca true), BEFORE pscale makes the database; the create body has mtls VERIFY_IDENTITY with that id', async () => {
  const run = psRun();
  let runCallsAtUpload = null;
  const f = fakeFetch((m, p, b) => { if (m === 'POST' && p.endsWith('/mtls_certificates')) runCallsAtUpload = run.calls.length; return cfHandler(m, p, b); });
  await onboard('planetscale', psNewIo(f, run));
  const up = f.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates'));
  const post = f.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return up.length === 1 && up[0].body.name === PS_CA_NAME && up[0].body.ca === true && (await pemFingerprints(up[0].body.certificates)).join() === PS_CA_SHA256
    && runCallsAtUpload === 0 && run.calls.some((c) => c.cmd === 'pscale' && c.args[0] === 'database')
    && JSON.stringify(post.body.mtls) === JSON.stringify({ ca_certificate_id: CA_ID, sslmode: 'VERIFY_IDENTITY' }) && post.body.caching.disabled === true;
});
await ok('planetscale new config: an X1 CA on the account (any name) is REUSED; the G2 CA next to it is not used; nothing is uploaded', async () => {
  const f = fakeFetch(caList([G2_ON_ACCT, { ...X1_CA, name: 'someone-elses-name' }]));
  await onboard('planetscale', psNewIo(f));
  const post = f.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return !f.calls.some((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates')) && post.body.mtls.ca_certificate_id === X1_CA.id && post.body.mtls.sslmode === 'VERIFY_IDENTITY';
});
await ok('planetscale new config: only the G2 CA on the account is NOT reused for PlanetScale (X1 is uploaded)', async () => {
  const f = fakeFetch(caList([G2_ON_ACCT]));
  await onboard('planetscale', psNewIo(f));
  const post = f.calls.find((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
  return f.calls.some((c) => c.method === 'POST' && c.path.endsWith('/mtls_certificates')) && post.body.mtls.ca_certificate_id === CA_ID;
});
await ok('planetscale new config: a token without SSL and Certificates stops BEFORE the signature or pscale makes a (billed) database, and names the permission', async () => {
  const run = psRun();
  const f = fakeFetch((m, p, b) => (p.split('?')[0].endsWith('/mtls_certificates') ? { status: 403, obj: { success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null } } : cfHandler(m, p, b)));
  let msg = null;
  try { await onboard('planetscale', psNewIo(f, run)); } catch (e) { msg = e.message; }
  return /SSL and Certificates, Write/.test(msg || '') && run.calls.length === 0 && !f.calls.some((c) => c.path.endsWith('/createDatabaseSignature') || c.path.endsWith('/hyperdrive/configs'));
});
await ok('planetscale TLS upgrade: parseArgs takes --tls-upgrade for planetscale (and still refuses it for external and with --check)', async () =>
  parseArgs(['planetscale', '--tls-upgrade']).opts.tlsUpgrade === true && throws(() => parseArgs(['vultr', '--tls-upgrade'])) && throws(() => parseArgs(['planetscale', '--check', '--tls-upgrade'])));
await ok('planetscale TLS upgrade: needs HYPERDRIVE_ID; without it nothing is called', async () => {
  const f = fakeFetch(cfHandler);
  const threw = await rejects(() => onboard('planetscale', { ...makeIo({ env: {}, fetchImpl: f, run: psRun() }), tlsUpgrade: true }));
  return threw && f.calls.length === 0;
});
await ok('planetscale TLS upgrade: mtls {} (the common-thread-ps shape) is PATCHed with { mtls } only to X1 + VERIFY_IDENTITY; no pscale, no signature, no config create, no PS_ORG or MADE_BY in --out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ps-up-'));
  const out = join(dir, 'onboard.env');
  const f = upgradeMock({ host: PS_HOST, mtls: {}, caList: [X1_CA] });
  const run = psRun();
  const io = psUpIo(f, run, out);
  const r = await onboard('planetscale', io);
  const text = await readFile(out, 'utf8');
  await rm(dir, { recursive: true, force: true });
  const body = f.st.patched[0];
  return f.st.patched.length === 1 && Object.keys(body).join() === 'mtls' && JSON.stringify(body.mtls) === JSON.stringify({ ca_certificate_id: X1_CA.id, sslmode: 'VERIFY_IDENTITY' })
    && run.calls.length === 0 && !f.calls.some((c) => c.method === 'POST') && r.reused === true && r.hyperdrive_id === UP_ID
    && text.includes(`HYPERDRIVE_ID=${UP_ID}\n`) && text.includes('PROVIDER=planetscale\n') && !/PS_ORG|PS_DATABASE|MADE_BY/.test(text)
    && io._logs.some((l) => /upgraded to VERIFY_IDENTITY.*reused/.test(l));
});
await ok('planetscale TLS upgrade: no-op when already VERIFY_IDENTITY with the X1 CA (no PATCH, no upload)', async () => {
  const f = upgradeMock({ host: PS_HOST, mtls: { ca_certificate_id: X1_CA.id, sslmode: 'VERIFY_IDENTITY' }, caList: [X1_CA] });
  const io = psUpIo(f);
  await onboard('planetscale', io);
  return !f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST') && io._logs.some((l) => /already uses VERIFY_IDENTITY with the ISRG Root X1/.test(l));
});
await ok('planetscale TLS upgrade: VERIFY_IDENTITY with the G2 CA (wrong root for PlanetScale) is upgraded to X1, not skipped', async () => {
  const f = upgradeMock({ host: PS_HOST, mtls: { ca_certificate_id: G2_ON_ACCT.id, sslmode: 'VERIFY_IDENTITY' }, caList: [G2_ON_ACCT, X1_CA] });
  await onboard('planetscale', psUpIo(f));
  return f.st.patched.length === 1 && f.st.patched[0].mtls.ca_certificate_id === X1_CA.id;
});
await ok('planetscale TLS upgrade: no X1 on the account uploads it once, then PATCHes that id', async () => {
  const f = upgradeMock({ host: PS_HOST });
  await onboard('planetscale', psUpIo(f));
  const posts = f.calls.filter((c) => c.method === 'POST');
  return posts.length === 1 && posts[0].path.endsWith('/mtls_certificates') && posts[0].body.name === PS_CA_NAME && f.st.patched[0].mtls.ca_certificate_id === CA_ID;
});
await ok('planetscale TLS upgrade: refuses an Azure host, a look-alike and a missing host before any PATCH or upload; the azure upgrade refuses a PlanetScale host', async () => {
  const bad = [AZ_HOST, 'us-east.connect.psdb.cloud.example.com', 'evil-psdb.cloud', 'connect.psdb.cloud', 'US-EAST.connect.psdb.cloud', 'us-east.connect.psdb.cloud.', undefined];
  for (const host of bad) {
    const f = upgradeMock({ host });
    let m = null;
    try { await onboard('planetscale', psUpIo(f)); } catch (e) { m = e.message; }
    if (!/not a PlanetScale host/.test(m || '') || f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST')) return false;
  }
  const f = upgradeMock({ host: PS_HOST });
  const azRefused = await rejects(() => upgradeAzureTls({ acct: 'ACCT', token: 'TOKEN', fetchImpl: f }, UP_ID));
  return azRefused && !f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST') && PS_HOST_RE.test(PS_HOST) && PS_HOST_RE.test('aws.connect.psdb.cloud');
});
await ok('planetscale TLS upgrade: a read-back that does not show X1 + VERIFY_IDENTITY throws and claims no success', async () => {
  const f = upgradeMock({ host: PS_HOST, caList: [X1_CA], patchApplies: false });
  const io = psUpIo(f);
  let m = null;
  try { await onboard('planetscale', io); } catch (e) { m = e.message; }
  return /upgradePlanetscaleTls.*did not take/.test(m || '') && !io._logs.some((l) => /upgraded to/.test(l));
});
await ok('planetscale TLS upgrade: a PATCH failure surfaces the Cloudflare error and claims no success', async () => {
  const f = upgradeMock({ host: PS_HOST, caList: [X1_CA], patchStatus: 400 });
  const io = psUpIo(f);
  let m = null;
  try { await upgradePlanetscaleTls({ acct: 'ACCT', token: 'TOKEN', fetchImpl: f }, UP_ID); } catch (e) { m = e.message; }
  return /patchHyperdriveMtls/.test(m || '') && /2010/.test(m || '');
});
await ok('planetscale TLS upgrade: --dry-run makes no request and the plan says tls_upgrade with the X1 CA', async () => {
  const f = fakeFetch(cfHandler);
  const r = await onboard('planetscale', { ...makeIo({ env: { HYPERDRIVE_ID: UP_ID }, fetchImpl: f, dryRun: true }), tlsUpgrade: true });
  return f.calls.length === 0 && r.dryRun === true && r.tls_upgrade === true && r.reuse_hyperdrive_id === UP_ID && /ISRG Root X1/.test(r.note);
});


// ---- pagefeather#3111: HYPERDRIVE_ID without --tls-upgrade is a refusal, never a billed create ----
await ok('#3111 reproduction: env -i PATH HYPERDRIVE_ID=... onboard.mjs planetscale --name wp-x --dry-run exits 2, names --tls-upgrade, prints no create plan', () => {
  const r = spawnSync(process.execPath, [join(repoRoot, 'deploy/onboard/onboard.mjs'), 'planetscale', '--name', 'wp-x', '--dry-run'],
    { env: { PATH: process.env.PATH, HYPERDRIVE_ID: '00000000000000000000000000000001' }, encoding: 'utf8' });
  return r.status === 2 && /--tls-upgrade/.test(r.stderr) && /HYPERDRIVE_ID/.test(r.stderr) && !/pscale database\+password create/.test(r.stdout + r.stderr) && r.stdout.trim() === '';
});
await ok('#3111: planetscale with HYPERDRIVE_ID and no --tls-upgrade stops before any request: zero fetch calls and zero pscale calls, for a real run and for --dry-run', async () => {
  for (const dryRun of [false, true]) {
    const f = fakeFetch(cfHandler), run = psRun();
    let e = null;
    try { await onboard('planetscale', makeIo({ env: { HYPERDRIVE_ID: UP_ID, PSCALE_ORG: 'org', PS_DB_NAME: 'wp-site' }, fetchImpl: f, run, dryRun })); } catch (x) { e = x; }
    if (!e || e.exitCode !== 2 || !/--tls-upgrade/.test(e.message) || f.calls.length !== 0 || run.calls.length !== 0) return false;
  }
  return true;
});

// ---- pagefeather#3121: an empty HYPERDRIVE_ID, or --name/--out that takes the next flag, never reaches the billed create ----
await ok('#3121 reproduction: env -i PATH HYPERDRIVE_ID= onboard.mjs planetscale --name wp-x --dry-run exits 2, says HYPERDRIVE_ID is empty, prints no create plan', () => {
  const r = spawnSync(process.execPath, [join(repoRoot, 'deploy/onboard/onboard.mjs'), 'planetscale', '--name', 'wp-x', '--dry-run'],
    { env: { PATH: process.env.PATH, HYPERDRIVE_ID: '' }, encoding: 'utf8' });
  return r.status === 2 && /HYPERDRIVE_ID is set but empty/.test(r.stderr) && !/pscale database\+password create/.test(r.stdout + r.stderr) && r.stdout.trim() === '';
});
await ok('#3121: planetscale with HYPERDRIVE_ID set but empty stops before any request: zero fetch calls and zero pscale calls, real run and --dry-run, with or without --tls-upgrade', async () => {
  for (const dryRun of [false, true]) {
    for (const tlsUpgrade of [false, true]) {
      const f = fakeFetch(cfHandler), run = psRun();
      let e = null;
      try { await onboard('planetscale', { ...makeIo({ env: { HYPERDRIVE_ID: '', PSCALE_ORG: 'org', PS_DB_NAME: 'wp-site' }, fetchImpl: f, run, dryRun }), tlsUpgrade }); } catch (x) { e = x; }
      if (!e || f.calls.length !== 0 || run.calls.length !== 0) return false;
      // without the flag it is the #3121 refusal (exit 2); with it the existing --tls-upgrade rule stops the run, as before
      if (!tlsUpgrade && (e.exitCode !== 2 || !/HYPERDRIVE_ID is set but empty/.test(e.message))) return false;
      if (tlsUpgrade && !/needs the azure or planetscale provider and HYPERDRIVE_ID/.test(e.message)) return false;
    }
  }
  return true;
});
await ok('#3121 reproduction: env -i PATH onboard.mjs planetscale --dry-run --name wp-x --out --tls-upgrade exits 2 and prints no create plan', () => {
  const r = spawnSync(process.execPath, [join(repoRoot, 'deploy/onboard/onboard.mjs'), 'planetscale', '--dry-run', '--name', 'wp-x', '--out', '--tls-upgrade'],
    { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  return r.status === 2 && /--out needs a value/.test(r.stderr) && !/pscale database\+password create/.test(r.stdout + r.stderr) && r.stdout.trim() === '';
});
await ok('#3121: --name and --out refuse a missing value or a value that starts with -- (exit 2), and a parsed --out --tls-upgrade run makes zero fetch calls and zero pscale calls', async () => {
  const cases = [['--name'], ['--name', '--tls-upgrade'], ['--name', '--dry-run'], ['--out'], ['--out', '--tls-upgrade'], ['--out', '--dry-run'], ['--name', 'wp-x', '--out']];
  for (const tail of cases) {
    let e = null;
    try { parseArgs(['planetscale', ...tail]); } catch (x) { e = x; }
    if (!e || e.exitCode !== 2 || !/(--name|--out) needs a value/.test(e.message)) return false;
  }
  // A real run (fake fetch, fake runner) driven by what parseArgs returns: the flag is never lost into --out, so no create.
  // It runs in a temp directory, so a regression that took the create path writes its --out file there, not in the repo.
  const f = fakeFetch(cfHandler), run = psRun();
  const cwd = process.cwd(), dir = await mkdtemp(join(tmpdir(), 'pf-3121-'));
  process.chdir(dir);
  try {
    const { opts } = parseArgs(['planetscale', '--name', 'wp-x', '--out', '--tls-upgrade']);
    await onboard('planetscale', { ...makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'wp-site' }, fetchImpl: f, run, name: opts.name, out: opts.out }), tlsUpgrade: Boolean(opts.tlsUpgrade) });
  } catch { /* the refusal */ } finally { process.chdir(cwd); await rm(dir, { recursive: true, force: true }); }
  // the accepted forms still parse
  const good = parseArgs(['planetscale', '--name', 'wp-x', '--out', 'onboard.env']).opts;
  return f.calls.length === 0 && run.calls.length === 0 && good.name === 'wp-x' && good.out === 'onboard.env';
});

// ---- pagefeather#3112: the upgrade PLACEMENT comes from the existing config host; one host rule for create and upgrade ----
const EU_HOST = 'eu-west.connect.psdb.cloud';
const psUpEnvIo = (fetchImpl, env, out) => ({ ...makeIo({ env: { HYPERDRIVE_ID: UP_ID, ...env }, fetchImpl, run: psRun(), out }), tlsUpgrade: true });
await ok('#3112: an upgrade of a config on eu-west.connect.psdb.cloud with no PS_REGION reports PLACEMENT aws:eu-west-1 (result and --out), not the us-east default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ps-up-eu-'));
  const out = join(dir, 'onboard.env');
  const f = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
  const r = await onboard('planetscale', psUpEnvIo(f, {}, out));
  const text = await readFile(out, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return r.placement === 'aws:eu-west-1' && text.includes('PLACEMENT=aws:eu-west-1\n') && f.st.patched.length === 1;
});
await ok('#3112: an explicit PS_REGION or PLACEMENT that disagrees with the config host stops before any PATCH or upload; an agreeing one is accepted', async () => {
  for (const env of [{ PS_REGION: 'us-east' }, { PLACEMENT: 'aws:us-east-1' }]) {
    const f = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
    let m = null;
    try { await onboard('planetscale', psUpEnvIo(f, env)); } catch (e) { m = e.message; }
    if (!/disagrees with the existing config host eu-west\.connect\.psdb\.cloud/.test(m || '') || f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST')) return false;
  }
  { // PS_REGION and PLACEMENT naming two places is a stop before any request at all (the host is not needed to see it)
    const f = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
    let m = null;
    try { await onboard('planetscale', psUpEnvIo(f, { PS_REGION: 'eu-west', PLACEMENT: 'aws:us-east-1' })); } catch (e) { m = e.message; }
    if (!/PLACEMENT aws:us-east-1 disagrees with PS_REGION eu-west/.test(m || '') || f.calls.length !== 0) return false;
  }
  for (const env of [{ PS_REGION: 'eu-west' }, { PLACEMENT: 'aws:eu-west-1' }, { PS_REGION: 'eu-west', PLACEMENT: 'aws:eu-west-1' }]) {
    const f = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
    const r = await onboard('planetscale', psUpEnvIo(f, env));
    if (r.placement !== 'aws:eu-west-1' || f.st.patched.length !== 1) return false;
  }
  return true;
});
await ok('#3112: a config host whose label is not in the region table needs PLACEMENT: without it the run stops before any PATCH; with it the run goes on', async () => {
  const host = 'custom-db.connect.psdb.cloud';
  const a = upgradeMock({ host, caList: [X1_CA] });
  let m = null;
  try { await onboard('planetscale', psUpEnvIo(a, {})); } catch (e) { m = e.message; }
  const b = upgradeMock({ host, caList: [X1_CA] });
  const r = await onboard('planetscale', psUpEnvIo(b, { PLACEMENT: 'aws:us-west-2' }));
  return /not in the placement table/.test(m || '') && !a.calls.some((c) => c.method === 'PATCH' || c.method === 'POST') && r.placement === 'aws:us-west-2' && b.st.patched.length === 1;
});
await ok('#3112: an upgrade --dry-run does not claim the default region placement; an explicit PS_REGION shows its placement', async () => {
  const f = fakeFetch(cfHandler);
  const a = await onboard('planetscale', { ...makeIo({ env: { HYPERDRIVE_ID: UP_ID }, fetchImpl: f, dryRun: true }), tlsUpgrade: true });
  const b = await onboard('planetscale', { ...makeIo({ env: { HYPERDRIVE_ID: UP_ID, PS_REGION: 'eu-west' }, fetchImpl: f, dryRun: true }), tlsUpgrade: true });
  return f.calls.length === 0 && a.placement !== 'aws:us-east-1' && /existing config host/.test(a.placement) && b.placement === 'aws:eu-west-1';
});
await ok('#3112: create refuses a PS_DIRECT_HOST that is not <label>.connect.psdb.cloud before any request or pscale call (real run and --dry-run); a direct host is accepted', async () => {
  for (const host of ['db.example.com', 'us-east.connect.psdb.cloud.example.com', 'a.b.connect.psdb.cloud', 'connect.psdb.cloud']) {
    for (const dryRun of [false, true]) {
      const f = fakeFetch(cfHandler), run = psRun();
      let m = null;
      try { await onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_DIRECT_HOST: host }, fetchImpl: f, run, dryRun })); } catch (e) { m = e.message; }
      if (!/PS_DIRECT_HOST/.test(m || '') || !/connect\.psdb\.cloud/.test(m) || f.calls.length !== 0 || run.calls.length !== 0) return false;
    }
  }
  const f = fakeFetch(cfHandler);
  const r = await onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_REGION: 'eu-west', PS_DIRECT_HOST: 'EU-WEST.connect.psdb.cloud' }, fetchImpl: f, run: psRun() }));
  return r.host === EU_HOST && PS_HOST_RE.test(r.host);
});

// ---- pagefeather#3123: four fail-closed answers that were wrong or unclear ----
await ok('#3123 (1): an upgrade with PLACEMENT set and a PS_REGION outside the table compares PS_REGION with the host label only: custom-db agrees and goes on; EU-WEST on eu-west says to set it to eu-west, not to set PLACEMENT', async () => {
  const a = upgradeMock({ host: 'custom-db.connect.psdb.cloud', caList: [X1_CA] });
  const r = await onboard('planetscale', psUpEnvIo(a, { PS_REGION: 'custom-db', PLACEMENT: 'aws:us-west-2' }));
  const b = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
  let m = null;
  try { await onboard('planetscale', psUpEnvIo(b, { PS_REGION: 'EU-WEST', PLACEMENT: 'aws:eu-west-1' })); } catch (e) { m = e.message; }
  return r.placement === 'aws:us-west-2' && a.st.patched.length === 1
    && /PS_REGION EU-WEST disagrees with the existing config host/.test(m || '') && /set it to eu-west/.test(m) && !/set PLACEMENT yourself/.test(m)
    && !b.calls.some((c) => c.method === 'PATCH' || c.method === 'POST');
});
await ok('#3123 (1): an upgrade with no PLACEMENT and PS_REGION in upper case (EU-WEST) says region names are lower case', async () => {
  const f = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
  let e = null;
  try { await onboard('planetscale', psUpEnvIo(f, { PS_REGION: 'EU-WEST' })); } catch (x) { e = x; }
  return e && e.exitCode === 2 && /lower case/.test(e.message) && /eu-west/.test(e.message) && f.calls.length === 0;
});
await ok('#3123 (2): psUpgradePlacement refuses a host that is not <label>.connect.psdb.cloud (exit 2), whatever PLACEMENT says', () => {
  for (const host of ['db.example.com', 'a.b.connect.psdb.cloud', 'connect.psdb.cloud']) {
    let e = null;
    try { psUpgradePlacement(host, { PLACEMENT: 'aws:us-east-1' }); } catch (x) { e = x; }
    if (!e || e.exitCode !== 2 || !/connect\.psdb\.cloud/.test(e.message)) return false;
  }
  return psUpgradePlacement(EU_HOST, {}) === 'aws:eu-west-1';
});
await ok('#3123 (3): every psCreateHost refusal exits 2 (not plain form, the anycast host, not a direct host), on the command line with --dry-run, and prints no create plan', () => {
  for (const host of ['us-east.connect.psdb.cloud/x', PS_ANYCAST_HOST, 'db.example.com']) {
    const r = spawnSync(process.execPath, [join(repoRoot, 'deploy/onboard/onboard.mjs'), 'planetscale', '--name', 'wp-x', '--dry-run'],
      { env: { PATH: process.env.PATH, PS_DIRECT_HOST: host }, encoding: 'utf8' });
    if (r.status !== 2 || r.stdout.trim() !== '' || !/PS_DIRECT_HOST|anycast/.test(r.stderr)) return false;
  }
  return true;
});
await ok('#3123 (4): HYPERDRIVE_ID without --tls-upgrade says to unset HYPERDRIVE_ID first (the advice for every door, worker add included), then names the onboard --tls-upgrade flag', async () => {
  let m = null;
  try { await onboard('planetscale', makeIo({ env: { HYPERDRIVE_ID: UP_ID, PSCALE_ORG: 'org' }, fetchImpl: fakeFetch(cfHandler), run: psRun() })); } catch (e) { m = e.message; }
  const i = (m || '').indexOf('unset HYPERDRIVE_ID'), j = (m || '').indexOf('--tls-upgrade');
  return i >= 0 && j > i;
});

// ---- pagefeather#3119: the create host's region label must be the PS_REGION in effect (the database region) ----
await ok('#3119: create with PS_DIRECT_HOST=eu-west.connect.psdb.cloud and no PS_REGION (the us-east default) stops before any request or pscale call, exit 2, real run and --dry-run', async () => {
  for (const env of [{}, { PS_REGION: 'us-east' }, { PS_REGION: 'us-west' }]) {
    for (const dryRun of [false, true]) {
      const f = fakeFetch(cfHandler), run = psRun();
      let e = null;
      try { await onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_DIRECT_HOST: EU_HOST, ...env }, fetchImpl: f, run, dryRun })); } catch (x) { e = x; }
      if (!e || e.exitCode !== 2 || !/PS_DIRECT_HOST/.test(e.message) || !/PS_REGION/.test(e.message) || !/eu-west/.test(e.message)) return false;
      if (f.calls.length !== 0 || run.calls.length !== 0) return false;
    }
  }
  return true;
});
await ok('#3119 reproduction: env -i PATH PS_DIRECT_HOST=eu-west.connect.psdb.cloud onboard.mjs planetscale --name wp-x --dry-run exits 2 and prints no create plan', () => {
  const r = spawnSync(process.execPath, [join(repoRoot, 'deploy/onboard/onboard.mjs'), 'planetscale', '--name', 'wp-x', '--dry-run'],
    { env: { PATH: process.env.PATH, PS_DIRECT_HOST: EU_HOST }, encoding: 'utf8' });
  return r.status === 2 && /PS_REGION/.test(r.stderr) && !/pscale database\+password create/.test(r.stdout + r.stderr) && r.stdout.trim() === '';
});
await ok('#3119: an agreeing PS_REGION is accepted (database region, host and PLACEMENT all eu-west); a host label not in the region table keeps today\'s behavior', async () => {
  const f = fakeFetch(cfHandler), run = psRun();
  const r = await onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_REGION: 'eu-west', PS_DIRECT_HOST: EU_HOST }, fetchImpl: f, run }));
  const dbCreate = run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'database');
  const region = dbCreate.args[dbCreate.args.indexOf('--region') + 1];
  const plan = await onboard('planetscale', makeIo({ env: { PSCALE_ORG: 'org', PS_DB_NAME: 'd', PS_DIRECT_HOST: 'custom-db.connect.psdb.cloud' }, fetchImpl: fakeFetch(cfHandler), run: psRun(), dryRun: true }));
  return r.host === EU_HOST && r.placement === 'aws:eu-west-1' && region === 'eu-west' && plan.direct_host === 'custom-db.connect.psdb.cloud';
});

await ok('#3112: PS_REGION=us-east with PLACEMENT=smart on an eu-west config stops on PS_REGION (the only check that sees it), with no PATCH and no POST', async () => {
  const f = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
  let m = null;
  try { await onboard('planetscale', psUpEnvIo(f, { PS_REGION: 'us-east', PLACEMENT: 'smart' })); } catch (e) { m = e.message; }
  return /^PS_REGION us-east disagrees with the existing config host eu-west\.connect\.psdb\.cloud/.test(m || '') && !f.calls.some((c) => c.method === 'PATCH' || c.method === 'POST');
});
await ok('#3112: a config whose host is different on the last read throws, and the --out file is not written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ps-up-moved-'));
  const out = join(dir, 'onboard.env');
  // Config reads: 1 onboard's own, 2 upgradeTls, 3 its read-back, 4 the final read. The 4th answers another host.
  const base = upgradeMock({ host: EU_HOST, caList: [X1_CA] });
  let gets = 0;
  const both = async (url, opts) => {
    if (opts.method === 'GET' && url.includes('/hyperdrive/configs/') && ++gets === 4) {
      return { status: 200, ok: true, text: async () => JSON.stringify({ success: true, result: { id: UP_ID, origin: { host: PS_HOST, database: 'wpsite', user: SITE_USER } }, errors: [] }) };
    }
    return base(url, opts);
  };
  let m = null;
  try { await onboard('planetscale', psUpEnvIo(both, {}, out)); } catch (e) { m = e.message; }
  const wrote = existsSync(out);
  await rm(dir, { recursive: true, force: true });
  return /origin host changed during the run/.test(m || '') && !wrote && gets === 4;
});

// pagefeather#3250 N-new-3: a failed --check is the RETURN value of main (1), not a side effect on the process, so the shell's
// --json envelope for `db create <provider> --preflight` says code 1 and ok false, not code 0.
await ok('a failed --check returns 1 from main and leaves process.exitCode alone', async () => {
  const realFetch = globalThis.fetch, realLog = console.log, realErr = console.error, realExit = process.exitCode;
  let code;
  globalThis.fetch = async () => ({ status: 401, ok: false, text: async () => '{"success":false,"result":null,"errors":[]}' });
  console.log = () => {}; console.error = () => {};
  process.exitCode = undefined;
  let touched;
  try { code = await main(['azure', '--check'], { PATH: process.env.PATH, AZ_MYSQL_HOST: AZ_HOST, CLOUDFLARE_API_TOKEN: 'TOKEN', CLOUDFLARE_ACCOUNT_ID: 'ACCT' }); touched = process.exitCode; }
  finally { globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; process.exitCode = realExit; }
  return code === 1 && touched === undefined;
});
// pagefeather#3250 D-4: the program door answers 0, 2 (a refusal) or 1, the codes it had before the shell ran it.
await ok('doorExitCode maps 0 to 0, 2 to 2 and anything else to 1', () => [[0, 0], [undefined, 0], [2, 2], [1, 1], [3, 1], [130, 1], [255, 1]].every(([from, to]) => doorExitCode(from) === to));

// pagefeather#4998: a program that is not installed must not hold the process until the runner's timeout (Node 22 did).
await ok('a missing program ends the runner at once, not at its timeout', () => {
  const code = `import { makeRunner } from ${JSON.stringify(new URL('../onboard.mjs', import.meta.url).href)};
    await makeRunner()('pagefeather-no-such-program', [], { env: {}, timeout: 60000 }).catch(() => {});`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 20000 });
  return r.status === 0;
});

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
