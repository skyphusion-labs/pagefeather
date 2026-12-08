// node --test runtime/tests/token-headers.test.mjs (#1650, TM-PC1202, TM-WS1208-ERNST)
// The three operator token headers never reach PHP, valid token or not, under every spelling PHP maps to the same key;
// the Worker-set marker is the only thing a PHP test fixture trusts, and a client cannot send it. The dump is read by
// a real php process: its $_SERVER is built from the headers by php-wasm's rule ('HTTP_' + upper-cased name, '-' to '_').
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { sealTokenHeaders, TOKEN_HEADERS, MARKER } from '../token-headers.mjs';
import { stripOperatorHeaders } from '../operator-headers.mjs';

const phpKey = (name) => 'HTTP_' + name.toUpperCase().replace(/-/g, '_');
const asPhpGets = (pairs) => { const h = {}; new Headers(pairs).forEach((v, k) => (h[k] = v)); return h; };
const ROOT = new URL('../', import.meta.url);
function phpRun(headers, code, extraEnv = {}) {
	const env = { PATH: process.env.PATH, ...extraEnv };
	for (const [k, v] of Object.entries(headers)) env[phpKey(k)] = v;
	const r = spawnSync('php', ['-d', 'variables_order=EGPCS', '-r', code], { env, encoding: 'utf8' });
	assert.ok(!r.error, 'php must be installed: ' + (r.error && r.error.message));
	return r;
}
// What a plugin sees: every HTTP_* key in $_SERVER.
const dump = (headers) => JSON.parse(phpRun(headers, 'echo json_encode(array_filter($_SERVER, fn($k) => strpos($k, "HTTP_") === 0, ARRAY_FILTER_USE_KEY));').stdout);
// The pipeline as index.js runs it before handler.request.
const pipeline = (pairs, spikeOk) => sealTokenHeaders(stripOperatorHeaders(asPhpGets(pairs), spikeOk), spikeOk);
const SECRETS = { 'x-spike-token': 'S3CRET-SPIKE', 'x-admin-password': 'S3CRET-ADMIN', 'x-snapshot-token': 'S3CRET-SNAP' };

test('control: with no strip, a plugin-visible dump HAS the three token headers (the old code)', () => {
	const d = dump(asPhpGets([...Object.entries(SECRETS), ['accept', 'text/html']]));
	for (const n of TOKEN_HEADERS) assert.equal(d[phpKey(n)], SECRETS[n], n + ' reaches PHP when nothing strips it');
});
for (const spikeOk of [false, true]) {
	test('new code, spikeOk=' + spikeOk + ': a plugin-visible dump has none of the three, and other headers stay', () => {
		const d = dump(pipeline([...Object.entries(SECRETS), ['accept', 'text/html']], spikeOk));
		for (const n of TOKEN_HEADERS) assert.equal(d[phpKey(n)], undefined, n + ' reached PHP');
		assert.ok(!JSON.stringify(d).includes('S3CRET'), 'a token VALUE reached PHP under another key');
		assert.equal(d.HTTP_ACCEPT, 'text/html');
	});
	test('every spelling PHP maps to the same key is removed, spikeOk=' + spikeOk, () => {
		for (const n of [...TOKEN_HEADERS, MARKER]) {
			for (const sp of [n, n.replace(/-/g, '_'), n.replace('-', '_'), n.toUpperCase(), n.toUpperCase().replace(/-/g, '_')]) {
				const h = sealTokenHeaders({ [sp]: 'client', keep: 'y' }, spikeOk);
				const left = Object.keys(h).filter((k) => phpKey(k) === phpKey(n));
				assert.deepEqual(left, n === MARKER && spikeOk ? [MARKER] : [], n + ' spelled ' + sp);
				if (n === MARKER && spikeOk) assert.equal(h[MARKER], '1', 'the marker is the Worker value, not the client one');
				assert.equal(h.keep, 'y');
			}
		}
	});
}
test('the marker is set only when the Worker verified the token, and a client-sent marker never survives', () => {
	assert.equal(dump(pipeline([[MARKER, '1']], false))[phpKey(MARKER)], undefined, 'client marker, no token');
	assert.equal(dump(pipeline([[MARKER.replace(/-/g, '_'), '1']], false))[phpKey(MARKER)], undefined, 'client marker, underscore spelling');
	assert.equal(dump(pipeline([['x-spike-token', 'wrong'], [MARKER, '1']], false))[phpKey(MARKER)], undefined, 'client marker beside a wrong token');
	assert.equal(dump(pipeline([], true))[phpKey(MARKER)], '1', 'valid token: the Worker sets it');
	assert.equal(dump(pipeline([[MARKER, 'evil']], true))[phpKey(MARKER)], '1', 'valid token: the Worker value wins');
});
test('index.js: one call, after the copy and the operator strip, before the only handler.request; nothing earlier strips the token', () => {
	const src = readFileSync(new URL('index.js', ROOT), 'utf8');
	const copy = src.indexOf('req.headers.forEach((v, k) => (headers[k] = v));');
	const op = src.indexOf('stripOperatorHeaders(headers, spikeOk);');
	const seal = src.indexOf('sealTokenHeaders(headers, spikeOk);');
	const run = src.indexOf('await handler.request({ url: url.pathname + url.search');
	assert.ok(copy > 0 && op > copy && seal > op && run > seal, 'order');
	assert.equal(src.split("sealTokenHeaders(").length - 1, 1, "one call");
	assert.ok(src.includes("import { sealTokenHeaders } from './token-headers.mjs';"));
	assert.equal([...src.matchAll(/handler\.request\(/g)].length, 1, 'one handler.request');
	assert.ok(!/delete headers\[['"]x-(spike|snapshot)-token/.test(src), 'no hand-written strip');
});
test('the spike token still reaches the Worker hops that recompute spikeOk (no strip at an earlier hop)', () => {
	const src = readFileSync(new URL('index.js', ROOT), 'utf8');
	assert.equal([...src.matchAll(/tokensEqual\(req\.headers\.get\('x-spike-token'\)/g)].length >= 2, true);
	assert.ok(!src.includes("req.headers.delete('x-spike-token')"));
});

// Each fixture that used to read the token in PHP: gated on the marker alone.
const FIXTURES = [
	'sql-refused/mu-plugins/pf836-refused-read.php', 'mail-truth/mu-plugins/pf1135-mail.php', 'like-cap/mu-plugins/pf805-get-users.php',
	'stale-lock/mu-plugins/pf1060-hang.php', 'r2-orphan/mu-plugins/pf1039-app-password.php', 'request-mail/mu-plugins/pf1633-mail.php',
];
const HARNESS = (file, get) => `function add_filter() {} function add_action($h, $f) { if ( $h === "init" ) { $f( ...array_fill( 0, ( new ReflectionFunction( $f ) )->getNumberOfRequiredParameters(), null ) ); } } $_GET['${get}'] = 'x'; include ${JSON.stringify(file)};`;
for (const rel of FIXTURES) {
	test('fixture ' + rel + ': no longer reads the token; opens only on the Worker marker', () => {
		const file = new URL('tests/fixtures/' + rel, ROOT).pathname;
		const src = readFileSync(file, 'utf8');
		assert.ok(!/SPIKE_TOKEN|ADMIN_PASSWORD/.test(src.replace(/spike token/gi, '')), 'still names the token');
		assert.ok(src.includes('HTTP_X_PF_OPERATOR_VERIFIED'));
		const get = src.match(/isset\( \$_GET\['(\w+)'\] \)/)[1];
		const run = (pairs, spikeOk, env) => { const h = pipeline(pairs, spikeOk); return phpRun(h, HARNESS(file, get), env); };
		const shut = (r, why) => assert.ok(r.status === 0 && r.stdout === '', why + ': gate opened ' + r.stdout.slice(0, 120) + r.stderr.slice(0, 120));
		shut(run([], false), 'no headers');
		shut(run([[MARKER, '1']], false), 'client-sent marker');
		shut(run([['x-spike-token', 'S3CRET-SPIKE']], false), 'a token the Worker did not verify');
		shut(run([['x-spike-token', 'x']], false, { SPIKE_TOKEN: '' }), 'a non-empty header with no SPIKE_TOKEN in PHP');
		const vals = new Set([...src.matchAll(/['"]([\w-]+)['"] [!=]==? \$_GET\[/g)].map((m) => m[1]));
		vals.add("x"); vals.add("refused"); // a fixture that takes any value, or a shape name held in a variable
		const opened = [...vals].some((v) => { const h = pipeline([], true); const r = phpRun(h, HARNESS(file, get).replace("= 'x'", "= " + JSON.stringify(v))); return r.status !== 0 || r.stdout !== ""; });
		assert.ok(opened, "the gate never opens with the marker (the body ran nothing)");
	});
}
