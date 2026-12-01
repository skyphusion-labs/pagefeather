// The heap instrument (hb1202, #1591). memory_get_usage() reads 0 in this engine (php-wasm sets
// USE_ZEND_ALLOC=0, so PHP's own allocator is off and every PHP allocation is a plain malloc, #547) and the
// engine exports no mallinfo. So the live heap is read from the wasm memory itself: the malloc is dlmalloc 2.8.6
// (emscripten 4.0.19, notices/lean/SOURCE), its state is one `malloc_state` struct in static data, and every
// chunk has an 8-byte header holding its size and an in-use bit. This module finds that struct and walks the chunks
// from the heap's lowest address to the top chunk. It is read only: it never calls malloc and never writes.
//
// What it reports, in bytes of wasm memory (a chunk's size includes its 8-byte header):
//   imageBytes  below the heap: static data and the C stack (the wasm file's own image)
//   inUseBytes  chunks malloc has handed out and not freed (PHP's heap, the OPcache and interned-string blocks, ...)
//   freeBytes   chunks malloc holds free below the top chunk (freed and fragmented, still part of the wasm memory)
//   topBytes    the top chunk: the unused end of the area malloc has claimed from the wasm memory
//   slackBytes  memory the wasm has grown to that malloc has not claimed (the loader grows the memory by a fifth)
//   big         the largest in-use chunks, so a block can be named by its size (OPcache's shared memory is one chunk)
// Operator only and off by default: index.js calls it only on a request with a valid spike token (heapRead in
// handleMessage, /_heap). The walk costs CPU in proportion to the chunk count.
//
// Honest limits: it needs the dlmalloc of the pinned lean engine (it refuses, with a reason, when the struct is
// not found or the walk does not end on the top chunk; it never guesses). A PHP heap with Zend's allocator on
// (USE_ZEND_ALLOC=1) is one set of big chunks, so the split inside PHP's own heap is the PHP side's job (mem-trace.php).

const MIB = 1048576;
export const mib = (n) => Math.round((n / MIB) * 100) / 100;
const BIG_KEEP = 12;
const BUCKETS = [[64, '<64B'], [1024, '<1KiB'], [65536, '<64KiB'], [MIB, '<1MiB'], [Infinity, '>=1MiB']];

// The malloc_state fields this reads, as word indexes from the struct's start (dlmalloc 2.8.6, wasm32):
// 3 topsize, 4 least_addr, 6 top. Nothing else is trusted: a candidate is accepted only after the walk proves it.
function candidateAt(u32, i, len) {
	const top = u32[i + 6], topsize = u32[i + 3], least = u32[i + 4];
	if (!top || top >= len || (top & 7) || !least || (least & 7) || least >= top) return false;
	if (topsize < 16 || top + topsize > len) return false;
	const th = u32[(top >> 2) + 1];
	return (th & ~7) === topsize && (th & 1) === 1; // the top chunk's header agrees with the struct, previous chunk in use
}

/** Walk the chunks between least and top. Returns null when it does not end exactly on top (not a heap). */
function walk(u32, least, top, len, wantBig) {
	let inUse = 0, free = 0, nIn = 0, nFree = 0, maxFree = 0;
	const hist = BUCKETS.map(() => ({ n: 0, bytes: 0 }));
	const big = [];
	let p = least;
	while (p < top) {
		const h = u32[(p >> 2) + 1];
		const sz = h & ~7;
		if (sz < 16 || (sz & 7) || p + sz > top) return null;
		if (h & 2) {
			inUse += sz; nIn++;
			let b = 0;
			while (sz >= BUCKETS[b][0]) b++;
			hist[b].n++; hist[b].bytes += sz;
			if (wantBig && sz >= 262144) {
				if (big.length < BIG_KEEP) big.push([sz, p]);
				else {
					let m = 0;
					for (let k = 1; k < big.length; k++) if (big[k][0] < big[m][0]) m = k;
					if (sz > big[m][0]) big[m] = [sz, p];
				}
			}
		} else { free += sz; nFree++; if (sz > maxFree) maxFree = sz; }
		p += sz;
	}
	if (p !== top) return null;
	return { inUse, free, nIn, nFree, maxFree, hist, big };
}

/**
 * A reader for ONE runtime's memory. The malloc_state address never moves in a runtime, so it is found once (a scan
 * of the memory) and checked again, cheaply, at every read. read(HEAPU8) takes a fresh view of the memory each time:
 * the buffer changes when the memory grows.
 */
export function createHeapReader() {
	let addr = -1;
	return {
		read(HEAPU8, opts = {}) {
			const len = HEAPU8.length;
			if (len & 3 || HEAPU8.byteOffset & 3) return { ok: false, reason: 'the heap view is not word aligned' };
			const u32 = new Uint32Array(HEAPU8.buffer, HEAPU8.byteOffset, len >> 2);
			let w = null;
			if (addr >= 0) {
				const i = addr >> 2;
				if (candidateAt(u32, i, len)) w = walk(u32, u32[i + 4], u32[i + 6], len, opts.big !== false);
				if (!w) addr = -1;
			}
			let scanned = false;
			if (!w) {
				scanned = true;
				for (let i = 256; i + 12 < u32.length; i++) {
					if (!candidateAt(u32, i, len)) continue;
					const r = walk(u32, u32[i + 4], u32[i + 6], len, opts.big !== false);
					if (r) { addr = i << 2; w = r; break; }
				}
			}
			if (!w) return { ok: false, reason: 'no dlmalloc state found whose chunk walk ends on its top chunk' };
			const i = addr >> 2, least = u32[i + 4], top = u32[i + 6], topsize = u32[i + 3];
			const end = top + topsize;
			return {
				ok: true,
				scanned,
				wasmBytes: len,
				imageBytes: least,
				inUseBytes: w.inUse,
				freeBytes: w.free,
				topBytes: topsize,
				slackBytes: len - end,
				chunks: { inUse: w.nIn, free: w.nFree, maxFreeBytes: w.maxFree },
				hist: BUCKETS.map((b, k) => ({ le: b[1], n: w.hist[k].n, bytes: w.hist[k].bytes })),
				big: w.big.sort((a, b) => b[0] - a[0]).map((c) => c[0]),
			};
		},
	};
}

/** MiB view of a read, the form that goes on the wire and in logs. */
export function heapMiB(r) {
	if (!r || !r.ok) return r || { ok: false, reason: 'no reading' };
	return {
		ok: true,
		wasm: mib(r.wasmBytes), image: mib(r.imageBytes), inUse: mib(r.inUseBytes), inUseB: r.inUseBytes, freeB: r.freeBytes, free: mib(r.freeBytes), top: mib(r.topBytes), slack: mib(r.slackBytes),
		chunks: { inUse: r.chunks.inUse, free: r.chunks.free, maxFree: mib(r.chunks.maxFreeBytes) },
		hist: r.hist.map((h) => [h.le, h.n, mib(h.bytes)]),
		big: r.big.map(mib),
	};
}
