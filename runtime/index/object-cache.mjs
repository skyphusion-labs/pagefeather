// The object cache of the engine (#2011, step of #1320; map: docs/engineering/engine-map.md, "Object cache").
// MOVED from runtime/index.js, bodies unchanged except where module state became a parameter:
//   oc          the state object, created once in index.js: { objectCache, objectCacheBytes, objectCacheCap, ocReq, ocCtx,
//               ocL2W, ocvMissLogged }. The old module lets are its fields. Read as oc.field at the point of use.
//   getEnv      an accessor, () => ENV in index.js: the Worker env, READ LIVE where the old code read the ENV binding after
//               an await or inside the L2 writer's closures (the writer is made once and outlives a request).
//   env         a value, where the old code read ENV once at the call (ocL2On, ocTtlMs).
//   getUndoLog  an accessor, () => undoLog in index.js: undoLog is rebound by undo() in the database area, and each read here
//               stays a live read at the same point as before.
//   stats       the isolate counters object (mutated, never rebound).
//   isolateId   ISOLATE_ID, for the one log line that carries it.
// oc.ocCtx is the current request ctx. index.js sets it at the start of handleInner; outbound HTTP (selfFetchFromCache,
// httpHop, httpOp) READS it for the self-fetch recursion guard (inObject, overflowed), so it stays on the one oc object.
import { createL2Writer } from '../oc-l2-writer.mjs';
import { OBJECT_CACHE_MAX_BYTES, nextObjectCacheCap } from '../object-cache-cap.mjs';
import { isVersionedKey, isSeqKey, seqTtlS, l1ExpFor } from '../oc-l1.mjs';
import { ocGroupOf, ocKvKey } from './pure.mjs';
// isSeqKey: the seqlock salt (runtime/seqlock.mjs) is s<N>; the trigger salt is v<N>

// Object cache across requests (php/object-cache.php, docs/research/perf-dosql.md), in
// the PHP object with DB_IN_DO only: one object is the only writer, so
// WordPress's own deletes keep it exact. Least recently used goes first past
// OBJECT_CACHE_BYTES (values are base64 strings; their length is counted).
export const OBJECT_CACHE_BYTES = OBJECT_CACHE_MAX_BYTES;
export function objectCacheClear(oc) {
	oc.objectCache.clear();
	oc.objectCacheBytes = 0;
}
// #766: the object-cache keys this request wrote (set or del), so a request that met a reset-class SQL failure can
// take them back. Such a request saw failed statements as empty results (a product query that found nothing), and the
// cache would otherwise hand that to every later request: a 404 for a product that exists. poisoned also stops the
// request's L2 sets that the undo log still holds (#352 defer), which run after the response.
// optKeys / held (skyphusion-labs/pagefeather#2200, O4 of TM-BQ1211-ERNST): the options keys under the seqlock that this request set, and
// their KV writes, which are HELD until the request ends (ocReqSettle). settled: the request has ended; nothing more is taken for it.
export function ocReqBegin(oc) { oc.ocReq = { writes: new Set(), poisoned: false, optKeys: new Set(), held: new Map(), settled: false }; oc.objectCacheCap = OBJECT_CACHE_BYTES; }
// O4: the end of a PHP run, once, BEFORE the database handler's end() (the version-only bump of a poisoned run is sent by that end()).
// failed: the run met a failed statement. WordPress caches an empty alloptions when its read fails, and a failed read can leave
// notoptions or a single option wrong too; so a run that saw a failed statement keeps NONE of the options it set: its L1 entries are
// dropped, its KV writes are never sent, and oc.seqPoison moves the options version once (a version-only bump, no lease).
// A clean run sends the held KV writes now. Names and counts only (O8): no key text and no value leaves this function.
export function ocReqSettle(oc, r, failed, log = (o) => console.log(JSON.stringify(o))) {
	if (!r || r.settled) return { sent: 0, dropped: 0 };
	r.settled = true;
	if (!r.optKeys.size) return { sent: 0, dropped: 0 };
	if (failed || r.poisoned) {
		r.poisoned = true;
		const dropped = r.optKeys.size;
		for (const k of r.optKeys) objectCacheDrop(k, oc);
		r.held.clear();
		if (typeof oc.seqPoison === 'function') oc.seqPoison('options');
		log({ '@event': 'oc-options-dropped', m: 'oc-options-dropped', n: dropped }); // a count: never a key, never a value (O8)
		return { sent: 0, dropped };
	}
	let sent = 0;
	for (const doSet of r.held.values()) { doSet(); sent++; }
	r.held.clear();
	return { sent, dropped: 0 };
}
export function ocReqForget(oc, getEnv) {
	const r = oc.ocReq;
	if (!r) return { n: 0, groups: {} };
	r.poisoned = true;
	const l2 = ocL2On(getEnv());
	const groups = {};
	for (const k of r.writes) {
		objectCacheDrop(k, oc);
		const g = ocGroupOf(k).slice(-40);
		groups[g] = (groups[g] || 0) + 1;
		if (l2 && oc.ocCtx) { try { oc.ocCtx.waitUntil(ocL2Writer(oc, getEnv).del(ocKvKey(k))); } catch {} }
	}
	return { n: r.writes.size, groups };
}
export function objectCacheDrop(k, oc) {
	const e = oc.objectCache.get(k);
	if (!e) return false;
	oc.objectCache.delete(k);
	oc.objectCacheBytes -= e.n;
	return true;
}
export function ocCount(k, field, stats) { const g = ocGroupOf(k) + "." + field; stats.ocGroups[g] = (stats.ocGroups[g] || 0) + 1; }

// L2 (KV) object cache (#218), BEHIND the in-isolate Map: a cold isolate reads a
// shared KV store instead of MySQL. Only groups PHP already persists reach here (the
// OBJECT_CACHE_GROUPS allowlist and salted groups; the Woo correctness groups never
// send a bridge op), so L2 inherits that safety by construction. Off unless the OC_KV
// binding is present and OBJECT_CACHE_L2=on, so b-dosql and D1 are untouched. Staleness
// is bounded: a del writes through to KV, and an allowlisted group already tolerates the
// bounded-TTL class of staleness; KV's min 60 s expiry is the cross-isolate bound.
// #500: one KV writer per isolate: skip an unchanged PUT, at most one PUT per key per second (the
// latest value), a cap per request, and 429s counted (oc-l2-writer.mjs). Made on first use.
export function ocL2Writer(oc, getEnv) {
	if (!oc.ocL2W) oc.ocL2W = createL2Writer({ put: (k, v, ttl) => getEnv().OC_KV.put(k, v, { expirationTtl: ttl }), del: (k) => getEnv().OC_KV.delete(k) });
	return oc.ocL2W;
}
export function ocL2On(env) { return !!(env && env.OBJECT_CACHE_L2 === 'on' && env.OC_KV); }
export function ocTtlMs(env) { const t = Math.max(0, Math.min(3600, parseInt(env && env.OBJECT_CACHE_TTL, 10) || 10)); return t * 1000; }
export function ocStore(k, v, exp, oc) {
	const n = k.length + v.length;
	if (n > oc.objectCacheCap / 4) return false;
	objectCacheDrop(k, oc);
	oc.objectCache.set(k, { v, exp, n });
	oc.objectCacheBytes += n;
	for (const kk of oc.objectCache.keys()) { if (oc.objectCacheBytes <= oc.objectCacheCap) break; objectCacheDrop(kk, oc); }
	return true;
}
// Invalidation cancels writes still held by the request or the undo log.
function cancelHeldCacheWrites(oc, undo, matches) {
	if (oc.ocReq) {
		for (const key of oc.ocReq.optKeys) {
			if (!matches(key)) continue;
			oc.ocReq.held.delete(key);
			oc.ocReq.optKeys.delete(key);
		}
	}
	undo?.cancelDeferred(matches);
}
// #734: a missing versions table is logged once per isolate (m: ocv), so deploy/doctor can warn.
export async function objectCacheOp(op, getEnv, oc, stats, getUndoLog, isolateId) {
	stats.ocCalls++;
	if (op.op === 'vmiss') {
		if (!oc.ocvMissLogged) {
			oc.ocvMissLogged = true;
			console.log(JSON.stringify({ m: 'ocv', table: 'missing', iso: isolateId }));
		}
		return {};
	}
	const now = Date.now();
	const l2 = ocL2On(getEnv());
	if (op.op === 'get') {
		const out = [];
		for (const k of op.k) {
			ocCount(k, "get", stats);
			const e = oc.objectCache.get(k);
			if (e && !(e.exp && e.exp <= now)) {
				oc.objectCache.delete(k); oc.objectCache.set(k, e); // most recently used goes last
				stats.ocHits++; ocCount(k, "hit", stats); out.push(e.v); continue;
			}
			if (e) objectCacheDrop(k, oc); // expired
			ocCount(k, "miss", stats);
			if (l2) {
				let kv = null;
				const tl2 = Date.now();
				try { kv = await getEnv().OC_KV.get(ocKvKey(k)); } catch { kv = null; }
				stats.l2N++;
				stats.l2Ms += Date.now() - tl2;
				if (kv != null) {
					ocStore(k, kv, l1ExpFor(k, now, ocTtlMs(getEnv())), oc); // warm in this isolate; a versioned key has no time bound (#1078)
					ocL2Writer(oc, getEnv).noteRead(ocKvKey(k), kv); // #500: a set of the same value needs no PUT
					stats.ocHits++; stats.l2Hits++; ocCount(k, "l2hit", stats); out.push(kv); continue;
				}
				ocCount(k, "l2miss", stats);
			}
			out.push(null);
		}
		return { v: out };
	}
	if (op.op === 'set') {
		ocCount(op.k, "set", stats);
		if (getUndoLog()) getUndoLog().touch(op.k);
		const req0 = oc.ocReq; // #766
		if (req0) req0.writes.add(op.k);
		// #2159 F5: a seqlock key (group NUL s<N> NUL ...) is not stored by a request that has written the group: its own re-read of a row
		// it wrote in a transaction is uncommitted, and a rollback moves no version it could be cleared by before the next reader.
		const seqKey = isSeqKey(op.k);
		if (seqKey && typeof oc.seqWrote === 'function' && oc.seqWrote(ocGroupOf(op.k))) return { ok: true, skipped: 'written' };
		// O4: an options key under the seqlock is stored only by a request that is still running (it has a request record that has not
		// ended). No record (a cron leg, a run outside handleInner) or an ended one: it cannot be judged poisoned or clean, so nothing is stored.
		const seqOptions = seqKey && ocGroupOf(op.k) === 'options';
		if (seqOptions && (!req0 || req0.settled)) return { ok: true, skipped: 'no-run' };
		const n = op.k.length + op.v.length;
		if (n > oc.objectCacheCap / 4) return { ok: false };
		const ttlS = seqKey ? seqTtlS(op.ttl) : op.ttl; // O5: a seqlock key has a hard time bound whatever the caller or OBJECT_CACHE_TTL says
		ocStore(op.k, op.v, isVersionedKey(op.k) ? 0 : ttlS > 0 ? now + ttlS * 1000 : 0, oc); // #1078: a versioned key cannot go stale
		if (seqOptions) req0.optKeys.add(op.k);
		if (l2 && oc.ocCtx) {
			const ttl = Math.max(60, ttlS > 0 ? ttlS : 60);
			const key = op.k, kvKey = ocKvKey(key), value = op.v, ctx = oc.ocCtx;
			const doSet = () => {
				if (req0 && req0.poisoned) return;
				try {
					const write = ocL2Writer(oc, getEnv).set(kvKey, value, ttl);
					if (write) ctx.waitUntil(write);
				} catch {}
			};
			if (seqOptions) req0.held.set(key, doSet);
			else {
				const undo = getUndoLog();
				const hold = !!(undo && undo.pluginStatusHeld() && ocGroupOf(key) === 'options');
				if (!(undo && undo.defer(doSet, hold, key))) doSet();
			}
		}
		return { ok: true };
	}
	if (op.op === 'del') {
		if (getUndoLog()) for (const k of op.k) getUndoLog().touch(k);
		if (oc.ocReq) for (const k of op.k) oc.ocReq.writes.add(k); // #766
		const keys = new Set(op.k);
		cancelHeldCacheWrites(oc, getUndoLog(), (key) => keys.has(key));
		let n = 0;
		for (const k of op.k) { ocCount(k, "del", stats); if (objectCacheDrop(k, oc)) n++; if (l2 && oc.ocCtx) { try { oc.ocCtx.waitUntil(ocL2Writer(oc, getEnv).del(ocKvKey(k))); } catch {} } }
		return { n };
	}
	if (op.op === 'cap') {
		oc.objectCacheCap = nextObjectCacheCap(op, oc.objectCacheCap);
		for (const kk of oc.objectCache.keys()) { if (oc.objectCacheBytes <= oc.objectCacheCap) break; objectCacheDrop(kk, oc); }
		return { ok: true, n: oc.objectCacheCap };
	}
	if (op.op === 'flush') {
		cancelHeldCacheWrites(oc, getUndoLog(), () => true);
		objectCacheClear(oc);
		return { ok: true };
	}
	if (op.op === 'flush_group') {
		const matches = (key) => key.startsWith(op.g);
		cancelHeldCacheWrites(oc, getUndoLog(), matches);
		for (const k of [...oc.objectCache.keys()]) if (matches(k)) objectCacheDrop(k, oc);
		return { ok: true };
	}
	return { ok: false };
}
