// The npm Azure path uses the same MySQL client, CA, account policy and grants as site_db.py.
import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AZURE_CA_PEM, AZURE_CA_SHA256 } from './azure-ca.mjs';
import { AZ_HOST_RE } from './hyperdrive.mjs';

export const AZ_NAME_RE = /^[a-z][a-z0-9]{2,31}$/;
const reserved = new Set(['mysql', 'sys', 'information_schema', 'performance_schema', 'root', 'azure_superuser',
  'azure_sys', 'flexibleserverdb', 'mysql_native_password']);
const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'INDEX', 'DROP', 'REFERENCES',
  'TRIGGER', 'CREATE TEMPORARY TABLES', 'LOCK TABLES'];

function checkNames(database, user, admin) {
  for (const name of [database, user]) {
    if (!AZ_NAME_RE.test(name) || reserved.has(name) || name === admin) throw new Error('Azure site names must be distinct from system and admin names and match ^[a-z][a-z0-9]{2,31}$');
  }
  if (database === user) throw new Error('The Azure database and site user must have different names.');
}

const account = (user) => `'${user}'@'%'`;
const schemaCount = (database) => `SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = '${database}'`;
const userCount = (user) => `SELECT COUNT(*) FROM mysql.user WHERE User = '${user}' AND Host = '%'`;

async function scalar(sql, statement) {
  const value = (await sql(statement)).trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('MySQL returned an unreadable count.');
  return Number(value);
}

async function withMysql({ env, run, host }, fn) {
  const admin = env.AZ_MYSQL_ADMIN_USER, password = env.AZ_MYSQL_ADMIN_PASSWORD;
  if (!AZ_HOST_RE.test(host) || !admin || !password) throw new Error('An exact Azure MySQL host and admin login are required.');
  const dir = await mkdtemp(join(tmpdir(), 'pf-azure-mysql-'));
  try {
    let ca = env.AZ_MYSQL_SSL_CA;
    if (!ca) {
      if (new X509Certificate(AZURE_CA_PEM).fingerprint256 !== AZURE_CA_SHA256) throw new Error('The bundled Azure CA fingerprint does not match.');
      ca = join(dir, 'ca.pem');
      await writeFile(ca, AZURE_CA_PEM, { flag: 'wx', mode: 0o600 });
    }
    const argv = ['--no-defaults', '--no-login-paths', '--protocol=TCP', '--batch', '--raw', '--skip-column-names',
      '--binary-mode', '--connect-timeout=15', '--ssl-mode=VERIFY_IDENTITY', '--ssl-ca=' + ca,
      '--host=' + host, '--port=3306', '--user=' + admin];
    const childEnv = { ...(env.PATH ? { PATH: env.PATH } : {}), MYSQL_PWD: password };
    const sql = async (statement) => {
      let response;
      try {
        response = await run(env.PF_MYSQL_BIN || 'mysql', argv, { env: childEnv, input: statement + '\n', timeout: 120000 });
      } catch {
        throw new Error('The MySQL client could not be run. Check that mysql is on PATH or set PF_MYSQL_BIN.');
      }
      if (response.code !== 0) throw new Error('A MySQL statement failed or lost its response. The client output is withheld.');
      return response.stdout;
    };
    return await fn(sql, admin);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function verifyGrants(sql, database, user) {
  const rows = (await sql(`SHOW GRANTS FOR ${account(user)}`)).trim().split(/\r?\n/);
  const seen = new Set();
  for (const row of rows) {
    const match = /^GRANT\s+([A-Z ,]+)\s+ON\s+(\*|\x60[a-z][a-z0-9]{2,31}\x60)\.\*\s+TO\s+(?:\x60([a-z][a-z0-9]{2,31})\x60@\x60%\x60|'([a-z][a-z0-9]{2,31})'@'%')$/i.exec(row.trim());
    if (!match || (match[3] || match[4]) !== user) throw new Error('The Azure grants guard refused an unrecognized grant.');
    const granted = match[1].trim().toUpperCase().split(/\s*,\s*/);
    if (match[2] === '*' && granted.length === 1 && granted[0] === 'USAGE') continue;
    if (match[2] !== '\x60' + database + '\x60' || granted.some((privilege) => !privileges.includes(privilege))) {
      throw new Error('The Azure grants guard refused privileges outside the site database allowlist.');
    }
    for (const privilege of granted) seen.add(privilege);
  }
  if (seen.size !== privileges.length) throw new Error('The Azure grants guard found missing privileges.');
}

async function dropOne(sql, statement, count) {
  await sql(statement);
  if (await scalar(sql, count) !== 0) throw new Error('MySQL did not confirm the resource was removed.');
}

export async function createAzureSiteDb(io, database, cap) {
  return withMysql(io, async (sql, admin) => {
    const user = 'u' + randomBytes(8).toString('hex');
    const password = randomBytes(20).toString('hex');
    checkNames(database, user, admin);
    if (!Number.isInteger(cap) || cap < 1 || cap > 500) throw new Error('MAX_USER_CONNECTIONS must be an integer from 1 to 500.');
    const schema = schemaCount(database), login = userCount(user);
    if (await scalar(sql, schema) !== 0 || await scalar(sql, login) !== 0) throw new Error('The Azure database or user already exists. No resource was adopted.');
    const total = await scalar(sql, 'SELECT @@GLOBAL.max_connections');
    const used = await scalar(sql, 'SELECT COALESCE(SUM(max_user_connections), 0) FROM mysql.user WHERE max_user_connections > 0');
    if (cap + used + 10 > total) throw new Error('The Azure server does not have room for the requested site connection cap.');

    const steps = [
      { label: `database ${database}`, create: `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`, drop: `DROP DATABASE \`${database}\``, count: schema },
      { label: `user ${user}`, create: `CREATE USER ${account(user)} IDENTIFIED BY '${password}' REQUIRE SSL WITH MAX_USER_CONNECTIONS ${cap}`, drop: `DROP USER ${account(user)}`, count: login },
    ];
    const made = [];
    let pending;
    try {
      for (const step of steps) {
        pending = step.label;
        await sql(step.create);
        made.unshift(step);
        pending = undefined;
      }
      await sql(`GRANT ${privileges.join(', ')} ON \`${database}\`.* TO ${account(user)}`);
      await verifyGrants(sql, database, user);
      const settings = await sql(`SHOW CREATE USER ${account(user)}`);
      if (!/\bREQUIRE\s+SSL\b/i.test(settings) || !new RegExp(`\\bMAX_USER_CONNECTIONS\\s+${cap}\\b`, 'i').test(settings)) {
        throw new Error('The Azure user did not read back with REQUIRE SSL and the requested connection cap.');
      }
    } catch (e) {
      const left = pending ? [pending] : [];
      for (const step of made) {
        try { await dropOne(sql, step.drop, step.count); } catch { left.push(step.label); }
      }
      if (left.length) throw new Error(`${e.message} Check these Azure resources before retrying: ${left.join(', ')}.`);
      throw e;
    }
    return { database, user, password };
  });
}

// Only used to undo resources made in this invocation after a definite Hyperdrive rejection.
export async function dropAzureSiteDb(io, database, user) {
  return withMysql(io, async (sql, admin) => {
    checkNames(database, user, admin);
    const schema = schemaCount(database), login = userCount(user);
    if (await scalar(sql, schema) !== 1 || await scalar(sql, login) !== 1) throw new Error('Could not prove the Azure database and user both exist.');
    await verifyGrants(sql, database, user);
    await dropOne(sql, `DROP USER ${account(user)}`, login);
    await dropOne(sql, `DROP DATABASE \`${database}\``, schema);
  });
}
