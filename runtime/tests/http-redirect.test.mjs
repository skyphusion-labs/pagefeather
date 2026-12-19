// node --test runtime/tests/http-redirect.test.mjs (pagefeather#3179, TM-MP1219 N1 to N6)
// Outbound HTTP for PHP follows redirects in the Worker. Each hop is judged on the parsed URL: a cross-origin hop keeps only
// an allow list of headers, a literal non-public address is refused on every hop, and the chain has constant ceilings.
// These run the shipped httpOp against a stubbed fetch(); the stub records the headers AT the call (the Headers object is
// mutated in place across hops, so a later read would lie).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { httpOp } from '../index/http-op.mjs';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function ctxFor(env = { HTTP_ALLOW_HOSTS: '*' }) {
	return { bootOrigin: 'https://site.example', env, oc: { ocCtx: null }, dbState: {}, stats: { httpCalls: 0, httpMs: 0 }, ovHeld: 0 };
}
// script: url -> { status, location } or a final answer. Anything not scripted answers 200.
function stubFetch(script, doh = {}) {
	const seen = [];
	globalThis.fetch = async (input, init = {}) => {
		const u = new URL(typeof input === 'string' ? input : input.href || input.url);
		if (u.hostname === 'cloudflare-dns.com') {
			const type = u.searchParams.get('type');
			const name = u.searchParams.get('name');
			const data = (doh[name] || {})[type] || [];
			return new Response(JSON.stringify({ Status: 0, Answer: data.map((d) => ({ type: type === 'A' ? 1 : 28, data: d, TTL: 60 })) }), { headers: { 'content-type': 'application/dns-json' } });
		}
		const h = {};
		for (const [k, v] of new Headers(init.headers || {})) h[k] = v;
		seen.push({ url: u.href, method: init.method, headers: h, body: init.body });
		const step = script[u.href];
		if (step && step.location) return new Response(null, { status: step.status || 302, headers: { location: step.location } });
		return new Response('ok', { status: 200 });
	};
	return seen;
}
const CRED = { authorization: 'Bearer s3cret', cookie: 'sid=1', 'proxy-authorization': 'Basic abc', 'x-api-key': 'k', accept: 'application/json', 'user-agent': 'WordPress/7.2', 'accept-language': 'en' };

test('N1/N2 (a): a 302 to another origin arrives without Authorization, Cookie, Proxy-Authorization and x-api-key', async () => {
	const seen = stubFetch({ 'https://a.example/start': { location: 'https://b.example/next' } });
	const r = await httpOp({ url: 'https://a.example/start', headers: CRED, redirection: 5 }, ctxFor());
	assert.equal(r.status, 200);
	assert.equal(seen.length, 2);
	assert.equal(seen[0].headers.authorization, 'Bearer s3cret', 'the first hop sends what PHP set');
	assert.deepEqual(seen[1].headers, { accept: 'application/json', 'accept-language': 'en', 'user-agent': 'WordPress/7.2' }, 'only the allow list crosses');
});

test('N1 (b): a same-origin 302 keeps every header', async () => {
	const seen = stubFetch({ 'https://a.example/start': { location: '/other?x=1' } });
	await httpOp({ url: 'https://a.example/start', headers: CRED, redirection: 5 }, ctxFor());
	assert.equal(seen.length, 2);
	assert.deepEqual(seen[1].headers, seen[0].headers);
	assert.equal(seen[1].headers.authorization, 'Bearer s3cret');
	assert.equal(seen[1].headers['x-api-key'], 'k');
});

test('N1 (c): a change of scheme, port or host (a subdomain too) is a different origin', async () => {
	for (const to of ['http://a.example/n', 'https://a.example:8443/n', 'https://sub.a.example/n']) {
		const seen = stubFetch({ 'https://a.example/start': { location: to } });
		await httpOp({ url: 'https://a.example/start', headers: CRED, redirection: 5 }, ctxFor());
		assert.equal(seen.length, 2, to);
		assert.equal(seen[1].headers.authorization, undefined, 'authorization: ' + to);
		assert.equal(seen[1].headers.cookie, undefined, 'cookie: ' + to);
		assert.equal(seen[1].headers['x-api-key'], undefined, 'x-api-key: ' + to);
	}
});

test('N1: a header dropped on a hop never comes back (A to B to A arrives at A bare)', async () => {
	const seen = stubFetch({ 'https://a.example/1': { location: 'https://b.example/2' }, 'https://b.example/2': { location: 'https://a.example/3' } });
	await httpOp({ url: 'https://a.example/1', headers: CRED, redirection: 5 }, ctxFor());
	assert.equal(seen.length, 3);
	assert.equal(seen[2].url, 'https://a.example/3');
	assert.equal(seen[2].headers.authorization, undefined);
	assert.equal(seen[2].headers.cookie, undefined);
});

test('N2: content-type crosses only while the body does (307 keeps the body, 302 on a POST drops both)', async () => {
	const body = Buffer.from('a=1').toString('base64');
	let seen = stubFetch({ 'https://a.example/p': { status: 307, location: 'https://b.example/q' } });
	await httpOp({ url: 'https://a.example/p', method: 'POST', body, headers: { ...CRED, 'content-type': 'application/x-www-form-urlencoded' }, redirection: 5 }, ctxFor());
	assert.equal(seen[1].method, 'POST');
	assert.ok(seen[1].body);
	assert.equal(seen[1].headers['content-type'], 'application/x-www-form-urlencoded');
	assert.equal(seen[1].headers.authorization, undefined);
	seen = stubFetch({ 'https://a.example/p': { status: 302, location: 'https://b.example/q' } });
	await httpOp({ url: 'https://a.example/p', method: 'POST', body, headers: { ...CRED, 'content-type': 'application/x-www-form-urlencoded' }, redirection: 5 }, ctxFor());
	assert.equal(seen[1].method, 'GET');
	assert.equal(seen[1].body, undefined);
	assert.equal(seen[1].headers['content-type'], undefined);
});

test('N3: a 307 or 308 from https to http with a body is refused with a fixed code, and nothing is sent to the http host', async () => {
	const body = Buffer.from('a=1').toString('base64');
	for (const status of [307, 308]) {
		const seen = stubFetch({ 'https://a.example/p': { status, location: 'http://a.example/q' } });
		const r = await httpOp({ url: 'https://a.example/p', method: 'POST', body, headers: CRED, redirection: 5 }, ctxFor());
		assert.match(r.error, /pf_redirect_downgrade_body/, String(status));
		assert.equal(seen.length, 1, 'the downgrade hop was never sent');
	}
	// a 303 becomes a GET with no body, so the downgrade carries none
	const seen = stubFetch({ 'https://a.example/p': { status: 303, location: 'http://a.example/q' } });
	const r = await httpOp({ url: 'https://a.example/p', method: 'POST', body, headers: CRED, redirection: 5 }, ctxFor());
	assert.equal(r.status, 200);
	assert.equal(seen[1].body, undefined);
	assert.equal(seen[1].headers.authorization, undefined);
});

test('N4: every hop gets the first hop checks (allow list, scheme) and a Location that does not parse is a fixed-code refusal', async () => {
	let seen = stubFetch({ 'https://api.wordpress.org/x': { location: 'https://evil.example/y' } });
	let r = await httpOp({ url: 'https://api.wordpress.org/x', redirection: 5 }, ctxFor({}));
	assert.match(r.error, /host not in HTTP_ALLOW_HOSTS: evil\.example/);
	assert.equal(seen.length, 1);
	seen = stubFetch({ 'https://a.example/x': { location: 'ftp://a.example/y' } });
	r = await httpOp({ url: 'https://a.example/x', redirection: 5 }, ctxFor());
	assert.equal(r.error, 'only http and https');
	assert.equal(seen.length, 1);
	seen = stubFetch({ 'https://a.example/x': { location: 'http://[::1' } });
	r = await httpOp({ url: 'https://a.example/x', redirection: 5 }, ctxFor());
	assert.match(r.error, /pf_redirect_bad_location/);
	assert.equal(seen.length, 1);
});

test('N5 (a): a literal non-public address is refused on every hop, in any spelling, even with HTTP_ALLOW_HOSTS="*"', async () => {
	const targets = ['http://127.0.0.1/', 'http://10.0.0.1/', 'http://169.254.169.254/latest', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::7f00:1]/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[64:ff9b::a00:1]/', 'http://[2002:a00:1::]/', 'http://[fd00::1]/', 'http://[fe80::1]/'];
	for (const to of targets) {
		const seen = stubFetch({ 'https://a.example/x': { location: to } });
		const r = await httpOp({ url: 'https://a.example/x', redirection: 5 }, ctxFor());
		assert.match(r.error, /pf_http_private_address/, to);
		assert.equal(seen.length, 1, 'never sent: ' + to);
		// and as the first URL
		const first = stubFetch({});
		const r2 = await httpOp({ url: to, redirection: 5 }, ctxFor());
		assert.match(r2.error, /pf_http_private_address/, 'first: ' + to);
		assert.equal(first.length, 0, 'first never sent: ' + to);
	}
});

test('N5 (a): an exact HTTP_ALLOW_HOSTS item naming the address allows it; "*" and a suffix item do not; a public literal passes', async () => {
	let seen = stubFetch({});
	let r = await httpOp({ url: 'http://10.0.0.5/', redirection: 5 }, ctxFor({ HTTP_ALLOW_HOSTS: '10.0.0.5' }));
	assert.equal(r.status, 200);
	assert.equal(seen.length, 1);
	seen = stubFetch({});
	r = await httpOp({ url: 'http://[::1]/', redirection: 5 }, ctxFor({ HTTP_ALLOW_HOSTS: '[::1]' }));
	assert.equal(r.status, 200);
	r = await httpOp({ url: 'http://10.0.0.5/', redirection: 5 }, ctxFor({ HTTP_ALLOW_HOSTS: '*,.0.5' }));
	assert.match(r.error, /pf_http_private_address/);
	seen = stubFetch({});
	r = await httpOp({ url: 'http://1.1.1.1/', redirection: 5 }, ctxFor());
	assert.equal(r.status, 200);
});

test('N5 (b): with safe set, a hop whose name resolves private (or does not resolve) is refused; without safe it is sent', async () => {
	const doh = { 'ok.example': { A: ['104.21.1.1'] }, 'rebind.example': { A: ['10.0.0.9'] }, 'v6mapped.example': { AAAA: ['::ffff:7f00:1'] } };
	let seen = stubFetch({ 'https://ok.example/x': { location: 'https://rebind.example/y' } }, doh);
	let r = await httpOp({ url: 'https://ok.example/x', redirection: 5, safe: true }, ctxFor());
	assert.match(r.error, /pf_http_private_host/);
	assert.equal(seen.length, 1, 'the second hop was never sent');
	seen = stubFetch({ 'https://ok.example/x': { location: 'https://v6mapped.example/y' } }, doh);
	r = await httpOp({ url: 'https://ok.example/x', redirection: 5, safe: true }, ctxFor());
	assert.match(r.error, /pf_http_private_host/);
	seen = stubFetch({ 'https://ok.example/x': { location: 'https://nx.example/y' } }, doh);
	r = await httpOp({ url: 'https://ok.example/x', redirection: 5, safe: true }, ctxFor());
	assert.match(r.error, /pf_http_private_host/, 'no answer refuses');
	seen = stubFetch({ 'https://ok.example/x': { location: 'https://rebind2.example/y' } }, { ...doh, 'rebind2.example': { A: ['10.0.0.9'] } });
	r = await httpOp({ url: 'https://ok.example/x', redirection: 5 }, ctxFor());
	assert.equal(r.status, 200, 'safe unset: the lookup is not made');
	assert.equal(seen.length, 2);
});

test('N6: at most 10 hops whatever PHP asks for, and a loop ends', async () => {
	const script = {};
	for (let i = 0; i < 30; i++) script['https://a.example/' + i] = { location: '/' + (i + 1) };
	let seen = stubFetch(script);
	let r = await httpOp({ url: 'https://a.example/0', redirection: 50 }, ctxFor());
	assert.equal(r.error, 'Too many redirects');
	assert.equal(seen.length, 11, 'the first request and 10 redirects');
	seen = stubFetch({ 'https://a.example/loop': { location: '/loop' } });
	r = await httpOp({ url: 'https://a.example/loop', redirection: 5 }, ctxFor());
	assert.equal(r.error, 'Too many redirects');
	assert.equal(seen.length, 6);
});
