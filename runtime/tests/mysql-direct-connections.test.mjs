// #4321 (C17, #3748): the connections a direct MySQL site opens. Direct has no pool, so each one is a connect, a TLS
// handshake and a login. The PHP run holds one (#1087). Everything else is a mysqlOneShot caller, listed here: a new one
// fails the first test until it is counted here and on the provider page (deploy/azure-mysql/README.md).
import './require-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pageVersionsOn } from '../page-versions.mjs';
import { sweepUploadOrphans, MARKER_PREFIX, SWEEP_MAX } from '../upload-intent.mjs';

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

// Chains that can be in flight at the same time in one isolate. Each holds at most one connection at a time.
const CHAINS = {
	'the PHP run (PHP lock)': 1,
	'the upload sweep at the start of a media upload (index/r2-ops.mjs)': 1,
	'the cron tick: idle gate, then upload sweep (index/object-request.mjs)': 1,
	'the idle gate of the alarm (index/alarm-driver.mjs)': 1,
	'the page version read (index/page-cache.mjs): off on direct': 0,
};
// The written number. It is for one isolate: isolates cannot count each other, so only the database bounds a site (C17).
const AT_ONCE = 4;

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
	assert.equal(Object.values(CHAINS).reduce((a, b) => a + b, 0), AT_ONCE);
	const page = readFileSync(runtime + '../deploy/azure-mysql/README.md', 'utf8');
	assert.ok(page.includes(`at most ${AT_ONCE} connections at the same time`), 'the provider page states the number');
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
