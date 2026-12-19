// pf-box-log: the conformance box log ingest Worker (pagefeather #3322, epic #3327, ernst TM-BS1219 N1 to N7).
// One route: POST /v1/lines/<stem>. A box sends its own fixed-form log lines; each good line becomes ONE console.log event,
// which Workers Logs keeps for 7 days at most. Nothing else is logged, ever: not a header, not the bearer, not a body, not an error.
// The constants below are the same as tests/conformance/boxlog/contract.py; tests/static.test.mjs fails when they differ.
// @ts-check

const STEM_RE = /^cq[a-z0-9]{4}[pw]-b[0-9]{2}$/;   // kinds.STEM_RE
const PATH_PREFIX = "/v1/lines/";
const BEARER_RE = /^Bearer ([0-9a-f]{64})$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const RUN_RE = /^run[0-9a-f]{12}$/;                 // record.RUN_ID_RE
const MAX_LINES = 50;
const MAX_LINE = 240;
const MAX_BODY = 16384;
const SEQ_MAX = 999999;
const RUN_CLAUSE = 32;
const RUN_OF_TOKEN = new RegExp("[A-Za-z0-9_-]{" + RUN_CLAUSE + ",}");

/** The N6 line rule: 1 to 240 bytes of 0x20 to 0x7e, no `@`, `#`, backtick or `::`, no run of 32 or more [A-Za-z0-9_-]. @param {unknown} s */
export function lineOk(s) {
  if (typeof s !== "string" || s.length < 1 || s.length > MAX_LINE) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  if (/[@#`]/.test(s) || s.includes("::")) return false;
  return !RUN_OF_TOKEN.test(s);
}

/** @param {number} status @param {string} text */
function answer(status, text) {
  return new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
const NOT_FOUND = () => answer(404, "not found\n");
const UNAUTH = () => answer(401, "unauthorized\n");   // one body for a missing, wrong, unknown or revoked bearer: no oracle

/** Constant-time equality of two equal-length strings. @param {string} a @param {string} b */
function equalConst(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** @param {string} text */
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Read the body with a hard cap, counting bytes as they arrive (Content-Length is not trusted). Null when over the cap. @param {Request} request */
async function readCapped(request) {
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** The registry record {h, run} exactly, or null. @param {string | null} raw */
function parseRecord(raw) {
  if (raw === null) return null;
  let o;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (o === null || typeof o !== "object" || Array.isArray(o)) return null;
  const keys = Object.keys(o).sort();
  if (keys.length !== 2 || keys[0] !== "h" || keys[1] !== "run") return null;
  if (typeof o.h !== "string" || !HEX64_RE.test(o.h) || typeof o.run !== "string" || !RUN_RE.test(o.run)) return null;
  return { h: o.h, run: o.run };
}

/** The batch {seq0, lines} exactly, with every line good, or null. @param {Uint8Array} bytes */
function parseBatch(bytes) {
  let o;
  try {
    o = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  if (o === null || typeof o !== "object" || Array.isArray(o)) return null;
  const keys = Object.keys(o).sort();
  if (keys.length !== 2 || keys[0] !== "lines" || keys[1] !== "seq0") return null;
  const { seq0, lines } = o;
  if (!Number.isInteger(seq0) || seq0 < 0 || seq0 > SEQ_MAX) return null;
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_LINES) return null;
  if (seq0 + lines.length - 1 > SEQ_MAX) return null;   // the reader takes seq 0..SEQ_MAX only (N11)
  for (const l of lines) if (!lineOk(l)) return null;
  return { seq0: /** @type {number} */ (seq0), lines: /** @type {string[]} */ (lines) };
}

export default {
  /** @param {Request} request @param {Env} env */
  async fetch(request, env) {
    try {
      // (1) method and path
      if (request.method !== "POST") return NOT_FOUND();
      const path = new URL(request.url).pathname;
      if (!path.startsWith(PATH_PREFIX)) return NOT_FOUND();
      const stem = path.slice(PATH_PREFIX.length);
      if (!STEM_RE.test(stem)) return NOT_FOUND();
      // (2) bearer shape
      const m = BEARER_RE.exec(request.headers.get("authorization") ?? "");
      if (!m) return UNAUTH();
      // (3) the registry: one read, constant-time compare of sha256(bearer) to h
      const rec = parseRecord(await env.BOXLOG_LIVE.get("box:" + stem, "text"));
      const got = await sha256Hex(m[1]);
      if (rec === null || !equalConst(got, rec.h)) return UNAUTH();
      // (4) rate, by stem, only for a caller that holds the bearer: a stranger who knows a stem cannot spend its budget (TM-BS1219 N5, modified)
      const rate = await env.BOXLOG_RATE.limit({ key: stem });
      if (!rate.success) return answer(429, "too many requests\n");
      // (5) body, hard cap
      const bytes = await readCapped(request);
      if (bytes === null) return answer(413, "too large\n");
      // (6) and (7) the batch and every line
      const batch = parseBatch(bytes);
      if (batch === null) return answer(400, "bad request\n");
      // (8) one event per line, then 204
      for (let i = 0; i < batch.lines.length; i++) {
        console.log({ k: "boxline", stem, run: rec.run, seq: batch.seq0 + i, line: batch.lines[i] });
      }
      return new Response(null, { status: 204 });
    } catch {
      return answer(500, "error\n");   // fixed text; the error itself is never logged
    }
  },
};
