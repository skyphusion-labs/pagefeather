// #5067: the version triggers of cache-versions.mjs and page-versions.mjs against a real MySQL, as a site user (not
// root). It reads what information_schema gives back for a trigger body, upgrades a set with the old options body,
// stops that upgrade after each statement and writes an option there, and runs the older release's remove() statements.
//
//   PF_TEST_MYSQL_HOST, _PORT, _ADMIN_USER, _ADMIN_PASSWORD: a disposable MySQL 8.4.
//   node tests/a2/version-triggers-test.mjs
// Exit 0: all checks passed. 1: a check failed. 2: it could not measure.
import { createRequire } from 'node:module';
import * as cacheVersions from '../../runtime/cache-versions.mjs';
import * as pageVersions from '../../runtime/page-versions.mjs';

const cannot = (why) => { console.error(`could not measure: ${why}`); process.exit(2); };
for (const k of ['PF_TEST_MYSQL_HOST', 'PF_TEST_MYSQL_PORT', 'PF_TEST_MYSQL_ADMIN_USER', 'PF_TEST_MYSQL_ADMIN_PASSWORD']) {
	if (!process.env[k]) cannot(`${k} is not set`);
}
const mysql = createRequire(new URL('../../runtime/package.json', import.meta.url))('mysql2/promise');
const at = { host: process.env.PF_TEST_MYSQL_HOST, port: Number(process.env.PF_TEST_MYSQL_PORT) };
const DB = 'pf_version_triggers';
const USER = 'pf_vt_site';
const PASSWORD = 'test-only-version-triggers';

let fail = 0;
const ok = (name, condition, why = '') => { console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${condition || !why ? '' : ` :: ${why}`}`); if (!condition) fail++; };

const admin = await mysql.createConnection({ ...at, user: process.env.PF_TEST_MYSQL_ADMIN_USER, password: process.env.PF_TEST_MYSQL_ADMIN_PASSWORD })
	.catch((e) => cannot(`no MySQL to test against: ${e.message}`));
for (const s of [
	'SET GLOBAL log_bin_trust_function_creators = 1',
	`DROP DATABASE IF EXISTS ${DB}`, `CREATE DATABASE ${DB}`,
	`DROP USER IF EXISTS ${USER}`, `CREATE USER ${USER} IDENTIFIED BY '${PASSWORD}'`, `GRANT ALL ON ${DB}.* TO ${USER}`,
]) await admin.query(s);

const site = await mysql.createConnection({ ...at, user: USER, password: PASSWORD, database: DB });
// The reply shape of the Worker's dbHandler.
const q = async (sql) => {
	try {
		const [rows] = await site.query({ sql, rowsAsArray: true });
		return { ok: true, rows: Array.isArray(rows) ? rows.map((r) => r.map((c) => (c === null ? null : String(c)))) : [] };
	} catch (e) {
		return { ok: false, errno: e.errno, error: e.message };
	}
};
const must = async (sql) => { const r = await q(sql); if (!r.ok) cannot(`${sql.slice(0, 60)}: ${r.error}`); return r.rows; };

await must('CREATE TABLE wp_options (option_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, option_name VARCHAR(191) NOT NULL UNIQUE, option_value LONGTEXT NOT NULL) ENGINE=InnoDB');
for (const t of ['posts', 'postmeta', 'comments', 'terms', 'term_taxonomy', 'term_relationships']) {
	await must(`CREATE TABLE wp_${t} (ID BIGINT PRIMARY KEY, post_type VARCHAR(20), post_status VARCHAR(20), post_id BIGINT, meta_key VARCHAR(255), comment_type VARCHAR(20))`);
}

const LOCK = 'wc_store_api_order_lock_123';
let seq = 0;
const write = async (name) => {
	await must(`INSERT INTO wp_options (option_name, option_value) VALUES ('${name}', '1')`);
	await must(`UPDATE wp_options SET option_value = '${++seq}' WHERE option_name = '${name}'`);
	await must(`DELETE FROM wp_options WHERE option_name = '${name}'`);
};

for (const [label, mod, grp, table] of [
	['cache', cacheVersions, 'options', 'wp_skyph_cache_versions'],
	['page', pageVersions, 'pages', 'wp_skyph_page_version'],
]) {
	const version = async () => {
		const r = await q(`SELECT v FROM ${table} WHERE grp = '${grp}'`);
		return r.ok && r.rows[0] ? Number(r.rows[0][0]) : null;
	};
	// Each of insert, update and delete moves the version by itself.
	const moved = async (name) => { const a = await version(); await write(name); return (await version()) - a; };
	const names = mod.triggerNames('wp_');
	// The older release: the same names, the options triggers without the order-lock condition.
	const makeOld = async () => {
		await mod.remove(q, 'wp_');
		const made = await mod.install(q, 'wp_');
		if (!made.versioned) cannot(`${label}: install: ${made.reason || made.error}`);
		for (const t of mod.triggerSql('wp_').filter((x) => x.sql.includes(' ON wp_options '))) {
			await must(`DROP TRIGGER ${t.name}`);
			await must(t.sql.replace(/ AND (NEW|OLD)\.option_name NOT LIKE 'wc[^']*'/, ''));
		}
	};

	await makeOld();
	ok(`${label}: the old set bumps at an order lock`, await moved(LOCK) === 3);
	let s = await mod.status(q, 'wp_');
	ok(`${label}: the old set is read as not complete`, s.ok && s.complete === false && s.stale.length === 3 && s.bodyUnknown.length === 0, JSON.stringify(s));
	const counted = [];
	await mod.install(async (sql) => { if (!/^SELECT /.test(sql)) counted.push(sql); return q(sql); }, 'wp_');
	s = await mod.status(q, 'wp_');
	ok(`${label}: the upgraded set is complete, and the site user reads each body`, s.complete === true && s.stale.length === 0 && s.bodyUnknown.length === 0, JSON.stringify(s));
	ok(`${label}: an order lock does not move the version`, await moved(LOCK) === 0);
	ok(`${label}: another option does`, await moved('blogname_x') === 3);
	ok(`${label}: a transient does not`, await moved('_transient_x') === 0);
	const writes = [];
	const before = await version();
	await mod.install(async (sql) => { if (!/^SELECT /.test(sql)) writes.push(sql); return q(sql); }, 'wp_');
	ok(`${label}: a second install changes nothing`, writes.length === 0 && await version() === before, writes.join('; '));

	// Stop the upgrade after each of its statements, then write.
	for (let stop = 0; stop <= counted.length; stop++) {
		await makeOld();
		const old = await version();
		let done = 0;
		await mod.install(async (sql) => {
			if (!/^SELECT /.test(sql) && done++ === stop) throw new Error('the Worker stopped');
			return q(sql);
		}, 'wp_').catch((e) => { if (e.message !== 'the Worker stopped') throw e; });
		const at0 = await version();
		const step = await moved('blogname_x');
		// No row: nobody can use a stored copy. A row: every one of the three writes must move it.
		ok(`${label}: stop ${stop}/${counted.length}: no write is missed`, at0 === null || step === 3, `row ${at0}, moved ${step}`);
		const next = await mod.install(q, 'wp_');
		s = await mod.status(q, 'wp_');
		ok(`${label}: stop ${stop}/${counted.length}: the next install ends it, above the old version`, next.versioned === true && s.complete === true && await version() > old);
	}

	// The older release's remove(): DROP TRIGGER for each of its names, then the table.
	for (const n of names) await must(`DROP TRIGGER IF EXISTS ${n}`);
	await must(`DROP TABLE IF EXISTS ${table}`);
	const left = await must(`SELECT trigger_name FROM information_schema.triggers WHERE trigger_schema = DATABASE()`);
	ok(`${label}: the older release's remove() leaves no trigger`, left.length === 0, left.join());
	ok(`${label}: and an option write works`, (await q(`INSERT INTO wp_options (option_name, option_value) VALUES ('after_remove_${label}', '1')`)).ok);
}

// #5067: another session holds a metadata lock on wp_options (an open transaction that read it, or LOCK TABLES ... READ as
// a backup uses). A failed install and a remove must never leave a trigger whose table is gone: every write fails there
// (1146). A CREATE TRIGGER that the client gave up on still runs when the lock is free, so this is read after the release.
const connect = (user = USER, password = PASSWORD) => mysql.createConnection({ ...at, user, password, database: DB });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The Worker's handler: a query past its bound is left on the server, the connection is dropped, the next query opens one.
function bounded(ms, user, password) {
	let conn = null;
	const fn = async (sql) => {
		conn ||= await connect(user, password);
		try {
			const [rows] = await conn.query({ sql, rowsAsArray: true, timeout: ms });
			return { ok: true, rows: Array.isArray(rows) ? rows.map((r) => r.map((c) => (c === null ? null : String(c)))) : [] };
		} catch (e) {
			if (e.code !== 'PROTOCOL_SEQUENCE_TIMEOUT') return { ok: false, errno: e.errno, error: e.message };
			conn.destroy(); conn = null;
			return { ok: false, errno: 2013, error: `mysql: query timed out after ${ms} ms (DB_QUERY_TIMEOUT_MS): connection dropped` };
		}
	};
	fn.end = async () => { if (conn) await conn.end(); conn = null; };
	return fn;
}
const optionWrite = async (name) => {
	const r = await q(`INSERT INTO wp_options (option_name, option_value) VALUES ('${name}', '1')`);
	if (r.ok) await q(`DELETE FROM wp_options WHERE option_name = '${name}'`);
	return r;
};
const HOLDS = {
	'an open transaction that read wp_options': [['START TRANSACTION', 'SELECT COUNT(*) FROM wp_options'], 'COMMIT'],
	'LOCK TABLES wp_options READ': [['LOCK TABLES wp_options READ'], 'UNLOCK TABLES'],
};
// A writer holds the table too: a CREATE TRIGGER waits behind it, and a plain SELECT passes beside it.
const WRITERS = { options: "UPDATE wp_options SET option_value = option_value WHERE option_name = 'siteurl'", posts: 'UPDATE wp_posts SET ID = ID WHERE ID = 0' };
for (const [t, sql] of Object.entries(WRITERS)) HOLDS[`a writer with an open transaction on wp_${t}`] = [['START TRANSACTION', sql], 'COMMIT'];
const hold = async (kind) => {
	const conn = await connect();
	for (const s of HOLDS[kind][0]) await conn.query(s);
	return async () => { await conn.query(HOLDS[kind][1]); await conn.end(); await pause(500); }; // the waiting statements run now
};
// A CREATE TRIGGER of the test's own, on a connection that stays open (#5171). The check of `remove` below must not depend
// on how far `install` got in its 700 ms. That the statement waits is the server's word, from the process list.
const waitingTriggers = async () => {
	const [rows] = await admin.query("SELECT ID AS id FROM information_schema.processlist WHERE DB = ? AND STATE = 'Waiting for table metadata lock' AND INFO LIKE 'CREATE TRIGGER%'", [DB]);
	return rows.map((r) => r.id);
};
const until = async (condition) => { // bounded: 10 s
	for (let i = 0; i < 200; i++) { if (await condition()) return true; await pause(50); }
	return false;
};
const waitingTrigger = async (sql) => {
	const conn = await connect();
	const done = conn.query(sql).then(() => null, (e) => e);
	const waits = await until(async () => (await waitingTriggers()).includes(conn.threadId));
	return { conn, done, waits };
};
const MODS = [
	['cache', cacheVersions, 'options', 'wp_skyph_cache_versions'],
	['page', pageVersions, 'pages', 'wp_skyph_page_version'],
];
const oldSet = async (mod) => {
	await mod.remove(q, 'wp_');
	const made = await mod.install(q, 'wp_');
	if (!made.versioned) cannot(`install: ${made.reason || made.error}`);
	for (const t of mod.triggerSql('wp_').filter((x) => x.sql.includes(' ON wp_options '))) {
		await must(`DROP TRIGGER ${t.name}`);
		await must(t.sql.replace(/ AND (NEW|OLD)\.option_name NOT LIKE 'wc[^']*'/, ''));
	}
};
const rowOf = async (table, grp) => { const r = await q(`SELECT v FROM ${table} WHERE grp = '${grp}'`); return r.ok && r.rows[0] ? Number(r.rows[0][0]) : null; };

for (const [label, mod, grp, table] of MODS) {
	for (const kind of Object.keys(HOLDS)) {
		const writer = kind.startsWith('a writer');
		if (writer && label === 'cache' && kind.endsWith('wp_posts')) continue; // the options set has no trigger there
		for (const [what, prepare] of [['an old set', () => oldSet(mod)], ['a site with no set', () => mod.remove(q, 'wp_')]]) {
			if (writer && what === 'an old set') continue; // an old trigger makes the writer hold the version row: the case below
			// Two halves. The statement still waits: `remove` must keep the table. The server has ended it: `remove` may drop
			// the table, and then no trigger may come later. The second half needs a site with no old trigger.
			for (const ended of what === 'a site with no set' ? [false, true] : [false]) {
				const name = `${label}, ${what}, ${kind}${ended ? ', the waiting statements killed' : ''}`;
				await prepare();
				const release = await hold(kind);
				const short = bounded(700);
				const made = await mod.install(short, 'wp_');
				ok(`${name}: install says the table is busy and is not versioned`, made.ok === true && made.versioned === false && made.busy === true, JSON.stringify(made));
				console.log(`     install said: ${made.reason}`);
				await must(mod.createTableSql('wp_')); // the table is there, at whatever statement `install` stopped
				const held = writer && kind.endsWith('wp_posts') ? 'wp_posts' : 'wp_options';
				const own = await waitingTrigger(mod.triggerSql('wp_').find((t) => t.sql.includes(` ON ${held} `)).sql);
				ok(`${name}: a CREATE TRIGGER waits for the table`, own.waits, `not in the process list: ${(await Promise.race([own.done, pause(100)]))?.message}`);
				if (ended) {
					for (const id of await waitingTriggers()) await admin.query(`KILL ${Number(id)}`);
					ok(`${name}: and no CREATE TRIGGER waits after the KILL`, await until(async () => (await waitingTriggers()).length === 0));
				}
				const gone = await mod.remove(short, 'wp_'); // the import path, run while the lock is still held
				if (!ended) ok(`${name}: remove then keeps the table and says why`, gone.ok === false && gone.after.table === true && Boolean(gone.reason), JSON.stringify(gone));
				if (!ended) ok(`${name}: and the CREATE TRIGGER still waited when remove was done`, (await waitingTriggers()).includes(own.conn.threadId));
				await release();
				await short.end();
				await own.done; // it ran, or the server refused it: the name was there, or a deadlock with a DROP TRIGGER of that name
				if (ended) {
					const left = await mod.status(q, 'wp_');
					ok(`${name}: after the release no trigger is there`, left.ok === true && left.triggers.length === 0, JSON.stringify(left));
					own.conn.destroy();
				} else {
					await own.conn.end();
				}
				const w = await optionWrite(`held_${label}`);
				ok(`${name}: after the release an option write works`, w.ok, `${w.errno} ${w.error}`);
				ok(`${name}: and the table holds no version row`, await rowOf(table, grp) === null);
				const next = await mod.install(q, 'wp_');
				ok(`${name}: the next install ends it`, next.versioned === true && (await mod.status(q, 'wp_')).complete === true, JSON.stringify(next));
			}
		}
	}

	// The version row is held: by a lock on the versions table alone, or by an open transaction that changed an option
	// (its trigger holds the row). The row cannot go, so no trigger may go, now or after the release (a DROP TRIGGER
	// that a client gave up on still runs): a row with a trigger missing serves stale entries.
	for (const [how, sql] of [
		['a lock on the version row alone', `SELECT v FROM ${table} WHERE grp = '${grp}' FOR UPDATE`],
		['an open transaction that added an option', "INSERT INTO wp_options (option_name, option_value) VALUES ('held_row', '1')"],
	]) {
		await mod.install(q, 'wp_');
		const holding = await connect();
		await holding.query('START TRANSACTION');
		await holding.query(sql);
		const quick = bounded(700);
		const refused = await mod.remove(quick, 'wp_');
		ok(`${label}, ${how}: remove stops and says busy`, refused.ok === false && refused.busy === true, JSON.stringify(refused));
		await holding.query('ROLLBACK');
		await holding.end();
		await pause(500);
		await quick.end();
		const left = await mod.status(q, 'wp_');
		// The row may be gone: the DELETE the client gave up on still runs. No row is safe (per request); no trigger is not.
		ok(`${label}, ${how}: after the release every trigger is there`, mod.triggerNames('wp_').every((n) => left.triggers.includes(n)), JSON.stringify(left));
	}

	// Two runs at once, one of them held at the bad point.
	const gated = async (inner, at_, outer) => {
		const conn = bounded(20000);
		let reached, open;
		const arrived = new Promise((resolve) => { reached = resolve; });
		const gate = new Promise((resolve) => { open = resolve; });
		let held_ = false;
		const run = inner(async (sql) => {
			if (!held_ && at_.test(sql)) { held_ = true; reached(); await gate; }
			return conn(sql);
		});
		let there = false;
		await Promise.race([arrived.then(() => { there = true; }), run.then((r) => { if (!there) cannot(`${label}: the run never reached ${at_}: ${JSON.stringify(r)}`); })]);
		await outer();
		open();
		const result = await run;
		await conn.end();
		return result;
	};
	await mod.remove(q, 'wp_');
	await mod.install(q, 'wp_');
	await gated((h) => mod.remove(h, 'wp_'), /^DROP TABLE/, async () => { await mod.install(q, 'wp_'); });
	let w = await optionWrite(`pair_a_${label}`);
	ok(`${label}: an install between remove's trigger drops and its table drop leaves writes working`, w.ok, `${w.errno} ${w.error}`);

	for (const [point, re] of [['the second CREATE TRIGGER', /^CREATE TRIGGER \w+_au /], ['the version row', /^INSERT INTO/]]) {
		await mod.remove(q, 'wp_');
		await gated((h) => mod.install(h, 'wp_'), re, async () => { await mod.remove(q, 'wp_'); });
		w = await optionWrite(`pair_b_${label}`);
		ok(`${label}: a remove while an install waits at ${point} leaves writes working`, w.ok, `${w.errno} ${w.error}`);
	}

	// The number is taken by the INSERT: a run held before it never gives a number at or below one that was in use.
	await mod.remove(q, 'wp_');
	let seen = 0;
	await gated((h) => mod.install(h, 'wp_'), /^INSERT INTO/, async () => {
		await mod.install(q, 'wp_');
		await optionWrite(`pair_c_${label}`);
		seen = await rowOf(table, grp);
		await must(`DELETE FROM ${table}`); // as a third run does before its triggers
	});
	ok(`${label}: a run held before its INSERT gives a higher number than any in use before`, await rowOf(table, grp) > seen, `${await rowOf(table, grp)} <= ${seen}`);

	// And pairs started a few ms apart. At the end: no trigger without its table, and no version row with a trigger missing.
	const bad = [];
	const a = bounded(20000);
	const b = bounded(20000);
	let runs = 0;
	for (const [first, second] of [['install', 'install'], ['install', 'remove'], ['remove', 'install']]) {
		for (const offset of [0, 1, 2, 3, 5, 8, 13, 21, 34]) {
			if (first === 'install') await mod.remove(q, 'wp_'); else await mod.install(q, 'wp_');
			const one = mod[first](a, 'wp_');
			await pause(offset);
			await Promise.all([one, mod[second](b, 'wp_')]);
			runs++;
			const s = await mod.status(q, 'wp_');
			const write_ = await optionWrite(`offset_${label}`);
			const rowNow = s.table ? await rowOf(table, grp) : null;
			if ((s.triggers.length && !s.table) || !write_.ok || (rowNow !== null && !mod.triggerNames('wp_').every((n) => s.triggers.includes(n)))) {
				bad.push(`${first}+${second} at ${offset} ms: table ${s.table}, ${s.triggers.length} triggers, row ${rowNow}, write ${write_.ok}`);
			}
		}
	}
	await a.end(); await b.end();
	ok(`${label}: ${runs} pairs a few ms apart leave no trigger without its table and no row with a trigger missing`, bad.length === 0, bad.join(' | '));
}

// A user with no TRIGGER right sees no trigger. The table stays with no row; it is not said to be removed.
const NOTRIGGER = 'pf_vt_notrigger';
for (const s of [`DROP USER IF EXISTS ${NOTRIGGER}`, `CREATE USER ${NOTRIGGER} IDENTIFIED BY '${PASSWORD}'`, `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP ON ${DB}.* TO ${NOTRIGGER}`]) await admin.query(s);
for (const [label, mod, , table] of MODS) {
	await mod.remove(q, 'wp_');
	const poor = bounded(20000, NOTRIGGER, PASSWORD);
	const made = await mod.install(poor, 'wp_');
	let s = await mod.status(q, 'wp_');
	ok(`${label}: no TRIGGER right: not versioned, the table stays alone`, made.ok === true && made.versioned === false && /1142/.test(made.reason) && s.inert === true, JSON.stringify([made, s]));
	const gone = await mod.remove(poor, 'wp_');
	ok(`${label}: no TRIGGER right: remove takes the lone table (the import path)`, gone.ok === true && gone.after.table === false, JSON.stringify(gone));
	// A set made by another user: this one cannot see it, and must not take its table.
	await mod.install(q, 'wp_');
	const kept = await mod.remove(poor, 'wp_');
	s = await mod.status(q, 'wp_');
	ok(`${label}: no TRIGGER right and triggers it cannot see: the table stays`, kept.ok === false && s.table === true && (await optionWrite(`poor_${label}`)).ok, JSON.stringify(kept));
	await poor.end();
}
await admin.query(`DROP USER ${NOTRIGGER}`);

await site.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.query(`DROP USER ${USER}`);
await admin.end();
console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
