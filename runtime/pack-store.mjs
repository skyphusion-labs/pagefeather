// A site's code packs, kept once in the site's own Durable Object storage (pagefeather#3176). Off unless PACK_STORE=on.
//
// Why: every pack the runtime reads from static assets is one subrequest, and Workers Free allows 50 a request
// (docs/guide/limits.md, #2178). A pack read from the object's own storage is not a subrequest. The first boot that
// fetches a pack (checked against the length and SHA-256 of the bundled index, remote-packs.mjs fetchChecked) copies it
// here; later boots read it from here and spend none of the budget.
//
// The idea (copy each pack once into the site's storage, read it back lazily) is from MonPress (GPL-2.0-or-later, the same
// licence as this project): src/pack-store.ts at 17088c0. No code is copied; this store keeps whole packs under its own key
// grammar, in the key-value API, and every read is checked again.
//
// TM-MP1219 (pagefeather#3182) N7 to N14, as built here:
//  N7  the store is in the object's key-value API (ctx.storage.kv), which keeps its rows in the platform table _cf_KV (workerd src/workerd/util/sqlite-kv.c++). The SQL
//      handle the database bridge holds cannot read that content (Cloudflare Durable Objects docs, sqlite-storage-api,
//      footnote 2), and the bridge sends no key-value call. The live proof is tests/pack-store-e2e.sh.
//  N8  a stored pack is found by build id, pack name and SHA-256 TOGETHER (markerKey), all three read from the index in the
//      running bundle. The index is never read from storage and nothing looks a pack up by name alone.
//  N9  write() takes bytes the caller has already checked, re-checks their length, then writes every part and the complete
//      marker in ONE transaction. A wrong length stores nothing.
//  N10 read() checks structure: the marker's shape, its build id, name, SHA-256 and length against the index, the part count,
//      each part's length, and that the parts tile the pack. Any miss throws PackStoreError (code EIO); it never returns
//      zero-filled bytes. The caller then sends the pack through the checked fetch (N12). And the caller verifies the
//      SHA-256 of the whole pack against the bundled index on EVERY read (fetchChecked), which is the fallback N10 names if
//      N7 cannot be shown; here that check is already paid for, so it costs nothing extra.
//  N11 write() is the only writer; its only input is a pack fetched from env.ASSETS under /_pf/<build id>/.
//  N12 a miss, a storage error or a store at its cap falls back to today's fetch and its cap.
//  N13 retention deletes only keys that parse as a pack marker or a pack part of this grammar, found by listing the markers.
//  N14 at most KEEP_BUILDS builds are kept, and at most maxBytes in all; a pack that would pass either is not stored.
export const PACK_PART_BYTES = 1024 * 1024;
export const PACK_STORE_MAX_BYTES = 256 * 1024 * 1024;
export const KEEP_BUILDS = 2;
const MARK = 'pfpk-m:';
const DATA = 'pfpk-d:';
const WORD = /^[A-Za-z0-9._-]{1,64}$/;
const SHA = /^[0-9a-f]{64}$/;

export class PackStoreError extends Error {
	constructor(message) {
		super(message);
		this.name = 'PackStoreError';
		this.code = 'EIO';
	}
}

const grammar = (id, name, sha) => WORD.test(id) && WORD.test(name) && SHA.test(sha);
export function markerKey(id, name, sha) {
	if (!grammar(id, name, sha)) throw new PackStoreError('a pack key outside the grammar');
	return MARK + id + ':' + name + ':' + sha;
}
export function partKey(id, name, sha, i) {
	if (!grammar(id, name, sha) || !Number.isInteger(i) || i < 0 || i > 4096) throw new PackStoreError('a pack key outside the grammar');
	return DATA + id + ':' + name + ':' + sha + ':' + i;
}
// A listed key, parsed back. null: not a key of this grammar, so it is never deleted (N13).
export function parseMarkerKey(key) {
	if (typeof key !== 'string' || !key.startsWith(MARK)) return null;
	const f = key.slice(MARK.length).split(':');
	return f.length === 3 && grammar(f[0], f[1], f[2]) ? { id: f[0], name: f[1], sha: f[2] } : null;
}

const asBytes = (v) => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : null);

// kv: the object's ctx.storage.kv (get, put, delete, list(options) -> iterable of [key, value]). atomically: ctx.storage.transactionSync.
// handle (pagefeather#3221): instead of kv and atomically, a function that returns the storage of the object serving the request
// NOW ({ kv, transactionSync }, or null). It is read again on every call. The runtime is module scope and outlives its object
// (ctx.abort() and a platform reset make a new object in the same isolate), so a handle taken once at boot goes dead: every
// call threw, and every pack of the request counted Bad twice and cost a fetch (psBad 88 on the first cold page, #3212).
// No handle now: a miss, and nothing is written (no Bad), logged once. The handle is set only inside the PHP lock (REVIEW-3255-ERNST F2).
// tag (optional): () => a short name of the object serving the request now, for the logs. log (optional): told once each time the
// handle changes ({ m: 'pack-store', handle: n, obj }), so a live tail shows which object each store call used.
export function createPackStore({ kv, atomically, handle, id, maxBytes = PACK_STORE_MAX_BYTES, keepBuilds = KEEP_BUILDS, now = Date.now, tag = null, log = null }) {
	if (typeof handle !== 'function' && (!kv || typeof atomically !== 'function')) throw new Error('createPackStore needs kv and atomically, or a handle');
	const fixed = typeof handle === 'function' ? null : { kv, atomically, of: kv };
	let last = null; // the storage the current listing was read from
	let viaOf = null;
	let seq = 0; // handles seen by this store
	let offLogged = false;
	function cur() {
		if (fixed) return fixed;
		const s = handle();
		if (!s || !s.kv || typeof s.transactionSync !== 'function') {
			// Once per store (REVIEW-3255-ERNST): PACK_STORE=on with no usable storage (a Worker with no Durable Object, an object with no
			// key-value API) says so, rather than reading psHit 0, psPut 0, psBad 0 on every request as if the store worked.
			if (log && !offLogged) { offLogged = true; log({ m: 'pack-store', off: 'no object storage for this call', kv: typeof (s ? s.kv : undefined), txn: typeof (s ? s.transactionSync : undefined) }); }
			return null;
		}
		if (viaOf && viaOf.of === s) return viaOf;
		seq++;
		viaOf = { kv: s.kv, atomically: (f) => s.transactionSync(f), of: s, seq, obj: tag ? tag() : null };
		if (log) log({ m: 'pack-store', handle: seq, obj: viaOf.obj });
		return viaOf;
	}
	// For the caller's logs: the handle and object of the store call that just ran (pagefeather#3221 live repro).
	// pinned (optional): a handle from pin(), so a log line after an await names the object the call went to, not the one of now
	// (REVIEW-3255-ERNST, a3631412). undefined means the handle of now; null means no handle.
	function where(pinned) {
		const h = pinned === undefined ? viaOf : pinned;
		return h ? { handle: h.seq, obj: h.obj } : { handle: 0, obj: null };
	}
	let listing = null; // markers seen: key -> { id, bytes, at, n }; built once per storage handle, kept up to date by write()
	function markers(h) {
		if (listing && last === h.of) return listing;
		// Built whole, then kept (REVIEW-3255-ERNST F1): a list that throws part way keeps NOTHING, so the next call lists again. Kept
		// as it was, an empty or partial list read as complete: the byte cap and the kept builds (N14) were judged against it.
		const fresh = new Map();
		for (const [key, m] of h.kv.list({ prefix: MARK })) {
			const p = parseMarkerKey(key);
			if (!p || !m || typeof m !== 'object' || !Number.isInteger(m.len) || !Number.isInteger(m.n) || m.n < 1 || m.n > 4096) continue; // not ours to read or to delete
			fresh.set(key, { ...p, bytes: m.len, n: m.n, at: Number(m.at) || 0 });
		}
		listing = fresh;
		last = h.of;
		return listing;
	}
	function read(pk) {
		const key = markerKey(id, pk.name, pk.sha256);
		const h = cur();
		if (!h) return null; // no object storage for this request: a miss
		const kv = h.kv;
		const m = kv.get(key);
		if (m === undefined) return null; // a miss, the normal first boot
		const bad = (why) => { throw new PackStoreError(pk.name + ': ' + why); };
		if (!m || typeof m !== 'object') bad('marker is not an object');
		if (m.v !== 1 || m.id !== id || m.name !== pk.name || m.sha !== pk.sha256) bad('marker names another pack');
		if (m.len !== pk.bytes || !Number.isInteger(m.len) || m.len < 1) bad('marker length is not the index length');
		const n = Math.ceil(m.len / PACK_PART_BYTES);
		if (m.n !== n || !Array.isArray(m.parts) || m.parts.length !== n || m.complete !== true) bad('marker is incomplete');
		const out = new Uint8Array(m.len);
		let at = 0;
		for (let i = 0; i < n; i++) {
			const want = i < n - 1 ? PACK_PART_BYTES : m.len - PACK_PART_BYTES * (n - 1);
			if (m.parts[i] !== want) bad('part ' + i + ' length is off the tiling');
			const part = asBytes(kv.get(partKey(id, pk.name, pk.sha256, i)));
			if (!part) bad('part ' + i + ' is missing');
			if (part.length !== want) bad('part ' + i + ' is ' + part.length + ' bytes, the marker says ' + want);
			out.set(part, at);
			at += want;
		}
		if (at !== m.len) bad('parts do not tile the pack');
		return out;
	}
	// The handle of NOW, for a caller that awaits before it writes (REVIEW-3255-ERNST D3): remote-packs takes it when a fetch starts and
	// writes the fetched pack to THAT object, so a late read-ahead is still stored, and never into the object whose turn runs when it lands.
	function pin() {
		return cur();
	}
	// bytes: a pack the caller has already checked against the index. Returns 'ok', 'cap' (not stored), 'have', or 'off' (no storage).
	// pinned (optional): a handle from pin(); undefined means the handle of now.
	function write(pk, bytes, pinned) {
		if (!(bytes instanceof Uint8Array) || bytes.length !== pk.bytes || bytes.length < 1) throw new PackStoreError(pk.name + ': not the index length, nothing stored');
		const key = markerKey(id, pk.name, pk.sha256);
		const h = pinned === undefined ? cur() : pinned;
		if (!h) return 'off'; // no object storage for this request: not stored
		const { kv, atomically } = h;
		const seen = markers(h);
		if (seen.has(key)) return 'have';
		const stale = [];
		const ids = new Map(); // build id -> newest write
		let total = 0;
		for (const [k, v] of seen) { total += v.bytes; ids.set(v.id, Math.max(ids.get(v.id) || 0, v.at)); stale.push(k); }
		// N14: this build plus at most keepBuilds - 1 older ones, the newest by write time.
		const keep = new Set([id, ...[...ids].filter(([i]) => i !== id).sort((a, b) => b[1] - a[1]).slice(0, keepBuilds - 1).map(([i]) => i)]);
		const drop = stale.filter((k) => !keep.has(seen.get(k).id));
		for (const k of drop) total -= seen.get(k).bytes;
		if (total + bytes.length > maxBytes) return 'cap';
		const at = now();
		const n = Math.ceil(bytes.length / PACK_PART_BYTES);
		const parts = [];
		for (let i = 0; i < n; i++) parts.push(Math.min(PACK_PART_BYTES, bytes.length - i * PACK_PART_BYTES));
		atomically(() => {
			for (const k of drop) remove(kv, k, seen.get(k));
			for (let i = 0; i < n; i++) kv.put(partKey(id, pk.name, pk.sha256, i), bytes.slice(i * PACK_PART_BYTES, i * PACK_PART_BYTES + parts[i]));
			kv.put(key, { v: 1, id, name: pk.name, sha: pk.sha256, len: bytes.length, n, parts, at, complete: true });
		});
		for (const k of drop) seen.delete(k);
		seen.set(key, { id, name: pk.name, sha: pk.sha256, bytes: bytes.length, n, at });
		return 'ok';
	}
	// A pack that failed a check on read is removed (parts, then the marker, in one transaction) so the next checked fetch stores it
	// again: without this a bad pack stays 'have' for good and costs a hash and a budget unit on every boot (pagefeather#3194, 1).
	function drop(pk, pinned) {
		const key = markerKey(id, pk.name, pk.sha256);
		const h = pinned === undefined ? cur() : pinned;
		if (!h) return;
		const { kv, atomically } = h;
		const seen = markers(h);
		let v = seen.get(key);
		if (!v) {
			const m = kv.get(key);
			const n = m && typeof m === 'object' && Number.isInteger(m.n) && m.n >= 1 && m.n <= 4096 ? m.n : 4096;
			v = { id, name: pk.name, sha: pk.sha256, n };
		}
		atomically(() => remove(kv, key, v));
		seen.delete(key);
	}
	function remove(kv, key, v) {
		for (let i = 0; i < v.n; i++) kv.delete(partKey(v.id, v.name, v.sha, i));
		kv.delete(key); // the marker last: a cut leaves parts with no marker, which no read trusts
	}
	function stats() {
		let bytes = 0;
		const ids = new Set();
		const h = cur();
		if (!h) return { packs: 0, bytes: 0, builds: 0 };
		const seen = markers(h);
		for (const v of seen.values()) { bytes += v.bytes; ids.add(v.id); }
		return { packs: seen.size, bytes, builds: ids.size };
	}
	return { read, write, drop, stats, where, pin };
}

// The boot's switch (pagefeather#3176): the store when PACK_STORE=on and this object has the key-value API, else null (off, or off with a loud
// log when the API is missing). `remote` is the pack index (its id keys the store). PACK_STORE_MAX_MIB raises or lowers the byte cap (1 to 4096).
// storage: a function that returns the storage of the object serving the request now (pagefeather#3221; read again on every store call),
// or a storage object (kept as is: tests and callers that have one object for good). With a function that gives null NOW (no object
// turn has set it yet), the store is made and each call with no storage is a miss; the kv check is then made on an object we have.
// tag: () => the name of that object, for the logs.
export function openPackStore(env, storage, remote, log, tag = null) {
	if (env.PACK_STORE !== 'on' || !remote) return null;
	const getStorage = typeof storage === 'function' ? storage : () => storage;
	const now = getStorage();
	if (!(typeof storage === 'function' && now == null) && !(now && now.kv && typeof now.transactionSync === 'function')) {
		log({ m: 'pack-store', off: 'this object has no ctx.storage.kv or transactionSync', kv: typeof (now && now.kv), txn: typeof (now && now.transactionSync) });
		return null;
	}
	const mib = Number(env.PACK_STORE_MAX_MIB);
	const maxMib = Number.isInteger(mib) && mib >= 1 && mib <= 4096 ? mib : PACK_STORE_MAX_BYTES / 1048576;
	return createPackStore({ handle: getStorage, id: remote.id, maxBytes: maxMib * 1048576, tag, log });
}
