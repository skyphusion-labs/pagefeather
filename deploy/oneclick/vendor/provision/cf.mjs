// Provisioning core, Cloudflare API layer (#154). Pure fetch + Web Crypto, so
// the SAME module runs inside a Worker and in node (the CLI). No dependencies,
// no build step. Every caller passes a ctx { acct, token, fetchImpl? }.

export const CF_API = 'https://api.cloudflare.com/client/v4';

// "Workers R2 Storage Bucket Item" permission groups, read and write. These are
// the ids applied in deploy/terraform/c1.tf and deploy/wfp/terraform/site/main.tf
// for the Litestream token; a per-store token uses exactly these two, scoped to
// one bucket. If a mint ever rejects an id, read GET /accounts/{acct}/tokens/
// permission_groups and re-match the two names.
export const R2_ITEM_READ = '6a018a9f2fc74eb6b293b0c548f38b39';
export const R2_ITEM_WRITE = '2efd5506f9c8494dacb1fa10a3e7d5b6';

// One bucket's resource scope for an account token, and the account R2 S3 endpoint.
export const r2BucketResource = (acct, bucket) => `com.cloudflare.edge.r2.bucket.${acct}_default_${bucket}`;
export const r2Endpoint = (acct) => `https://${acct}.r2.cloudflarestorage.com`;

// SHA-256 hex of the EXACT string, with NO trailing newline. This is the #154
// fresh-store finding baked in: an R2 S3 secret derived as SHA-256(value + "\n")
// 403s on the container's first Litestream op, and set -e kills the container
// on boot before it writes anything. TextEncoder encodes s verbatim; this
// function never appends a newline, so a caller cannot reintroduce the bug.
export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Base64 of the raw bytes. btoa of a binary string, in chunks, so a pack of about 1 MiB does not
// blow the argument limit. The same encoding Buffer#toString('base64') produces.
export function bytesToBase64(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  const n = 0x8000;
  for (let i = 0; i < u.length; i += n) s += String.fromCharCode(...u.subarray(i, i + n));
  return btoa(s);
}

// The static-asset content hash. The direct-upload example hashes base64(file bytes) plus the
// file extension, then keeps the first 32 hex characters of SHA-256.
// https://developers.cloudflare.com/workers/static-assets/direct-upload/ (read 2026-11-20).
export async function assetContentHash(bytes, name) {
  const base = String(name).split('/').pop();
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
  const hex = await sha256Hex(bytesToBase64(bytes) + ext);
  return hex.slice(0, 32);
}

// One Cloudflare API call. Returns { status, ok, result, errors, json, raw }.
// fetchImpl is injected so tests stub it; it defaults to the global fetch, which
// exists in a Worker and in node 22+. A string body is sent verbatim (the caller
// pre-encoded it, e.g. a KV value); a FormData body is sent as-is (multipart
// script upload); any other object body is JSON-encoded.
// The token shape, checked BEFORE any request: printable ASCII with no space, after the edge white space that
// fetch trims. A line feed, carriage return or NUL inside the value makes fetch throw an error that QUOTES the
// whole Authorization value, so the value must never reach fetch. Used by cfFetch and by the onboard preflight.
// The trim is an index scan over the same four characters (space, tab, CR, LF), so the accepted set is the one the regex trim had.
// (String.prototype.trim would also strip form feed, NBSP and other Unicode space, and accept a token it refused before.) A
// regex alternation of two `[ws]+` anchors is polynomial on a long run of tabs (CodeQL js/polynomial-redos); this is linear.
const isEdgeWs = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
const trimEdgeWs = (t) => { let a = 0, b = t.length; while (a < b && isEdgeWs(t[a])) a++; while (b > a && isEdgeWs(t[b - 1])) b--; return t.slice(a, b); };
export const cfTokenShapeOk = (t) => typeof t === 'string' && /^[\x21-\x7e]+$/.test(trimEdgeWs(t));
export const BAD_TOKEN_SHAPE = 'the Cloudflare API token is malformed (it must be printable ASCII, with no space or line break inside); check the value and set it again';

// A short, safe label for an error: a system code (ECONNRESET), else the HTTP status, else a fixed word. It never
// reads the message, so it cannot carry a header or a token.
export function safeErrCode(e) {
  const c = e && (e.netCode || e.code || (e.cause && e.cause.code));
  if (typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(c)) return c;
  if (e && Number.isInteger(e.status)) return `HTTP ${e.status}`;
  return 'error';
}

export async function cfFetch(token, method, path, { body, headers, fetchImpl = fetch } = {}) {
  if (!cfTokenShapeOk(token)) throw new Error(BAD_TOKEN_SHAPE);
  const h = { authorization: `Bearer ${token}`, ...(headers || {}) };
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let payload;
  if (isForm) {
    payload = body;
  } else if (typeof body === 'string') {
    payload = body;
  } else if (body !== undefined) {
    if (!h['content-type']) h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let r;
  try { r = await fetchImpl(`${CF_API}${path}`, { method, headers: h, body: payload }); }
  catch (e) {
    // A fetch error can quote the request headers (the token): keep only a safe code, never the message.
    const code = safeErrCode(e);
    const err = new Error(`Cloudflare request failed (${code})`);
    err.netCode = code;
    throw err;
  }
  const raw = await r.text();
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { /* non-JSON response */ }
  return {
    status: r.status,
    ok: r.ok,
    result: json ? json.result : null,
    errors: (json && json.errors) || [],
    json,
    raw,
  };
}

// A uniform error that carries the CF error codes, so a caller can branch on them.
export function opError(op, subject, r) {
  const detail = r.errors && r.errors.length
    ? r.errors.map((e) => `${e.code} ${e.message}`).join('; ')
    : `HTTP ${r.status}`;
  const e = new Error(`${op}(${subject}) failed: ${detail}`);
  e.status = r.status;
  e.errors = r.errors;
  return e;
}
