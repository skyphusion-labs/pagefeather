// /_sqlimport on a REAL kind a site: the import runs on a connection of its own (#1478).
//   node --test spikes/b2-wordpress/tests/sqlimport-run-connection.test.mjs
// Measured by strummer on a deployed kind a WfP site (2026-11-28, main 6106f93): the script's bindings are HYPERDRIVE
// and PHP_RUNTIME. There is NO PHP_IN_DO and NO DB_IN_DO, so the #1498 409 guard (PHP_IN_DO=on) never fires, and the
// request takes the worker branch, which called sqlImport with the lean client's module-level connection and no
// per-run lifecycle: "Cannot perform I/O on behalf of a different request". index.js cannot be imported here
// (cloudflare:workers), so the branch is checked as shipped source and the behaviour is checked with the real
// sql-import.js and db-lifecycle.mjs against a fake socket that follows workerd's rule (a socket belongs to the I/O
// context that opened it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withDbRun } from '../db-lifecycle.mjs';

const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

// The bindings a deployed kind a site really has (strummer, rr1128a, read back): Hyperdrive and the runtime object.
const kindAEnv = { HYPERDRIVE: { host: 'h' }, PHP_RUNTIME: {}, SPIKE_TOKEN: 'tok', PHP_ENV: '{"WP_TABLE_PREFIX":"wp_"}' };

function workerBranch() {
	const serve = src.slice(src.indexOf('async serve(req, env, ctx)'), src.indexOf('export class Pages'));
	const at = serve.indexOf("url.pathname === '/_sqlimport'");
	const end = serve.indexOf("url.pathname === '/_ocversions'");
	assert.ok(at >= 0 && end > at, 'the worker has no /_sqlimport branch before /_ocversions');
	return serve.slice(at, end);
}

test('the real kind a env takes the worker branch, and that branch runs sqlImport under the PHP lock', () => {
	assert.equal(kindAEnv.PHP_IN_DO, undefined, 'a real kind a site has no PHP_IN_DO, so the 409 guard cannot fire');
	const b = workerBranch();
	const guard = b.indexOf("env.PHP_IN_DO === 'on'");
	const run = b.indexOf('sqlImport(');
	assert.ok(guard >= 0 && run > guard, 'the PHP_IN_DO=on forward comes first; the rest is the kind a (no PHP_IN_DO) path');
	assert.match(b.slice(run - 40, run), /withPhp\(\(\) => $/, 'sqlImport must run inside withPhp (withDbRun: one connection per run, #1087)');
	assert.doesNotMatch(b.replace(/withPhp\(\(\) => sqlImport\(/, ''), /return sqlImport\(/, 'no bare sqlImport call is left on the worker path');
});

async function loadSqlImport() {
	const dir = mkdtempSync(join(tmpdir(), 'sqlimport-run-'));
	copyFileSync(new URL('../sql-import.js', import.meta.url), join(dir, 'sql-import.mjs'));
	copyFileSync(new URL('../token-equal.mjs', import.meta.url), join(dir, 'token-equal.mjs'));
	const mod = await import(pathToFileURL(join(dir, 'sql-import.mjs')).href);
	rmSync(dir, { recursive: true, force: true });
	return mod.sqlImport;
}

// The lean bridge's shape (mysql-lean-bridge.js): ONE module-level connection, opened by the first statement.
function fakeLeanBridge() {
	let conn = null;
	let ctx = 'none';
	const log = { opened: 0, ended: 0 };
	return {
		log,
		setContext(c) { ctx = c; },
		async query(_env, m) {
			const sql = m.mysql;
			if (!conn) { conn = { owner: ctx }; log.opened++; }
			if (conn.owner !== ctx) throw new Error('Cannot perform I/O on behalf of a different request');
			if (sql === 'SELECT VERSION()') return { ok: true, rows: [['10.11.6-MariaDB']] };
			if (sql === 'SELECT @@max_allowed_packet') return { ok: true, rows: [['16777216']] };
			if (sql === 'SELECT @@SESSION.sql_mode') return { ok: true, rows: [['NO_AUTO_VALUE_ON_ZERO']] };
			return { ok: true, rows: [] };
		},
		reset() { conn = null; },
		async end() { const c = conn; conn = null; if (c) log.ended++; },
		get held() { return conn; },
	};
}

const call = async (sqlImport, db, context, wrap) => {
	db.setContext(context);
	const url = new URL('https://site.example/_sqlimport?info=1');
	const req = new Request(url, { headers: { 'x-spike-token': 'tok' } });
	const run = () => sqlImport(req, kindAEnv, url, db);
	const r = await (wrap ? withDbRun(db, run) : run());
	return { status: r.status, text: await r.text() };
};

test('RED: with no per-run lifecycle, the second request reuses the first request socket and fails (the 2026-11-28 finding)', async () => {
	const sqlImport = await loadSqlImport();
	const db = fakeLeanBridge();
	const first = await call(sqlImport, db, 'request-1', false);
	assert.equal(first.status, 200, first.text);
	const second = await call(sqlImport, db, 'request-2', false);
	assert.equal(second.status, 500, 'the old worker path answered an error here: ' + second.text);
	assert.match(second.text, /different request/);
});

test('GREEN: under withDbRun (what withPhp does) each request opens its own socket and ends it', async () => {
	const sqlImport = await loadSqlImport();
	const db = fakeLeanBridge();
	for (const c of ['request-1', 'request-2', 'request-3']) {
		const r = await call(sqlImport, db, c, true);
		assert.equal(r.status, 200, c + ': ' + r.text);
		assert.equal(db.held, null, 'nothing is left open after ' + c);
	}
	assert.equal(db.log.opened, 3);
	assert.equal(db.log.ended, 3);
});
