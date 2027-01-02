// node --test runtime/tests/driver-upsert-noop.test.mjs  (pagefeather#5066; needs the driver checkout build.sh fetches
// and class-wpdb.php: WPDB=/path, else runtime/build/wordpress).
// A copy of the pinned driver is patched with php/driver-patches/00060-upsert-noop.py, as build.sh does. driver-upsert-noop.php runs
// $wpdb on it through D1_PDO; this process runs each statement with index/db-bridge.mjs on node:sqlite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDbState, createFaultState, sqlStatement } from '../index/db-bridge.mjs';
import { patchFile } from './driver-patches.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const wpdb = process.env.WPDB || here('../build/wordpress/wp-includes/class-wpdb.php');
const missing = [plugin, wpdb].filter((p) => !existsSync(p));
if (missing.length && process.env.REQUIRE_REAL_WPDB === '1') throw new Error('not there: ' + missing.join(', '));
const skip = missing.length ? 'no driver checkout or class-wpdb.php (run build.sh, or set WPDB)' : false;
const driverFile = 'plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';

// The Durable Object's ctx.storage.sql shape, as tests/db-bridge.test.mjs has it.
// The Durable Object's limits, so a statement it refuses is refused here too.
const LIMITS = { sqlLength: 100000, variableNumber: 100, exprDepth: 100 };
function objectSql() {
	const d = new DatabaseSync(':memory:', { limits: LIMITS });
	assert.throws(() => d.prepare('SELECT ' + '1'.repeat(LIMITS.sqlLength)), /too big/, 'the limits are set');
	const exec = (sql, ...params) => {
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = Number(st.run(...params).changes);
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	return { exec, databaseSize: 4096 };
}

function patch(file) {
	return spawnSync('python3', ['-I', patchFile('upsert-noop'), file], { encoding: 'utf8' }).status;
}

async function run() {
	const content = mkdtempSync(join(tmpdir(), 'upsert-noop-'));
	// The driver file in the shared checkout. The patches must change only the copy.
	const shared = join(plugin, 'wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php');
	const before = readFileSync(shared);
	try {
		// cp -RL as build.sh does: wp-includes/database is a link, and cpSync keeps a nested link on Node 22 and 24.
		mkdirSync(join(content, 'plugins'));
		assert.equal(spawnSync('cp', ['-RL', plugin, join(content, 'plugins/sqlite-database-integration')]).status, 0, 'cp -RL');
		const engine = join(content, driverFile);
		assert.equal(patch(engine), 0, 'the patch applies to the pinned driver');
		const patched = readFileSync(engine, 'utf8');
		assert.notEqual(patch(engine), 0, 'the patch stops when its text is not there (a second run)');
		assert.equal(readFileSync(engine, 'utf8'), patched, 'and leaves the file alone then');

		const db = objectSql();
		const dbState = createDbState();
		const fault = createFaultState();
		const stats = { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} };
		const php = spawn('php', [here('./driver-upsert-noop.php'), content, wpdb], { stdio: ['pipe', 'pipe', 'pipe'] });
		let err = '';
		php.stderr.on('data', (c) => { err += c; });
		const closed = new Promise((resolve) => php.on('close', resolve));
		const results = new Map();
		for await (const line of createInterface({ input: php.stdout })) {
			if (line.startsWith('@call ')) {
				const m = JSON.parse(line.slice(6));
				const reply = m.sql !== undefined && !m.report ? sqlStatement(db, m, dbState, fault, stats, () => {}) : {};
				php.stdin.write(JSON.stringify(reply) + '\n');
			} else if (line.startsWith('@result ')) {
				const [name, values] = JSON.parse(line.slice(8));
				results.set(name, values);
			} else err += line + '\n';
		}
		assert.equal(await closed, 0, err);
		assert.ok(results.has('done'), err);
		assert.ok(readFileSync(shared).equals(before), 'the driver in the shared checkout is not changed');
		return results;
	} finally {
		rmSync(content, { recursive: true, force: true });
	}
}

test('build.sh runs the patch on the driver it ships', () => {
	assert.match(readFileSync(here('../build.sh'), 'utf8'), /^python3 php\/patch-upsert-noop\.py "\$wp\/wp-content\/plugins\/sqlite-database-integration\/wp-includes\/database\/sqlite\/class-wp-mysql-on-sqlite\.php"$/m);
});

test('$wpdb on b-dosql: an upsert that changes nothing answers 0 rows and no insert id', { skip, timeout: 120000 }, async () => {
	const r = await run();
	// [rows, insert id, last_error]
	const first = r.get('first');
	assert.deepEqual([first[0], first[2]], [1, '']);
	assert.ok(first[1] > 0);
	assert.deepEqual(r.get('pending duplicate'), [0, 0, '']);
	assert.deepEqual(r.get('finished with key'), [0, 0, '']);
	assert.equal(Number(r.get('rows after finished with key')[0]), 1);
	const freed = r.get('finished without key');
	assert.deepEqual([freed[0], freed[2]], [1, '']);
	assert.equal(freed[1], Number(r.get('id of the new row')[0]));
	assert.notEqual(freed[1], first[1]);

	const rows = (name) => { assert.equal(r.get(name)[2], '', name); return r.get(name)[0]; };
	assert.equal(rows('option new'), 1);
	assert.deepEqual(r.get('option same'), [0, 0, '']);
	for (const name of ['option case only', 'option new value', 'option to NULL', 'counter', 'long literal', 'stamped change']) assert.equal(rows(name), 1, name);
	for (const name of ['option NULL again', 'stamped same']) assert.equal(rows(name), 0, name);
	assert.equal(rows('same literal'), 0, 'counter left hits at 1');
	// Too large for the WHERE, or a volatile value: the statement of before, which answers 1 row.
	assert.equal(rows('long literal again'), 1);
	assert.equal(rows('volatile same'), 1);
	for (const name of ['big binary new', 'big binary again', '49 texts', '51 texts', '97 columns']) assert.equal(rows(name), 1, name);
	assert.equal(rows('97 columns same'), 0);
	assert.deepEqual(r.get('big binary stored'), [true]);
	assert.deepEqual(r.get('ignored insert'), [0, 0, '']);
	assert.deepEqual(r.get('stamp after same'), ['2000-01-01 00:00:00']);
	assert.deepEqual(r.get('stamp after change'), [true]);
});
