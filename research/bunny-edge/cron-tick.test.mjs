import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWithCronClaim } from './cron-claim.mjs';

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
