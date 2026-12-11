// The isolate L1 life of an object-cache key on approach A (#1078).
// Options persist across requests under their exact version (#296 (2)): the drop-in's pkey is "group NUL v<N> NUL key",
// and an AFTER trigger bumps the version in the same statement as any options write, so a write renames every options
// key and every request reads the version at its start. A versioned key therefore cannot go stale: its L1 entry has no
// time bound, and the L1 memory cap evicts it. Any other key keeps the short TTL (OBJECT_CACHE_TTL).
// Measured on cf759hl with the KV L2 off: without this, list posts made 133 queries and trash post 118 (each request more
// than 10 s after the last re-read every options key from MySQL); with it, 74 and 73.
const VERSIONED_KEY = /^[^\0]*\0v\d+\0/;

/** True for a version-salted key. */
export function isVersionedKey(key) {
	return VERSIONED_KEY.test(String(key));
}

// The seqlock salt (runtime/seqlock.mjs): group NUL s<N> NUL key. Its version is the signal, but the signal can be missed (a write made
// outside the Worker, O12 of TM-BQ1211-ERNST; a lost bump), so EVERY such key also has a hard time bound (O5): this many seconds in L1,
// and (KV keeps a key at least 60 s) 60 s in KV. A caller expiry or OBJECT_CACHE_TTL above it does not pass it.
const SEQ_KEY = /^[^\0]*\0s\d+\0/;
export const SEQ_KEY_MAX_TTL_S = 10;
/** True for a seqlock-salted key. */
export function isSeqKey(key) {
	return SEQ_KEY.test(String(key));
}
/** The expiry (seconds) of a seqlock key: 0, below 0, not a number, or above the bound is the bound. */
export function seqTtlS(ttl) {
	const t = Number(ttl);
	return t >= 1 && t < SEQ_KEY_MAX_TTL_S ? Math.floor(t) : SEQ_KEY_MAX_TTL_S;
}

/** A positive L1 entry's expiry: 0 (no time bound) for a versioned key, else now + the short TTL (a seqlock key: at most SEQ_KEY_MAX_TTL_S). */
export function l1ExpFor(key, now, shortMs) {
	if (isVersionedKey(key)) return 0;
	return now + (isSeqKey(key) ? Math.min(shortMs, SEQ_KEY_MAX_TTL_S * 1000) : shortMs);
}
