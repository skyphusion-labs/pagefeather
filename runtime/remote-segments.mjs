// #582 E2: a lazy-body OPcache file (.bin) served from byte ranges in packs, not from one inflated copy.
//
// opcache-remote.py cuts such a file by who reads it (opcache_segments.py): the HEAD ranges (the header, the head of the
// block, the string section; read once, when the script loads), the HOT ranges (the span and strings of the bodies the
// profile names; read at the first call into the script) and the COLD ranges (every other body; read only when a body
// that is not hot is called). The head and the hot ranges are entries of the boot pack, the cold ranges one entry of a
// cold pack. Joined by the index ranges they are the file again, byte for byte.
//
// Why this exists (the thrash it removes): a lazy body loads at its FIRST CALL, long after the boot read the script, and
// the loader keeps few inflated copies (LAZY_CACHE_BYTES, 2 MiB), so each body load found its pack evicted and fetched it
// again, up to the request cap (64), then EIO and a 500 (pfbwk, 2026-11-29). Here the compressed hot entry is copied out
// of the boot pack when the script opens (`grab`), so the first call needs no pack; a cold body fetches only its own
// cold pack, once; and a script already served never asks for its boot pack again.
//
// Fail clean: a range that is not present (its cold pack not fetched, a copy dropped) fails the read with EIO, never a
// zero-filled or half answer. Every pack, boot or cold, goes through the length and SHA-256 check of remote-packs.mjs.
const EIO = 29;

function pairs(flat) {
	const out = [];
	for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i], flat[i + 1]]);
	return out;
}

// pieces: [{ s, n, kind, at }] sorted by s, where `at` is the offset of the range inside its kind's concatenation.
function pieceTable(seg, size) {
	const rows = [];
	for (const [kind, flat] of [['h', seg.h], ['t', seg.t || []], ['c', seg.c ? seg.c[1] : []]]) {
		let at = 0;
		for (const [s, n] of pairs(flat)) {
			rows.push({ s, n, kind, at });
			at += n;
		}
	}
	rows.sort((a, b) => a.s - b.s);
	// The three kinds must be exactly the file: sorted, touching, no gap and no overlap. A bad index fails at mount.
	let end = 0;
	for (const r of rows) {
		if (r.s !== end || r.n <= 0) throw new Error('segment ranges do not tile the file at ' + end);
		end = r.s + r.n;
	}
	if (end !== size) throw new Error('segment ranges cover ' + end + ' bytes of ' + size);
	return rows;
}

export function createSegFile({ name, size, seg, packs, noteInflated = () => {}, ErrnoError }) {
	const rows = pieceTable(seg, size);
	const hasHot = Boolean(seg.t && seg.t.length);
	const hasCold = Boolean(seg.c && seg.c[1].length);
	const eio = () => (ErrnoError ? new ErrnoError(EIO) : Object.assign(new Error('EIO'), { errno: EIO }));
	let head = null; // inflated head ranges, joined
	let hotRaw = null; // the hot entry, a self-contained copy that outlives its pack
	let hot = null; // inflated hot ranges, joined (made from hotRaw)
	let cold = null; // inflated cold ranges, joined
	let headServed = false;

	const holder = (get, set, bytes) => {
		const drop = () => set(null);
		noteInflated(drop, bytes);
	};

	function headBytes() {
		if (head) return head;
		const b = packs.data(name); // the head entry is named like the file; a pack that is not held is no bytes
		if (!b) throw eio();
		head = b;
		holder(() => head, (v) => { head = v; }, b.length);
		return head;
	}
	function hotBytes() {
		if (hot) return hot;
		if (!hotRaw) throw eio();
		const b = hotRaw.data();
		hot = b;
		holder(() => hot, (v) => { hot = v; }, b.length);
		return hot;
	}
	function coldBytes() {
		if (!cold) throw eio();
		return cold;
	}
	const src = (kind) => (kind === 'h' ? headBytes() : kind === 't' ? hotBytes() : coldBytes());
	function rowAt(pos) {
		let lo = 0, hi = rows.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (rows[mid].s <= pos) lo = mid; else hi = mid - 1;
		}
		return lo;
	}

	return {
		size,
		hasHot,
		hasCold,
		// The boot pack is held (the open hook just fetched it, or it already was): copy the hot entry out of it.
		grab() {
			if (hasHot && !hotRaw) {
				const e = packs.hotEntry(name);
				if (!e) throw eio();
				hotRaw = e;
			}
		},
		// Nothing about this file needs the boot pack any more: its head was read and its hot entry is kept.
		ready() {
			return headServed && (!hasHot || Boolean(hotRaw || hot));
		},
		// Does a read of [position, position + length) need cold bytes that are not here?
		needsCold(position, length) {
			if (!hasCold || cold) return false;
			const end = Math.min(size, position + length);
			for (let i = rowAt(position); i < rows.length && rows[i].s < end; i++) if (rows[i].kind === 'c') return true;
			return false;
		},
		// The cold pack is held: copy the cold entry out of it (its inflated ranges joined).
		fillCold() {
			if (cold) return;
			const b = packs.coldData(name);
			if (!b) throw eio();
			cold = b;
			holder(() => cold, (v) => { cold = v; }, b.length);
		},
		read(buffer, offset, length, position) {
			if (position >= size || length <= 0) return 0;
			const end = Math.min(size, position + length);
			let at = position;
			let i = rowAt(position);
			while (at < end) {
				const r = rows[i];
				const from = at - r.s;
				const n = Math.min(end, r.s + r.n) - at;
				const b = src(r.kind);
				if (r.at + from + n > b.length) throw eio();
				if (r.kind === 'h') headServed = true;
				buffer.set(b.subarray(r.at + from, r.at + from + n), offset + (at - position));
				at += n;
				i++;
			}
			return end - position;
		},
		// Request end: the inflated copies go; the compressed hot entry stays, so a later first call needs no pack.
		evict() {
			head = null;
			hot = null;
			cold = null;
		},
	};
}

// The php.ini entry a build with split files needs (#582 E2): opcache.pagefeather_lazy_unit=hot. `index` is the OPcache pack
// index (null: none); `userIni` the site's PHP_INI. Returns { ini, warn }: ini is {} when no file is split; warn names a
// PHP_INI that asks for another unit (the caller logs it and still uses hot: a split build on another unit is
// a misconfiguration, never run silently).
export function splitUnitIni(index, userIni = {}) {
	const split = Boolean(index && index.files && Object.values(index.files).some((f) => f.length > 2));
	if (!split) return { ini: {}, warn: null };
	const asked = userIni['opcache.pagefeather_lazy_unit'];
	return {
		ini: { 'opcache.pagefeather_lazy_unit': 'hot' },
		warn: asked !== undefined && asked !== 'hot' ? 'PHP_INI sets opcache.pagefeather_lazy_unit to ' + JSON.stringify(asked) + ' on a build with split packs; it is obeyed (an explicit PHP_INI wins), and the split is built for hot' : null,
	};
}

// The read-ahead a pack index wants by default (#1078, #582 E2): REMOTE_AHEAD (2) for whole packs, whose order is the cold-boot read
// order and a boot streams through them; 0 for a build with split files, whose boots (a REST call first, a screen first, the front)
// wander through the packs in different orders, where a read-ahead fetched packs the boot then evicted (measured on pfbwk: 7.6
// refetches per boot at 2, 6.3 to 6.9 at 0 with a 4 MiB hold, 2.1 at 0 with 8 MiB). One switch, keyed on the index kind.
function isSplitIndex(index) {
	return !!(index && index.files && Object.values(index.files).some((f) => f.length > 2));
}
export function readAheadDefault(index, wholeDefault) {
	return isSplitIndex(index) ? 0 : wholeDefault;
}
// ab1210 (#2151): the OPcache packs' default. A split index that carries a boot plan (index.boot, written by opcache-remote.py from the
// traced boot requests) reads ahead along the plan, whose packs nearly every boot reads in order, so the wandering that made the
// split default 0 does not apply; it takes the whole-pack default. A split index with no plan keeps 0. REMOTE_AHEAD=0 is the switch.
export function planAheadDefault(index, wholeDefault) {
	return Array.isArray(index && index.boot) && index.boot.length ? wholeDefault : readAheadDefault(index, wholeDefault);
}

// The held budget a pack index wants by default: REMOTE_HOLD_BYTES (4 MiB) for whole packs; SPLIT_HOLD_BYTES (8 MiB) for a split
// build, whose boot packs are smaller and whose boot re-reads them in different orders (measured on pfbwk, 2026-11-29: 1.0 refetch
// per boot at 8 MiB against 4.4 to 6.3 at 4 MiB). REMOTE_HOLD_KIB still overrides. Ships only while the final run shows 0 deaths.
export const SPLIT_HOLD_BYTES = 8192 * 1024;
export function holdDefault(index, wholeBytes) {
	return isSplitIndex(index) ? SPLIT_HOLD_BYTES : wholeBytes;
}

// The per-request fetch cap a pack index wants by default (pagefeather#1560). A whole-pack file past the cap is a compile from
// source, free and correct. A lazy file has no such fallback: its cold bodies exist only in the pack, so a capped fetch is a PHP
// fatal ("Cannot load the body of ..."). A cold boot of the big Woo sample store on a split build fetched 62 packs (18 MiB) in its
// first request, past the whole-pack default of 64 once the boot and site packs were added. 256 is 4x that and far under the
// platform's 10,000 subrequests per invocation. REMOTE_FETCH_CAP still overrides.
// 2026-12-12 (pagefeather#2136): 512. The default b-dosql build has no hot set (#2089), so its boot reads 68 to 69 distinct packs
// and, at the 8 MiB held budget, refetches them to the 256 cap (opcache-build runs 48957194364 and 48959895749: boot rfN=256, 4 opens
// capped), so 256 left no margin. A pack fetch is ENV.ASSETS.fetch (index/packs.mjs fetchRemotePack), and it COUNTS as a subrequest (Gate 0).
// So this cap fits Workers Paid (10,000) and every WfP site; it does not fit Free (50), which a site already exceeded at 256 (docs/guide/limits.md:
// WooCommerce needs Paid). The held budget stays 8 MiB (more is resident memory next to the 128 MiB wall); the real fix is a hot set (#1570).
export const SPLIT_FETCH_CAP = 512;
export function fetchCapDefault(index, wholeCap) {
	return isSplitIndex(index) ? Math.max(wholeCap, SPLIT_FETCH_CAP) : wholeCap;
}
