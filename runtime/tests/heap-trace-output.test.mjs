// node --test runtime/tests/heap-trace-output.test.mjs (hb1202, #1591, TM-HB1202 finding 13).
// Runs php/mem-trace.php on the real engine (needs npm ci and ./prepare.sh, as heap-reading-proof.test.mjs does), with canaries
// planted where a leak would come from: an autoloaded option value, an object cache value, a constant (the salts), the spike
// token and another request header. The heap output is numbers and code names only: no canary may appear in anything the
// mu-plugin sends to the Worker, and without x-mem-trace: heap it never asks the Worker for the heap.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHeapReader, heapMiB } from '../heap-reading.mjs';

const B2 = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(B2, 'package.json'));
globalThis.require ??= require;
const { loadPHPRuntime, PHP, __private__dont__use } = require('@php-wasm/universal');
const dir = mkdtempSync(join(tmpdir(), 'heaptrace-'));
writeFileSync(join(dir, 'loader.mjs'), readFileSync(join(B2, 'vendor/php_8_3.js')));
const wasm = new WebAssembly.Module(readFileSync(join(B2, 'vendor/php_8_3.wasm')));
const loader = await import(join(dir, 'loader.mjs'));
const CANARIES = ['CANARY_OPTION_VALUE_9f3c', 'CANARY_CACHE_VALUE_71aa', 'CANARY_SALT_VALUE_c0de', 'CANARY_SPIKE_TOKEN_55b1', 'CANARY_HEADER_VALUE_e2e2'];

async function trace(headerValue, o = {}) {
	const id = await loadPHPRuntime(loader, {
		ENV: { USE_ZEND_ALLOC: '0' },
		instantiateWasm(imports, done) { const inst = new WebAssembly.Instance(wasm, imports); done(inst, wasm); return inst.exports; },
	});
	const php = new PHP(id);
	const M = php[__private__dont__use];
	const reader = createHeapReader();
	const seen = { heapRead: 0, traces: [], all: [] };
	php.onMessage((raw) => {
		seen.all.push(raw);
		const m = JSON.parse(raw);
		if (m.heapRead) { seen.heapRead++; return JSON.stringify(heapMiB(reader.read(M.HEAPU8))); }
		if (m.probeMem) return JSON.stringify({ wasm: M.HEAPU8.length / 1048576 });
		if (m.memTrace) seen.traces.push(m.memTrace);
		return '1';
	});
	await php.writeFile('/tmp/mem-trace.php', o.src ?? readFileSync(join(B2, 'php/mem-trace.php')));
	const r = await php.run({ code: `<?php
		$_SERVER['HTTP_X_MEM_TRACE'] = ${JSON.stringify(headerValue)};
		$_SERVER['HTTP_X_SPIKE_TOKEN'] = 'CANARY_SPIKE_TOKEN_55b1';
		$_SERVER['HTTP_X_OTHER'] = 'CANARY_HEADER_VALUE_e2e2';
		define('AUTH_SALT', 'CANARY_SALT_VALUE_c0de');
		${o.prelude ?? 'function add_action() {} function add_filter() {}'}
		function wp_load_alloptions() { return array('siteurl' => 'http://x', 'secretish' => 'CANARY_OPTION_VALUE_9f3c'); }
		class JS_Object_Cache { private $cache = array('g' => array('k' => 'CANARY_CACHE_VALUE_71aa')); }
		$GLOBALS['wp_object_cache'] = new JS_Object_Cache();
		require '/tmp/mem-trace.php';
		${o.after ?? ''}
		echo 'done';` });
	assert.equal(r.errors, '', 'PHP errors: ' + r.errors);
	return seen;
}

test('heap mode: the trace carries the heap numbers and none of the canaries, in any message sent', async () => {
	const s = await trace('heap');
	assert.ok(s.heapRead >= 2, 'the heap was read at the marks and at the end');
	assert.equal(s.traces.length, 1);
	const t = s.traces[0];
	assert.ok(Array.isArray(t.h) && t.h.length >= 2 && t.h.every((m) => typeof m[0] === 'string' && m.slice(1).every((x) => typeof x === 'number')), 'h: [name, numbers]');
	assert.ok(t.heap && t.heap.end && t.heap.end.ok === true && t.heap.copies && 'alloptions' in t.heap.copies, 'end reading and the copy costs');
	assert.ok(typeof t.heap.copies.alloptions === 'number' && t.heap.copies.alloptions > 0, 'the alloptions copy cost is a number');
	assert.ok(typeof t.heap.copies.object_cache_l1 === 'number', 'the object cache copy cost is a number');
	const all = s.all.join('\n');
	for (const c of CANARIES) assert.ok(!all.includes(c), 'leaked ' + c);
	// control: the canaries ARE reachable from the code, so the search could have found one
	assert.ok(['alloptions', 'object_cache_l1'].every((k) => t.heap.copies[k] > 0));
});

async function traceObjectCopy(src) {
	const s = await trace('heap', { src, after: `
		class WakeupCounter {
			public static $count = 0;
			public function __wakeup() { ++self::$count; }
		}
		$cache = new ReflectionProperty( $GLOBALS['wp_object_cache'], 'cache' );
		$cache->setValue( $GLOBALS['wp_object_cache'], array( 'g' => array( 'k' => new WakeupCounter() ) ) );
		register_shutdown_function( function () {
			post_message_to_js( json_encode( array( 'wakeupCount' => WakeupCounter::$count ) ) );
		} );` });
	assert.equal(typeof s.traces[0].heap.copies.object_cache_l1, 'number', 'the trace made a cache copy');
	const counts = s.all.map((raw) => JSON.parse(raw)).filter((m) => 'wakeupCount' in m);
	assert.equal(counts.length, 1, 'the callback ran after the trace');
	return counts[0].wakeupCount;
}
test('the trace can copy a cached object without calling its wakeup method', async () => {
	assert.equal(await traceObjectCopy(), 0);
});
test('control: allowing classes in the trace copy calls the wakeup method', async () => {
	const src = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8');
	const guarded = "unserialize( serialize( $value ), array( 'allowed_classes' => false ) )";
	assert.ok(src.includes(guarded), 'the mutation must match the trace copy');
	assert.equal(await traceObjectCopy(src.replace(guarded, 'unserialize( serialize( $value ) )')), 1);
});

test('without heap in x-mem-trace the Worker is never asked for the heap, and the trace has no heap fields', async () => {
	for (const v of ['1', 'hooks', '']) {
		const s = await trace(v);
		if (v === '') { assert.equal(s.traces.length, 0, 'an empty header is no trace'); continue; }
		assert.equal(s.heapRead, 0, `value ${v}`);
		assert.equal(s.traces.length, 1);
		assert.ok(!('h' in s.traces[0]) && !('heap' in s.traces[0]));
		for (const c of CANARIES) assert.ok(!s.all.join('\n').includes(c), 'leaked ' + c);
	}
});

// RV-1597 (1): the /_heap PHP probe is EXECUTED here, on the real engine, with a canary salt and key planted where a leak would
// read them. A probe that returns constant('AUTH_KEY') or wp_salt() fails this test; the control runs a mutated probe and
// must see the canary, so the search is known able to find one.
async function runProbe(code) {
	const id = await loadPHPRuntime(loader, {
		ENV: { USE_ZEND_ALLOC: '0' },
		instantiateWasm(imports, done) { const inst = new WebAssembly.Instance(wasm, imports); done(inst, wasm); return inst.exports; },
	});
	const php = new PHP(id);
	await php.writeFile('/tmp/probe.php', code);
	const r = await php.run({ code: `<?php
		define('AUTH_KEY', 'CANARY_SALT_VALUE_c0de'); define('SECURE_AUTH_SALT', 'CANARY_SALT_VALUE_c0de');
		function wp_salt( $s = 'auth' ) { return 'CANARY_SALT_VALUE_c0de'; }
		$_SERVER['HTTP_X_SPIKE_TOKEN'] = 'CANARY_SPIKE_TOKEN_55b1';
		putenv('CANARY_ENV=CANARY_HEADER_VALUE_e2e2');
		$GLOBALS['canary_option'] = 'CANARY_OPTION_VALUE_9f3c';
		require '/tmp/probe.php';` });
	return { out: r.text, errors: r.errors };
}
function probeSource() {
	const src = engineSrc();
	const a = src.indexOf('const HEAP_PHP_PROBE = `') + 'const HEAP_PHP_PROBE = `'.length, b = src.indexOf('`;', a);
	return new Function('return `' + src.slice(a, b) + '`')();
}
test('the /_heap PHP probe, executed with canaries, outputs numbers and code names and none of them', async () => {
	const r = await runProbe(probeSource());
	assert.equal(r.errors, '', 'PHP errors: ' + r.errors);
	const o = JSON.parse(r.out);
	assert.ok(Array.isArray(o.extensions) && o.extensions.length > 5, 'it ran and named extensions');
	for (const c of CANARIES) assert.ok(!r.out.includes(c), 'leaked ' + c);
});
test('control: a probe mutated to return constant(AUTH_KEY) or wp_salt() IS caught by the same search', async () => {
	for (const leak of ["echo constant('AUTH_KEY');", "echo wp_salt('auth');", "echo $_SERVER['HTTP_X_SPIKE_TOKEN'];", "echo getenv('CANARY_ENV');", "echo $GLOBALS['canary_option'];"]) {
		const r = await runProbe(probeSource() + '\n' + leak);
		assert.ok(CANARIES.some((c) => r.out.includes(c)), 'the search missed: ' + leak);
	}
});

// RV-1604 (1): the AST cache walk at shutdown (heap mode) is RUN with a driver class holding a planted canary statement as a key.
// It reports counts and the key's first word only. The control runs a mutant that sends the whole statement as the key.
const AST_CLASS = `class WP_MySQL_On_SQLite {
	public static $ast_cache_hits = 3; public static $ast_cache_misses = 4; public static $ast_cache_cap = 512;
	public static $ast_cache = array( "STRICT\\x1e8.0\\x1eSELECT 'CANARY_STMT_LITERAL_aa11' FROM wp_options" => 1, "STRICT\\x1e8.0\\x1eINSERT INTO t VALUES ('CANARY_STMT_LITERAL_aa11')" => 1 );
}`;
const WALK = '$verbs[ $w ] = isset( $verbs[ $w ] ) ? $verbs[ $w ] + 1 : 1;';
test('the AST cache walk sends counts and the first word of each key, never a statement', async () => {
	const src = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8');
	assert.ok(src.includes(WALK), 'the walk is where the test expects it');
	const s = await trace('heap', { prelude: 'function add_action() {} function add_filter() {} ' + AST_CLASS });
	const t = s.traces[0];
	assert.deepEqual(t.heap.ast, [3, 4, 2, 512]);
	assert.deepEqual(t.heap.ast_verbs, { select: 1, insert: 1 });
	assert.ok(!s.all.join('\n').includes('CANARY_STMT_LITERAL_aa11'), 'a statement leaked');
});
test('control: a walk that sends the whole statement as the key IS caught by the same search', async () => {
	const src = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8').replace(WALK, '$verbs[ $q ] = 1;');
	const s = await trace('heap', { src, prelude: 'function add_action() {} function add_filter() {} ' + AST_CLASS });
	assert.ok(s.all.join('\n').includes('CANARY_STMT_LITERAL_aa11'), 'the search missed the leak');
});

// RV-1604 (2): the per-hook callbacks (heap mode) are RUN through a real add_filter and apply_filters. A mark name is the hook
// name and a count; the hook argument is returned untouched and never reaches a mark.
const FILTERS = `$GLOBALS['wp_f'] = array();
function add_filter( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['wp_f'][ $h ][ $p ][] = $cb; ksort( $GLOBALS['wp_f'][ $h ] ); }
function add_action( $h, $cb, $p = 10, $n = 1 ) { add_filter( $h, $cb, $p, $n ); }
function apply_filters( $h, $v ) { if ( empty( $GLOBALS['wp_f'][ $h ] ) ) { return $v; } foreach ( $GLOBALS['wp_f'][ $h ] as $cbs ) { foreach ( $cbs as $cb ) { $v = $cb( $v, null, null, null ); } } return $v; }`;
function hookList() {
	const php = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8');
	const a = php.indexOf("foreach ( array(\n\t\t'rest_api_init'"), b = php.indexOf('as $skyphusion_mem_hook', a);
	return [...php.slice(a, b).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}
const HOOK_ARG = 'array( "x" => "CANARY_HOOK_ARG_77" )';
async function runHooks(src) {
	const hooks = hookList();
	const after = `foreach ( ${JSON.stringify(hooks)} as $h ) { for ( $i = 0; $i < 7; $i++ ) { $arg = ${HOOK_ARG}; $out = apply_filters( $h, $arg ); if ( $out !== $arg ) { echo 'CHANGED ' . $h; } } }`;
	return { hooks, s: await trace('heap', { src, prelude: FILTERS, after }) };
}
test('the 13 per-hook callbacks name the hook and a count only, and return the argument untouched', async () => {
	const { hooks, s } = await runHooks(undefined);
	assert.equal(hooks.length, 13, 'the 13 hooks are found in the source');
	const names = s.traces[0].m.map((m) => m[0]).filter((n) => n.startsWith('r:'));
	assert.deepEqual(names, hooks.flatMap((h) => [1, 2, 3, 4, 5].map((i) => `r:${h}#${i}`)), 'five marks per hook, in order, named by hook and count');
	assert.ok(!s.all.join('\n').includes('CANARY_HOOK_ARG_77'), 'a hook argument leaked');
});
test('control: a callback that puts json_encode of the hook argument in the mark name IS caught', async () => {
	const src = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8');
	const mark = "skyphusion_mem_mark( 'r:' . $skyphusion_mem_hook . '#' . $n );";
	assert.ok(src.includes(mark));
	const { s } = await runHooks(src.replace(mark, "skyphusion_mem_mark( 'r:' . json_encode( $v ) . '#' . $n );"));
	assert.ok(s.all.join('\n').includes('CANARY_HOOK_ARG_77'), 'the search missed the leak');
});

test('the PHP probe of /_heap names no value source', () => {
	const src = engineSrc();
	const a = src.indexOf('const HEAP_PHP_PROBE = `'), b = src.indexOf('`;', a);
	const probe = src.slice(a, b);
	assert.ok(probe.length > 200);
	for (const bad of ['get_defined_constants', '$GLOBALS', '$_SERVER', '$_ENV', 'phpinfo', 'getenv', 'get_defined_vars', 'ini_get_all', 'print_r', 'var_dump', 'file_get_contents', 'get_cfg_var']) assert.ok(!probe.includes(bad), bad);
});

test('the heap code in mem-trace.php names no value source either', () => {
	const php = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8');
	const a = php.indexOf('// hb1202 (#1591): what this request'), b = php.indexOf('$trace = array(', a);
	const block = php.slice(a, b);
	for (const bad of ['get_defined_constants', 'phpinfo', 'getenv', '$_SERVER', 'print_r', 'var_dump', 'get_defined_vars']) assert.ok(!block.includes(bad), bad);
	// the only $GLOBALS read is the object cache object, whose copy is measured and never sent
	assert.deepEqual([...block.matchAll(/\$GLOBALS\[\s*'([a-z_]+)'\s*\]/g)].map((m) => m[1]).filter((x, i, arr) => arr.indexOf(x) === i), ['wp_object_cache']);
});

test('the per-hook marks of a batch create (#1603) exist only in heap mode and pass the first argument through', () => {
	const php = readFileSync(join(B2, 'php/mem-trace.php'), 'utf8');
	const a = php.indexOf("if ( $GLOBALS['skyphusion_mem']['heap'] ) {\n\t$GLOBALS['skyphusion_mem']['n']"), b = php.indexOf('\n}\n', a);
	assert.ok(a > 0 && b > a, 'the block is inside the heap-mode guard');
	const block = php.slice(a, b);
	assert.ok(/return \$v;/.test(block), 'the filter returns its first argument');
	assert.ok(block.includes('$n <= 5'), 'at most five marks per hook');
	for (const bad of ['$_SERVER', 'get_defined_constants', 'getenv', 'print_r', 'var_dump', 'wp_salt', 'get_option']) assert.ok(!block.includes(bad), bad);
	const names = [...block.matchAll(/^\t\t'([a-z_]+)',$/gm)].map((x) => x[1]);
	assert.ok(names.length >= 10 && names.every((n) => /^(rest_|woocommerce_|wp_insert_post)/.test(n)), 'hook names only');
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
