// The object-cache L2 (KV) write path on approach A (#500). Every persistent set wrote through to
// KV, and WordPress re-sets hot keys on most requests, often to the same value. KV takes about one
// write per second per key, so under load many isolates writing one key got 429s: 1512 "KV PUT
// failed: 429 Too Many Requests" in the 5/25/50-user run on wp-a-lean (2026-11-14, #394), each a
// wasted subrequest, and the KV copy of that key stale. Per isolate, this writer:
//   - skips a PUT when the value equals what this isolate last wrote or read for the key, unless the
//     KV copy is near its expiry (refreshAfterMs);
//   - coalesces: at most one PUT per key per minGapMs; a newer value inside the gap is written once
//     when the gap ends (the LATEST value, never dropped, so KV does not keep an old one);
//   - caps the PUTs one request may start (capPerRequest). The cap does NOT include a write that waits for
//     the gap: it is checked in set(), not when a waiting write runs, so one request can schedule more writes
//     than the cap, one for each key written less than minGapMs before (#4064). Counting them would take new
//     values out of the store. Up to the delete limit (maxDrops) it would save no store operation, since a
//     write past the cap becomes a delete. Past that limit, on a site with a key token, it would save some,
//     because the token is dropped and every entry of the site is left behind.
//     A waiting write is counted when it starts, maybe against a later request. Past the cap the value stays
//     in the isolate's Map only, and the store must not keep an older one (#4048): the key is deleted, unless
//     this request read the key and it was not there. The last value this isolate knows is no proof:
//     it can be old, and another instance writes the same keys.
//     Deletes are bounded per request (maxDrops); past the bound, overflow() may leave the whole
//     store behind (a new key token). When it returns null (there is no token), every key is still
//     deleted. When it starts and then fails, no more deletes are sent in that request (#4074);
//   - counts every outcome (put, skipped, coalesced, capped, throttled for a 429, failed) instead of
//     logging each one. A delete always goes through (it removes a value; a stale one would serve).
//   - bounds the memory of that comparison (#711). `last` keeps at most 1024 keys and 2 MiB of
//     values. A write, a read, or a same-value skip moves the key to the newest end, and past either
//     cap the oldest key is dropped. A dropped key is written on its next set. A key still held is
//     still skipped. One value bigger than the byte cap is not kept.

export function createL2Writer({ put, del, now = () => Date.now(), minGapMs = 1000, refreshAfterMs = 45000, capPerRequest = 32, maxDrops = () => 200, overflow = () => null, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), lastEntries = 1024, lastBytes: lastBytesMax = 2 * 1024 * 1024 }) {
	const last = new Map(); // key -> { v, t }, oldest first: what this isolate last wrote or read, and when
	let lastBytes = 0;
	const lastPut = new Map(); // key -> the time of the last PUT started
	const pending = new Map(); // key -> { v, ttl } the latest value waiting for the gap to end
	const counts = { put: 0, skipped: 0, coalesced: 0, capped: 0, dropped: 0, throttled: 0, failed: 0 };
	let thisRequest = 0;
	const missed = new Set(); // keys this request read and the store did not hold
	let drops = 0, left = false; // left: overflow() answered in this request
	const fail = (e) => {
		if (/\b429\b|Too Many Requests/i.test(String((e && e.message) || e))) counts.throttled++;
		else counts.failed++;
	};
	const dropOldest = () => {
		const k = last.keys().next().value;
		lastBytes -= last.get(k).v.length;
		last.delete(k);
	};
	// Re-insert k at the newest end. A value over the byte cap is forgotten instead of kept.
	const remember = (k, v) => {
		const prev = last.get(k);
		if (prev) { lastBytes -= prev.v.length; last.delete(k); }
		const n = v.length;
		if (n > lastBytesMax) return;
		while (last.size > 0 && (last.size >= lastEntries || lastBytes + n > lastBytesMax)) dropOldest();
		last.set(k, { v, t: now() });
		lastBytes += n;
	};
	const touch = (k) => {
		const e = last.get(k);
		if (!e) return;
		last.delete(k);
		last.set(k, e);
	};
	const start = (k, v, ttl) => {
		counts.put++;
		thisRequest++;
		lastPut.set(k, now());
		missed.delete(k);
		remember(k, v);
		let p;
		try {
			p = Promise.resolve(put(k, v, ttl));
		} catch (e) {
			p = Promise.reject(e);
		}
		// A 429 is counted, never an unhandled rejection. The store does not hold v, so it is forgotten, unless a newer value
		// of k took its place (#4075).
		return p.catch((e) => { fail(e); if (last.get(k)?.v === v) forget(k); });
	};
	const forget = (k) => {
		const prev = last.get(k);
		if (prev) { lastBytes -= prev.v.length; last.delete(k); }
	};
	const remove = (k) => {
		let p;
		try {
			p = Promise.resolve(del(k));
		} catch (e) {
			p = Promise.reject(e);
		}
		return p.catch(fail);
	};
	// Write the pending entry of k after the gap: its latest value, or its delete.
	const later = (k, since) => sleep(Math.max(0, minGapMs - since)).then(() => {
		const w = pending.get(k);
		pending.delete(k);
		if (!w) return undefined;
		if (!w.drop) return start(k, w.v, w.ttl);
		lastPut.set(k, now());
		return remove(k);
	});
	// #4048: the new value is not written, so the store must not keep an older value of k.
	const drop = (k) => {
		const had = pending.has(k);
		if (!had && missed.has(k)) return null;
		forget(k);
		if (had && pending.get(k).drop) return null; // its delete waits already: no new delete, none counted (#4073)
		if (left) { pending.delete(k); return null; }
		if (drops >= maxDrops()) {
			const gone = overflow();
			if (gone) { left = true; pending.delete(k); return gone; }
		}
		drops++;
		counts.dropped++;
		const since = now() - (lastPut.get(k) || -Infinity);
		if (!had && since >= minGapMs) { lastPut.set(k, now()); return remove(k); }
		pending.set(k, { drop: true }); // the store takes one write per second for a key, a delete too
		return had ? null : later(k, since);
	};
	return {
		counts,
		/** A new request: its PUT cap and its drop limit start again. */
		beginRequest() { thisRequest = 0; drops = 0; left = false; missed.clear(); },
		/** A store read answered that it holds nothing for k (never call this for a read that failed or was not made). */
		noteMiss(k) { forget(k); missed.add(k); },
		/** A store read returned v for k: a later set of the same v needs no PUT, and a set of any other value does.
		 * Within a minute of an own write, another value can be a late KV answer: then nothing is known. */
		noteRead(k, v) {
			missed.delete(k);
			const seen = last.get(k);
			if (seen && seen.v === v) touch(k);
			else if (now() - (lastPut.get(k) || -Infinity) < 60_000) forget(k);
			else remember(k, v);
		},
		/** A persistent set of k to v (KV ttl seconds). Returns the promise to waitUntil, or null. */
		set(k, v, ttl) {
			const seen = last.get(k);
			if (seen && seen.v === v && now() - seen.t < refreshAfterMs && !pending.has(k)) { counts.skipped++; touch(k); return null; }
			if (thisRequest >= capPerRequest) { counts.capped++; return drop(k); }
			const since = now() - (lastPut.get(k) || -Infinity);
			if (since >= minGapMs && !pending.has(k)) return start(k, v, ttl);
			// Inside the gap: keep the newest value, and write it once when the gap ends.
			counts.coalesced++;
			const had = pending.has(k);
			pending.set(k, { v, ttl });
			return had ? null : later(k, since); // a scheduled run takes the newest value
		},
		/** A delete of k always goes through; it also forgets what this isolate knew of k. */
		del(k) {
			forget(k);
			pending.delete(k);
			return remove(k);
		},
	};
}
