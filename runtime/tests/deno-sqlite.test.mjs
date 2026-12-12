import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../deno/sqlite.mjs';

test('Deno SQLite preserves positional rows, blobs, and native transaction boundaries', async () => {
	const database = openDatabase(':memory:');
	try {
		const send = async (message) => {
			const reply = JSON.parse(await database.message(JSON.stringify(message)));
			assert.equal(reply.ok, true, reply.error);
			return reply;
		};
		const sql = (statement, ...params) => send({ sql: statement, params });
		const txn = (op, name) => send({ txn: { op, name } });
		const rows = async () => (await sql('SELECT id, payload FROM example')).rows;

		const attach = await database.message(JSON.stringify({ sql: "ATTACH DATABASE ':memory:' AS other" }));
		assert.equal(JSON.parse(attach).ok, false);
		assert.deepEqual((await sql('PRAGMA database_list')).rows.map((row) => row[1]), ['main']);
		await sql('CREATE TABLE example (id INTEGER PRIMARY KEY, payload BLOB)');
		const payload = { $b: 'AAH/' };
		await txn('begin');
		const inserted = await sql('INSERT INTO example (payload) VALUES (?)', payload);
		assert.equal(inserted.changes, 1);
		assert.equal(inserted.last_row_id, 1);
		await txn('savepoint', 'keep_first');
		await sql('INSERT INTO example (payload) VALUES (?)', payload);
		await txn('rollback_to', 'keep_first');
		await txn('release', 'keep_first');
		await txn('commit');
		database.endRequest();
		assert.deepEqual(await rows(), [[1, payload]]);
		assert.deepEqual((await sql('SELECT id AS duplicate, id + 1 AS duplicate FROM example')).rows, [[1, 2]]);

		await txn('begin');
		await sql('DELETE FROM example');
		assert.deepEqual(await rows(), []);
		database.endRequest();
		assert.deepEqual(await rows(), [[1, payload]]);
	} finally {
		database.close();
	}
});
