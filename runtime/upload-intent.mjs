// #1039, approach A (Hyperdrive). PHP autocommits each statement, and a 1102 kill runs no Worker code
// after it, so nothing can delete on rollback (that path is b-dosql, #1047). Instead, the lead's ruling
// (2026-11-22):
//   - before each put or copy that CREATES a key, write `_pf-intent/<key>` whose body is the request id
//     and the time. An overwrite of a key with no marker gets none. An overwrite of a marked key writes the
//     marker again and owns it, so the answer of that request clears it (#4952). A marker write that fails is
//     a could-not-mark line and does not fail the upload (a new file then cannot be swept);
//   - when PHP answers, any status, the request deletes the markers of its own keys in waitUntil;
//   - the sweep judges markers older than 15 minutes, at most SWEEP_MAX per run. One indexed SELECT
//     (meta_key equality, the postmeta index) asks whether an attachment names a dated
//     uploads/YYYY/MM/<file> key. Attached: drop the marker. Not attached: delete the file, its name
//     reservation and the marker. Any SELECT error keeps both. Just before the delete the marker is read
//     again: one that is gone or was written again since the list keeps the file (#4952).
// A key is deleted only when its path is core's dated attachment shape, uploads/YYYY/MM/<file>
// (a four-digit year, a month 01-12, then a file name with no further folder). Anything else keeps
// the file and drops the stale marker so it does not fill the cap. A key outside uploads/ (an invoice,
// an export) counts as kept-other. Any other key under uploads/ (fonts/, woocommerce_uploads/,
// wc-logs/, a plugin folder) counts as kept-shape. The attachment SELECT runs only for the dated
// shape. A SELECT error keeps both the file and the marker.
export const MARKER_PREFIX = '_pf-intent/';
export const STALE_MS = 15 * 60 * 1000;
export const SWEEP_MAX = 200; // markers per run (the next run takes the rest)
const META_CAP = 40; // metadata rows read for one basename; a full cap that does not match is "could not tell"

/** The REST route a request names, or null (pretty /wp-json/... or ?rest_route=). */
function restRoute(pathname, search) {
	const q = String(search || '');
	const m = /(?:^|[?&])rest_route=([^&]*)/.exec(q);
	if (m) {
		try {
			return decodeURIComponent(m[1].replace(/\+/g, ' '));
		} catch {
			return null;
		}
	}
	const p = String(pathname || '');
	const at = p.indexOf('/wp-json');
	if (at < 0) return null;
	return p.slice(at + '/wp-json'.length) || '/';
}

/** A request that starts a media upload: async-upload.php, media-new.php, media-upload.php, REST POST /wp/v2/media. The sweep trigger, not the set of keys that get a marker. */
export function isMediaUploadRequest(method, pathname, search) {
	if (String(method || '').toUpperCase() !== 'POST') return false;
	if (/\/wp-admin\/(?:async-upload|media-new|media-upload)\.php$/.test(String(pathname || ''))) return true;
	const r = restRoute(pathname, search);
	return r !== null && /^\/wp\/v2\/media\/?$/.test(r);
}

export function markerKey(key) {
	return MARKER_PREFIX + String(key);
}

// #4952: `./2026/12/a.jpg` and `2026//12/a.jpg` name the same file as the object key uploads/2026/12/a.jpg.
const plainPath = (p) => String(p).split('/').filter((s) => s !== '' && s !== '.').join('/');

/** Every file name WordPress's attachment metadata names: file (its basename), each size, original_image. */
export function metadataNames(serialized) {
	const s = typeof serialized === 'string' ? serialized : '';
	const out = new Set();
	// s:N:"file";s:M:"<value>";  and  s:14:"original_image";s:M:"<value>";
	const re = /s:\d+:"(file|original_image)";s:\d+:"([^"]*)";/g;
	let m;
	while ((m = re.exec(s))) {
		const v = m[2];
		out.add(v.includes('/') ? v.slice(v.lastIndexOf('/') + 1) : v);
	}
	return [...out];
}

/** Directory of the metadata's own file path, or null when the blob has no file field. */
function metadataDir(serialized) {
	const m = /s:\d+:"file";s:\d+:"([^"]*)";/.exec(String(serialized || ''));
	if (!m) return null;
	const v = m[1];
	return v.includes('/') ? plainPath(v.slice(0, v.lastIndexOf('/'))) : '';
}

const hex = (s) => "CONVERT(X'" + [...new TextEncoder().encode(String(s))].map((b) => b.toString(16).padStart(2, '0')).join('') + "' USING utf8mb4)";

/** Core's dated attachment path: uploads/YYYY/MM/<file>. Year is four digits, month is 01-12, and the file name has no further folder. */
function isDatedAttachmentKey(key) {
	return /^uploads\/[0-9]{4}\/(?:0[1-9]|1[0-2])\/[^/]+$/.test(String(key));
}

/**
 * One indexed SELECT that says whether an attachment names a dated uploads/YYYY/MM/<file> key,
 * or null for any other key. Both branches lead with meta_key equality (KEY meta_key on postmeta).
 * Only hex literals carry the name, so a file name is never SQL text. The metadata branch is widened
 * by LIKE and then checked exactly (metadataNames plus the same directory).
 */
export function referenceQuery(prefix, key) {
	const k = String(key);
	if (!isDatedAttachmentKey(k)) return null;
	const rel = k.slice('uploads/'.length);
	const slash = rel.lastIndexOf('/');
	const dir = slash < 0 ? '' : rel.slice(0, slash);
	const base = slash < 0 ? rel : rel.slice(slash + 1);
	const p = String(prefix || 'wp_').replace(/[^A-Za-z0-9_]/g, '');
	// 'a' is the value as the key spells it. 'p' is a value that ends in the same file name, compared as a path below (#4952).
	const attached = `(SELECT IF(meta_value = ${hex(rel)}, 'a', 'p') AS k, meta_value AS v FROM ${p}postmeta WHERE meta_key = '_wp_attached_file' AND (meta_value = ${hex(rel)} OR meta_value LIKE CONCAT('%', ${hex('/' + base)})) LIMIT ${META_CAP})`;
	const meta = `(SELECT 'm' AS k, meta_value AS v FROM ${p}postmeta WHERE meta_key = '_wp_attachment_metadata' AND meta_value LIKE CONCAT('%', ${hex('"' + base + '"')}, '%') LIMIT ${META_CAP})`;
	return { rel, base, dir, sql: `${attached} UNION ALL ${meta}` };
}

/** true (an attachment names the key), false (none does), 'shape' (under uploads/ but not the dated attachment path), 'other' (not under uploads/), or null (could not tell). */
async function referenced(query, prefix, key) {
	const k = String(key);
	if (!k.startsWith('uploads/')) return 'other';
	if (!isDatedAttachmentKey(k)) return 'shape';
	const q = referenceQuery(prefix, key);
	if (!q) return 'shape';
	const a = await query(q.sql);
	if (!a || !a.ok || !Array.isArray(a.rows)) return null;
	let metaRows = 0;
	let pathRows = 0;
	let matched = false;
	for (const r of a.rows) {
		const kind = String(r[0]);
		const val = r[1] == null ? '' : String(r[1]);
		if (kind === 'a') return true;
		if (kind === 'p') {
			pathRows++;
			if (plainPath(val) === q.rel) return true;
			continue;
		}
		if (kind !== 'm') continue;
		metaRows++;
		if (!metadataNames(val).includes(q.base)) continue;
		const dir = metadataDir(val);
		if (dir === null || dir === q.dir) matched = true;
	}
	if (matched) return true;
	// A full cap that did not match may have cut off the row that names the file.
	if (metaRows >= META_CAP || pathRows >= META_CAP) return null;
	return false;
}

/**
 * Write `_pf-intent/<key>` before a put, when the key does not exist yet, or when it exists and has a marker.
 * The second case is a file that an ended run left marked: the run that writes it now owns the marker (#4952).
 * current() is false once the lock ended the run that asked, and then no marker is written.
 * Does not throw: a failed head or a failed marker write is could-not-mark, and the caller's put still runs.
 * Returns { marked, reason }. marked says that the run owns a marker.
 */
export async function markNewKey(bucket, key, { reqId = '', now = Date.now(), log = () => {}, current = () => true } = {}) {
	let adopted = false;
	try {
		if (await bucket.head(key)) {
			if (!(await bucket.head(markerKey(key)))) return { marked: false, reason: 'exists' };
			adopted = true;
		}
		if (!current()) return { marked: false, reason: 'ended' };
		const body = JSON.stringify({ req: reqId == null ? '' : String(reqId), t: now });
		await bucket.put(markerKey(key), body);
		return { marked: true, reason: adopted ? 'adopted' : 'created' };
	} catch (e) {
		log({ m: 'could-not-mark', key: String(key).slice(0, 200), error: String((e && e.message) || e).slice(0, 160) });
		// A marker that could not be written again is still there, so this run still clears it.
		return { marked: adopted, reason: 'could-not-mark' };
	}
}

/** Delete the markers of the keys this request created. A delete that fails leaves the marker for the sweep. */
export async function clearMarkers(bucket, keys) {
	for (const k of keys || []) {
		try { await bucket.delete(markerKey(k)); } catch { /* a stale marker is swept by its reference check */ }
	}
}

function sweepLine(out, extra) {
	return {
		m: 'media-sweep',
		seen: out.seen,
		'kept-attached': out.keptAttached,
		deleted: out.deleted,
		'kept-error': out.keptError,
		'skipped-fresh': out.skippedFresh,
		'kept-other': out.keptOther,
		'kept-shape': out.keptShape,
		...(extra || {}),
	};
}

/**
 * One sweep. bucket: R2 (list, head, delete). query(sql): the MySQL read, {ok, rows}. release(key): the name reservation.
 * Logs one media-sweep line. Returns the same counts.
 */
export async function sweepUploadOrphans({ bucket, query, prefix = 'wp_', now = Date.now(), log = () => {}, release = async () => {}, max = SWEEP_MAX } = {}) {
	const cap = Math.max(0, Math.min(Number(max) || 0, SWEEP_MAX));
	const out = { seen: 0, keptAttached: 0, deleted: 0, keptError: 0, skippedFresh: 0, keptOther: 0, keptShape: 0 };
	let listed;
	try {
		listed = await bucket.list({ prefix: MARKER_PREFIX, limit: cap });
	} catch (e) {
		log(sweepLine(out, { error: String((e && e.message) || e).slice(0, 160) }));
		return out;
	}
	const objects = (listed && listed.objects ? listed.objects : []).slice(0, cap);
	for (const o of objects) {
		out.seen++;
		const t = o.uploaded instanceof Date ? o.uploaded.getTime() : Number(o.uploaded);
		if (!(now - t > STALE_MS)) {
			out.skippedFresh++;
			continue;
		}
		const key = String(o.key || '').startsWith(MARKER_PREFIX) ? String(o.key).slice(MARKER_PREFIX.length) : '';
		if (!key) {
			out.keptError++;
			continue;
		}
		let ref;
		try {
			ref = await referenced(query, prefix, key);
		} catch {
			ref = null;
		}
		if (ref === null) {
			out.keptError++;
			continue;
		}
		if (ref === true || ref === 'other' || ref === 'shape') {
			try {
				await bucket.delete(o.key);
				if (ref === true) out.keptAttached++;
				else if (ref === 'shape') out.keptShape++;
				else out.keptOther++;
			} catch {
				out.keptError++;
			}
			continue;
		}
		try {
			// #4952: the list and the SELECT answer are old by now. A marker that is gone or was written again
			// belongs to a request that wrote the file since then.
			const mark = await bucket.head(o.key);
			if (!mark || mark.etag !== o.etag) {
				out.skippedFresh++;
				continue;
			}
			await release(key);
			await bucket.delete(key);
		} catch {
			out.keptError++;
			continue; // the file is still there; the marker stays so the next run tries again
		}
		try { await bucket.delete(o.key); } catch { /* the file is gone; the marker is retried next run */ }
		out.deleted++;
	}
	log(sweepLine(out));
	return out;
}

/**
 * #4321: one holder at a time in an isolate. claim() answers null while another holds the place. A holder whose request
 * context is gone runs no finally, so the place is free again after holdMs: no later caller is blocked for the life of
 * the isolate.
 */
export function onePlace(holdMs, clock = Date.now) {
	let held = null;
	return {
		claim(ms = holdMs) {
			if (held !== null && clock() - held.since < held.ms) return null;
			return (held = { since: clock(), ms });
		},
		release(mine) {
			if (mine !== null && held === mine) held = null;
		},
	};
}

// #4321: each marker is one oneShot read, on direct MySQL one login each. A sweep asks no new question after SWEEP_ASK_MS
// (the rest keep their file and marker). The place is held longer than that plus the longest single read
// (DB_QUERY_TIMEOUT_MS is at most 10 minutes, plus connect and close), so a second sweep does not overlap the first.
export const SWEEP_ASK_MS = 10 * 60 * 1000;
export const SWEEP_HOLD_MS = SWEEP_ASK_MS + 11 * 60 * 1000;

/** One place for the sweeps of this isolate. A caller that finds it taken returns at once: { ran: false, reason: 'running' }. */
export function sweeper(clock = Date.now) {
	const place = onePlace(SWEEP_HOLD_MS, clock);
	return async ({ query, ...rest }) => {
		const mine = place.claim();
		if (mine === null) {
			if (rest.log) rest.log({ m: 'media-sweep-skipped', reason: 'running' });
			return { ran: false, reason: 'running' };
		}
		try {
			const out = await sweepUploadOrphans({ ...rest, query: async (sql) => (clock() - mine.since < SWEEP_ASK_MS ? query(sql) : { ok: false }) });
			return { ran: true, ...out };
		} finally {
			place.release(mine);
		}
	};
}
export const sweepOnce = sweeper();
