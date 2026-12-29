// Deploy-owned R2 prefixes (#1729). The deploy tool writes the recorded build and settings
// (_build/settings.json, _build/inputs.json) straight to the bucket, not through the Worker.
// The R2 op path (r2opInner) takes the key PHP sends, so a write, a copy target, a move source
// or a delete must not land under such a prefix. Reads of _build/ stay: that prefix guards mutation only.
//
// #1651: _snapshots/ holds the site's own database backups. The Worker writes it with the bucket binding
// (db-snapshot.mjs takeSnapshot) and the deploy tool reads and restores it over S3 (deploy/wfp/snapshot.py);
// neither goes through the op path. So site PHP gets neither a read nor a write there: every op kind is
// refused, and a listing never names a key or a folder under it.

export const DEPLOY_OWNED_PREFIXES = ['_build', '_snapshots'];
// Prefixes site PHP may not read either.
export const READ_GUARDED_PREFIXES = ['_snapshots'];

// The key as the guard judges it: percent-decoded to a fixed point (bounded), backslashes as
// slashes, then split on '/', dropping empty and '.' segments and resolving '..'. Case folds
// so a differently cased spelling cannot slip past. A malformed escape is kept as written.
export function normalizeKey(key) {
	let s = String(key == null ? '' : key);
	for (let i = 0; i < 8; i++) {
		let d;
		try {
			d = decodeURIComponent(s);
		} catch {
			d = s.replace(/%([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16)));
		}
		if (d === s) break;
		s = d;
	}
	const out = [];
	for (const seg of s.replace(/\\/g, '/').split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') out.pop();
		else out.push(seg.toLowerCase());
	}
	return out.join('/');
}

// True when the key is, or is under, a deploy-owned prefix, judged as written (R2 keys are literal,
// so '_build/../x' is an object under _build/) OR as normalized (a spelling that resolves into it).
function underAny(prefixes, key) {
	const raw = String(key == null ? '' : key);
	const n = normalizeKey(raw);
	return prefixes.some((p) => raw === p || raw.startsWith(p + '/') || n === p || n.startsWith(p + '/'));
}
export function isDeployOwned(key) {
	return underAny(DEPLOY_OWNED_PREFIXES, key);
}

// True when site PHP may not read the key (it is, or is under, a read-guarded prefix).
export function isReadGuarded(key) {
	return underAny(READ_GUARDED_PREFIXES, key);
}

// The answer for a refused mutation, or null when the key is free to change.
export function refuseDeployOwned(key) {
	return isDeployOwned(key) ? { ok: false, error: 'r2 key is deploy-owned' } : null;
}

// The keys an op would change, in the order it changes them. Reads (get, head, info, list,
// the source of a plain copy) change nothing. A move deletes its source.
// An unknown kind has no rule and returns null.
export function mutatedKeys(op) {
	switch (op && op.op) {
		case 'put':
		case 'delete':
		case 'reserve':
		case 'wait': // #4913: asked before a file is opened for writing
		case 'release':
			return [op.key];
		case 'copy':
			return op.move ? [op.to, op.from] : [op.to];
		case 'image':
			return op.dest ? [op.dest] : [];
		case 'images':
			return (op.jobs || []).filter((j) => j && j.dest).map((j) => j.dest);
		case 'get':
		case 'head':
		case 'info':
		case 'list':
			return [];
		default:
			return null;
	}
}

// The keys an op would read (a move's source is also in mutatedKeys). A list reads a prefix.
export function readKeys(op) {
	switch (op && op.op) {
		case 'get':
		case 'head':
		case 'info':
			return [op.key];
		case 'copy':
			return [op.from];
		case 'list':
			return [op.prefix];
		case 'image':
			return op.src ? [op.src] : [];
		case 'images':
			return (op.jobs || []).filter((j) => j && j.src).map((j) => j.src);
		case 'put':
		case 'delete':
		case 'reserve':
		case 'wait':
		case 'release':
			return [];
		default:
			return null;
	}
}

// #4949: R2 keys are literal, so 'a/x/../b' is an object of its own, which no uploads URL reaches. r2-uploads.php
// and the upload sweep keep a '..' part as written, and a file system would resolve it. None of the three picks
// another file for it: the op is refused. Judged as written: '%2e%2e' and 'a..b' are names.
const hasDotDot = (key) => String(key == null ? '' : key).split('/').includes('..');

// The first refusal for an op, or null.
export function refuseOp(op) {
	const writes = mutatedKeys(op);
	const reads = readKeys(op);
	if (writes === null || reads === null) return { ok: false, error: 'unknown r2 op' };
	for (const k of writes) {
		const r = refuseDeployOwned(k);
		if (r) return r;
	}
	for (const k of reads) {
		if (isReadGuarded(k)) return { ok: false, error: 'r2 key is deploy-owned' };
	}
	if (writes.some(hasDotDot) || reads.some(hasDotDot)) return { ok: false, error: 'r2 key has a .. part' };
	return null;
}

// A listing as site PHP may see it: no key and no folder at or under a read-guarded prefix. A prefix that is
// itself under one is refused by refuseOp; this covers a prefix ABOVE it ('', '_', '_snap'), whose folder
// listing would otherwise name the folder.
export function filterListing(out) {
	const keys = (out.keys || []).filter((k) => !isReadGuarded(k));
	const prefixes = (out.prefixes || []).filter((k) => !isReadGuarded(k));
	return { ...out, keys, prefixes };
}
