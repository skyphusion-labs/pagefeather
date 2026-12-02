// node --test spikes/b2-wordpress/tests/ast-cache-gate.test.mjs (hb1202, #1603).
// The AST cache of the SQL driver (php/patch-ast-cache.py) holds no ASTs on the admin and REST paths, and keeps them on the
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
const patch = readFileSync(join(B2, 'php/patch-ast-cache.py'), 'utf8');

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
		${uri === null ? '' : "parse_str( (string) parse_url( $_SERVER['REQUEST_URI'], PHP_URL_QUERY ), $_GET ); $_REQUEST = $_GET;"}
		${extra}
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
	["a POST body rest_route, a REST batch, skips", "$_REQUEST['rest_route'] = '/wc/v3/products/batch'; $_POST['rest_route'] = '/wc/v3/products/batch';", 'skip'],
	["a POST body rest_route to the Store API keeps the cache", "$_REQUEST['rest_route'] = '/wc/store/v1/checkout'; $_POST['rest_route'] = '/wc/store/v1/checkout';", 'cache'],
	['REST_REQUEST defined (WordPress resolved a REST request some other way) skips', "define('REST_REQUEST', true);", 'skip'],
	['a rest_route array value (a probe) skips, never an error', "$_REQUEST['rest_route'] = array('x');", 'skip'],
	['a query rest_route with no body is the same, skips', "$_REQUEST['rest_route'] = '/wp/v2/posts';", 'skip'],
];
for (const [why, extra, want] of BODY) test(why, async () => assert.equal(await skips('/', false, extra), want));

test('the parse block asks the guard, and BOOTSTRAP_AST_CACHE=off still wins', () => {
	assert.ok(patch.includes("$ast_off = ( defined( 'BOOTSTRAP_AST_CACHE' ) && 'off' === BOOTSTRAP_AST_CACHE ) || self::ast_cache_skip();"));
});
test.after(() => rmSync(dir, { recursive: true, force: true }));
