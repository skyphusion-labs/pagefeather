import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectLocalHttpSql } from '../deno/http-sql.mjs';

const endpoint = 'http://127.0.0.1:10000/v2/pipeline';

test('SQL messages use one session with positional results and roll back on request exit', async () => {
	const seen = [];
	const sql = connectLocalHttpSql(endpoint, (url, options) => {
		assert.equal(url.href, endpoint);
		assert.equal(options.redirect, 'error');
		const call = JSON.parse(options.body);
		seen.push(call);
		const results = call.requests.map(({ type, stmt }) => {
			const result = { rows: [], cols: [], affected_row_count: 0, last_insert_rowid: null };
			if (stmt?.sql.startsWith('INSERT')) {
				assert.deepEqual(stmt.args, [{ type: 'blob', base64: 'AAE=' }]);
				result.affected_row_count = 1;
				result.last_insert_rowid = '9007199254740993';
			} else if (stmt?.sql.startsWith('SELECT')) {
				result.cols = [{ name: 'id' }, { name: 'id' }];
				result.rows = [[{ type: 'integer', value: '9007199254740993' }, { type: 'blob', base64: 'AAE' }]];
			}
			return { type: 'ok', response: { type, result } };
		});
		const baton = call.requests.some(({ type }) => type === 'close') ? null : 'stream-' + seen.length;
		return Response.json({ baton, base_url: null, results });
	});

	const send = async (message) => JSON.parse(await sql.message(JSON.stringify(message)));
	assert.equal((await send({ txn: { op: 'begin' } })).ok, true);
	assert.equal((await send({ sql: 'INSERT INTO test VALUES (?)', params: [{ $b: 'AAE=' }] })).last_row_id,
		'9007199254740993');
	const selected = await send({ sql: 'SELECT id, bytes AS id FROM test' });
	assert.deepEqual(selected.columns, ['id', 'id']);
	assert.deepEqual(selected.rows, [['9007199254740993', { $b: 'AAE' }]]);
	assert.equal(selected.blob, true);
	assert.equal(await sql.endRequest(), 4);
	assert.deepEqual(seen.map((call) => call.baton), [null, 'stream-1', 'stream-2', 'stream-3']);
	assert.deepEqual(seen[3].requests.map((request) => request.stmt?.sql ?? request.type), ['ROLLBACK', 'close']);
	await send({ sql: 'SELECT 1' });
	assert.equal(seen[4].baton, null);
	await sql.endRequest();
});

test('a failed transaction command stops further SQL on that request', async () => {
	let calls = 0;
	const sql = connectLocalHttpSql(endpoint, () => {
		calls++;
		if (calls === 1) {
			return Response.json({
				baton: 'session', base_url: null,
				results: [{ type: 'error', error: { message: 'database busy' } }],
			});
		}
		return Response.json({ baton: null, base_url: null, results: [{ type: 'ok', response: { type: 'close' } }] });
	});
	const send = async (message) => JSON.parse(await sql.message(JSON.stringify(message)));
	assert.equal((await send({ txn: { op: 'begin' } })).ok, false);
	assert.equal((await send({ sql: 'INSERT INTO test VALUES (1)' })).ok, false);
	assert.equal(calls, 1);
	await assert.rejects(sql.endRequest(), /database busy/);
	assert.equal(calls, 2);
});
