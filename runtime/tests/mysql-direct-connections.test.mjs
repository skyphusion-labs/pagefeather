// #4321 (C17, #3748): the connections a direct MySQL site opens. Direct has no pool, so each one is a connect, a TLS
// handshake and a login. The PHP run holds one (#1087). Everything else is a mysqlOneShot caller, listed here: a new one
// fails the first test until it is counted here and on the provider page (deploy/azure-mysql/README.md).
import './require-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pageVersionsOn } from '../page-versions.mjs';
import { DIRECT_CONNECTIONS } from '../../deploy/provision/mysql-transport.mjs';
import { sweepUploadOrphans, sweeper, onePlace, MARKER_PREFIX, SWEEP_MAX, SWEEP_ASK_MS, SWEEP_HOLD_MS } from '../upload-intent.mjs';

const runtime = fileURLToPath(new URL('..', import.meta.url));
const code = (file) => readFileSync(runtime + file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
function sources(dir = '') {
	return readdirSync(runtime + dir, { withFileTypes: true }).flatMap((e) => {
		if (['node_modules', 'tests', 'build', 'vendor'].includes(e.name) || e.name.startsWith('.')) return [];
		if (e.isDirectory()) return sources(dir + e.name + '/');
		return /\.(mjs|js)$/.test(e.name) ? [dir + e.name] : [];
	});
}
function uses(word) {
	const found = {};
	for (const file of sources()) {
		const n = (code(file).match(word) || []).length;
		if (n) found[file] = n;
	}
	return found;
}

// Chains that can be in flight at the same time for a site: one Worker isolate, its cron object and each overflow pool
// object. Each holds at most one connection at a time.
const CHAINS = {
	'Worker: the PHP run (PHP lock)': 1,
	'Worker: the upload sweep at the start of a media upload (index/r2-ops.mjs)': 1,
	'cron object: a PHP run, such as a cron leg (PHP lock of that isolate)': 1,
	'cron object: the upload sweep of a tick (index/object-request.mjs)': 1,
	'cron object: the idle check of a tick': 1,
	'cron object: the idle check of the alarm (index/alarm-driver.mjs)': 1,
	'the page version read (index/page-cache.mjs): off on direct': 0,
};
// An overflow pool object (PHP_OVERFLOW) runs PHP only: uploads never move there, and it ticks no cron.
const POOL_CHAINS = { 'pool object: a PHP run (PHP lock of that isolate)': 1 };
const held = (chains, where) => Object.entries(chains).reduce((a, [name, n]) => a + (name.startsWith(where) ? n : 0), 0);
// #4428: the numbers connectionBudget reads. Their sum is the written number, an upper limit from the code: the alarm makes
// its idle check before its own leg, and no call from the Worker runs PHP in the cron object.
const AT_ONCE = DIRECT_CONNECTIONS.isolate + DIRECT_CONNECTIONS.cronObject;

test('#4321 every place that can open a connection outside the PHP run is listed', () => {
	assert.deepEqual(uses(/\b(?:oneShot|mysqlOneShot)\b/g), {
		'boot-prefetch.mjs': 3,
		'index-a-lean.js': 3,
		'index.js': 2,
		'index/page-cache.mjs': 1,
		'index/r2-ops.mjs': 3,
		'mysql-lean-bridge.js': 2,
		'page-versions.mjs': 1,
	}, 'a new mysqlOneShot caller: count its connections in CHAINS and state the cost on the provider page');
});

test('#4321 every place that makes a connector or a second connection is listed', () => {
	// createConnector: the run's (#1087), mysqlOneShot and mysqlOpenAux. openAux is the boot prefetch, refused on direct.
	const a = uses(/\bcreateConnector\(/g), b = uses(/\b(?:openAux|mysqlOpenAux)\b/g);
	assert.deepEqual({ a, b }, {
		a: { 'connector.mjs': 1, 'mysql-bridge.js': 1, 'mysql-lean-bridge.js': 3 }, // mysql-bridge.js is the full client, refused on direct
		b: { 'boot-prefetch.mjs': 2, 'index-a-lean.js': 3, 'mysql-lean-bridge.js': 1 },
	}, 'a new connection source: count it in CHAINS');
});

test('#4321 the worst case of one isolate is the written number', () => {
	assert.equal(held(CHAINS, 'Worker:'), DIRECT_CONNECTIONS.isolate, 'the number connectionBudget counts for each isolate');
	assert.equal(held(CHAINS, 'cron object:'), DIRECT_CONNECTIONS.cronObject, 'the number connectionBudget counts for the cron object');
	assert.equal(held(POOL_CHAINS, 'pool object:'), DIRECT_CONNECTIONS.poolObject, 'the number connectionBudget counts for a pool object');
	assert.equal(Object.values(CHAINS).reduce((a, b) => a + b, 0), AT_ONCE, 'no chain outside the two places');
	const page = readFileSync(runtime + '../deploy/azure-mysql/README.md', 'utf8');
	assert.ok(page.includes(`at most ${AT_ONCE} connections at the same time`), 'the provider page states the number');
	const { isolate, cronObject } = DIRECT_CONNECTIONS;
	assert.ok(page.replace(/\s+/g, ' ').includes(`${isolate} for each Worker isolate, and ${cronObject} once for the site`), 'and its two parts');
});

test('#4321 page versions are off on a direct site, whatever the flag says', () => {
	const handler = { oneShot: async () => ({}) };
	assert.equal(pageVersionsOn({ PAGE_CACHE_VERSIONS: 'on', MYSQL_TRANSPORT: 'direct' }, handler), false);
	assert.equal(pageVersionsOn({ PAGE_CACHE_VERSIONS: 'on', MYSQL_TRANSPORT: 'hyperdrive' }, handler), true);
});

test('#4321 one upload sweep asks one query at a time, one for each stale marker up to the cap', async () => {
	let open = 0, most = 0, asked = 0;
	const objects = Array.from({ length: SWEEP_MAX + 5 }, (_, i) => ({ key: `${MARKER_PREFIX}uploads/2026/01/f${i}.jpg`, uploaded: 0 }));
	const bucket = { list: async ({ limit }) => ({ objects: objects.slice(0, limit) }), delete: async () => {} };
	const query = async () => {
		asked++;
		most = Math.max(most, ++open);
		await null;
		open--;
		return { ok: false };
	};
	await sweepUploadOrphans({ bucket, query, now: Date.now() });
	assert.equal(SWEEP_MAX, 200, 'the provider page says up to 200 logins for one sweep');
	assert.equal(asked, SWEEP_MAX);
	assert.equal(most, 1);
});

test('#4321 the idle gate asks two queries', () => {
	const text = code('index.js');
	const gate = text.slice(text.indexOf('async cronIdle('), text.indexOf('idleDecision({', text.indexOf('async cronIdle(')));
	assert.equal((gate.match(/await q\(/g) || []).length, 2);
});

const stale = (n) => Array.from({ length: n }, (_, i) => ({ key: `${MARKER_PREFIX}uploads/2026/01/f${i}.jpg`, uploaded: 0 }));
const bucketOf = (n) => ({ list: async () => ({ objects: stale(n) }), delete: async () => {} });
const quick = async () => ({ ok: false }); // a probe call never blocks: without the guard these tests fail, they do not hang

test('#4321 a second sweep in the isolate returns at once while one runs', async () => {
	const sweep = sweeper();
	let asked = 0, free;
	const gate = new Promise((r) => { free = r; });
	const opts = { bucket: bucketOf(2), query: async () => { asked++; await gate; return { ok: false }; } };
	const first = sweep(opts);
	assert.deepEqual(await sweep({ ...opts, query: quick }), { ran: false, reason: 'running' });
	free();
	assert.equal((await first).ran, true);
	assert.equal(asked, 2, 'the second sweep asked nothing');
	assert.equal((await sweep(opts)).ran, true);
});

test('#4321 a sweep that throws frees the place', async () => {
	const sweep = sweeper();
	const opts = { bucket: bucketOf(1), query: async () => ({ ok: false }) };
	await assert.rejects(sweep({ ...opts, log: () => { throw new Error('log failed'); } }), /log failed/);
	assert.equal((await sweep(opts)).ran, true);
});

test('#4321 a sweep that never settles does not block later sweeps, and stops asking', async () => {
	let now = 0, asked = 0, free;
	const sweep = sweeper(() => now);
	// Only the first question waits. A later one answers at once, so a sweep that asks again fails on `asked` below. A wait that never ends is no
	// failure on Node 24: the run stays alive until something kills it (#4989).
	const opts = { bucket: bucketOf(3), query: async () => { if (++asked === 1) await new Promise((r) => { free = r; }); return { ok: false }; } };
	const hung = sweep(opts);
	await new Promise((r) => setImmediate(r));
	now = SWEEP_HOLD_MS - 1;
	assert.equal((await sweep({ ...opts, query: quick })).ran, false);
	now = SWEEP_HOLD_MS;
	assert.equal((await sweep({ ...opts, query: quick })).ran, true);
	free();
	assert.equal((await hung).keptError, 3);
	assert.equal(asked, 1, 'no new question after SWEEP_ASK_MS');
	assert.ok(SWEEP_HOLD_MS - SWEEP_ASK_MS > 600000 + 2 * 3000 + 2000, 'longer than the longest single read');
});

test('#4321 one place is held by one caller, for the time that caller asked for', () => {
	let now = 0;
	const place = onePlace(10, () => now);
	const mine = place.claim();
	assert.equal(place.claim(), null);
	place.release(null);
	assert.equal(place.claim(), null);
	place.release(mine);
	assert.notEqual(place.claim(100), null);
	now = 99;
	assert.equal(place.claim(), null);
	now = 100;
	assert.notEqual(place.claim(), null);
});

test('#4321 the idle check of a tick has its own place, held for that check only', () => {
	const tick = code('index/object-request.mjs');
	assert.match(tick, /const mine = wanted \? checkPlace\.claim\(checkHoldMs\(env\)\) : null;[\s\S]*this\.cronIdle[\s\S]*finally \{\s*checkPlace\.release\(mine\);/);
	// The place is given back before the sweep, which keeps only its own.
	assert.match(tick, /checkPlace\.release\(mine\);[\s\S]*\n\t\tawait runMediaSweep\(env, r2State\);/);
});

test('#4321 an operator who set page versions on a direct site gets one line', async (t) => {
	const { pageVersionsOn: fresh } = await import('../page-versions.mjs?fresh');
	const lines = [];
	t.mock.method(console, 'log', (s) => lines.push(s));
	const env = { PAGE_CACHE_VERSIONS: 'on', MYSQL_TRANSPORT: 'direct' };
	fresh(env, {});
	fresh(env, {});
	assert.equal(lines.filter((l) => l.includes('page-versions')).length, 1, 'one line for each isolate, not one for each request');
});

// By name: a caller that hides a name on purpose (another alias, a computed property) is out of reach.
test('#4321 every user of the sweep, the gate and the direct connect is listed', () => {
	assert.deepEqual(Object.fromEntries(['runMediaSweep', 'uploadSweepThrottled', 'sweepUploadOrphans', 'sweepOnce', 'cronIdle', 'connectDirect', 'openLean'].map((w) => [w, uses(new RegExp(`\\b${w}\\b`, 'g'))])), {
		runMediaSweep: { 'index/object-request.mjs': 2, 'index/r2-ops.mjs': 2 },
		uploadSweepThrottled: { 'index/php-request.mjs': 2, 'index/r2-ops.mjs': 1 },
		sweepUploadOrphans: { 'upload-intent.mjs': 2 },
		sweepOnce: { 'index/r2-ops.mjs': 2, 'upload-intent.mjs': 1 },
		cronIdle: { 'index.js': 1, 'index/alarm-driver.mjs': 1, 'index/object-request.mjs': 1 },
		connectDirect: { 'mysql-lean-bridge.js': 2, 'mysql-transport.mjs': 1 },
		openLean: { 'mysql-lean-bridge.js': 4 },
	}, 'a new caller: count its connections in CHAINS');
});
