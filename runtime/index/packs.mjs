import { createSegFile } from '../remote-segments.mjs';
import { attachLazyContents, noteInflated, mountLazyTree } from './lazy-fs.mjs';

// #394 L1: the boot pack's file nodes, mounted for one request when a runtime boots.
// #563: the remote OPcache packs of the runtime booted last (null: none), and what its boot did with
// them, for x-perf (remote): 'packs <n> files', 'off', 'fallback:no-assets-binding', or 'none'.
// #569: the site packs of the runtime booted last, the request budget both share (the soft cap for
// OPcache opens, the hard cap for site opens), and the site state for x-perf (siteRemote).
// #582 E2: the split lazy-body files of the runtime booted last, by name (remote-segments.mjs).
// What the last boot did with the boot pack, for x-perf (l1): 'assets', 'fallback:<why>', or 'none'.
// #2012: the state of the remote and site packs, made once by index.js and passed in as `packs` (the map's R4).
// `segFiles` lives here, not in lazy-fs.mjs: evictLazy reads it through the `packs` it is given, so lazy-fs.mjs imports nothing from this file.
export function createPacks() {
	return {
		bootPackPaths: null,
		remotePacks: null,
		sitePacks: null,
		siteHooks: null, // #569: the hybrid hooks (createSiteHooks): .php at read, others at open
		fetchBudget: null,
		siteState: 'none',
		remoteState: 'none',
		l1State: 'none',
		segFiles: new Map(),
		storage: null, // pagefeather#3221: the storage of the object whose PHP turn runs now (the pack store reads it per call)
		storageOf: null, // its name, for the store's logs
		materialize: null, // mr1214 (#2151): (path) makes the lazy node of a remote OPcache file now (boot.mjs sets it)
	};
}
// pagefeather#3221 (REVIEW-3255-ERNST F2): the pack store's handle. Called ONLY inside the PHP lock (the object's turn, the cron leg), as
// the database handle is: the runtime and packs are module scope, so an assignment outside the lock let another object in the same
// isolate swap the handle under a turn that waits on a pack.
export function bindPackStorage(packs, ctx) {
	packs.storage = ctx.storage;
	const id = ctx.id;
	packs.storageOf = id ? String(id.name || String(id).slice(0, 12)) : null;
}
// ab1210 (#2151, REVIEW-2158-ERNST F1): the ONE end of a pack request. Every route that boots or reuses the runtime and keeps it calls
// this in a finally (tests/boot-routes-end-packs.test.mjs fails when one does not): held packs live for one request, a kicked or
// read-ahead fetch nobody waited for is told its request ended (the epoch moves), and the request's subrequest budget starts again.
export function endPackRequest(packs, startedEpoch, currentEpoch) {
	if (startedEpoch !== currentEpoch) return;
	if (packs.remotePacks) packs.remotePacks.endRequest(); // #563
	if (packs.sitePacks) packs.sitePacks.endRequest(); // #569: the site packs too (not the hot pack)
	if (packs.fetchBudget) packs.fetchBudget.reset(); // #569
}
// The loader's open() asks this first (prepare.sh, #563). null: open now. A promise: PHP waits for the
// pack; if it rejects, the open fails with EIO and OPcache compiles the script from source.
export function remoteOpenHook(path, packs, OPCACHE_DIR) {
	if (path.length > OPCACHE_DIR.length + 1 && path.startsWith(OPCACHE_DIR + '/')) {
		if (!packs.remotePacks) return null;
		const rel = path.slice(OPCACHE_DIR.length + 1);
		let sf = packs.segFiles.get(rel);
		// mr1214 (#2151): a split file's node appears at its first lookup, which comes AFTER this hook. Make it now, so the
		// grab below sees it (without it the boot pack's hot entry is never copied out and a body load fails).
		if (!sf && packs.materialize && packs.remotePacks.seg(rel)) {
			packs.materialize(path);
			sf = packs.segFiles.get(rel);
		}
		if (!sf) return packs.remotePacks.open(rel);
		// #582 E2, a split file: once its head was read and its hot entry is copied out, a later open (a body load) needs
		// no pack. That is what stops the refetch of the boot pack on every body load.
		if (sf.ready()) return null;
		const p = packs.remotePacks.open(rel);
		if (p === null) {
			sf.grab();
			return null;
		}
		return p.then(() => sf.grab());
	}
	// #569: a site file (site.zip names have no leading slash). The hybrid: only a NON-.php is fetched at
	// open (a .php at its first read, remoteReadHook). A directory or a file the index does not hold
	// (one PHP wrote) is no fetch.
	return packs.siteHooks ? packs.siteHooks.open(path) : null;
}
// #569: the loader's reads ask this first (prepare.sh PY6). A remote .php whose pack is not held yet
// returns a promise: PHP waits, then reads; a rejection fails the read with EIO before any byte.
// #569: the remote pack counters, read BEFORE a request awaits its boot, so x-perf counts the fetches
// the boot itself made (the site self-check). The post-boot start snapshot missed them (pf570m: rsN 13
// against rsPacks 14 on a booting request).
// pagefeather#3176: the pack store counters (rf* for the OPcache packs, rs* for the site packs), summed; zero when the store is off.
function storeCounts(stats) {
	return { psHit: (stats.rfHit || 0) + (stats.rsHit || 0), psPut: (stats.rfPut || 0) + (stats.rsPut || 0), psBad: (stats.rfBad || 0) + (stats.rsBad || 0) };
}
export function remoteCounters(stats) {
	return { rfN: stats.rfN, rfBytes: stats.rfBytes, rfMs: stats.rfMs, rfFail: stats.rfFail, rfCapped: stats.rfCapped, rsN: stats.rsN, rsBytes: stats.rsBytes, rsMs: stats.rsMs, rsFail: stats.rsFail, rsCapped: stats.rsCapped, rsRetry: stats.rsRetry, ...storeCounts(stats) };
}
// pagefeather#3176: the x-perf deltas of the pack store counters between the stats and an earlier remoteCounters snapshot.
export function storeDeltas(stats, then) {
	const now = storeCounts(stats);
	return { psHit: now.psHit - then.psHit, psPut: now.psPut - then.psPut, psBad: now.psBad - then.psBad };
}
export function remoteReadHook(stream, kind, position, length, packs) {
	const sf = stream && stream.node && stream.node.pfSeg;
	if (sf) {
		// #582 E2: a read of a cold range of a split file waits for its cold pack (one fetch, checked like every pack). A
		// failed or refused fetch rejects, the read fails with EIO, the body load fails and throws, and the next call tries again.
		if (!sf.needsCold(position, length)) return null;
		const name = stream.node.pfSegName;
		const p = packs.remotePacks && packs.remotePacks.openCold(name);
		return p ? p.then(() => sf.fillCold()) : (sf.fillCold(), null);
	}
	return packs.siteHooks ? packs.siteHooks.read(stream, kind) : null;
}
export async function fetchRemotePack(name, ENV, OPCACHE_REMOTE, SITE_REMOTE) {
	if (ENV && ENV.REMOTE_TRACE === 'on') console.log(JSON.stringify({ m: 'rfetch', pack: name })); // a measurement: which pack, in what order (names only)
	const r = await ENV.ASSETS.fetch(new Request('https://assets.local/_pf/' + (OPCACHE_REMOTE || SITE_REMOTE).id + '/' + name));
	if (!r.ok) throw new Error(name + ' answered ' + r.status);
	return new Uint8Array(await r.arrayBuffer());
}
// A node per remote file: its size is known at once (stat needs no bytes), its contents come from
// the held pack. A read with the pack not held fails with EIO (the open fetches it first).
// #569: a remote SITE file. The same, but PINNED while open (attachLazyContents tag.pin): no evict
// drops an open file's bytes, so after a successful open() every read succeeds.
export function remoteSiteFile(FS, path, name, size, packs, lfs, stats) {
	FS.writeFile(path, new Uint8Array(0));
	remoteSiteNode(FS, FS.lookupPath(path).node, path, name, size, packs, lfs, stats);
}
function remoteSiteNode(FS, node, path, name, size, packs, lfs, stats) {
	attachLazyContents(node, size, (out) => {
		const b = packs.sitePacks && packs.sitePacks.data(name, out);
		if (!b) throw new FS.ErrnoError(29);
		return b;
	}, { src: 'site', path, pin: packs.siteHooks.pinMode(name) }, lfs, stats);
	// #4489: true while this file has no bytes that a read without open() can give (php-source-guard.mjs).
	node.pfNotHeld = () => !node.pfWritten() && node.pfHeld() === null && !packs.sitePacks?.has(name);
}
export function remoteSegFile(FS, path, name, size, seg, packs, lfs, stats) {
	FS.writeFile(path, new Uint8Array(0));
	remoteSegNode(FS, FS.lookupPath(path).node, name, size, seg, packs, lfs, stats);
}
function remoteSegNode(FS, node, name, size, seg, packs, lfs, stats) {
	const sf = createSegFile({ name, size, seg, packs: packs.remotePacks, noteInflated: (drop, bytes) => noteInflated(drop, bytes, lfs, stats), ErrnoError: FS.ErrnoError });
	packs.segFiles.set(name, sf);
	node.pfSeg = sf;
	node.pfSegName = name;
	// stat() needs no bytes. A whole-file read of a split file has no honest answer (a cold range may not be here), so
	// `contents` fails the access with EIO rather than hand out zeros; the engine reads through stream_ops.read.
	Object.defineProperty(node, 'usedBytes', { configurable: true, get: () => size, set: () => {} });
	Object.defineProperty(node, 'contents', { configurable: true, get() { throw new FS.ErrnoError(29); }, set() { throw new FS.ErrnoError(13); } });
	const base = node.stream_ops;
	node.stream_ops = Object.assign(Object.create(base), {
		read: (stream, buffer, offset, length, position) => sf.read(buffer, offset, length, position),
		// A packed .bin is never rewritten in place: a write fails with EACCES and OPcache goes on without the file cache entry.
		write() { throw new FS.ErrnoError(13); },
	});
}
export function remoteFile(FS, path, name, size, packs, lfs, stats) {
	const seg = packs.remotePacks && packs.remotePacks.seg(name);
	if (seg) return remoteSegFile(FS, path, name, size, seg, packs, lfs, stats);
	FS.writeFile(path, new Uint8Array(0));
	remoteOpcacheNode(FS, FS.lookupPath(path).node, path, name, size, packs, lfs, stats);
}
function remoteOpcacheNode(FS, node, path, name, size, packs, lfs, stats) {
	attachLazyContents(node, size, (out) => {
		const b = packs.remotePacks && packs.remotePacks.data(name, out);
		if (!b) throw new FS.ErrnoError(29);
		return b;
	}, { src: 'opcache', path }, lfs, stats);
}
export async function loadBootPacks(ENV, OPCACHE_BOOT, packState) {
	const t = Date.now();
	const base = 'https://assets.local/_pf/' + OPCACHE_BOOT.id + '/';
	// OPCACHE_BOOT_SOURCE=none forces the no-pack path (a test of it; see tests/l1-e2e.sh).
	if (ENV && ENV.ASSETS && ENV.OPCACHE_BOOT_SOURCE !== 'none') {
		try {
			const packs = await Promise.all(
				OPCACHE_BOOT.chunks.map(async (c) => {
					const r = await ENV.ASSETS.fetch(new Request(base + c));
					if (!r.ok) throw new Error(c + ' answered ' + r.status);
					return new Uint8Array(await r.arrayBuffer());
				}),
			);
			// #801: a pack that is not the length the split wrote (truncated, or another build's) is refused, loudly,
			// rather than reported as 'assets' while OPcache compiles the boot from source. An older index has no
			// chunkBytes and is not checked.
			const want = Array.isArray(OPCACHE_BOOT.chunkBytes) ? OPCACHE_BOOT.chunkBytes : null;
			if (want) packs.forEach((p, i) => { if (p.length !== want[i]) throw new Error(OPCACHE_BOOT.chunks[i] + ' is ' + p.length + ' bytes, the index says ' + want[i]); });
			const kib = Math.round(packs.reduce((n, p) => n + p.length, 0) / 1024);
			console.log(JSON.stringify({ m: 'l1', source: 'assets', chunks: packs.length, kib, ms: Date.now() - t }));
			packState.l1State = `assets ${kib}KiB ${Date.now() - t}ms`;
			return packs;
		} catch (e) {
			packState.l1State = 'fallback:compile:assets-failed';
			console.error(JSON.stringify({ m: 'l1', fallback: 'compile', why: 'assets failed: ' + String((e && e.message) || e).slice(0, 160) }));
			return [];
		}
	}
	// No boot pack: this boot compiles the boot-only scripts from source (OPcache's normal path).
	// There is NO in-memory fallback on purpose: #411 measured that a data module costs isolate memory
	// even when it is never imported (p411-lazy, 144 MiB, 3 of 3), so a fallback module would cost
	// exactly the memory L1 saves. Said loudly, every time.
	packState.l1State = ENV && ENV.ASSETS ? 'fallback:compile:forced' : 'fallback:compile:no-assets-binding';
	console.error(JSON.stringify({ m: 'l1', fallback: 'compile', why: ENV && ENV.ASSETS ? 'OPCACHE_BOOT_SOURCE=none' : 'no ASSETS binding' }));
	return [];
}
export function dropBootPack(FS, packs, OPCACHE_BOOT) {
	if (!packs.bootPackPaths) return;
	// #1556: under a lazy-body engine a script that booted from these files still holds bodies it has not run, each read
	// from its .bin on first use, so the files stay for the life of the runtime (the pack bytes stay with them). Dropped,
	// the next admin request died with "Cannot load the body of ...". The boot pack is still fetched per boot, not bundled.
	if (OPCACHE_BOOT && OPCACHE_BOOT.lazy) {
		packs.bootPackPaths = null;
		return;
	}
	for (const p of packs.bootPackPaths) {
		try {
			FS.unlink(p);
		} catch {
			// already gone
		}
	}
	packs.bootPackPaths = null;
}

// mr1214 (#2151): the remote files of a build as a lazy tree (lazy-fs.mjs mountLazyTree). boot() used to make every node at
// once: FS.writeFile, a lookup and about six property definitions for each of about 8,000 files, 0.45 s a boot in node
// (tests/boot-node-budget.test.mjs), more on a cold isolate. A node now appears when PHP first looks its path up.
// The tree of a build never changes, so it is made once per isolate; a boot copies a directory's maps when it first needs them.
const trees = new WeakMap();
export function remoteTree(files, dirs = []) {
	const hit = trees.get(files);
	if (hit) return hit;
	const root = { dirs: new Map(), files: new Map() };
	const dirOf = (path) => {
		let n = root;
		for (const seg of path.split('/')) {
			if (!seg) continue;
			let sub = n.dirs.get(seg);
			if (!sub) n.dirs.set(seg, (sub = { dirs: new Map(), files: new Map() }));
			n = sub;
		}
		return n;
	};
	for (const d of dirs) dirOf(d);
	let count = 0;
	let bytes = 0;
	let lastPath = null;
	let last = root;
	for (const name in files) {
		const i = name.lastIndexOf('/');
		const dir = i < 0 ? '' : name.slice(0, i);
		if (dir !== lastPath) {
			last = dirOf(dir);
			lastPath = dir;
		}
		last.files.set(name.slice(i + 1), name);
		count++;
		bytes += files[name][1];
	}
	const t = { root, count, bytes };
	trees.set(files, t);
	return t;
}
// The site files (site.zip names, no leading slash) under '/'. Returns what boot() reports as fileCount and fileBytes.
export function mountRemoteSite(FS, SITE_REMOTE, packs, lfs, stats) {
	const t = remoteTree(SITE_REMOTE.files, SITE_REMOTE.dirs);
	mountLazyTree(FS, '/', t.root, (node, name) => remoteSiteNode(FS, node, '/' + name, name, SITE_REMOTE.files[name][1], packs, lfs, stats), lfs, stats);
	return { count: t.count, bytes: t.bytes };
}
// The OPcache files under `dir` (which the caller has made). A split file is made as a split file when its node appears.
export function mountRemoteOpcache(FS, dir, OPCACHE_REMOTE, packs, lfs, stats) {
	const t = remoteTree(OPCACHE_REMOTE.files);
	mountLazyTree(FS, dir, t.root, (node, name) => {
		const size = OPCACHE_REMOTE.files[name][1];
		const seg = packs.remotePacks && packs.remotePacks.seg(name);
		if (seg) remoteSegNode(FS, node, name, size, seg, packs, lfs, stats);
		else remoteOpcacheNode(FS, node, dir + '/' + name, name, size, packs, lfs, stats);
	}, lfs, stats);
	return { count: t.count };
}
