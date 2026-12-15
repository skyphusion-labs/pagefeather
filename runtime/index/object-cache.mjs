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
import { isVersionedKey, l1ExpFor } from '../oc-l1.mjs';
import { ocGroupOf, ocKvKey, ocL2Allowed } from './pure.mjs';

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
export function ocReqBegin(oc) { oc.ocReq = { writes: new Set(), poisoned: false }; oc.objectCacheCap = OBJECT_CACHE_BYTES; }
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
// Invalidation cancels writes still deferred by the undo log. (skyphusion-labs/pagefeather#2307: the request keeps no held writes of its own.)
function cancelHeldCacheWrites(undo, matches) {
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
	const l2all = ocL2On(getEnv());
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
			if (l2all && ocL2Allowed(k)) { // #2646: identity groups never read KV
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
		const n = op.k.length + op.v.length;
		if (n > oc.objectCacheCap / 4) {
			// A rejected replacement must not leave the previous value readable.
			cancelHeldCacheWrites(getUndoLog(), (key) => key === op.k);
			objectCacheDrop(op.k, oc);
			if (l2all && oc.ocCtx) {
				try { oc.ocCtx.waitUntil(ocL2Writer(oc, getEnv).del(ocKvKey(op.k))); } catch {}
			}
			return { ok: false };
		}
		const ttlS = op.ttl;
		ocStore(op.k, op.v, isVersionedKey(op.k) ? 0 : ttlS > 0 ? now + ttlS * 1000 : 0, oc); // #1078: a versioned key cannot go stale
		if (l2all && ocL2Allowed(op.k) && oc.ocCtx) { // #2646
			const ttl = Math.max(60, ttlS > 0 ? ttlS : 60);
			const key = op.k, kvKey = ocKvKey(key), value = op.v, ctx = oc.ocCtx;
			const doSet = () => {
				if (req0 && req0.poisoned) return;
				try {
					const write = ocL2Writer(oc, getEnv).set(kvKey, value, ttl);
					if (write) ctx.waitUntil(write);
				} catch {}
			};
			const undo = getUndoLog();
			const hold = !!(undo && undo.pluginStatusHeld() && ocGroupOf(key) === 'options');
			if (!(undo && undo.defer(doSet, hold, key))) doSet();
		}
		return { ok: true };
	}
	if (op.op === 'del') {
		if (getUndoLog()) for (const k of op.k) getUndoLog().touch(k);
		if (oc.ocReq) for (const k of op.k) oc.ocReq.writes.add(k); // #766
		const keys = new Set(op.k);
		cancelHeldCacheWrites(getUndoLog(), (key) => keys.has(key));
		let n = 0;
		for (const k of op.k) { ocCount(k, "del", stats); if (objectCacheDrop(k, oc)) n++; if (l2all && oc.ocCtx) { try { oc.ocCtx.waitUntil(ocL2Writer(oc, getEnv).del(ocKvKey(k))); } catch {} } }
		return { n };
	}
	if (op.op === 'cap') {
		oc.objectCacheCap = nextObjectCacheCap(op, oc.objectCacheCap);
		for (const kk of oc.objectCache.keys()) { if (oc.objectCacheBytes <= oc.objectCacheCap) break; objectCacheDrop(kk, oc); }
		return { ok: true, n: oc.objectCacheCap };
	}
	if (op.op === 'flush') {
		cancelHeldCacheWrites(getUndoLog(), () => true);
		objectCacheClear(oc);
		return { ok: true };
	}
	if (op.op === 'flush_group') {
		const matches = (key) => key.startsWith(op.g);
		cancelHeldCacheWrites(getUndoLog(), matches);
		for (const k of [...oc.objectCache.keys()]) if (matches(k)) objectCacheDrop(k, oc);
		return { ok: true };
	}
	return { ok: false };
}
