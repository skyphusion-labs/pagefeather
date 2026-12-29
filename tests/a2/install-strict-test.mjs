// #4514: the real first install of a NEW approach A site, on a MySQL with its default (strict) sql_mode.
// The real INSTALL text (runtime/install-wordpress.mjs), the real drop-in (runtime/php/hyperdrive-db.php), a real
// WordPress core and a real server. HYPERDRIVE_SQL_MODE is what aBindings gives a new site, taken through the same
// check as the Worker (normalizeSqlMode), so this test is red when a new site gets no mode.
// The control runs the same install with an explicit empty mode, on a new database: it must fail, which shows that the
// server is strict. The Worker and Hyperdrive are not here: tests/a2/install-strict.php stands in for both.
//
//   PF_TEST_MYSQL_HOST, _PORT, _ADMIN_USER, _ADMIN_PASSWORD: a disposable MySQL 8.4 with its default sql_mode.
//   PF_WP_ZIP: the WordPress zip of runtime/build.sh (the sha1 pinned there).
//   node tests/a2/install-strict-test.mjs
// Exit 0: all checks passed. 1: a check failed. 2: it could not measure.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aBindings } from '../../deploy/provision/wp-site-config.mjs';
import { normalizeSqlMode } from '../../deploy/provision/provider-caps.mjs';
import { INSTALL } from '../../runtime/install-wordpress.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cannot = (why) => { console.error(`could not measure: ${why}`); process.exit(2); };
for (const k of ['PF_TEST_MYSQL_HOST', 'PF_TEST_MYSQL_PORT', 'PF_TEST_MYSQL_ADMIN_USER', 'PF_TEST_MYSQL_ADMIN_PASSWORD', 'PF_WP_ZIP']) {
  if (!process.env[k]) cannot(`${k} is not set`);
}
const pinned = /^WP_SHA1=([0-9a-f]{40})$/m.exec(readFileSync(join(root, 'runtime', 'build.sh'), 'utf8'))?.[1];
if (!pinned || createHash('sha1').update(readFileSync(process.env.PF_WP_ZIP)).digest('hex') !== pinned) cannot('PF_WP_ZIP is not the zip that runtime/build.sh pins');

let fail = 0;
const ok = (name, condition, why = '') => { console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${condition || !why ? '' : ` :: ${why}`}`); if (!condition) fail++; };
const work = mkdtempSync(join(tmpdir(), 'pf-install-strict-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
execFileSync('unzip', ['-q', process.env.PF_WP_ZIP, '-d', work]);
const wp = join(work, 'wordpress');
for (const file of readdirSync(join(root, 'runtime', 'php'))) {
  if (/^hyperdrive-.*\.(php|json)$/.test(file)) copyFileSync(join(root, 'runtime', 'php', file), join(wp, 'wp-content', file === 'hyperdrive-db.php' ? 'db.php' : file));
}
copyFileSync(join(root, 'deploy', 'provision', 'hyperdrive-sql-modes.json'), join(wp, 'wp-content', 'hyperdrive-sql-modes.json'));
const helper = join(root, 'tests', 'a2', 'install-strict.php');
const php = (...args) => execFileSync('php', [helper, ...args], { encoding: 'utf8' });

// One install on a new database, as a new site with these aBindings inputs gets it.
function install(label, inputs) {
  const db = `pf_install_strict_${label}`;
  let serverMode;
  try { serverMode = php('reset', db); } catch (e) { cannot(`no MySQL to test against: ${String(e.message).slice(0, 200)}`); }
  if (!/\bSTRICT_TRANS_TABLES\b/.test(serverMode) || !/\bNO_ZERO_DATE\b/.test(serverMode)) cannot(`the server's sql_mode is not the MySQL 8 default: ${serverMode}`);
  const binding = aBindings({ mediaBucket: 'b', hyperdriveId: 'HD', siteOrigin: 'http://wp.invalid', ...inputs }).find((b) => b.name === 'HYPERDRIVE_SQL_MODE');
  const mode = normalizeSqlMode(binding?.text);
  writeFileSync(join(wp, 'wp-config.php'), `<?php
define('DB_NAME', ${JSON.stringify(db)}); define('DB_USER', 'u'); define('DB_PASSWORD', 'p'); define('DB_HOST', 'h');
define('DB_CHARSET', 'utf8mb4'); define('DB_COLLATE', '');
foreach (array('AUTH', 'SECURE_AUTH', 'LOGGED_IN', 'NONCE') as $pf_k) { define($pf_k . '_KEY', 'test-only-' . $pf_k); define($pf_k . '_SALT', 'test-only-' . $pf_k); }
define('WP_HOME', 'http://wp.invalid'); define('WP_SITEURL', 'http://wp.invalid');
define('WP_HTTP_BLOCK_EXTERNAL', true); define('DISABLE_WP_CRON', true); define('AUTOMATIC_UPDATER_DISABLED', true);
${mode === null ? '' : `define('HYPERDRIVE_SQL_MODE', ${JSON.stringify(mode)});\n`}$table_prefix = 'wp_';
if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/');
require_once ABSPATH . 'wp-settings.php';
`);
  writeFileSync(join(work, 'admin-password'), 'test-only-password-1234\n');
  writeFileSync(join(work, 'admin-email'), 'admin@example.com\n');
  writeFileSync(join(work, 'site-title'), 'Strict\n');
  // The quoted /tmp paths first: the work folder can itself be under a /tmp.
  const script = INSTALL.replaceAll("'/tmp/", `'${work}/`).replaceAll('/wordpress/wp-load.php', join(wp, 'wp-load.php'));
  writeFileSync(join(work, 'install.php'), script);
  const env = { ...process.env, PF_TEST_DB: db };
  delete env.HYPERDRIVE_SQL_MODE;
  const run = spawnSync('php', ['-d', `auto_prepend_file=${helper}`, '-d', 'sendmail_path=/usr/bin/true', '-d', 'error_reporting=E_ERROR', join(work, 'install.php')], { encoding: 'utf8', env, timeout: 180000 });
  // The answer is the last JSON object of the output (WordPress prints database errors before it).
  const at = run.stdout.lastIndexOf('{"installed"');
  let answer = null;
  try { answer = JSON.parse(run.stdout.slice(at)); } catch { /* no answer */ }
  const tables = php('tables', db).split('\n').filter(Boolean);
  const errors = run.stderr.split('\n').filter((l) => /^mysql error /.test(l));
  // 1146 (no such table) is normal in a first install; 1067 (invalid default value) is the strict refusal.
  const refused = errors.filter((l) => l === 'mysql error 1067').length;
  console.log(`  ${label}: mode ${JSON.stringify(mode)}, exit ${run.status}, ${tables.length} tables, ${refused} errors 1067`);
  return { run, answer, tables, refused };
}

const made = install('new', {});
ok('#4514 a new site, no provider: the install says installed', made.answer?.installed === true, `${made.run.status} ${made.run.stdout.slice(-400)} ${made.run.stderr.slice(-400)}`);
ok('#4514 a new site: the 12 WordPress core tables are there', made.tables.length === 12 && made.refused === 0, `${made.tables.join(' ')} 1067: ${made.refused}`);
const none = install('control', { hyperdriveSqlMode: '' });
ok('control: with no mode the same server refuses some tables, and the install does not say installed', none.answer?.installed === false && none.tables.length > 0 && none.tables.length < 12 && none.refused > 0, `${JSON.stringify(none.answer)} ${none.tables.length}`);
for (const db of ['pf_install_strict_new', 'pf_install_strict_control']) { try { php('reset', db); } catch { /* the server is disposable */ } }
console.log(fail ? `${fail} failed` : 'install-strict-test: all ok');
process.exit(fail ? 1 : 0);
