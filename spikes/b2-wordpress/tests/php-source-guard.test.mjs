// node --test spikes/b2-wordpress/tests/php-source-guard.test.mjs
// A path that names a PHP file without ending in ".php" is refused before the PHP request handler, which would
// send the file's source. The spellings are the ones measured serving wp-runtime.php on local wrangler dev.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { phpSourcePath } from '../php-source-guard.mjs';

const pathnameOf = (spelled) => new URL('https://site.example' + spelled).pathname; // as the Worker reads it

test('each spelling that served PHP source is caught, and names the file', () => {
	for (const spelled of [
		'/wp-runtime.php/',
		'/wp-runtime.php//',
		'/wp-runtime.php%2F',
		'/wp-runtime.php%2f',
		'/wp-runtime.php/%2e',
		'/wp-runtime.php%2F%2E',
		'/wp-runtime.php/%00',
		'/wp-runtime.php%00',
		'/wp-runtime.php%00/',
		'/wp-runtime.php%5C',
		'/wp-runtime.php\\',
		'/wp-runtime.php/?x=1',
		'/wp-runtime.php%252F', // decoded twice on the way: measured served
		'/wp-runtime.php%25252F',
		'/wp-runtime.php%255C',
		'/wp-runtime.php/%2500',
		'/x/..%2Fwp-runtime.php%2F',
		'/wp-runtime.php.',
		'/wp-runtime.php%20',
		'/wp-runtime.PHP',
		'/wp-runtime.PHP/',
	]) {
		assert.equal(String(phpSourcePath(pathnameOf(spelled))).toLowerCase(), '/wp-runtime.php', spelled);
	}
	assert.equal(phpSourcePath(pathnameOf('/wp-config.php/')), '/wp-config.php');
	assert.equal(phpSourcePath(pathnameOf('/wp-admin/install.php/')), '/wp-admin/install.php');
	assert.equal(phpSourcePath(pathnameOf('/wp-content/mu-plugins/edge-cache.php%2F')), '/wp-content/mu-plugins/edge-cache.php');
});

test('a path the handler runs, or that names no PHP file, is not touched', () => {
	for (const spelled of [
		'/',
		'/wp-login.php',
		'/wp-admin/admin-ajax.php?action=heartbeat',
		'/wp-admin/',
		'/index.php/2026/11/hello-world/', // PATH_INFO permalinks
		'/wp-login.php/x',
		'/wp-json/wp/v2/posts',
		'/license.txt',
		'/wp-includes/js/jquery/jquery.min.js',
		'/shop/a-product-named-php/',
		'/blog/what-is.php-anyway/',
		'/x/..%2Fwp-login.php',
		'/%E0%A4%A', // not decodable
		'/x%252F..%252Fwp-login.php',
		'/sale-50%25-off/',
	]) {
		assert.equal(phpSourcePath(pathnameOf(spelled)), null, spelled);
	}
});

test('a path that never stops decoding is refused', () => {
	assert.notEqual(phpSourcePath('/a' + '%25'.repeat(1) + '25'.repeat(12) + '2F'), null);
});

test('index.js refuses such a path before the one call that hands a request to PHP', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	assert.match(src, /import \{ phpSourcePath \} from '\.\/php-source-guard\.mjs';/);
	const guard = src.indexOf("if (phpSourcePath(url.pathname)) return new Response('Not Found', { status: 404");
	const calls = [...src.matchAll(/handler\.request\(/g)].map((m) => m.index);
	assert.equal(calls.length, 1, 'one call hands a web request to PHP; a second one needs its own guard');
	assert.ok(guard > 0 && guard < calls[0], 'the guard is before that call');
	// Nothing between the guard and the call may return a response built from the path another way.
	assert.equal(src.slice(guard, calls[0]).includes('handler.'), false);
});
