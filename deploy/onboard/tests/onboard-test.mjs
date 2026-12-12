// Offline tests for the onboarding orchestrator (issue #240). Every provider
// path runs with a fake CF fetch and a fake CLI runner, so no network, no az,
// no pscale, no terraform, no spend. Asserts: arg parsing, the per-provider
// origin + side-effect sequence, the SQL_MODE contract, the Azure reuse branch
// (no recreate), the PlanetScale direct-host guard, the Vultr small-plan warning,
// --dry-run leaking no secret, and that a password never reaches a log or stdout.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import assert from 'node:assert';
import { readFile, rm, stat, symlink, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CF_API } from '../../provision/cf.mjs';
import { WP_SQL_MODE } from '../hyperdrive.mjs';
import { parseArgs, onboard, contractFile, PROVIDERS, AZURE_LIVE_HYPERDRIVE_ID, PS_ANYCAST_HOST, PS_DEFAULT_REGION } from '../onboard.mjs';
import { derivePlacement, placementFromHost, checkDbName, deriveAccount, deriveOrg, PS_REGION_PLACEMENT } from '../derive.mjs';

let pass = 0, fail = 0;
async function ok(n, fn) {
  try { const r = await fn(); if (r) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } }
  catch (e) { fail++; console.log('FAIL', n, '- threw -', e.message); }
}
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
function cfHandler(m, p, b) {
  if (p.endsWith('/createDatabaseSignature')) return { obj: { success: true, result: { account_id: 'ACCT', timestamp: 1, signature: 'sig' }, errors: [] } };
  if (m === 'POST' && p.endsWith('/hyperdrive/configs')) return { obj: { success: true, result: { id: '0123456789abcdef0123456789abcdef', name: b.name, origin: { scheme: 'mysql', host: b.origin.host, database: b.origin.database, user: b.origin.user }, caching: { disabled: true } }, errors: [] } };
  if (m === 'GET' && p.includes('/hyperdrive/configs/')) return { obj: { success: true, result: { id: p.split('/').pop(), origin: { host: 'wpref-mysql.mysql.database.azure.com', database: 'wordpress', user: 'wpadmin' } }, errors: [] } };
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
await ok('parseArgs lists all four providers', () =>
  JSON.stringify(PROVIDERS) === JSON.stringify(['azure', 'external', 'planetscale', 'vultr']));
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
await ok('azure: relaxes sql_mode via az then creates a config, SQL_MODE empty', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = fakeRun(() => ({ code: 0, stdout: '', stderr: '' }));
  const io = makeIo({ env: { AZ_RESOURCE_GROUP: 'rg', AZ_SERVER_NAME: 'wpref-mysql', AZ_MYSQL_PASSWORD: 'azSecretPW' }, fetchImpl, run });
  const r = await onboard('azure', io);
  const az = run.calls.find((c) => c.cmd === 'az');
  return r.sql_mode === '' && r.hyperdrive_id === '0123456789abcdef0123456789abcdef'
    && az && az.args.includes('sql_mode') && az.args.includes(WP_SQL_MODE)
    && noSecret(io, r, 'azSecretPW');
});
await ok('azure: with no resource group the relax is skipped, config still made', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = fakeRun(() => ({ code: 0 }));
  const io = makeIo({ env: { AZ_MYSQL_PASSWORD: 'pw' }, fetchImpl, run });
  const r = await onboard('azure', io);
  return r.hyperdrive_id === '0123456789abcdef0123456789abcdef' && run.calls.every((c) => c.cmd !== 'az');
});
await ok('azure REUSE: with HYPERDRIVE_ID it verifies and does NOT recreate', async () => {
  const fetchImpl = fakeFetch(cfHandler);
  const run = fakeRun(() => ({ code: 0 }));
  const io = makeIo({ env: { HYPERDRIVE_ID: AZURE_LIVE_HYPERDRIVE_ID, AZ_RESOURCE_GROUP: 'rg', AZ_SERVER_NAME: 's' }, fetchImpl, run });
  const r = await onboard('azure', io);
  const posted = fetchImpl.calls.some((c) => c.method === 'POST');
  const got = fetchImpl.calls.find((c) => c.method === 'GET');
  return r.reused === true && r.hyperdrive_id === AZURE_LIVE_HYPERDRIVE_ID && !posted && got && got.path.endsWith(AZURE_LIVE_HYPERDRIVE_ID);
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

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
