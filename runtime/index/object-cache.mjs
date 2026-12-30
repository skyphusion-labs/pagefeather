// The object cache of the engine (#2011, step of #1320; map: docs/engineering/engine-map.md, "Object cache").
// MOVED from runtime/index.js, bodies unchanged except where module state became a parameter:
//   oc          the state object, created once in index.js: { objectCache, objectCacheBytes, objectCacheCap, ocReq, ocCtx,
//               ocL2W, ocvMissLogged, token }. The old module lets are its fields. Read as oc.field at the point of use.
//   getEnv      an accessor, () => ENV in index.js: the Worker env, READ LIVE where the old code read the ENV binding after
//               an await or inside the L2 writer's closures (the writer is made once and outlives a request).
//   env         a value, where the old code read ENV once at the call (ocL2On, ocTtlMs).
//   getUndoLog  an accessor, () => undoLog in index.js: undoLog is rebound by undo() in the database area, and each read here
//               stays a live read at the same point as before.
//   stats       the isolate counters object (mutated, never rebound).
//   isolateId   ISOLATE_ID, for the one log line that carries it.
// oc.ocCtx is the current request ctx. index.js sets it at the start of handleInner; outbound HTTP (selfFetchFromCache,
// httpHop, httpOp) READS it for the self-fetch recursion guard (inObject, overflowed), so it stays on the one oc object.
// A write to the persistent store never depends on it (ocHold): an object that woke for its alarm has none.
import { createL2Writer } from '../oc-l2-writer.mjs';
import { OBJECT_CACHE_MAX_BYTES, nextObjectCacheCap } from '../object-cache-cap.mjs';
import { isVersionedKey, l1ExpFor } from '../oc-l1.mjs';
import { OC_L2_TTL_CEILING_S, OC_L2_TTL_FLOOR_S, ocDropInOn, ocGroupOf, ocL2Allowed, ocL2FieldOf, ocL2HashOf, ocL2Key, ocNamespace, ocOwnKey } from './pure.mjs';
import { REDIS_READ_BUDGET_MS, REDIS_READS_PER_REQUEST, RedisCacheError, redisConfig, redisDel, redisGet, redisSet } from './redis-object-cache.mjs';

// Object cache across requests (php/object-cache.php, docs/research/perf-dosql.md), in
// the PHP object with DB_IN_DO only: one object is the only writer, so
// WordPress's own deletes keep it exact. Least recently used goes first past
// OBJECT_CACHE_BYTES (values are base64 strings; their length is counted).
export const OBJECT_CACHE_BYTES = OBJECT_CACHE_MAX_BYTES;
// pagefeather#4026: every write to the persistent store is held in oc.held until it settles, and given to the request's
// waitUntil when there is one. An object that woke for its alarm has served no request, and in a Durable Object waitUntil
// does not keep the alarm open, so the alarm waits for the held writes itself (ocSettle). The writer's promises never reject.
function ocHold(oc, write) {
	const held = (oc.held ||= new Set());
	held.add(write);
	write.finally(() => held.delete(write));
	try { oc.ocCtx?.waitUntil(write); } catch { /* that request is over; the write has started and is held here */ }
}
export function ocSettle(oc) { return Promise.allSettled([...(oc?.held ?? [])]); }
export function objectCacheClear(oc) {
	oc.objectCache.clear();
	oc.objectCacheBytes = 0;
}

// pagefeather#3851: the database can change without WordPress (import, wp-cli, install), and L2 then holds values of the old
// database. An object with its own database keeps a random token in its storage, puts it in every L2 key (ocL2Key), and moves
// it on a bulk change. Never a counter: a value that was used before would make old entries readable again.
export const OC_TOKEN_STORAGE_KEY = 'oc-token';
const OC_TOKEN_RE = /^[0-9a-f]{16}$/;
function ocTokenFailed(op) { console.log(JSON.stringify({ m: 'oc-token-failed', op })); }
// The stored value is "<store>:<token>" (#4015): a token made for one store is never used with the other, because deletes
// made on one store did not reach the other.
// get(): the token, or null when storage fails (the caller then makes no L2 call). change(): drop the token; true when done.
// After a failure the stored token is not trusted again: the next good access writes a new one.
function createOcToken(storage, store) {
	let value = null, pending = null, generation = 0, mustMint = false;
	async function load(g) {
		try {
			const kept = mustMint ? undefined : await storage.get(OC_TOKEN_STORAGE_KEY);
			if (g !== generation) return null;
			let t = typeof kept === 'string' && kept.startsWith(store + ':') ? kept.slice(store.length + 1) : '';
			if (!OC_TOKEN_RE.test(t)) {
				t = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
				await storage.put(OC_TOKEN_STORAGE_KEY, store + ':' + t);
			}
			if (g !== generation) return null;
			mustMint = false;
			value = t;
			return t;
		} catch {
			mustMint = true;
			ocTokenFailed('read');
			return null;
		}
	}
	return {
		now: () => value,
		get() {
			if (value !== null) return Promise.resolve(value);
			if (!pending) { const p = load(generation).finally(() => { if (pending === p) pending = null; }); pending = p; }
			return pending;
		},
		async change() {
			generation++;
			value = null;
			pending = null;
			try { await storage.delete(OC_TOKEN_STORAGE_KEY); return true; } catch {
				mustMint = true;
				ocTokenFailed('delete');
				return false;
			}
		},
	};
}
// The store the persistent cache uses on this object, or null when it is not in use, for any reason (#4015): the drop-in is
// off, L2 is off, or no store is usable.
function ocStoreInUse(env) { return ocDropInOn(env) ? ocL2Backend(env) : null; }
// Called by the object's constructor. An instance that starts without the persistent cache drops the stored token, so that
// using it again does not make entries from before readable. An instance that starts with it reads the token now, which
// replaces one made for the other store. A failure is logged and the site is served.
export async function attachOcToken(oc, storage, env) {
	const store = ocStoreInUse(env);
	oc.token = createOcToken(storage, store);
	if (store === null) await oc.token.change();
	else await oc.token.get();
}
// Before and after a change of the database outside WordPress: clear L1 and move the token. False when the token did not move.
export async function objectCacheBulkChange(oc) {
	objectCacheClear(oc);
	return oc.token ? oc.token.change() : true;
}
// The L2 key of k now; null when the token cannot be read.
async function ocL2KeyNow(oc, env, k) {
	if (!oc.token) return ocL2Key(env, k);
	const t = await oc.token.get();
	return t === null ? null : ocL2Key(env, k, t);
}
// #766: the object-cache keys this request wrote (set or del), so a request that met a reset-class SQL failure can
// take them back. Such a request saw failed statements as empty results (a product query that found nothing), and the
// cache would otherwise hand that to every later request: a 404 for a product that exists. poisoned also stops the
// request's L2 sets that the undo log still holds (#352 defer), which run after the response.
export function ocReqBegin(oc) { oc.ocReq = { writes: new Set(), poisoned: false }; oc.objectCacheCap = OBJECT_CACHE_BYTES; oc.redisDown = false; oc.redisReads = 0; oc.redisReadMs = 0; }
export function ocReqForget(oc, getEnv) {
	const r = oc.ocReq;
	if (!r) return { n: 0, groups: {} };
	r.poisoned = true;
	const env = getEnv();
	const l2 = ocL2On(env);
	const groups = {};
	for (const k of r.writes) {
		objectCacheDrop(k, oc);
		const g = ocGroupOf(k).slice(-40);
		groups[g] = (groups[g] || 0) + 1;
		const t = oc.token ? oc.token.now() : undefined;
		if (l2 && t !== null) { try { ocHold(oc, ocL2Writer(oc, getEnv).del(ocL2Key(env, k, t))); } catch {} }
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
const KV_DROPS_PER_REQUEST = 200;
const REDIS_DROPS_PER_REQUEST = 8;
export function ocL2Writer(oc, getEnv) {
	if (!oc.ocL2W) oc.ocL2W = createL2Writer({
		put: (k, v, ttl) => l2Put(oc, getEnv(), k, v, ttl), del: (k) => l2Del(oc, getEnv(), k),
		// #4048. A KV invocation has 1,000 operations for reads, writes and deletes. Each Redis delete is an external
		// subrequest, and Workers Free allows 50.
		maxDrops: () => ocL2Backend(getEnv()) === 'redis' ? REDIS_DROPS_PER_REQUEST : KV_DROPS_PER_REQUEST,
		overflow: () => {
			if (!oc.token) return null; // no token on this kind of site: every key is deleted
			console.log(JSON.stringify({ m: 'oc-l2-capped-token' }));
			return oc.token.change();
		},
	});
	return oc.ocL2W;
}
// pagefeather#3357: which persistent store a request uses, and whether it may use one at all. A store is on only when
// OBJECT_CACHE_L2 = on, the backend value is in the closed set (unset or kv = KV, redis = Redis, anything else = off), the
// store is bound (OC_KV, or a valid Upstash endpoint and token), and this site has a valid namespace (ocNamespace). Every
// no is L2 off, never a default or a repair, and the cause is logged once per isolate as a fixed code (no value).
const l2OffLogged = new Set();
export function ocL2LogReset() { l2OffLogged.clear(); } // for the tests: the log is once per isolate
function l2OffLog(code) {
	if (l2OffLogged.has(code)) return;
	l2OffLogged.add(code);
	console.log(JSON.stringify({ m: 'oc-l2-off', code }));
}
// { kv, redis }: which stores this site may touch. Both false when L2 is off.
function ocL2Bound(env) {
	const none = { kv: false, redis: false };
	if (!env || env.OBJECT_CACHE_L2 !== 'on') return none;
	const b = env.OBJECT_CACHE_BACKEND;
	if (b !== undefined && b !== 'kv' && b !== 'redis') { l2OffLog('backend'); return none; }
	if (ocNamespace(env) === null) { l2OffLog('namespace'); return none; }
	const kv = !!env.OC_KV, redis = redisConfig(env) !== null;
	if (b === 'redis' && !redis) l2OffLog('redis-config');
	return { kv, redis };
}
// The ONE active store: 'kv', 'redis' or null.
export function ocL2Backend(env) {
	const bound = ocL2Bound(env);
	return env && env.OBJECT_CACHE_BACKEND === 'redis' ? (bound.redis ? 'redis' : null) : (bound.kv ? 'kv' : null);
}
export function ocL2On(env) { return ocL2Backend(env) !== null; }
// SM-22. Redis READS are bounded per request: after one failure none is made (oc.redisDown), and at most
// REDIS_READS_PER_REQUEST calls or REDIS_READ_BUDGET_MS of read time are spent (a slow Redis cannot cost N x the timeout for
// the N keys PHP sends); past a bound a read is a miss. All three are reset by ocReqBegin. Sets and deletes are NOT gated by
// any of it: a failed read must not leave a deleted value readable elsewhere until its TTL.
const redisLogged = new Set();
async function redisCall(oc, fn, read) {
	let t0 = 0;
	if (read) {
		if (oc.redisDown) return undefined;
		if ((oc.redisReads || 0) >= REDIS_READS_PER_REQUEST || (oc.redisReadMs || 0) >= REDIS_READ_BUDGET_MS) return undefined;
		oc.redisReads = (oc.redisReads || 0) + 1;
		t0 = Date.now();
	}
	try { return await fn(); } catch (e) {
		oc.redisDown = true;
		const code = e instanceof RedisCacheError ? e.code : 'internal';
		if (!redisLogged.has(code)) { redisLogged.add(code); console.log(JSON.stringify({ m: 'oc-redis-failed', code })); }
		throw new RedisCacheError(code);
	} finally {
		if (read) oc.redisReadMs = (oc.redisReadMs || 0) + (Date.now() - t0);
	}
}
export function ocRedisLogReset() { redisLogged.clear(); }
async function l2Get(oc, env, key) {
	const b = ocL2Backend(env);
	if (b === null || !ocOwnKey(env, key)) return null;
	const r = b === 'redis' ? await redisCall(oc, () => redisGet(env, ocL2HashOf(key), ocL2FieldOf(key)), true) : await env.OC_KV.get(key);
	return r === undefined ? undefined : typeof r === 'string' ? r : null;
}
async function l2Put(oc, env, key, v, ttl) {
	const b = ocL2Backend(env);
	if (b === null || !ocOwnKey(env, key)) return;
	if (b === 'redis') await redisCall(oc, () => redisSet(env, ocL2HashOf(key), ocL2FieldOf(key), v, ttl), false);
	else await env.OC_KV.put(key, v, { expirationTtl: ttl });
}
async function l2Del(oc, env, key) {
	const b = ocL2Backend(env);
	if (!ocOwnKey(env, key) || b === null) return;
	if (b === 'redis') await redisCall(oc, () => redisDel(env, ocL2HashOf(key), ocL2FieldOf(key)), false);
	else await env.OC_KV.delete(key);
}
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
export async function objectCacheOp(op, getEnv, oc, stats, getUndoLog, isolateId, current = () => true) {
	stats.ocCalls++;
	if (op.op === 'vmiss') {
		if (!oc.ocvMissLogged) {
			oc.ocvMissLogged = true;
			console.log(JSON.stringify({ m: 'ocv', table: 'missing', iso: isolateId }));
		}
		return {};
	}
	const now = Date.now();
	const env0 = getEnv();
	const l2all = ocL2On(env0);
	if (op.op === 'get') {
		const out = [];
		const req = oc.ocReq; // #5033: this call's request; the end of its run poisons it
		for (const k of op.k) {
			// #5048: the run was ended. The read budget is the next run's now: the keys that are left are not read.
			if (!current()) { out.push(null); continue; }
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
				const l2key = await ocL2KeyNow(oc, env0, k);
				if (!current()) { out.push(null); continue; } // #5048: ended while it read the token
				const tl2 = Date.now();
				try { if (l2key !== null) kv = await l2Get(oc, getEnv(), l2key); } catch { kv = undefined; }
				stats.l2N++;
				stats.l2Ms += Date.now() - tl2;
				const late = !current() || !!(req && req.poisoned); // #5033, #5048 (with no request object yet, only current() knows): a value read this late can be older than a newer write: keep nothing of it
				if (kv != null) {
					if (!late) {
						ocStore(k, kv, l1ExpFor(k, now, ocTtlMs(getEnv())), oc); // warm in this isolate; a versioned key has no time bound (#1078)
						ocL2Writer(oc, getEnv).noteRead(l2key, kv); // #500: a set of the same value needs no PUT
					}
					stats.ocHits++; stats.l2Hits++; ocCount(k, "l2hit", stats); out.push(kv); continue;
				}
				if (!late && kv === null && l2key !== null) ocL2Writer(oc, getEnv).noteMiss(l2key); // #4048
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
			if (l2all) {
				const l2key = await ocL2KeyNow(oc, env0, op.k);
				if (l2key !== null) { try { ocHold(oc, ocL2Writer(oc, getEnv).del(l2key)); } catch {} }
			}
			return { ok: false };
		}
		const ttlS = op.ttl;
		ocStore(op.k, op.v, isVersionedKey(op.k) ? 0 : ttlS > 0 ? now + ttlS * 1000 : 0, oc); // #1078: a versioned key cannot go stale
		// The key is built now, so a set that the undo log holds past a bulk change stays under the old token (#3851).
		const kvKey = l2all && ocL2Allowed(op.k) ? await ocL2KeyNow(oc, env0, op.k) : null;
		if (kvKey !== null) { // #2646
			const ttl = Math.min(OC_L2_TTL_CEILING_S, Math.max(OC_L2_TTL_FLOOR_S, Math.floor(ttlS > 0 ? ttlS : 0))); // N6: a ceiling on every persistent set
			const key = op.k, value = op.v;
			const doSet = () => {
				if (req0 && req0.poisoned) return;
				try {
					const write = ocL2Writer(oc, getEnv).set(kvKey, value, ttl);
					if (write) ocHold(oc, write);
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
		for (const k of op.k) { ocCount(k, "del", stats); if (objectCacheDrop(k, oc)) n++; if (l2all) { const l2key = await ocL2KeyNow(oc, env0, k); if (l2key !== null) { try { ocHold(oc, ocL2Writer(oc, getEnv).del(l2key)); } catch {} } } }
		return { n };
	}
	if (op.op === 'cap') {
		oc.objectCacheCap = nextObjectCacheCap(op, oc.objectCacheCap);
		for (const kk of oc.objectCache.keys()) { if (oc.objectCacheBytes <= oc.objectCacheCap) break; objectCacheDrop(kk, oc); }
		return { ok: true, n: oc.objectCacheCap };
	}
	if (op.op === 'flush') {
		cancelHeldCacheWrites(getUndoLog(), () => true);
		return { ok: await objectCacheBulkChange(oc) }; // #3851: L2 has no flush of its own. #4016: not ok when the token stayed
	}
	if (op.op === 'flush_group') {
		const matches = (key) => key.startsWith(op.g);
		cancelHeldCacheWrites(getUndoLog(), matches);
		for (const k of [...oc.objectCache.keys()]) if (matches(k)) objectCacheDrop(k, oc);
		return { ok: oc.token ? await oc.token.change() : true }; // #3851: the token is per site, so every group of L2 starts again
	}
	return { ok: false };
}
