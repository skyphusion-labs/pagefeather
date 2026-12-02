// #1631 (RV-1622 N1): the front rollback branch caught a 500 with x-write-loss none or unknown that carried x-sql-refused (a refused
// write, #1579, or read, #836) and rewrote it as "Nothing was saved. You can try again", dropping x-sql-refused. The object has
// proved the refusal, and the same request will be refused again: the answer must pass through unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { refusedReadResponse, writeLossResponse, rolledBackResponse, frontProbesAnswer } from '../write-loss.mjs';

const H = (o) => new Headers(o);
// The condition as it stood before #1631 (index.js, the object-answered branch), kept here to PROVE the fault fires.
const oldCondition = (status, h) => status === 500 && !!h.get('x-write-loss') && h.get('x-write-loss') !== 'rolled-back';

test('#1631 fault fires: the old condition WOULD rewrite a refused write (x-write-loss none) and a refused write that wrote (unknown)', () => {
	for (const wrote of [false, true]) {
		const obj = refusedReadResponse('syntax', false, wrote);
		assert.equal(obj.status, 500);
		assert.equal(oldCondition(obj.status, H(obj.headers)), true, 'old condition catches it, wrote=' + wrote);
	}
});
test('#1631 a refused answer (x-sql-refused) is not probed or rewritten, with or without a write', () => {
	for (const wrote of [false, true]) {
		const obj = refusedReadResponse('syntax', false, wrote);
		assert.equal(frontProbesAnswer(obj.status, H(obj.headers)), false);
	}
});
test('#1631 the rewrite it replaces would have told the client to retry and dropped x-sql-refused', () => {
	const rb = rolledBackResponse(false, 'internal', 0);
	assert.equal(rb.headers['x-sql-refused'], undefined, 'the rewrite has no x-sql-refused');
	assert.match(rb.body, /try again/i);
});
test('#1631 a write-loss answer the object left open is still probed (the #352 path is unchanged)', () => {
	for (const kind of ['memory', 'storage', 'internal']) {
		const obj = writeLossResponse(kind === 'internal' ? 'unknown' : 2, false, kind);
		assert.equal(frontProbesAnswer(obj.status, H(obj.headers)), true, kind);
	}
	assert.equal(frontProbesAnswer(500, H({ 'x-write-loss': 'unknown' })), true);
	assert.equal(frontProbesAnswer(500, H({ 'x-write-loss': 'rolled-back' })), false);
	assert.equal(frontProbesAnswer(503, H({ 'x-write-loss': 'unknown' })), false);
	assert.equal(frontProbesAnswer(500, H({})), false);
});
test('#1631 index.js gates the front probe with frontProbesAnswer', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	assert.match(src, /if \(pfReq && frontProbesAnswer\(r\.status, r\.headers\)\) \{/);
});
