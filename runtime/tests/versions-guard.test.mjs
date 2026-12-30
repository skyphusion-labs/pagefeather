// versions-guard.mjs (#1720): a missing versions table is not a failed statement, and nothing else is excused.
// A fake MySQL stands in for q(): it keeps a set of tables and answers 1146 for a table it does not have.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { routePhpMessage } from '../index/php-message.mjs';
import { newStats } from '../index/pure.mjs';
import { createDbClock } from '../db-clock.mjs';
import { createVersionsGuard, versionsReadSql, isVersionsRead, isNoTable, NO_TABLE_TTL_MS, HINT_SQL_MODES } from '../versions-guard.mjs';
import { ALLOWED_SQL_MODES, WP_SQL_MODE } from '../../deploy/provision/provider-caps.mjs';

const P = 'wp_';
function fakeDb({ tables = ['wp_options'], versionsRows = [['options', '3']], override = null } = {}) {
	const db = { tables: new Set(tables), hits: [], versionsHits: 0 };
	db.q = async (sql) => {
		db.hits.push(sql);
		if (sql === versionsReadSql(P)) db.versionsHits++;
		if (override) { const o = override(sql); if (o) return o; }
		const m = sql.match(/FROM (\w+)/);
		if (m && !db.tables.has(m[1])) return { ok: false, errno: 1146, error: `Table '${m[1]}' doesn't exist` };
		if (m && m[1] === 'wp_skyph_cache_versions') return { ok: true, rows: versionsRows };
		return { ok: true, rows: [['x']] };
	};
	return db;
}
// One request as the Worker sees it: PHP reads the versions, then wp_options; returns the failures counted.
async function request(guard, db, extra = []) {
	let failed = 0; const replies = [];
	for (const sql of [versionsReadSql(P), 'SELECT option_value FROM wp_options WHERE option_name = \'siteurl\'', ...extra]) {
		const v = await guard.run(sql, P, () => db.q(sql));
		if (v.failed) failed++;
		replies.push(v);
	}
	return { failed, replies };
}

test('no versions table: no request counts a failure, and only the first reads the table', async () => {
	const db = fakeDb({ tables: ['wp_options'] });
	const g = createVersionsGuard();
	for (let i = 0; i < 6; i++) {
		const r = await request(g, db);
		assert.equal(r.failed, 0, `request ${i}: x-d1-failures stays 0`);
		const v = r.replies[0];
		assert.equal(v.versions, true);
		assert.equal(v.noTable, true);
		// options stay per request: no row for PHP, so no version, no salt, no cross-request keys
		const rows = v.reply.rows || [];
		assert.equal(rows.length, 0, `request ${i}: the answer holds no version row`);
	}
	assert.equal(db.versionsHits, 1, 'the table is read once (the probe), never per request');
	assert.equal(g.absent(), true);
});

test('the skipped read answers ok with no rows (unversioned), never a version', async () => {
	const db = fakeDb();
	const g = createVersionsGuard();
	await g.run(versionsReadSql(P), P, () => db.q(versionsReadSql(P)));
	const v = await g.run(versionsReadSql(P), P, () => { throw new Error('must not reach the database'); });
	assert.deepEqual(v.reply, { ok: true, rows: [] });
	assert.equal(v.skipped, true);
});

test('a table that exists is read every request and the answer is never cached', async () => {
	const db = fakeDb({ tables: ['wp_options', 'wp_skyph_cache_versions'] });
	const g = createVersionsGuard();
	for (let i = 0; i < 4; i++) { const r = await request(g, db); assert.equal(r.failed, 0); assert.deepEqual(r.replies[0].reply.rows, [['options', '3']]); }
	assert.equal(db.versionsHits, 4);
	assert.equal(g.absent(), false);
});

test('any other error on the versions read still counts as a failed statement', async () => {
	for (const bad of [
		{ ok: false, errno: 2013, error: 'lost connection' },
		{ ok: false, errno: 1205, error: 'lock wait timeout' },
		{ ok: false, error: 'timed out', timedOut: true },
		{ ok: false, errno: undefined, error: 'no reply' },
		{ ok: false, errno: null, error: 'no reply' },
		{ ok: false, errno: '', error: 'no reply' },
		{ ok: false, errno: 1045, error: 'access denied' },
		{ ok: false, errno: 1142, error: 'SELECT command denied' },
	]) {
		const db = fakeDb({ override: (sql) => (sql === versionsReadSql(P) ? bad : null) });
		const g = createVersionsGuard();
		const v = await g.run(versionsReadSql(P), P, () => db.q(versionsReadSql(P)));
		assert.equal(v.failed, true, JSON.stringify(bad));
		assert.equal(v.noTable, false);
		assert.equal(g.absent(), false, 'it caches nothing');
	}
});

test('1146 on any other statement still counts: a missing wp_options is a failed statement', async () => {
	const db = fakeDb({ tables: [] });
	const g = createVersionsGuard();
	const sql = 'SELECT option_value FROM wp_options WHERE option_name = \'siteurl\'';
	const v = await g.run(sql, P, () => db.q(sql));
	assert.equal(v.reply.errno, 1146);
	assert.equal(v.failed, true);
	assert.equal(v.versions, false);
	// and a versions table of ANOTHER prefix, or a near-miss statement, is not "the versions read"
	for (const s of ['SELECT grp, v FROM wp2_skyph_cache_versions', 'SELECT grp, v FROM wp_skyph_cache_versions WHERE grp = 1', 'SELECT v FROM wp_skyph_cache_versions']) {
		const w = await g.run(s, P, async () => ({ ok: false, errno: 1146, error: 'no table' }));
		assert.equal(w.failed, true, s);
	}
	assert.equal(g.absent(), false, 'a 1146 elsewhere never arms the skip');
});

test('a failed statement after a cached "no table" is not hidden: the skip is only for the versions read', async () => {
	const db = fakeDb({ tables: ['wp_options'] });
	const g = createVersionsGuard();
	await request(g, db); // arms the skip
	const sql = 'SELECT 1 FROM wp_posts';
	const v = await g.run(sql, P, () => db.q(sql));
	assert.equal(v.failed, true, 'wp_posts missing is still a failure');
});

test('the cached answer expires, a table installed later is read, and a bad reply clears the cache', async () => {
	let t = 1000;
	const db = fakeDb({ tables: ['wp_options'] });
	const g = createVersionsGuard({ now: () => t });
	await request(g, db);
	assert.equal(db.versionsHits, 1);
	t += NO_TABLE_TTL_MS - 1; await request(g, db);
	assert.equal(db.versionsHits, 1, 'inside the window the read is skipped');
	t += 2; // expired
	db.tables.add('wp_skyph_cache_versions');
	const r = await request(g, db);
	assert.equal(db.versionsHits, 2, 'after the window it reads again');
	assert.deepEqual(r.replies[0].reply.rows, [['options', '3']]);
	assert.equal(g.absent(), false);
	// reset() (an install or remove through /_ocversions)
	db.tables.delete('wp_skyph_cache_versions');
	await request(g, db); assert.equal(g.absent(), true);
	g.reset(); assert.equal(g.absent(), false);
});

test('a prefix change is a different statement: the cached answer never carries over', async () => {
	const g = createVersionsGuard();
	const s1 = versionsReadSql('wp_'), s2 = versionsReadSql('wq_');
	await g.run(s1, 'wp_', async () => ({ ok: false, errno: 1146, error: 'x' }));
	const v = await g.run(s2, 'wq_', async () => ({ ok: true, rows: [['options', '1']] }));
	assert.equal(v.skipped, false);
	assert.deepEqual(v.reply.rows, [['options', '1']]);
});

test('helpers: isVersionsRead is an exact match; isNoTable is errno 1146 on a failed reply only', () => {
	assert.equal(isVersionsRead(versionsReadSql(P), P), true);
	assert.equal(isVersionsRead(versionsReadSql(P) + ' ', P), false);
	assert.equal(isVersionsRead(undefined, P), false);
	assert.equal(isNoTable({ ok: false, errno: 1146 }), true);
	assert.equal(isNoTable({ ok: false, errno: '1146' }), true);
	assert.equal(isNoTable({ ok: true, errno: 1146 }), false);
	assert.equal(isNoTable({ ok: false, errno: 1147 }), false);
	assert.equal(isNoTable(null), false);
});

test('index.js wiring: the statement path counts a failure only when the guard says so, and install resets it', () => {
	const src = engineSrc();
	assert.match(src, /import \{ createVersionsGuard \} from '\.\/versions-guard\.mjs'/);
	// pq1210 (#2099): the guard's run is timed by the db clock (runtime/db-clock.mjs); the verdict is its value.
	assert.match(src, /\.time\(\(\) => versionsGuard\.run\(sql, tablePrefix\(workerState\.ENV\), \(\) => workerState\.dbHandler\.query\(workerState\.ENV, m\)\), \(v\) => v\.skipped\)/);
	assert.match(src, /const verdict = timed\.value;/);
	assert.match(src, /if \(op !== 'status'\) versionsGuard\.reset\(\)/);
	assert.match(src, /versionsGuard\.absent\(\)\) out\.set\('x-oc-versions', 'no-table'\)/);
	assert.doesNotMatch(src, /dbHandler\.query\(ENV, m\);\n\t\tstats\.ms/, 'the raw query call is gone from the statement path');
});

test('the statement path: a versions read with no table logs only its note, never ok and never a failure', async () => {
	const stats = { ...newStats(), failures: [] };
	const noTable = { ok: false, errno: 1146, error: "Table 'db.wp_skyph_cache_versions' doesn't exist" };
	const state = {
		runEpoch: 0, stats, ENV: {}, phpLock: { progress() {} }, mailState: {}, dbState: {}, versionsGuard: createVersionsGuard(), dbClockOff: createDbClock(),
		noteFailure: (f) => stats.failures.push(f), dbHandler: { query: async () => noTable },
	};
	const send = (sql) => routePhpMessage(state, JSON.stringify({ mysql: sql }), 0);
	for (const note of ['probe', 'read skipped']) {
		const before = stats.log.length;
		await send(versionsReadSql(P));
		assert.deepEqual(stats.log.slice(before), [`ocv no versions table (${note}): options stay per request`]);
		assert.deepEqual(stats.failures, []);
	}
	// The same answer to any other statement is a failed statement.
	await send('SELECT v FROM wp_missing');
	assert.equal(stats.failures.length, 1);
	assert.match(stats.log.at(-1), /^ERR SELECT v FROM wp_missing => /);
});

// ---- #1720 reopened: the read as PHP sends it when HYPERDRIVE_SQL_MODE is set (php/hyperdrive-sql-mode.php skyphusion_hd_hint) ----
const hinted = (mode, prefix = P) => `SELECT /*+ SET_VAR(sql_mode='${mode}') */ grp, v FROM ${prefix}skyph_cache_versions`;

test('the hinted versions read (the WordPress mode) is the versions read, and a missing table is not a failure', async () => {
	assert.equal(isVersionsRead(hinted(WP_SQL_MODE), P), true);
	const db = fakeDb({ tables: ['wp_options'] });
	const g = createVersionsGuard();
	const sql = hinted(WP_SQL_MODE);
	for (let i = 0; i < 4; i++) {
		const v = await g.run(sql, P, () => db.q(sql));
		assert.equal(v.versions, true, `read ${i}`);
		assert.equal(v.failed, false, `read ${i}: x-d1-failures stays 0`);
		assert.deepEqual(v.reply.rows || [], [], `read ${i}: no version row`);
	}
	assert.equal(db.hits.length, 1, 'the table is read once, then skipped');
	assert.equal(g.absent(), true);
});

test('the hinted read stays narrow: a mode outside the list, extra text, another table or another shape is a failed statement', async () => {
	const no = [
		hinted('NO_BACKSLASH_ESCAPES'), hinted('ANSI_QUOTES'), hinted('ERROR_FOR_DIVISION_BY_ZERO,PIPES_AS_CONCAT'),
		hinted(''), hinted('ERROR_FOR_DIVISION_BY_ZERO,'), hinted('error_for_division_by_zero'), hinted("NO_ENGINE_SUBSTITUTION') */ UNION SELECT 1 /*"),
		hinted(WP_SQL_MODE) + ' WHERE 1=1', hinted(WP_SQL_MODE) + '; DROP TABLE x', hinted(WP_SQL_MODE, 'wp_other_'),
		hinted(WP_SQL_MODE).replace('SELECT', 'select'), hinted(WP_SQL_MODE).replace('SET_VAR', 'SET_VAR '),
		hinted(WP_SQL_MODE).replace('grp, v', 'grp,v'), hinted(WP_SQL_MODE).replace('/*+', '/*'),
		`/*+ SET_VAR(sql_mode='${WP_SQL_MODE}') */ ` + versionsReadSql(P), hinted(WP_SQL_MODE).replace('grp, v FROM', 'grp, v, x FROM'),
	];
	for (const sql of no) assert.equal(isVersionsRead(sql, P), false, sql);
	// a hinted statement that is NOT the versions read: a missing wp_options is still a failed statement
	const db = fakeDb({ tables: [] });
	const g = createVersionsGuard();
	const other = `SELECT /*+ SET_VAR(sql_mode='${WP_SQL_MODE}') */ option_value FROM wp_options`;
	const v = await g.run(other, P, () => db.q(other));
	assert.equal(v.versions, false); assert.equal(v.failed, true);
	// the prefix is part of the match
	assert.equal(isVersionsRead(hinted(WP_SQL_MODE, 'wp_a_'), 'wp_a_'), true);
	assert.equal(isVersionsRead(hinted(WP_SQL_MODE, 'wp_a_'), P), false);
});

test('any other error on the hinted read still counts as a failed statement', async () => {
	const g = createVersionsGuard();
	const sql = hinted(WP_SQL_MODE);
	const v = await g.run(sql, P, async () => ({ ok: false, errno: null, error: 'timeout' }));
	assert.equal(v.versions, true); assert.equal(v.failed, true);
});

test('the mode allowlist here is the one in provider-caps.mjs (no drift), and the WordPress mode is on it', () => {
	assert.deepEqual([...HINT_SQL_MODES].sort(), [...ALLOWED_SQL_MODES].sort());
	assert.ok(WP_SQL_MODE.split(',').every((m) => HINT_SQL_MODES.includes(m)));
});

test('the hint form is the one the PHP adds (php/hyperdrive-sql-mode.php)', () => {
	const php = readFileSync(new URL('../php/hyperdrive-sql-mode.php', import.meta.url), 'utf8');
	assert.ok(php.includes(`$set = "SET_VAR(sql_mode='" . $mode . "')";`), 'the SET_VAR text moved');
	assert.ok(php.includes(`$head . ' /*+ ' . $set . ' */' . $rest`), 'the hint placement moved');
});

// skyphusion-labs/pagefeather#2307: the seqlock reader was removed. Its read (a missing wp_skyph_cache_seq, errno 1146) is a failed
// statement again: only the versions read is excused, and nothing else.
test('the removed seqlock read is no longer excused: a missing table (1146) on it is a failed statement', async () => {
	const g = createVersionsGuard();
	const plain = 'SELECT grp, v, (hot_until > CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED)) AS hot FROM wp_skyph_cache_seq';
	const hinted = plain.replace('SELECT ', "SELECT /*+ SET_VAR(sql_mode='ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION') */ ");
	for (const sql of [plain, hinted]) {
		g.reset();
		const v = await g.run(sql, 'wp_', async () => ({ ok: false, errno: 1146, error: 'no table' }));
		assert.equal(v.failed, true, sql);
		assert.equal(v.noTable, false, sql);
	}
});
