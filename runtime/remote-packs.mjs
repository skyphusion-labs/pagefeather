// OPcache files that live in static-asset packs, fetched when PHP opens one (#563, #394 Gate 1).
//
// The build (opcache-remote.py) puts EVERY OPcache file in zips of about 1 MiB ("packs") under
// /_pf/<build-id>/ in the static assets, in the order a cold boot reads them, and writes an index:
// for each file, its pack and size; for each pack, its byte length and SHA-256. Only the index is
// in the bundle. There is no split and no boot pack (#394 issuecomment-6878206213). MEMFS gets a node per file
// at boot (so stat() needs no bytes), and the loader's open() asks open() here first (prepare.sh,
// the pagefeatherOpen hook). A file whose pack is not held yet returns a promise: PHP pauses until
// the pack is fetched and checked. Then the node's contents getter inflates from the held pack.
//
// Fail clean, never a half file:
// - a pack is used only if its length AND its SHA-256 match the index;
// - a fetch that fails, a mismatch, or the per-request cap makes the promise reject, and the loader
//   fails the open with EIO. For an OPcache file that is a file-cache miss: OPcache compiles the
//   script from source, its normal path. The page stays correct; only CPU is spent.
// - a pack that failed is not fetched again in the same request; the next request tries again.
// Every pack fetch is a subrequest (Gate 0, #394 issuecomment-6878010968: ASSETS.fetch counts
// against the limit), so a request fetches at most `cap` packs. Past that, opens fail as above.
// The held budget: at most holdBytes of packs are held (REMOTE_HOLD_KIB, default 4096), least
// recently used out first; the pack being opened is always kept. Packs end just over 1 MiB, so 4 MiB
// holds three. Measured (opcache-build run 43603733149, one runtime, home/shop/login/REST): 2 MiB held
// ONE pack and thrashed (86 fetches, 53 of them refetches); 4 MiB made 20 fetches on the cold boot
// and 39 over the 4 pages, peak 3,270 KiB, against the 14 MiB L1's boot pack held. A read of
// a file whose pack was evicted fails with EIO (the contents getter has the bytes or throws), and
// OPcache compiles that script: never a half file. Every pack is dropped at the end of a request
// (endRequest, next to evictLazy), so nothing is held across requests.
//
// The cap: Workers Paid allows 10,000 subrequests per invocation (Workers limits page, Nov 13 2026).
// A cold boot fetches about 20 packs at the 4 MiB budget (measured above). 64 is 3x that, and fails
// clean (a compile) far below the platform limit. A Free site (50) or a site with a
// lower [limits] subrequests must set REMOTE_FETCH_CAP below its own limit.

export const REMOTE_FETCH_CAP = 64;
export const REMOTE_HOLD_BYTES = 4096 * 1024;
// #1078: READ-AHEAD. When PHP opens a file whose pack is not held, the next REMOTE_AHEAD packs (the build orders them
// by cold-boot read, so the next pack is the likely next miss) start fetching AT ONCE, in parallel with the one PHP is
// waiting for. Measured on a WfP kind a site (pfbwk, 2026-11-29): a boot is 23 packs, fetched one after another at
// about 56 ms, 1,286 ms of its 1,731 ms. Each pack still goes through the same length and SHA-256 check as any other.
export const REMOTE_AHEAD = 2;
// #569 (Gate 2): site opens may go on to this per-request HARD cap (0.96 % of the Paid 10,000). The
// measured cold admin request is about 44 fetches in all (#394 issuecomment-6879197224).
export const SITE_FETCH_CAP = 96;
// #569: the site held budget, a CEILING (normal requests hold about 544 KiB). 2048 thrashed a compile
// boot (OPcache unable to serve, so every source is read: 87 fetches, and the checkout hit the hard
// cap). 8192 passed the cap (14 of 96), memory (a /_headroom reach of 108 MiB or more after a compile
// boot, against the 32 MiB line) and normal requests, on pf570m (#570 issuecomment-6880689593, -6880882169).
export const SITE_HOLD_BYTES = 8192 * 1024;

async function sha256hex(bytes) {
	const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	let s = '';
	for (const b of h) s += b.toString(16).padStart(2, '0');
	return s;
}

// One request's subrequest budget, shared by the OPcache and the site packs (#569). OPcache opens
// stop at the SOFT cap: past it, an OPcache file is a compile from source, free and correct. Site
// opens may go on to the HARD cap: a site file that cannot be fetched is an honest 500, so site
// needs the headroom. Each fetch, a retry included, takes one. reset() at the end of a request.
export function createFetchBudget({ soft = REMOTE_FETCH_CAP, hard = SITE_FETCH_CAP } = {}) {
	let n = 0;
	return {
		get n() { return n; },
		soft,
		hard,
		take(limit) {
			if (n >= (limit === 'hard' ? hard : soft)) return false;
			n++;
			return true;
		},
		reset() { n = 0; },
	};
}

// index: { id, packs: [{ name, bytes, sha256 }], files: { <name>: [packNo, size] }, hot?, boot? }
//   boot (ab1210, #2151): the boot plan, the pack numbers a boot reads, ascending (opcache-remote.py); absent on a build without one.
//     kick() starts its head at boot, and open() reads ahead along it. Entries that are not integers, are out of range or name a cold
//     pack are dropped at load.
//   hot (site, #569): { name, bytes, sha256 }, the pack of the files with packNo -1. It is fetched
//   once per runtime and held across requests, outside the LRU budget.
// fetchPack(name) -> Promise<Uint8Array> (throws on a non-200); parse(bytes) -> zip entries
// ({ name, data(out) }, index.js zipEntries); stats: the counters x-perf reads, named prefix + N,
// Bytes, Ms, Fail, Capped, Retry ('rf' OPcache, 'rs' site).
// budget/limit: a shared createFetchBudget and which cap this instance stops at. Without one, a
//   budget of its own at `cap` (the #565 shape), reset by endRequest.
// retries/retryDelayMs/sleep: a failed fetch is tried again `retries` times after a fixed delay
//   (site: 1, so one transient ASSETS hiccup is not a 500). Each retry is counted, and needs budget.
// A pack fetch is bounded (pagefeather#1549): workerd may drop a promise so it never settles, and a request awaiting it would hang
// with no log line. On expiry the fetch REJECTS naming the pack and the limit: the existing failure path (logged, EIO to PHP, the
// pack failed for this request only) takes over, and the next request fetches again. 0 turns it off.
export const REMOTE_FETCH_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, what) {
	if (!(ms > 0)) return promise;
	let timer;
	const limit = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(what + ' did not finish within ' + ms + ' ms')), ms);
	});
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function createRemotePacks({ index, fetchPack, parse, stats, cap = REMOTE_FETCH_CAP, holdBytes = REMOTE_HOLD_BYTES, log = () => {}, prefix = 'rf', budget = null, limit = 'soft', retries = 0, retryDelayMs = 50, fetchTimeoutMs = REMOTE_FETCH_TIMEOUT_MS, sleep = realSleep, ahead = 0, local = null }) {
	// packNo -> Map(name -> entry), this request only. A Map keeps insertion order: the first key is
	// the least recently used pack (touch() moves a pack to the end).
	const held = new Map();
	// ab1210 (#2151): the BOOT PLAN, index.boot, the non-cold packs at least half of the traced boot requests read, in pack
	// order (opcache-remote.py). With a plan, a read-ahead follows it (the next planned packs, not pack number + 1) and kick()
	// starts its head at once. An unknown or bad entry is dropped, so a hand-edited or old index only loses the plan, never
	// a pack: every fetch it starts goes through load() and fetchChecked() like any other.
	const plan = Array.isArray(index.boot)
		? [...new Set(index.boot.filter((n) => Number.isInteger(n) && n >= 0 && n < index.packs.length && !index.packs[n].cold))]
		: [];
	// A read-ahead pack lands while PHP still reads the current one: the budget grows by `ahead` packs (about 1.2 MiB each)
	// so the pack being read is never the one evicted to make room for the next.
	// Except: a build WITH a boot plan keeps the held budget exactly at holdBytes (ab1210, #2151): a plan read-ahead follows the order the boot reads,
	// so the pack being read is the newest-touched and the oldest one goes first; the extra ahead packs are not needed, and without this
	// the plan's default read-ahead (planAheadDefault) raised a split build's held memory from REMOTE_HOLD_KIB (8192) to 10752 KiB (measured
	// rfHeldKiB 10747 against 7641 on main, same 17 fetches). A build with no plan keeps the #1078 growth.
	const holdLimit = holdBytes + (plan.length ? 0 : ahead * 1280 * 1024);
	let heldBytes = 0;
	let heldMax = 0;
	let lastHeldMax = 0;
	let hot = null; // the hot pack's Map(name -> entry), held for the life of this runtime
	const distinct = new Set(); // packs fetched in this request: N minus this is the refetch (thrash) count
	let lastDistinct = 0;
	const pending = new Map(); // packNo -> promise of the fetch in flight, THIS request only
	const fetched = new Set(); // #5093: packNo that arrived whole in this request (distinct also has the failed ones)
	// #569 audit (the #568 class): every fetch is started by an open() of a live request and awaited
	// by it, through the loader's Suspending import; nothing here runs in the background, so nothing
	// needs waitUntil. But a request can END with a fetch in flight (an exception, a dropped isolate
	// task), and workerd may drop that promise so it never settles. epoch makes such a fetch harmless:
	// endRequest() forgets it (the next request fetches again, never waits on it), and a late result
	// of an ended request is thrown away, never held in the next one.
	let epoch = 0;
	const failed = new Set(); // packNo that failed in this request
	const own = !budget;
	const bud = budget || createFetchBudget({ soft: cap, hard: cap });
	const lim = budget ? limit : 'soft';
	let cappedLogged = false;
	const K = (s) => prefix + s;
	for (const s of ['N', 'Bytes', 'Ms', 'Fail', 'Capped', 'Retry', ...(local ? ['Hit', 'Put', 'Bad'] : [])]) if (typeof stats[K(s)] !== 'number') stats[K(s)] = 0;
	const packAt = (packNo) => (packNo === -1 ? index.hot : index.packs[packNo]);
	const planPos = new Map(plan.map((n, i) => [n, i]));

	function touch(packNo) {
		const m = held.get(packNo);
		held.delete(packNo);
		held.set(packNo, m);
	}
	function hold(packNo, m, size) {
		if (packNo === -1) {
			hot = m;
			return;
		}
		held.set(packNo, m);
		heldBytes += size;
		// Least recently used out first, but never the pack just fetched.
		for (const k of held.keys()) {
			if (heldBytes <= holdLimit || k === packNo) break;
			held.delete(k);
			heldBytes -= index.packs[k].bytes;
		}
		if (heldBytes > heldMax) heldMax = heldBytes;
	}
	function capped(pk, l = lim) {
		stats[K('Capped')]++;
		if (!cappedLogged) log({ m: 'remote', kind: prefix, capped: l === 'hard' ? bud.hard : bud.soft, pack: pk.name }); // once per request, loudly
		cappedLogged = true;
		return new Error('remote fetch cap ' + (l === 'hard' ? bud.hard : bud.soft) + ' reached');
	}
	// Length and SHA-256 against the bundled index, for every pack from every source (a fetch or the local store).
	async function check(pk, bytes) {
		if (bytes.length !== pk.bytes) throw new Error(pk.name + ': ' + bytes.length + ' bytes, the index says ' + pk.bytes);
		const h = await sha256hex(bytes);
		if (h !== pk.sha256) throw new Error(pk.name + ': SHA-256 mismatch');
		return bytes;
	}
	async function fetchChecked(pk) {
		return check(pk, await withTimeout(fetchPack(pk.name), fetchTimeoutMs, pk.name));
	}
	// The local pack store (pagefeather#3176, pack-store.mjs; default off): read(pk) -> bytes | null, write(pk, bytes). A store
	// hit takes no fetch budget (it is not a subrequest) and is still checked above. A store that throws, or bytes that fail the
	// check, count Bad and fall back to the checked fetch and its cap (N12). It is not tried again for the pack in this request.
	function localRead(pk) {
		if (!local) return null;
		try {
			return local.read(pk);
		} catch (e) {
			stats[K('Bad')]++;
			log({ m: 'remote', kind: prefix, store: String((e && e.message) || e).slice(0, 200), ...where() });
			localDrop(pk);
			return null;
		}
	}
	// A pack that failed a check is removed from the store, so the checked fetch that follows stores a good copy (#3194, 1).
	function localDrop(pk, at) {
		try {
			if (local && typeof local.drop === 'function') local.drop(pk, at);
		} catch (e) {
			log({ m: 'remote', kind: prefix, store: 'drop: ' + String((e && e.message) || e).slice(0, 200), ...where(at) });
		}
	}
	function localWrite(pk, bytes, at) {
		if (!local) return;
		try {
			if (local.write(pk, bytes, at) === 'ok') stats[K('Put')]++;
		} catch (e) {
			stats[K('Bad')]++;
			log({ m: 'remote', kind: prefix, store: String((e && e.message) || e).slice(0, 200), ...where(at) });
		}
	}
	// pagefeather#3221: the handle and object of the store call, on every store log line (a store without where() adds nothing).
	// at: the handle this load pinned (D3); a write or drop after an await logs THAT object, never the turn's of now.
	function where(at) {
		try { return local && typeof local.where === 'function' ? local.where(at) : {}; } catch { return {}; }
	}
	const specs = new Set(); // packNo fetches started by a read-ahead, not by an open
	function load(packNo, speculative = false) {
		if (packNo === -1 ? hot !== null : held.has(packNo)) {
			if (packNo !== -1) touch(packNo);
			return null;
		}
		if (pending.has(packNo)) return pending.get(packNo);
		const pk = packAt(packNo);
		if (failed.has(packNo)) return Promise.reject(new Error(pk.name + ' failed earlier in this request'));
		// A COLD pack (a lazy file's bodies, #582 E2) has no compile fallback: past the cap it is a PHP fatal, so it takes the
		// hard cap, never the soft one (pagefeather#1560).
		const lm = pk.cold ? 'hard' : lim;
		// REVIEW-3255-ERNST D3: the store handle of THIS load, taken now (inside the PHP turn that started it). A write or a drop after
		// the await goes to this object only: a late read-ahead is still stored in its own object, never in the next turn's.
		const at = local && typeof local.pin === 'function' ? local.pin() : undefined;
		const stored = localRead(pk);
		if (!stored) {
			if (!bud.take(lm)) return Promise.reject(capped(pk, lm));
			stats[K('N')]++;
			distinct.add(packNo);
		}
		if (speculative) specs.add(packNo);
		const t = Date.now();
		const mine = epoch;
		const p = (async () => {
			let bytes;
			let fromStore = false;
			if (stored) {
				try {
					bytes = await check(pk, stored);
					fromStore = true;
					stats[K('Hit')]++;
				} catch (e) {
					stats[K('Bad')]++;
					log({ m: 'remote', kind: prefix, store: String((e && e.message) || e).slice(0, 200), ...where(at) });
					localDrop(pk, at);
					if (!bud.take(lm)) throw capped(pk, lm);
					stats[K('N')]++;
					distinct.add(packNo);
				}
			}
			for (let attempt = 0; !fromStore; attempt++) {
				try {
					bytes = await fetchChecked(pk);
					localWrite(pk, bytes, at); // the handle of this load (D3), not the one of the turn that runs now
					break;
				} catch (e) {
					if (attempt >= retries) throw e;
					stats[K('Retry')]++;
					log({ m: 'remote', kind: prefix, retry: String((e && e.message) || e).slice(0, 200) });
					await sleep(retryDelayMs);
					if (!bud.take(lm)) throw capped(pk, lm);
					stats[K('N')]++;
				}
			}
			if (mine !== epoch) throw new Error(pk.name + ': its request ended before the fetch did');
			const m = new Map();
			for (const e of parse(bytes)) m.set(e.name, e);
			hold(packNo, m, bytes.length);
			fetched.add(packNo);
			stats[K('Bytes')] += bytes.length;
		})().then(
			() => {
				stats[K('Ms')] += Date.now() - t;
				if (mine === epoch) {
					pending.delete(packNo);
					specs.delete(packNo);
				}
			},
			(e) => {
				stats[K('Ms')] += Date.now() - t;
				if (mine !== epoch) throw e; // an ended request's fetch: no count, no mark on the next request
				stats[K('Fail')]++;
				// A failed READ-AHEAD never poisons the request: the pack is not marked failed, so the next open of one of its
				// files fetches it again, and judges it again. Only a fetch an open waited for marks the pack failed.
				if (!specs.has(packNo)) failed.add(packNo);
				specs.delete(packNo);
				pending.delete(packNo);
				log({ m: 'remote', kind: prefix, fail: String((e && e.message) || e).slice(0, 200) });
				throw e;
			},
		);
		// A stale fetch (its request ended) rejects into a chain nobody awaits any more; mark it handled
		// so it never logs as an unhandled rejection. Anyone who IS waiting still gets the rejection.
		p.catch(() => {});
		pending.set(packNo, p);
		return p;
	}

	// Start the next `ahead` packs now. Never past the last pack, never one that is held, in flight or failed, and never past the
	// request's fetch budget (a read-ahead that cannot be afforded is simply not started: no Capped count, no log). A
	// read-ahead that fails is not an error of this request: the pack is fetched again, and judged, when PHP opens one of its files.
	function readAhead(packNo) {
		if (plan.length) {
			const at = planPos.get(packNo);
			if (at === undefined) return; // a pack off the plan (a rare one): no window from it
			for (let n = at + 1; n <= at + ahead && n < plan.length; n++) if (!startAhead(plan[n])) return;
			return;
		}
		for (let n = packNo + 1; n <= packNo + ahead && n < index.packs.length; n++) {
			if (index.packs[n].cold) return; // the cold packs (#582 E2) follow every boot pack: a read-ahead never fetches one
			if (!startAhead(n)) return;
		}
	}
	// One read-ahead fetch. false: stop the window (the budget has no slack left). A pack held, in flight or failed is skipped.
	// #5093: so is one this request already fetched and has evicted. It is fetched again only when an open asks for it.
	function startAhead(n) {
		if (held.has(n) || pending.has(n) || failed.has(n) || fetched.has(n)) return true;
		if (bud.n >= (lim === 'hard' ? bud.hard : bud.soft) - 1) return false;
		const p = load(n, true);
		if (p) p.catch(() => {});
		return true;
	}

	return {
		files: index.files,
		// null: no wait (not a remote file, or its pack is held). A promise: wait for the pack.
		open(name) {
			const f = index.files[name];
			if (f === undefined) return null;
			const p = load(f[0]);
			// Without a plan the window moves only when a pack is fetched (the #1078 shape). With one it moves on every open of a
			// planned pack, held or not, so a pack the window already brought in still starts the next one.
			if ((p !== null || plan.length) && ahead > 0 && f[0] >= 0) readAhead(f[0]);
			// An open that joins a read-ahead fetch still in flight: if that fetch fails, the open fetches the pack itself, once.
			if (p !== null && specs.has(f[0])) return p.catch(() => load(f[0]) || undefined);
			return p;
		},
		// ab1210 (#2151): at boot, before the first open, start the head of the plan: the first ahead + 1 planned packs, together.
		// Returns how many fetches it started (0: no plan, or read-ahead off). Same budget slack rule as a read-ahead.
		kick() {
			if (!plan.length || !(ahead > 0)) return 0;
			let started = 0;
			for (let i = 0; i <= ahead && i < plan.length; i++) {
				const n = plan[i];
				if (held.has(n) || pending.has(n) || failed.has(n)) continue;
				if (!startAhead(n)) break;
				started++;
			}
			return started;
		},
		// Whether data(name) has the bytes now. It inflates nothing.
		has(name) {
			const f = index.files[name];
			const m = f === undefined ? null : f[0] === -1 ? hot : held.get(f[0]);
			return !!(m && m.get(name));
		},
		// The bytes of a remote file from its held pack, or null when the pack is not held.
		data(name, out) {
			const f = index.files[name];
			const m = f === undefined ? null : f[0] === -1 ? hot : held.get(f[0]);
			const e = m && m.get(name);
			return e ? e.data(out) : null;
		},
		// What this runtime really uses (the live read-back of /_mem): the held budget, the read-ahead, the cap.
		tuning: () => ({ holdKiB: Math.round(holdLimit / 1024), ahead, plan: plan.length, cap: lim === 'hard' ? bud.hard : bud.soft }),
		// #582 E2: the byte ranges of a split lazy-body .bin (index.files[name][2]), or null for a whole file.
		seg(name) {
			const f = index.files[name];
			return f !== undefined && f.length > 2 ? f[2] : null;
		},
		// The hot entry of a split file, as a self-contained copy that outlives its pack (entry.raw()), or null when the
		// boot pack is not held. A parse that gives no raw() hands the entry itself (tests).
		hotEntry(name) {
			const f = index.files[name];
			const m = f === undefined ? null : held.get(f[0]);
			const e = m && m.get(name + '#h');
			return e ? (typeof e.raw === 'function' ? e.raw() : e) : null;
		},
		// null: the cold pack of this file is held (or the file has none). A promise: wait for it. A failed cold fetch is
		// never marked failed in this request (a read-ahead's rule): a later call of a cold body fetches it again, once more
		// at once if this open joined a fetch that failed.
		openCold(name) {
			const f = index.files[name];
			const c = f !== undefined && f.length > 2 && f[2].c ? f[2].c[0] : -1;
			if (c < 0) return null;
			const p = load(c, true);
			return p === null ? null : p.catch(() => load(c, true) || undefined);
		},
		// The cold entry of a split file inflated (its cold ranges joined), or null when its cold pack is not held.
		coldData(name, out) {
			const f = index.files[name];
			const c = f !== undefined && f.length > 2 && f[2].c ? f[2].c[0] : -1;
			const m = c < 0 ? null : held.get(c);
			const e = m && m.get(name + '#c');
			return e ? e.data(out) : null;
		},
		endRequest() {
			epoch++;
			pending.clear();
			specs.clear(); // a kicked fetch of the ended request never reaches its own cleanup: the next request must not read its pack as a read-ahead (REVIEW-2158-ERNST B3)
			held.clear();
			heldBytes = 0;
			lastHeldMax = heldMax;
			heldMax = 0;
			lastDistinct = distinct.size;
			distinct.clear();
			fetched.clear();
			failed.clear();
			if (own) bud.reset();
			cappedLogged = false;
		},
		heldPacks: () => held.size,
		// The high-water of held pack bytes in the request that ended last (x-perf rfHeldKiB), the hot
		// pack not included (its fixed cost is index.hot.bytes).
		lastHeldMax: () => lastHeldMax,
		// Distinct packs fetched in the request that ended last (x-perf rfPacks).
		lastDistinct: () => lastDistinct,
		hotHeld: () => hot !== null,
	};
}

// #569 (Gate 2, the HYBRID): the loader hooks for SITE files (site.zip names, no leading slash).
// OPcache opens a .php source it then serves from its cache WITHOUT reading it (step 3, #394
// issuecomment-6879862441: 37,721 of 37,721 opened-but-unread site files were .php), so:
// - a .php is fetched at its FIRST READ (pagefeatherRead, prepare.sh PY6), and pinned from that read
//   to its close;
// - every other site file is fetched at its OPEN (pagefeatherOpen, PY5), and pinned from the open, so
//   a failure stays a clean false (a failed READ makes @file_get_contents return "", Gate 0b).
// The node gets pagefeatherName and pagefeatherPin from attachLazyContents (tag.pin 'read').
export function createSiteHooks(remote, isPhp = (name) => name.endsWith('.php')) {
	return {
		pinMode: (name) => (isPhp(name) ? 'read' : 'open'),
		// null: open now (not a site file, a .php, or its pack is held). A promise: wait for the pack.
		open(path) {
			const name = path.charCodeAt(0) === 47 ? path.slice(1) : path;
			if (remote.files[name] === undefined || isPhp(name)) return null;
			return remote.open(name);
		},
		read(stream) {
			const node = stream && stream.node;
			if (!node || typeof node.pagefeatherPin !== 'function' || stream.pfPinned) return null;
			const p = remote.open(node.pagefeatherName);
			if (!p) {
				node.pagefeatherPin(stream); // throws EIO (an ErrnoError) if the bytes cannot be had
				return null;
			}
			return p.then(() => node.pagefeatherPin(stream));
		},
	};
}

// #569: the BOOT SELF-CHECK (after Gate 0b's red control read files as EMPTY, silently). A known
// remote .php (site-remote.py records [name, size, sha256]) is read through PHP at boot: the read
// path a site depends on. Anything but its exact size and SHA-256 fails the boot, loudly.
export function selfCheckCode([name]) {
	return '<?php $c = @file_get_contents(' + JSON.stringify('/' + name) + '); echo is_string($c) ? strlen($c) . "|" . hash("sha256", $c) : "false";';
}
export function checkSelfCheck(text, [name, size, sha256]) {
	const want = size + '|' + sha256;
	if (String(text).trim() !== want) throw new Error('site self-check failed: /' + name + ' read as ' + JSON.stringify(String(text).slice(0, 80)) + ', want ' + want + ' (SITE_REMOTE reads are not working; the boot is refused)');
}
