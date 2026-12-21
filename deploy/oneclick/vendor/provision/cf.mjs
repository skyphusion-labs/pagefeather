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
// Check token shape before any request. Fetch trims trailing space, tab, CR and LF.
// The Bearer prefix puts any leading token whitespace inside the header value.
// An embedded CR, LF or NUL can make fetch quote the Authorization value in an error.
// Used by cfFetch and the onboard preflight.
const isEdgeWs = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
const trimTrailingWs = (t) => { let end = t.length; while (end > 0 && isEdgeWs(t[end - 1])) end--; return t.slice(0, end); };
export const cfTokenShapeOk = (t) => typeof t === 'string' && /^[\x21-\x7e]+$/.test(trimTrailingWs(t));
// The one message for a missing Cloudflare credential. The permissions are the ones the commands call (docs/guide/start-here.md):
// site add needs the first three; site remove --delete-data reads the Workers and Pages lists, so it also needs Pages Read.
export const NO_CREDENTIAL = 'no Cloudflare credential. Run pagefeather auth cloudflare login, or set CLOUDFLARE_API_TOKEN to a token for this account '
  + '(Account permissions: Workers Scripts Edit, Workers R2 Storage Edit, Workers KV Storage Edit; site remove --delete-data also needs Pages Read). '
  + 'Set CLOUDFLARE_ACCOUNT_ID too when the token sees more than one account. Create a token at https://developers.cloudflare.com/fundamentals/api/get-started/create-token/. Nothing was run.';
export const BAD_TOKEN_SHAPE = 'the Cloudflare API token is malformed (it must be printable ASCII, with no leading or embedded whitespace); check the value and set it again';

// A short, safe label for an error: a system code (ECONNRESET), else the HTTP status, else a fixed word. It never
// reads the message, so it cannot carry a header or a token.
export function safeErrCode(e) {
  const c = e && (e.netCode || e.code || (e.cause && e.cause.code));
  if (typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(c)) return c;
  if (e && Number.isInteger(e.status)) return `HTTP ${e.status}`;
  return 'error';
}

// The Cloudflare API retry rule (#2078), the Node twin of deploy/lib/cf-api.sh (cf_curl) and deploy/lib/cf_retry.py.
// All three pass the same cases (deploy/lib/cf-retry-vectors.json); the rule is written out in cf-api.sh. In short:
// bounded tries (4) with backoff (2 s, doubled) on HTTP 5xx, Cloudflare code 10002 in any answer, 429 (Retry-After,
// capped at 60 s), a dropped connection, a timeout and no connection; never on another 4xx. A POST or PATCH is
// retried only when the caller marks it idempotent, except on 429 and no connection (Cloudflare did not act on those).
// Each retry logs the method, the path (account id masked, no query string), the code and the try; never the token.
// When the tries run out, the last answer (or the last error) goes to the caller unchanged.
export const CF_RETRY = Object.freeze({ tries: 4, baseMs: 2000, afterMaxMs: 60000 });
const CF_IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const CF_10002 = /"code"\s*:\s*10002(?![0-9])/;
const NET_CONNECT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const NET_TIMEOUT = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'TimeoutError', 'AbortError']);

// connect (never sent), timeout or drop. Any other thrown error from fetch is a drop: it is retried only when idempotent.
export function cfErrorKind(e) {
  const c = e && (e.netCode || e.code || (e.cause && e.cause.code) || e.name);
  if (NET_CONNECT.has(c)) return 'connect';
  if (NET_TIMEOUT.has(c)) return 'timeout';
  return 'drop';
}

// The path a retry line prints.
export function cfApiPath(url) {
  let u = String(url).replace(/^[a-z]+:\/\/[^/]*/i, '');
  u = u.split('?')[0];
  if (u.startsWith('/client/v4')) u = u.slice('/client/v4'.length);
  return (u || '/').replace(/\/accounts\/[^/]+/, '/accounts/<acct>');
}

// CF_RETRY_TRIES, CF_RETRY_BASE_S and CF_RETRY_AFTER_MAX_S, as the shell and Python twins read them; in node only (a
// Worker has no process.env, and an opts value wins).
const envNum = (name, scale) => {
  const v = typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
  return v !== undefined && /^[0-9]{1,6}$/.test(v) ? Number(v) * scale : undefined;
};
const NULL_BODY = new Set([101, 204, 205, 304]);
const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', abort);
    resolve();
  }, ms);
  function abort() {
    clearTimeout(timer);
    reject(signal.reason);
  }
  signal?.addEventListener('abort', abort, { once: true });
});
const defaultLog = (m) => console.error(m);

// Manual redirects can be opaque (status 0). Never read or retry a redirect body.
const isRedirect = status => status === 0 || (status >= 300 && status < 400);

// cfRetryFetch(url, init, opts): a drop-in for fetch(url, init) on a Cloudflare API URL. It reads the body to look for
// 10002 and returns a new Response with the same status, headers and body text. opts: fetchImpl, idempotent, sleep,
// log, tries, baseMs, afterMaxMs. Set raw on calls whose successful body is binary.
export async function cfRetryFetch(url, init = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const log = opts.log || defaultLog;
  const tries = Math.min(Math.max(opts.tries ?? envNum('CF_RETRY_TRIES', 1) ?? CF_RETRY.tries, 1), 10);
  const baseMs = opts.baseMs ?? envNum('CF_RETRY_BASE_S', 1000) ?? CF_RETRY.baseMs;
  const afterMaxMs = opts.afterMaxMs ?? envNum('CF_RETRY_AFTER_MAX_S', 1000) ?? CF_RETRY.afterMaxMs;
  const method = String(init.method || 'GET').toUpperCase();
  const idem = Boolean(opts.idempotent) || CF_IDEMPOTENT.has(method);
  const path = cfApiPath(url);
  const signal = init.signal ?? (url instanceof Request ? url.signal : undefined);
  for (let t = 1; ; t++) {
    if (signal?.aborted) throw signal.reason;
    let res = null, text = '', err = null;
    try {
      res = await fetchImpl(url, init);
      if (isRedirect(res.status) || (opts.raw && res.ok)) return res;
      text = await res.text();
    } catch (e) { err = e; }
    if (signal?.aborted) throw signal.reason;
    let why = null, anytime = false;
    if (err) {
      const kind = cfErrorKind(err);
      why = { connect: 'no connection', timeout: 'a timeout', drop: 'a dropped connection' }[kind] + ` (${safeErrCode(err)})`;
      anytime = kind === 'connect';
    } else if (res.status === 429) {
      why = 'HTTP 429'; anytime = true;
    } else if (CF_10002.test(text)) {
      why = `HTTP ${res.status} (Cloudflare code 10002)`;
    } else if (res.status >= 500 && res.status <= 599) {
      why = `HTTP ${res.status}`;
    }
    let giveUp = false;
    if (why && !anytime && !idem) {
      log(`cf api: ${method} ${path} answered ${why} on try ${t}; not retried (${method} is not idempotent here)`);
      giveUp = true;
    } else if (why && t >= tries) {
      log(`cf api: ${method} ${path} answered ${why} on try ${t} of ${tries}; no tries left`);
      giveUp = true;
    }
    if (!why || giveUp) {
      if (err) throw err;
      return new Response(NULL_BODY.has(res.status) ? null : text, { status: res.status, statusText: res.statusText || '', headers: res.headers });
    }
    let waitMs = baseMs * 2 ** (t - 1);
    if (res && res.status === 429) {
      const ra = String((res.headers && res.headers.get && res.headers.get('retry-after')) || '').trim();
      if (/^[0-9]+$/.test(ra)) waitMs = Math.min(Number(ra) * 1000, afterMaxMs);
    }
    log(`cf api: ${method} ${path} answered ${why} on try ${t} of ${tries}; retrying in ${waitMs / 1000} s`);
    if (opts.sleep) await opts.sleep(waitMs);
    else await defaultSleep(waitMs, signal);
  }
}

export async function cfFetch(token, method, path, { body, headers, fetchImpl = fetch, idempotent = false, sleep, log } = {}) {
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
  try { r = await cfRetryFetch(`${CF_API}${path}`, { method, headers: h, body: payload, redirect: 'manual' }, { fetchImpl, idempotent, sleep, log }); }
  catch (e) {
    // A fetch error can quote the request headers (the token): keep only a safe code, never the message.
    const code = safeErrCode(e);
    const err = new Error(`Cloudflare request failed (${code})`);
    err.netCode = code;
    throw err;
  }
  if (isRedirect(r.status)) {
    if (r.body) await r.body.cancel().catch(() => {});
    throw new Error('Cloudflare API answered a redirect (refused)');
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
