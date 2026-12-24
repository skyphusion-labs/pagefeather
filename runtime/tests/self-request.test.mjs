// node --test runtime/tests/self-request.test.mjs
// PHP's request to its own site runs on a pool object without passing the public road. Each hop is judged again, and a
// pool object takes no cron work. These run the shipped httpOp and the shipped object entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpOp } from '../index/http-op.mjs';
import { fetchRuntimeObject } from '../index/object-request.mjs';

const SITE = 'https://site.example';

// answers: full URL -> redirect location. Anything else answers 200.
function bridge({ env = {}, answers = {} } = {}) {
	const sent = [];
	const waits = [];
	const ctx = {
		bootOrigin: SITE,
		env: { PHP_RUNTIME: {}, PHP_OVERFLOW: 'on', ...env },
		oc: { ocCtx: { waitUntil: (p) => waits.push(p) } },
		dbState: {}, stats: { httpCalls: 0, httpMs: 0 }, ovHeld: 0, isolateId: 'i', runCallId: 'r',
		toPhpObject: async (req) => {
			sent.push({ url: req.url, headers: Object.fromEntries(req.headers) });
			const location = answers[req.url];
			return location ? new Response(null, { status: 302, headers: { location } }) : new Response('ran', { status: 200 });
		},
	};
	return { ctx, sent, waits };
}
const paths = (sent) => sent.map((s) => new URL(s.url).pathname);

const INTERNAL = ['/_email-due', '/_mail-retry', '/_cron-tick', '//_cron-tick', '/%5Fcron-tick', '/%255Fcron-tick', '/%2F_cron-tick', '/%2f%2f_cron-tick', '/%5C_cron-tick', '/a/..%2F_cron-tick'];

for (const path of INTERNAL) {
	test(`first hop: ${path} is refused and never sent`, async () => {
		const b = bridge();
		const r = await httpOp({ url: SITE + path, method: 'POST' }, b.ctx);
		assert.equal(r.status, 403);
		assert.equal(b.sent.length, 0);
	});
	test(`after a redirect on the own site: ${path} is refused and never sent`, async () => {
		const b = bridge({ answers: { [SITE + '/start']: SITE + path } });
		const r = await httpOp({ url: SITE + '/start', redirection: 5 }, b.ctx);
		assert.equal(r.status, 403);
		assert.deepEqual(paths(b.sent), ['/start']);
	});
}

test('normal requests to the own site are still sent', async () => {
	for (const path of ['/wp-cron.php?doing_wp_cron=1', '/wp-json/wp/v2/posts', '/a_b/_c', '/']) {
		const b = bridge();
		const r = await httpOp({ url: SITE + path }, b.ctx);
		assert.equal(r.status, 200, path);
		assert.equal(b.sent.length, 1, path);
	}
});

const WORKER_ONLY = ['x-pf-cron-tick', 'x-pf-email-due', 'x-pf-mail-retry', 'x-pf-overflow', 'X-PF-Build', 'x-wp-public-origin', 'x-perf-sent', 'x-spike-token'];
const KEPT = { accept: 'text/html', authorization: 'Basic eDp5', cookie: 'a=1', 'x-wp-nonce': 'n' };

for (const name of WORKER_ONLY) {
	test(`the header ${name} is dropped on the first hop and after a redirect on the own site`, async () => {
		const b = bridge({ answers: { [SITE + '/start']: '/next' } });
		await httpOp({ url: SITE + '/start', method: 'POST', redirection: 5, headers: { ...KEPT, [name]: '1' } }, b.ctx);
		assert.equal(b.sent.length, 2);
		for (const s of b.sent) {
			assert.equal(s.headers[name.toLowerCase()], undefined, s.url);
			for (const [k, v] of Object.entries(KEPT)) assert.equal(s.headers[k], v, k);
		}
	});
}

test('the XML-RPC switch applies to the own site, on the first hop and after a redirect', async () => {
	for (const path of ['/xmlrpc.php', '/%78mlrpc.php', '//xmlrpc.php']) {
		const first = bridge();
		const r = await httpOp({ url: SITE + path, method: 'POST' }, first.ctx);
		assert.equal(r.status, 403, path);
		assert.equal(first.sent.length, 0, path);
		const later = bridge({ answers: { [SITE + '/start']: SITE + path } });
		assert.equal((await httpOp({ url: SITE + '/start', redirection: 5 }, later.ctx)).status, 403, path);
		assert.deepEqual(paths(later.sent), ['/start'], path);
	}
	const on = bridge({ env: { XMLRPC: 'on' } });
	assert.equal((await httpOp({ url: SITE + '/xmlrpc.php', method: 'POST' }, on.ctx)).status, 200);
	assert.equal(on.sent.length, 1);
});

test('a non-blocking request gets the same checks', async () => {
	const b = bridge({ answers: { [SITE + '/start']: SITE + '/_cron-tick' } });
	for (const url of [SITE + '/_cron-tick', SITE + '/xmlrpc.php', SITE + '/start']) {
		assert.deepEqual(await httpOp({ url, method: 'POST', blocking: false, redirection: 5, headers: { 'x-pf-cron-tick': '1' } }, b.ctx), { queued: true });
	}
	await Promise.all(b.waits);
	assert.deepEqual(paths(b.sent), ['/start']);
	assert.equal(b.sent[0].headers['x-pf-cron-tick'], undefined);
});

// The object side alone: each request carries everything the route asks for, so only the overflow mark refuses it.
function object() {
	const values = new Map();
	const storage = {
		get: async (k) => values.get(k), put: async (k, v) => { values.set(k, v); }, delete: async (k) => { values.delete(k); },
		list: async () => new Map(), getAlarm: async () => Date.now() + 60_000, setAlarm: async () => {}, deleteAlarm: async () => {}, sync: async () => {},
	};
	const env = { A_CRON: 'on' };
	const self = { env, ctx: { storage }, cronIdle: async () => ({ idle: true }) };
	const state = {
		ORIGIN_HEADER: 'x-wp-public-origin', OVERFLOW_HEADER: 'x-pf-overflow', ORIGIN_KEY: 'origin', mailState: {}, phpLock: { configure() {} },
		r2State: { dbHandler: null, dbState: {}, env },
	};
	return { values, call: (path, headers) => fetchRuntimeObject.call(self, state, new Request('https://do.internal' + path, { method: 'POST', headers, body: path === '/_mail-retry' ? '[]' : undefined })) };
}
const ROUTES = [
	['/_email-due', { 'x-pf-email-due': '1' }],
	['/_mail-retry', { 'x-pf-mail-retry': '1' }],
	['/_cron-tick', { 'x-pf-cron-tick': '1', 'x-wp-public-origin': SITE }],
];
for (const [path, headers] of ROUTES) {
	test(`the object: ${path} is 403 with the overflow mark, and stores nothing`, async () => {
		const o = object();
		const r = await o.call(path, { ...headers, 'x-pf-overflow': '1' });
		assert.equal(r.status, 403);
		assert.equal(o.values.size, 0);
	});
	test(`the object: ${path} without the mark is served (the Worker's own call)`, async () => {
		const r = await object().call(path, headers);
		assert.equal(r.status, 200);
	});
}
