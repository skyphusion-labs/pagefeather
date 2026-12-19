// node --test runtime/tests/packs.test.mjs (#2012)
// runtime/index/packs.mjs holds the wiring of the remote OPcache packs, the site packs, the boot packs and the hooks, moved out
// of index.js. index.js cannot be imported under node (it loads php-wasm); this module can. The pack store is a small stand-in with
// the methods the module calls (open, openCold, data, seg, ...); the lazy file system and the split file are the shipped ones.
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as packsMod from '../index/packs.mjs';
import {
	createPacks, remoteOpenHook, remoteCounters, remoteReadHook, fetchRemotePack, remoteSiteFile, remoteSegFile, remoteFile, loadBootPacks,
	dropBootPack, endPackRequest,
} from '../index/packs.mjs';
import { createLfs, evictLazy } from '../index/lazy-fs.mjs';
import { newStats } from '../index/pure.mjs';
import { createFetchBudget, createRemotePacks } from '../remote-packs.mjs';
import { engineSrc, engineModuleSrc } from './engine-src.mjs';

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const DIR = '/internal/shared/opcache';

function flatFS() {
	const nodes = new Map();
	return {
		nodes,
		unlinked: [],
		writeFile(path) { if (!nodes.has(path)) nodes.set(path, { stream_ops: { write() {} } }); },
		lookupPath: (path) => ({ node: nodes.get(path) }),
		unlink(path) { if (path.includes('bad')) throw new Error('gone'); this.unlinked.push(path); },
		ErrnoError: class extends Error { constructor(errno) { super('errno ' + errno); this.errno = errno; } },
	};
}
const state = () => ({ lfs: createLfs(() => ({ LAZY_ARENA: 'off' })), stats: { ...newStats() }, packs: createPacks() });
const quiet = async (fn) => {
	const e = console.error, l = console.log;
	const out = [];
	console.error = (s) => out.push(String(s));
	console.log = (s) => out.push(String(s));
	try { return [await fn(), out]; } finally { console.error = e; console.log = l; }
};

test('the module exports exactly the moved names', () => {
	assert.deepEqual(Object.keys(packsMod).sort(), [
		'bindPackStorage', 'createPacks', 'dropBootPack', 'endPackRequest', 'fetchRemotePack', 'loadBootPacks', 'mountRemoteOpcache', 'mountRemoteSite',
		'remoteCounters', 'remoteFile', 'remoteOpenHook', 'remoteReadHook', 'remoteSegFile', 'remoteSiteFile', 'remoteTree', 'storeDeltas',
	]);
});

test('createPacks: the starting values of the twelve fields, and a fresh state per call', () => {
	const a = createPacks();
	const b = createPacks();
	assert.deepEqual(Object.keys(a).sort(), ['bootPackPaths', 'fetchBudget', 'l1State', 'materialize', 'remotePacks', 'remoteState', 'segFiles', 'siteHooks', 'sitePacks', 'siteState', 'storage', 'storageOf']);
	for (const k of ['bootPackPaths', 'remotePacks', 'sitePacks', 'siteHooks', 'fetchBudget', 'materialize', 'storage', 'storageOf']) assert.equal(a[k], null, k);
	for (const k of ['siteState', 'remoteState', 'l1State']) assert.equal(a[k], 'none', k);
	assert.ok(a.segFiles instanceof Map);
	assert.notEqual(a.segFiles, b.segFiles);
});

test('remoteCounters: the counters of the stats it is given, no others', () => {
	const stats = { ...newStats(), rfN: 1, rfBytes: 2, rfMs: 3, rfFail: 4, rfCapped: 5, rsN: 6, rsBytes: 7, rsMs: 8, rsFail: 9, rsCapped: 10, rsRetry: 11, inflates: 99 };
	assert.deepEqual(remoteCounters(stats), { rfN: 1, rfBytes: 2, rfMs: 3, rfFail: 4, rfCapped: 5, rsN: 6, rsBytes: 7, rsMs: 8, rsFail: 9, rsCapped: 10, rsRetry: 11, psHit: 0, psPut: 0, psBad: 0 });
});

test('remoteOpenHook: an OPcache path asks the OPcache packs; any other path asks the site hooks; no packs, no wait', () => {
	const { packs } = state();
	assert.equal(remoteOpenHook(DIR + '/a.bin', packs, DIR), null, 'no remote packs');
	assert.equal(remoteOpenHook('wp-load.php', packs, DIR), null, 'no site hooks');
	const asked = [];
	packs.remotePacks = { open: (rel) => { asked.push(rel); return rel === 'held.bin' ? null : Promise.resolve(rel); } };
	packs.siteHooks = { open: (p) => 'site:' + p };
	assert.equal(remoteOpenHook(DIR + '/held.bin', packs, DIR), null);
	assert.ok(remoteOpenHook(DIR + '/cold.bin', packs, DIR) instanceof Promise);
	assert.deepEqual(asked, ['held.bin', 'cold.bin'], 'the path is cut to the name under the OPcache dir');
	assert.equal(remoteOpenHook('wp-load.php', packs, DIR), 'site:wp-load.php');
	assert.equal(remoteOpenHook(DIR, packs, DIR), 'site:' + DIR, 'the dir itself is not a pack file');
	assert.equal(remoteOpenHook(DIR + '/', packs, DIR), 'site:' + DIR + '/', 'nor is the dir with a slash and no name');
});

test('remoteOpenHook: a split file that is ready needs no pack; one that is not grabs its hot entry when the pack is held or arrives', async () => {
	const { packs } = state();
	const calls = [];
	const sf = (ready, label) => ({ ready: () => ready, grab: () => calls.push('grab:' + label) });
	packs.remotePacks = { open: (rel) => (rel === 'now.bin' ? null : Promise.resolve()) };
	packs.segFiles.set('ready.bin', sf(true, 'ready'));
	packs.segFiles.set('now.bin', sf(false, 'now'));
	packs.segFiles.set('later.bin', sf(false, 'later'));
	assert.equal(remoteOpenHook(DIR + '/ready.bin', packs, DIR), null);
	assert.equal(remoteOpenHook(DIR + '/now.bin', packs, DIR), null);
	assert.deepEqual(calls, ['grab:now']);
	await remoteOpenHook(DIR + '/later.bin', packs, DIR);
	assert.deepEqual(calls, ['grab:now', 'grab:later']);
});

test('remoteReadHook: a split file with a cold range waits for its cold pack, then fills; else the site hooks read', async () => {
	const { packs } = state();
	const log = [];
	packs.siteHooks = { read: (stream, kind) => 'site-read:' + kind };
	const warm = { pfSeg: { needsCold: () => false }, pfSegName: 'w' };
	assert.equal(remoteReadHook({ node: warm }, 'x', 0, 1, packs), null);
	const cold = { pfSeg: { needsCold: (p, l) => { log.push('needs:' + p + ':' + l); return true; }, fillCold: () => log.push('fill') }, pfSegName: 'c.bin' };
	packs.remotePacks = { openCold: (name) => { log.push('openCold:' + name); return Promise.resolve(); } };
	await remoteReadHook({ node: cold }, 'x', 5, 7, packs);
	assert.deepEqual(log, ['needs:5:7', 'openCold:c.bin', 'fill']);
	packs.remotePacks = { openCold: () => null }; // the pack is held already: fill now, no wait
	log.length = 0;
	assert.equal(remoteReadHook({ node: cold }, 'x', 0, 1, packs), null);
	assert.deepEqual(log, ['needs:0:1', 'fill']);
	assert.equal(remoteReadHook({ node: {} }, 'php', 0, 1, packs), 'site-read:php', 'not a split file: the site hooks');
	assert.equal(remoteReadHook(null, 'php', 0, 1, packs), 'site-read:php');
	packs.siteHooks = null;
	assert.equal(remoteReadHook(null, 'php', 0, 1, packs), null, 'no site hooks: no wait');
});

test('fetchRemotePack: asks the assets binding at /_pf/<id>/<name> for the build it is given; a refusal throws; REMOTE_TRACE names the pack', async () => {
	const urls = [];
	const ENV = { ASSETS: { fetch: async (req) => { urls.push(req.url); return req.url.endsWith('/bad') ? new Response('no', { status: 404 }) : new Response(new Uint8Array([1, 2, 3])); } } };
	assert.deepEqual([...await fetchRemotePack('p1', ENV, { id: 'oc9' }, { id: 'st7' })], [1, 2, 3]);
	assert.deepEqual([...await fetchRemotePack('p2', ENV, null, { id: 'st7' })], [1, 2, 3], 'the OPcache id first, else the site id');
	assert.deepEqual(urls, ['https://assets.local/_pf/oc9/p1', 'https://assets.local/_pf/st7/p2']);
	await assert.rejects(fetchRemotePack('bad', ENV, { id: 'oc9' }, null), /bad answered 404/);
	const [, out] = await quiet(() => fetchRemotePack('p3', { ...ENV, REMOTE_TRACE: 'on' }, { id: 'oc9' }, null));
	assert.deepEqual(out, ['{"m":"rfetch","pack":"p3"}']);
});

test('remoteFile: a node of the right size whose bytes come from the held pack; a pack not held fails the read with EIO', () => {
	const { lfs, stats, packs } = state();
	const FS = flatFS();
	let held = true;
	packs.remotePacks = { seg: () => null, data: (name, out) => (held ? enc('compiled ' + name) : null) };
	remoteFile(FS, DIR + '/a.bin', 'a.bin', 10, packs, lfs, stats);
	const node = FS.nodes.get(DIR + '/a.bin');
	assert.equal(node.usedBytes, 10, 'the size is known without a fetch');
	assert.equal(dec(node.contents), 'compiled a.bin');
	assert.equal(stats.inflates, 1);
	held = false;
	remoteFile(FS, DIR + '/b.bin', 'b.bin', 10, packs, lfs, stats);
	assert.throws(() => FS.nodes.get(DIR + '/b.bin').contents, (e) => e.errno === 29);
});

test('remoteFile: a name with a segment table is a split file (remoteSegFile), registered on packs.segFiles', () => {
	const { lfs, stats, packs } = state();
	const FS = flatFS();
	const head = enc('HEADHEADHEAD');
	packs.remotePacks = { seg: (name) => (name === 'split.bin' ? { h: [0, 12] } : null), data: () => head };
	remoteFile(FS, DIR + '/split.bin', 'split.bin', 12, packs, lfs, stats);
	const node = FS.nodes.get(DIR + '/split.bin');
	assert.ok(packs.segFiles.has('split.bin'));
	assert.equal(node.pfSeg, packs.segFiles.get('split.bin'));
	assert.equal(node.pfSegName, 'split.bin');
	assert.equal(node.usedBytes, 12);
	assert.throws(() => node.contents, (e) => e.errno === 29, 'a whole-file read has no honest answer');
	assert.throws(() => { node.contents = 1; }, (e) => e.errno === 13);
	const buf = new Uint8Array(12);
	assert.equal(node.stream_ops.read({}, buf, 0, 12, 0), 12);
	assert.equal(dec(buf), 'HEADHEADHEAD');
	assert.throws(() => node.stream_ops.write(), (e) => e.errno === 13, 'a packed file is never rewritten in place');
	// the split file's copy is noted on the lazy file system's state, and evictLazy drops it
	assert.equal(lfs.inflated.size, 1);
	assert.equal(stats.inflates, 1);
	evictLazy(lfs, packs);
	assert.equal(lfs.inflated.size, 0);
	assert.equal(node.stream_ops.read({}, buf, 0, 12, 0), 12);
	assert.equal(stats.inflates, 2, 'the head is read from its pack again');
});

test('remoteSegFile called directly takes the same arguments remoteFile passes', () => {
	const { lfs, stats, packs } = state();
	const FS = flatFS();
	packs.remotePacks = { data: () => enc('0123456789') };
	remoteSegFile(FS, '/f', 'f', 10, { h: [0, 10] }, packs, lfs, stats);
	assert.equal(packs.segFiles.size, 1);
});

test('remoteSiteFile: pinned by the hooks mode, so no evict drops it while open; not held: EIO', () => {
	const { lfs, stats, packs } = state();
	const FS = flatFS();
	const asked = [];
	packs.siteHooks = { pinMode: (name) => { asked.push(name); return 'open'; } };
	let held = true;
	packs.sitePacks = { data: (name) => (held ? enc('site ' + name) : null) };
	remoteSiteFile(FS, '/wp/a.php', 'wp/a.php', 10, packs, lfs, stats);
	assert.deepEqual(asked, ['wp/a.php']);
	const node = FS.nodes.get('/wp/a.php');
	assert.equal(node.usedBytes, 10);
	const stream = {};
	node.stream_ops.open(stream); // the pin: inflates now, from the held pack
	assert.equal(stream.pfPinned, true);
	assert.equal(lfs.inflateArena, null, 'a pinned file never lives in the arena');
	evictLazy(lfs, packs);
	assert.equal(dec(node.pfHeld()), 'site wp/a.php', 'still held after an evict');
	node.stream_ops.close(stream);
	assert.equal(stream.pfPinned, false, 'the close releases the pin');
	held = false;
	remoteSiteFile(FS, '/wp/b.php', 'wp/b.php', 10, packs, lfs, stats);
	assert.throws(() => FS.nodes.get('/wp/b.php').contents, (e) => e.errno === 29);
});

const BOOT = { id: 'b1', chunks: ['c0', 'c1'], chunkBytes: [3, 4] };
test('loadBootPacks: the chunks of the boot pack from the assets binding, and the state says so', async () => {
	const { packs } = state();
	const urls = [];
	const ENV = { ASSETS: { fetch: async (req) => { urls.push(req.url); return new Response(new Uint8Array(req.url.endsWith('c0') ? 3 : 4)); } } };
	const [got, out] = await quiet(() => loadBootPacks(ENV, BOOT, packs));
	assert.deepEqual(got.map((b) => b.length), [3, 4]);
	assert.deepEqual(urls, ['https://assets.local/_pf/b1/c0', 'https://assets.local/_pf/b1/c1']);
	assert.match(packs.l1State, /^assets 0KiB \d+ms$/);
	assert.match(out[0], /"m":"l1","source":"assets","chunks":2/);
});

test('loadBootPacks: a wrong length, a refusal, no binding and the forced no-pack path each answer [] and say why', async () => {
	const cases = [
		['wrong length', { ASSETS: { fetch: async () => new Response(new Uint8Array(9)) } }, 'fallback:compile:assets-failed'],
		['refused', { ASSETS: { fetch: async () => new Response('no', { status: 500 }) } }, 'fallback:compile:assets-failed'],
		['no binding', {}, 'fallback:compile:no-assets-binding'],
		['forced', { ASSETS: { fetch: async () => { throw new Error('must not be asked'); } }, OPCACHE_BOOT_SOURCE: 'none' }, 'fallback:compile:forced'],
	];
	for (const [label, ENV, want] of cases) {
		const { packs } = state();
		const [got, out] = await quiet(() => loadBootPacks(ENV, BOOT, packs));
		assert.deepEqual(got, [], label);
		assert.equal(packs.l1State, want, label);
		assert.match(out[0], /"m":"l1","fallback":"compile"/, label);
	}
	const { packs } = state();
	const [got] = await quiet(() => loadBootPacks({ ASSETS: { fetch: async () => new Response(new Uint8Array(3)) } }, { id: 'o', chunks: ['c'] }, packs));
	assert.equal(got.length, 1, 'an index with no chunkBytes is not length-checked');
});

test('dropBootPack: unlinks the boot files and forgets them; a lazy-body build keeps the files; nothing to drop is a no-op', () => {
	const FS = flatFS();
	const packs = createPacks();
	dropBootPack(FS, packs, { lazy: false });
	assert.deepEqual(FS.unlinked, []);
	packs.bootPackPaths = ['/a', '/bad', '/c'];
	dropBootPack(FS, packs, { lazy: false });
	assert.deepEqual(FS.unlinked, ['/a', '/c'], 'a file already gone is skipped');
	assert.equal(packs.bootPackPaths, null);
	packs.bootPackPaths = ['/a', '/c'];
	FS.unlinked.length = 0;
	dropBootPack(FS, packs, { lazy: true });
	assert.deepEqual(FS.unlinked, [], 'lazy bodies still read from these files (#1556)');
	assert.equal(packs.bootPackPaths, null, 'but the list is forgotten');
	packs.bootPackPaths = ['/z'];
	dropBootPack(FS, packs, null);
	assert.deepEqual(FS.unlinked, ['/z'], 'no boot index: the files go');
});

// A dropped argument at a call site is not an undefined name, so the undef check cannot see it (#2012). Each call of index.js into
// this module is pinned here, by count.
test('index.js: every call into the packs passes the state it needs', () => {
	const src = engineSrc();
	const count = (re) => (src.match(re) || []).length;
	assert.equal(count(/^const packs = createPacks\(\);/gm), 1, 'one state, made once');
	assert.equal(count(/(?<!function )\bremoteCounters\(stats\)/g), 3, 'the boot start, the boot end and a request start');
	assert.equal(count(/\bremoteCounters\(\)/g), 0);
	assert.equal(count(/\bmountRemoteSite\(FS, SITE_REMOTE, packs, lfs, stats\);/g), 1, 'the site nodes are a lazy mount (mr1214, #2151)');
	assert.equal(count(/\bmountRemoteOpcache\(FS, OPCACHE_DIR, OPCACHE_REMOTE, packs, lfs, stats\)/g), 1);
	assert.equal(count(/(?<!function )\b(?:remoteSiteFile|remoteFile)\(/g), 0, 'no per-file node loop at boot (mr1214, #2151)');
	assert.equal(count(/\bawait loadBootPacks\(ctx\.env, OPCACHE_BOOT, packs\)/g), 1);
	assert.equal(count(/\bdropBootPack\(php\[__private__dont__use\]\.FS, packs, OPCACHE_BOOT\);/g), 1, 'handleInner; runCron is in cron.mjs');
	assert.equal(count(/\bdropBootPack\(php\[x\.PRIVATE\]\.FS, x\.packs, x\.OPCACHE_BOOT\);/g), 1, 'runCron, with the state from cronCtx');
	assert.equal(count(/\bdropBootPack\(php\[__private__dont__use\]\.FS\)/g), 0);
	assert.equal(count(/pagefeatherOpen: \(path\) => remoteOpenHook\(path, packs, OPCACHE_DIR\)/g), 1);
	assert.equal(count(/pagefeatherRead: \(stream, kind, position, length\) => remoteReadHook\(stream, kind, position, length, packs\)/g), 1);
	assert.equal(count(/fetchPack: \(name\) => fetchRemotePack\(name, ctx\.env, OPCACHE_REMOTE, SITE_REMOTE\)/g), 2, 'the OPcache packs and the site packs');
	assert.equal(count(/fetchPack: fetchRemotePack\b/g), 0);
	// the nine fields live on the object and nowhere else: a bare name would be an undefined name (the undef check), a stale local
	// copy would be a second state; boot writes each through `packs.`
	for (const f of ['bootPackPaths', 'remotePacks', 'sitePacks', 'siteHooks', 'fetchBudget', 'siteState', 'remoteState', 'l1State']) {
		assert.ok(count(new RegExp('\\bpacks\\.' + f + ' = ', 'g')) >= 1, 'boot or a pack function writes packs.' + f);
		assert.equal(count(new RegExp('(?<![\\w.$\'])' + f + ' = ', 'g')), 0, 'no bare ' + f + ' is assigned');
	}
});

test("an abandoned run cannot end the next run's pack fetch", async () => {
	const packs = createPacks();
	const bytes = new Uint8Array([1, 2, 3]);
	const sha256 = createHash('sha256').update(bytes).digest('hex');
	let deliver;
	packs.fetchBudget = createFetchBudget();
	packs.remotePacks = createRemotePacks({
		index: { id: 'epoch', packs: [{ name: 'pack.zip', bytes: bytes.length, sha256 }], files: { entry: [0, 3] } },
		stats: {}, budget: packs.fetchBudget, ahead: 0,
		fetchPack: () => new Promise((resolve) => { deliver = resolve; }),
		parse: (data) => [{ name: 'entry', data: () => data }],
	});
	const pending = packs.remotePacks.open('entry');
	endPackRequest(packs, 0, 1);
	deliver(bytes);
	await pending;
	assert.deepEqual(packs.remotePacks.data('entry'), bytes);
	assert.equal(packs.fetchBudget.n, 1);
	endPackRequest(packs, 1, 1);
	assert.equal(packs.remotePacks.data('entry'), null);
	assert.equal(packs.fetchBudget.n, 0);
});

test('pagefeather#3221 (REVIEW-3255-ERNST F2): packs.storage is set only by bindPackStorage, and that only inside the PHP lock', async () => {
	// The whole engine through the helper (index.js and every index/*.mjs, #1994), then the modules that must hold the lines.
	const all = engineSrc();
	const writes = /packs\.storage\s*=[^=]/g;
	assert.equal((all.match(writes) || []).length, 1, 'one writer of packs.storage in the engine');
	assert.equal((engineModuleSrc('packs').match(writes) || []).length, 1, 'and it is index/packs.mjs');
	const call = /bindPackStorage\((?!packs, ctx\) \{)/g;
	assert.equal((all.match(call) || []).length, 2, 'two callers in the engine');
	for (const [name, open] of [['cron', 'return x.withPhp(async () => {'], ['object-request', 'const objectRun = await withPhp(async () => {']]) {
		const s = engineModuleSrc(name);
		const at = [...s.matchAll(call)].map((m) => m.index);
		const lock = s.indexOf(open);
		assert.equal(at.length, 1, 'index/' + name + '.mjs calls bindPackStorage once');
		assert.ok(lock > 0 && at[0] > lock && at[0] - lock < 400, 'index/' + name + '.mjs: bindPackStorage is the first lines of the PHP lock callback');
	}
});
