import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { replayLegacyUndo } from '../undo-legacy.mjs';

// Reproduce 030ab5b9 trigger bodies. SQLite itself quotes each OLD value.
// 8087bb18 additionally used a hex cast for TEXT containing a NUL.
function install(d, cast) {
	const table = '"t"" space"';
	const columns = ['"a""b"', '"b, c"', '"null"', '"big"', '"real"', '"infinity"', '"empty"', '"emptyblob"'];
	const literal = s => "'" + s.replaceAll("'", "''") + "'";
	function inverse(c) {
		const v = 'old.' + c;
		return cast ? `CASE WHEN typeof(${v}) = 'text' AND instr(${v}, char(0)) > 0 THEN 'CAST(' || quote(CAST(${v} AS BLOB)) || ' AS TEXT)' ELSE quote(${v}) END` : `quote(${v})`;
	}
	const when = 'WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1';
	const writer = '(SELECT req FROM _wp_undo_state WHERE id = 1)';
	d.exec(`
		CREATE TABLE ${table} (${columns.join(', ')});
		CREATE TABLE _wp_undo (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, req TEXT);
		CREATE TABLE _wp_undo_state (id INTEGER PRIMARY KEY, active INTEGER, req TEXT);
		INSERT INTO _wp_undo_state VALUES (1, 1, 'previous');
		CREATE TRIGGER u AFTER UPDATE ON ${table} ${when} BEGIN INSERT INTO _wp_undo (sql, req) VALUES (${literal(`UPDATE ${table} SET rowid = `)} || old.rowid || ${columns.map(c => `${literal(`, ${c} = `)} || ${inverse(c)}`).join(' || ')} || ${literal(' WHERE rowid = ')} || new.rowid, ${writer}); END;
		CREATE TRIGGER d AFTER DELETE ON ${table} ${when} BEGIN INSERT INTO _wp_undo (sql, req) VALUES (${literal(`INSERT INTO ${table} (rowid, ${columns.join(', ')}) VALUES (`)} || old.rowid || ${columns.map(c => `${literal(', ')} || ${inverse(c)}`).join(' || ')} || ')', ${writer}); END;
	`);
}

for (const update of [true, false]) {
	for (const cast of [true, false]) {
		test(`oversized ${update ? 'UPDATE' : 'INSERT'} inverse from ${cast ? '8087bb18' : '030ab5b9'} restores original bytes`, () => {
			const d = new DatabaseSync(':memory:');
			try {
				install(d, cast);
				const text = Buffer.concat([Buffer.from("é'💾 WHERE rowid = 7, '); --\n" + "'".repeat(150000)),
					Buffer.from(cast ? [0, 255, 254] : [255, 254])]);
				const blob = Buffer.alloc(80000, 255);
				const seed = d.prepare(`INSERT INTO "t"" space" (rowid, "a""b", "b, c", "null", "big", "real", "infinity", "empty", "emptyblob")
					VALUES (-9223372036854775808, CAST(? AS TEXT), ?, NULL, 9223372036854775807, -1.2345e-22, 9.0e+999, '', X'')`);
				seed.setReadBigInts(true);
				seed.run(text, blob);
				const read = () => d.prepare(`SELECT quote(rowid), typeof("a""b"), CAST("a""b" AS BLOB) AS content,
					typeof("b, c"), "b, c", typeof("null"), typeof("big"), quote("big"), quote("real"),
					quote("infinity"), quote("empty"), quote("emptyblob") FROM "t"" space"`).get();
				const before = read();
				d.exec(update ? `UPDATE "t"" space" SET rowid = 9223372036854775807, "a""b" = NULL, "b, c" = NULL` : 'DELETE FROM "t"" space"');
				d.exec('UPDATE _wp_undo_state SET active = 0');
				const { old } = d.prepare('SELECT CAST(sql AS BLOB) AS old FROM _wp_undo').get();
				assert.ok(old.byteLength > 100000);
				const db = { exec(sql, ...args) {
					assert.ok(Buffer.byteLength(sql) < 1000);
					assert.equal(args.length, 2);
					assert.ok(args.every(arg => arg instanceof ArrayBuffer));
					const st = d.prepare(sql);
					st.setReadBigInts(true);
					return st.run(...args);
				} };
				const cursor = replayLegacyUndo(db, update ? old : Uint8Array.from(old).buffer);
				assert.equal(Number(cursor.changes), 1);
				assert.deepEqual(read(), before);
			} finally { d.close(); }
		});
	}
}

test('several short literals together exceed the statement limit', () => {
	const text = 'é'.repeat(26000);
	const sql = `INSERT INTO "t" (rowid, "a", "b") VALUES (1, '${text}', '${text}')`;
	assert.ok(sql.length < 100000 && Buffer.byteLength(sql) > 100000);
	const cursor = {};
	const db = { exec(statement, ...bindings) {
		assert.equal(statement, 'INSERT INTO "t" (rowid, "a", "b") VALUES (1, CAST(? AS TEXT), CAST(? AS TEXT))');
		assert.deepEqual(bindings.map(b => new TextDecoder().decode(b)), [text, text]);
		return cursor;
	} };
	assert.equal(replayLegacyUndo(db, sql), cursor);
});

test('malformed inverse rows never reach SQLite', () => {
	let calls = 0;
	const db = { exec() { calls++; } };
	const insert = 'INSERT INTO "t" (rowid, "c") VALUES (1, ';
	const update = 'UPDATE "t" SET rowid = 1, "c" = ';
	for (const sql of [
		'', null, {}, 'DELETE FROM "t" WHERE rowid = 1', update + '1', update + '2 WHERE rowid = 1 OR 1',
		update + "'' WHERE rowid = 1; SELECT 1", update + 'NULL WHERE rowid = 1.5',
		insert + "X'F')", insert + "X'Q1')", insert + "CAST(X'00' AS BLOB))", insert + "CAST('a' AS TEXT))",
		insert + "'unterminated)", insert + "'a\0b')", insert + 'NULL, NULL)', insert + '(SELECT 1))',
		insert + '1+1)', insert + '1e)', insert + '?)', insert + "1); DELETE FROM t",
		insert.replace('"t"', '"_wp_undo"') + '1)', insert.replace('"c"', '"c') + '1)',
	]) assert.throws(() => replayLegacyUndo(db, sql), /Invalid legacy undo row/);
	assert.equal(calls, 0);
});

test('legacy CAST of an empty blob restores empty text (#4370)', () => {
	const d = new DatabaseSync(':memory:');
	try {
		d.exec('CREATE TABLE t (a TEXT)');
		const db = { exec: (sql, ...args) => d.prepare(sql).run(...args) };
		replayLegacyUndo(db, `INSERT INTO "t" (rowid, "a") VALUES (1, CAST(X'' AS TEXT))`);
		const row = d.prepare('SELECT typeof(a) AS kind, a FROM t').get();
		assert.equal(row.kind, 'text');
		assert.equal(row.a, '');
	} finally { d.close(); }
});
