// #1617: the front Worker relabelled every object-answered write-loss that was not storage as x-isolate-reset: memory, so an
// internal-kind loss (run ended, frame-close, request killed) was counted with the real memory resets. The kind is now carried through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeLossResponse, rolledBackResponse, lossKindOf } from '../write-loss.mjs';

const H = (o) => new Headers(o);
// What the object answers (writeLossResponse is the object's own builder), turned into the front's rolled-back answer.
const front = (kind) => {
	const obj = writeLossResponse(kind === 'internal' ? 'unknown' : 2, false, kind);
	return rolledBackResponse(false, lossKindOf(H(obj.headers)), 3).headers;
};

test('#1617 an internal-kind object answer stays internal: no x-isolate-reset on the front answer', () => {
	const h = front('internal');
	assert.equal(h['x-platform-error'], 'internal');
	assert.equal(h['x-isolate-reset'], undefined);
	assert.equal(h['x-write-loss'], 'rolled-back');
});
test('#1617 a memory reset stays memory, a storage reset stays storage', () => {
	assert.equal(front('memory')['x-isolate-reset'], 'memory');
	assert.equal(front('storage')['x-isolate-reset'], 'storage');
	assert.equal(front('memory')['x-platform-error'], undefined);
});
test('#1617 lossKindOf: an unmarked answer is internal, never a false memory', () => {
	assert.equal(lossKindOf(H({})), 'internal');
	assert.equal(lossKindOf(H({ 'x-isolate-reset': 'weird' })), 'internal');
	assert.equal(lossKindOf(H({ 'x-isolate-reset': 'memory' })), 'memory');
	assert.equal(lossKindOf(H({ 'x-isolate-reset': 'storage' })), 'storage');
	assert.equal(lossKindOf(H({ 'x-platform-error': 'internal' })), 'internal');
});
test('#1617 index.js hands the object answer headers to lossKindOf at the object-answered rollback', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	assert.match(src, /rolledBackResponse\(wantsJson\(url\.pathname, url\.search, req\.headers\.get\('accept'\)\), lossKindOf\(r\.headers\), fr\.undone\)/);
	assert.ok(!/r\.headers\.get\('x-isolate-reset'\) === 'storage' \? 'storage' : 'memory'/.test(src), 'the memory-by-default ternary is gone');
});
