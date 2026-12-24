// /_sqlimport on a REAL kind a site (#1478, #1498). Behavioural: the route (sqlimport-route.mjs) is driven with the
// real sql-import.js, the real withDbRun (db-lifecycle.mjs), a lock like withPhp, and a fake socket that follows
// workerd's rule (a socket belongs to the I/O context that opened it).
//   node --test runtime/tests/sqlimport-run-connection.test.mjs
// Measured on a deployed kind a WfP site (strummer, 2026-11-28): bindings HYPERDRIVE and PHP_RUNTIME, NO PHP_IN_DO and
// NO DB_IN_DO. So the env below is that one, and the #1498 guard keyed on PHP_IN_DO could never fire on it.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withDbRun } from '../db-lifecycle.mjs';

const kindAEnv = { HYPERDRIVE: { host: 'h' }, PHP_RUNTIME: {}, SPIKE_TOKEN: 'tok', PHP_ENV: '{"WP_TABLE_PREFIX":"wp_"}' };

// The route module and sql-import.js are ESM that the package marks commonjs: load .mjs copies. ROUTE_FILE lets the
// mutation run point at a mutated copy of the route.
async function load() {
	const dir = mkdtempSync(join(tmpdir(), 'sqlimport-run-'));
	for (const f of ['sql-import.js', 'token-equal.mjs', 'db-lifecycle.mjs', 'sqlimport-route.mjs']) {
		const dest = f === 'sql-import.js' ? 'sql-import.mjs' : f;
		const from = f === 'sqlimport-route.mjs' && process.env.ROUTE_FILE ? process.env.ROUTE_FILE : new URL('../' + f, import.meta.url);
		copyFileSync(from, join(dir, dest));
	}
	const mod = await import(pathToFileURL(join(dir, 'sqlimport-route.mjs')).href);
	const si = await import(pathToFileURL(join(dir, 'sql-import.mjs')).href);
	rmSync(dir, { recursive: true, force: true });
	return { serveSqlImport: mod.serveSqlImport, sqlImportRefusal: mod.sqlImportRefusal, sqlImport: si.sqlImport };
}

// The lean bridge's shape (mysql-lean-bridge.js): ONE module-level connection, opened by the first statement.
function fakeLeanBridge() {
	let conn = null;
	let ctx = 'none';
	const log = { opened: 0, ended: 0, ran: [] };
	return {
		log,
		setContext(c) { ctx = c; },
		async query(_env, m) {
			const sql = m.mysql;
			log.ran.push(sql);
			if (log.throwOn && sql.startsWith(log.throwOn)) throw new Error('boom: the socket died');
			if (!conn) { conn = { owner: ctx }; log.opened++; }
			if (conn.owner !== ctx) throw new Error('Cannot perform I/O on behalf of a different request');
			if (sql === 'SELECT VERSION()') return { ok: true, rows: [['10.11.6-MariaDB']] };
			if (sql === 'SELECT @@max_allowed_packet') return { ok: true, rows: [['16777216']] };
			if (sql === 'SELECT @@character_set_client') return { ok: true, rows: [['utf8mb4']] };
			if (sql === 'SELECT @@SESSION.sql_mode') return { ok: true, rows: [['NO_AUTO_VALUE_ON_ZERO']] };
			return { ok: true, rows: [] };
		},
		reset() { conn = null; },
		async end() { const c = conn; conn = null; if (c) log.ended++; },
		get held() { return conn; },
	};
}

// What index.js passes as the lock: withPhp = a mutex around withDbRun (one run at a time, one connection per run).
function phpLock(db) {
	let tail = Promise.resolve();
	return (fn) => {
		const run = tail.then(() => withDbRun(db, fn));
		tail = run.catch(() => {});
		return run;
	};
}

async function request(mod, db, lock, context, { query = '?info=1', token = 'tok', env = kindAEnv, lines = null } = {}) {
	db.setContext(context);
	const url = new URL('https://site.example/_sqlimport' + query);
	const init = { headers: { 'x-spike-token': token } };
	if (lines) { init.method = 'POST'; init.body = lines.map((sql) => JSON.stringify({ sql })).join('\n') + '\n'; }
	const req = new Request(url, init);
	const r = await mod.serveSqlImport(req, env, url, db, lock, mod.sqlImport);
	return { status: r.status, text: await r.text() };
}

test('three requests in a row on the real kind a env each get a connection of their own, and none is left open', async () => {
	const mod = await load();
	const db = fakeLeanBridge();
	const lock = phpLock(db);
	for (const c of ['request-1', 'request-2', 'request-3']) {
		const r = await request(mod, db, lock, c);
		assert.equal(r.status, 200, c + ': ' + r.text);
		assert.equal(db.held, null, 'nothing is left open after ' + c);
	}
	assert.equal(db.log.opened, 3);
	assert.equal(db.log.ended, 3);
});

test('the lock is what saves it: run bare, the second request reuses the first request socket and fails (the 2026-11-28 finding)', async () => {
	const mod = await load();
	const db = fakeLeanBridge();
	const bare = (fn) => fn();
	assert.equal((await request(mod, db, bare, 'request-1')).status, 200);
	const second = await request(mod, db, bare, 'request-2');
	assert.equal(second.status, 500);
	assert.match(second.text, /different request/);
});

// A real body, with statements in it: a GET with no body runs no statement with or without the guard, so it could not
// go red (ernst E2). The mutant "run sqlImport, then return the 409" must fail these (it runs the DROP and the rest).
const DROP_BODY = ['DROP TABLE IF EXISTS `wp_zlx`', 'CREATE TABLE `wp_zlx` (`a` int)', "INSERT INTO `wp_zlx` (`a`) VALUES (1)"];

test('replace=1 with a real body on the real kind a env answers 409 and runs no SQL at all', async () => {
	const mod = await load();
	assert.equal(kindAEnv.PHP_IN_DO, undefined);
	const db = fakeLeanBridge();
	const r = await request(mod, db, phpLock(db), 'request-1', { query: '?replace=1', lines: DROP_BODY });
	assert.equal(r.status, 409);
	assert.match(r.text, /MySQL client connected directly to the provider database/);
	assert.equal(db.log.ran.length, 0, 'no statement ran: nothing was dropped');
	assert.equal(db.log.opened, 0, 'no connection was opened');
});

test('a body with a DROP and no replace (a plain mysqldump) answers 409 and runs no SQL at all (E1)', async () => {
	const mod = await load();
	const db = fakeLeanBridge();
	const r = await request(mod, db, phpLock(db), 'request-1', { query: '', lines: DROP_BODY });
	assert.equal(r.status, 409);
	assert.match(r.text, /MySQL client connected directly to the provider database/);
	assert.equal(db.log.ran.length, 0, 'no statement ran');
	assert.equal(db.log.opened, 0);
	// any case, any position, blanks before it
	for (const sql of ['drop table if exists `wp_zlx`', '  DROP TABLE IF EXISTS `wp_zlx`']) {
		const r2 = await request(mod, db, phpLock(db), 'request-2', { query: '', lines: ['CREATE TABLE `wp_zlx` (`a` int)', sql] });
		assert.equal(r2.status, 409, sql);
	}
	assert.equal(db.log.ran.length, 0);
});

test('an append load with no DROP is not refused on the real kind a env and runs', async () => {
	const mod = await load();
	const db = fakeLeanBridge();
	const r = await request(mod, db, phpLock(db), 'request-1', { query: '?replace=0', lines: DROP_BODY.slice(1) });
	assert.equal(r.status, 200, r.text);
	assert.ok(db.log.ran.some((q) => q.startsWith('CREATE TABLE')), 'the statements ran');
	assert.equal(db.log.ran.some((q) => /DROP/i.test(q)), false);
	const info = await request(mod, db, phpLock(db), 'request-2', { query: '?replace=0&info=1' });
	assert.equal(info.status, 200, info.text);
});

test('a stranger with a real body gets 403 and nothing touches the database: no statement, no connection (ernst MUST 1)', async () => {
	const mod = await load();
	for (const token of ['wrong', '']) {
		for (const query of ['', '?replace=1', '?info=1']) {
			const db = fakeLeanBridge();
			const r = await request(mod, db, phpLock(db), 'request-1', { query, token, lines: DROP_BODY });
			assert.equal(r.status, 403, `token [${token}] ${query}`);
			assert.equal(db.log.ran.length, 0, 'no statement ran');
			assert.equal(db.log.opened, 0, 'no connection was opened');
		}
	}
});

test('the own connection closes on every exit: a throw from the client in the middle of a load', async () => {
	const mod = await load();
	// a throw from the client in the middle of a load
	const db = fakeLeanBridge();
	db.log.throwOn = 'INSERT INTO';
	const lock = phpLock(db);
	const r = await request(mod, db, lock, 'request-1', { query: '', lines: DROP_BODY.slice(1) });
	assert.notEqual(r.status, 200, 'the throw is an error reply, not an ok');
	assert.equal(db.held, null, 'the connection is closed after the throw');
	assert.ok(db.log.ended >= 1 && db.log.ended === db.log.opened, 'every connection that was opened was ended');
	assert.doesNotMatch(r.text, /\bh\b.*HYPERDRIVE|SPIKE_TOKEN|tok\b/, 'the error reply holds no binding or token');
	// the next request is not poisoned by the failed one
	db.log.throwOn = null;
	db.setContext('request-2');
	const again = await request(mod, db, lock, 'request-2');
	assert.equal(again.status, 200, again.text);
	assert.equal(db.held, null);
});

test('a stranger gets 403, never the 409 that would describe the site', async () => {
	const mod = await load();
	const db = fakeLeanBridge();
	const r = await request(mod, db, phpLock(db), 'request-1', { query: '?replace=1', token: 'wrong' });
	assert.equal(r.status, 403);
});

test('the older guard (#1498 shape, PHP_IN_DO=on without DB_IN_DO) still refuses; a site with neither binding is not refused', async () => {
	const mod = await load();
	const u = (q) => new URL('https://site.example/_sqlimport' + q);
	assert.equal(mod.sqlImportRefusal({ PHP_IN_DO: 'on' }, u('')).status, 409);
	assert.equal(mod.sqlImportRefusal({ PHP_IN_DO: 'on', DB_IN_DO: 'on' }, u('')), null);
	assert.equal(mod.sqlImportRefusal({}, u('?replace=1')), null, 'no Hyperdrive: not this route (sqlImport answers 404 without a client)');
});

test('index.js wires the route: the refusal in the object, the lock (withPhp) in the worker branch', () => {
	const src = engineSrc();
	assert.match(src, /return serveSqlImport\(req, env, url, dbHandler, \(fn\) => withPhp\(fn, \{ tag: 'sqlimport' \}\), sqlImport\);/);
	assert.match(src, /sqlImportRefusal\(env, url, req\.method\) \|\| sqlImport\(req, env, url, workerState\.dbHandler\)/);
	assert.doesNotMatch(src, /return sqlImport\(req, env, url, (?:workerState\.)?dbHandler\);/, 'no bare sqlImport call is left');
	const render = readFileSync(new URL('../../deploy/render-conf.sh', import.meta.url), 'utf8');
	const at = render.indexOf("echo 'PHP_IN_DO = \"on\"'");
	assert.ok(at > 0 && /VARIANT" = b-do \] \|\| \[ "\$VARIANT" = b-dosql/.test(render.slice(at - 120, at)), 'the renderer writes PHP_IN_DO only for b-do and b-dosql, never for kind a (variant a)');
});

// ernst on #1537, item 4: the key of the guard. On this env a replace=1 load with a body that has NO DROP must still be
// refused: that is the only test that fails when the guard is keyed on PHP_IN_DO again (the defect this change fixes),
// because the body check answers 409 first for every body that has a DROP.
test('replace=1 with a body that has no DROP, on the real kind a env (HYPERDRIVE, no PHP_IN_DO), answers 409 and runs 0 statements', async () => {
	const mod = await load();
	assert.equal(kindAEnv.PHP_IN_DO, undefined);
	const db = fakeLeanBridge();
	const r = await request(mod, db, phpLock(db), 'request-1', { query: '?replace=1', lines: DROP_BODY.slice(1) });
	assert.equal(r.status, 409);
	assert.equal(db.log.ran.length, 0, 'no statement ran');
	assert.equal(db.log.opened, 0, 'no connection was opened');
});

// ernst on #1537, MUST 1 second half: a stranger's request must not cost a body read. A request that counts clone().
test('a wrong or missing token never reads the body (before the refusal, before the lock, before sqlImport)', async () => {
	const mod = await load();
	for (const token of ['wrong', '']) {
		for (const query of ['', '?replace=1']) {
			let reads = 0, locked = 0, imported = 0;
			const req = { method: 'POST', headers: new Headers({ 'x-spike-token': token }), clone() { reads++; return { text: async () => { reads++; return ''; } }; }, text: async () => { reads++; return ''; } };
			const r = await mod.serveSqlImport(req, kindAEnv, new URL('https://site.example/_sqlimport' + query), {}, (fn) => { locked++; return fn(); }, async () => { imported++; return new Response('x'); });
			assert.equal(r.status, 403, `token [${token}] ${query}`);
			assert.deepEqual([reads, locked, imported], [0, 0, 0], `body reads, lock calls, sqlImport calls for token [${token}] ${query}`);
		}
	}
	// and with the right token the body IS read (so the zero above is the token, not a dead counter)
	let reads = 0;
	const req = { method: 'POST', headers: new Headers({ 'x-spike-token': 'tok' }), clone() { reads++; return { text: async () => '' }; } };
	await mod.serveSqlImport(req, kindAEnv, new URL('https://site.example/_sqlimport'), {}, (fn) => fn(), async () => new Response('x'));
	assert.equal(reads, 1);
});

// The legacy shape keeps the old guard's one exception: a read-only grants=1 GET (the old guard had it, #1710).
test('legacy shape (PHP_IN_DO=on, no DB_IN_DO): a GET with grants=1 is not refused, any other request is', async () => {
	const mod = await load();
	const u = (q) => new URL('https://site.example/_sqlimport' + q);
	assert.equal(mod.sqlImportRefusal({ PHP_IN_DO: 'on' }, u('?grants=1'), 'GET'), null);
	assert.equal(mod.sqlImportRefusal({ PHP_IN_DO: 'on' }, u('?grants=1'), 'POST').status, 409);
	assert.equal(mod.sqlImportRefusal({ PHP_IN_DO: 'on' }, u('?info=1'), 'GET').status, 409);
});

test('#3748 direct MySQL retains the approach A replace and DROP refusals', async () => {
	const { serveSqlImport } = await load();
	const env = { SPIKE_TOKEN: 'tok', MYSQL_TRANSPORT: 'direct' };
	for (const [search, sql] of [['?replace=1','SELECT 1'],['','DROP TABLE IF EXISTS wp_posts']]) {
		const url = new URL('https://site.example/_sqlimport'+search);
		const req = new Request(url,{method:'POST',headers:{'x-spike-token':'tok'},body:JSON.stringify({sql})});
		const r = await serveSqlImport(req, env, url, {}, () => assert.fail('lock'), () => assert.fail('import'));
		assert.equal(r.status,409);
	}
});

test('#4412: an import and a preflight report the statements done to the handle they were given', async () => {
	const mod = await load();
	for (const [query, lines] of [['?replace=0', DROP_BODY.slice(1)], ['?preflight=1', DROP_BODY.slice(1, 2)]]) {
		const db = fakeLeanBridge();
		const seen = [];
		const spy = (req, env, url, bound) => mod.sqlImport(req, env, url, { ...bound, progress: (done, total) => seen.push([done, total]) });
		const r = await request({ ...mod, sqlImport: spy }, db, phpLock(db), 'request-1', { query, lines });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(seen, [...Array(lines.length + 1).keys()].map((i) => [i, lines.length]), query);
	}
});
