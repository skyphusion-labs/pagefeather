// node --test runtime/tests/token-headers.test.mjs (#1650, TM-PC1202, TM-WS1208-ERNST; needs `npm ci` in runtime/)
// The three operator token headers never reach PHP, valid token or not, under every spelling PHP derives the same key
// from; the Worker-set marker is the only thing a PHP test fixture trusts, and a client cannot send it. What a plugin
// sees is read from REAL php-wasm (the pinned @php-wasm/web-8-3 binary behind PHPRequestHandler), not from a model of it.
import { engineModuleSrc, engineSrc } from './engine-src.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { sealTokenHeaders, TOKEN_HEADERS, MARKER } from '../token-headers.mjs';
import { stripOperatorHeaders, OPERATOR_PHP_HEADERS } from '../operator-headers.mjs';
import { phpHeaderKey as phpKey } from '../php-header-key.mjs';

const ROOT = new URL('../', import.meta.url);
import { php, handler, dump, spellings } from './php-wasm-dump.mjs';
const asPhpGets = (pairs) => { const h = {}; new Headers(pairs).forEach((v, k) => (h[k] = v)); return h; };
// The pipeline as index.js runs it before handler.request.
const pipeline = (pairs, spikeOk) => sealTokenHeaders(stripOperatorHeaders(asPhpGets(pairs), spikeOk), spikeOk);
const SECRETS = { 'x-spike-token': 'S3CRET-SPIKE', 'x-admin-password': 'S3CRET-ADMIN', 'x-snapshot-token': 'S3CRET-SNAP' };
// PHP keeps some header-name characters as they are in the key (measured: '~' stays) and maps others to '_'. A header
// counts as present when ANY key PHP registered reads as the stripped name once every character outside A-Z0-9 is '_'.
const norm = (k) => k.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const present = (d, name) => Object.keys(d).filter((k) => norm(k) === phpKey(name));
// One request per stripped name carries every spelling at once (php-wasm leaks a file descriptor per request, so a
// request per spelling exhausts it); the dump then lists every key PHP registered for them.
const allSpellings = (n, value) => Object.fromEntries(spellings(n).map((sp) => [sp, value]));
test('the key function: real php-wasm registers every spelling under a key phpHeaderKey matches, and mapped ones under it exactly', async () => {
	for (const name of [...TOKEN_HEADERS, ...OPERATOR_PHP_HEADERS, MARKER]) {
		const d = await dump(allSpellings(name, 'v'));
		assert.ok(present(d, name).length >= 3, name + ' spellings reach PHP under: ' + JSON.stringify(Object.keys(d)));
		assert.equal(d[phpKey(name)], 'v', 'PHP registers - _ and . as _ in ' + name);
	}
});
test('control: with no strip, a real-PHP dump HAS the three token headers (the old behaviour)', async () => {
	const d = await dump(asPhpGets(Object.entries(SECRETS)));
	for (const n of TOKEN_HEADERS) assert.equal(d[phpKey(n)], SECRETS[n], n + ' reaches PHP when nothing strips it');
});
for (const spikeOk of [false, true]) {
	test('sealed, spikeOk=' + spikeOk + ': a real-PHP dump has none of the three, and other headers stay', async () => {
		const d = await dump(pipeline([...Object.entries(SECRETS), ['accept', 'text/html']], spikeOk));
		for (const n of TOKEN_HEADERS) assert.equal(d[phpKey(n)], undefined, n + ' reached PHP');
		assert.ok(!JSON.stringify(d).includes('S3CRET'), 'a token VALUE reached PHP under another key');
		assert.equal(d.HTTP_ACCEPT, 'text/html');
	});
	test('sealed, spikeOk=' + spikeOk + ': every spelling of every stripped name is gone in real PHP; the control row shows it was there', async () => {
		for (const n of [...TOKEN_HEADERS, MARKER]) {
			assert.ok(present(await dump(allSpellings(n, 'client')), n).length >= 3, 'control row cannot see the spellings of ' + n);
			const d = await dump(sealTokenHeaders({ ...allSpellings(n, 'client'), keep: 'y' }, spikeOk));
			if (n === MARKER && spikeOk) assert.deepEqual(present(d, n).map((k) => d[k]), ['1'], 'the marker is the Worker value, not a client one');
			else assert.deepEqual(present(d, n), [], n + ' reached PHP under ' + JSON.stringify(present(d, n)));
			assert.equal(d.HTTP_KEEP, 'y');
		}
		for (const n of OPERATOR_PHP_HEADERS) {
			const d = await dump(stripOperatorHeaders({ ...allSpellings(n, 'client'), keep: 'y' }, false));
			assert.deepEqual(present(d, n), [], n + ' reached PHP under ' + JSON.stringify(present(d, n)));
		}
	});
}
test('the marker is set only when the Worker verified the token, and a client-sent marker never survives', async () => {
	assert.equal((await dump(pipeline([[MARKER, '1']], false)))[phpKey(MARKER)], undefined, 'client marker, no token');
	assert.equal((await dump(pipeline([['x-spike-token', 'wrong'], [MARKER, '1']], false)))[phpKey(MARKER)], undefined, 'client marker beside a wrong token');
	assert.equal((await dump(pipeline([], true)))[phpKey(MARKER)], '1', 'valid token: the Worker sets it');
	assert.equal((await dump(pipeline([[MARKER, 'evil']], true)))[phpKey(MARKER)], '1', 'valid token: the Worker value wins');
});
test('index.js: one call, after the copy and the operator strip, before the only handler.request; nothing earlier strips the token', () => {
	const src = engineSrc();
	const request = engineModuleSrc('php-request');
	const copy = request.indexOf('req.headers.forEach((v, k) => (headers[k] = v));');
	const op = request.indexOf('stripOperatorHeaders(headers, spikeOk);');
	const seal = request.indexOf('sealTokenHeaders(headers, spikeOk);');
	const run = request.indexOf('await handler.request({ url: handoffUrl(');
	assert.ok(copy > 0 && op > copy && seal > op && run > seal, 'order');
	assert.equal(src.split('sealTokenHeaders(').length - 1, 1, 'one call');
	assert.ok(request.includes("import { sealTokenHeaders } from '../token-headers.mjs';"));
	assert.equal([...src.matchAll(/handler\.request\(/g)].length, 1, 'one handler.request');
	assert.ok(!/delete headers\[['"]x-(spike|snapshot)-token/.test(src), 'no hand-written strip');
	assert.equal([...src.matchAll(/tokensEqual\(req\.headers\.get\('x-spike-token'\)/g)].length >= 2, true, 'the hops that recompute spikeOk still read the token');
});
test('one key function: neither module keeps its own copy', () => {
	for (const f of ['operator-headers.mjs', 'token-headers.mjs']) {
		const src = readFileSync(new URL(f, ROOT), 'utf8');
		assert.ok(src.includes("from './php-header-key.mjs'"), f);
		assert.ok(!/toUpperCase\(\)\.replace/.test(src), f + ' derives a key itself');
	}
});

// Each fixture that used to read the token in PHP: gated on the marker alone. Run in real php-wasm, with every value
// its body branches on, so a gate that opens is seen as output or an error and a shut gate as an empty 200.
const FIXTURES = [
	'sql-refused/mu-plugins/pf836-refused-read.php', 'mail-truth/mu-plugins/pf1135-mail.php', 'like-cap/mu-plugins/pf805-get-users.php',
	'stale-lock/mu-plugins/pf1060-hang.php', 'r2-orphan/mu-plugins/pf1039-app-password.php', 'request-mail/mu-plugins/pf1633-mail.php',
];
const STUBS = '<?php function add_filter() {} function add_action($h, $f) { if ($h === "init") { $f(...array_fill(0, (new ReflectionFunction($f))->getNumberOfRequiredParameters(), null)); } } include "/www/fixture.php";';
for (const rel of FIXTURES) {
	test('fixture ' + rel + ': no longer reads the token; opens only on the Worker marker', async () => {
		const src = readFileSync(new URL('tests/fixtures/' + rel, ROOT), 'utf8');
		assert.ok(!/SPIKE_TOKEN|ADMIN_PASSWORD/.test(src.replace(/spike token/gi, '')), 'still names the token');
		assert.ok(src.includes('HTTP_X_PF_OPERATOR_VERIFIED'));
		const get = src.match(/isset\( \$_GET\['(\w+)'\] \)/)[1];
		const vals = new Set([...src.matchAll(/[\x27"]([\w-]+)[\x27"] [!=]==? \$_GET\[/g)].map((m) => m[1]));
		vals.add('x'); vals.add('refused'); // a fixture that takes any value, or a shape name held in a variable
		php.writeFile('/www/fixture.php', src);
		php.writeFile('/www/gate.php', STUBS);
		const call = async (headers, v) => { const r = await handler.request({ url: '/gate.php?' + get + '=' + encodeURIComponent(v), headers }); return r; };
		const silent = (r) => r.httpStatusCode === 200 && r.text === '';
		const anyOpens = async (headers) => { for (const v of vals) if (!silent(await call(headers, v))) return true; return false; };
		// the control: this harness can see an open gate
		assert.ok(await anyOpens(pipeline([], true)), 'the gate never opens with the marker (the harness cannot see the body run)');
		for (const [why, pairs, env] of [
			['no headers', [], false],
			['client-sent marker', [[MARKER, '1']], false],
			['client marker, dotted spelling', [['x.pf.operator.verified', '1']], false],
			['a token the Worker did not verify', [['x-spike-token', 'S3CRET-SPIKE']], false],
			['a non-empty token header with no SPIKE_TOKEN in PHP', [['x-spike-token', 'x']], false],
		]) assert.ok(!(await anyOpens(pipeline(pairs, env))), why + ': the gate opened');
	});
}
