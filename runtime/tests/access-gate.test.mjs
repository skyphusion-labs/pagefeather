// node --test runtime/tests/access-gate.test.mjs (#1700)
// Layer 1: a path that would run an admin script is canonical or refused. Layer 2: with the gate on, an admin
// script needs a valid Access token. With the gate off, no token is read.
import { engineSrc } from './engine-src.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ADMIN_BYPASS_PATHS, adminGate, allReads, adminGateOn, adminPathRefusal, handlerReads, handoffUrl, isCanonicalAdminPath, namesAdminScript, xmlrpcOff } from '../access-gate.mjs';
import { createCertCache } from '../wp-cli-access.mjs';
import { REFUSED, NOT_ADMIN_OR_CANONICAL, UNREADABLE, LINE_CHARS } from './access-gate-paths.mjs';

const HOST = 'https://shop.example.com';
const AUD = 'a'.repeat(32);
const TEAM = 'testteam';
const NOW = Date.parse('2026-12-08T16:00:00Z');

// ---- layer 1: the path ----

test('every non-canonical spelling of an admin script is refused with 400, before PHP', () => {
	for (const spelled of REFUSED) {
		const r = adminPathRefusal(HOST + spelled);
		assert.ok(r, 'reached PHP: ' + spelled);
		assert.equal(r.status, 400, spelled);
		assert.equal(r.headers.get('cache-control'), 'no-store', spelled);
	}
});

test('a canonical admin path, and every path that names no admin script, is not touched by the path layer', () => {
	for (const spelled of NOT_ADMIN_OR_CANONICAL) {
		assert.equal(adminPathRefusal(HOST + spelled), null, spelled);
	}
	for (const spelled of ['/wp-login.php', '/wp-admin', '/wp-admin/', '/wp-admin/edit.php', '/wp-admin/css/']) assert.equal(isCanonicalAdminPath(spelled), true, spelled);
});

test('the query string is never part of the decision', () => {
	for (const spelled of ['/wp-login.php?redirect_to=%2Fwp-admin%2F', '/wp-admin/admin-ajax.php?action=heartbeat&x=%2e%2e%2F', '/?q=/wp-admin//x']) {
		assert.equal(adminPathRefusal(HOST + spelled), null, spelled);
	}
});

test('every refused spelling is one that names an admin script, so the refusal is by script and not by shape', () => {
	for (const spelled of REFUSED) assert.equal(namesAdminScript(spelled), true, spelled);
	for (const spelled of ['/', '/shop/', '/caf%C3%A9/', '/index.php/wp-admin']) assert.equal(namesAdminScript(spelled), false, spelled);
	// a path that never stops decoding is read as admin
	assert.equal(namesAdminScript('/a%' + '25'.repeat(20) + '2F'), true);
});

// ---- layer 2: the token ----

function b64url(bytes) {
	let bin = '';
	for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const enc = new TextEncoder();

async function makeKey(kid = 'kid-1') {
	const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
	const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
	return { privateKey: pair.privateKey, pub: { kty: 'RSA', kid, alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e } };
}

async function sign(privateKey, payload, header = { alg: 'RS256', kid: 'kid-1', typ: 'JWT' }) {
	const h = b64url(enc.encode(JSON.stringify(header)));
	const p = b64url(enc.encode(JSON.stringify(payload)));
	const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc.encode(h + '.' + p)));
	return h + '.' + p + '.' + b64url(sig);
}

const claims = (extra = {}) => ({ aud: [AUD], email: 'operator@example.com', exp: Math.floor(NOW / 1000) + 600, iss: 'https://' + TEAM + '.cloudflareaccess.com', ...extra });
const ENV = { ACCESS_AUD: AUD, ACCESS_TEAM: TEAM };

function req(path, { jwt, cookie, method = 'GET' } = {}) {
	const headers = {};
	if (jwt) headers['Cf-Access-Jwt-Assertion'] = jwt;
	if (cookie) headers.cookie = cookie;
	return new Request(HOST + path, { method, headers });
}

let K;
let other;
test.before(async () => {
	K = await makeKey();
	other = await makeKey('kid-1'); // the same kid, another key: a bad signature
});

const deps = (extra = {}) => ({ keys: [K.pub], now: () => NOW, ...extra });

test('a valid token, in the header or in the cookie, opens an admin script', async () => {
	const jwt = await sign(K.privateKey, claims());
	assert.equal(await adminGate(req('/wp-admin/index.php', { jwt }), ENV, deps()), null);
	assert.equal(await adminGate(req('/wp-login.php', { cookie: 'a=b; CF_Authorization=' + jwt + '; c=d' }), ENV, deps()), null);
	assert.equal(await adminGate(req('/wp-admin/', { jwt }), ENV, deps()), null);
});

test('no token, a wrong aud, an expired token, a bad signature, alg none, and an unknown kid each get 403', async () => {
	const good = claims();
	const bad = {
		'no token': undefined,
		'wrong aud': await sign(K.privateKey, claims({ aud: ['b'.repeat(32)] })),
		'aud as a string, wrong': await sign(K.privateKey, claims({ aud: 'b'.repeat(32) })),
		expired: await sign(K.privateKey, claims({ exp: Math.floor(NOW / 1000) - 5 })),
		'no exp': await sign(K.privateKey, { ...good, exp: undefined }),
		'wrong issuer': await sign(K.privateKey, claims({ iss: 'https://evil.cloudflareaccess.com' })),
		'bad signature': await sign(other.privateKey, good),
		'alg none': b64url(enc.encode(JSON.stringify({ alg: 'none', kid: 'kid-1' }))) + '.' + b64url(enc.encode(JSON.stringify(good))) + '.',
		'alg none, signed with junk': b64url(enc.encode(JSON.stringify({ alg: 'none', kid: 'kid-1' }))) + '.' + b64url(enc.encode(JSON.stringify(good))) + '.AAAA',
		'alg HS256': await sign(K.privateKey, good, { alg: 'HS256', kid: 'kid-1' }),
		'kid not in the certs': await sign(K.privateKey, good, { alg: 'RS256', kid: 'kid-9' }),
		garbage: 'not.a.jwt',
		'one part': 'abcdefghijklmnopqrstuvwxyz',
	};
	for (const [name, jwt] of Object.entries(bad)) {
		for (const path of ['/wp-admin/index.php', '/wp-login.php', '/wp-admin/', '/wp-admin']) {
			const r = await adminGate(req(path, { jwt }), ENV, deps());
			assert.ok(r, name + ' ' + path + ' reached PHP');
			assert.equal(r.status, 403, name + ' ' + path);
		}
		if (jwt) {
			const r = await adminGate(req('/wp-login.php', { cookie: 'CF_Authorization=' + jwt }), ENV, deps());
			assert.equal(r && r.status, 403, name + ' (cookie)');
		}
	}
});

test('a tampered payload fails the signature', async () => {
	const jwt = await sign(K.privateKey, claims());
	const [h, , s] = jwt.split('.');
	const forged = h + '.' + b64url(enc.encode(JSON.stringify(claims({ email: 'someone@else.example' })))) + '.' + s;
	const r = await adminGate(req('/wp-admin/index.php', { jwt: forged }), ENV, deps());
	assert.equal(r && r.status, 403);
});

test('the certs come from the team URL, are cached, and a failed fetch refuses', async () => {
	const jwt = await sign(K.privateKey, claims());
	const urls = [];
	const cache = createCertCache();
	const fetchOk = async (u) => {
		urls.push(u);
		return { ok: true, json: async () => ({ keys: [K.pub] }), headers: new Headers({ 'cache-control': 'max-age=600' }) };
	};
	const d = { fetch: fetchOk, cache, now: () => NOW };
	assert.equal(await adminGate(req('/wp-admin/index.php', { jwt }), ENV, d), null);
	assert.equal(await adminGate(req('/wp-login.php', { jwt }), ENV, d), null);
	assert.deepEqual(urls, ['https://' + TEAM + '.cloudflareaccess.com/cdn-cgi/access/certs']);
	const failing = { fetch: async () => ({ ok: false }), cache: createCertCache(), now: () => NOW };
	assert.equal((await adminGate(req('/wp-admin/index.php', { jwt }), ENV, failing)).status, 403);
	const throwing = { fetch: async () => { throw new Error('network'); }, cache: createCertCache(), now: () => NOW };
	assert.equal((await adminGate(req('/wp-admin/index.php', { jwt }), ENV, throwing)).status, 403);
});

test('the paths access.tf leaves open need no token; everything else on the site needs none either', async () => {
	for (const path of ['/wp-admin/admin-ajax.php', '/wp-admin/admin-post.php', '/wp-admin/admin-ajax.php?action=x', '/', '/wp-json/wp/v2/posts', '/wp-cron.php', '/shop/', '/?rest_route=/wp/v2/posts']) {
		assert.equal(await adminGate(req(path), ENV, deps()), null, path);
	}
	for (const method of ['POST', 'HEAD', 'OPTIONS']) assert.equal((await adminGate(req('/wp-admin/index.php', { method }), ENV, deps())).status, 403, method);
});

test('a non-canonical spelling is refused 400 even with a valid token', async () => {
	const jwt = await sign(K.privateKey, claims());
	for (const spelled of ['/wp-login.php/x', '/wp-admin%2Fedit.php', '/WP-ADMIN/']) {
		const r = await adminGate(req(spelled, { jwt }), ENV, deps());
		assert.equal(r && r.status, 400, spelled);
	}
	// the bypass spelling with PATH_INFO is not the bypass
	assert.equal((await adminGate(req('/wp-admin/admin-ajax.php/x'), ENV, deps())).status, 400);
});

test('a gate that is on but not configured whole refuses every admin script, even with a token the team signed', async () => {
	const jwt = await sign(K.privateKey, claims());
	for (const env of [{ ACCESS_TEAM: TEAM }, { ACCESS_AUD: AUD }, { ACCESS_AUD: AUD, ACCESS_TEAM: 'Bad.Team' }, { ACCESS_AUD: 'short', ACCESS_TEAM: TEAM }]) {
		const r = await adminGate(req('/wp-admin/index.php', { jwt }), env, deps());
		assert.equal(r && r.status, 403, JSON.stringify(Object.keys(env)));
	}
});

test('with the gate off no token is read and no certs are fetched', async () => {
	let fetched = 0;
	const d = { fetch: async () => { fetched++; throw new Error('must not be called'); }, cache: createCertCache(), now: () => NOW };
	for (const env of [{}, { ACCESS_AUD: '', ACCESS_TEAM: '' }, undefined]) {
		assert.equal(adminGateOn(env), false);
		for (const path of ['/wp-admin/index.php', '/wp-login.php', '/wp-admin/', '/']) {
			assert.equal(await adminGate(req(path), env, d), null, path);
			assert.equal(await adminGate(req(path, { jwt: 'garbage.token.value' }), env, d), null, path);
		}
	}
	assert.equal(fetched, 0);
	// the path layer is not a gate: it holds with the gate off
	assert.equal((await adminGate(req('/wp-login.php/x'), {}, d)).status, 400);
});

// ---- the scope matches access.tf ----

test('the open paths and the gated paths are the ones access.tf declares', () => {
	const tf = readFileSync(new URL('../../deploy/wfp/terraform/shared/access.tf', import.meta.url), 'utf8');
	const def = /variable "admin_bypass_paths"[\s\S]*?default\s*=\s*\[([^\]]*)\]/.exec(tf);
	assert.ok(def, 'admin_bypass_paths default');
	const declared = [...def[1].matchAll(/"([^"]+)"/g)].map((m) => '/' + m[1]);
	assert.deepEqual(ADMIN_BYPASS_PATHS, declared);
	for (const dest of ['/wp-admin"', '/wp-admin/*"', '/wp-login.php"']) assert.ok(tf.includes('${var.tenant_hostname}' + dest), 'destination ' + dest);
});

// ---- path forms the handler reads differently, with the gate on ----

// A Request normalises its URL (an encoded dot segment is resolved before the Worker sees it), so a row is judged on what
// the Worker is handed: refused, or already the canonical form (or no admin script at all).
const seen = (spelled) => new URL(new Request(HOST + spelled).url).pathname;
const reachesAsCanonical = (spelled) => isCanonicalAdminPath(seen(spelled)) || !namesAdminScript(seen(spelled));

test('with the gate on, every refused spelling is 400 before any token is looked at, with a token or without', async () => {
	const jwt = await sign(K.privateKey, claims());
	let refused = 0;
	for (const spelled of REFUSED) {
		for (const j of [undefined, jwt]) {
			const r = await adminGate(req(spelled, { jwt: j }), ENV, deps({ fetch: async () => { throw new Error('no certs fetch for a refused path'); } }));
			if (r) { assert.equal(r.status === 400 || r.status === 403, true, spelled); if (j) assert.equal(r.status, 400, spelled); refused++; }
			else assert.equal(reachesAsCanonical(spelled), true, 'reached PHP in a non-canonical form: ' + spelled);
		}
	}
	assert.ok(refused > REFUSED.length, 'most rows are refused as the Worker sees them');
	// the rows of the handler read, by name: each is 400 as the Worker sees it
	for (const spelled of ['//x/wp-login.php', '//x/wp-admin/options.php', '/%5Cx/wp-login.php', '/%5C%5Cx/wp-admin/options.php', '/%5C/x/wp-login.php']) {
		assert.equal((await adminGate(req(spelled, { jwt }), ENV, deps())).status, 400, spelled);
		assert.equal((await adminGate(req(spelled), ENV, deps())).status, 400, spelled);
	}
});

test('a path the gate reads as admin is gated by the same reading the handler uses: the handler-read forms are in the decision', () => {
	for (const spelled of ['//x/wp-login.php', '/%5Cx/wp-login.php', '/%5C%5Cx/wp-admin/options.php', '/%5C/x/wp-login.php']) {
		const reads = handlerReads(spelled);
		assert.ok(reads.some((r) => r === '/wp-login.php' || r === '/wp-admin/options.php'), spelled + ' reads as ' + JSON.stringify(reads));
		assert.equal(namesAdminScript(spelled), true, spelled);
	}
	assert.deepEqual(handlerReads('/x/y.php').every((r) => r === '/x/y.php'), true);
});

test('the hand-off URL is absolute and keeps the path as the gate saw it', () => {
	for (const p of ['/', '/wp-login.php', '//x/wp-login.php', '//x/index.php', '/%5Cx/wp-login.php', '/a/b%2Fc', '/wp-admin/']) {
		const u = new URL(handoffUrl('https://shop.example.com', p, '?a=1&b=%2F'));
		assert.equal(u.pathname, p, p);
		assert.equal(u.search, '?a=1&b=%2F');
		assert.equal(u.origin, 'https://shop.example.com');
	}
	assert.equal(new URL(handoffUrl('https://shop.example.com', '/p', '')).search, '');
	// the control: the relative string index.js used to hand over is read as a host and a path
	assert.equal(handlerReads('//x/wp-login.php' + '?a=1')[0], '/wp-login.php');
	assert.equal(handlerReads(handoffUrl('https://shop.example.com', '//x/wp-login.php', '?a=1'))[0], '//x/wp-login.php');
});

test('the handler read is pinned: moving @php-wasm/universal means re-reading its URL logic against handlerReads', () => {
	const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
	assert.equal(lock.packages['node_modules/@php-wasm/universal'].version, '3.1.62');
	assert.equal(lock.packages['node_modules/@php-wasm/util'].version, '3.1.62');
});

// ---- XML-RPC off reads the path the same way ----

test('XML-RPC off refuses every spelling the handler reads as xmlrpc.php; on, none; other paths never', () => {
	const rows = ['/xmlrpc.php', '/xmlrpc.php/', '/xmlrpc.php/x', '/XMLRPC.PHP', '/Xmlrpc.php', '/xmlrpc.php.', '/xmlrpc.php%20', '/xmlrpc.php%00', '/xmlrpc%2Ephp', '/%78mlrpc.php', '/xmlrpc.php%2Fx', '/xmlrpc.php%252Fx',
		'//x/xmlrpc.php', '/%5Cx/xmlrpc.php', '/%5C%5Cx/xmlrpc.php', '/%5C/x/xmlrpc.php', '/./xmlrpc.php', '//xmlrpc.php', '/a/../xmlrpc.php', '/xmlrpc.php\\x', '/%2F%2Fx/xmlrpc.php'];
	for (const spelled of rows) {
		assert.equal(xmlrpcOff(HOST + spelled, {}), true, 'reached: ' + spelled);
		assert.equal(xmlrpcOff(HOST + spelled, { XMLRPC: 'off' }), true, spelled);
		assert.equal(xmlrpcOff(HOST + spelled, { XMLRPC: 'on' }), false, 'on: ' + spelled);
	}
	for (const spelled of ['/', '/xmlrpc-docs/', '/index.php', '/shop/xmlrpc.php-notes/', '/wp-json/wp/v2/posts', '/wp-login.php']) assert.equal(xmlrpcOff(HOST + spelled, {}), false, spelled);
});

// ---- a reading that stops short, and a tab, LF or CR ----

test('a path the handler cannot be read through to the end is refused 400, never read as naming nothing', async () => {
	for (const spelled of UNREADABLE) {
		assert.equal(handlerReads(spelled).complete, false, spelled);
		assert.equal(adminPathRefusal(HOST + spelled).status, 400, spelled);
		assert.equal((await adminGate(req(spelled), {}, deps())).status, 400, spelled + ' (gate off)');
		assert.equal(xmlrpcOff(HOST + spelled, {}), true, spelled + ' (xmlrpc off reads it the same way)');
	}
	for (const spelled of NOT_ADMIN_OR_CANONICAL) assert.equal(handlerReads(spelled).complete, true, spelled);
});

test('a tab, LF or CR in any decoding of any path is refused 400, admin or not, gate on or off', async () => {
	for (const spelled of LINE_CHARS) {
		assert.equal(adminPathRefusal(HOST + spelled).status, 400, spelled);
		assert.equal((await adminGate(req(spelled), {}, deps())).status, 400, spelled);
		assert.equal((await adminGate(req(spelled), ENV, deps())).status, 400, spelled);
	}
	assert.equal(adminPathRefusal(HOST + '/shop/?x=%09'), null, 'the query string is not part of the decision');
});

test('the gate reads the exact absolute string the hand-off builds, as well as the relative one', () => {
	// the relative reading stops short on a leading // with a tab in the host; the absolute one reads the admin name
	assert.equal(handlerReads('//%09wp-login.php').complete, false);
	const abs = handlerReads(handoffUrl('https://shop.example.com', '//%09wp-login.php', ''));
	assert.equal(abs.complete, true);
	assert.equal(abs.at(-1), '/wp-login.php');
	assert.equal(namesAdminScript('//%09wp-login.php'), true);
	assert.ok(allReads('//%09wp-login.php').includes('/wp-login.php'), 'the absolute reading is among the readings the gate judges');
	assert.equal(allReads('//%09wp-login.php').complete, false, 'and the relative one stopping short is kept too');
});

// ---- the unknown key id refetches once, capped ----

test('an unknown kid refetches the certs once, at most once a minute, then refuses', async () => {
	const K2 = await makeKey('kid-2');
	let now = NOW;
	let rotated = false;
	let fetches = 0;
	const d = {
		fetch: async () => {
			fetches++;
			return { ok: true, json: async () => ({ keys: rotated ? [K.pub, K2.pub] : [K.pub] }), headers: new Headers({ 'cache-control': 'max-age=3600' }) };
		},
		cache: createCertCache(),
		now: () => now,
	};
	const tok = async (key, kid) => sign(key.privateKey, claims({ exp: Math.floor(NOW / 1000) + 3600 }), { alg: 'RS256', kid, typ: 'JWT' });
	const ask = async (jwt) => adminGate(req('/wp-admin/index.php', { jwt }), ENV, d);
	assert.equal(await ask(await tok(K, 'kid-1')), null);
	assert.equal(fetches, 1);
	rotated = true;
	now = NOW + 30 * 1000;
	assert.equal((await ask(await tok(K2, 'kid-2'))).status, 403, 'inside the cap: no refetch, refused');
	assert.equal(fetches, 1);
	now = NOW + 61 * 1000;
	assert.equal(await ask(await tok(K2, 'kid-2')), null, 'after the cap: one refetch finds the new key');
	assert.equal(fetches, 2);
	now = NOW + 62 * 1000;
	for (let i = 0; i < 5; i++) assert.equal((await ask(await tok(K, 'kid-' + (10 + i)))).status, 403);
	assert.equal(fetches, 2, 'made-up key ids do not make fetches inside the cap');
	now = NOW + 130 * 1000;
	assert.equal((await ask(await tok(K, 'kid-99'))).status, 403, 'a kid the refetch does not hold is refused');
	assert.equal(fetches, 3);
	// the certs fetch fails on the refetch: refused, no throw
	d.fetch = async () => { fetches++; throw new Error('network'); };
	now = NOW + 300 * 1000;
	assert.equal((await ask(await tok(K, 'kid-98'))).status, 403);
});

// ---- the bypass is the exact path ----

test('only the two exact paths are open: a path that merely starts like one is gated', async () => {
	for (const path of ['/wp-admin/admin-x.php', '/wp-admin/admin-ajax.php.bak', '/wp-admin/admin-post.phpx', '/wp-admin/admin-ajax.phpx', '/wp-admin/admin.php', '/wp-admin/admin-ajax']) {
		const r = await adminGate(req(path), ENV, deps());
		assert.equal(r && r.status, 403, path);
	}
});

// ---- index.js: the lines that refuse, run as written ----
// The gate and the PHP choke point live in index.js, which a test cannot import (it needs the engine and the Workers
// runtime). The statements between the markers are taken from the file as it is and run here, so a refusal that stops
// returning is seen: the request would reach PHP.

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function between(begin, end) {
	const src = engineSrc();
	const a = src.indexOf(begin);
	const b = src.indexOf(end);
	assert.ok(a > 0 && b > a, 'markers ' + begin);
	assert.equal(src.split(begin).length, 2, 'one ' + begin);
	return src.slice(a + begin.length, b);
}

test('the gateway statements of index.js: a refused request is answered 400 or 403 and never reaches PHP', async () => {
	const prelude = new AsyncFunction('req', 'env', 'adminGate', between('// @admin-gate-begin', '// @admin-gate-end') + "\nreturn 'PHP';");
	const gate = (r, e) => adminGate(r, e, deps());
	const jwt = await sign(K.privateKey, claims());
	for (const [path, init, want] of [['/wp-admin/index.php', {}, 403], ['/wp-login.php', {}, 403], ['/wp-admin/admin-x.php', {}, 403], ['//x/wp-login.php', {}, 400], ['/%5Cx/wp-login.php', { jwt }, 400], ['/wp-login.php/x', { jwt }, 400]]) {
		const r = await prelude(req(path, init), ENV, gate);
		assert.ok(r && typeof r === 'object', 'reached PHP: ' + path);
		assert.equal(r.status, want, path);
	}
	for (const [path, init] of [['/wp-admin/index.php', { jwt }], ['/wp-admin/admin-ajax.php', {}], ['/shop/', {}], ['/wp-login.php', { jwt }]]) assert.equal(await prelude(req(path, init), ENV, gate), 'PHP', path);
});

// #2828: all three configurations enter the same gateway before dispatch.
for (const [variant, bindings] of [
	['b-dosql', { PHP_IN_DO: 'on', DB_IN_DO: 'on' }],
	['b-do', { PHP_IN_DO: 'on', DB: {} }],
	['a', { HYPERDRIVE: {} }],
]) {
	test(variant + ': admin, REST and XML-RPC have distinct access rules', async () => {
		const prelude = new AsyncFunction('req', 'env', 'adminGate',
			between('// @admin-gate-begin', '// @admin-gate-end') + "\nreturn null;");
		const run = (request, env) => prelude(request, env, (r, e) => adminGate(r, e, deps()));
		const enabled = { ...bindings, ...ENV };
		for (const path of ['/wp-admin/options.php', '/wp-login.php']) {
			assert.equal((await run(req(path), enabled)).status, 403);
			assert.equal(await run(req(path), bindings), null);
		}
		for (const env of [bindings, enabled]) {
			assert.equal((await run(req('/wp-login.php/x'), env)).status, 400);
			const rest = req('/wp-json/wp/v2/users/me');
			rest.headers.set('Authorization', 'Basic ' + btoa('fixture:dummy'));
			assert.equal(await run(rest, env), null, 'WordPress authenticates REST');
			const rpc = req('/xmlrpc.php', { method: 'POST' });
			assert.equal(await run(rpc, env), null);
			assert.equal(xmlrpcOff(rpc.url, env), true);
			assert.equal(xmlrpcOff(rpc.url, { ...env, XMLRPC: 'on' }), false);
		}
	});
}

test('the PHP choke point statements of index.js: a non-canonical admin path is answered 400 and never reaches PHP', async () => {
	const block = new AsyncFunction('req', 'adminPathRefusal', between('// @php-gate-begin', '// @php-gate-end') + "\nreturn 'PHP';");
	for (const spelled of REFUSED) {
		const r = await block(req(spelled), adminPathRefusal);
		if (r === 'PHP') assert.equal(reachesAsCanonical(spelled), true, 'reached PHP in a non-canonical form: ' + spelled);
		else assert.equal(r.status, 400, spelled);
	}
	for (const spelled of ['//x/wp-login.php', '/%5Cx/wp-login.php', '/wp-login.php/x', '/WP-ADMIN/']) assert.equal((await block(req(spelled), adminPathRefusal)).status, 400, spelled);
	for (const spelled of NOT_ADMIN_OR_CANONICAL) assert.equal(await block(req(spelled), adminPathRefusal), 'PHP', spelled);
});

// ---- the order in index.js ----

test('index.js runs the gate first in the gateway, hands PHP an absolute URL, and reads xmlrpc.php the same way', () => {
	const src = engineSrc();
	assert.match(src, /import \{ adminGate, xmlrpcOff \} from '\.\/access-gate\.mjs';/);
	assert.match(src, /import \{ adminPathRefusal, handoffUrl \} from '\.\.\/access-gate\.mjs';/);
	const gate = src.indexOf('const adminRefused = await adminGate(req, env);');
	assert.ok(gate > 0);
	for (const later of ['kickPurge(ctx, worker.ENV, worker.purge); // #837', 'collapsedSlashRedirect(req.url, req.method)', 'if (pageCacheRoute(req, url, env)) {', 'try { r = await site.fetch(req, env, ctx); }']) {
		assert.ok(src.indexOf(later, gate) > gate, 'the gate is before: ' + later);
	}
	assert.equal(src.split('await adminGate(').length, 2, 'one gateway call');
	const guard = src.indexOf('adminPathRefusal(req.url)');
	const calls = [...src.matchAll(/handler\.request\(/g)].map((m) => m.index);
	assert.equal(calls.length, 1);
	assert.ok(guard > 0 && guard < calls[0] && calls[0] - guard < 3000, 'the path layer is before the PHP call');
	assert.ok(src.includes("handler.request({ url: handoffUrl(url.origin, url.pathname, url.search), method"), 'PHP gets an absolute URL');
	assert.ok(src.includes('new URL(handoffUrl(origin, objectUrl.pathname, objectUrl.search))'), 'the object builds its URL on a URL object');
	assert.equal(/new URL\([^)]*pathname \+ [^)]*search/.test(src), false, 'no relative string is parsed again');
	assert.ok(src.includes('if (xmlrpcOff(req.url, env)) return new Response'), 'xmlrpc.php off is read like the admin paths');
	assert.equal(src.includes("url.pathname === '/xmlrpc.php'"), false);
});
