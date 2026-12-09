// node --test runtime/tests/operator-switch-php.test.mjs (#1650 hardening; needs `npm ci` in runtime/)
// An operator switch sent WITHOUT the spike token changes nothing in PHP, in every spelling of its name, read from real
// php-wasm. And the render that can become a stored guest copy runs through the same strip, so a switch cannot shape it.
import { engineSrc } from './engine-src.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stripOperatorHeaders, OPERATOR_PHP_HEADERS } from '../operator-headers.mjs';
import { sealTokenHeaders } from '../token-headers.mjs';
import { phpHeaderKey } from '../php-header-key.mjs';
import { storeRequestSide } from '../page-copy.mjs';
import { php, handler, dump, spellings } from './php-wasm-dump.mjs';

const ROOT = new URL('../', import.meta.url);
const norm = (k) => k.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const present = (d, name) => Object.keys(d).filter((k) => norm(k) === phpHeaderKey(name));
const asPhpGets = (pairs) => { const h = {}; new Headers(pairs).forEach((v, k) => (h[k] = v)); return h; };
// index.js, as it runs before handler.request, for a request with no valid spike token.
const noToken = (pairs) => sealTokenHeaders(stripOperatorHeaders(asPhpGets(pairs), false), false);

// One request carries every spelling at once: php-wasm leaks a file descriptor per request.
const all = (n, value) => Object.fromEntries(spellings(n).map((sp) => [sp, value]));
test('control: unstripped, every operator switch is in $_SERVER under its spellings (the instrument can see it)', async () => {
	for (const n of OPERATOR_PHP_HEADERS) assert.ok(present(await dump(all(n, '1')), n).length >= 3, n);
});
test('without the token, no operator switch is in $_SERVER, in every spelling (real php-wasm)', async () => {
	for (const n of OPERATOR_PHP_HEADERS) {
		const d = await dump(noToken([...Object.entries(all(n, '1')), ['accept', 'text/html']]));
		assert.deepEqual(present(d, n), [], n + ' reached PHP under ' + JSON.stringify(present(d, n)));
		assert.equal(d.HTTP_ACCEPT, 'text/html');
	}
});

// mem-trace.php (x-mem-trace + x-mem-off: plugin=<slug>) installs an active_plugins filter that switches a plugin off.
const MEM_TRACE = readFileSync(new URL('php/mem-trace.php', ROOT), 'utf8');
php.writeFile('/www/mem-trace-src.php', MEM_TRACE);
php.writeFile('/www/mt.php', '<?php $GLOBALS["pf_filters"] = array(); function add_action() {} function add_filter($h) { $GLOBALS["pf_filters"][] = $h; } include "/www/mem-trace-src.php"; echo json_encode($GLOBALS["pf_filters"]);');
const filters = async (headers) => (await handler.request({ url: '/mt.php', headers })).text;
test('control: with the switches, mem-trace.php installs the active_plugins filter (real php-wasm)', async () => {
	assert.ok((await filters({ 'x-mem-trace': '1', 'x-mem-off': 'plugin=hello' })).includes('option_active_plugins'));
});
test('without the token, x-mem-trace plus x-mem-off: plugin=<slug> in every spelling installs no active_plugins filter', async () => {
	const h = noToken([...Object.entries(all('x-mem-trace', '1')), ...Object.entries(all('x-mem-off', 'plugin=hello'))]);
	assert.equal(await filters(h), '[]');
});

// The render that can become a stored guest copy: the page-cache route (a guest GET forwarded to the Pages entrypoint)
// and the gateway render both end in handleInner, whose one handler.request runs after the same strip.
test('a guest GET that can become a stored copy still has every operator switch stripped before PHP', async () => {
	const url = new URL('https://site.test/sample-page/');
	for (const n of OPERATOR_PHP_HEADERS) {
		const headers = new Headers();
		for (const sp of spellings(n)) headers.set(sp, '1');
		const req = new Request(url, { headers });
		assert.ok(storeRequestSide(req, url, {}), 'a request carrying a switch can still be stored');
		const d = await dump(noToken([...req.headers.entries()]));
		assert.deepEqual(present(d, n), [], n + ' shaped the render under ' + JSON.stringify(present(d, n)));
	}
});
test('index.js: every render reaches PHP only through handleInner, after the strip', () => {
	const src = engineSrc();
	const start = src.indexOf('async function handleInner(');
	const end = src.indexOf('\n}\n', start);
	const body = src.slice(start, end);
	assert.ok(start > 0 && end > start);
	const reqs = [...src.matchAll(/handler\.request\(/g)].map((m) => m.index);
	assert.deepEqual(reqs.map((i) => i > start && i < end), [true], 'the one handler.request is inside handleInner');
	const op = body.indexOf('stripOperatorHeaders(headers, spikeOk);');
	const seal = body.indexOf('sealTokenHeaders(headers, spikeOk);');
	const run = body.indexOf('handler.request(');
	assert.ok(op > 0 && seal > op && run > seal, 'the strip runs before handler.request');
	const callers = [...src.matchAll(/handleInner\(/g)].length;
	assert.equal(callers, 2, 'the definition and the one call, in handle()');
	assert.ok(/async function handle\(req, env, url, spikeOk, maxBody, ctx\) \{\n\treturn withBootRefusal\(\(\) => handleInner\(/.test(src), 'handle() is the one caller');
});
