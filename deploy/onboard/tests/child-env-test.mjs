// #2233: each child process of deploy/onboard/onboard.mjs gets only the secrets it needs. The REAL runner (makeRunner)
// spawns REAL stub programs (pscale, az, terraform) that write their own environment to a file; the checks read that
// file. The process environment holds a sentinel for every secret, as an operator's shell does, and a child that
// inherits it fails. Offline: a fake Cloudflare fetch, no real CLI, no network.
//   node deploy/onboard/tests/child-env-test.mjs
process.env.CF_RETRY_BASE_S = '0';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CF_API } from '../../provision/cf.mjs';
import { onboard, makeRunner } from '../onboard.mjs';
import { pscaleEnv, azDbEnv, tfInitEnv, terraformEnv } from '../derive.mjs';

let pass = 0, fail = 0;
async function ok(n, fn) {
  try { const r = await fn(); if (r) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } }
  catch (e) { fail++; console.log('FAIL', n, '- threw -', e.message); }
}

const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'child-env-'));
const bin = join(root, 'bin'), rec = join(root, 'rec'), home = join(root, 'home'), tfdir = join(root, 'mysql');
await mkdir(bin); await mkdir(rec); await mkdir(home); await mkdir(tfdir);
// The recorder writes `env` (names and values) to <rec>/<program>.<n>, then answers like the real program would.
const SECRETS = {
  CLOUDFLARE_API_TOKEN: 'sentinel-cf-token', TF_VAR_mysql_password: 'sentinel-tfvar-pw', MYSQL_PASSWORD: 'sentinel-mysql-pw',
  MYSQL_ACCESS_CLIENT_ID: 'sentinel-acc-id', MYSQL_ACCESS_CLIENT_SECRET: 'sentinel-acc-secret', AZ_MYSQL_PASSWORD: 'sentinel-az-pw',
  PLANETSCALE_SERVICE_TOKEN_ID: 'sentinel-ps-id', PLANETSCALE_SERVICE_TOKEN: 'sentinel-ps-token', VULTR_API_KEY: 'sentinel-vultr',
  SOME_OTHER_SECRET: 'sentinel-other',
};
async function stub(name, answer) {
  const f = join(bin, name);
  await writeFile(f, `#!/bin/sh\nn=$(ls ${rec} | wc -l | tr -d ' ')\nenv > ${rec}/${name}.$n\necho "ARGV=$*" >> ${rec}/${name}.$n\n${answer}\n`);
  await chmod(f, 0o755);
}
await stub('pscale', 'case "$1" in database) echo \'{"name":"d"}\' ;; password) echo \'{"username":"u","plain_text":"pw"}\' ;; esac');
// The Azure per-site database step (python3 site_db.py create ... --out F): answers as the real door does, with a credential file.
await stub('python3', 'out=""; prev=""; for a in "$@"; do [ "$prev" = --out ] && out=$a; prev=$a; done; printf \'{"host":"srv1.mysql.database.azure.com","port":3306,"database":"wpsite","user":"u0123456789abcdef","password":"SitePasswordAbcdefghijklmnopqrstuvwx1234"}\' > "$out"');
await stub('terraform', 'case "$1" in output) case "$3" in host) echo mysql-x.example.org ;; user) echo wp ;; database) echo wordpress ;; password) echo tfpw ;; esac ;; esac');
Object.assign(process.env, SECRETS, { PATH: `${bin}:${process.env.PATH}`, HOME: home, PF_TF_PLUGIN_CACHE: 'off', PF_TF_INIT_DELAY_S: '0' });

function fakeFetch() {
  return async (url, opts) => {
    const path = url.replace(CF_API, '');
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    let obj = { success: true, result: null, errors: [] };
    if (path.endsWith('/createDatabaseSignature')) obj = { success: true, result: { account_id: 'A', timestamp: 1, signature: 's' }, errors: [] };
    else if (path.split('?')[0].endsWith('/mtls_certificates')) obj = { success: true, result: opts.method === 'GET' ? [] : { id: 'ca000000000000000000000000000001', ca: true }, errors: [] };
    else if (opts.method === 'POST' && path.endsWith('/hyperdrive/configs')) obj = { success: true, result: { id: '0123456789abcdef0123456789abcdef', name: body.name, origin: { scheme: 'mysql', host: body.origin.host, database: body.origin.database, user: body.origin.user }, caching: { disabled: true } }, errors: [] };
    return { status: 200, ok: true, text: async () => JSON.stringify(obj) };
  };
}
// The io of main(): env is the whole process environment, run is the REAL runner.
const io = (extra = {}) => ({ env: { ...process.env, ...extra }, run: makeRunner(), fetchImpl: fakeFetch(), name: 'wp-site', dryRun: false, skipPreflight: true,
  log: () => {}, acct: 'ACCT', token: process.env.CLOUDFLARE_API_TOKEN, mysqlTfDir: tfdir });
const recorded = async (prog) => {
  const { readdir } = await import('node:fs/promises');
  const names = (await readdir(rec)).filter((x) => x.startsWith(`${prog}.`));
  return Promise.all(names.map(async (n) => Object.fromEntries((await readFile(join(rec, n), 'utf8')).split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))));
};
const clear = async () => { await rm(rec, { recursive: true }); await mkdir(rec); };
const lacks = (envs, names) => envs.length > 0 && envs.every((e) => names.every((n) => !(n in e)));
const hasNo = (envs, vals) => envs.every((e) => !Object.values(e).some((v) => vals.some((s) => v.includes(s))));

await ok('the runner refuses a call with no env (it never hands a child the inherited environment)', async () => {
  await clear();
  let refused = false;
  try { await makeRunner()('pscale', ['org', 'list']); } catch (e) { refused = /no env passed/.test(e.message); }
  return refused && (await recorded('pscale')).length === 0;
});

await ok('pscale gets the PlanetScale token and NOT the Cloudflare token (nor any other secret)', async () => {
  await clear();
  await onboard('planetscale', io({ PSCALE_ORG: 'org', PS_DB_NAME: 'site-db' }));
  const envs = await recorded('pscale');
  return envs.length === 2
    && envs.every((e) => e.PLANETSCALE_SERVICE_TOKEN === 'sentinel-ps-token' && e.PLANETSCALE_SERVICE_TOKEN_ID === 'sentinel-ps-id')
    && lacks(envs, ['CLOUDFLARE_API_TOKEN', 'TF_VAR_mysql_password', 'MYSQL_PASSWORD', 'MYSQL_ACCESS_CLIENT_SECRET', 'VULTR_API_KEY', 'AZ_MYSQL_PASSWORD', 'SOME_OTHER_SECRET'])
    && hasNo(envs, ['sentinel-cf-token', 'sentinel-tfvar-pw', 'sentinel-other']);
});

await ok('the Azure site step gets the admin login and the host, and no Cloudflare token, database password or other secret', async () => {
  await clear();
  await onboard('azure', io({ PLACEMENT: 'azure:westus2', AZ_MYSQL_HOST: 'srv1.mysql.database.azure.com', AZ_MYSQL_ADMIN_USER: 'sentinel-az-admin', AZ_MYSQL_ADMIN_PASSWORD: 'sentinel-az-admin-pw' }));
  const envs = await recorded('python3');
  return envs.length === 1 && envs[0].AZ_MYSQL_ADMIN_USER === 'sentinel-az-admin' && envs[0].AZ_MYSQL_ADMIN_PASSWORD === 'sentinel-az-admin-pw'
    && lacks(envs, Object.keys(SECRETS)) && 'PATH' in envs[0] && 'HOME' in envs[0];
});

await ok('terraform (the Vultr box) gets the Cloudflare and Vultr tokens and no database, Access or PlanetScale secret', async () => {
  await clear();
  await onboard('vultr', io({ MYSQL_ZONE_ID: 'z', MYSQL_HOST: 'mysql-x.example.org' }));
  const tfs = (await recorded('terraform')).filter((e) => !e.ARGV.startsWith('init'));
  return tfs.length === 6 && tfs.some((e) => e.ARGV.startsWith('apply'))
    && tfs.every((e) => e.CLOUDFLARE_API_TOKEN === 'sentinel-cf-token' && e.VULTR_API_KEY === 'sentinel-vultr')
    && lacks(tfs, ['TF_VAR_mysql_password', 'MYSQL_PASSWORD', 'MYSQL_ACCESS_CLIENT_ID', 'MYSQL_ACCESS_CLIENT_SECRET', 'AZ_MYSQL_PASSWORD', 'PLANETSCALE_SERVICE_TOKEN', 'PLANETSCALE_SERVICE_TOKEN_ID', 'SOME_OTHER_SECRET']);
});

await ok('terraform init (tf-init.sh, run by bash) gets no credential at all', async () => {
  const inits = (await recorded('terraform')).filter((e) => e.ARGV.startsWith('init'));
  return inits.length === 1 && lacks(inits, Object.keys(SECRETS)) && inits[0].PF_TF_PLUGIN_CACHE === 'off';
});

await ok('the allowlists name no secret but the one their child needs', () => {
  const all = Object.fromEntries(Object.keys(SECRETS).map((k) => [k, 'x']));
  const names = (f) => Object.keys(f(all)).sort().join(',');
  return names(pscaleEnv) === 'PLANETSCALE_SERVICE_TOKEN,PLANETSCALE_SERVICE_TOKEN_ID'
    && names(azDbEnv) === '' && names(tfInitEnv) === ''
    && names(terraformEnv) === 'CLOUDFLARE_API_TOKEN,VULTR_API_KEY';
});

await rm(root, { recursive: true, force: true });
console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
