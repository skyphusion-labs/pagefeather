// cache-versions.mjs (#296 (2), the options half): the versions table and its triggers, all or nothing, against a
// fake MySQL that keeps the schema state, so install, status and remove are checked as state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { install, status, remove, triggerSql, triggerNames, versionsTable, validPrefix, cell, likeEscape } from '../cache-versions.mjs';

const b64 = (s) => ({ $b: Buffer.from(String(s)).toString('base64') });
function fakeDb({ refuseTrigger = null, binary = false, vitess = false, failDrop = null } = {}) {
	const db = { tables: new Set(), rows: new Map(), triggers: new Set(), log: [] };
	db.q = async (sql) => {
		db.log.push(sql);
		let m;
		if ((m = sql.match(/^CREATE TABLE IF NOT EXISTS (\w+)/))) { db.tables.add(m[1]); return { ok: true, affected: 0 }; }
		if ((m = sql.match(/^INSERT IGNORE INTO (\w+) \(grp, v\) VALUES (.*)$/))) { for (const g of m[2].matchAll(/\('(\w+)', (\d+)\)/g)) if (!db.rows.has(g[1])) db.rows.set(g[1], Number(g[2])); return { ok: true }; }
		if (vitess && /^DROP TRIGGER/.test(sql)) return { ok: false, errno: 1105, error: "syntax error at position 13 near 'TRIGGER'" };
		if ((m = sql.match(/^DROP TRIGGER IF EXISTS (\w+)$/))) { if (failDrop && failDrop(m[1])) return { ok: false, errno: 1217, error: 'cannot drop' }; db.triggers.delete(m[1]); return { ok: true }; }
		if ((m = sql.match(/^CREATE TRIGGER (\w+) AFTER (INSERT|UPDATE|DELETE) ON (\w+) FOR EACH ROW /))) {
			if (refuseTrigger && refuseTrigger(m[1])) return { ok: false, errno: 1235, error: 'This version of MySQL does not yet support triggers' };
			db.triggers.add(m[1]); return { ok: true };
		}
		if ((m = sql.match(/^DROP TABLE IF EXISTS (\w+)$/))) { db.tables.delete(m[1]); db.rows.clear(); return { ok: true }; }
		if ((m = sql.match(/information_schema\.tables .* table_name = '(\w+)'/))) return { ok: true, rows: [[binary ? b64(db.tables.has(m[1]) ? 1 : 0) : (db.tables.has(m[1]) ? '1' : '0')]] };
		if (/information_schema\.triggers/.test(sql)) return { ok: true, rows: [...db.triggers].map((t) => [t]) };
		if ((m = sql.match(/^SELECT grp, v FROM (\w+)$/))) return db.tables.has(m[1]) ? { ok: true, rows: [...db.rows].map(([g, v]) => [g, binary ? b64(v) : String(v)]) } : { ok: false, errno: 1146, error: 'no table' };
		return { ok: false, error: 'fake: unexpected SQL ' + sql.slice(0, 60) };
	};
	return db;
}

test('install makes the versions table, its options row and its three triggers', async () => {
	const db = fakeDb();
	const r = await install(db.q, 'wp_');
	assert.equal(r.ok, true); assert.equal(r.versioned, true);
	assert.deepEqual([...db.tables], ['wp_skyph_cache_versions']);
	assert.equal(db.rows.size, 1); assert.ok(db.rows.get('options') > 1_700_000_000_000, 'a fresh row starts at the install time in ms');
	assert.deepEqual([...db.triggers].sort(), triggerNames('wp_').sort());
	assert.equal(r.status.complete, true);
});
test('a fresh table starts at the install time, so it cannot count through a number the old table held', async () => {
	const db = fakeDb();
	await install(db.q, 'wp_', 1_800_000_000_123);
	assert.equal(db.rows.get('options'), 1_800_000_000_123);
	const after = Date.now();
	const db2 = fakeDb(); await install(db2.q, 'wp_');
	assert.ok(db2.rows.get('options') >= after - 5000 && db2.rows.get('options') <= Date.now(), 'the default is the clock');
	// an old table that counted 0..N, then a load removed it: the new start is above any N a site reaches in a year of writes
	assert.ok(db2.rows.get('options') > 50_000_000);
});
test('install twice is idempotent (the rows keep their versions)', async () => {
	const db = fakeDb();
	await install(db.q, 'wp_'); db.rows.set('options', 7);
	const r = await install(db.q, 'wp_');
	assert.equal(r.versioned, true); assert.equal(db.rows.get('options'), 7); assert.equal(db.triggers.size, 3);
});
test('CAPABILITY: a provider that refuses a trigger is left unversioned, with NOTHING behind', async () => {
	const db = fakeDb({ refuseTrigger: (n) => n === 'wp_skyph_v_options_au' });
	const r = await install(db.q, 'wp_');
	assert.equal(r.ok, true); assert.equal(r.versioned, false);
	assert.match(r.reason, /wp_skyph_v_options_au: 1235/);
	assert.equal(db.tables.size, 0, 'no versions table, so the cache keeps its unversioned posture');
	assert.equal(db.triggers.size, 0, 'the triggers made before the refusal are dropped again');
	assert.equal(r.removed, true);
});
test('remove drops every trigger and the table, and reads back clean', async () => {
	const db = fakeDb();
	await install(db.q, 'wp_');
	const r = await remove(db.q, 'wp_');
	assert.equal(r.ok, true); assert.equal(r.after.table, false); assert.deepEqual(r.after.triggers, []);
	assert.equal(db.tables.size + db.triggers.size, 0);
});
test('VITESS: remove on an empty site is ok and sends no DROP TRIGGER (1105 on PlanetScale, pagefeather#1788)', async () => {
	const db = fakeDb({ vitess: true });
	const r = await remove(db.q, 'wp_');
	assert.equal(r.ok, true); assert.deepEqual(r.errors, []);
	assert.equal(db.log.some((x) => /^DROP/.test(x)), false, 'nothing to drop, nothing run');
});
test('VITESS: install undo (the backend refuses triggers) leaves the site unversioned, ok, nothing behind', async () => {
	const db = fakeDb({ vitess: true, refuseTrigger: () => true });
	const r = await install(db.q, 'wp_');
	assert.equal(r.ok, true); assert.equal(r.versioned, false); assert.equal(r.removed, true);
	assert.equal(db.tables.size, 0);
});
test('a trigger that EXISTS and cannot be dropped is still a failure', async () => {
	const dbf = fakeDb({ failDrop: (n) => n === 'wp_skyph_v_options_au' }); await install(dbf.q, 'wp_');
	const r = await remove(dbf.q, 'wp_');
	assert.equal(r.ok, false); assert.match(r.errors[0], /wp_skyph_v_options_au: 1217/);
});
test('status before install: no table, no triggers, not complete', async () => {
	const s = await status(fakeDb().q, 'wp_');
	assert.deepEqual({ ok: s.ok, table: s.table, triggers: s.triggers, complete: s.complete }, { ok: true, table: false, triggers: [], complete: false });
});
test('the triggers: options only, one per event, skipping transients; no posts or postmeta trigger (ruled: no global counter)', () => {
	const t = triggerSql('wp_');
	assert.equal(t.length, 3);
	assert.ok(t.every((x) => / ON wp_options FOR EACH ROW /.test(x.sql)), 'only wp_options');
	for (const x of t) assert.ok(!/;\s*\S/.test(x.sql.replace(/BEGIN.*END$/, '')), 'one statement each (Hyperdrive refuses multi-statement SQL)');
	assert.deepEqual(t.map((x) => x.name), ['wp_skyph_v_options_ai', 'wp_skyph_v_options_au', 'wp_skyph_v_options_ad']);
	const od = t.find((x) => x.name === 'wp_skyph_v_options_ad').sql;
	assert.match(od, /OLD\.option_name NOT LIKE '\\_transient\\_%' AND OLD\.option_name NOT LIKE '\\_site\\_transient\\_%' THEN UPDATE wp_skyph_cache_versions SET v = v \+ 1 WHERE grp = 'options'; END IF; END$/);
	assert.match(t.find((x) => x.name === 'wp_skyph_v_options_ai').sql, /NEW\.option_name NOT LIKE/);
});
test('THE LIVE CASE: binary-charset cells ({ $b: base64 }, COUNT(*) and the BIGINT) are decoded', async () => {
	assert.equal(cell(b64(1)), '1'); assert.equal(cell('x'), 'x'); assert.equal(cell(null), null);
	const db = fakeDb({ binary: true });
	const r = await install(db.q, 'wp_');
	assert.equal(r.versioned, true, 'the table is seen, so the install is complete');
	db.rows.set('options', 4);
	const s = await status(db.q, 'wp_');
	assert.equal(s.table, true); assert.deepEqual(s.versions, { options: 4 });
});
test('the table prefix is validated before any SQL', async () => {
	assert.equal(validPrefix('wp_'), true); assert.equal(validPrefix("wp_'; DROP"), false); assert.equal(validPrefix(''), false);
	const db = fakeDb();
	assert.equal((await install(db.q, 'x; --')).ok, false); assert.equal(db.log.length, 0);
	assert.equal(versionsTable('shop_'), 'shop_skyph_cache_versions');
});

test('likeEscape escapes every LIKE metacharacter, the backslash first (CodeQL js/incomplete-sanitization)', () => {
	// validPrefix already refuses anything but [A-Za-z0-9_]; the escaper is correct on its own anyway.
	assert.equal(likeEscape('wp_'), 'wp\\_');
	assert.equal(likeEscape('a%b'), 'a\\%b');
	assert.equal(likeEscape('a\\b'), 'a\\\\b');
	assert.equal(likeEscape('x\\_'), 'x\\\\\\_');
});
