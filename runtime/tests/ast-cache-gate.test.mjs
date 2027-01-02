// node --test runtime/tests/ast-cache-gate.test.mjs (hb1202, #1603).
// The AST cache of the SQL driver (php/driver-patches/00010-ast-cache.py) holds no ASTs on the admin and REST paths, and keeps them on the
// storefront and the Store API. The guard method is taken from the patch text and run on the real engine, one runtime per
// case (WP_ADMIN is a constant), against the request URIs that matter. Needs npm ci and ./prepare.sh, as heap-reading-proof does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const B2 = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(B2, 'package.json'));
globalThis.require ??= require;
const { loadPHPRuntime, PHP } = require('@php-wasm/universal');
const dir = mkdtempSync(join(tmpdir(), 'astgate-'));
writeFileSync(join(dir, 'loader.mjs'), readFileSync(join(B2, 'vendor/php_8_3.js')));
const wasm = new WebAssembly.Module(readFileSync(join(B2, 'vendor/php_8_3.wasm')));
const loader = await import(join(dir, 'loader.mjs'));
const patch = readFileSync(join(B2, 'php/driver-patches/00010-ast-cache.py'), 'utf8');

// the PHP text of the guard, from the python string literals of the patch
function guardSource() {
	const a = patch.indexOf('"\\tpublic static function ast_cache_skip()'), b = patch.indexOf('")', a);
	assert.ok(a > 0 && b > a, 'the guard is in the patch');
	const lines = [...patch.slice(a, b + 1).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse('"' + m[1] + '"'));
	return lines.join('');
}
async function skips(uri, wpAdmin, extra = '') {
	const id = await loadPHPRuntime(loader, { ENV: { USE_ZEND_ALLOC: '0' }, instantiateWasm(imports, done) { const inst = new WebAssembly.Instance(wasm, imports); done(inst, wasm); return inst.exports; } });
	const php = new PHP(id);
	const r = await php.run({ code: `<?php
		class WP_MySQL_On_SQLite { ${guardSource()} }
		${wpAdmin ? "define('WP_ADMIN', true);" : ''}
		${uri === null ? '' : `$_SERVER['REQUEST_URI'] = ${JSON.stringify(uri)};`}
		${uri === null ? '' : "parse_str( (string) parse_url( $_SERVER['REQUEST_URI'], PHP_URL_QUERY ), $_GET );"}
		${extra}
		$_REQUEST = array_merge( $_COOKIE, $_GET, $_POST ); // as this engine builds it: cookies included
		echo WP_MySQL_On_SQLite::ast_cache_skip() ? 'skip' : 'cache';` });
	assert.equal(r.errors, '', 'PHP errors: ' + r.errors);
	return r.text;
}
const CASES = [
	['/', false, 'cache', 'the storefront keeps the cache'],
	['/shop/?s=x', false, 'cache', 'a search page keeps it'],
	['/?wc-ajax=checkout', false, 'cache', 'a classic checkout keeps it'],
	['/?rest_route=/wc/store/v1/checkout', false, 'cache', 'the Store API checkout (rest_route) keeps it'],
	['/wp-json/wc/store/v1/cart', false, 'cache', 'the Store API (wp-json) keeps it'],
	['/wp-admin/admin.php?page=wc-admin', false, 'skip', 'the dashboard skips'],
	['/wp-admin/admin-ajax.php', false, 'skip', 'admin-ajax skips'],
	['/?rest_route=/wc/v3/products/batch', false, 'skip', 'a REST batch create skips'],
	['/wp-json/wp/v2/posts', false, 'skip', 'a wp-json route skips'],
	['/', true, 'skip', 'WP_ADMIN alone skips'],
	[null, false, 'cache', 'no REQUEST_URI (cli, cron) keeps it'],
];
for (const [uri, adm, want, why] of CASES) test(`${why}: ${uri} -> ${want}`, async () => assert.equal(await skips(uri, adm), want));
// WordPress takes rest_route from the query string AND the POST body (the #1596 class), and defines REST_REQUEST once it knows
const BODY = [
	["a POST body rest_route, a REST batch, skips", "$_POST['rest_route'] = '/wc/v3/products/batch';", 'skip'],
	["a POST body rest_route to the Store API keeps the cache", "$_POST['rest_route'] = '/wc/store/v1/checkout';", 'cache'],
	['REST_REQUEST defined (WordPress resolved a REST request some other way) skips', "define('REST_REQUEST', true);", 'skip'],
	['a rest_route array value (a probe) skips, never an error', "$_POST['rest_route'] = array('x');", 'skip'],
	['a query rest_route with no body is the same, skips', "$_GET['rest_route'] = '/wp/v2/posts';", 'skip'],
	['a COOKIE named rest_route does not make a page REST (it lands in $_REQUEST on this engine): keeps the cache', "$_COOKIE['rest_route'] = '/wc/v3/products/batch';", 'cache'],
];
for (const [why, extra, want] of BODY) test(why, async () => assert.equal(await skips('/', false, extra), want));

test('the parse block asks the guard, and BOOTSTRAP_AST_CACHE=off still wins', () => {
	assert.ok(patch.includes("$ast_off = ( defined( 'BOOTSTRAP_AST_CACHE' ) && 'off' === BOOTSTRAP_AST_CACHE ) || self::ast_cache_skip();"));
});

// RV-1604 (4): the PATCHED parse block is run. A synthetic driver holds exactly the two anchors the patch rewrites; the real patch
// script is applied to it; the result runs on the real engine. A mutant patch (store always) is the control.
import { execFileSync } from 'node:child_process';
const PYX = `import sys, json
src = open(sys.argv[1]).read()
ns = {}
exec(src[src.index('o1 = '):src.index('if s.count(o1)')], ns)
exec(src[src.index('o2 = '):src.index('if s.count(o2)')], ns)
print(json.dumps({'o1': ns['o1'], 'o2': ns['o2']}))`;
const lit = JSON.parse(execFileSync('python3', ['-I', '-c', PYX, join(B2, 'php/driver-patches/00010-ast-cache.py')]).toString());
function engineFile(tag, patchText) {
	const eng = join(dir, `engine-${tag}.php`), pp = join(dir, `patch-${tag}.py`);
	writeFileSync(eng, `<?php
class WP_MySQL_On_SQLite {
${lit.o1}	public $mysql_version = '8.0';
	public function get_active_sql_mode_names() { return array( 'STRICT' ); }
	public function new_driver_exception( $m ) { return new Exception( $m ); }
	public function create_parser( $q ) { return new FakeParser( $q ); }
	public function run( $query ) {
${lit.o2}
		return $ast;
	}
}
class FakeParser { private $q; private $n = 0; function __construct( $q ) { $this->q = $q; } function next_query() { return 0 === $this->n++; } function get_query_ast() { return array( 'q' => $this->q ); } }
`);
	writeFileSync(pp, patchText);
	execFileSync('python3', ['-I', pp, eng]);
	return readFileSync(eng, 'utf8');
}
async function held(engine, { uri, extra = '', prime = false }) {
	const id = await loadPHPRuntime(loader, { ENV: { USE_ZEND_ALLOC: '0' }, instantiateWasm(imports, done) { const inst = new WebAssembly.Instance(wasm, imports); done(inst, wasm); return inst.exports; } });
	const php = new PHP(id);
	await php.writeFile('/tmp/engine.php', engine);
	const r = await php.run({ code: `<?php
		$_SERVER['REQUEST_URI'] = ${JSON.stringify(prime ? '/' : uri)}; parse_str( (string) parse_url( $_SERVER['REQUEST_URI'], PHP_URL_QUERY ), $_GET );
		${extra}
		require '/tmp/engine.php';
		$d = new WP_MySQL_On_SQLite();
		${prime ? `
			$d->run( "SELECT 'a' FROM t" );
			if ( 1 !== count( WP_MySQL_On_SQLite::$ast_cache ) ) {
				throw new Exception( 'The storefront did not populate the AST cache' );
			}
			WP_MySQL_On_SQLite::$ast_cache_hits = WP_MySQL_On_SQLite::$ast_cache_misses = 0;
			$_SERVER['REQUEST_URI'] = ${JSON.stringify(uri)};
		` : ''}
		$d->run( "SELECT 'a' FROM t" ); $d->run( "SELECT 'a' FROM t" ); $d->run( "INSERT INTO t VALUES (1)" );
		echo json_encode( array( WP_MySQL_On_SQLite::$ast_cache_hits, WP_MySQL_On_SQLite::$ast_cache_misses, count( WP_MySQL_On_SQLite::$ast_cache ) ) );` });
	assert.equal(r.errors, '', 'PHP errors: ' + r.errors);
	return JSON.parse(r.text);
}
const real = engineFile('real', patch);
test('patched parse block: the storefront stores and hits (1 hit, 2 misses, 2 held)', async () => assert.deepEqual(await held(real, { uri: '/' }), [1, 2, 2]));
test('patched parse block: the Store API stores and hits', async () => assert.deepEqual(await held(real, { uri: '/wp-json/wc/store/v1/cart' }), [1, 2, 2]));
test('patched parse block: the admin stores nothing and hits nothing (0 hits, 3 misses, 0 held)', async () => assert.deepEqual(await held(real, { uri: '/wp-admin/admin.php?page=wc-admin' }), [0, 3, 0]));
test('patched parse block: a REST batch by query string stores nothing', async () => assert.deepEqual(await held(real, { uri: '/?rest_route=/wc/v3/products/batch' }), [0, 3, 0]));
test('patched parse block: a REST batch by POST body stores nothing', async () => assert.deepEqual(await held(real, { uri: '/', extra: "$_POST['rest_route'] = '/wc/v3/products/batch';" }), [0, 3, 0]));
test('patched parse block: BOOTSTRAP_AST_CACHE=off stores nothing even on the storefront', async () => assert.deepEqual(await held(real, { uri: '/', extra: "define('BOOTSTRAP_AST_CACHE', 'off');" }), [0, 3, 0]));
test('control: a patch that stores always (the guard dropped from the parse block) IS caught on the admin path', async () => {
	const mutant = engineFile('mutant', patch.replace(' || self::ast_cache_skip();', ';'));
	assert.notDeepEqual(await held(mutant, { uri: '/wp-admin/admin.php?page=wc-admin' }), [0, 3, 0], 'the search could not see a store-always patch');
});
const primedAdmin = { uri: '/wp-admin/admin.php?page=wc-admin', prime: true };
test('patched parse block: the admin ignores an AST already held in the cache', async () => {
	assert.deepEqual(await held(real, primedAdmin), [0, 3, 1]);
});
test('control: dropping the lookup guard lets the admin read the seeded AST', async () => {
	const lookup = '! $ast_off && isset( self::$ast_cache[ $ast_key ] )';
	assert.ok(patch.includes(lookup), 'the mutation must match the lookup');
	const mutant = engineFile('read-always', patch.replace(lookup, 'isset( self::$ast_cache[ $ast_key ] )'));
	assert.deepEqual(await held(mutant, primedAdmin), [2, 1, 1]);
});
test.after(() => rmSync(dir, { recursive: true, force: true }));
