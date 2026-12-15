import { inflateSync } from 'fflate';
import { shedAnswer } from '../start-by.mjs';

// The WordPress table prefix of this site (php/wp-config.php reads WP_TABLE_PREFIX from PHP_ENV).
export function tablePrefix(env) {
	try { const p = JSON.parse((env && env.PHP_ENV) || '{}').WP_TABLE_PREFIX; if (typeof p === 'string' && p) return p; } catch {}
	return 'wp_';
}
// #766: a failed READ statement (SELECT, WITH): PHP saw an empty result, whatever the error's class.
export function readFailed(failures) { return (failures || []).some((f) => f && /^\s*(SELECT|WITH)\b/i.test(String(f.sql || ''))); }
export const OC_SEP = String.fromCharCode(0); // the NUL that object-cache-js.php puts after the group in a pkey
// pagefeather#2646: object-cache groups that NEVER go to L2 (the KV namespace), on any approach. KV is eventually consistent
// and not read-your-writes across isolates or locations: a delete (WordPress deletes user_meta on every login, logout, password
// change and session destroy) may not have landed when the next request reads, and that read returned the OLD copy and warmed
// L1 with it. For session_tokens that is a fresh login that does not hold, and, worse, a destroyed session that stays valid on
// other isolates for the KV edge TTL (about 60 s). These groups hold sessions, logins and capabilities (wp_capabilities is
// user meta), so their one authority is the database. L1 (the isolate Map, per object on b) and the per request PHP array stay.
export const OC_L2_NEVER_GROUPS = Object.freeze(['users', 'user_meta', 'userlogins', 'useremail', 'usernicename', 'userslugs']);
export function ocL2Allowed(k) { return !OC_L2_NEVER_GROUPS.includes(ocGroupOf(k)); }
export function ocGroupOf(k) { const i = k.indexOf(OC_SEP); return i < 0 ? k : k.slice(0, i); }
export function dbTableOf(sql) { const m = /\b(?:FROM|INTO|UPDATE|JOIN)\s+`?([A-Za-z0-9_]+)`?/i.exec(sql); if (m) return m[1].toLowerCase(); const w = /^\s*([A-Za-z]+)/.exec(sql); return w ? w[1].toLowerCase() : "?"; }
export function diffCounts(now, was) { const o = {}; for (const k in now) { const dv = now[k] - (was[k] || 0); if (dv) o[k] = dv; } return o; }
export function ocKvKey(k) { return 'oc:' + encodeURIComponent(k); } // NUL-safe KV key from the pkey
export class RunEnded extends Error { constructor() { super('this PHP run was ended by the lock after it made no progress (php-lock stuck, #1571)'); this.runEnded = true; } }
export const RUN_ENDED_REPLY = JSON.stringify({ ok: false, error: 'this PHP run was ended by the lock (php-lock stuck, #1571)' });
// The lock's bounds from the site settings (a deployed site keeps the defaults; the e2e shortens them).
// PHP_LOCK_STALE_MS and PHP_LOCK_STALL_MS are read from the env on every fetch; they are NOT deploy settings (a site keeps the defaults) and exist so the
// e2e can shorten the bounds. A deploy that sets them is out of contract.
export function lockBoundsFromEnv(env) {
	const n = (v) => (/^[0-9]{4,6}$/.test(String(v || '')) ? Number(v) : NaN);
	const s = n(env && env.PHP_LOCK_STALE_MS), m = n(env && env.PHP_LOCK_STALL_MS);
	return { staleMs: s >= 1000 && s <= 600000 ? s : NaN, stallMs: m >= 1000 && m <= 600000 ? m : NaN };
}
// A request shed by the PHP lock: nothing ran, so the client may simply try again. Never stored by a cache.
export function phpShedResponse() {
	return shedAnswer('The site is busy. Please try again in a few seconds.\n'); // #715 review2 10: one builder
}
export function isMediaUpload(req, url) {
	if (req.method !== 'POST') return false;
	if (url.pathname === '/wp-admin/async-upload.php' || url.pathname === '/wp-admin/media-new.php') return true;
	const route = url.searchParams.get('rest_route') || (url.pathname.startsWith('/wp-json/') ? url.pathname.slice(8) : '');
	return /^\/wp\/v2\/media\/?$/.test(route);
}
export function newStats() {
	return { calls: 0, ms: 0, failures: [], log: [], r2: {}, rowsRead: 0, rowsWritten: 0, inflates: 0, inflateBytes: 0, reinflates: 0, lazyWrites: 0, opRewrites: 0, rfN: 0, rfBytes: 0, rfMs: 0, rfFail: 0, rfCapped: 0, rfRetry: 0, rsN: 0, rsBytes: 0, rsMs: 0, rsFail: 0, rsCapped: 0, rsRetry: 0, dbTables: {}, ocGroups: {}, ocCalls: 0, ocHits: 0, l2N: 0, l2Ms: 0, l2Hits: 0, httpCalls: 0, httpMs: 0, txnOps: 0, undoRows: 0 };
}
// Entries of a zip, from its central directory. data() returns the file
// bytes: a view for a stored entry, an inflated copy for a deflated one.
export function zipEntries(zip) {
	const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let eocd = zip.length - 22;
	while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
	if (eocd < 0) return [];
	const total = dv.getUint16(eocd + 10, true);
	let p = dv.getUint32(eocd + 16, true);
	const dec = new TextDecoder();
	const out = [];
	for (let n = 0; n < total; n++) {
		if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('bad zip central directory');
		const method = dv.getUint16(p + 10, true);
		const csize = dv.getUint32(p + 20, true);
		const size = dv.getUint32(p + 24, true);
		const nlen = dv.getUint16(p + 28, true);
		const xlen = dv.getUint16(p + 30, true);
		const clen = dv.getUint16(p + 32, true);
		const local = dv.getUint32(p + 42, true);
		const name = dec.decode(zip.subarray(p + 46, p + 46 + nlen));
		p += 46 + nlen + xlen + clen;
		out.push({
			name,
			method,
			size,
			data(out) {
				const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
				const raw = zip.subarray(start, start + csize);
				return method === 0 ? raw : inflateSync(raw, { out: (out && out(size)) || new Uint8Array(size) });
			},
			// #582 E2: a self-contained copy of the COMPRESSED bytes, which outlives the pack (a pack is dropped at the end of
			// the request and evicted under the held budget). data() of the copy inflates it as often as it is asked.
			raw() {
				const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
				const copy = zip.slice(start, start + csize);
				return { method, size, data: () => (method === 0 ? copy : inflateSync(copy, { out: new Uint8Array(size) })) };
			},
		});
	}
	return out;
}
// #569: a SITE_REMOTE boot that refuses (no ASSETS binding, OPcache off, the self-check failed). The
// request handler answers it with a 503 that NAMES the reason (x-site-remote-refused), never a bare 500.
export function siteRefusal(code, message) {
	const e = new Error('site refused (' + code + '): ' + message);
	e.siteRemoteRefused = code;
	return e;
}
// Lazy MEMFS NODE creation (issue #218, LAZY_NODES=on). Eager node creation
// (lazyFile per entry) makes a MEMFS node for every file in the tree at boot.
// Node contents are already lazy, but each NODE object costs about 1 KiB of the
// V8 JS heap, which x-wasm-mib (the PHP WASM heap only) does not measure yet
// counts against the 128 MiB isolate cap. A request touches about a quarter of
// the ~6800 files, so the other ~5000 nodes are ~5 MiB of V8 heap spent for
// nothing: the headroom approach A needs for its JS MySQL client. This mounts a
// directory INDEX onto a MEMFS dir and creates a child node only when the path
// is first looked up (or the directory is listed), adapted from HostlessWP
// (runtime/src/lazyfs.js at 739e8e7, GPL-2.0-or-later; docs/engineering/prior-art.md).
// Files inflate and evict through attachLazyContents, exactly as lazyFile.
export function buildZipIndex(zip) {
	const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let eocd = zip.length - 22;
	while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
	if (eocd < 0) throw new Error('lazy: zip end-of-central-directory not found');
	const total = dv.getUint16(eocd + 10, true);
	const dec = new TextDecoder();
	const root = { files: new Map(), dirs: new Map() };
	let p = dv.getUint32(eocd + 16, true);
	for (let n = 0; n < total; n++) {
		if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('lazy: bad central directory entry');
		const nlen = dv.getUint16(p + 28, true);
		const xlen = dv.getUint16(p + 30, true);
		const clen = dv.getUint16(p + 32, true);
		const segs = dec.decode(zip.subarray(p + 46, p + 46 + nlen)).split('/');
		const file = segs.pop();
		let idx = root;
		for (const s of segs) {
			if (!s) continue;
			let sub = idx.dirs.get(s);
			if (!sub) idx.dirs.set(s, (sub = { files: new Map(), dirs: new Map() }));
			idx = sub;
		}
		if (file) idx.files.set(file, p); // just the central-directory offset: a number, not a node
		p += 46 + nlen + xlen + clen;
	}
	return { root, zip, dv };
}
// The file bytes for one central-directory offset, inflated on demand (same as zipEntries.data()).
export function lazyEntryData(zip, dv, p, out) {
	const method = dv.getUint16(p + 10, true);
	const csize = dv.getUint32(p + 20, true);
	const size = dv.getUint32(p + 24, true);
	const local = dv.getUint32(p + 42, true);
	const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
	const raw = zip.subarray(start, start + csize);
	return method === 0 ? raw : inflateSync(raw, { out: (out && out(size)) || new Uint8Array(size) });
}
export function lazyEntrySize(dv, p) {
	return dv.getUint32(p + 24, true);
}
// The domain of a recipient address, for a log line (never the whole address: #1062's privacy rule).
export function domainOfAddress(to) {
	const s = String(to || '');
	const at = s.lastIndexOf('@');
	return at > 0 ? s.slice(at + 1).replace(/[>\s].*$/, '').toLowerCase().slice(0, 100) : null;
}
// Tidy a model caption into alt text: one line, no wrapping quotes, no boilerplate
// opener ("This image shows ...", "A photo of ..."), capped at a sane length on a
// word boundary. WordPress sanitizes it again before it is stored.
export function cleanAlt(text, cap) {
	let s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
	let first = 0, end = s.length;
	while (first < end && /["'“”]/.test(s[first])) first++;
	while (end > first && /["'“”]/.test(s[end - 1])) end--;
	s = s.slice(first, end).trim();
	s = s.replace(/^(the|this|an?)\s+(image|picture|photo|photograph)\s+(of|showing|shows|depicting|depicts|is of|is|featuring|features|containing|contains|portraying|portrays)\s+/i, '');
	s = s.replace(/^(image|picture|photo|photograph)\s+of\s+/i, '');
	s = s.replace(/^in\s+(this|the)\s+(image|picture|photo|photograph)\s*,?\s+/i, '');
	if (!s) return s;
	s = s.charAt(0).toUpperCase() + s.slice(1);
	if (s.length > cap) {
		s = s.slice(0, cap);
		const sp = s.lastIndexOf(' ');
		if (sp > cap * 0.6) s = s.slice(0, sp);
		s = s.replace(/[\s,;:.\-]+$/, '');
	}
	return s;
}
// #510: dispose a JS RPC result once its fields are read. An RPC result can carry a disposer (and,
// over Cap'n Web, every object result does); left to the garbage collector it logs "An RPC result
// was not disposed properly" (wp-a-lean: 4 and 8 warns in the two load windows, 2026-11-14).
// A plain object with no disposer is left as it is. Never throws.
export function disposeRpc(r) {
	try {
		if (r && typeof r[Symbol.dispose] === 'function') r[Symbol.dispose]();
	} catch {
		// a failed dispose never fails the purge
	}
}
export function b64encode(bytes) {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	return btoa(s);
}
export function b64decode(str) {
	const s = atob(str);
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}
export function sqlChanges(db, run) {
	const before = db.exec('SELECT total_changes()').raw().next().value[0];
	run();
	const after = db.exec('SELECT total_changes()').raw().next().value[0];
	return after === before ? 0 : db.exec('SELECT changes()').raw().next().value[0];
}
export function sqlParams(params) {
	return (params || []).map((v) => (v && typeof v === 'object' && typeof v.$b === 'string' ? b64decode(v.$b).buffer : typeof v === 'boolean' ? (v ? 1 : 0) : v));
}
export function sqlRow(row) {
	let blob = false;
	for (let i = 0; i < row.length; i++) {
		const v = row[i];
		if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
			const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
			row[i] = { $b: b64encode(bytes) };
			blob = true;
		}
	}
	return blob;
}
export function quoteId(name) {
	return '"' + String(name).replace(/"/g, '""') + '"';
}
