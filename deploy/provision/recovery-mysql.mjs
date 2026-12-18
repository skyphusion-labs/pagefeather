// The same direct-provider transport as deploy/export.sh and deploy/import.sh.
// The Worker never receives database credentials or runs imported MySQL SQL.
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cfFetch } from './cf.mjs';

const MAX_DUMP = 256 * 1024 * 1024;
const DEFAULT_PORT = 3306;
const IDENTIFIER = /^[A-Za-z0-9_]{1,64}$/;
const SITE_PREFIX = 'wp_';
const REQUIRED_TABLES = ['wp_options', 'wp_posts', 'wp_users'];
const CACHE_VERSIONS = 'wp_skyph_cache_versions';
const CA_PATHS = ['/etc/ssl/cert.pem', '/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt'];

function client(name, args, input = '', limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    // Do not inherit Cloudflare, WordPress or unrelated provider credentials.
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR'].flatMap((key) =>
      process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    let child;
    try { child = spawn(name, args, { env, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(900_000) }); }
    catch { reject(new Error(`Could not start the MySQL ${name} client.`)); return; }
    const buffers = [];
    let size = 0;
    child.stdin.on('error', () => { /* the exit status decides whether the client read its input */ });
    child.once('error', (err) => reject(new Error(err.code === 'ENOENT'
      ? `Install the Oracle MySQL ${name} client to use MySQL recovery.` : `The MySQL ${name} client could not complete.`)));
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        child.kill();
        reject(new Error('MySQL recovery output exceeded the size limit.'));
      } else buffers.push(chunk);
    });
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(buffers));
      else reject(new Error(`MySQL ${name} exited ${code ?? 'without a status'}. Check provider access and the MySQL connection settings.`));
    });
    child.stdin.end(input);
  });
}

async function connection(ctx, id, env) {
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`, { fetchImpl: ctx.fetchImpl });
  const origin = r.result?.origin;
  const host = origin?.host;
  const port = origin?.port ?? DEFAULT_PORT;
  const database = origin?.database;
  if (!r.ok || r.result?.id !== id || origin?.scheme !== 'mysql'
      || typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535
      || origin.access_client_id || !IDENTIFIER.test(database || '')) {
    throw new Error('Expected a readable Hyperdrive config for a direct MySQL origin with a simple database name.');
  }
  // Require the direct client's intended target, rather than treating its
  // ambient credentials as authority to connect to an arbitrary origin.
  if (env.MYSQL_HOST?.toLowerCase() !== host.toLowerCase() || env.MYSQL_DATABASE !== database
      || String(env.MYSQL_PORT || DEFAULT_PORT) !== String(port)) {
    throw new Error('MYSQL_HOST, MYSQL_PORT and MYSQL_DATABASE must match the selected Hyperdrive origin.');
  }
  const user = env.MYSQL_USER, password = env.MYSQL_PASSWORD;
  if (!user || !password || /[\r\n\0]/.test(user + password)) throw new Error('Set MYSQL_USER and MYSQL_PASSWORD for the direct MySQL connection.');
  let ca = env.MYSQL_SSL_CA;
  if (!ca) {
    for (const path of CA_PATHS) {
      try { await access(path); ca = path; break; } catch { /* try the next platform's CA bundle */ }
    }
  }
  if (!ca || /[\r\n\0]/.test(ca)) throw new Error('Set MYSQL_SSL_CA to a trusted CA bundle for the MySQL server.');
  return { id, host, port, database, user, password, ca };
}

function clientConfig(config) {
  const quote = (value) => '"' + String(value).replace(/[\\"]/g, '\\$&') + '"';
  return [
    '[client]', `host=${quote(config.host)}`, `port=${config.port}`,
    `user=${quote(config.user)}`, `password=${quote(config.password)}`,
    'ssl-mode=VERIFY_IDENTITY', `ssl-ca=${quote(config.ca)}`, '',
  ].join('\n');
}

function countsEqual(a, b) {
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, count]) => b[name] === count);
}

export async function withRecoveryMysql(ctx, id, env, run) {
  const config = await connection(ctx, id, env);
  const directory = await mkdtemp(join(tmpdir(), 'pagefeather-recovery-mysql-'));
  try {
    const file = join(directory, 'client.cnf');
    await writeFile(file, clientConfig(config), { flag: 'wx', mode: 0o600 });
    const shared = [`--defaults-file=${file}`, '--no-login-paths', '--protocol=TCP'];
    const text = async (sql) => (await client('mysql', [
      ...shared, '--batch', '--skip-column-names', '--raw', '--execute', sql, '--', config.database,
    ])).toString('utf8').trimEnd();
    const listTables = async () => (await text('SHOW FULL TABLES')).split('\n').filter(Boolean).map((line) => line.split('\t'));
    const wpTables = async () => {
      const names = (await listTables()).filter(([name]) => name.startsWith(SITE_PREFIX) && name !== CACHE_VERSIONS);
      if (names.some(([name, type]) => !IDENTIFIER.test(name) || type !== 'BASE TABLE')) throw new Error('The MySQL site contains a table or view unsupported by this backup.');
      return names.map(([name]) => name);
    };
    const count = async (tables) => {
      const counts = Object.create(null);
      for (const table of tables) {
        const result = await text(`SELECT COUNT(*) FROM \`${table}\``);
        if (!/^\d+$/.test(result) || !Number.isSafeInteger(Number(result))) throw new Error('Could not verify MySQL table row counts.');
        counts[table] = Number(result);
      }
      return counts;
    };
    const targetIsEmpty = async () => {
      // Trusted mysqldump SQL is executed only by a user confined to the
      // destination schema. Reject global privilege, roles and grant options.
      const grants = (await text('SHOW GRANTS FOR CURRENT_USER')).split('\n');
      const literal = config.database.replaceAll('_', '\\_');
      const scopes = new Set([literal]);
      if (literal !== config.database && await text('SELECT @@GLOBAL.partial_revokes') === '1') scopes.add(config.database);
      const schemaGrant = (grant) => scopes.has(/^GRANT [A-Z ,]+ ON `([^`]+)`\.\* TO /.exec(grant)?.[1]);
      if (!grants.some(schemaGrant)
        || grants.some((grant) => /WITH GRANT OPTION|WITH ADMIN OPTION/i.test(grant)
          || !(grant.startsWith('GRANT USAGE ON *.* TO ') || schemaGrant(grant)))) {
        throw new Error('Use a MySQL restore user whose grants are limited to the selected database.');
      }
      if ((await listTables()).length) throw new Error('MySQL restore requires a fresh, empty database.');
    };
    const checkTarget = async (backup) => {
      const source = backup.mysql;
      if (!source || typeof source.host !== 'string' || !IDENTIFIER.test(source.database || '')
        || !Number.isInteger(source.port) || !REQUIRED_TABLES.every((t) => t in backup.counts)
        || Object.keys(backup.counts).some((t) => !IDENTIFIER.test(t) || !t.startsWith(SITE_PREFIX) || t === CACHE_VERSIONS)) {
        throw new Error('The backup has no valid MySQL origin or standalone WordPress table inventory.');
      }
      if (source.id === id || (source.host.toLowerCase() === config.host.toLowerCase()
        && source.port === config.port && source.database.toLowerCase() === config.database.toLowerCase())) {
        throw new Error('Choose a different database for restore. The source database is retained.');
      }
      await targetIsEmpty();
    };
    return await run({
      checkTarget,
      async dump() {
        const tables = await wpTables();
        if (!REQUIRED_TABLES.every((t) => tables.includes(t))) throw new Error('The MySQL origin lacks required WordPress tables.');
        const counts = await count(tables);
        const data = await client('mysqldump', [
          ...shared, '--hex-blob', '--no-tablespaces', '--set-gtid-purged=OFF', '--single-transaction',
          '--skip-lock-tables', '--skip-add-locks', '--skip-add-drop-table', '--skip-triggers',
          '--', config.database, ...tables,
        ], '', MAX_DUMP);
        if (!data.length || !data.subarray(-256).toString('utf8').includes('-- Dump completed on ')
          || !countsEqual(counts, await count(await wpTables()))) {
          throw new Error('The MySQL dump is incomplete or the site changed during the dump.');
        }
        const { host, port, database } = config;
        return { data, counts, mysql: { id, host, port, database } };
      },
      async restore(data, backup) {
        await checkTarget(backup);
        if (!data.subarray(-256).toString('utf8').includes('-- Dump completed on ')) throw new Error('The MySQL dump is incomplete.');
        await client('mysql', [...shared, '--binary-mode', '--local-infile=0', '--one-database', '--', config.database], data);
        if (!countsEqual(backup.counts, await count(await wpTables()))) throw new Error('Restored MySQL table counts do not match.');
      },
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
