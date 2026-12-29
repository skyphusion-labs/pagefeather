#!/usr/bin/env node
// Onboarding Phase 1 (issue #240): PROVIDER choice -> a ready Hyperdrive config.
//
//   node deploy/onboard/onboard.mjs <provider> --name <config-name> [--out FILE] [--dry-run]
//   node deploy/onboard/onboard.mjs planetscale --check     (preflight only: creates nothing, exit 0 only if all pass)
//
// psi1205 (#1745): a value the tools can work out is not asked for. Given the Cloudflare token, a PlanetScale login and
// --name, planetscale derives PS_DB_NAME (the name), PSCALE_ORG (the one organization), CLOUDFLARE_ACCOUNT_ID (the one
// account) and PLACEMENT (from the region, deploy/onboard/derive.mjs). An explicit variable still wins. Each derived
// value is printed before anything is created; more than one account or organization is a stop that lists them.
//
// provider is required (#2301: no provider is the default; with none, the command prints the list and exits 2). It is one of:
// aws (existing RDS or Aurora MySQL), azure (one site database and user on a shared server), external (your own MySQL),
// gcp (existing Cloud SQL for MySQL), planetscale or vultr. The step sets up the
// provider's backing (where needed), creates a Hyperdrive config with caching
// DISABLED pointing at it, and prints the Phase 2 contract: the config id and
// whether HYPERDRIVE_SQL_MODE is required. Phase 2 (site add --kind a <name>
// --hyperdrive <id>) consumes HYPERDRIVE_ID and SQL_MODE.
//
// SECRETS: every password / key / signature is read from the ENVIRONMENT, never
// from argv (argv is visible in `ps`) and never a tracked file, and is never
// logged. Only non-secret fields (config id, host, db, user, sql_mode) are
// printed. See deploy/onboard/README.md for the full env matrix per provider.
import { spawn } from 'node:child_process';
import { open, lstat, stat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { constants as fsc } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  buildOrigin, providerSqlMode, createHyperdriveConfig, getHyperdriveConfig, ensureAzureCa, upgradeAzureTls, AZURE_SSLMODE, AZ_HOST_RE,
  ensurePlanetscaleCa, upgradePlanetscaleTls, PS_SSLMODE, PS_HOST_RE,
} from './hyperdrive.mjs';
import { AZ_NAME_RE, createAzureSiteDb, dropAzureSiteDb } from './azure-site-db.mjs';
import { SITE_CONNECTION_LIMIT, siteUserCap } from './site-connections.mjs';
import { cfFetch, opError, cfTokenShapeOk, BAD_TOKEN_SHAPE } from '../provision/cf.mjs';
import { managedMysqlOrigin, managedMysqlTlsMode, sqlModeOk, providerCaps, providerFromHost, resolveProvider, normalizeHost } from '../provision/provider-caps.mjs';
import { scrubError } from '../provision/scrub.mjs';
import { isMain } from '../provision/is-main.mjs';
import { overridesSet } from '../provision/effective.mjs';
import { preflight, formatReport, checkTool, loadTools } from './preflight.mjs';
import { deriveAccount, deriveOrg, derivePlacement, placementFromHost, checkDbName, PLACEMENT_RE, PS_REGION_PLACEMENT, pscaleEnv, azDbEnv, tfInitEnv, terraformEnv } from './derive.mjs';

// Variables that move an onboard write target or a credential (names only are printed).
const ONBOARD_OVERRIDES = ['CLOUDFLARE_ACCOUNT_ID', 'ACCOUNT_ID', 'ONBOARD_NAME', 'ONBOARD_OUT', 'PS_DB_NAME', 'PSCALE_ORG', 'PS_REGION', 'PLACEMENT', 'HYPERDRIVE_ID', 'HYPERDRIVE_SQL_MODE', 'PLANETSCALE_SERVICE_TOKEN', 'PLANETSCALE_SERVICE_TOKEN_ID',
  'PS_DIRECT_HOST', 'PS_CLUSTER_SIZE', 'PS_PASSWORD_NAME', 'MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_ACCESS_CLIENT_ID', 'MYSQL_ACCESS_CLIENT_SECRET', 'MYSQL_PLAN', 'MYSQL_REGION', 'MYSQL_ZONE_ID'];

// Plain (alphabetical) order. No provider is the default (#2301).
export const PROVIDERS = ['aws', 'azure', 'external', 'gcp', 'planetscale', 'vultr'];
export const PROVIDER_NOTES = {
  aws: 'an existing RDS MySQL instance or Aurora MySQL writer, with an uploaded CA',
  gcp: 'an existing Cloud SQL for MySQL instance, with an uploaded CA',
  azure: 'a shared Azure MySQL server (the recommended host): one database and one user for each site; needs AZ_MYSQL_HOST and the admin login',
  external: 'your own MySQL, reached through Hyperdrive',
  planetscale: 'supported: one Cloudflare bill, but slower (no triggers, so a page runs about twice the queries)',
  vultr: 'a MySQL host made with Terraform in deploy/mysql',
};
export const PROVIDER_USAGE = `usage: onboard <provider> --name <config-name> [--out FILE] [--dry-run | --check] [--tls-upgrade (azure or planetscale, with HYPERDRIVE_ID)] [--host <server>.mysql.database.azure.com (azure only)]\nprovider is required. There is no default. It is one of:\n${PROVIDERS.map((p) => `  ${p}: ${PROVIDER_NOTES[p]}`).join('\n')}`;

// A Hyperdrive config name: lower case, digits, hyphens, 1 to 40, no leading or
// trailing hyphen. It is the only operator-supplied label that reaches the CF
// resource, so it is validated like a site name (shared.mjs SITE_NAME_RE, widened
// to 40 because a config name is not a hostname label).
export const CONFIG_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;

// Azure (sprint az1212, #2306). There is no default server: the host is the operator's own (AZ_MYSQL_HOST or --host), an exact
// <server>.mysql.database.azure.com name. The server's sql_mode is set once, in Terraform (deploy/azure-mysql); this door never
// writes a server setting (ernst F7).
export { AZ_HOST_RE }; // defined in hyperdrive.mjs (one definition, also used by the TLS upgrade host check, pagefeather#2399)
// The names of the per-site database and user: the same rule as deploy/azure-mysql/site_db.py (no underscore, ernst F5).
export { AZ_NAME_RE };
const AZ_PW_RE = /^[A-Za-z0-9]{32,64}$/;
const SITE_DB_PY = join(dirname(fileURLToPath(import.meta.url)), '..', 'azure-mysql', 'site_db.py');
// PlanetScale's anycast "optimized" host: ~27 ms slower per query through
// Hyperdrive (docs/research/approach-a2.md result 1). The onboarding step refuses it.
export const PS_ANYCAST_HOST = 'aws.connect.psdb.cloud';
// A PlanetScale site uses us-east (AWS us-east-1, ps1204, #1707) unless PS_REGION says otherwise. The direct
// host is derived from the region; the Worker is placed next to it with aws:us-east-1.
export const PS_DEFAULT_REGION = 'us-east';
export const psDirectHost = (region) => `${region}.connect.psdb.cloud`;
// Vultr plans that measured flaky under concurrent load this session.
export const VULTR_SMALL_PLAN_PREFIX = 'vc2-1c';

export function parseArgs(argv) {
  const [provider, ...rest] = argv;
  if (!provider || !PROVIDERS.includes(provider)) {
    throw Object.assign(new Error(PROVIDER_USAGE), { exitCode: 2 }); // a refusal: nothing was run
  }
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    // pagefeather#3121: --name and --out refuse a missing value or one that starts with -- (the --host rule), so a flag such as
    // --tls-upgrade is never taken as their value and lost. Exit 2: a refusal, nothing was run.
    if (a === '--name' || a === '--out') {
      const v = rest[++i];
      if (!v || v.startsWith('--')) throw Object.assign(new Error(`${a} needs a value${a === '--name' ? ': <config-name>' : ': <file>'}${v ? ` (got ${JSON.stringify(v.slice(0, 40))}, a flag)` : ''}; nothing was run`), { exitCode: 2 });
      opts[a.slice(2)] = v;
    }
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--tls-upgrade') { if (provider !== 'azure' && provider !== 'planetscale') throw new Error('--tls-upgrade is only for the azure and planetscale providers'); opts.tlsUpgrade = true; }
    else if (a === '--host') { if (provider !== 'azure') throw new Error('--host is only for the azure provider'); opts.host = rest[++i]; if (!opts.host || opts.host.startsWith('--')) throw new Error('--host needs a value: <server>.mysql.database.azure.com'); }
    else if (a === '--placement') { if (provider !== 'azure') throw new Error('--placement is only for the azure provider (the others use PLACEMENT in the environment or derive it)'); opts.placement = rest[++i]; if (!opts.placement || opts.placement.startsWith('--')) throw new Error('--placement needs a value: azure:<region>'); }
    else throw new Error(`unknown option: ${a} (secrets and provider params come from the environment, see README)`);
  }
  if (opts.check && provider !== 'planetscale' && provider !== 'azure') throw new Error('--check is only for the planetscale and azure providers');
  if (opts.check && opts.tlsUpgrade) throw new Error('--tls-upgrade changes a config: do not combine it with --check');
  if (opts.check && (opts.dryRun || opts.out)) throw new Error('--check runs the preflight only: do not combine it with --dry-run or --out');
  return { provider, opts };
}

function envOr(env, k, d) {
  return env[k] !== undefined && env[k] !== '' ? env[k] : d;
}
function requireEnv(env, keys, provider) {
  for (const k of keys) {
    if (!env[k]) throw new Error(`${provider} provider needs ${k} in the environment`);
  }
}

// A default shell runner: spawn a command, feed optional stdin, collect output.
// Injected (io.run) so tests drive every provider path with no real CLI.
// #2233: the child gets exactly the `env` its caller passes (an allowlist built in derive.mjs). A call with no `env` is
// refused, never run: spawn would hand the child the whole environment, the Cloudflare token included.
export function makeRunner() {
  return (cmd, args, { cwd, input, env, timeout } = {}) => new Promise((resolve, reject) => {
    if (!env || typeof env !== 'object') { reject(new Error(`run ${cmd}: no env passed; a child gets an explicit allowlisted env, never the inherited one`)); return; }
    const p = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    // Our own timer, not the spawn option: Node 22 keeps the option's timer running when cmd is not installed (#4998).
    const timer = timeout ? setTimeout(() => p.kill('SIGKILL'), timeout) : undefined;
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', reject);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    p.stdin.on('error', (e) => { if (e.code !== 'EPIPE') reject(e); });
    p.stdin.end(input);
  });
}

// ---- Azure ------------------------------------------------------------------
// The server host: required, never defaulted (#2306). It must be <server>.mysql.database.azure.com. A PlanetScale host is
// refused by the same exact-suffix table that refuses `planetscale` on an Azure host (provider-caps.mjs, ernst F11).
export function azureHost(env) {
  const raw = env.AZ_MYSQL_HOST;
  if (!raw) throw Object.assign(new Error('azure provider needs the server host: set AZ_MYSQL_HOST (or pass --host) to <server>.mysql.database.azure.com. There is no default server.'), { exitCode: 2 }); // a refusal: nothing was run (pagefeather#3402)
  const host = String(raw).trim().toLowerCase();
  if (!AZ_HOST_RE.test(host)) throw Object.assign(new Error('AZ_MYSQL_HOST is not <server>.mysql.database.azure.com (exact suffix); refused'), { exitCode: 2 });
  resolveProvider('azure', host); // throws when the host belongs to another provider
  if (providerFromHost(host) !== 'azure') throw Object.assign(new Error('AZ_MYSQL_HOST is not an Azure MySQL host; refused'), { exitCode: 2 });
  return host;
}
// The database name of a site: the config name with only lower case letters and digits, a letter first, 3 to 32 characters.
// The same derive step as site_db.py database_name_for. A name that does not fit the rule is a stop, never a rewrite.
export function azureDatabaseFor(name) {
  let n = String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!n || !/^[a-z]/.test(n)) n = `pf${n}`;
  n = n.slice(0, 32);
  if (!AZ_NAME_RE.test(n)) throw new Error(`config name ${JSON.stringify(String(name).slice(0, 60))} gives the database name ${JSON.stringify(n)}, which is not ^[a-z][a-z0-9]{2,31}$`);
  return n;
}

async function hasPythonSiteDb() {
  try { return (await stat(SITE_DB_PY)).isFile(); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

// pagefeather#2428: site_db.py runs the mysql client (or PF_MYSQL_BIN). The check is the same tool entry that tools.json lists,
// run the same way as every other tool, so a box with no client fails --check instead of failing in the middle of a run.
async function checkMysqlClient(io) {
  const t = loadTools().find((x) => x.id === 'mysql');
  const bin = io.env.PF_MYSQL_BIN || t.cmd;
  const r = await checkTool({ ...t, cmd: bin }, { run: io.run, env: azDbEnv({ PATH: io.env.PATH, HOME: io.env.HOME }) });
  if (r.level === 'pass') return null;
  const named = bin === t.cmd ? '' : ` (PF_MYSQL_BIN=${bin})`;
  return { msg: `the mysql client is missing${named}: ${r.msg}; Azure onboarding needs it`, fix: r.fix };
}

// F8 (#2306): the Hyperdrive origin is built from the per-site user that deploy/azure-mysql/site_db.py create made, and from
// nothing else. The admin login (AZ_MYSQL_ADMIN_USER, AZ_MYSQL_ADMIN_PASSWORD) goes only to site_db.py, as its child
// environment; it never reaches the origin, the Worker, the contract file or a log. site_db.py reads SHOW GRANTS FOR the new
// user as admin and passes it through grants_check.py --azure before it writes the credential file: a refusal drops what it
// made and writes nothing, so a credential that exists here has passed the guard. The credential file is in a private
// directory and is removed in every case.
// pagefeather#2583: the Hyperdrive config's origin_connection_limit for an Azure site, and from it the site user's
// MAX_USER_CONNECTIONS (the limit plus headroom, deploy/onboard/site-connections.mjs). AZ_CONNECTION_LIMIT overrides the
// limit: a whole number from 5 to 100 (Cloudflare's Paid range; approach A needs Workers Paid, deploy/lib/plan-check.sh). Anything else is a stop.
export function azureConnectionLimit(env) {
  const v = env.AZ_CONNECTION_LIMIT;
  if (v === undefined || v === '') return SITE_CONNECTION_LIMIT;
  const n = /^[0-9]{1,3}$/.test(String(v)) ? Number(v) : NaN;
  if (!(n >= 5 && n <= 100)) throw new Error('AZ_CONNECTION_LIMIT must be a whole number from 5 to 100; refused');
  return n;
}

async function resolveAzure(io, name, limit) {
  const { env, run, log } = io;
  const host = azureHost(env);
  requireEnv(env, ['AZ_MYSQL_ADMIN_USER', 'AZ_MYSQL_ADMIN_PASSWORD'], 'azure');
  const database = azureDatabaseFor(name);
  if (!await hasPythonSiteDb()) {
    const { user, password } = await createAzureSiteDb({ env, run, host }, database, siteUserCap(limit));
    log(`azure: created database ${database} and user ${user} on ${host}; the grants, TLS requirement and connection cap were read back.`);
    return { origin: buildOrigin({ host, database, user, password, port: 3306 }), host, database, user, note: 'Azure MySQL Flexible Server (TLS): one least-privilege user for this site.', nativeAzure: true };
  }
  const dir = await mkdtemp(join(tmpdir(), 'pf-azdb-'));
  const credFile = join(dir, 'site-credential.json');
  try {
    log(`azure: site_db.py create database ${database} on ${host} (a new user, REQUIRE SSL, least privilege; grants read back and judged before the credential is written)`);
    const r = await run('python3', ['-I', SITE_DB_PY, 'create', '--database', database, '--max-connections', String(siteUserCap(limit)), '--out', credFile], { env: azDbEnv({ ...env, AZ_MYSQL_HOST: host }) });
    if (r.code !== 0) {
      const why = (r.stderr || '').trim().split(/\r?\n/).slice(-1)[0] || '';
      throw new Error(`site_db.py create failed (code ${r.code}${r.code === 1 ? ', refused: nothing was kept' : ''})${why ? `: ${why.slice(0, 300)}` : ''}`);
    }
    let cred;
    try { cred = JSON.parse(await readFile(credFile, 'utf8')); } catch { throw new Error('site_db.py create wrote no readable credential file'); }
    const user = cred.user, password = cred.password;
    if (typeof user === 'string' && AZ_NAME_RE.test(user)) log(`azure: made database ${database} and user ${user} on ${host}; to undo by hand: site_db.py drop --database ${database} --user ${user}`);
    if (cred.host !== host || cred.database !== database || !AZ_NAME_RE.test(String(user)) || !AZ_PW_RE.test(String(password))) {
      throw new Error('site_db.py create returned a credential of the wrong shape; refused (the database and user it made are named in the log)');
    }
    if (user === env.AZ_MYSQL_ADMIN_USER || password === env.AZ_MYSQL_ADMIN_PASSWORD) throw new Error('refusing: the per-site credential is the admin login');
    const origin = buildOrigin({ host, database, user, password, port: 3306 });
    return { origin, host, database, user, note: 'Azure MySQL Flexible Server (TLS): one database and one least-privilege user for this site; the admin login is not in the config. sql_mode is a server setting made once in Terraform (deploy/azure-mysql)' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---- external ---------------------------------------------------------------
async function resolveExternal(io) {
  const { env } = io;
  requireEnv(env, ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE'], 'external');
  const accessClientId = env.MYSQL_ACCESS_CLIENT_ID || undefined;
  const accessClientSecret = env.MYSQL_ACCESS_CLIENT_SECRET || undefined;
  const origin = buildOrigin({
    host: env.MYSQL_HOST, database: env.MYSQL_DATABASE, user: env.MYSQL_USER, password: env.MYSQL_PASSWORD,
    port: Number(envOr(env, 'MYSQL_PORT', '3306')), accessClientId, accessClientSecret,
  });
  const note = accessClientId
    ? 'external, Access-tunnel origin (CR #141): no public port, no SSL on the box'
    : 'external public host: SSL required at the server';
  return { origin, host: env.MYSQL_HOST, database: env.MYSQL_DATABASE, user: env.MYSQL_USER, note };
}

async function resolveManagedMysql(io, provider) {
  const { env } = io;
  requireEnv(env, ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE'], provider);
  if (env.MYSQL_ACCESS_CLIENT_ID || env.MYSQL_ACCESS_CLIENT_SECRET) throw new Error(`${provider} expects a public MySQL endpoint`);
  const { host, port, mtls } = managedMysqlOrigin(provider, env.MYSQL_HOST, envOr(env, 'MYSQL_PORT', '3306'), env.MYSQL_CA_CERTIFICATE_ID);
  const { MYSQL_DATABASE: database, MYSQL_USER: user, MYSQL_PASSWORD: password } = env;
  return { origin: buildOrigin({ host, port, database, user, password }), mtls, host, database, user, note: 'the database and user are supplied by the operator' };
}

// ---- Vultr ------------------------------------------------------------------
// #2085: `terraform init` is run by deploy/lib/tf-init.sh only: it retries a registry or network failure (and nothing else), sets the plugin cache
// for the init child, and passes -lockfile=readonly. The same argv on every attempt; no backend flag is added.
const TF_INIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'tf-init.sh');
async function tfInit(run, dir, env) {
  const r = await run('bash', [TF_INIT, dir, '-input=false', '-reconfigure'], { env: tfInitEnv(env) });
  if (r.code !== 0) {
    // Keep the helper's final diagnosis. Terraform can emit traces on each attempt.
    const summary = (r.stderr || '').split(/\r?\n/).findLast((line) => line.startsWith('tf_init: '))?.slice(0, 1024);
    throw new Error(`terraform init failed (code ${r.code})${summary ? `: ${summary}` : ''}`);
  }
}
async function tf(run, dir, args, env) {
  const r = await run('terraform', args, { cwd: dir, env: terraformEnv(env) });
  if (r.code !== 0) throw new Error(`terraform ${args[0]} failed (code ${r.code}): ${r.stderr.trim()}`);
  return r.stdout;
}
async function resolveVultr(io, name) {
  const { env, run, log } = io;
  requireEnv(env, ['VULTR_API_KEY', 'MYSQL_ZONE_ID', 'MYSQL_HOST'], 'vultr');
  const region = envOr(env, 'MYSQL_REGION', 'ord');
  // Production default is larger than deploy/mysql's own default: vc2-1c-2gb was
  // flaky under heavy concurrent load this session (docs/research/approach-a2.md).
  const plan = envOr(env, 'MYSQL_PLAN', 'vc2-2c-4gb');
  if (plan.startsWith(VULTR_SMALL_PLAN_PREFIX)) {
    log(`vultr: WARNING plan ${plan} was flaky under concurrent load this session; >= vc2-2c-4gb is recommended for production`);
  }
  const dir = io.mysqlTfDir;
  log(`terraform: Vultr MariaDB for ${name} (${env.MYSQL_HOST}, region ${region}, plan ${plan})`);
  await tfInit(run, dir, env);
  await tf(run, dir, ['workspace', 'select', '-or-create', name], env);
  await tf(run, dir, ['apply', '-input=false', '-auto-approve',
    '-var', `name=${name}`, '-var', `zone_id=${env.MYSQL_ZONE_ID}`, '-var', `hostname=${env.MYSQL_HOST}`,
    '-var', `region=${region}`, '-var', `plan=${plan}`], env);
  const host = (await tf(run, dir, ['output', '-raw', 'host'], env)).trim();
  const user = (await tf(run, dir, ['output', '-raw', 'user'], env)).trim();
  const database = (await tf(run, dir, ['output', '-raw', 'database'], env)).trim();
  const password = (await tf(run, dir, ['output', '-raw', 'password'], env)).trim(); // sensitive: never logged
  const origin = buildOrigin({ host, database, user, password, port: 3306 });
  return { origin, host, database, user, note: `Vultr MariaDB (plan ${plan}, region ${region}), SSL; port 3306 open to Cloudflare ranges only` };
}

// ---- PlanetScale ------------------------------------------------------------
async function resolvePlanetscale(io) {
  const { env, run, log } = io;
  requireEnv(env, ['PSCALE_ORG', 'PS_DB_NAME'], 'planetscale');
  const org = env.PSCALE_ORG, db = env.PS_DB_NAME;
  const region = envOr(env, 'PS_REGION', PS_DEFAULT_REGION);
  const clusterSize = envOr(env, 'PS_CLUSTER_SIZE', 'PS-10');
  const pwName = envOr(env, 'PS_PASSWORD_NAME', 'hyperdrive');
  const host = psCreateHost(env); // #3112: the same host rule as the TLS upgrade; onboard() has checked it before any request too
  // 1. CF-billed signature (one Cloudflare bill). Works with the CF API token.
  log('cf: createDatabaseSignature (one Cloudflare bill)');
  const sigRes = await cfFetch(io.token, 'POST',
    `/accounts/${io.acct}/hyperdrive/integrationsOperations/planetScale/createDatabaseSignature`,
    { fetchImpl: io.fetchImpl, idempotent: true }); // #2078: marked, it signs a payload and creates nothing
  if (!sigRes.ok || !sigRes.result) throw opError('createDatabaseSignature', 'planetScale', sigRes);
  const signaturePayload = JSON.stringify(sigRes.result); // { account_id, timestamp, signature }
  // 2. pscale database create, signature piped on stdin (@-). --wait: the password and the
  //    Hyperdrive config need a ready database; without it Hyperdrive's connect test fails with
  //    "vtgate connection error: no endpoints" (measured by the lead, ps1204, 2026-12-04).
  log(`pscale: database create ${db} (org ${org}, region ${region}, ${clusterSize}, CF-billed)`);
  const create = await run('pscale', ['database', 'create', db, '--org', org, '--region', region,
    '--cluster-size', clusterSize, '--cloudflare-billing', '@-', '--wait', '--format', 'json'], { input: signaturePayload, env: pscaleEnv(env) });
  if (create.code !== 0) throw new Error(`pscale database create failed (code ${create.code}): ${create.stderr.trim()}`);
  if (io.onMade) io.onMade({ org, database: db }); // the database exists and bills from here: a caller that stops later can name it (pagefeather#1747)
  // 3. Branch password for the Hyperdrive origin. --role admin is passed BY NAME, never left to the tool's
  //    default (not measured): WordPress installs and updates run DDL, and only admin may on PlanetScale. An
  //    admin login can drop the database's tables; it goes to Hyperdrive only, and is on no disk (#1721, R1).
  log(`pscale: password create ${db} main ${pwName} (role admin)`);
  const pw = await run('pscale', ['password', 'create', db, 'main', pwName, '--org', org, '--role', 'admin', '--format', 'json'], { env: pscaleEnv(env) });
  if (pw.code !== 0) throw new Error(`pscale password create failed (code ${pw.code}): ${pw.stderr.trim()}`);
  let creds;
  try { creds = JSON.parse(pw.stdout); } catch { throw new Error('pscale password create did not return JSON'); }
  const user = creds.username || creds.user;
  const password = creds.plain_text || creds.plaintext || creds.password;
  if (!user || !password) throw new Error('pscale password create JSON had no username/password');
  const origin = buildOrigin({ host, database: db, user, password, port: 3306 });
  return { origin, host, database: db, user, org, note: `PlanetScale Vitess (${clusterSize}, ${region}), CF-billed; direct host. HYPERDRIVE_SQL_MODE required (Vitess strict). Vitess schema-propagation lag: install/activate may need a re-run.` };
}

const RESOLVERS = { external: resolveExternal, planetscale: resolvePlanetscale };

// --check for azure (#2306): offline. It reads no server and makes nothing. It judges what a run would use: the host, the database
// name, the admin login being set (names only, never values), and that python3 and site_db.py are there.
export async function azureCheck(io) {
  const { env } = io;
  const items = [];
  const add = (level, msg, fix) => items.push({ level, msg, ...(fix ? { fix } : {}) });
  try { const h = azureHost(env); add('ok', `host ${h} is an Azure MySQL host`); } catch (e) { add('fail', e.message, 'set AZ_MYSQL_HOST (or --host) to your server'); }
  const need = ['AZ_MYSQL_ADMIN_USER', 'AZ_MYSQL_ADMIN_PASSWORD'].filter((k) => !env[k]);
  if (need.length) add('fail', `${need.join(' and ')} not set`, 'export the admin login of your server (it stays on this machine and goes to site_db.py only)');
  else add('ok', 'the admin login is set (used by site_db.py only, never in the config)');
  if (io.name) { try { add('ok', `database name ${azureDatabaseFor(io.name)}`); } catch (e) { add('fail', e.message); } }
  else add('info', 'no --name given: the database name is not checked');
  const pythonDoor = await hasPythonSiteDb();
  add('info', pythonDoor ? 'the clone uses site_db.py' : 'the npm package uses the MySQL client directly for Azure');

  const my = await checkMysqlClient(io);
  if (my) add('fail', my.msg, my.fix); else add('ok', 'the mysql client is installed (site_db.py runs it)');
  if (pythonDoor) {
    const py = await io.run('python3', ['--version'], { env: azDbEnv({ PATH: env.PATH, HOME: env.HOME }) }).catch(() => ({ code: 1 }));
    add(py.code === 0 ? 'ok' : 'fail', py.code === 0 ? 'python3 is installed' : 'python3 is not installed', 'install python3');
  }
  return { check: true, ok: items.every((i) => i.level !== 'fail'), items };
}

// #2367: the Azure region cannot be read from the host name, so `onboard azure` takes PLACEMENT (or --placement) and writes it to
// the out file, where `deploy/wfp/site add` reads it. It is required, checked with the one PLACEMENT_RE, and a miss is a refusal
// (exit 2) before any request, secret or database. No default.
export function azurePlacement(env) {
  const v = env.PLACEMENT;
  if (v === undefined || v === '') {
    throw Object.assign(new Error('azure needs --placement azure:<region> (or PLACEMENT=azure:<region>), the region of your Azure MySQL server, for example azure:westus2. The region is not in the host name, so it cannot be derived. Nothing was made.'), { exitCode: 2 });
  }
  if (!PLACEMENT_RE.test(String(v))) {
    throw Object.assign(new Error(`PLACEMENT ${JSON.stringify(String(v).slice(0, 60))} is not host, smart, or <aws|gcp|azure>:<region>; nothing was made`), { exitCode: 2 });
  }
  return String(v);
}

// The pure part of the PlanetScale derivation: the database name (PS_DB_NAME, else the --name) and the placement
// (PLACEMENT, else from the region). Throws the stop message. No request, no secret.
export function psDerive(name, env) {
  const dbDerived = !env.PS_DB_NAME;
  const db = envOr(env, 'PS_DB_NAME', name);
  const dn = checkDbName(db);
  if (dn.stop) throw new Error(dn.stop);
  let placement;
  const placementDerived = !env.PLACEMENT;
  if (env.PLACEMENT) {
    if (!PLACEMENT_RE.test(env.PLACEMENT)) throw new Error(`PLACEMENT ${JSON.stringify(String(env.PLACEMENT).slice(0, 60))} is not host, smart, or <aws|gcp|azure>:<region>`);
    placement = env.PLACEMENT;
  } else {
    const p = derivePlacement(envOr(env, 'PS_REGION', PS_DEFAULT_REGION));
    if (p.stop) throw new Error(p.stop);
    placement = p.value;
  }
  return { db, placement, dbDerived, placementDerived };
}

// pagefeather#3112: the ONE host rule for both PlanetScale doors. The create host (PS_DIRECT_HOST, else the region host) must be
// <label>.connect.psdb.cloud (PS_HOST_RE, the rule the TLS upgrade applies), and never the anycast host. Pure: it runs before any
// request, so a host that the upgrade would later refuse, or whose chain may not reach ISRG Root X1, stops before the billed create.
export function psCreateHost(env) {
  const raw = env.PS_DIRECT_HOST || psDirectHost(envOr(env, 'PS_REGION', PS_DEFAULT_REGION));
  const host = normalizeHost(raw);
  // pagefeather#3123: every refusal here is a stop before any request, so every one exits 2.
  if (!host) throw Object.assign(new Error('PS_DIRECT_HOST must be a hostname in plain form; nothing was made'), { exitCode: 2 });
  if (host === PS_ANYCAST_HOST) {
    throw Object.assign(new Error(`refusing the anycast host ${PS_ANYCAST_HOST}: ~27 ms slower per query through Hyperdrive; set PS_DIRECT_HOST to the direct region host. Nothing was made.`), { exitCode: 2 });
  }
  if (!PS_HOST_RE.test(host)) {
    throw Object.assign(new Error(`PS_DIRECT_HOST ${JSON.stringify(String(raw).slice(0, 80))} is not a PlanetScale direct host (<region>.connect.psdb.cloud); nothing was made`), { exitCode: 2 });
  }
  // pagefeather#3119: the database is made in PS_REGION (else the default) and PLACEMENT comes from it, so a PS_DIRECT_HOST whose
  // label is a known region must name that same region (the rule the --tls-upgrade path applies, #3112). A label that is not in the
  // region table keeps the old behavior: it names no region this tool can compare.
  if (env.PS_DIRECT_HOST) {
    const label = host.slice(0, -'.connect.psdb.cloud'.length);
    const region = envOr(env, 'PS_REGION', PS_DEFAULT_REGION);
    if (Object.prototype.hasOwnProperty.call(PS_REGION_PLACEMENT, label) && label !== region) {
      throw Object.assign(new Error(`PS_DIRECT_HOST ${host} names region ${label}, but the database would be made in PS_REGION ${region}${env.PS_REGION ? '' : ' (the default)'}; set PS_REGION=${label}, or unset PS_DIRECT_HOST. Nothing was made.`), { exitCode: 2 });
    }
  }
  return host;
}

// pagefeather#3112: the explicit placement inputs of a TLS upgrade, checked before any request. Returns the placement they name
// (PLACEMENT, else from PS_REGION), or null when neither is set. Both set and naming different places is a stop.
// pagefeather#3123: with PLACEMENT set, a PS_REGION that is not in the table names no placement; it is compared with the config
// host label only (psUpgradePlacement), as the create path lets PLACEMENT win. Without PLACEMENT it is a stop, as before.
function psUpgradeExplicitPlacement(env) {
  let fromRegion = null;
  if (env.PS_REGION) {
    const p = derivePlacement(env.PS_REGION);
    if (p.stop && !env.PLACEMENT) {
      const lower = String(env.PS_REGION).toLowerCase();
      const hint = lower !== env.PS_REGION && derivePlacement(lower).value ? ` PlanetScale region names are lower case: did you mean PS_REGION=${lower}?` : '';
      throw Object.assign(new Error(`${p.stop}.${hint}`), { exitCode: 2 });
    }
    fromRegion = p.value || null;
  }
  if (env.PLACEMENT) {
    if (!PLACEMENT_RE.test(env.PLACEMENT)) throw Object.assign(new Error(`PLACEMENT ${JSON.stringify(String(env.PLACEMENT).slice(0, 60))} is not host, smart, or <aws|gcp|azure>:<region>`), { exitCode: 2 });
    if (fromRegion && fromRegion !== env.PLACEMENT && env.PLACEMENT.includes(':')) {
      throw Object.assign(new Error(`PLACEMENT ${env.PLACEMENT} disagrees with PS_REGION ${env.PS_REGION} (${fromRegion}); set one of them, or both to the same place. Nothing was changed.`), { exitCode: 2 });
    }
    return env.PLACEMENT;
  }
  return fromRegion;
}

// pagefeather#3112: the placement of a TLS upgrade comes from the existing config's origin host (its region label, through the
// region table in derive.mjs), because that is where the database is. An explicit PS_REGION or <cloud>:<region> PLACEMENT that
// names another place is a stop; PLACEMENT host or smart names no region and is kept. A host label not in the table needs PLACEMENT.
export function psUpgradePlacement(host, env) {
  // pagefeather#3123: the host rule is checked here too, so this exported function never reads a label off a host that is not one.
  if (typeof host !== 'string' || !PS_HOST_RE.test(host)) {
    throw Object.assign(new Error(`the config host ${JSON.stringify(String(host).slice(0, 80))} is not a PlanetScale host (<region>.connect.psdb.cloud). Nothing was changed.`), { exitCode: 2 });
  }
  const explicit = psUpgradeExplicitPlacement(env);
  const label = String(host).slice(0, -'.connect.psdb.cloud'.length);
  if (env.PS_REGION && env.PS_REGION !== label) {
    throw Object.assign(new Error(`PS_REGION ${env.PS_REGION} disagrees with the existing config host ${host} (region ${label}); unset PS_REGION, or set it to ${label}. Nothing was changed.`), { exitCode: 2 });
  }
  const fromHost = placementFromHost(host);
  if (fromHost.value) {
    if (explicit && explicit.includes(':') && explicit !== fromHost.value) {
      throw Object.assign(new Error(`PLACEMENT ${explicit} disagrees with the existing config host ${host} (${fromHost.value}); unset PLACEMENT, or set it to ${fromHost.value}. Nothing was changed.`), { exitCode: 2 });
    }
    return explicit || fromHost.value;
  }
  if (explicit) return explicit;
  throw Object.assign(new Error(`${fromHost.stop || `the host ${host} names no PlanetScale region`}. The existing config host is ${host}. Nothing was changed.`), { exitCode: 2 });
}

// A dry-run PLAN: no secrets, no create, no side effects. It states the provider,
// the non-secret target it would use, and that caching is disabled.
function planFor(provider, name, env, tlsUpgrade = false) {
  const base = { provider, config_name: name, caching: 'disabled', sql_mode: providerSqlMode(provider) };
  if (provider === 'azure') {
    const reuse = env.HYPERDRIVE_ID ? { reuse_hyperdrive_id: env.HYPERDRIVE_ID } : {};
    if (reuse.reuse_hyperdrive_id && tlsUpgrade) return { ...base, ...reuse, placement: azurePlacement(env), tls_upgrade: true, note: `would read the existing Hyperdrive config, refuse it unless its host is exactly <server>.mysql.database.azure.com, and if it is not already ${AZURE_SSLMODE} with the DigiCert Global Root G2 CA, reuse or upload that CA, PATCH only the mtls setting, and read it back (nothing is made on the server; no database or user is created)` };
    if (reuse.reuse_hyperdrive_id) return { ...base, ...reuse, placement: azurePlacement(env), note: 'would read the existing Hyperdrive config and reuse it if its origin host is <server>.mysql.database.azure.com (nothing is made on the server; no database or user is created)' };
    const limit = azureConnectionLimit(env);
    return { ...base, placement: azurePlacement(env), host: azureHost(env), database: azureDatabaseFor(name), user: '(a random name, made by site_db.py create)',
      origin_connection_limit: limit, max_user_connections: siteUserCap(limit),
      admin_login: ['AZ_MYSQL_ADMIN_USER', 'AZ_MYSQL_ADMIN_PASSWORD'].every((k) => env[k]) ? 'set (used by site_db.py only; never in the config)' : '(AZ_MYSQL_ADMIN_USER and AZ_MYSQL_ADMIN_PASSWORD are not set)',
      note: 'would use the MySQL client to create the database and a user with REQUIRE SSL, and read back the least-privilege grants (the clone uses site_db.py), then create a Hyperdrive config from that user only (TLS mode VERIFY_IDENTITY with the DigiCert Global Root G2 CA certificate, reused by fingerprint or uploaded), and write AZ_DATABASE, AZ_USER and MADE_BY to --out. It sets no server parameter (sql_mode is set once in Terraform)' };
  }
  if (provider === 'aws' || provider === 'gcp') return { ...base, host: env.MYSQL_HOST || '(MYSQL_HOST)', database: env.MYSQL_DATABASE || '(MYSQL_DATABASE)', tls: provider === 'gcp' && !env.MYSQL_HOST ? '(depends on MYSQL_HOST)' : managedMysqlTlsMode(provider, env.MYSQL_HOST), note: 'requires MYSQL_CA_CERTIFICATE_ID' };
  if (provider === 'external') return { ...base, host: env.MYSQL_HOST || '(MYSQL_HOST)', database: env.MYSQL_DATABASE || '(MYSQL_DATABASE)', user: env.MYSQL_USER || '(MYSQL_USER)', access: Boolean(env.MYSQL_ACCESS_CLIENT_ID) };
  if (provider === 'vultr') return { ...base, hostname: env.MYSQL_HOST || '(MYSQL_HOST)', region: envOr(env, 'MYSQL_REGION', 'ord'), plan: envOr(env, 'MYSQL_PLAN', 'vc2-2c-4gb'), note: 'would terraform apply deploy/mysql, then create a config to the host' };
  if (env.HYPERDRIVE_ID && tlsUpgrade) return { ...base, reuse_hyperdrive_id: env.HYPERDRIVE_ID, placement: psUpgradeExplicitPlacement(env) || '(from the existing config host, read at run time)', tls_upgrade: true, note: `would read the existing Hyperdrive config, refuse it unless its host is exactly <region>.connect.psdb.cloud, take PLACEMENT from that host's region (and stop if PS_REGION or PLACEMENT names another place), and if it is not already ${PS_SSLMODE} with the ISRG Root X1 CA, reuse or upload that CA, PATCH only the mtls setting, and read it back (no PlanetScale database or password is made)` };
  const dbPlan = psDerive(name, env);
  return { ...base, org: env.PSCALE_ORG || '(derived from pscale org list at run time)', database: dbPlan.db, placement: dbPlan.placement, region: envOr(env, 'PS_REGION', PS_DEFAULT_REGION), direct_host: psCreateHost(env), cluster_size: envOr(env, 'PS_CLUSTER_SIZE', 'PS-10'), note: `would reuse or upload the ISRG Root X1 CA certificate (by fingerprint), CF-sign, pscale database+password create, then a config to the direct host with TLS mode ${PS_SSLMODE}` };
}

function isHyperdriveId(id) {
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
}

// Orchestrate one onboarding. io: { env, run, fetchImpl, log, acct, token, name,
// out, dryRun, mysqlTfDir }. Returns the Phase 2 contract object.
export async function onboard(provider, io) {
  // An empty expansion is ambiguous. Only an absent ID selects creation (#3151).
  if (provider === 'azure' && io.env.HYPERDRIVE_ID === '') {
    throw Object.assign(new Error('azure: HYPERDRIVE_ID is set but empty. Set it to an existing config ID to reuse it, or unset it to create a database. Nothing was made.'), { exitCode: 2 });
  }
  if (provider === 'azure' && io.env.HYPERDRIVE_ID !== undefined && !isHyperdriveId(io.env.HYPERDRIVE_ID)) {
    throw Object.assign(new Error('azure: HYPERDRIVE_ID must be 32 lowercase hexadecimal characters. Nothing was made.'), { exitCode: 2 });
  }
  // --check: the preflight alone. It creates nothing and needs no --name.
  if (io.check) {
    if (provider === 'azure') return azureCheck(io);
    if (provider !== 'planetscale') throw new Error('--check is only for the planetscale and azure providers');
    return { check: true, ...(await preflight(io, { provider, scope: 'install' })) };
  }
  const name = io.name;
  if (io.tlsUpgrade && ((provider !== 'azure' && provider !== 'planetscale') || !io.env.HYPERDRIVE_ID)) throw new Error('the TLS upgrade (--tls-upgrade or AZ_TLS_UPGRADE=1) needs the azure or planetscale provider and HYPERDRIVE_ID: it changes an existing config');
  // pagefeather#3103: a PlanetScale TLS upgrade changes one existing config and makes nothing: no org, no preflight, no pscale.
  const psUpgrade = provider === 'planetscale' && Boolean(io.tlsUpgrade);
  // pagefeather#3111: for planetscale, HYPERDRIVE_ID has a meaning only with --tls-upgrade. Without the flag the run would make a
  // new (billed) database, so a set HYPERDRIVE_ID is a refusal here, before any request, secret or pscale call (dry run too).
  // pagefeather#3121: a HYPERDRIVE_ID that is set but empty (an unset variable in a script) is a refusal too, never "unset".
  if (provider === 'planetscale' && io.env.HYPERDRIVE_ID === '' && !io.tlsUpgrade) {
    throw Object.assign(new Error('planetscale: HYPERDRIVE_ID is set but empty, refused. Unset HYPERDRIVE_ID to make a new database (it bills from creation), or set it to the config id with --tls-upgrade to upgrade that config. Nothing was made.'), { exitCode: 2 });
  }
  if (provider === 'planetscale' && io.env.HYPERDRIVE_ID !== undefined && !io.tlsUpgrade) {
    // pagefeather#3123: the first advice is the one for every door (worker add --planetscale has no --tls-upgrade flag).
    throw Object.assign(new Error('planetscale with HYPERDRIVE_ID set: refused, nothing was made. To make a new database (it bills from creation), unset HYPERDRIVE_ID. To upgrade the TLS of that existing config instead, run onboard planetscale with --tls-upgrade.'), { exitCode: 2 });
  }
  // A missing or malformed name is a refusal before any request: exit 2 (pagefeather#3307).
  if (!name) throw Object.assign(new Error('set --name <config-name> (or ONBOARD_NAME)'), { exitCode: 2 });
  if (!CONFIG_NAME_RE.test(name)) throw Object.assign(new Error(`config name ${JSON.stringify(name)}: lower case, digits, hyphens, 1 to 40, no leading or trailing hyphen`), { exitCode: 2 });
  const sqlMode = providerSqlMode(provider);
  // #2367: the Azure placement, before anything else: no request, no secret, no database is made without it.
  if (provider === 'azure' && !io.env.HYPERDRIVE_ID) azureHost(io.env); // a missing host is reported first (a refusal, exit 2; pagefeather#3402)
  const azPlacement = provider === 'azure' ? azurePlacement(io.env) : null;
  // #2583: the connection limit of a new Azure config, checked before any request (a reused config is not changed).
  const azLimit = provider === 'azure' && !io.env.HYPERDRIVE_ID ? azureConnectionLimit(io.env) : null;
  if (provider === 'azure' && !io.dryRun && !io.env.HYPERDRIVE_ID && !await hasPythonSiteDb()) {
    requireEnv(io.env, ['AZ_MYSQL_ADMIN_USER', 'AZ_MYSQL_ADMIN_PASSWORD'], 'azure');
    const missing = await checkMysqlClient(io);
    if (missing) throw new Error(missing.msg);
  }

  // psi1205 (#1745): the pure PlanetScale derivations first (a stop here costs no request): the database name and the
  // placement. An explicit PS_DB_NAME or PLACEMENT wins.
  let derived = null;
  // #3112: an upgrade takes its placement from the existing config host, so the region default is not derived for it; its explicit
  // PS_REGION and PLACEMENT are checked here (shape, and against each other), and against the host once it is read. A create
  // checks its host with the upgrade's rule (PS_HOST_RE) here, before the CA step, the signature and the billed database.
  if (psUpgrade) psUpgradeExplicitPlacement(io.env);
  else if (provider === 'planetscale') { derived = psDerive(name, io.env); psCreateHost(io.env); }

  if (io.dryRun) {
    return { dryRun: true, ...planFor(provider, name, io.env, Boolean(io.tlsUpgrade)) };
  }

  // The Cloudflare token shape, once, before any request or provider step, on every provider path (a bad value makes
  // fetch throw an error that quotes it). The message is fixed and never carries the value.
  if (io.token && !cfTokenShapeOk(io.token)) throw new Error(BAD_TOKEN_SHAPE);

  // The account and the organization, when they are not given: exactly one is derived, more than one is a stop.
  const shown = [];
  if (!io.acct) {
    const a = await deriveAccount({ token: io.token, fetchImpl: io.fetchImpl });
    if (a.stop) throw new Error(a.stop);
    io.acct = a.value;
    shown.push(`CLOUDFLARE_ACCOUNT_ID=${a.value}${a.name ? ` (${a.name})` : ''} (the only account this token sees)`);
  }
  if (provider === 'planetscale' && !psUpgrade) {
    let org = io.env.PSCALE_ORG;
    if (!org) {
      const g = await deriveOrg(io);
      if (g.stop) throw new Error(g.stop);
      org = g.value;
      shown.push(`PSCALE_ORG=${org} (the only organization this login sees)`);
    }
    io.env = { ...io.env, PSCALE_ORG: org, PS_DB_NAME: derived.db };
    if (derived.dbDerived) shown.push(`PS_DB_NAME=${derived.db} (the --name)`);
    shown.push(`PLACEMENT=${derived.placement} (${derived.placementDerived ? `from the PlanetScale region ${envOr(io.env, 'PS_REGION', PS_DEFAULT_REGION)}` : 'set'})`);
  }
  for (const s of shown) io.log(`derived: ${s}`);

  // The preflight runs BEFORE anything is created and reports every failure at once. skipPreflight is for tests.
  if (provider === 'planetscale' && !psUpgrade && !io.skipPreflight) {
    const rep = await preflight(io, { provider, scope: 'onboard' });
    if (!rep.ok) throw new Error(`${formatReport(rep)}\n(run: node deploy/onboard/onboard.mjs planetscale --check, for the full list)`);
    io.log('preflight: ok');
  }
  if (!io.acct || !io.token) throw new Error('set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
  // TM-NP1209-24: where this will write, before the first provider step. Names only for every override.
  io.log(`effective settings for onboard ${provider}, before the first write:`);
  io.log(`  account:  ${io.acct}`);
  io.log(`  config:   ${io.name || '(not set)'}${io.out ? `; contract file ${io.out}` : ''}`);
  if (provider === 'external') io.log(`  target:   ${io.env.MYSQL_HOST || '(MYSQL_HOST not set)'} (a host, not a secret)`);
  io.log(`  overrides set (names only): ${overridesSet(io.env, ONBOARD_OVERRIDES).join(' ') || '(none)'}`);
  // The output file is checked BEFORE the first provider step: an existing file stops the run here, not after the
  // database, the admin login and the Hyperdrive config are made (their ids would be in the log only). The exclusive
  // create at the write stays: this is the early answer, that is the guard.
  await outPathFree(io.out);
  const ctx = { acct: io.acct, token: io.token, fetchImpl: io.fetchImpl };

  // Azure reuse: with HYPERDRIVE_ID given, do NOT recreate and do NOT touch the server. Verify the config exists and emit it. The
  // contract file carries no AZ_DATABASE, AZ_USER or MADE_BY: this run made nothing, so a later `site remove` drops nothing.
  // A config that runs as the admin login is refused (F8).
  if (provider === 'azure' && io.env.HYPERDRIVE_ID) {
    const existing = await getHyperdriveConfig(ctx, io.env.HYPERDRIVE_ID);
    if (!io.tlsUpgrade && (typeof existing.origin?.host !== 'string' || !AZ_HOST_RE.test(existing.origin.host))) {
      throw new Error('refusing to reuse Azure Hyperdrive config: origin host must be <server>.mysql.database.azure.com');
    }
    if (io.env.AZ_MYSQL_ADMIN_USER && existing.origin && existing.origin.user === io.env.AZ_MYSQL_ADMIN_USER) {
      throw new Error('refusing: the existing Hyperdrive config runs as the admin login; make a per-site user with site_db.py and a new config');
    }
    io.log(`azure: reusing existing Hyperdrive config ${existing.id} (not recreated; nothing made on the server)`);
    if (io.tlsUpgrade) {
      const up = await upgradeAzureTls(ctx, existing.id);
      io.log(up.changed ? `azure: config ${existing.id} upgraded to ${AZURE_SSLMODE} with CA ${up.ca_id} (${up.reused_ca ? 'reused' : 'uploaded'}); read back and confirmed` : `azure: config ${existing.id} already uses ${AZURE_SSLMODE} with the DigiCert Global Root G2 CA ${up.ca_id}; nothing changed`);
    } else if (!existing.mtls || existing.mtls.sslmode !== AZURE_SSLMODE) io.log(`azure: note: config ${existing.id} does not use ${AZURE_SSLMODE} (the host name is not checked); it was not changed (add --tls-upgrade or AZ_TLS_UPGRADE=1 to upgrade it). See deploy/azure-mysql/README.md, TLS to Hyperdrive`);
    return finish(io, { provider, hyperdrive_id: existing.id, sql_mode: sqlMode, placement: azPlacement, host: existing.origin && existing.origin.host, database: existing.origin && existing.origin.database, user: existing.origin && existing.origin.user, note: 'reused existing Azure config; nothing was made on the server', reused: true });
  }

  // pagefeather#3103: a PlanetScale TLS upgrade of an existing config. The host must be exactly <label>.connect.psdb.cloud; the
  // PATCH carries { mtls } only and is read back. The contract file carries no PS_ORG, PS_DATABASE or MADE_BY: this run made nothing.
  if (psUpgrade) {
    // #3112: read the config first and settle the placement from its host, so a disagreeing PS_REGION or PLACEMENT stops before
    // any upload or PATCH. upgradePlanetscaleTls reads it again and keeps its own host check (the door does not trust this one).
    const before = await getHyperdriveConfig(ctx, io.env.HYPERDRIVE_ID);
    const beforeHost = before.origin && before.origin.host;
    if (typeof beforeHost !== 'string' || !PS_HOST_RE.test(beforeHost)) {
      throw new Error(`refusing to upgrade TLS on config ${io.env.HYPERDRIVE_ID}: origin host ${JSON.stringify(beforeHost)} is not a PlanetScale host (<region>.connect.psdb.cloud)`);
    }
    const placement = psUpgradePlacement(beforeHost, io.env);
    io.log(`derived: PLACEMENT=${placement} (${io.env.PLACEMENT ? 'set; checked against' : 'from'} the existing config host ${beforeHost})`);
    const up = await upgradePlanetscaleTls(ctx, io.env.HYPERDRIVE_ID);
    io.log(up.changed ? `planetscale: config ${io.env.HYPERDRIVE_ID} upgraded to ${PS_SSLMODE} with CA ${up.ca_id} (${up.reused_ca ? 'reused' : 'uploaded'}); read back and confirmed` : `planetscale: config ${io.env.HYPERDRIVE_ID} already uses ${PS_SSLMODE} with the ISRG Root X1 CA ${up.ca_id}; nothing changed`);
    const existing = await getHyperdriveConfig(ctx, io.env.HYPERDRIVE_ID);
    // The placement was settled from the host read first; a config whose host moved during the run gets no contract file.
    if (!existing.origin || existing.origin.host !== beforeHost) throw new Error(`config ${io.env.HYPERDRIVE_ID}: origin host changed during the run (was ${JSON.stringify(beforeHost)}, now ${JSON.stringify(existing.origin && existing.origin.host)}); no contract file written. Run again.`);
    return finish(io, { provider, hyperdrive_id: existing.id, sql_mode: sqlMode, placement, host: existing.origin && existing.origin.host, database: existing.origin && existing.origin.database, user: existing.origin && existing.origin.user, note: 'existing PlanetScale config; only its TLS setting was checked or changed; nothing was made on PlanetScale', reused: true });
  }

  // pagefeather#2371: the CA first, so a token without Account: SSL and Certificates, Write stops here, before a database or user is made.
  let caTls;
  if (provider === 'azure') {
    requireEnv(io.env, ['AZ_MYSQL_ADMIN_USER', 'AZ_MYSQL_ADMIN_PASSWORD'], 'azure'); // the cheap input checks first, as resolveAzure does
    const ca = await ensureAzureCa(ctx);
    caTls = { ca_certificate_id: ca.id, sslmode: AZURE_SSLMODE };
    io.log(`azure: ${ca.reused ? 'reusing' : 'uploaded'} the DigiCert Global Root G2 CA certificate ${ca.id}; the config will use ${AZURE_SSLMODE}`);
  }
  // pagefeather#3103: the same for PlanetScale, before the database is made (it bills from creation). Without an mtls block
  // Hyperdrive checks the chain but not the host name.
  if (provider === 'planetscale') {
    const ca = await ensurePlanetscaleCa(ctx);
    caTls = { ca_certificate_id: ca.id, sslmode: PS_SSLMODE };
    io.log(`planetscale: ${ca.reused ? 'reusing' : 'uploaded'} the ISRG Root X1 CA certificate ${ca.id}; the config will use ${PS_SSLMODE}`);
  }
  const resolver = provider === 'vultr' ? (x) => resolveVultr(x, name) : provider === 'azure' ? (x) => resolveAzure(x, name, azLimit) : RESOLVERS[provider];
  const { origin, host, database, user, note, org, mtls, nativeAzure } = provider === 'aws' || provider === 'gcp'
    ? await resolveManagedMysql(io, provider) : await resolver(io);
  const tls = caTls ?? mtls;
  let cfg;
  try { cfg = await createHyperdriveConfig(ctx, { name, origin, ...(tls ? { mtls: tls } : {}), ...(azLimit ? { originConnectionLimit: azLimit } : {}) }); }
  catch (e) {
    // The site password lives only in memory, so the environment scrub cannot know it. Remove it from the message here.
    const pw = origin && origin.password;
    if (pw && String(pw).length >= 8 && e && typeof e.message === 'string') e.message = e.message.split(String(pw)).join('[removed]');
    // #2583 (ernst S1 on #2597): no config means the database and user just made are of no use, and their cap would stay
    // in the server's sum. Drop them through the remove door (site_db.py drop: verify, drop, read back). A failed drop
    // is logged with the hand command; the config error is thrown in both cases.
    if (nativeAzure) {
      // On a lost response the config could already use the site credential. Keep the pair until it can be inspected.
      if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        try {
          await dropAzureSiteDb({ env: io.env, run: io.run, host }, database, user);
          io.log(`azure: dropped database ${database} and user ${user} after Hyperdrive refused the config. Both read back gone.`);
        } catch { io.log(`azure: check for database ${database} and user ${user}; the rollback did not read both back gone.`); }
      } else io.log(`azure: check the Hyperdrive config before removing database ${database} or user ${user}; the create result is uncertain.`);
    } else if (provider === 'azure' && AZ_NAME_RE.test(String(database)) && AZ_NAME_RE.test(String(user))) {
      const d = await io.run('python3', ['-I', SITE_DB_PY, 'drop', '--database', database, '--user', user], { env: azDbEnv({ ...io.env, AZ_MYSQL_HOST: host }) })
        .catch(() => ({ code: 2 }));
      io.log(d.code === 0
        ? `azure: the Hyperdrive config was not made, so database ${database} and user ${user} were dropped (site_db.py drop, read back)`
        : `azure: the Hyperdrive config was not made, and the drop of database ${database} and user ${user} failed (code ${d.code}); drop them by hand: site_db.py drop --database ${database} --user ${user}`);
    }
    throw e;
  }
  io.log(`hyperdrive: created config ${cfg.id} (caching disabled) for ${provider}`);
  if (azLimit) {
    const got = cfg.origin_connection_limit;
    io.log(got === azLimit
      ? `hyperdrive: origin_connection_limit ${got} (read back); the site user has MAX_USER_CONNECTIONS ${siteUserCap(azLimit)}`
      : `hyperdrive: note: asked for origin_connection_limit ${azLimit}, the config reads ${got === undefined ? '(no value)' : JSON.stringify(got)}; the site user has MAX_USER_CONNECTIONS ${siteUserCap(azLimit)}. Approach A needs Workers Paid (5 to 100)`);
  }
  return finish(io, { provider, hyperdrive_id: cfg.id, sql_mode: sqlMode, ...(derived ? { placement: derived.placement } : {}), ...(azPlacement ? { placement: azPlacement } : {}), ...(provider === 'planetscale' && org ? { ps_org: org, ps_database: database } : {}), ...(provider === 'azure' ? { az_database: database, az_user: user } : {}), host, database, user, note, reused: false });
}

// Emit the contract. Optionally write an env file (HYPERDRIVE_ID, SQL_MODE, PROVIDER, and PLACEMENT for planetscale) for Phase 2 (deploy/wfp
// site add, which PARSES it with deploy/wfp/adopt_env.py: never sourced). The file holds only the config id, the
// mode string and the provider name, no secret. It is made with exclusive create (flag wx: an existing file, a
// symlink or a path that is not a regular file is refused) and mode 0600 from the first byte, and is checked
// before any byte is written. Each value is allowlisted at this line: the id is 32 hex, the mode is a list of
// allowed names (provider-caps.mjs), the provider is in the fixed set.
export async function outPathFree(out) {
  if (!out) return;
  let st = null;
  try { st = await lstat(out); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`refusing: cannot check ${out} (${e.code || 'error'}); nothing was made`); }
  if (st) throw new Error(`refusing to write ${out}: it already exists (remove it or pick another path); nothing was made`);
  let pst = null;
  try { pst = await stat(dirname(out)); } catch { /* reported below */ }
  if (!pst || !pst.isDirectory()) throw new Error(`refusing to write ${out}: its directory does not exist; nothing was made`);
}
const PS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export function contractFile(result) {
  const id = String(result.hyperdrive_id), mode = String(result.sql_mode), provider = String(result.provider);
  if (!isHyperdriveId(id)) throw new Error('refusing to write the contract file: HYPERDRIVE_ID is not a 32-hex id');
  if (!sqlModeOk(mode)) throw new Error('refusing to write the contract file: SQL_MODE is not a list of allowed mode names');
  if (!providerCaps(provider)) throw new Error('refusing to write the contract file: PROVIDER is not in the fixed set');
  // psi1205 (#1745): PLACEMENT (the Worker region next to the database) rides along when onboard derived or was given one.
  let placement = '';
  if (result.placement !== undefined) {
    if (!PLACEMENT_RE.test(String(result.placement))) throw new Error('refusing to write the contract file: PLACEMENT is not host, smart, or <aws|gcp|azure>:<region>');
    placement = `PLACEMENT=${result.placement}\n`;
  }
  // #1749: the PlanetScale organization and database this tool MADE, so a later `site remove` can offer to delete that
  // database (and only that one): the record is a claim the remove proves again before any delete.
  let made = '';
  if (result.ps_org !== undefined || result.ps_database !== undefined) {
    if (typeof result.ps_org !== 'string' || typeof result.ps_database !== 'string' || !PS_ID_RE.test(result.ps_org) || !PS_ID_RE.test(result.ps_database)) throw new Error('refusing to write the contract file: PS_ORG or PS_DATABASE is not a plain name');
    made = `PS_ORG=${result.ps_org}\nPS_DATABASE=${result.ps_database}\nMADE_BY=onboard\n`;
  }
  // #2306: the Azure database and user this tool MADE (the twin of the PlanetScale record above). Both names, checked at the
  // write; no password, no host. `site add` records them and `site remove` proves them again before it drops anything.
  if (result.az_database !== undefined || result.az_user !== undefined) {
    if (made) throw new Error('refusing to write the contract file: a PlanetScale record and an Azure record together');
    if (provider !== 'azure' || typeof result.az_database !== 'string' || typeof result.az_user !== 'string' || !AZ_NAME_RE.test(result.az_database) || !AZ_NAME_RE.test(result.az_user)) throw new Error('refusing to write the contract file: AZ_DATABASE or AZ_USER is not a plain name');
    made = `AZ_DATABASE=${result.az_database}\nAZ_USER=${result.az_user}\nMADE_BY=onboard\n`;
  }
  return `HYPERDRIVE_ID=${id}\nSQL_MODE=${mode}\nPROVIDER=${provider}\n${placement}${made}`;
}
async function finish(io, result) {
  if (io.out) {
    const body = contractFile(result); // checked before the file exists
    let fh;
    try { fh = await open(io.out, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600); }
    catch (e) { throw new Error(`refusing to write ${io.out}: it must not exist yet (${e.code || 'error'}); remove it or pick another path`); }
    try { await fh.chmod(0o600); await fh.writeFile(body); } finally { await fh.close(); }
    io.log(`wrote ${io.out} (HYPERDRIVE_ID, SQL_MODE, PROVIDER${result.placement !== undefined ? ', PLACEMENT' : ''}${result.ps_org !== undefined ? ', PS_ORG, PS_DATABASE, MADE_BY' : ''}${result.az_database !== undefined ? ', AZ_DATABASE, AZ_USER, MADE_BY' : ''}; no secret; delete it after site add)`);
  }
  return result;
}

// The text main prints for a failure. The message is ours or from a Cloudflare reply, and no request error carries a
// header (cfFetch keeps only a safe code); as a last line, any secret value in the environment, and each piece of a
// multi-line one, is removed from it, so a token cannot reach stderr by any path.
export const describeError = scrubError;

// AZ_TLS_UPGRADE is the env form of --tls-upgrade (pagefeather#2399). Unset, empty or 0 is off; 1 is on; ANY other value
// (true, yes, "1 ") is refused, because a silent off on a typo is the same defect as a silent ignore. The env form with --check
// refuses like the flag form. Called where the merged value is read (main), before the preflight and before any request.
export function resolveTlsUpgrade(opts, env) {
  const v = env.AZ_TLS_UPGRADE;
  if (v !== undefined && v !== '' && v !== '0' && v !== '1') throw new Error('AZ_TLS_UPGRADE must be unset, empty, 0 or 1 (1 upgrades an existing config); refused');
  const on = Boolean(opts.tlsUpgrade) || v === '1';
  if (on && opts.check) throw new Error('--tls-upgrade or AZ_TLS_UPGRADE=1 changes a config: do not combine it with --check (unset AZ_TLS_UPGRADE)');
  return on;
}

// The entry point. The bin (bin/shell.mjs) calls this directly; it never relies on the isMain guard below (#1733 T2).
export async function main(argv = process.argv.slice(2), env = process.env, sink = { out: (m) => console.log(m), err: (m) => console.error(m) }) {
  const { provider, opts } = parseArgs(argv);
  const here = dirname(fileURLToPath(import.meta.url));
  // --host is the azure server (a name, not a secret). It is the same input as AZ_MYSQL_HOST; the flag wins.
  if (opts.host !== undefined) env = { ...env, AZ_MYSQL_HOST: opts.host };
  // --placement is the azure region of the server (a name, not a secret). The same input as PLACEMENT; the flag wins (#2367).
  if (opts.placement !== undefined) env = { ...env, PLACEMENT: opts.placement };
  const tlsUpgrade = resolveTlsUpgrade(opts, env);
  // pagefeather#3103: the env form is the azure one. A left-over AZ_TLS_UPGRADE=1 must not change a PlanetScale config: that
  // needs the --tls-upgrade flag on the command line. Refused loudly, before any request.
  if (provider !== 'azure' && env.AZ_TLS_UPGRADE === '1') throw new Error(`AZ_TLS_UPGRADE=1 is for the azure provider only; unset it (onboard ${provider}${provider === 'planetscale' ? ' takes --tls-upgrade with HYPERDRIVE_ID' : ''})`);
  const io = {
    env, run: makeRunner(), fetchImpl: fetch, log: (m) => sink.err(m),
    acct: env.CLOUDFLARE_ACCOUNT_ID || env.ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN,
    name: opts.name || env.ONBOARD_NAME, out: opts.out || env.ONBOARD_OUT, dryRun: Boolean(opts.dryRun), check: Boolean(opts.check), tlsUpgrade,
    mysqlTfDir: join(here, '..', 'mysql'),
  };
  const result = await onboard(provider, io);
  if (result.check) {
    sink.out(formatReport(result));
    return result.ok ? undefined : 1; // the caller (the shell, a --json envelope) gets the code, not a side effect on the process (#3250 N-new-3)
  }
  sink.out(JSON.stringify(result, null, 2));
}

// The exit code of the program door: 0, 2 for a refusal, 1 for anything else (the codes the door had before the shell ran it, #3250 D-4).
export const doorExitCode = (code) => (code === 0 || code === undefined ? 0 : code === 2 ? 2 : 1);

// Run as `node deploy/onboard/onboard.mjs`. A real-path compare, so a spaced or symlinked path still runs (#1733 T2).
if (isMain(import.meta.url)) {
  // The program door goes through the shell's one catch (bin/shell.mjs run), which scrubs every line and returns the exit code,
  // so no environment value is a source for a log call here. Every provider stays reachable: this is the shell's dispatcher
  // with `onboard` bound to main, not the package's provider gate.
  // onboard has no --json; the shell would answer it with an envelope the program never had, so the door refuses it first (#3250 D-3).
  if (process.argv.slice(2).includes('--json')) {
    process.stderr.write('error: onboard has no --json option. Use `pagefeather db create|attach <provider> --json` for the machine form. Nothing was run.\n');
    process.exit(2);
  }
  const door = { onboard: { about: 'onboard', usage: async () => PROVIDER_USAGE, run: (argv, env, io) => main(argv, env, io) } };
  import('../../bin/shell.mjs').then((m) => m.run(['onboard', ...process.argv.slice(2)], process.env, { subcommands: door }))
    .then((code) => { if (code) process.exitCode = doorExitCode(code); });
}
