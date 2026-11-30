// node --test spikes/b2-wordpress/tests/php-source-guard.test.mjs
// A path that names a PHP file without ending in ".php" is refused before the PHP request handler, which would
// send the file's source. The spellings are the ones measured serving wp-runtime.php on local wrangler dev.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { phpSourcePath, strictIsFile } from '../php-source-guard.mjs';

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
	assert.match(src, /import \{ phpSourcePath, strictIsFile \} from '\.\/php-source-guard\.mjs';/);
	const guard = src.indexOf("if (phpSourcePath(url.pathname)) return new Response('Not Found', { status: 404");
	const calls = [...src.matchAll(/handler\.request\(/g)].map((m) => m.index);
	assert.equal(calls.length, 1, 'one call hands a web request to PHP; a second one needs its own guard');
	assert.ok(guard > 0 && guard < calls[0], 'the guard is before that call');
	// Nothing between the guard and the call may return a response built from the path another way.
	assert.equal(src.slice(guard, calls[0]).includes('handler.'), false);
});

// A stand-in for the PHP file system: like the real one it finds a file under forgiving spellings (a slash after
// the name, a doubled slash, a NUL and what follows), and gives the file's own name back.
function fakeFs(files) {
	const own = (path) => {
		const nul = path.indexOf('\0');
		const p = '/' + (nul < 0 ? path : path.slice(0, nul)).split('/').filter((s) => s !== '' && s !== '.').join('/');
		return files.includes(p) ? p : null;
	};
	return {
		isFile: (path) => own(path) !== null,
		FS: {
			lookupPath: (path) => { if (own(path) === null) throw new Error('ENOENT'); return { node: own(path) }; },
			getPath: (node) => node,
		},
	};
}

test('strictIsFile: a path is a file only under the file\'s own name', () => {
	const f = fakeFs(['/wordpress/wp-runtime.php', '/wordpress/license.txt', '/wordpress/old.PHP']);
	const strict = strictIsFile(f.FS, f.isFile);
	// The control: the plain isFile says yes to each forgiving spelling, which is the weakness.
	for (const p of ['/wordpress/wp-runtime.php/', '/wordpress//wp-runtime.php', '/wordpress/wp-runtime.php\0x', '/wordpress/wp-runtime.php/.']) {
		assert.equal(f.isFile(p), true, 'control ' + JSON.stringify(p));
		assert.equal(strict(p), false, JSON.stringify(p));
	}
	assert.equal(strict('/wordpress/wp-runtime.php'), true); // the handler runs it
	assert.equal(strict('/wordpress/license.txt'), true); // a real static file is still served
	assert.equal(strict('/wordpress/license.txt/'), false);
	assert.equal(strict('/wordpress/old.PHP'), false); // would be sent, not run
	assert.equal(strict('/wordpress/none.php'), false);
});

test('strictIsFile: a lookup that throws is not a file', () => {
	const strict = strictIsFile({ lookupPath: () => { throw new Error('EIO'); }, getPath: () => '' }, () => true);
	assert.equal(strict('/wordpress/x'), false);
});

test('index.js puts strictIsFile on the runtime before the handler is made', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const wrap = src.indexOf('php.isFile = strictIsFile(php[__private__dont__use].FS, php.isFile.bind(php));');
	const made = [...src.matchAll(/new PHPRequestHandler\(/g)].map((m) => m.index);
	assert.equal(made.length, 1, 'one handler is made; a second one needs its own wrap');
	assert.ok(wrap > 0 && wrap < made[0] && made[0] - wrap < 200, 'the wrap is right before it');
});
