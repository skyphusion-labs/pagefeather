import { createSegFile } from '../remote-segments.mjs';
import { attachLazyContents, noteInflated } from './lazy-fs.mjs';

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
	};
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
		const sf = packs.segFiles.get(rel);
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
export function remoteCounters(stats) {
	return { rfN: stats.rfN, rfBytes: stats.rfBytes, rfMs: stats.rfMs, rfFail: stats.rfFail, rfCapped: stats.rfCapped, rsN: stats.rsN, rsBytes: stats.rsBytes, rsMs: stats.rsMs, rsFail: stats.rsFail, rsCapped: stats.rsCapped, rsRetry: stats.rsRetry };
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
	attachLazyContents(FS.lookupPath(path).node, size, (out) => {
		const b = packs.sitePacks && packs.sitePacks.data(name, out);
		if (!b) throw new FS.ErrnoError(29);
		return b;
	}, { src: 'site', path, pin: packs.siteHooks.pinMode(name) }, lfs, stats);
}
export function remoteSegFile(FS, path, name, size, seg, packs, lfs, stats) {
	FS.writeFile(path, new Uint8Array(0));
	const node = FS.lookupPath(path).node;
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
	attachLazyContents(FS.lookupPath(path).node, size, (out) => {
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
