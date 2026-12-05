// #1545 / #1478: the grants check (GET /_sqlimport?grants=1) is the ONLY /_sqlimport variant exempt from the 409.
// Behavioural: calls the real sqlImportRefusal on the real kind a env (HYPERDRIVE, no PHP_IN_DO), the legacy env
// (PHP_IN_DO=on), and an object env. Replaces a grep of the old literal guard line in index.js.
import assert from 'node:assert/strict';
import { sqlImportRefusal } from '../../../spikes/b2-wordpress/sqlimport-route.mjs';

const u = (q) => new URL('https://site.example/_sqlimport' + q);
const kindA = { HYPERDRIVE: {} };
const legacy = { PHP_IN_DO: 'on' };
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ok   ' + name); };
const refused = (env, q, method) => sqlImportRefusal(env, u(q), method)?.status === 409;

ok('grants=1 GET is not refused on a real kind a env', () => {
	assert.equal(sqlImportRefusal(kindA, u('?grants=1'), 'GET'), null);
});
ok('grants=1 GET is not refused on the legacy env', () => {
	assert.equal(sqlImportRefusal(legacy, u('?grants=1'), 'GET'), null);
});
ok('every other variant is refused on the legacy env', () => {
	for (const [q, m] of [['', 'GET'], ['?info=1', 'GET'], ['?grants=0', 'GET'], ['?grants=1', 'POST'], ['?grants=1', 'PUT'], ['?replace=1', 'POST'], ['?replace=1&grants=1', 'POST'], ['', 'POST']]) {
		assert.ok(refused(legacy, q, m), `${m} ${q || '(none)'} must be 409`);
	}
});
ok('replace=1 is refused on a real kind a env, any method (grants=1 does not exempt it)', () => {
	for (const m of ['GET', 'POST', 'PUT']) {
		assert.ok(refused(kindA, '?replace=1', m), `${m} replace=1`);
		assert.ok(refused(kindA, '?replace=1&grants=1', m), `${m} replace=1&grants=1`);
	}
});
ok('an append load (no replace) is not refused by the route on kind a', () => {
	assert.equal(sqlImportRefusal(kindA, u(''), 'POST'), null);
});
console.log(`sqlimport-grants-exempt-test: all ok (${n})`);
