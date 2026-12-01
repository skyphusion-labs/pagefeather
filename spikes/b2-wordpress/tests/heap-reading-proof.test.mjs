// node --test spikes/b2-wordpress/tests/heap-reading-proof.test.mjs (hb1202, #1591, the heap instrument).
// THE PROOF: it boots the real engine the loader step built (needs npm ci and ./prepare.sh in spikes/b2-wordpress,
// vendor/php_8_3.*), has PHP allocate a KNOWN size, reads the heap through the bridge while that allocation is held,
// and checks the in-use bytes moved by that size and fell back when it was freed. memory_get_usage reads 0 here, so
// the allocation size, not PHP's own counter, is the reference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHeapReader } from '../heap-reading.mjs';

const MIB = 1048576;
const B2 = join(dirname(fileURLToPath(import.meta.url)), '..');

const require = createRequire(join(B2, 'package.json'));
globalThis.require ??= require;
const { loadPHPRuntime, PHP, __private__dont__use } = require('@php-wasm/universal');
const dir = mkdtempSync(join(tmpdir(), 'heap547-'));
writeFileSync(join(dir, 'loader.mjs'), readFileSync(join(B2, 'vendor/php_8_3.js')));
const wasm = new WebAssembly.Module(readFileSync(join(B2, 'vendor/php_8_3.wasm')));
const loader = await import(join(dir, 'loader.mjs'));
const id = await loadPHPRuntime(loader, {
	ENV: { USE_ZEND_ALLOC: '0' },
	instantiateWasm(imports, done) { const inst = new WebAssembly.Instance(wasm, imports); done(inst, wasm); return inst.exports; },
});
const php = new PHP(id);
const M = php[__private__dont__use];
const reader = createHeapReader();
const reads = {};
php.onMessage((raw) => {
	const m = JSON.parse(raw);
	if (m.heap) { const r = reader.read(M.HEAPU8); reads[m.heap] = r; return JSON.stringify({ ok: r.ok }); }
	return '{}';
});
const probe = (label) => `post_message_to_js(json_encode(array('heap' => '${label}')));`;
async function run(body) {
	const r = await php.run({ code: '<?php ' + body });
	assert.equal(r.errors, '', 'PHP errors: ' + r.errors);
}
const delta = (a, b) => (reads[b].inUseBytes - reads[a].inUseBytes) / MIB;

test('proof: memory_get_usage reads 0 here, so it cannot be the reference', async () => {
	await run('echo 1;');
	const r = await php.run({ code: '<?php echo memory_get_usage(true);' });
	assert.equal(r.text, '0');
});

for (const n of [1, 8, 32, 64]) {
	test(`proof: PHP holds ${n} MiB, the reader sees ${n} MiB more in use, and it is gone when freed`, async () => {
		await run(`${probe('a' + n)} $s = str_repeat('x', ${n} * 1048576); $s[0] = 'y'; ${probe('b' + n)} unset($s); ${probe('c' + n)}`);
		assert.ok(reads['a' + n].ok && reads['b' + n].ok && reads['c' + n].ok);
		// The held string is one chunk of n MiB plus a 32 byte zend_string header and malloc's 8 byte chunk header.
		assert.ok(Math.abs(delta("a" + n, "b" + n) - n) < 0.01, `held: ${delta('a' + n, 'b' + n)} MiB`);
		assert.ok(Math.abs(delta('b' + n, 'c' + n) + n) < 0.01, `freed: ${delta('b' + n, 'c' + n)} MiB`);
		assert.ok(reads['b' + n].big.some((c) => Math.abs(c - n * MIB) < 256), 'the n MiB block is named in the big list');
	});
}

test('proof: 100000 small strings are many small chunks, counted in the small buckets', async () => {
	await run(`${probe('s0')} $a = array(); for ($i = 0; $i < 100000; $i++) { $a[] = str_repeat('z', 100 + ($i % 7)); } ${probe('s1')} unset($a); ${probe('s2')}`);
	const d = delta('s0', 's1');
	// 100000 strings of 100 to 106 bytes: 32 byte header and a 8 byte chunk header each, 16 aligned (about 144 bytes), plus the array (16 bytes a slot, power of two).
	assert.ok(d > 12 && d < 18, `small strings: ${d} MiB`);
	assert.ok(reads.s1.chunks.inUse - reads.s0.chunks.inUse >= 100000, 'chunk count rose by at least the string count');
	assert.ok(Math.abs(delta('s1', 's2') + d) < 0.5, 'freed');
});

test('proof: a failing reader would be seen: the delta is NOT n for a wrong n', async () => {
	await run(`${probe('w0')} $s = str_repeat('x', 8 * 1048576); $s[0] = 'y'; ${probe('w1')} unset($s);`);
	assert.ok(Math.abs(delta('w0', 'w1') - 16) > 1, 'the reading tells 8 from 16');
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
