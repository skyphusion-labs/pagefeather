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
		const made = await mod.install(q, 'wp_', 1000);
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

await site.end();
await admin.query(`DROP DATABASE ${DB}`);
await admin.query(`DROP USER ${USER}`);
await admin.end();
console.log(fail ? `${fail} failed` : 'all passed');
process.exit(fail ? 1 : 0);
