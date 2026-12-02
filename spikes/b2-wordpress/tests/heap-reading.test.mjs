// node --test spikes/b2-wordpress/tests/heap-reading.test.mjs (hb1202, #1591, the heap instrument).
// Needs nothing: a dlmalloc-shaped memory built here, and the refusals. The proof on the real engine is
// heap-reading-proof.test.mjs (it needs the engine prepare.sh builds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHeapReader, heapMiB } from '../heap-reading.mjs';

const MIB = 1048576;
const B2 = join(dirname(fileURLToPath(import.meta.url)), '..');

// A memory shaped like dlmalloc's: the state struct in static data, chunks from `least` to `top`.
function fakeHeap({ chunks, topsize = 4096, least = 65536, state = 4096, len = 4 * MIB }) {
	const buf = new ArrayBuffer(len);
	const u32 = new Uint32Array(buf);
	let p = least;
	for (const [size, inuse] of chunks) { u32[(p >> 2) + 1] = size | 1 | (inuse ? 2 : 0); p += size; }
	const top = p;
	u32[(top >> 2) + 1] = topsize | 1;
	const i = state >> 2;
	u32[i + 3] = topsize; u32[i + 4] = least; u32[i + 6] = top;
	return { H: new Uint8Array(buf), top };
}

test('reads in-use, free, top and slack of a dlmalloc-shaped memory, and the big chunks', () => {
	const { H } = fakeHeap({ chunks: [[48, true], [1024, true], [96, false], [2 * MIB, true], [64, true]] });
	const r = createHeapReader().read(H);
	assert.equal(r.ok, true);
	assert.equal(r.imageBytes, 65536);
	assert.equal(r.inUseBytes, 48 + 1024 + 2 * MIB + 64);
	assert.equal(r.freeBytes, 96);
	assert.equal(r.topBytes, 4096);
	assert.equal(r.slackBytes, 4 * MIB - (65536 + 48 + 1024 + 96 + 2 * MIB + 64 + 4096));
	assert.deepEqual(r.big, [2 * MIB]);
	assert.equal(r.chunks.inUse, 4);
	assert.equal(heapMiB(r).inUse, 2);
});

test('the walk must end exactly on the top chunk: a broken chunk is refused, never guessed', () => {
	const { H, top } = fakeHeap({ chunks: [[48, true], [1024, true]] });
	const u32 = new Uint32Array(H.buffer);
	u32[(65536 >> 2) + 1] = 40 | 3; // 40 does not reach the next chunk: the walk lands off the top
	const r = createHeapReader().read(H);
	assert.equal(r.ok, false);
	assert.match(r.reason, /no dlmalloc state/);
	assert.ok(top > 0);
});

test('zero memory and a misaligned view are refused with a reason', () => {
	assert.equal(createHeapReader().read(new Uint8Array(1 * MIB)).ok, false);
	assert.equal(createHeapReader().read(new Uint8Array(new ArrayBuffer(1 * MIB + 8), 1, 1 * MIB)).ok, false);
});

test('a reader remembers where the state is: the second read does not scan, and a moved state is found again', () => {
	const a = fakeHeap({ chunks: [[48, true]] });
	const rd = createHeapReader();
	assert.equal(rd.read(a.H).scanned, true);
	assert.equal(rd.read(a.H).scanned, false);
	const b = fakeHeap({ chunks: [[48, true]], state: 8192 });
	assert.equal(rd.read(b.H).scanned, true);
});

test('the heap read is read only: the memory is bytewise equal after a read', () => {
	const { H } = fakeHeap({ chunks: [[48, true], [96, false]] });
	const before = Buffer.from(H).toString('hex');
	createHeapReader().read(H);
	assert.equal(Buffer.from(H).toString('hex'), before);
});
