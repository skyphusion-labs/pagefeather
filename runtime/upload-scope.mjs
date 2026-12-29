// The uploads route (serveUpload), moved out of index.js so a test can run it against a fake R2.
// Moved verbatim first; the scope rule below is the change.
// GET and HEAD /wp-content/uploads/<path> come from R2, not PHP, with Range
// support (video seeking needs it). No PHP lock.
export async function serveUpload(req, env, url, isProtected = protectedUploadKey) {
	let key;
	try {
		key = 'uploads/' + decodeURIComponent(url.pathname.slice('/wp-content/uploads/'.length));
	} catch {
		return new Response('bad path', { status: 400 });
	}
	// R2 keys are at most 1,024 bytes. A longer path cannot exist.
	if (new TextEncoder().encode(key).length > 1024) return new Response('not found', { status: 404 });
	// A folder a stock install's web server refuses (deny from all) is refused here too, before R2 is read.
	if (isProtected(key)) return new Response('forbidden', { status: 403 });
	let o;
	try {
		o = await env.MEDIA.get(key, { onlyIf: req.headers, range: req.headers });
	} catch (e) {
		return failedRead(req, key, url, e);
	}
	if (o === null) return new Response('not found', { status: 404 });
	const h = new Headers();
	o.writeHttpMetadata(h);
	h.set('etag', o.httpEtag);
	// private: browsers keep it a day, the edge cache does not. A deleted upload
	// is then gone at once, with no purge. Purges are rate limited (5 a minute).
	h.set('cache-control', 'private, max-age=86400');
	h.set('accept-ranges', 'bytes');
	h.set('x-content-type-options', 'nosniff');
	if (!('body' in o) || !o.body) return new Response(null, { status: 304, headers: h });
	let status = 200;
	let length = o.size;
	if (o.range && req.headers.has('range')) {
		const offset = o.range.offset ?? (o.range.suffix !== undefined ? o.size - o.range.suffix : 0);
		length = o.range.length ?? (o.range.suffix !== undefined ? o.range.suffix : o.size - offset);
		h.set('content-range', `bytes ${offset}-${offset + length - 1}/${o.size}`);
		status = 206;
	}
	h.set('content-length', String(length));
	return new Response(req.method === 'HEAD' ? null : o.body, { status, headers: h });
}

// #4968: R2 ends the message of a range it cannot serve with (10039)
// (developers.cloudflare.com/r2/api/error-codes/). Every other read error is a server error, so a monitor sees it.
function failedRead(req, key, url, e) {
	let error = String(e?.message || e);
	if (req.headers.has('range') && error.endsWith('(10039)')) return new Response('bad range', { status: 416 });
	// No file name in the log: the key, the path and the last name are taken out, then it is cut.
	for (const name of [key, url.pathname, key.slice(key.lastIndexOf('/') + 1)]) if (name) error = error.split(name).join('?');
	error = error.replace(/'[^']*'|"[^"]*"/g, '?').slice(0, 200);
	console.log(JSON.stringify({ '@event': 'upload-read-failed', m: 'upload-read-failed', error }));
	return new Response('storage error', { status: 503, headers: { 'cache-control': 'no-store' } });
}

// The upload folders a stock install refuses to the web: WooCommerce writes "deny from all" into each one
// (class-wc-install.php for woocommerce_uploads, Logging/Settings.php for wc-logs, TransientFilesEngine.php for
// woocommerce_transient_files). Stock serves woocommerce_uploads only through WooCommerce's download handler, after its
// purchase check, and transient files only through /wc/file/transient/. Here those reads go through PHP and the R2
// bridge, never this route, so refusing the route keeps them working. (WooCommerce's "redirect" download method sends
// the buyer to the file URL itself; on stock that writes no deny rule, and here it is refused: use "force".)
export const PROTECTED_UPLOAD_DIRS = new Set(['woocommerce_uploads', 'wc-logs', 'woocommerce_transient_files']);
// key is serveUpload's R2 key, 'uploads/' + the decoded path. The first real folder under uploads/ decides: empty and
// '.' segments are skipped (a doubled slash or ./ must not dodge it), and the name is compared without case.
export function protectedUploadKey(key) {
	const parts = String(key).split('/');
	if (parts[0] !== 'uploads') return false;
	const first = parts.slice(1).find((seg) => seg !== '' && seg !== '.');
	return first !== undefined && PROTECTED_UPLOAD_DIRS.has(first.toLowerCase());
}
