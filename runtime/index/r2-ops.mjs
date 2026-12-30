import { refuseOp, isDeployOwned, filterListing } from '../r2-owned-prefix.mjs';
import { releaseReservedName, releaseReservedD1, tryReserveName, RESERVE_DDL, RESERVE_INSERT } from '../r2-reserve.mjs';
import { sweepOnce, markNewKey } from '../upload-intent.mjs';
import { verifyDownload, parseDownloadQuery } from '../pdf-invoice.mjs';
import { tablePrefix, b64encode, b64decode, sqlChanges } from './pure.mjs';
import { isPlatformFailure } from '../write-loss.mjs';

// D1 keeps a row up to 2 MB. A larger body cannot be stored, and a 4 MB body
// ran the isolate out of memory (measured 2026-11-04). Override with MAX_BODY_BYTES.
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
// A media upload can be larger: the Worker stores it in R2 first, and PHP gets
// a small marker (php/r2-uploads.php). 20 MB is the Images binding input limit.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const STAGE_MIN_BYTES = 1024 * 1024;
// #4913: how long a write waits for an unanswered delete of the same key before it fails.
export const PENDING_DELETE_WAIT_MS = 5000;

// The type of a file from its first bytes, and whether it looks like markup or code.
function sniff(b) {
	const at = (o, str) => [...str].every((c, i) => b[o + i] === c.charCodeAt(0));
	let type = 'application/octet-stream';
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) type = 'image/jpeg';
	else if (at(0, '\x89PNG')) type = 'image/png';
	else if (at(0, 'GIF8')) type = 'image/gif';
	else if (at(0, 'RIFF') && at(8, 'WEBP')) type = 'image/webp';
	else if (at(4, 'ftyp')) {
		const brand = String.fromCharCode(...b.slice(8, 12));
		type = /avif|avis/.test(brand) ? 'image/avif' : /heic|heix|mif1|msf1/.test(brand) ? 'image/heic' : 'video/mp4';
	} else if (at(0, '%PDF')) type = 'application/pdf';
	const head = new TextDecoder().decode(b.slice(0, 1024)).toLowerCase();
	return { type, dangerous: /<\?php|<script|<html|<!doctype html|<svg/.test(head) };
}

async function stageFile(env, bytes, contentType) {
	const key = 'staging/' + crypto.randomUUID();
	await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: contentType || 'application/octet-stream' } });
	const s = sniff(bytes);
	return new TextEncoder().encode('R2STAGED\n' + JSON.stringify({ key, size: bytes.length, sniffed: s.type, dangerous: s.dangerous }));
}

// Store the file part(s) of a large media upload in R2. Returns the body and
// content type PHP gets instead.
export async function stageUpload(req, env) {
	const ct = req.headers.get('content-type') || '';
	if (/^multipart\/form-data/i.test(ct)) {
		const form = await req.formData();
		const out = new FormData();
		for (const [k, v] of form) {
			if (typeof v !== 'string' && v.size > 0) {
				const marker = await stageFile(env, new Uint8Array(await v.arrayBuffer()), v.type);
				out.append(k, new File([marker], v.name, { type: v.type }));
			} else {
				out.append(k, v);
			}
		}
		const res = new Response(out);
		return { body: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') };
	}
	const marker = await stageFile(env, new Uint8Array(await req.arrayBuffer()), ct);
	return { body: marker, contentType: ct };
}

// Source from R2, transforms by the Images binding, result to R2 (if dest).
async function imageJob(B, job, state, live, current, noteFailure) {
	const o = await B.get(job.src);
	if (!o) throw new Error('source not found: ' + job.src);
	let h = state.env.IMAGES.input(o.body);
	for (const t of job.ops || []) h = h.transform(t);
	const out = await h.output({ format: job.format, ...(job.quality ? { quality: job.quality } : {}) });
	const bytes = new Uint8Array(await out.response().arrayBuffer());
	if (job.dest) {
		await afterPendingDelete(job.dest, state);
		live();
		await uploadIntentMark(B, job.dest, state, current); // #1039: a sub-size written by the Images binding is a created key too
		await r2RecordIfNew(B, job.dest, state, current, { noteFailure }); // #4997: so a rollback deletes it, as a put
		live();
		await B.put(job.dest, bytes, { httpMetadata: { contentType: job.format } });
	}
	return bytes;
}

// One R2 operation for the R2 Uploads mu-plugin (php/r2-uploads.php).
// Bodies cross the PHP to JS bridge as base64.
// current() is false once the lock ended the run that asked (#4902, #4897).
export async function r2op(op, state, noteFailure, current = () => true) {
	const { stats } = state;
	const t0 = Date.now();
	try {
		return await r2opInner(op, state, noteFailure, current);
	} finally {
		// Wall time advances during I/O, so these numbers are real.
		const ms = Date.now() - t0;
		stats.r2[op.op] = stats.r2[op.op] || { n: 0, ms: 0 };
		stats.r2[op.op].n++;
		stats.r2[op.op].ms += ms;
	}
}

// #4888: a commit point that fails is a failed request: nothing is deleted or replaced, and the answer is not 2xx. A
// text that is not a platform failure would take wpdb's path and answer 2xx, so it gets a fixed text. No key in it.
// #4901: also used for the name release below and for the commit point before an HTTP send (php-message.mjs).
export function noteStorageFailure(noteFailure, sql, e, keys, event = 'r2-commit-point-failed', fixed = 'commit point failed') {
	const error = String((e && e.message) || e);
	// The log keeps the cause, which the failure may not: the file keys and quoted values are taken out, then it is cut.
	let cause = error;
	for (const k of keys) if (k) cause = cause.split(String(k)).join('?');
	cause = cause.replace(/'[^']*'|"[^"]*"/g, '?').slice(0, 200);
	console.log(JSON.stringify({ '@event': event, m: event, op: sql, error: cause }));
	noteFailure?.({ sql, error: isPlatformFailure({ error, src: 'storage' }) ? error : fixed, src: 'storage' });
}

async function r2opInner(op, state, noteFailure, current) {
	const { dbState } = state;
	// #4902 #4897: an R2 call can answer after the lock ended its run, and the next run owns the files by then. Call
	// this after each wait, before a record, a write or a delete. A call that is already sent is not taken back.
	const live = () => { if (!current()) throw new Error('the run was ended, so the file was not changed'); };
	try {
		// #1729: _build/ is written by the deploy tool only; a write, copy target, move source or delete there is refused.
		// #1651: _snapshots/ is the site backups; every op on it, read or write, is refused, and a list never names it.
		const refused = refuseOp(op);
		if (refused) return refused;
		const B = state.env.MEDIA;
		if (op.op === 'get') {
			const o = await B.get(op.key, op.length ? { range: { offset: op.offset || 0, length: op.length } } : undefined);
			if (!o) return { ok: true, found: false };
			const bytes = new Uint8Array(await o.arrayBuffer());
			return { ok: true, found: true, body: b64encode(bytes), size: o.size, mtime: Math.floor(o.uploaded.getTime() / 1000) };
		}
		if (op.op === 'head') {
			const o = await B.head(op.key);
			return o ? { ok: true, found: true, size: o.size, mtime: Math.floor(o.uploaded.getTime() / 1000) } : { ok: true, found: false };
		}
		// #4913: r2-uploads.php asks this when it opens a file to write. PHP ignores an error of the put at close.
		if (op.op === 'wait') {
			try {
				await afterPendingDelete(op.key, state);
			} catch {
				return { ok: true, busy: true };
			}
			return { ok: true };
		}
		if (op.op === 'put') {
			// #352: a put may become an orphan if the request rolls back (its attachment rows go). Logged for the sweep.
			if (dbState.undoLog && dbState.undoLog.frameOpen()) console.log(JSON.stringify({ m: 'frame-r2-put', key: String(op.key).slice(0, 200) }));
			// #1039: a key this request CREATES is recorded before the put, so a proven rollback deletes it. An overwrite is
			// never recorded: the old bytes are gone either way, and a kept row may point at the key.
			await afterPendingDelete(op.key, state); // #4913: before the record below, which heads the key
			live();
			await uploadIntentMark(B, op.key, state, current); // #1039, approach A: an upload's created file is marked first
			await r2RecordIfNew(B, op.key, state, current, { noteFailure });
			live();
			await B.put(op.key, b64decode(op.body), { httpMetadata: { contentType: op.type || 'application/octet-stream' } });
			return { ok: true };
		}
		if (op.op === 'copy') {
			// Copy inside R2 (rename, staged uploads). The bytes never go to PHP.
			// #4925: two spellings of one name. A file system changes nothing here, and a move would delete the file.
			if (sameName(op.from, op.to)) return { ok: true, found: !!(await B.head(op.from)) };
			await afterPendingDelete(op.to, state); // #4913
			live();
			// #4887: asked before the commit point, which drops the file records. The mark is stored after it, before the change.
			const marks = (await overwrites(B, op.to, state)) || (op.move && foreign(op.from, state));
			live();
			try {
				if (dbState.undoLog && dbState.sqlDb) dbState.undoLog.commitPoint(dbState.sqlDb, 'r2-copy'); // #352: may replace bytes
				if (marks) dbState.undoLog.r2Mark(dbState.sqlDb);
			} catch (e) {
				noteStorageFailure(noteFailure, 'r2-copy', e, [op.to, op.from]);
				throw e;
			}
			const o = await B.get(op.from);
			if (!o) return { ok: true, found: false };
			live();
			await uploadIntentMark(B, op.to, state, current); // #1039: as a put
			await r2RecordIfNew(B, op.to, state, current, { mark: false, noteFailure, op: 'r2-copy' }); // #1039: as a put; its overwrite was asked above
			live();
			await B.put(op.to, o.body, { httpMetadata: { contentType: op.type || o.httpMetadata?.contentType || 'application/octet-stream' } });
			if (op.move) {
				live(); // the copy is in place and the source stays
				await releaseReservedKey(op.from, state).catch(releaseFailed(op.from, noteFailure, current));
				live();
				await sendDelete(op.from, state);
			}
			return { ok: true, found: true };
		}
		if (op.op === 'delete') {
			try {
				const marks = foreign(op.key, state); // #4887: before the commit point, which drops the file records
				if (dbState.undoLog && dbState.sqlDb) dbState.undoLog.commitPoint(dbState.sqlDb, 'r2-delete'); // #352: the bytes are gone
				if (marks) dbState.undoLog.r2Mark(dbState.sqlDb);
			} catch (e) {
				noteStorageFailure(noteFailure, 'r2-delete', e, [op.key]);
				throw e;
			}
			await releaseReservedKey(op.key, state).catch(releaseFailed(op.key, noteFailure, current));
			live();
			await sendDelete(op.key, state);
			return { ok: true };
		}
		if (op.op === 'info') {
			const o = await B.get(op.key);
			if (!o) return { ok: true, found: false };
			const i = await state.env.IMAGES.info(o.body); // .info() is not billed
			return { ok: true, found: true, format: i.format, width: i.width, height: i.height, size: i.fileSize };
		}
		if (op.op === 'image') {
			const bytes = await imageJob(B, op, state, live, current, noteFailure);
			return { ok: true, size: bytes.length, ...(op.body ? { body: b64encode(bytes) } : {}) };
		}
		if (op.op === 'images') {
			// Several Images jobs in parallel (sub-sizes of one upload).
			const results = await Promise.allSettled((op.jobs || []).map((j) => imageJob(B, j, state, live, current, noteFailure)));
			const failed = results.filter((x) => x.status === 'rejected').map((x) => String(x.reason));
			// #4919: PHP records these and does not list them as sizes. An older plugin reads only `failed`.
			const failedKeys = (op.jobs || []).filter((j, i) => results[i].status === 'rejected').map((j) => j.dest);
			return { ok: true, failed, failedKeys };
		}
		if (op.op === 'reserve' && dbState.sqlDb) {
			// #946: one insert owns the name. releaseReservedKey drops that row when the file goes.
			// #952: a row whose object is already gone is taken again. One PHP request runs at a time.
			const taken = !!(await B.head(op.key));
			live(); // the row would be written for the next run
			return { ok: true, reserved: tryReserveName(dbState.sqlDb, op.key, taken, Date.now(), sqlChanges) };
		}
		if (op.op === 'reserve') {
			// Approach A has no D1: r2-uploads.php falls back to core's unique names.
			if (!state.env.DB) return { ok: false, error: 'unknown r2 op reserve' };
			// One atomic insert decides who gets a file name.
			if (!state.reserveTableReady) {
				await state.env.DB.prepare(RESERVE_DDL).run();
				state.reserveTableReady = true;
			}
			if (await B.head(op.key)) return { ok: true, reserved: false };
			live();
			// Do not drop a leftover row here. Two isolates can reserve one name at once.
			const r = await state.env.DB.prepare(RESERVE_INSERT).bind(op.key, Date.now()).run();
			return { ok: true, reserved: r.meta.changes === 1 };
		}
		if (op.op === 'release') {
			// #4919: PHP reports a failed upload. The name is free only when a head answers and finds no object;
			// a head that throws keeps it. No object is deleted. Approach A keeps the name in PHP, as for reserve.
			if (!dbState.sqlDb && !state.env.DB) return { ok: false, error: 'unknown r2 op release' };
			const released = !(await B.head(op.key));
			live(); // #5048: the reservation of the name can be the next run's now
			if (released) await releaseReservedKey(op.key, state);
			return { ok: true, released };
		}
		if (op.op === 'list') {
			const l = await B.list({ prefix: op.prefix, delimiter: '/', limit: op.limit || 1000 });
			const out = { ok: true, keys: l.objects.map((o) => o.key), prefixes: l.delimitedPrefixes };
			// #1424: PHP treats only boolean false as a full page. A missing value marks nobody absent.
			if (typeof l.truncated === 'boolean') out.truncated = l.truncated;
			return filterListing(out);
		}
		return { ok: false, error: 'unknown r2 op' };
	} catch (e) {
		return { ok: false, error: String((e && e.message) || e) };
	}
}

// True when the two keys differ only in repeated slashes and '.' segments (r2-uploads.php key()).
function sameName(a, b) {
	const name = (k) => String(k).split('/').filter((s) => s !== '' && s !== '.').join('/');
	return name(a) === name(b);
}

// #4887: a delete or a move of this key changes a file that the request did not create.
function foreign(key, state) {
	const { dbState } = state;
	return !!(dbState.undoLog && dbState.sqlDb && dbState.undoLog.r2Tracking() && !dbState.undoLog.r2Own(dbState.sqlDb, key));
}
// #4887: whether a copy to this key replaces a file that the request did not create. A head() that fails says yes.
async function overwrites(B, key, state) {
	if (!foreign(key, state)) return false;
	try {
		return !!(await B.head(key));
	} catch {
		return true;
	}
}

// #4997: a new file that a Worker binding writes for PHP (the invoice PDF) is recorded as a put is, before the write.
export async function recordNewFile(key, state, noteFailure, current = () => true) {
	await r2RecordIfNew(state.env.MEDIA, key, state, current, { noteFailure });
	if (!current()) throw new Error('the run was ended, so the file was not changed');
}

// #1039: record an R2 key the armed request is about to CREATE (undo-log.mjs r2Created). head() only when a frame is followed.
// A key that exists and is not the request's own is overwritten: the mark (#4887).
async function r2RecordIfNew(B, key, state, current, { mark = true, noteFailure, op = 'r2-put' } = {}) {
	const { dbState } = state;
	if (!dbState.undoLog || !dbState.sqlDb || !dbState.undoLog.r2Tracking()) return;
	try {
		const there = await B.head(key);
		if (!current()) return;
		if (!there) dbState.undoLog.r2Created(dbState.sqlDb, key);
		else if (mark && !dbState.undoLog.r2Own(dbState.sqlDb, key)) dbState.undoLog.r2Mark(dbState.sqlDb);
	} catch (e) {
		console.log(JSON.stringify({ m: 'frame-r2-record-failed', error: String((e && e.message) || e).slice(0, 160) }));
		if (!current()) return;
		try {
			dbState.undoLog.r2Unrecorded(dbState.sqlDb); // #4997: the file goes on only if no rollback needs its name
		} catch (refused) {
			noteStorageFailure(noteFailure, op, refused, [key], 'frame-r2-refused'); // #4997: as a delete or a copy
			throw refused;
		}
	}
}
// #1039: delete the R2 keys a rolled-back request created, and their name reservations (#946). True when every key went
// (then the record is forgotten); false keeps the record, and the caller must not claim that nothing was saved.
// #4913: progress is from a caller that gives up after a bound: once progress.stop is true no further delete is
// sent, and progress.deleted counts the files known to be gone. The caller then logs the line, not this function.
// #4902: current() is false once the lock ended the run that called. Then it stops, as after progress.stop.
export async function deleteFrameR2(req, keys, state, progress, current = () => true) {
	const { dbState } = state;
	if (!keys || !keys.length) return true;
	const over = () => progress?.stop || !current();
	let deleted = 0;
	let failed = 0;
	let skipped = 0;
	for (const k of keys) {
		if (over()) break;
		// The list comes from _wp_frame_r2, a table in the SQLite site statements run on: never delete a deploy-owned key.
		if (isDeployOwned(k)) {
			skipped++;
			continue;
		}
		try {
			await releaseReservedKey(k, state);
			if (over()) break; // the release answered after the bound, or after the run was ended: the file stays
			await sendDelete(k, state);
			deleted++;
			if (progress) progress.deleted++;
		} catch {
			failed++;
		}
	}
	const left = keys.length - deleted - failed - skipped;
	if (!progress?.stop) console.log(JSON.stringify({ m: 'frame-r2-deleted', req, n: deleted, failed, skipped, ...(current() ? {} : { ended: true, left }) }));
	// After a stop the record is left: a retry with the same id may have written its own by now (arm() clears an old one).
	if (!over() && !failed && dbState.undoLog && dbState.sqlDb) dbState.undoLog.r2Deleted(dbState.sqlDb, req);
	return failed === 0 && !left;
}
// #4913: a delete that was sent and has not answered can still land. It is kept by key, so that a write of the
// same key waits for it and the delete cannot remove the new file.
function sendDelete(key, state) {
	const pending = (state.pendingDeletes ||= new Map());
	const sent = state.env.MEDIA.delete(key);
	const settled = Promise.allSettled([pending.get(key), sent]);
	pending.set(key, settled);
	settled.then(() => { if (pending.get(key) === settled) pending.delete(key); });
	return sent;
}
async function afterPendingDelete(key, state) {
	const sent = state.pendingDeletes?.get(key);
	if (!sent) return;
	let timer;
	const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('an earlier delete of this file has not finished, so it was not written')), state.pendingDeleteWaitMs ?? PENDING_DELETE_WAIT_MS); });
	try { await Promise.race([sent, late]); } finally { clearTimeout(timer); }
}
// #1039, approach A (upload-intent.mjs): the R2 keys the PHP request now running created, or null when this
// is not approach A. One PHP run at a time (withPhp), so one slot. Each new key is marked before its put.
async function uploadIntentMark(B, key, state, current = () => true) {
	const run = state.uploadRun; // of the run that asked: by the time the mark is in, the field can hold the next run's list
	if (!run) return;
	const mark = await markNewKey(B, key, { reqId: state.runCallId || '', current, log: (e) => console.log(JSON.stringify(e)) });
	if (mark.marked) run.push(String(key));
}
// The sweep at the start of a media upload, at most once per 10 minutes per site.
// Throttle: OC_KV key pf:upload-sweep with expirationTtl 600. That is the KV approach A already binds
// for the object-cache L2 (present or absent per site). With no OC_KV binding, uploadSweepAt is a
// per-isolate timestamp of the same 10 minutes. The A_CRON tick calls runMediaSweep and does not take this throttle.
// #4321: one sweep at a time in an isolate (sweepOnce), for both callers.
export async function uploadSweepThrottled(env, state) {
	// oneShot is the read that does not share the PHP connection (mysql-lean-bridge.js, the default approach A
	// entry). The mysql2 entry does not register it, so the sweep does not run there.
	if (!env || !env.MEDIA || !state.dbHandler || typeof state.dbHandler.oneShot !== 'function') return;
	const KEY = 'pf:upload-sweep';
	try {
		if (env.OC_KV) {
			if (await env.OC_KV.get(KEY)) return;
			await env.OC_KV.put(KEY, '1', { expirationTtl: 600 });
		} else {
			if (Date.now() - state.uploadSweepAt < 600000) return;
			state.uploadSweepAt = Date.now();
		}
	} catch (e) {
		// A broken throttle must not skip the sweep and must not fail the upload. Two isolates may both sweep.
		console.log(JSON.stringify({ m: 'media-sweep-throttle', error: String((e && e.message) || e).slice(0, 160) }));
	}
	return runMediaSweep(env, state);
}
export async function runMediaSweep(env, state) {
	if (!env || !env.MEDIA || !state.dbHandler || typeof state.dbHandler.oneShot !== 'function') return;
	try {
		return await sweepOnce({
			bucket: env.MEDIA,
			query: (sql) => state.dbHandler.oneShot(env, sql),
			prefix: tablePrefix(env),
			log: (e) => console.log(JSON.stringify(e)),
			release: (k) => releaseReservedKey(k, state),
		});
	} catch (e) {
		console.log(JSON.stringify({ m: 'media-sweep', seen: 0, 'kept-attached': 0, deleted: 0, 'kept-error': 0, 'skipped-fresh': 0, 'kept-other': 0, 'kept-shape': 0, error: String((e && e.message) || e).slice(0, 160) }));
	}
}

// #4901: after a good commit point. The rows are kept and the file stays, so the request has failed.
function releaseFailed(key, noteFailure, current) {
	return (e) => {
		// The line is logged for an ended run too. The failure list is the next run's by then.
		noteStorageFailure(current() ? noteFailure : null, 'r2-release', e, [key], 'r2-release-failed', 'name release failed');
		throw e;
	};
}

async function releaseReservedKey(key, state) {
	const { dbState } = state;
	// #946: free the name before the object goes. A concurrent upload still sees the object and refuses the name.
	if (dbState.sqlDb) {
		releaseReservedName(dbState.sqlDb, key);
		return;
	}
	if (state.env && state.env.DB) await releaseReservedD1(state.env.DB, key);
}

// GET/HEAD /skyphusion-invoice?k=&e=&s= : a signed, expiring link to an order's invoice
// PDF (issue #227). verifyDownload checks the HMAC, the expiry and that the key is a
// well-formed invoices/ key, so a link cannot be edited to read another object or used
// after it expires. The secret never leaves the Worker.
export async function serveInvoice(req, env, url) {
	const { key, exp, sig } = parseDownloadQuery(url.searchParams);
	const ok = await verifyDownload(env.INVOICE_TOKEN, key, exp, sig, Math.floor(Date.now() / 1000));
	if (!ok) return new Response('invalid or expired link', { status: 403 });
	let o;
	try {
		o = await env.MEDIA.get(key);
	} catch {
		return new Response('not found', { status: 404 });
	}
	if (!o) return new Response('not found', { status: 404 });
	const h = new Headers();
	o.writeHttpMetadata(h);
	if (!h.has('content-type')) h.set('content-type', 'application/pdf');
	h.set('etag', o.httpEtag);
	h.set('content-length', String(o.size));
	// An invoice is per customer: never let the edge cache keep it.
	h.set('cache-control', 'private, no-store');
	h.set('x-content-type-options', 'nosniff');
	h.set('content-disposition', 'inline; filename="invoice.pdf"');
	return new Response(req.method === 'HEAD' ? null : o.body, { status: 200, headers: h });
}
