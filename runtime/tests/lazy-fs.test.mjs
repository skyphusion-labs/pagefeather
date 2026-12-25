// node --test runtime/tests/lazy-fs.test.mjs (#2012)
// runtime/index/lazy-fs.mjs holds the lazy file system that was moved out of index.js: the inflate arena, the lazy node, the
// inflate cache and its bound, and the lazy zip mount. index.js cannot be imported under node (it loads php-wasm); this module can.
// The zip is a real fflate zip; the file system is a small stand-in for MEMFS (mknod, lookup, readdir, rmdir, rename); the
// functions are the shipped ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import * as lazyFs from '../index/lazy-fs.mjs';
import {
	createLfs, arenaOn, getArena, tracing, evictLazy, noteInflated, attachLazyContents, lazyFile, lazyOpsFor, makeLazyDir, mountLazyZip,
} from '../index/lazy-fs.mjs';
import { newStats, zipEntries } from '../index/pure.mjs';
import { engineSrc } from './engine-src.mjs';

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const stat0 = () => ({ ...newStats() });

// A stand-in for the part of MEMFS that the lazy mount uses.
function fakeFS() {
	const base = {
		mknod(parent, name, mode) {
			const node = { name, mode, node_ops: base, parent, children: new Map() };
			parent.children.set(name, node);
			return node;
		},
		lookup(parent, name) {
			const n = parent.children.get(name);
			if (!n) throw new Error('ENOENT ' + name);
			return n;
		},
		readdir(node) { return ['.', '..', ...node.children.keys()]; },
		rmdir(parent, name) { parent.children.delete(name); },
		rename() {},
	};
	const root = { name: '', mode: 0o40755, node_ops: base, children: new Map() };
	const written = new Map();
	return {
		base, root, written,
		lookupPath: () => ({ node: root }),
		lookupNode: (parent, name) => base.lookup(parent, name),
		writeFile(path) { written.set(path, true); },
	};
}
// A flat file system for lazyFile and the remote files: one node per path.
function flatFS() {
	const nodes = new Map();
	const FS = {
		nodes,
		writeFile(path) { if (!nodes.has(path)) nodes.set(path, {}); },
		lookupPath: (path) => ({ node: nodes.get(path) }),
		ErrnoError: class extends Error { constructor(errno) { super('errno ' + errno); this.errno = errno; } },
	};
	return FS;
}

const BIG = 'abcdefghij'.repeat(200); // 2000 bytes, deflates well
const zip = zipSync({
	'wordpress/index.php': enc('<?php echo 1;'),
	'wordpress/big.php': enc(BIG),
	'wordpress/wp-includes/a.php': enc('<?php // a'),
	'plain.txt': [enc('stored, not deflated'), { level: 0 }],
});

test('the module exports exactly the moved names', () => {
	assert.deepEqual(Object.keys(lazyFs).sort(), [
		'arenaOn', 'attachLazyContents', 'createLfs', 'evictLazy', 'freshTree', 'getArena', 'lazyFile', 'lazyOpsFor', 'makeLazyDir', 'mountLazyTree',
		'mountLazyZip', 'noteInflated', 'tracing',
	]);
});

test('createLfs: the 2 MiB default, a fresh state per call, and the env accessor is the one given', () => {
	const env = { A: 1 };
	const a = createLfs(() => env);
	const b = createLfs(() => ({}));
	assert.equal(a.LAZY_CACHE_BYTES, 2 * 1024 * 1024);
	assert.equal(a.inflateArena, null);
	assert.equal(a.inflatedBytes, 0);
	assert.equal(a.inflated.size, 0);
	assert.deepEqual(a.lazyStats, { nodes: 0 });
	assert.equal(a.env(), env);
	assert.notEqual(a.inflated, b.inflated);
	assert.notEqual(a.lazyStats, b.lazyStats);
	assert.notEqual(a.fileTrace, b.fileTrace);
	assert.notEqual(a.lazyOpsCache, b.lazyOpsCache);
});

test('arenaOn: on unless LAZY_ARENA is "off"; tracing: on only for FILE_TRACE "on"; both take the env given', () => {
	assert.equal(arenaOn(undefined), true);
	assert.equal(arenaOn({}), true);
	assert.equal(arenaOn({ LAZY_ARENA: 'maybe' }), true);
	assert.equal(arenaOn({ LAZY_ARENA: 'off' }), false);
	assert.equal(tracing(undefined), false);
	assert.equal(tracing({}), false);
	assert.equal(tracing({ FILE_TRACE: 'off' }), false);
	assert.equal(tracing({ FILE_TRACE: 'on' }), true);
});

test('getArena: made once, sized by LAZY_ARENA_MB when 1 to 64, else by LAZY_CACHE_BYTES; the state holds it', () => {
	const lfs = createLfs(() => ({}));
	const a = getArena({}, lfs);
	assert.equal(a.size, 2 * 1024 * 1024, 'the cache bound is the default size');
	assert.equal(getArena({ LAZY_ARENA_MB: '8' }, lfs), a, 'a second call returns the same arena');
	assert.equal(lfs.inflateArena, a);
	const sized = (env, bytes) => { const l = createLfs(() => env); l.LAZY_CACHE_BYTES = bytes; return getArena(env, l).size; };
	assert.equal(sized({ LAZY_ARENA_MB: '4' }, 99), 4 * 1048576);
	assert.equal(sized({ LAZY_ARENA_MB: '0' }, 77), 77, 'below 1 MiB: the cache bound');
	assert.equal(sized({ LAZY_ARENA_MB: '65' }, 77), 77, 'above 64 MiB: the cache bound');
	assert.equal(sized({ LAZY_ARENA_MB: 'x' }, 77), 77, 'not a number: the cache bound');
	assert.equal(sized(undefined, 77), 77, 'no env: the cache bound');
});

test('mountLazyZip: nothing is made at mount; a lookup makes the node, and a read inflates it', () => {
	const FS = fakeFS();
	const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
	const stats = stat0();
	mountLazyZip(FS, '/', zip, lfs, stats);
	assert.equal(FS.root.children.size, 0, 'no node at mount');
	assert.equal(lfs.lazyStats.nodes, 0);
	assert.ok(FS.root.lazyIndex, 'the root carries the index');
	const wp = FS.root.node_ops.lookup(FS.root, 'wordpress');
	assert.equal(wp.mode, 0o40755);
	assert.equal(lfs.lazyStats.nodes, 1, 'the directory counts');
	const big = wp.node_ops.lookup(wp, 'big.php');
	assert.equal(lfs.lazyStats.nodes, 2);
	assert.equal(big.usedBytes, BIG.length, 'the size is known without inflating');
	assert.equal(stats.inflates, 0);
	assert.equal(dec(big.contents), BIG);
	assert.equal(stats.inflates, 1, 'the first read inflated it');
	assert.equal(stats.inflateBytes, BIG.length);
	assert.equal(lfs.inflated.size, 1, 'and the cache holds it');
	assert.equal(lfs.inflatedBytes, BIG.length);
	assert.equal(dec(big.contents), BIG, 'a second read is the held copy');
	assert.equal(stats.inflates, 1);
});

test('mountLazyZip: readdir makes every child; a name is in the index or a node, never both; the other ops are the base', () => {
	const FS = fakeFS();
	const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
	const stats = stat0();
	mountLazyZip(FS, '/', zip, lfs, stats);
	const names = FS.root.node_ops.readdir(FS.root);
	assert.deepEqual(names.sort(), ['.', '..', 'plain.txt', 'wordpress']);
	assert.equal(FS.root.lazyIndex.files.size, 0);
	assert.equal(FS.root.lazyIndex.dirs.size, 0);
	const wp = FS.root.children.get('wordpress');
	assert.deepEqual(wp.node_ops.readdir(wp).sort(), ['.', '..', 'big.php', 'index.php', 'wp-includes']);
	const before = lfs.lazyStats.nodes;
	assert.equal(FS.root.node_ops.lookup(FS.root, 'plain.txt'), FS.root.children.get('plain.txt'));
	assert.equal(lfs.lazyStats.nodes, before, 'a second lookup of a made node makes none');
	assert.throws(() => FS.root.node_ops.lookup(FS.root, 'nope'), /ENOENT/, 'a name in neither falls to the base');
	assert.equal(FS.root.node_ops.rename(FS.root, FS.root, 'wordpress'), undefined);
	FS.root.node_ops.rmdir(FS.root, 'wordpress');
	assert.equal(FS.root.children.has('wordpress'), false, 'rmdir goes to the base after the children are made');
});

test('makeLazyDir and lazyOpsFor: the ops are made once per base ops and marked; a marked dir is not wrapped again', () => {
	const FS = fakeFS();
	const lfs = createLfs(() => ({}));
	const stats = stat0();
	const node = { node_ops: FS.base };
	makeLazyDir(FS, node, { dirs: new Map(), files: new Map() }, null, lfs, stats);
	assert.ok(lfs.isLazyOps.has(node.node_ops));
	assert.equal(lazyOpsFor(FS.base, FS, null, lfs, stats), node.node_ops, 'the cache answers for the same base');
	const ops = node.node_ops;
	makeLazyDir(FS, node, { dirs: new Map(), files: new Map() }, null, lfs, stats);
	assert.equal(node.node_ops, ops, 'already lazy ops: left as they are');
	assert.equal(lfs.lazyOpsCache.get(FS.base), ops);
});

test('lazyFile: size at once, bytes on first read; a stored entry and a deflated entry both read back', () => {
	for (const entry of zipEntries(zip).filter((e) => !e.name.endsWith('/'))) {
		const FS = flatFS();
		const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
		const stats = stat0();
		lazyFile(FS, '/' + entry.name, entry, 'site', lfs, stats);
		const node = FS.nodes.get('/' + entry.name);
		assert.equal(node.usedBytes, entry.size, entry.name);
		assert.equal(stats.inflates, 0);
		assert.equal(node.contents.length, entry.size);
		assert.equal(stats.inflates, 1, entry.name);
	}
});

test('the arena: with it on (the default) an inflate lands in the arena, counts, and evictLazy empties it', () => {
	const FS = flatFS();
	const lfs = createLfs(() => ({}));
	const stats = stat0();
	const big = zipEntries(zip).find((e) => e.name === 'wordpress/big.php');
	lazyFile(FS, '/big', big, null, lfs, stats);
	const node = FS.nodes.get('/big');
	assert.equal(dec(node.contents), BIG);
	assert.ok(lfs.inflateArena, 'the arena was made');
	assert.equal(lfs.inflateArena.counts.allocs, 1);
	assert.equal(lfs.inflated.size, 0, 'an arena inflate is not in the cache map (the arena evicts it)');
	assert.equal(stats.inflates, 1);
	assert.equal(stats.inflateBytes, BIG.length);
	assert.equal(lfs.inflateArena.liveCount(), 1);
	evictLazy(lfs, { segFiles: new Map() });
	assert.equal(lfs.inflateArena.liveCount(), 0);
	assert.equal(dec(node.contents), BIG, 'read again after the evict: inflated again');
	assert.equal(stats.reinflates, 1, 'and counted as a re-inflate');
});

test('the env accessor is read when the file is read, not when it is made', () => {
	let env = {};
	const lfs = createLfs(() => env);
	const FS = flatFS();
	const stats = stat0();
	const big = zipEntries(zip).find((e) => e.name === 'wordpress/big.php');
	lazyFile(FS, '/big', big, null, lfs, stats);
	env = { LAZY_ARENA: 'off' }; // changed after the node was made
	void FS.nodes.get('/big').contents;
	assert.equal(lfs.inflateArena, null, 'the read saw LAZY_ARENA=off: no arena');
	assert.equal(lfs.inflated.size, 1, 'the cache map holds it instead');
});

test('the inflate cache bound: past LAZY_CACHE_BYTES the oldest copy is dropped, and its next read is a re-inflate', () => {
	const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
	lfs.LAZY_CACHE_BYTES = 3000;
	const stats = stat0();
	const FS = flatFS();
	const nodes = ['a', 'b', 'c'].map((k) => {
		const data = enc(k.repeat(2000));
		lazyFile(FS, '/' + k, { size: data.length, data: () => data.slice() }, null, lfs, stats);
		return FS.nodes.get('/' + k);
	});
	void nodes[0].contents;
	assert.equal(lfs.inflatedBytes, 2000);
	void nodes[1].contents; // 4000 > 3000: the oldest (a) goes
	assert.equal(lfs.inflatedBytes, 2000);
	assert.equal(lfs.inflated.size, 1);
	assert.equal(stats.inflates, 2);
	void nodes[0].contents; // a again: a re-inflate, and b goes
	assert.equal(stats.reinflates, 1);
	assert.equal(stats.inflates, 3);
	assert.equal(lfs.inflated.size, 1);
	assert.equal(lfs.inflatedBytes, 2000);
});

test('noteInflated: counts, holds, and never drops the copy it was just given', () => {
	const lfs = createLfs(() => ({}));
	lfs.LAZY_CACHE_BYTES = 10;
	const stats = stat0();
	let dropped = 0;
	const drop = () => { dropped++; };
	noteInflated(drop, 50, lfs, stats);
	assert.equal(stats.inflates, 1);
	assert.equal(stats.inflateBytes, 50);
	assert.equal(dropped, 0, 'the one over the bound is the new one: kept');
	assert.equal(lfs.inflatedBytes, 50);
	const drop2 = () => { dropped += 10; };
	noteInflated(drop2, 5, lfs, stats);
	assert.equal(dropped, 1, 'the older one went');
	assert.equal(lfs.inflated.size, 1);
	assert.equal(lfs.inflatedBytes, 5);
});

test('evictLazy: drops every inflated copy, evicts each split file of packs, resets the count; a written file is kept', () => {
	const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
	const stats = stat0();
	const FS = flatFS();
	const data = enc('x'.repeat(100));
	lazyFile(FS, '/r', { size: 100, data: () => data.slice() }, null, lfs, stats);
	lazyFile(FS, '/w', { size: 100, data: () => data.slice() }, null, lfs, stats);
	const r = FS.nodes.get('/r');
	const w = FS.nodes.get('/w');
	void r.contents;
	w.contents = enc('mine'); // PHP wrote it
	void w.contents;
	assert.equal(lfs.inflated.size, 1);
	let evicted = 0;
	const packs = { segFiles: new Map([['x', { evict() { evicted++; } }], ['y', { evict() { evicted++; } }]]) };
	evictLazy(lfs, packs);
	assert.equal(evicted, 2);
	assert.equal(lfs.inflated.size, 0);
	assert.equal(lfs.inflatedBytes, 0);
	assert.equal(dec(w.contents), 'mine', 'a written file survives the evict');
	assert.equal(stats.inflates, 1);
	void r.contents;
	assert.equal(stats.inflates, 2, 'a read file is inflated again');
	assert.equal(stats.reinflates, 1);
});

test('attachLazyContents: a write replaces the lazy contents and counts', () => {
	const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
	const stats = stat0();
	const writes = [];
	const node = { stream_ops: { write(stream, buffer, offset, length) { writes.push(length); return length; } } };
	attachLazyContents(node, 4, () => enc('abcd'), { src: 'opcache', path: '/p' }, lfs, stats);
	node.stream_ops.write({}, enc('zz'), 0, 2, 0);
	assert.equal(stats.lazyWrites, 1);
	assert.equal(stats.opRewrites, 1, 'a packed opcache file rewritten is counted');
	assert.deepEqual(writes, [2]);
	assert.equal(dec(node.contents), 'abcd', 'the private copy was taken before the write');
	assert.equal(node.pfHeld().length, 4);
});

test('FILE_TRACE=on: a read and an open are noted on the state trace, each once per request; off: nothing', () => {
	for (const on of [false, true]) {
		const lfs = createLfs(() => (on ? { FILE_TRACE: 'on', LAZY_ARENA: 'off' } : { LAZY_ARENA: 'off' }));
		const stats = stat0();
		lfs.fileTrace.begin({ cls: 'front' });
		const node = { stream_ops: { open() {} } };
		attachLazyContents(node, 3, () => enc('abc'), { src: 'site', path: '/a.php' }, lfs, stats);
		node.stream_ops.open({});
		void node.contents;
		const rec = lfs.fileTrace.end({ status: 200 });
		assert.deepEqual(rec.reads.map(([k]) => k), on ? ['site-open:/a.php', 'site:/a.php'] : [], on ? 'on' : 'off');
	}
});

// A dropped argument at a call site is not an undefined name, so the undef check cannot see it (#2012). Each call of index.js into
// this module is pinned here, by count.
test('index.js: every call into the lazy file system passes the state it needs', () => {
	const src = engineSrc();
	const count = (re) => (src.match(re) || []).length;
	assert.equal(count(/^const lfs = createLfs\(\(\) => ENV\);/gm), 1, 'one state, made once, with the live ENV as its accessor');
	assert.equal(count(/\bevictLazy\(lfs, packs\);/g), 1, 'handleInner; runCron is in cron.mjs');
	assert.equal(count(/\bevictLazy\(x\.lfs, x\.packs\);/g), 1, 'runCron, with the state from cronCtx');
	assert.equal(count(/\bevictLazy\(\)(?! drops)/g), 0, 'no call without the state (a comment names it)');
	assert.equal(count(/\btracing\(workerState\.ENV\)/g), 3, 'the trace route, the begin and the end of a request');
	assert.equal(count(/\btracing\(\)/g), 0);
	assert.equal(count(/\blazyFile\(FS, full, e, '(?:site|opcache)', lfs, stats\);/g), 3);
	assert.equal(count(/\blazyFile\(FS, full, e, '[a-z]+'\);/g), 0);
	assert.equal(count(/\bmountLazyZip\(FS, '\/', new Uint8Array\(siteZip\), lfs, stats\);/g), 1);
	assert.equal(count(/\blfs\.LAZY_CACHE_BYTES = Math\.max\(1, mb\)/g), 1, 'boot sets the bound on the state');
	assert.equal(count(/\blfs\.fileTrace\.(?:drain|begin|end)\(/g), 3);
	assert.equal(count(/\blfs\.inflateArena \? \{ arena|ae: lfs\.inflateArena \?/g), 3, 'the ledger reads the arena from the state');
	// each file node that attachLazyContents makes gets the state and the stats, whoever calls it
	for (const [who, text] of [
		['lazyFile', "src ? { src, path } : null, lfs, stats);"],
		['the lazy mount', "(out) => lazyEntryData(store.zip, store.dv, p, out), undefined, lfs, stats);"],
		['remoteSiteFile', "pin: packs.siteHooks.pinMode(name) }, lfs, stats);"],
		['remoteFile', "{ src: 'opcache', path }, lfs, stats);"],
	]) assert.equal(src.split(text).length - 1, 1, who + ' passes lfs and stats');
	assert.equal(count(/(?<!function )\bnoteInflated\((?:drop, contents\.length|drop, bytes), lfs, stats\)/g), 2, 'a node read, and a split file');
});

test('a whole read after MEMFS truncation needs no remote pack (#4499)', () => {
	const node = {};
	attachLazyContents(node, 12, () => assert.fail('pack is absent'),
		{ src: 'site', path: '/a.php', pin: 'read' }, createLfs(() => ({})), stat0());
	// MEMFS.resizeFileStorage clears the buffer and length at size zero.
	node.contents = null;
	node.usedBytes = 0;
	assert.deepEqual(node.contents, new Uint8Array(0));
	assert.equal(node.pfWritten(), true);
});
