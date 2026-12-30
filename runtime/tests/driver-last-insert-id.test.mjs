// node --test runtime/tests/driver-last-insert-id.test.mjs  (pagefeather#5091; needs the driver checkout build.sh
// fetches and class-wpdb.php: WPDB=/path, else runtime/build/wordpress).
// A copy of the pinned driver is patched with php/patch-last-insert-id.py, as build.sh does. driver-last-insert-id.php
// runs $wpdb on it through D1_PDO; this process runs each statement with index/db-bridge.mjs on node:sqlite.
// The values are those of MySQL 8.4 for the same statements.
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

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const wpdb = process.env.WPDB || here('../build/wordpress/wp-includes/class-wpdb.php');
const missing = [plugin, wpdb].filter((p) => !existsSync(p));
if (missing.length && process.env.REQUIRE_REAL_WPDB === '1') throw new Error('not there: ' + missing.join(', '));
const skip = missing.length ? 'no driver checkout or class-wpdb.php (run build.sh, or set WPDB)' : false;
const driverFile = 'plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';

// The Durable Object's ctx.storage.sql shape, as tests/db-bridge.test.mjs has it.
function objectSql(d) {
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

// What another request does just before the statement for a refused attempt.
const races = {
	refill: 'UPDATE rate_limits SET rate_limit_remaining = 2',
	delete: 'DELETE FROM rate_limits',
};

// Every patch that build.sh runs on this file, in its order, so two patches that do not fit together fail here.
const patches = [...readFileSync(here('../build.sh'), 'utf8').matchAll(/^python3 (php\/patch-[a-z-]+\.py) "[^"]*\/class-wp-mysql-on-sqlite\.php"$/gm)].map((m) => m[1]);

function patch(file, name = 'php/patch-last-insert-id.py') {
	return spawnSync('python3', ['-I', here('../' + name), file], { encoding: 'utf8' }).status;
}

async function run() {
	const content = mkdtempSync(join(tmpdir(), 'last-insert-id-'));
	// The driver file in the shared checkout. The patches must change only the copy.
	const shared = join(plugin, 'wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php');
	const before = readFileSync(shared);
	try {
		// cp -RL as build.sh does: wp-includes/database is a link, and cpSync keeps a nested link on Node 22 and 24.
		mkdirSync(join(content, 'plugins'));
		assert.equal(spawnSync('cp', ['-RL', plugin, join(content, 'plugins/sqlite-database-integration')]).status, 0, 'cp -RL');
		const engine = join(content, driverFile);
		for (const name of patches) assert.equal(patch(engine, name), 0, name + ' applies to the pinned driver');
		const patched = readFileSync(engine, 'utf8');
		assert.notEqual(patch(engine), 0, 'the patch stops when its text is not there (a second run)');
		assert.equal(readFileSync(engine, 'utf8'), patched, 'and leaves the file alone then');

		const sqlite = new DatabaseSync(':memory:');
		const db = objectSql(sqlite);
		const dbState = createDbState();
		const fault = createFaultState();
		const stats = { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} };
		const php = spawn('php', [here('./driver-last-insert-id.php'), content, wpdb], { stdio: ['pipe', 'pipe', 'pipe'] });
		let err = '';
		php.stderr.on('data', (c) => { err += c; });
		const closed = new Promise((resolve) => php.on('close', resolve));
		const results = new Map();
		let race = null;
		let counting = false;
		let columnReads = 0;
		for await (const line of createInterface({ input: php.stdout })) {
			if (line.startsWith('@call ')) {
				const m = JSON.parse(line.slice(6));
				if (race && m.sql?.includes('WHERE NOT COALESCE')) {
					sqlite.exec(races[race]);
					race = null;
				}
				if (counting && /information_schema_columns/.test(m.sql)) columnReads++;
				const reply = m.sql !== undefined && !m.report ? sqlStatement(db, m, dbState, fault, stats, () => {}) : {};
				php.stdin.write(JSON.stringify(reply) + '\n');
			} else if (line.startsWith('@result ')) {
				const [name, values] = JSON.parse(line.slice(8));
				if (name === 'race') race = values[0];
				else if (name === 'count') { counting = values[0] === 'start'; results.set('column reads', columnReads); }
				else results.set(name, values);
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
	assert.ok(patches.includes('php/patch-last-insert-id.py'), patches.join(', '));
});

test('$wpdb on b-dosql: LAST_INSERT_ID() and LAST_INSERT_ID(expr) as MySQL', { skip, timeout: 120000 }, async () => {
	const r = await run();
	// [query succeeded, $wpdb->insert_id, SELECT LAST_INSERT_ID(), last_error]
	const is = (name, id) => {
		const [ok, , last, error] = r.get(name);
		assert.deepEqual([ok, Number(last), error], [true, id, ''], name);
	};
	assert.equal(Number(r.get('before')[0]), 0);
	// The WooCommerce statement: allowed three times, refused, allowed after the window.
	for (const [now, id] of [[1000, 1], [1001, 1], [1002, 1], [1003, 0], [2000, 1]]) {
		is(`woo ${now}`, id);
		assert.equal(r.get(`woo ${now}`)[1], id, 'insert_id');
	}
	assert.deepEqual(r.get('woo row')[0].map(String), ['1', 'k', '2060', '2']);
	// The row changes between the two statements: try again, or stop. Never 0 for a new row.
	is('woo race refill', 1);
	const gone = r.get('woo race delete');
	assert.equal(gone[0], false);
	assert.match(gone[3], /not certain/);

	is('multi', 1);
	is('no auto column', 1);
	is('counter', 11);
	is('counter no row', 11);
	is('ignored', 11);
	is('keep', 2);
	is('keep unchanged', 2);
	is('keep new', Number(r.get('id of d')[0]));
	assert.ok(Number(r.get('id of d')[0]) > 3);
	is('set form', Number(r.get('id of z')[0]));
	is('replace', Number(r.get('id of new z')[0]));

	assert.equal(r.get('column reads'), 1, 'the read that the driver itself does');

	// An id that the statement gives, or an upsert: the driver does not guess.
	const unknown = (name) => {
		const [ok, , last] = r.get(name);
		assert.deepEqual([ok, last], [true, null], name);
	};
	unknown('own id');
	is('plain again', 101);
	unknown('plain upsert');
	// [.., rows_affected]. An upsert that changes nothing: MySQL 8.4 answers 0 rows and keeps LAST_INSERT_ID().
	const noop = r.get('noop upsert');
	assert.deepEqual([noop[0], noop[1], noop[4]], [true, 0, 0]);
	is('noop upsert', Number(r.get('before noop')[2]));
	// The id = LAST_INSERT_ID(id) form gets no WHERE from #5066: 1 row (MySQL: 0), and the id of the row.
	assert.deepEqual([r.get('keep unchanged')[1], r.get('keep unchanged')[4]], [2, 1]);
	unknown('two counters');

	for (const name of ['select expr', 'other column', 'inside a sum', 'text column', 'set twice', 'later read', 'later upsert', 'id twice', 'two rows']) {
		const [ok, error] = r.get(name);
		assert.equal(ok, false, name);
		assert.match(error, name.startsWith('later') ? /LAST_INSERT_ID\(\) after LAST_INSERT_ID\(expr\)/ : /LAST_INSERT_ID\(expr\) in this place/, name);
	}
	assert.deepEqual(r.get('unchanged').map(Number), [9, 11]);
	is('nested', Number(r.get('before nested')[2]) + 1);
});
