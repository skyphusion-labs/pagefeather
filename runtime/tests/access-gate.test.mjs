// node --test runtime/tests/access-gate.test.mjs (#1700)
// Layer 1: a path that would run an admin script is canonical or refused. Layer 2: with the gate on, an admin
// script needs a valid Access token. With the gate off, no token is read.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ADMIN_BYPASS_PATHS, adminGate, adminGateOn, adminPathRefusal, isCanonicalAdminPath, namesAdminScript } from '../access-gate.mjs';
import { createCertCache } from '../wp-cli-access.mjs';

const HOST = 'https://shop.example.com';
const AUD = 'a'.repeat(32);
const TEAM = 'testteam';
const NOW = Date.parse('2026-12-08T16:00:00Z');

// ---- layer 1: the path ----

const REFUSED = [
	// PATH_INFO
	'/wp-login.php/x', '/wp-login.php/', '/wp-login.php%2Fx', '/wp-login.php%2fx', '/wp-admin/edit.php/', '/wp-admin/edit.php/x', '/wp-admin/admin-ajax.php/x',
	// percent-encoding of the name, a slash, a dot
	'/wp%2Dlogin.php', '/wp-login%2Ephp', '/%77p-login.php', '/wp-%61dmin/', '/wp-admin%2F', '/wp-admin%2fedit.php', '/wp-admin/%2e/edit.php', '/wp-admin%2e', '/wp-admin%2e%2e/wp-login.php',
	// double and deeper encoding
	'/wp-admin%252Fedit.php', '/wp-login.php%252Fx', '/wp-%2561dmin/', '/wp-%252561dmin/', '/wp-admin%' + '25'.repeat(8) + '2Fx.php',
	// double slashes
	'//wp-login.php', '/wp-admin//edit.php', '//wp-admin/', '/wp-admin/css//x.css',
	// dot segments
	'/wp-admin/./edit.php', '/./wp-login.php', '/wp-admin/../wp-login.php', '/x/../wp-admin/', '/wp-admin/%2e%2e/wp-login.php', '/wp-admin/%2E%2E/wp-login.php',
	// case
	'/WP-LOGIN.PHP', '/Wp-Login.php', '/WP-ADMIN/', '/wp-Admin/index.php', '/wp-admin/edit.PHP', '/wp-admin/INDEX.php',
	// trailing dot, space, slash after a script
	'/wp-login.php.', '/wp-login.php%2e', '/wp-login.php%20', '/wp-login.php...', '/wp-admin.', '/wp-admin/edit.php.', '/wp-admin/edit.php%20',
	// backslash
	'/wp-login.php\\', '/wp-login.php%5C', '/wp-login.php%5Cx', '/wp-admin%5Cedit.php', '\\wp-admin\\x.php', '/wp-admin\\edit.php', '/wp-admin%255Cedit.php',
	// NUL
	'/wp-login.php%00', '/wp-login.php%00.jpg', '/wp-admin/edit.php%00x', '/wp-admin%00/x',
	// characters outside the plain set under the admin
	'/wp-admin/ed%69t.php', '/wp-admin/a b.php', '/wp-admin/a;b.php', '/wp-admin/.hidden',
];

const NOT_ADMIN_OR_CANONICAL = [
	'/', '/index.php', '/shop/', '/wp-json/wp/v2/posts', '/index.php/2026/12/hello/', '/index.php/wp-admin', '/shop/wp-admin-guide/', '/blog/wp-login.php-review/',
	'/wp-login-help/', '/wp-admins/', '/caf%C3%A9/', '/sale-50%25-off/', '/wp-content/uploads/2026/12/photo.jpg', '/wp-includes/js/jquery/jquery.min.js',
	'/my-account/', '/wp-cron.php', '/xmlrpc.php',
	// canonical admin forms
	'/wp-login.php', '/wp-admin', '/wp-admin/', '/wp-admin/index.php', '/wp-admin/edit.php', '/wp-admin/admin-ajax.php', '/wp-admin/admin-post.php',
	'/wp-admin/css/login.min.css', '/wp-admin/js/', '/wp-admin/images/w-logo-blue.png', '/wp-admin/load-scripts.php', '/wp-admin/network/index.php',
];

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
	assert.equal(namesAdminScript('/a' + '%25'.repeat(20) + '2F'), true);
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

// ---- the order in index.js ----

test('index.js runs the gate first in the gateway, and the path layer before the one call that hands a request to PHP', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	assert.match(src, /import \{ adminGate, adminPathRefusal \} from '\.\/access-gate\.mjs';/);
	const gate = src.indexOf('const adminRefused = await adminGate(req, env);');
	assert.ok(gate > 0);
	for (const later of ['kickPurge(ctx); // #837', 'collapsedSlashRedirect(req.url, req.method)', 'if (pageCacheRoute(req, url, env)) {', 'const r = await site.fetch(req, env, ctx);']) {
		const at = src.indexOf(later, gate);
		assert.ok(at > gate, 'the gate is before: ' + later);
	}
	assert.equal(src.split('await adminGate(').length, 2, 'one gateway call');
	const guard = src.indexOf('adminPathRefusal(req.url)');
	const calls = [...src.matchAll(/handler\.request\(/g)].map((m) => m.index);
	assert.equal(calls.length, 1);
	assert.ok(guard > 0 && guard < calls[0] && calls[0] - guard < 3000, 'the path layer is before the PHP call');
});
