import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALARM_SET_KEY } from '../alarm-arm.mjs';
import { createMemoryDiagnostics, opcacheStats } from '../index/memory-diagnostics.mjs';
import { PURGE_ONLY_KEY, PURGE_STATE_KEY, requestPurge, sendDuePurge } from '../index/object-purge.mjs';
import { ORIGIN_HEADER, OVERFLOW_HEADER, toPhpObject } from '../index/object-transport.mjs';
import { PURGE_GAP_MS } from '../purge-state.mjs';
import { CALL_HEADER } from '../start-by.mjs';

test('an object read retries a reset with the same call id and Worker-set origin', async () => {
	const requests = [];
	const names = [];
	const env = {
		DB_IN_DO: 'on',
		OBJECT_CALL_DEADLINE_S: 'off',
		PHP_RUNTIME: {
			idFromName(name) { names.push(name); return name; },
			get() {
				return { async fetch(req) {
					requests.push(req);
					if (requests.length === 1) throw new Error("Durable Object's isolate exceeded its memory limit and was reset.");
					return new Response('from PHP');
				} };
			},
		},
	};
	const url = new URL('https://site.example/post');
	const req = new Request(url, { headers: { [ORIGIN_HEADER]: 'https://other.example', [OVERFLOW_HEADER]: '1' } });
	const transport = { siteOrigin: () => url.origin, memIdOf: async () => ({}) };
	const response = await toPhpObject(transport, req, env, url);
	assert.equal(await response.text(), 'from PHP');
	assert.equal(response.headers.get('x-isolate-retry'), '1');
	assert.deepEqual(names, ['php-0', 'php-0']);
	assert.ok(requests[0].headers.get(CALL_HEADER));
	assert.equal(requests[0].headers.get(CALL_HEADER), requests[1].headers.get(CALL_HEADER));
	for (const forwarded of requests) {
		assert.equal(forwarded.headers.get(ORIGIN_HEADER), url.origin);
		assert.equal(forwarded.headers.has(OVERFLOW_HEADER), false);
	}
});

test('purge asks coalesce, and a new ask during a send stays pending for the next alarm', async (t) => {
	const now = 100_000;
	t.mock.method(Date, 'now', () => now);
	const state = new Map();
	const alarms = [];
	const ctx = {
		storage: {
			get: async (key) => state.get(key),
			put: async (key, value) => state.set(key, value),
			setAlarm: async (at) => alarms.push(at),
		},
		exports: { Pages: { async purge(tags) {
			assert.deepEqual(tags, ['wp-pages']);
			assert.equal(state.get(PURGE_STATE_KEY).pending, false);
			await requestPurge(ctx);
			return { ok: true };
		} } },
	};
	assert.equal(await requestPurge(ctx, { purgeOnly: true }), 'scheduled');
	assert.equal(await requestPurge(ctx), 'coalesced');
	assert.equal(state.get(PURGE_ONLY_KEY), 1);
	assert.deepEqual(alarms, [now]);
	await sendDuePurge(ctx, { SITE_ORIGIN: 'https://site.example' });
	assert.equal(state.get(PURGE_STATE_KEY).pending, true);
	assert.equal(state.get(PURGE_STATE_KEY).sends[0].ok, true);
	assert.deepEqual(alarms, [now, now + PURGE_GAP_MS]);
	assert.equal(state.get(ALARM_SET_KEY).by, 'purge-request');
});

test('memory snapshots read the current ledger baseline and only report the heap when armed', () => {
	const rt = { runtimeSerial: 2, spare: { counts: {} } };
	const state = {
		rt, heapReaders: new WeakMap(), ISOLATE_ID: 'test',
		ledger: { runtimes: () => ({ live: 1 }) }, reuseActive: () => false,
		lfs: { inflatedBytes: 0 }, oc: { objectCacheBytes: 0 },
		sqlMeter: { read: () => ({}) },
		stats: { inflates: 5, inflateBytes: 0, reinflates: 0, opRewrites: 3 },
	};
	const live = { ledgerInfl0: { n: 2, b: 0, r: 0 }, heapOk: false };
	const diagnostics = createMemoryDiagnostics(state, live);
	const initial = diagnostics.ledgerSnapshot('first');
	assert.equal(initial.inflate.reqN, 3);
	assert.equal('heap' in initial, false);
	live.ledgerInfl0 = { n: 4, b: 0, r: 0 };
	live.heapOk = true;
	const later = diagnostics.ledgerSnapshot('second');
	assert.equal(later.inflate.reqN, 1);
	assert.deepEqual(later.heap, { ok: false, reason: 'no runtime' });
	assert.deepEqual(diagnostics.opcacheMark({ cached: 4 }, {}), { cached: 4, plain: null, rewrites: 3 });
});

test('OPcache stats return the runtime result and handle an unavailable sample', async () => {
	assert.deepEqual(await opcacheStats({ run: async () => ({ text: '{"cached":2}' }) }), { cached: 2 });
	assert.equal(await opcacheStats({ run: async () => ({ text: 'no sample' }) }), null);
});
