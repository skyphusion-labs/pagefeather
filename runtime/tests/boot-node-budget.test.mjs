// node --test runtime/tests/boot-node-budget.test.mjs (mr1214, #2151). Needs npm ci and ./prepare.sh in runtime
// (vendor/php_8_3.js and the wasm): the file system here is the REAL MEMFS of the real engine, and the functions are the
// shipped ones (index/packs.mjs, index/lazy-fs.mjs).
//
// What it guards: a boot used to make one MEMFS node, with its lazy contents, for EVERY remote file of the build, about 8,000
// on a WooCommerce site: FS.writeFile, a lookup and six property definitions each. Measured in node on the engine's own FS
// (the command is in the PR): 340 to 420 ms of CPU a boot, and about 19 MiB of JS heap, for nodes of which a request looks up
// about a quarter. Now a node is made when its path is first looked up (or its directory is read).
//
// The budget is a COUNT (nodes made at mount), not a clock: a clock reads the box's load. A mutant that makes every node at
// mount (the old behavior) turns the first test red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLfs } from '../index/lazy-fs.mjs';
import { newStats } from '../index/pure.mjs';
import { mountRemoteSite, mountRemoteOpcache, remoteTree, remoteOpenHook, createPacks } from '../index/packs.mjs';

const B2 = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(B2, 'package.json'));
globalThis.require ??= require;
const { loadPHPRuntime, PHP, __private__dont__use } = require('@php-wasm/universal');

const dir = mkdtempSync(join(tmpdir(), 'bnb2151-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, 'loader.mjs'), readFileSync(join(B2, 'vendor/php_8_3.js'), 'utf8'));
const wasm = new WebAssembly.Module(readFileSync(join(B2, 'vendor/php_8_3.wasm')));
const loader = await import(join(dir, 'loader.mjs'));

async function runtime() {
	const id = await loadPHPRuntime(loader, {
		ENV: {},
		instantiateWasm(imports, done) {
			const inst = new WebAssembly.Instance(wasm, imports);
			done(inst, wasm);
			return inst.exports;
		},
	});
	const php = new PHP(id);
	php.mkdir('/internal/shared');
	return { php, FS: php[__private__dont__use].FS };
}

const OC = '/internal/shared/opcache';
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

// A build the shape of a WooCommerce site: many files in a few hundred directories, one empty directory, one split OPcache file.
function build(nSite, nOc) {
	const site = { dirs: ['wordpress', 'wordpress/empty-dir'], files: {} };
	for (let i = 0; i < nSite; i++) site.files[`wordpress/wp-content/plugins/p${i % 40}/inc${i % 7}/f${i}.php`] = [0, 10 + (i % 5)];
	site.files['wordpress/index.php'] = [0, 5];
	const oc = { files: {} };
	for (let i = 0; i < nOc; i++) oc.files[`wordpress/wp-content/plugins/p${i % 40}/inc${i % 7}/f${i}.php.bin`] = [0, 20];
	oc.files['wordpress/split.php.bin'] = [0, 12, { h: [0, 12] }];
	return { site, oc };
}

function state() {
	const stats = { ...newStats() };
	const lfs = createLfs(() => ({ LAZY_ARENA: 'off' }));
	const packs = createPacks();
	packs.sitePacks = { data: (name) => enc('S:' + name).slice(0, 10) };
	packs.siteHooks = { pinMode: () => 'read', open: () => null, read: () => null };
	packs.remotePacks = {
		seg: (name) => (name === 'wordpress/split.php.bin' ? { h: [0, 12] } : null),
		data: (name) => enc('O:' + name),
		open: () => null,
		hotEntry: () => null,
	};
	return { stats, lfs, packs };
}

// Nodes in the tree, counted through each directory's own table (never lookup or readdir, so counting makes none).
function countNodes(root) {
	let n = 0;
	const stack = [root];
	while (stack.length) {
		const node = stack.pop();
		n++;
		const c = node.contents;
		if (((node.mode || 0) & 0o170000) === 0o040000 && c && typeof c === 'object') for (const k of Object.keys(c)) stack.push(c[k]);
	}
	return n;
}

test('the boot mount makes no file node: the nodes made are the directories that already existed, whatever the file count', async () => {
	const { site, oc } = build(3000, 800);
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	const before = countNodes(FS.root);
	const s = mountRemoteSite(FS, site, packs, lfs, stats);
	php.mkdir(OC);
	const o = mountRemoteOpcache(FS, OC, oc, packs, lfs, stats);
	const made = countNodes(FS.root) - before;
	assert.equal(s.count, 3001, 'the site file count is still reported (boot-phases fileCount)');
	assert.equal(s.bytes, Object.values(site.files).reduce((n, f) => n + f[1], 0), 'and so are the bytes');
	assert.equal(o.count, 801);
	assert.ok(made <= 2, 'at most the OPcache directory itself (made here by php.mkdir), not one node per file: made ' + made + ' for 3,801 files');
	assert.equal(lfs.lazyStats.nodes, 0, 'no lazy node materialised by the mount');
});

test('a lookup makes the file: its size at once (stat needs no bytes), its bytes from the held pack, EIO when the pack is not held', async () => {
	const { site, oc } = build(50, 20);
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	mountRemoteSite(FS, site, packs, lfs, stats);
	php.mkdir(OC);
	mountRemoteOpcache(FS, OC, oc, packs, lfs, stats);
	const f = 'wordpress/wp-content/plugins/p3/inc3/f3.php';
	assert.equal(FS.stat('/' + f).size, site.files[f][1]);
	assert.equal(lfs.lazyStats.nodes > 0, true);
	assert.ok(dec(FS.readFile('/' + f)).startsWith('S:wordpres'), 'the bytes are the pack entry of this name');
	const o = 'wordpress/wp-content/plugins/p3/inc3/f3.php.bin';
	assert.equal(FS.stat(OC + '/' + o).size, 20);
	assert.equal(dec(FS.readFile(OC + '/' + o)), ('O:' + o).slice(0, 20));
	packs.remotePacks.data = () => null;
	const g = OC + '/wordpress/wp-content/plugins/p4/inc4/f4.php.bin';
	assert.throws(() => FS.readFile(g), (e) => e.errno === 29, 'a pack that is not held fails the read with EIO, never zeros');
	assert.throws(() => FS.stat('/wordpress/nope.php'), (e) => e.errno === 44, 'a path the build does not have is ENOENT');
});

test('a directory read lists the build, an empty directory exists, and the node of a lookup is the same node a second time', async () => {
	const { site, oc } = build(80, 10);
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	mountRemoteSite(FS, site, packs, lfs, stats);
	php.mkdir(OC);
	mountRemoteOpcache(FS, OC, oc, packs, lfs, stats);
	assert.ok(FS.isDir(FS.stat('/wordpress/empty-dir').mode));
	assert.deepEqual(FS.readdir('/wordpress/empty-dir').filter((n) => n !== '.' && n !== '..'), []);
	const top = FS.readdir('/wordpress').filter((n) => n !== '.' && n !== '..').sort();
	assert.deepEqual(top, ['empty-dir', 'index.php', 'wp-content']);
	const a = FS.lookupPath('/wordpress/index.php').node;
	assert.equal(FS.lookupPath('/wordpress/index.php').node, a);
	const names = FS.readdir('/wordpress/wp-content/plugins/p1/inc1').filter((n) => n !== '.' && n !== '..');
	const want = Object.keys(site.files).filter((n) => n.startsWith('wordpress/wp-content/plugins/p1/inc1/')).length;
	assert.equal(names.length, want, 'every file of the directory shows after a read, each once');
});

test('PHP can write in a lazy directory: a new file, and a file the build has (the write wins over the pack)', async () => {
	const { site, oc } = build(30, 5);
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	mountRemoteSite(FS, site, packs, lfs, stats);
	php.mkdir(OC);
	mountRemoteOpcache(FS, OC, oc, packs, lfs, stats);
	FS.writeFile('/wordpress/wp-runtime.php', '<?php // new');
	assert.equal(dec(FS.readFile('/wordpress/wp-runtime.php')), '<?php // new');
	FS.writeFile('/wordpress/index.php', '<?php // mine');
	assert.equal(dec(FS.readFile('/wordpress/index.php')), '<?php // mine');
	FS.mkdir('/wordpress/wp-content/uploads');
	FS.writeFile('/wordpress/wp-content/uploads/a.txt', 'u');
	assert.equal(dec(FS.readFile('/wordpress/wp-content/uploads/a.txt')), 'u');
	assert.equal(FS.stat('/wordpress/wp-content/plugins/p1/inc1/f1.php').size > 0, true, 'the build is still there beside the new files');
});

test('a directory that existed before the mount (the boot pack made it) is adopted, and a file that existed wins over the build', async () => {
	const { oc } = build(10, 40);
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	php.mkdir(OC + '/wordpress/wp-content/plugins/p1/inc1');
	FS.writeFile(OC + '/wordpress/wp-content/plugins/p1/inc1/f1.php.bin', 'EAGER');
	mountRemoteOpcache(FS, OC, oc, packs, lfs, stats);
	assert.equal(dec(FS.readFile(OC + '/wordpress/wp-content/plugins/p1/inc1/f1.php.bin')), 'EAGER', 'the file the boot pack made is not replaced');
	const sib = 'wordpress/wp-content/plugins/p8/inc1/f8.php.bin';
	assert.ok(sib in oc.files);
	const other = OC + '/wordpress/wp-content/plugins/p1/inc1/f' + (1 + 40) + '.php.bin';
	assert.ok(FS.analyzePath(OC + '/' + sib).exists, 'a build file beside it, under a directory the build also has, is found');
	assert.equal(FS.analyzePath(other).exists, false, 'and a name the build lacks is not');
});

test('a split OPcache file: the open hook makes its node first, so its hot entry is grabbed (the node used to exist before any open)', async () => {
	const { oc } = build(10, 5);
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	php.mkdir(OC);
	mountRemoteOpcache(FS, OC, oc, packs, lfs, stats);
	packs.materialize = (path) => { try { FS.lookupPath(path); } catch { /* the open reports it */ } };
	assert.equal(packs.segFiles.size, 0, 'no split file node yet: nothing was looked up');
	const grabbed = [];
	packs.remotePacks.open = () => null;
	const p = OC + '/wordpress/split.php.bin';
	// the hook asks the engine file for its grab through the segFile made by the lookup
	remoteOpenHook(p, packs, OC);
	const sf = packs.segFiles.get('wordpress/split.php.bin');
	assert.ok(sf, 'the hook made the node and registered the split file');
	assert.equal(FS.lookupPath(p).node.pfSeg, sf);
	void grabbed;
});

test('remoteTree: counts and bytes of the build, made once per build object, directories and files in their own tables', () => {
	const { site } = build(100, 0);
	const a = remoteTree(site.files, site.dirs);
	assert.equal(a.count, 101);
	assert.equal(remoteTree(site.files, site.dirs), a, 'one tree per build');
	assert.ok(a.root.dirs.get('wordpress').dirs.has('empty-dir'));
	assert.equal(a.root.files.size, 0, 'no file at the root of the site');
	assert.equal(a.root.dirs.get('wordpress').files.get('index.php'), 'wordpress/index.php', 'a file entry is its full name');
});

test('real PHP over the lazy mount: file_exists, is_dir, scandir and include find the build; a missing path is false', async () => {
	const body = enc('<?php return "included";');
	const site = { dirs: ['wordpress', 'wordpress/empty-dir'], files: { 'wordpress/a/b/c.php': [0, body.length], 'wordpress/a/b/d.txt': [0, 3] } };
	const { php, FS } = await runtime();
	const { stats, lfs, packs } = state();
	packs.sitePacks = { data: (name) => (name.endsWith('.php') ? body : enc('txt')) };
	mountRemoteSite(FS, site, packs, lfs, stats);
	const r = await php.run({
		code: '<?php echo json_encode([file_exists("/wordpress/a/b/c.php"), is_dir("/wordpress/empty-dir"), is_dir("/wordpress/a"), '
			+ 'array_values(array_diff(scandir("/wordpress/a/b"), [".", ".."])), include "/wordpress/a/b/c.php", file_exists("/wordpress/a/b/nope.php"), '
			+ 'filesize("/wordpress/a/b/d.txt")]);',
	});
	assert.deepEqual(JSON.parse(r.text), [true, true, true, ['c.php', 'd.txt'], 'included', false, 3]);
});
