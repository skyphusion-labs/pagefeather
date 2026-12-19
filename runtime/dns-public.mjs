// #1156: real host resolution for WordPress's URL safety check. Inside the engine gethostbyname() returns emscripten's
// SYNTHETIC addresses (172.29.x.x, its socket emulation's DNS), which are in 172.16.0.0/12, so wp_http_validate_url
// took every external host for a private one and refused it (cldup.com, wordpress.org: measured locally). Core asks
// the http_request_host_is_external filter for a private-looking address; php/http-external-dns.php asks this module
// (through the bridge) only when the address is the synthetic one. A host counts as external only when EVERY address
// it really resolves to is public: stock WordPress's private ranges, plus loopback, link-local, CGNAT and the IPv6
// private ranges. A failed lookup, no address, or one private address: not external (core keeps its refusal).

// #1156 review: privacy is the primary goal, so the ONLY resolver is Cloudflare's own DNS over HTTPS (the platform the
// site already runs on), never a third party.
export const DOH_URL = 'https://cloudflare-dns.com/dns-query';
const DOH = DOH_URL;
// #1156 review: a lookup that takes longer than this is a refusal, as a failed lookup is on stock.
export const DOH_TIMEOUT_MS = 1500;
const TTL_MAX_MS = 300_000;
const NEG_MS = 60_000;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** The engine's synthetic DNS range (emscripten): 172.29.0.0/16. */
export function isSyntheticAddress(ip) {
	return /^172\.29\.\d{1,3}\.\d{1,3}$/.test(String(ip || ''));
}

function v4(ip) {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) return null;
	const p = m.slice(1).map(Number);
	return p.every((n) => n <= 255) ? p : null;
}

// TM-MP1219 N5: an IPv6 literal is classified from its 16 parsed bytes, never from its text. A text pattern misses the
// spellings of one address (::ffff:7f00:1, ::7f00:1, 0:0:0:0:0:0:0:1, 64:ff9b::a00:1, 2002:a00:1::).
/** The 16 bytes of an IPv6 literal (brackets allowed, a dotted IPv4 tail allowed), or null when it does not parse. */
export function ipv6Bytes(text) {
	let s = String(text || '').trim().toLowerCase();
	if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
	if (!s.includes(':') || !/^[0-9a-f:.]+$/.test(s)) return null;
	let tail = [];
	const dot = s.lastIndexOf(':') + 1;
	if (s.slice(dot).includes('.')) {
		const q = v4(s.slice(dot));
		if (!q) return null;
		tail = [(q[0] << 8) | q[1], (q[2] << 8) | q[3]];
		s = s.slice(0, dot) + '0:0';
	}
	const halves = s.split('::');
	if (halves.length > 2) return null;
	const groups = (h) => (h === '' ? [] : h.split(':'));
	const head = groups(halves[0]);
	const rest = halves.length === 2 ? groups(halves[1]) : [];
	if ([...head, ...rest].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
	const fill = 8 - head.length - rest.length;
	if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
	const all = [...head, ...new Array(halves.length === 2 ? fill : 0).fill('0'), ...rest].map((g) => parseInt(g, 16));
	if (tail.length) {
		all[6] = tail[0];
		all[7] = tail[1];
	}
	const out = new Uint8Array(16);
	all.forEach((g, i) => {
		out[2 * i] = g >> 8;
		out[2 * i + 1] = g & 255;
	});
	return out;
}

function publicV4([a, b, c]) {
	if (a === 0 || a === 10 || a === 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 168) return false;
	if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF assignments, TEST-NET-1
	if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
	if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
	if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
	if (a >= 224) return false; // multicast and reserved
	return true;
}

function publicV6(x) {
	const zero = (from, to) => x.slice(from, to).every((n) => n === 0);
	const embedded = (at) => publicV4(Array.from(x.slice(at, at + 4)));
	if (zero(0, 10) && x[10] === 0xff && x[11] === 0xff) return embedded(12); // IPv4-mapped ::ffff:0:0/96
	if (zero(0, 12)) return embedded(12); // IPv4-compatible ::/96 (also :: and ::1, both 0.0.0.x)
	if (x[0] === 0x00 && x[1] === 0x64 && x[2] === 0xff && x[3] === 0x9b && zero(4, 12)) return embedded(12); // NAT64 64:ff9b::/96
	if (x[0] === 0x20 && x[1] === 0x02) return embedded(2); // 6to4 2002::/16
	if ((x[0] & 0xe0) !== 0x20) return false; // only global unicast 2000::/3; fc00::/7, fe80::/10, ff00::/8, ::1 and the rest are out
	if (x[0] === 0x20 && x[1] === 0x01 && x[2] <= 0x01) return false; // 2001::/23 IETF assignments (Teredo among them)
	if (x[0] === 0x20 && x[1] === 0x01 && x[2] === 0x0d && x[3] === 0xb8) return false; // documentation
	if (x[0] === 0x3f && x[1] === 0xff && (x[2] & 0xf0) === 0) return false; // 3fff::/20 documentation
	return true;
}

/** Is this address on the public internet? Judged from the parsed bytes; anything unparsable is not. */
export function isPublicAddress(ip) {
	const s = String(ip || '').trim().toLowerCase();
	const p = v4(s);
	if (p) return publicV4(p);
	const x = ipv6Bytes(s);
	return x ? publicV6(x) : false;
}

/** Is this URL hostname (after URL parsing) a literal IP address? Returns the text to classify, or null for a name. */
export function literalAddress(hostname) {
	const h = String(hostname || '').toLowerCase();
	if (h.startsWith('[')) return h;
	return v4(h) ? h : null;
}

async function lookup(fetchFn, host, type, signal) {
	const res = await fetchFn(DOH + '?name=' + encodeURIComponent(host) + '&type=' + type, { headers: { accept: 'application/dns-json' }, signal });
	if (!res || !res.ok) throw new Error('doh status ' + (res && res.status));
	const j = await res.json();
	const want = type === 'A' ? 1 : 28;
	const ans = Array.isArray(j && j.Answer) ? j.Answer.filter((x) => x && x.type === want && typeof x.data === 'string') : [];
	return { addrs: ans.map((x) => x.data), ttl: ans.reduce((m, x) => Math.min(m, Number(x.TTL) || 0), Infinity) };
}

/** Does `host` resolve, and only to public addresses? Cached per host (the record TTL, at most 5 min; a refusal 1 min). */
export async function hostIsPublic(host, { fetch: fetchFn = globalThis.fetch, cache = DEFAULT_CACHE, now = Date.now(), timeoutMs = DOH_TIMEOUT_MS } = {}) {
	const h = String(host || '').toLowerCase().replace(/\.$/, '');
	if (!HOST_RE.test(h)) return false;
	const hit = cache.get(h);
	if (hit && hit.exp > now) return hit.ok;
	let ok = false, ttlMs = NEG_MS;
	try {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(new Error('doh timeout')), timeoutMs);
		let a, aaaa;
		try {
			[a, aaaa] = await Promise.all([lookup(fetchFn, h, 'A', ac.signal), lookup(fetchFn, h, 'AAAA', ac.signal).catch(() => ({ addrs: [], ttl: Infinity }))]);
		} finally {
			clearTimeout(timer);
		}
		const all = a.addrs.concat(aaaa.addrs);
		ok = all.length > 0 && all.every(isPublicAddress);
		const ttl = Math.min(a.ttl, aaaa.ttl);
		if (ok) ttlMs = Math.min(TTL_MAX_MS, Number.isFinite(ttl) ? Math.max(1, ttl) * 1000 : TTL_MAX_MS);
	} catch {
		ok = false;
	}
	if (cache.size > 512) cache.clear();
	cache.set(h, { ok, exp: now + ttlMs });
	return ok;
}
const DEFAULT_CACHE = new Map();
