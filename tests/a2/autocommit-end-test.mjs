// #5027: what is left in the database when a request with autocommit off ends.
//
// Real: the drop-in and the userland mysqli (PHP CLI, tests/a2/autocommit-end.php), the lean bridge with its MySQL
// client, settleDbRun, and MySQL. Stand-ins: a node:net socket for cloudflare:sockets, and the exit status of PHP CLI
// (255 after a fatal error) for the exit code of php-wasm. The Worker's request code is in
// runtime/tests/r2-commit-point.test.mjs. Each list is the statements as MySQL gets them.
//
//   PF_TEST_MYSQL_HOST, _PORT, _ADMIN_USER, _ADMIN_PASSWORD: a disposable MySQL 8.4.
//   node --import ./runtime/tests/fixtures/lean/register.mjs tests/a2/autocommit-end-test.mjs
// Exit 0: all checks passed. 1: a check failed. 2: it could not measure.
import { execFileSync, spawn } from 'node:child_process';
import { connect as tcp } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { settleDbRun } from '../../runtime/db-lifecycle.mjs';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import * as bridge from '../../runtime/mysql-lean-bridge.js';

const cannot = (why) => { console.error(`could not measure: ${why}`); process.exit(2); };
for (const k of ['PF_TEST_MYSQL_HOST', 'PF_TEST_MYSQL_PORT', 'PF_TEST_MYSQL_ADMIN_USER', 'PF_TEST_MYSQL_ADMIN_PASSWORD']) {
  if (!process.env[k]) cannot(`${k} is not set`);
}
const helper = join(dirname(fileURLToPath(import.meta.url)), 'autocommit-end.php');
const php = (what) => execFileSync('php', [helper, what], { encoding: 'utf8' });

globalThis.__leanSocket = ({ hostname, port }) => {
  const s = tcp(port, hostname);
  return { readable: Readable.toWeb(s), writable: Writable.toWeb(s), close: () => s.destroy() };
};
const env = { HYPERDRIVE: {
  host: process.env.PF_TEST_MYSQL_HOST, port: process.env.PF_TEST_MYSQL_PORT, user: process.env.PF_TEST_MYSQL_ADMIN_USER,
  password: process.env.PF_TEST_MYSQL_ADMIN_PASSWORD, database: 'pf_autocommit_end_test',
} };
let sent = [];
const query = LeanMysql.prototype.query;
LeanMysql.prototype.query = function (sql) { sent.push(sql); return query.call(this, sql); };
const dbHandler = { settle: bridge.mysqlSettle };

let fail = 0;
const same = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` :: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
  if (!ok) fail++;
};

// One request. `before` runs after PHP ended and before the settle.
async function request(name, before) {
  try { php('setup'); } catch (e) { cannot(`no MySQL to test against: ${String(e.message).slice(0, 200)}`); }
  sent = [];
  bridge.mysqlReset();
  const child = spawn('php', [helper, name], { stdio: ['pipe', 'pipe', 'pipe'] });
  const done = new Promise((resolve) => child.on('close', resolve));
  child.stderr.resume();
  for await (const line of createInterface({ input: child.stdout })) {
    if (!line.startsWith('\x01')) continue;
    const reply = await bridge.mysqlQuery(env, JSON.parse(line.slice(1)));
    child.stdin.write(`${JSON.stringify(reply)}\n`);
  }
  const code = await done;
  if (before) await before();
  const settled = await settleDbRun(dbHandler, code === 255);
  await bridge.mysqlEnd();
  return { code, settled, sent: [...sent], rows: Number(php('count')) };
}

const OFF = 'SET autocommit = 0';
const START = 'START TRANSACTION';
const INSERT = 'INSERT INTO kept VALUES (1)';

let r = await request('normal');
same('normal end: statements', r.sent, [OFF, START, INSERT, 'COMMIT']);
same('normal end: exit code, rows', [r.code, r.rows], [0, 1]);
r = await request('exit');
same('exit: statements', r.sent, [OFF, START, INSERT, 'COMMIT']);
same('exit: exit code, rows', [r.code, r.rows], [0, 1]);
r = await request('fatal');
same('fatal error: statements', r.sent, [OFF, START, INSERT, 'ROLLBACK']);
same('fatal error: exit code, rows, answer', [r.code, r.rows, r.settled], [255, 0, { rolledBack: true }]);
r = await request('late writes');
same('writes in a destructor and a late shutdown function: statements', r.sent, [OFF, START, INSERT, INSERT, INSERT, 'COMMIT']);
same('writes in a destructor and a late shutdown function: rows', r.rows, 3);
r = await request('plugin begin');
same('a BEGIN of a plugin with no COMMIT: statements, rows', [r.sent, r.rows], [['BEGIN', INSERT], 0]);

// The connection is gone before the last COMMIT.
r = await request('normal', () => php('kill'));
same('a failed last COMMIT: it is reported, the result unknown', [r.settled?.failed, r.settled?.unknown], [true, true]);
same('a failed last COMMIT: rows', r.rows, 0);

process.exit(fail ? 1 : 0);
