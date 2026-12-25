import { createArena } from '../inflate-arena.mjs';
import { createTrace } from '../file-trace.mjs';
import { buildZipIndex, lazyEntryData, lazyEntrySize } from './pure.mjs';

// A MEMFS file whose contents are made on first read. Its size is known at
// once, so stat() does not inflate it. A write replaces the lazy contents.
// Lazy files whose contents are inflated now. evictLazy() drops them after a
// request: OPcache holds the compiled code, and a file can be inflated again.
// Measured 2026-11-04: with WooCommerce, keeping them hit "Worker exceeded
// memory limit".
// Within a request too: the inflated copies are capped at LAZY_CACHE_BYTES,
// oldest dropped first. A WooCommerce checkout reads about 1,500 compiled files.
// 2 MiB since #394 (was 8). At every failing post-new INSERT on pf394a the cache sat at its cap; at 2
// post-new died 60 of 100 rounds against 82 of 100 at 8, with boot time and inflates per boot unchanged
// (repeat pair, 2026-11-13/14, #394 issuecomment-6868335297). LAZY_CACHE_MB overrides (#218).
// #394 step 2 (LAZY_ARENA, ON by default since hb1202 #1607; LAZY_ARENA=off opts out): inflate into ONE reused arena per isolate instead of a
// new buffer per file (inflate-arena.mjs). LAZY_ARENA_MB sizes it (default: LAZY_CACHE_BYTES).
// FILE_TRACE=on (#394 M0): record which bundle files each request reads (file-trace.mjs, GET /_trace).
// Off by default; it changes no behavior, only notes the path of each read.
// #2012: the state of the lazy file system, made once by index.js and passed in as `lfs` (the map's R4). `env` is an accessor: the
// contents getter of a lazy file reads ENV when PHP reads the file, as the global it was.
export function createLfs(env) {
	return {
		LAZY_CACHE_BYTES: 2 * 1024 * 1024,
		inflateArena: null,
		inflated: new Map(), // drop function -> bytes
		fileTrace: createTrace(),
		inflatedBytes: 0,
		lazyOpsCache: new WeakMap(),
		isLazyOps: new WeakSet(),
		lazyStats: { nodes: 0 },
		env,
	};
}
export function arenaOn(ENV) { return !(ENV && ENV.LAZY_ARENA === 'off'); }

export function getArena(ENV, lfs) {
	if (!lfs.inflateArena) {
		const mb = Number(ENV && ENV.LAZY_ARENA_MB);
		lfs.inflateArena = createArena(Number.isFinite(mb) && mb >= 1 && mb <= 64 ? Math.round(mb) * 1048576 : lfs.LAZY_CACHE_BYTES);
	}
	return lfs.inflateArena;
}

export const tracing = (ENV) => Boolean(ENV && ENV.FILE_TRACE === 'on');

export function evictLazy(lfs, packs) {
	for (const drop of lfs.inflated.keys()) drop();
	for (const sf of packs.segFiles.values()) sf.evict(); // #582 E2: the compressed hot entries stay
	if (lfs.inflateArena) lfs.inflateArena.evictAll(); // #394: the arena's entries too; the arena itself stays
	lfs.inflated.clear();
	lfs.inflatedBytes = 0;
}

export function noteInflated(drop, bytes, lfs, stats) {
	stats.inflates++;
	stats.inflateBytes += bytes;
	lfs.inflated.set(drop, bytes);
	lfs.inflatedBytes += bytes;
	for (const [old, n] of lfs.inflated) {
		if (lfs.inflatedBytes <= lfs.LAZY_CACHE_BYTES || old === drop) break;
		old();
		lfs.inflated.delete(old);
		lfs.inflatedBytes -= n;
	}
}

// Set the lazy contents getter on an already-created MEMFS file node: inflate on
// first read, cap+evict the inflated copies (noteInflated). Shared by lazyFile
// (eager node) and the lazy-node mount (node created on lookup).
export function attachLazyContents(node, size, dataFn, tag, lfs, stats) {
	let contents = null;
	let written = false;
	let used = size;
	let inflations = 0; // #394: a second inflate of this file is a RE-inflate (its copy was evicted)
	// #569: tag.pin (a REMOTE site file). Its bytes come from a pack that may be evicted, so from the
	// point its pack was fetched until its close, the inflated copy is PINNED: no evict drops it, and it
	// never lives in the arena (a later alloc could reuse that memory). Two modes (the hybrid):
	// - 'open' (non-.php): fetched at open(), pinned and inflated by the open;
	// - 'read' (.php): fetched at the FIRST READ (prepare.sh PY6), pinned there by pagefeatherPin.
	// After the pin, every read succeeds; the only failure point is the fetch: never a half file.
	const pin = tag && tag.pin ? (tag.pin === 'read' ? 'read' : 'open') : null;
	let pins = 0;
	const drop = () => {
		if (!written && pins === 0) contents = null;
	};
	Object.defineProperty(node, 'contents', {
		configurable: true,
		get() {
			if (tag && tracing(lfs.env())) lfs.fileTrace.read(tag.src, tag.path, size);
			if (contents === null) {
				if (inflations++ > 0) stats.reinflates++;
				// #394 step 2: with LAZY_ARENA=on, a deflated file inflates into the arena (a stored one is a view
				// of the bundle and needs no buffer; a file larger than the arena gets its own, as before).
				let inArena = false;
				const out = arenaOn(lfs.env()) && !pin ? (n) => { const v = getArena(lfs.env(), lfs).alloc(n, drop); inArena = !!v; return v; } : null;
				contents = dataFn(out);
				if (inArena) {
					stats.inflates++;
					stats.inflateBytes += contents.length;
				} else {
					noteInflated(drop, contents.length, lfs, stats);
				}
			}
			return contents;
		},
		set(v) {
			// MEMFS truncates to zero with null. Reserve null for unloaded files (#4499).
			contents = v ?? new Uint8Array(0);
			written = true; // PHP wrote this file. Keep it.
		},
	});
	// #1022: what this node holds now (the inflated, pinned or written copy, or null), for memfs-held.mjs.
	// It never inflates: the perf line's fsKiB must not change what it measures.
	Object.defineProperty(node, 'pfHeld', { configurable: true, value: () => contents });
	Object.defineProperty(node, 'pfWritten', { configurable: true, value: () => written }); // #4489: PHP wrote this file
	Object.defineProperty(node, 'usedBytes', {
		configurable: true,
		get() {
			return used;
		},
		set(v) {
			used = v;
		},
	});
	// #530: MEMFS.write overwrites in place (contents.set) when a write fits inside usedBytes, and
	// never assigns node.contents, so the setter above never saw it: the file stayed unwritten and
	// drop() threw the edit away at the next evict (or, with LAZY_ARENA, the next ring overlap).
	// Every PHP write goes through stream.stream_ops.write, which FS.open copies from node.stream_ops,
	// so this node gets its own ops: before ANY write, take a private copy of the contents (never a
	// view into the bundle, the inflate cache or the arena) and mark the file written. msync calls
	// MEMFS.stream_ops.write directly, so it is wrapped too.
	const base = node.stream_ops;
	// #569 (Gate 2, step 3): FILE_TRACE=on also records each OPEN of a bundle file, as "<src>-open:" keys
	// beside the reads (the contents getter). The open() hook fetches on an open, and PHP opens files it
	// never reads (OPcache resolves a source it serves from its cache), so a trace of reads alone
	// measured the wrong event. Off with FILE_TRACE; consumers that match "site:" or "opcache:" never
	// see these keys.
	if (tag && base && tracing(lfs.env())) {
		const tbase = node.stream_ops;
		node.stream_ops = Object.assign(Object.create(tbase), {
			open(stream) {
				lfs.fileTrace.read(tag.src + '-open', tag.path, size);
				if (typeof tbase.open === 'function') tbase.open(stream);
			},
		});
	}
	const base2 = node.stream_ops;
	if (pin && base2) {
		// #569: FS.open copies node.stream_ops into the stream and calls its open, FS.close its close.
		const pinStream = (stream) => {
			pins++;
			stream.pfPinned = true;
			try {
				void node.contents; // inflate now, from the pack the fetch made sure is held
			} catch (e) {
				pins--;
				stream.pfPinned = false;
				throw e;
			}
		};
		const pinned = Object.create(base2);
		if (pin === 'open') {
			pinned.open = function (stream) {
				pinStream(stream);
				if (typeof base2.open === 'function') base2.open(stream);
			};
		} else {
			// The read hook (remote-packs.mjs createSiteHooks) pins at the first read.
			node.pagefeatherName = tag.path.slice(1);
			node.pagefeatherPin = pinStream;
		}
		pinned.close = function (stream) {
			if (stream.pfPinned) {
				stream.pfPinned = false;
				if (pins > 0) pins--;
			}
			if (typeof base2.close === 'function') base2.close(stream);
		};
		node.stream_ops = pinned;
	}
	const wbase = node.stream_ops;
	if (wbase && typeof wbase.write === 'function') {
		const own = () => {
			if (written) return;
			const c = node.contents; // inflates if it was dropped
			contents = c ? c.slice() : null;
			written = true;
			stats.lazyWrites++;
			if (tag && tag.src === 'opcache') stats.opRewrites++; // #1253: a packed .bin rewritten = a packed script recompiled
		};
		node.stream_ops = Object.assign(Object.create(wbase), {
			write(stream, buffer, offset, length, position, canOwn) {
				own();
				return wbase.write(stream, buffer, offset, length, position, canOwn);
			},
			...(typeof wbase.msync === 'function' ? { msync(stream, buffer, offset, length, flags) { own(); return wbase.msync(stream, buffer, offset, length, flags); } } : {}),
		});
	}
}

export function lazyFile(FS, path, entry, src, lfs, stats) {
	FS.writeFile(path, new Uint8Array(0));
	attachLazyContents(FS.lookupPath(path).node, entry.size, (out) => entry.data(out), src ? { src, path } : null, lfs, stats);
}

export function lazyOpsFor(base, FS, store0, lfs, stats) {
	let ops = lfs.lazyOpsCache.get(base);
	if (ops) return ops;
	// Materialise one child node from the index on first lookup. INVARIANT: the
	// name is deleted from the index BEFORE base.mknod, so a name is in the index
	// XOR a real MEMFS child, never both; that is what keeps a later lazy lookup
	// from shadowing a file PHP has since written (its setter marks it written).
	const child = (parent, name) => {
		const idx = parent.lazyIndex;
		if (!idx) return null;
		// mr1214 (#2151): the store rides on the lazy directory, so a zip mount and a remote-file mount can share one `base`.
		const store = parent.lazyStore || store0;
		const sub = idx.dirs.get(name);
		if (sub) {
			idx.dirs.delete(name);
			const node = base.mknod(parent, name, 0o40755, 0);
			makeLazyDir(FS, node, store.fresh ? store.fresh(sub) : sub, store, lfs, stats);
			lfs.lazyStats.nodes++;
			return node;
		}
		const p = idx.files.get(name);
		if (p === undefined) return null;
		idx.files.delete(name);
		const node = base.mknod(parent, name, 0o100644, 0);
		if (store.fileNode) store.fileNode(node, p, name);
		else attachLazyContents(node, lazyEntrySize(store.dv, p), (out) => lazyEntryData(store.zip, store.dv, p, out), undefined, lfs, stats);
		lfs.lazyStats.nodes++;
		return node;
	};
	const all = (node) => {
		const idx = node.lazyIndex;
		if (!idx) return;
		for (const name of [...idx.dirs.keys(), ...idx.files.keys()]) child(node, name);
	};
	ops = {
		...base,
		lookup(parent, name) {
			return child(parent, name) || base.lookup(parent, name);
		},
		readdir(node) {
			all(node);
			return base.readdir(node);
		},
		rmdir(parent, name) {
			all(FS.lookupNode(parent, name));
			return base.rmdir(parent, name);
		},
		rename(oldNode, newDir, newName) {
			try {
				all(FS.lookupNode(newDir, newName));
			} catch {}
			return base.rename(oldNode, newDir, newName);
		},
	};
	lfs.lazyOpsCache.set(base, ops);
	lfs.isLazyOps.add(ops);
	return ops;
}

export function makeLazyDir(FS, node, index, store, lfs, stats) {
	node.lazyIndex = index;
	node.lazyStore = store;
	if (!lfs.isLazyOps.has(node.node_ops)) node.node_ops = lazyOpsFor(node.node_ops, FS, store, lfs, stats);
}

// Mount a whole zip's tree lazily under a MEMFS directory (default root). The
// zip's own top-level directory (e.g. "wordpress") materialises on first lookup.
export function mountLazyZip(FS, mountPath, zip, lfs, stats) {
	const store = buildZipIndex(zip);
	makeLazyDir(FS, FS.lookupPath(mountPath).node, store.root, store, lfs, stats);
}

// mr1214 (#2151, the boot's file nodes): the remote files of a build (every site file, every OPcache file: about 8,000 on a
// WooCommerce site) as a lazy tree. Making a MEMFS node and its lazy contents for each of them at boot cost about 0.45 s of
// synchronous time (tests/boot-node-budget.test.mjs); a request looks up about a quarter of them. Here a node is made when a
// path is first looked up (or its directory is read), as mountLazyZip does for a zip.
//   tree:      { dirs: Map<name, tree>, files: Map<name, payload> }. Built once per build and never changed: each boot copies the
//              maps of a directory when that directory is first made (store.fresh), because a lookup deletes the entry it makes.
//   fileNode:  (node, payload, name) sets the lazy contents on a node this module made (the caller owns what a file is).
// A directory that already exists under `dirPath` (made by the boot pack, say) is adopted: it becomes lazy for the names the tree
// has under it, and an existing file wins over a tree entry of the same name.
export const freshTree = (t) => ({ dirs: new Map(t.dirs), files: new Map(t.files) });
export function mountLazyTree(FS, dirPath, tree, fileNode, lfs, stats) {
	const store = { fresh: freshTree, fileNode };
	const adopt = (node, idx) => {
		const c = node.contents;
		if (!c || typeof c !== 'object' || ArrayBuffer.isView(c)) return;
		for (const name of Object.keys(c)) {
			const have = c[name];
			const sub = idx.dirs.get(name);
			if (sub !== undefined && ((have.mode || 0) & 0o170000) === 0o040000) {
				idx.dirs.delete(name);
				const sidx = freshTree(sub);
				makeLazyDir(FS, have, sidx, store, lfs, stats);
				adopt(have, sidx);
			} else if (idx.files.has(name)) {
				idx.files.delete(name);
			}
		}
	};
	const node = FS.lookupPath(dirPath).node;
	const idx = freshTree(tree);
	makeLazyDir(FS, node, idx, store, lfs, stats);
	adopt(node, idx);
}
