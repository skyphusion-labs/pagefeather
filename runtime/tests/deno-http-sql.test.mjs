import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectBunnyHttpSql, connectLocalHttpSql } from '../deno/http-sql.mjs';

const endpoint = 'http://127.0.0.1:10000/v2/pipeline';
const driverVersion = {
	sql: 'SELECT value FROM `_wp_sqlite_global_variables` WHERE name = ?',
	params: ['_wp_sqlite_driver_version'],
};

function bootstrapEndpoint({ prefetchDriverVersion = true, versionAvailable = true, pragmaFails = false } = {}) {
	const calls = [];
	const client = connectLocalHttpSql(endpoint, (_url, { body }) => {
		const { requests } = JSON.parse(body);
		calls.push(requests.map(({ type, stmt }) => stmt?.sql ?? type));
		const results = requests.map(({ type, stmt }) => {
			const result = { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
			if (pragmaFails && stmt?.sql === 'PRAGMA foreign_keys = ON') {
				return { type: 'error', error: { message: 'foreign key setup failed' } };
			}
			if (stmt?.sql === driverVersion.sql) {
				assert.deepEqual(stmt.args, [{ type: 'text', value: driverVersion.params[0] }]);
				if (!versionAvailable) return { type: 'error', error: { message: 'no such table' } };
				result.cols = [{ name: 'value' }];
				result.rows = [[{ type: 'text', value: '2.0.0' }]];
			}
			return { type: 'ok', response: { type, result } };
		});
		return Response.json({ baton: requests.at(-1).type === 'close' ? null : 'bootstrap', results });
	}, { prefetchDriverVersion });
	return { client, calls, send: async (message) => JSON.parse(await client.message(JSON.stringify(message))) };
}

test('driver version prefetch saves one call when the original lookup comes next', async () => {
	const sql = 'PRAGMA foreign_keys = ON';
	for (const prefetchDriverVersion of [true, false]) {
		const { client, calls, send } = bootstrapEndpoint({ prefetchDriverVersion });
		assert.equal((await send({ sql })).ok, true);
		assert.deepEqual((await send(driverVersion)).rows, [['2.0.0']]);
		assert.deepEqual(calls, prefetchDriverVersion ? [[sql, driverVersion.sql]] : [[sql], [driverVersion.sql]]);
		assert.equal(await client.endRequest(), prefetchDriverVersion ? 2 : 3);
	}
});

test('driver version prefetch falls back on a missing table or an intervening statement', async () => {
	const pragma = 'PRAGMA foreign_keys = ON';
	const update = 'UPDATE wp_options SET option_value = NULL';
	const missing = bootstrapEndpoint({ versionAvailable: false });
	assert.equal((await missing.send({ sql: pragma })).ok, true);
	assert.deepEqual(await missing.send(driverVersion), { ok: false, error: 'no such table' });
	assert.deepEqual(missing.calls, [[pragma, driverVersion.sql], [driverVersion.sql]]);
	await missing.client.endRequest();

	const { client, calls, send } = bootstrapEndpoint();
	assert.equal((await send({ sql: pragma })).ok, true);
	assert.equal((await send({ sql: update })).ok, true);
	assert.deepEqual((await send(driverVersion)).rows, [['2.0.0']]);
	assert.deepEqual(calls, [[pragma, driverVersion.sql], [update], [driverVersion.sql]]);
	await client.endRequest();
});

test('driver version prefetch preserves a pragma error and discards its paired result', async () => {
	const pragma = 'PRAGMA foreign_keys = ON';
	const { client, calls, send } = bootstrapEndpoint({ pragmaFails: true });
	assert.deepEqual(await send({ sql: pragma }), { ok: false, error: 'foreign key setup failed' });
	assert.deepEqual((await send(driverVersion)).rows, [['2.0.0']]);
	assert.deepEqual(calls, [[pragma, driverVersion.sql], [driverVersion.sql]]);
	await client.endRequest();
});

test('an unused prefetched driver version expires with the SQL session', async () => {
	const pragma = 'PRAGMA foreign_keys = ON';
	const { client, calls, send } = bootstrapEndpoint();
	assert.equal((await send({ sql: pragma })).ok, true);
	await client.endRequest();
	assert.deepEqual((await send(driverVersion)).rows, [['2.0.0']]);
	assert.deepEqual(calls, [[pragma, driverVersion.sql], ['close'], [driverVersion.sql]]);
	await client.endRequest();
});

test('local SQL mode preserves the response and skips only the exact projection on an open session', async () => {
	const column = '@@SESSION.sql_mode';
	const projection = (mode) => "SELECT '" + mode + "' AS `" + column + '`';
	for (const localSqlMode of [false, true]) {
		const calls = [];
		const sql = connectLocalHttpSql(endpoint, (_url, { body }) => {
			const { requests } = JSON.parse(body);
			calls.push(...requests);
			const results = requests.map(({ type, stmt }) => {
				const mode = stmt?.sql.split("'")[1];
				const cell = mode === undefined ? stmt?.args[0] : { type: 'text', value: mode };
				return {
					type: 'ok',
					response: {
						type,
						result: {
							cols: [{ name: column }],
							rows: cell ? [[cell]] : [],
							affected_row_count: 0,
							last_insert_rowid: null,
						},
					},
				};
			});
			return Response.json({ baton: requests[0].type === 'close' ? null : 'session', results });
		}, { localSqlMode });
		const send = async (sqlText, params = []) => JSON.parse(await sql.message(JSON.stringify({ sql: sqlText, params })));
		const modes = 'STRICT_TRANS_TABLES,NO_ZERO_DATE';
		const expected = { ok: true, rows: [[modes]], columns: [column], blob: false, changes: 0, last_row_id: 0 };
		assert.deepEqual(await send(projection(modes)), expected);
		assert.equal(calls.length, 1, 'an unopened session must use the endpoint');
		assert.deepEqual(await send(projection(modes)), expected);
		assert.deepEqual(await send(projection('')), { ...expected, rows: [['']] });
		assert.equal(calls.length, localSqlMode ? 1 : 3);
		const otherStatements = [projection('mixed_case'), projection(modes).replace(column, 'another_column'), 'SELECT ? AS `@@SESSION.sql_mode`'];
		for (const statement of otherStatements.slice(0, 2)) await send(statement);
		assert.deepEqual(await send(otherStatements[2], [42]), { ...expected, rows: [[42]] });
		assert.deepEqual(calls.slice(-otherStatements.length).map(({ stmt }) => stmt.sql), otherStatements);
		await sql.endRequest();
	}
});

test('SQL messages use one session with positional results and roll back on request exit', async () => {
	const seen = [];
	const sql = connectLocalHttpSql(endpoint, (url, options) => {
		assert.equal(url.href, endpoint);
		assert.equal(options.redirect, 'error');
		assert.equal(options.headers.authorization, 'Bearer smoke-test');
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
	}, { token: 'smoke-test' });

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

test('cleanup retries a failed rollback and close once using the same session', async () => {
	for (const retryFails of [false, true]) {
		const calls = [];
		const sql = connectLocalHttpSql(endpoint, (_url, { body }) => {
			const call = JSON.parse(body);
			calls.push(call);
			if (calls.length === 2) return new Response(null, { status: 503 });
			if (calls.length === 3 && retryFails) return new Response(null, { status: 500 });
			return Response.json({
				baton: call.requests.some(({ type }) => type === 'close') ? null : 'writer-session',
				results: call.requests.map(({ type }) => ({ type: 'ok', response: { type } })),
			});
		});
		const begin = () => sql.message(JSON.stringify({ txn: { op: 'begin' } }));
		assert.deepEqual(JSON.parse(await begin()), { ok: true });
		await assert.rejects(sql.endRequest(), /HTTP 503/);
		assert.deepEqual(calls.map(({ baton, requests }) => [baton, requests.map(({ type, stmt }) => stmt?.sql ?? type)]), [
			[null, ['BEGIN IMMEDIATE']],
			['writer-session', ['ROLLBACK', 'close']],
			['writer-session', ['close']],
		]);
		assert.deepEqual(JSON.parse(await begin()), { ok: true });
		assert.equal(calls[3].baton, null);
		await sql.endRequest();
	}
});

const tableExists = 'SELECT 1 FROM `_wp_sqlite_mysql_information_schema_tables` WHERE table_schema = ? AND table_name = ?';
const insertColumns = 'SELECT LOWER(column_name) AS COLUMN_NAME, is_nullable, column_default, data_type, extra FROM `_wp_sqlite_mysql_information_schema_columns` WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position';

function schemaEndpoint({ hasTriggers = false, postsName = 'wp_posts' } = {}) {
	const calls = [];
	const text = (value) => ({ type: 'text', value });
	const one = { type: 'integer', value: '1' };
	const fetcher = (_url, { body }) => {
		const { requests } = JSON.parse(body);
		calls.push(requests);
		const results = requests.map(({ type, stmt }) => {
			const result = { rows: [], cols: [], affected_row_count: 0, last_insert_rowid: null };
			if (stmt?.sql.includes('FROM sqlite_schema')) {
				if (hasTriggers) result.rows = [[one]];
			} else if (stmt?.sql === tableExists) {
				result.cols = [{ name: '1' }];
				result.rows = [[one]];
			} else if (stmt?.sql.startsWith('SELECT table_name, 1 FROM')) {
				result.cols = [{ name: 'TABLE_NAME' }, { name: '1' }];
				result.rows = [[text(postsName), one], [text('wp_options'), one]];
			} else if (stmt?.sql.startsWith('SELECT table_name, LOWER(column_name) AS COLUMN_NAME, is_nullable, column_default,')) {
				result.cols = ['TABLE_NAME', 'COLUMN_NAME', 'is_nullable', 'column_default', 'data_type', 'extra'].map((name) => ({ name }));
				result.rows = [[text('wp_posts'), text('id'), text('NO'), { type: 'null' }, text('integer'), text('')]];
			} else if (stmt?.sql.startsWith('SELECT table_name, LOWER(column_name) AS COLUMN_NAME, is_nullable, data_type,')) {
				result.cols = ['TABLE_NAME', 'COLUMN_NAME', 'is_nullable', 'data_type', 'column_default', 'extra'].map((name) => ({ name }));
			} else if (stmt?.sql.startsWith('SELECT table_name, column_name AS `Field`,')) {
				result.cols = ['TABLE_NAME', 'Field', 'Type', 'Collation', 'Null', 'Key', 'Default', 'Extra', 'Privileges', 'Comment'].map((name) => ({ name }));
			}
			return { type: 'ok', response: { type, result } };
		});
		const baton = requests.at(-1).type === 'close' ? null : 'schema-' + calls.length;
		return Response.json({ baton, base_url: null, results });
	};
	return { calls, client: connectLocalHttpSql(endpoint, fetcher, { prefetchSchema: true }) };
}

test('schema prefetch batches core lookups and refreshes after DDL and request exit', async () => {
	const { calls, client } = schemaEndpoint();
	const send = async (sql, params = []) => JSON.parse(await client.message(JSON.stringify({ sql, params })));
	const first = await send(tableExists, ['wordpress', 'wp_posts']);
	assert.deepEqual([first.columns, first.rows], [['1'], [[1]]]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].length, 5);

	const columns = await send(insertColumns, ['wordpress', 'wp_posts']);
	assert.deepEqual(columns.columns, ['COLUMN_NAME', 'is_nullable', 'column_default', 'data_type', 'extra']);
	assert.deepEqual(columns.rows, [['id', 'NO', null, 'integer', '']]);
	assert.deepEqual((await send(tableExists, ['wordpress', 'wp_options'])).rows, [[1]]);
	assert.equal(calls.length, 1);

	await send('UPDATE `wp_posts` SET post_title = ? WHERE ID = ?', ['Hello', 1]);
	await send(tableExists, ['wordpress', 'wp_posts']);
	assert.equal(calls.length, 2);

	await send('ALTER TABLE `wp_posts` ADD COLUMN example INTEGER');
	await send(tableExists, ['wordpress', 'wp_posts']);
	assert.equal(calls.length, 4);
	assert.equal(calls[3].length, 5);

	await client.endRequest();
	await send(tableExists, ['wordpress', 'wp_posts']);
	assert.equal(calls.length, 6);
	assert.equal(calls[5].length, 5);
	await client.endRequest();
});

test('schema reads fall back to individual lookups when the database has triggers', async () => {
	const { calls, client } = schemaEndpoint({ hasTriggers: true });
	const send = async (table) => JSON.parse(await client.message(JSON.stringify({
		sql: tableExists, params: ['wordpress', table],
	})));
	assert.deepEqual((await send('wp_posts')).rows, [[1]]);
	assert.deepEqual((await send('wp_options')).rows, [[1]]);
	assert.deepEqual(calls.map((pipeline) => pipeline.length), [5, 1, 1]);
	await client.endRequest();
});

test('schema reads leave mixed-case table names to the database collation', async () => {
	const { calls, client } = schemaEndpoint({ postsName: 'WP_POSTS' });
	const result = JSON.parse(await client.message(JSON.stringify({ sql: tableExists, params: ['wordpress', 'wp_posts'] })));
	assert.deepEqual(result.rows, [[1]]);
	assert.deepEqual(calls.map((pipeline) => pipeline.length), [5, 1]);
	assert.equal(calls[1][0].stmt.sql, tableExists);
	await client.endRequest();
});


test('Bunny SQL rejects malformed endpoints and missing tokens', () => {
	const token = 'test-bearer-token';
	for (const url of [
		'http://example.lite.bunnydb.net/v2/pipeline',
		'https://example.lite.bunnydb.net.invalid/v2/pipeline',
		'https://another.example.lite.bunnydb.net/v2/pipeline',
		'https://example.lite.bunnydb.net./v2/pipeline',
		'https://user@example.lite.bunnydb.net/v2/pipeline',
		'https://example.lite.bunnydb.net:8443/v2/pipeline',
		'https://example.lite.bunnydb.net/v2/pipeline?other=1',
		'https://example.lite.bunnydb.net/v2/pipeline#other',
		'https://example.lite.bunnydb.net/v2/query',
	]) {
		assert.throws(() => connectBunnyHttpSql(url, undefined, { token }), /authenticated Bunny SQL/, url);
	}
	assert.throws(() => connectBunnyHttpSql('https://example.lite.bunnydb.net/v2/pipeline'), /authenticated Bunny SQL/);
});

test('Bunny SQL keeps the bearer on its configured endpoint', async () => {
	const primary = 'https://example.lite.bunnydb.net/v2/pipeline';
	const instance = 'https://example--region.instance.lite.bunnydb.net';
	const token = 'test-bearer-token';
	const calls = [];
	const client = connectBunnyHttpSql(primary, (url, { headers, body, redirect }) => {
		const { requests } = JSON.parse(body);
		calls.push(String(url));
		assert.equal(headers.authorization, 'Bearer ' + token);
		assert.equal(redirect, 'error');
		const closing = requests[0].type === 'close';
		return Response.json({
			baton: closing ? null : 'test-session', base_url: closing ? null : instance,
			results: requests.map(({ type }) => ({
				type: 'ok', response: { type, result: { rows: [], cols: [], affected_row_count: 0 } },
			})),
		});
	}, { token });
	const read = () => client.message('{"sql":"SELECT 1"}');
	assert.equal(JSON.parse(await read()).ok, true);
	assert.equal(JSON.parse(await read()).ok, true);
	assert.equal(await client.endRequest(), 3);
	assert.deepEqual(calls, [primary, primary, primary]);
});

test('fixed translator projections avoid a SQL call only in an open session', async () => {
	const pipelines = [];
	const client = connectLocalHttpSql(endpoint, (_url, { body }) => {
		const { requests } = JSON.parse(body);
		pipelines.push(requests);
		return Response.json({
			baton: requests[0].type === 'close' ? null : 'projection-session',
			results: requests.map(({ type }) => ({
				type: 'ok', response: { type, result: { rows: [], cols: [], affected_row_count: 0 } },
			})),
		});
	}, { localSqlMode: true, localFoundRows: true });
	const send = async (sql, params = []) => JSON.parse(await client.message(JSON.stringify({ sql, params })));
	const mode = "SELECT 'STRICT_TRANS_TABLES' AS `@@SESSION.sql_mode`";
	const count = 'SELECT 42 AS `FOUND_ROWS()`';

	assert.equal((await send(mode)).ok, true);
	assert.equal(pipelines.length, 1, 'the first request opens a real session');
	assert.deepEqual((await send(mode)).rows, [['STRICT_TRANS_TABLES']]);
	assert.deepEqual((await send(count)).rows, [[42]]);
	assert.equal(pipelines.length, 1);
	const forwarded = [
		[count, [42]],
		['SELECT 9007199254740993 AS `FOUND_ROWS()`'],
		['SELECT 42 AS `other`'],
		[mode + '\n'],
		[count + '\n'],
		[mode + '; SELECT 1'],
		[count + '; SELECT 1'],
	];
	for (const [sql, params] of forwarded) await send(sql, params);
	assert.deepEqual(pipelines.slice(1).map(([{ stmt }]) => stmt.sql), forwarded.map(([sql]) => sql));
	await client.endRequest();
});

// pagefeather#5264. `answer(steps)` gives the step results and errors of the batch.
function batchEndpoint(answer, connect = connectBunnyHttpSql, url = 'https://example.lite.bunnydb.net/v2/pipeline') {
	const calls = [];
	const client = connect(url, (_url, { body }) => {
		const { requests } = JSON.parse(body);
		calls.push(requests);
		const results = requests.map(({ type, batch }) => ({
			type: 'ok', response: { type, result: type === 'batch' ? answer(batch.steps) : { cols: [], rows: [], affected_row_count: 0 } },
		}));
		return Response.json({ baton: requests.at(-1).type === 'close' ? null : 'batch', results });
	}, { token: 't' });
	return { client, calls, send: async (message) => JSON.parse(await client.message(JSON.stringify(message))) };
}
const allGood = (steps) => ({
	step_results: steps.map(({ stmt }) => (stmt.sql === 'ROLLBACK' ? null : {})), step_errors: steps.map(() => null),
});
const list = [{ sql: 'A', params: [1] }, { sql: 'B', params: [] }];

test('a Bunny list is one batch whose steps each need the step before, after a commit of an open transaction', async () => {
	const { client, calls, send } = batchEndpoint(allGood);
	await send({ txn: { op: 'begin' } });
	assert.deepEqual(await send({ list, turnKeysOff: true }), { ok: true });
	assert.deepEqual(calls.slice(0, 2).map((r) => r[0].stmt.sql), ['BEGIN IMMEDIATE', 'COMMIT']);
	const ok = (step) => ({ type: 'ok', step });
	const step = (sql, condition, args = []) => ({ stmt: { sql, args }, ...(condition && { condition }) });
	assert.deepEqual(calls[2], [{ type: 'batch', batch: { steps: [
		step('PRAGMA foreign_keys = OFF'),
		step('BEGIN IMMEDIATE', ok(0)),
		step('A', ok(1), [{ type: 'integer', value: '1' }]),
		step('B', ok(2)),
		step('COMMIT', ok(3)),
		step('ROLLBACK', { type: 'and', conds: [ok(1), { type: 'not', cond: ok(4) }] }),
		step('PRAGMA foreign_keys = ON'),
	] } }]);
	await client.endRequest();
});

test('a failed Bunny batch names the statement, and one with no COMMIT and no error is not known', async () => {
	const failed = batchEndpoint((steps) => ({
		step_results: steps.map(({ stmt }) => (['BEGIN IMMEDIATE', 'A', 'ROLLBACK'].includes(stmt.sql) ? {} : null)),
		step_errors: steps.map(({ stmt }) => (stmt.sql === 'B' ? { message: 'refused' } : null)),
	}));
	assert.deepEqual(await failed.send({ list }), { ok: false, error: 'refused', at: 1 });
	assert.equal((await failed.send({ sql: 'SELECT 1' })).ok, true);
	await failed.client.endRequest();

	const silent = batchEndpoint((steps) => ({ step_results: steps.map(() => null), step_errors: steps.map(() => null) }));
	assert.match((await silent.send({ list })).error, /^pf: the result is not known/);
	assert.equal((await silent.send({ sql: 'SELECT 1' })).ok, false);
	await assert.rejects(silent.client.endRequest(), /not known/);
	assert.equal(silent.calls.filter((r) => r[0].type === 'batch').length, 1);
});

test('the local bridge of Deno announces no batch and takes no list', async () => {
	const { client, calls } = batchEndpoint(allGood, connectLocalHttpSql, endpoint);
	assert.equal(client.takesBatch, false);
	assert.equal(batchEndpoint(allGood).client.takesBatch, true);
	const local = await client.message(JSON.stringify({ list }), () => '{"ok":false,"error":"Unsupported operation"}');
	assert.equal(JSON.parse(local).error, 'Unsupported operation');
	assert.deepEqual(calls, []);
});

// pagefeather#5264: Bunny answered HTTP 400 and had committed the batch. No such answer means "nothing changed".
test('each answer of a Bunny list that is not a readable batch result is not known, and nothing is sent after it', async () => {
	const batchReply = (result) => () => Response.json({ baton: 'b', results: [{ type: 'ok', response: { type: 'batch', result } }] });
	const answers = {
		'HTTP 400': () => new Response('unknown request type', { status: 400 }),
		'HTTP 500': () => new Response('', { status: 500 }),
		'a body that is not JSON': () => new Response('<html>'),
		'an error result': () => Response.json({ baton: 'b', results: [{ type: 'error', error: { message: 'refused' } }] }),
		'no batch result': batchReply(undefined),
		'no step errors': batchReply({ step_results: [null] }),
		'too few steps': batchReply({ step_results: [{}], step_errors: [null] }),
		'no answer': () => { throw new Error('the answer is lost'); },
	};
	for (const [name, answer] of Object.entries(answers)) {
		const calls = [];
		const client = connectBunnyHttpSql('https://example.lite.bunnydb.net/v2/pipeline', async (_url, { body }) => {
			const { requests } = JSON.parse(body);
			calls.push(requests.map(({ type }) => type));
			if (requests[0].type === 'batch') return answer();
			const closing = requests.at(-1).type === 'close';
			return Response.json({ baton: closing ? null : 'b', results: requests.map(({ type }) => ({ type: 'ok', response: { type } })) });
		}, { token: 't' });
		const reply = JSON.parse(await client.message(JSON.stringify({ list })));
		assert.equal(reply.ok, false, name);
		assert.match(reply.error, /^pf: the result is not known/, name);
		assert.equal(JSON.parse(await client.message(JSON.stringify({ sql: 'SELECT 1' }))).ok, false, name);
		await assert.rejects(client.endRequest(), name);
		assert.deepEqual(calls.filter((types) => types.includes('batch')), [['batch']], name);
		assert.deepEqual(calls.slice(calls.findIndex((types) => types[0] === 'batch') + 1).filter((types) => types.join() !== 'close'), [], name);
	}
});

test('a Bunny batch passes on the text of the failed step, with each of the two prefixes of Bunny', async () => {
	for (const message of ['SQLite error: UNIQUE constraint failed: p.id', 'SQL input error: no such column: nope (at offset 34)']) {
		const { client, send } = batchEndpoint((steps) => ({
			step_results: steps.map(({ stmt }) => (['BEGIN IMMEDIATE', 'ROLLBACK'].includes(stmt.sql) ? {} : null)),
			step_errors: steps.map(({ stmt }) => (stmt.sql === 'A' ? { message, code: 'X' } : null)),
		}));
		assert.deepEqual(await send({ list }), { ok: false, error: message, at: 0 });
		await client.endRequest();
	}
});
