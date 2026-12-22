// node --test runtime/tests/force-error.test.mjs
// PROBE for #1373, never merged: the two switches of runtime/force-error.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { forceErrorMode, forcedAnswer, probeStored } from '../force-error.mjs';
import { pageCacheHeaders } from '../index/page-cache.mjs';

const env = { FORCE_ERROR: 'on', SPIKE_TOKEN: 'op-token' };
const req = (mode, token = 'op-token') => {
	const h = {};
	if (mode !== null) h['x-pf-force-error'] = mode;
	if (token !== null) h['x-pf-force-token'] = token;
	return new Request('https://shop.example/', { headers: h });
};

test('forces only with the var, a valid operator token and a known mode', async () => {
	assert.equal(await forceErrorMode(env, req('500')), '500');
	assert.equal(await forceErrorMode(env, req('throw')), 'throw');
});

test('does not force when one of the three is missing or wrong', async () => {
	assert.equal(await forceErrorMode({ SPIKE_TOKEN: 'op-token' }, req('500')), null);
	assert.equal(await forceErrorMode({ ...env, FORCE_ERROR: 'yes' }, req('500')), null);
	assert.equal(await forceErrorMode(env, req('500', null)), null);
	assert.equal(await forceErrorMode(env, req('500', 'wrong')), null);
	assert.equal(await forceErrorMode({ FORCE_ERROR: 'on' }, req('500', '')), null);
	assert.equal(await forceErrorMode(env, req(null)), null);
	assert.equal(await forceErrorMode(env, req('503')), null);
});

test('the forced 500 is an answer no cache may keep', () => {
	const r = forcedAnswer();
	assert.equal(r.status, 500);
	assert.equal(r.headers.get('cloudflare-cdn-cache-control'), 'no-store');
	assert.equal(r.headers.get('cache-control'), 'private, no-store');
	assert.equal(r.headers.get('x-pf-forced'), '500');
});

const stored = (e) => {
	const out = new Headers();
	const r = new Request('https://shop.example/');
	pageCacheHeaders(r, new URL(r.url), { httpStatusCode: 200, headers: {} }, out, e);
	return out;
};

test('PROBE_SIE0 adds stale-if-error=0, and FORCE_ERROR echoes the stored value', () => {
	const run = (e) => { const out = stored(e); probeStored(e, out); return out; };
	assert.equal(run({}).get('cloudflare-cdn-cache-control'), 'max-age=120, stale-while-revalidate=600');
	assert.equal(run({}).get('x-pf-edge-cc'), null);
	assert.equal(run({ FORCE_ERROR: 'on' }).get('x-pf-edge-cc'), 'max-age=120, stale-while-revalidate=600');
	const sie = run({ FORCE_ERROR: 'on', PROBE_SIE0: 'on' });
	assert.equal(sie.get('cloudflare-cdn-cache-control'), 'max-age=120, stale-while-revalidate=600, stale-if-error=0');
	assert.equal(sie.get('x-pf-edge-cc'), sie.get('cloudflare-cdn-cache-control'));
	const no = new Headers({ 'cloudflare-cdn-cache-control': 'no-store' });
	probeStored({ FORCE_ERROR: 'on', PROBE_SIE0: 'on' }, no);
	assert.equal(no.get('cloudflare-cdn-cache-control'), 'no-store');
	assert.equal(no.get('x-pf-edge-cc'), null);
});

test('the PHP path applies the probe right after the store decision', () => {
	const src = readFileSync(new URL('../index/php-request.mjs', import.meta.url), 'utf8');
	assert.match(src, /pageCacheHeaders\(req, url, r, out, env, d\.failures\.length\);\n\t+probeStored\(env, out\);/);
});

// Source pin: index.js imports cloudflare:workers, so node cannot load it.
test('index.js forces before any route, and never catches the throw itself', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const at = src.indexOf('await forceErrorMode(env, req)');
	assert.ok(at > src.indexOf('async serve(req, env, ctx)'));
	assert.ok(at < src.indexOf("url.pathname.startsWith('/_') && !spikeOk"));
	assert.match(src, /if \(forced === 'throw'\) throw new Error\('pf-1373 forced throw'\);/);
});

test('render-conf writes the two vars only for the exact value on', () => {
	const sh = readFileSync(new URL('../../deploy/render-conf.sh', import.meta.url), 'utf8');
	assert.match(sh, /\[ "\$\{FORCE_ERROR:-\}" != on \] \|\| echo 'FORCE_ERROR = "on"'/);
	assert.match(sh, /\[ "\$\{PROBE_SIE0:-\}" != on \] \|\| echo 'PROBE_SIE0 = "on"'/);
});
