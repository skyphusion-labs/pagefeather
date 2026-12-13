import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobQuery, runWithCronClaim } from './cron-claim.mjs';

function session(changes) {
	const operations = [];
	return {
		operations,
		async message(raw) {
			const query = JSON.parse(raw);
			operations.push(query);
			return JSON.stringify({ ok: true, changes: query.sql.startsWith('CREATE') ? 0 : changes.shift() });
		},
		async endRequest() { operations.push('close'); },
	};
}

test('a busy claim never enters PHP', async () => {
	const sql = session([0]);
	assert.deepEqual(await runWithCronClaim(sql, 'owner', assert.fail), { ran: false });
	assert.equal(sql.operations.length, 3);
});

test('a completed tick releases only the claim it acquired', async () => {
	const sql = session([1, 1]);
	assert.deepEqual(await runWithCronClaim(sql, 'owner', async () => 1), { ran: true, result: 1 });
	assert.match(sql.operations[3].sql, /WHERE id = 1 AND owner = \?/);
	assert.deepEqual(sql.operations[3].params, ['owner']);
	assert.equal(sql.operations[4], 'close');
});

test('an interrupted execution keeps the claim for reconciliation', async () => {
	const sql = session([1]);
	await assert.rejects(runWithCronClaim(sql, 'owner', async () => { throw new Error('interrupted'); }), /interrupted/);
	assert.equal(sql.operations.length, 3);
});


test('MySQL jobs decode numeric wire values and encode parameters outside SQL syntax', async () => {
	const sql = { async message(raw) {
		assert.equal(JSON.parse(raw).mysql, "SELECT attempts FROM outbox WHERE id = CONVERT(X'7127' USING utf8mb4)");
		return JSON.stringify({ ok: true, rows: [[{ $b: 'Nw==' }]] });
	} };
	const result = await jobQuery(sql, 'mysql', 'SELECT attempts FROM outbox WHERE id = ?', ["q'"]);
	assert.deepEqual(result.rows, [['7']]);
});
