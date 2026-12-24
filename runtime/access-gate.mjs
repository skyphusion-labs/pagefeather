// The admin Access gate, in the Worker (issue #1700). Two layers, both before any PHP runs.
//
// 1. Path form. The Access application (deploy/wfp/terraform/shared/access.tf) matches the request path
//    as spelled: /wp-admin, /wp-admin/* and /wp-login.php. The PHP request handler reads the path more
//    loosely: it decodes it more than once, reads a backslash as a slash, merges slashes, drops dot segments,
//    forgives a trailing dot or slash, and runs the script named before a PATH_INFO tail. So the check is on
//    the SCRIPT a path would run, not on the spelling: when any reading of the path names wp-login.php or
//    something under wp-admin/, the path must already be in the one canonical spelling Access matches, or the
//    request is refused (400) before PHP.
//
// 2. Identity. When the gate is on (ACCESS_AUD or ACCESS_TEAM is set; deploy/wfp passes both, from the Access
//    application, only when access_enabled), the Worker verifies the Cloudflare Access JWT (the
//    Cf-Access-Jwt-Assertion header, else the CF_Authorization cookie) before any admin script: signature
//    against the team certs, the application's aud, the expiry. A miss is 403. A gate that is on but not
//    configured whole (one var missing or malformed) refuses every admin request: it never opens.
//    This holds for a request that reaches the site by a hostname the Access application does not cover.
//    The paths access.tf leaves open (admin_bypass_paths, the two front-end handlers) need no token, exactly
//    as at the edge. With the gate off nothing here reads a token.
import { verifyAccessJwt } from './wp-cli-access.mjs';

const MAX_DECODES = 6;

// Mirrors the default of admin_bypass_paths in access.tf. These stay open at the edge, so they are open here.
export const ADMIN_BYPASS_PATHS = ['/wp-admin/admin-ajax.php', '/wp-admin/admin-post.php'];

// A decode that never throws: a valid %XX below 0x80 becomes its character, anything else stays as spelled.
function decodeOnce(s) {
	return s.replace(/%([0-9a-fA-F]{2})/g, (m, h) => {
		const c = parseInt(h, 16);
		return c < 0x80 ? String.fromCharCode(c) : m;
	});
}

// The path segments a decoded path names, as the file system reads them (php-source-guard.mjs namedFile):
// a NUL ends the name, a backslash is a separator, empty and dot segments go, trailing dots and spaces go.
// Lower case, so a case variant reads as the script it imitates.
function segmentsOf(decoded) {
	decoded = decoded.replace(/[\t\n\r]/g, ''); // the URL parser removes exactly these three, in the handler's second parse
	const nul = decoded.indexOf('\0');
	const parts = [];
	for (const seg of (nul < 0 ? decoded : decoded.slice(0, nul)).replace(/\\/g, '/').split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') parts.pop();
		else parts.push(seg.replace(/[.\s]+$/, '').toLowerCase() || seg.toLowerCase());
	}
	return parts;
}

// What the request handler (@php-wasm/universal, pinned in runtime/package-lock.json; a test fails when the pin moves)
// reads from a request URL string, step for step: it parses the string (a relative one against a made-up host, so a
// leading "//" or "/\\" makes the first segment a host and drops it), decodes the path, joins and normalises it, parses
// THAT again (the same host rule), and decodes once more for the file system. Every form it passes through is
// returned, so a path is judged by every script it can end up running.
function joinPathsLike(p) {
	// @php-wasm/util joinPaths('', p): collapse empty segments, resolve dot segments, keep a trailing slash.
	const joined = ['', p].join('/');
	const parts = joined.split('/').filter((t) => !!t);
	let up = 0;
	for (let i = parts.length - 1; i >= 0; i--) {
		if (parts[i] === '.') parts.splice(i, 1);
		else if (parts[i] === '..') { parts.splice(i, 1); up++; }
		else if (up) { parts.splice(i, 1); up--; }
	}
	let out = '/' + parts.join('/').replace(/\/$/, '');
	if (joined.endsWith('/') && !out.endsWith('/')) out += '/';
	return out;
}

export function handlerReads(str) {
	const out = [];
	out.complete = false; // true only when every step of the handler's reading was made; a reading that stops short is not "names nothing"
	let n;
	try {
		const s = String(str).split('#')[0];
		let absolute = true;
		try { new URL(s); } catch { absolute = false; }
		n = new URL(s, absolute ? undefined : 'http://example.com');
	} catch {
		return out;
	}
	out.push(n.pathname);
	let r;
	try { r = decodeURIComponent(n.pathname); } catch { return out; }
	out.push(r);
	let t;
	try { t = new URL(joinPathsLike(r), n.toString()); } catch { return out; }
	out.push(t.pathname);
	try { out.push(decodeURIComponent(t.pathname)); } catch { return out; }
	out.complete = true;
	return out;
}

// Every reading of a path string: the string as a relative URL (a request line), and the exact absolute string index.js hands
// the handler (handoffUrl): a leading "//" is a host to the first and a path to the second, and each parse treats a tab, LF
// or CR in it differently. complete is false when either reading stops short.
const READ_ORIGIN = 'https://shop.example.com';
export function allReads(path) {
	const reads = handlerReads(path);
	let other;
	try { other = handlerReads(handoffUrl(READ_ORIGIN, String(path), '')); } catch { other = Object.assign([], { complete: false }); }
	const all = [...reads, ...other];
	all.complete = reads.complete && other.complete;
	return all;
}

const isAdminName = (s) => s === 'wp-login.php' || s === 'wp-admin';
const isXmlrpcName = (s) => s === 'xmlrpc.php';

// true when any decoding of the path would run a script the predicate names as the first segment: a PATH_INFO tail
// or a trailing slash included. A path read as a network path in any decoding ("//x/..." or a backslash-led first
// segment, whose first segment the handler drops as a host) names it when ANY later segment does. A path that never
// stops decoding is read as naming it: refused, not guessed.
function namesScript(path, isName) {
	let raw = String(path);
	for (let i = 0; i <= MAX_DECODES; i++) {
		const segs = segmentsOf(raw);
		if (isName(segs[0])) return true;
		if (/^[\\/]{2}/.test(raw) && segs.some(isName)) return true;
		const next = decodeOnce(raw);
		if (next === raw) return false;
		raw = next;
	}
	return true;
}

function namesScriptAny(path, isName) {
	if (namesScript(path, isName)) return true;
	const reads = allReads(path);
	return !reads.complete || reads.some((r) => namesScript(r, isName)); // a reading that stops short is refused, never read as naming nothing
}

export function namesAdminScript(path) {
	return namesScriptAny(path, isAdminName);
}

const SEGMENT = /^[A-Za-z0-9_~-](?:[A-Za-z0-9._~-]*[A-Za-z0-9_~-])?$/;

// The one spelling Access matches: /wp-login.php, /wp-admin, /wp-admin/, or /wp-admin/<plain segments>, where a
// segment is letters, digits and . _ ~ - only (no % or \, no empty, dot or dot-dot segment, no trailing dot, exact
// lower case wp-admin and wp-login.php), and a script (.php) is the last segment with nothing after it.
export function isCanonicalAdminPath(path) {
	const p = String(path);
	if (p === '/wp-login.php' || p === '/wp-admin' || p === '/wp-admin/') return true;
	if (!p.startsWith('/wp-admin/')) return false;
	const segs = p.slice('/wp-admin/'.length).split('/');
	const dir = segs[segs.length - 1] === ''; // /wp-admin/css/ is a directory
	if (dir) segs.pop();
	for (let i = 0; i < segs.length; i++) {
		if (!SEGMENT.test(segs[i])) return false;
		if (/\.php$/i.test(segs[i]) && (!segs[i].endsWith('.php') || i !== segs.length - 1 || dir)) return false; // upper case, PATH_INFO, a slash after the script
	}
	return true;
}

// The path as spelled in the request URL, and as the URL parser gives it (which resolves dot segments and
// reads a backslash as a slash). Both are checked.
export function pathsOf(reqUrl) {
	const out = [];
	try {
		out.push(new URL(reqUrl).pathname);
	} catch {
		return null;
	}
	const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*([^?#]*)/.exec(String(reqUrl));
	if (m && m[1] !== out[0]) out.push(m[1]);
	return out;
}

function refuse(status, text) {
	return new Response(text, { status, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
}

// A tab, LF or CR in any decoding of a path. The URL parser the handler runs removes exactly these three, so a name can be
// spelled around them; no WordPress path holds one.
function holdsLineChar(path) {
	let raw = String(path);
	for (let i = 0; i <= MAX_DECODES; i++) {
		if (/[\t\n\r]/.test(raw)) return true;
		const next = decodeOnce(raw);
		if (next === raw) return false;
		raw = next;
	}
	return true;
}

// Layer 1 alone (the PHP choke point calls this too): a Response when the path names an admin script in any
// spelling but the canonical one, else null.
export function adminPathRefusal(reqUrl) {
	const paths = pathsOf(reqUrl);
	if (paths === null) return null; // not a URL: the platform never hands one over
	for (const p of paths) {
		if (holdsLineChar(p)) return refuse(400, 'Bad Request'); // every path, admin or not
		if (namesAdminScript(p) && !isCanonicalAdminPath(p)) return refuse(400, 'Bad Request');
	}
	return null;
}

// XML-RPC off (XMLRPC unset or not "on"): the same reading of the path, so a spelling the handler reads as xmlrpc.php
// is refused as the plain one is.
export function xmlrpcOff(reqUrl, env) {
	if (env && env.XMLRPC === 'on') return false;
	const paths = pathsOf(reqUrl);
	return paths !== null && paths.some((p) => namesScriptAny(p, isXmlrpcName));
}

// A path the object keeps for itself (/_...), read as above: any decoding of it, merged slashes included, whose first
// segment starts with an underscore. A reading that stops short is refused, as for the other names.
const isInternalName = (s) => typeof s === 'string' && s.startsWith('_');
export function namesInternalPath(reqUrl) {
	const paths = pathsOf(reqUrl);
	return paths !== null && paths.some((p) => namesScriptAny(p, isInternalName));
}

// The URL handed to the request handler and to the object: absolute, built by setting the path on a URL object, never
// a relative string that gets parsed again. "//x/wp-login.php" as a relative string is read as a host and a path.
export function handoffUrl(origin, pathname, search) {
	const u = new URL(origin);
	u.pathname = pathname;
	u.search = search || '';
	return u.href;
}

export function adminGateOn(env) {
	return !!(env && ((typeof env.ACCESS_AUD === 'string' && env.ACCESS_AUD !== '') || (typeof env.ACCESS_TEAM === 'string' && env.ACCESS_TEAM !== '')));
}

function cookieValue(header, name) {
	for (const part of String(header || '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
	}
	return '';
}

// null: carry on. A Response: refuse. deps is the test seam of verifyAccessJwt (keys, fetch, now, cache).
export async function adminGate(req, env, deps = {}) {
	const path = adminPathRefusal(req.url);
	if (path) return path;
	if (!adminGateOn(env)) return null;
	const paths = pathsOf(req.url);
	if (paths === null || !namesAdminScript(paths[0])) return null;
	if (ADMIN_BYPASS_PATHS.includes(paths[0])) return null; // canonical here: layer 1 passed
	const candidates = [req.headers.get('Cf-Access-Jwt-Assertion'), cookieValue(req.headers.get('cookie'), 'CF_Authorization')];
	for (const token of candidates) {
		if (token && (await verifyAccessJwt(token, env, deps))) return null;
	}
	console.log(JSON.stringify({ m: 'admin-gate', refused: 'access-token', path: paths[0] }));
	return refuse(403, 'Forbidden');
}
