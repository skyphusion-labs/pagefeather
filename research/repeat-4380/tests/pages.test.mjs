// #4408: the URL the live check sends must take the cached Pages hop, and the default one must not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageCacheRoute } from '../../../runtime/page-copy.mjs';
import { gate } from '../gate.mjs';
import { probe } from '../probe.mjs';

const env = { LOAD_KEY: 'load', SPIKE_TOKEN: 'spike', GATE_PAGES: 'on', GATE_CLIENT_SIGNAL: 'on' };
const nonce = 'a'.repeat(32);

async function through(path, extra = {}, e = env) {
	let inner = null;
	const req = new Request('https://site.example' + path, { headers: { authorization: 'Bearer load', 'x-perf-id': 'r1', ...extra } });
	const res = await gate({ fetch: async (r) => ((inner = r), new Response('ok')) }).fetch(req, e, {});
	return { status: res.status, inner };
}

const routed = (r) => pageCacheRoute(r, new URL(r.url), {});

test('the page view goes to the cached entrypoint, with the signal and no credential', async () => {
	const { inner } = await through('/?pf4408=' + nonce, { 'x-pf-beat': '1' });
	assert.equal(routed(inner), true);
	assert.equal(inner.headers.has('authorization'), false);
	assert.equal(inner.headers.get('x-perf-id'), 'r1');
	assert.equal(inner.headers.get('x-pf-beat'), '1');
});

test('the product read stays on the default entry', async () => {
	const { inner } = await through('/wp-json/wc/store/v1/products/2710');
	assert.equal(routed(inner), false);
});

test('no other query, and no page view without GATE_PAGES or with the operator token', async () => {
	assert.equal((await through('/?pf4408=' + nonce + '&s=1')).status, 404);
	assert.equal((await through('/?s=1')).status, 404);
	assert.equal((await through('/shop/?pf4408=' + nonce)).status, 404);
	assert.equal((await through('/?pf4408=' + nonce, {}, { ...env, GATE_PAGES: undefined })).status, 404);
	assert.equal((await through('/?pf4408=' + nonce, { authorization: 'Bearer spike' })).status, 404);
});

test('the probe logs the inner call, holds the beat count, and does nothing without GATE_PAGES', async () => {
	const lines = [];
	const timers = [];
	const probed = probe({ now: () => 0, log: (l) => lines.push(JSON.parse(l)), iso: 'i', setTimer: (f) => (timers.push(f), f), clearTimer: () => {} });
	let end;
	const client = new AbortController();
	const req = new Request('https://site.example/', { headers: { 'x-perf-id': 'r1', 'x-pf-beat': '1' }, signal: client.signal });
	const done = probed('pages', env, req, () => new Promise((r) => (end = r)));
	timers.shift()();
	client.abort();
	await probed('default', env, new Request('https://site.example/', { headers: { 'x-perf-id': 'r2' } }), async () => new Response('ok'));
	end(new Response('ok'));
	await done;
	assert.deepEqual(lines.map((l) => [l.m, l.at, l.id, l.n]), [
		['pages', 'start', 'r1', undefined], ['beat', 'tick', 'r1', 1], ['pages', 'abort', 'r1', undefined],
		['beat', 'state', 'r1', 1], ['pages', 'settle', 'r1', undefined],
	]);
	lines.length = 0;
	await probed('pages', { }, req, async () => new Response('ok'));
	assert.deepEqual(lines, []);
});
