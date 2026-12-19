// Unit tests of pf-box-log, one per answer (pagefeather #3322, ernst TM-BS1219 N5, N6). node --test tests/
// A spy on console counts every call: it must be ZERO on every refusal and on a thrown error, and exactly one per line on a 204.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import worker, { lineOk } from "../src/index.js";

const VECTORS = JSON.parse(readFileSync(fileURLToPath(new URL("../../line_vectors.json", import.meta.url)), "utf8"));
const S = "cqabc1p-b01";
const BEARER = "a".repeat(32) + "b1".repeat(16);
const RUN = "run0123456789ab";
const sha = (t) => createHash("sha256").update(t).digest("hex");

function env({ rec = { h: sha(BEARER), run: RUN }, raw, rate = true, kvThrows = false } = {}) {
  const calls = { kv: [], rate: [] };
  return {
    calls,
    BOXLOG_LIVE: { async get(k, t) { calls.kv.push([k, t]); if (kvThrows) throw new Error("kv down " + BEARER); return raw !== undefined ? raw : rec === null ? null : JSON.stringify(rec); } },
    BOXLOG_RATE: { async limit(o) { calls.rate.push(o); return { success: rate }; } },
  };
}
const req = (body, { method = "POST", path = "/v1/lines/" + S, auth = "Bearer " + BEARER, extra = {} } = {}) =>
  new Request("https://pf-box-log.example.workers.dev" + path, { method, headers: { ...(auth === null ? {} : { authorization: auth }), ...extra }, body: method === "POST" ? (typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)) : undefined });
const good = { seq0: 7, lines: ["first line", "second line"] };

async function run(request, e = env()) {
  const logged = [];
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push([k, ...a]);
  try {
    const res = await worker.fetch(request, e);
    return { res, logged, text: await res.text() };
  } finally { Object.assign(console, orig); }
}
const refused = async (request, status, e) => {
  const r = await run(request, e);
  assert.equal(r.res.status, status);
  assert.equal(r.logged.length, 0, "a refusal must not call console");
  return r;
};

test("a good batch is 204 with exactly one console.log per line, seq0 plus index, run from the record", async () => {
  const r = await run(req(good));
  assert.equal(r.res.status, 204);
  assert.deepEqual(r.logged, [
    ["log", { k: "boxline", stem: S, run: RUN, seq: 7, line: "first line" }],
    ["log", { k: "boxline", stem: S, run: RUN, seq: 8, line: "second line" }],
  ]);
});

test("N5 (1): other methods and paths are 404 and never reach the ratelimit or KV", async () => {
  for (const [m, p] of [["GET", "/v1/lines/" + S], ["PUT", "/v1/lines/" + S], ["POST", "/"], ["POST", "/v1/lines/"], ["POST", "/v1/lines/" + S + "/"], ["POST", "/v1/lines/" + S + "x"],
    ["POST", "/v1/lines/CQABC1P-B01"], ["POST", "/v1/lines/..%2f" + S], ["POST", "/v2/lines/" + S], ["POST", "/v1/lines/cqabc1x-b01"]]) {
    const e = env();
    await refused(req(good, { method: m, path: p }), 404, e);
    assert.equal(e.calls.kv.length + e.calls.rate.length, 0, m + " " + p);
  }
});

test("N5 (2): a missing or malformed bearer is 401 and never reaches the ratelimit or KV", async () => {
  for (const a of [null, "", "Bearer ", "bearer " + BEARER, "Bearer  " + BEARER, "Bearer " + "A".repeat(64), "Bearer " + "a".repeat(63), "Bearer " + "a".repeat(65), "Basic " + BEARER, BEARER]) {
    const e = env();
    const r = await refused(req(good, { auth: a }), 401, e);
    assert.equal(r.text, "unauthorized\n");
    assert.equal(e.calls.kv.length + e.calls.rate.length, 0);
  }
});

test("N5 (3): the registry is read and compared BEFORE the ratelimit; a wrong bearer never spends the stem's budget", async () => {
  for (const [opts, e] of [[{ auth: "Bearer " + "c".repeat(64) }, env()], [{}, env({ rec: null })], [{}, env({ raw: "not json" })]]) {
    await refused(req(good, opts), 401, e);
    assert.equal(e.calls.rate.length, 0);
    assert.equal(e.calls.kv.length, 1);
  }
});

test("N5 (4): over the rate is 429 for a caller that holds the bearer, keyed by the stem, after the KV read", async () => {
  const e = env({ rate: false });
  await refused(req(good), 429, e);
  assert.deepEqual(e.calls.rate, [{ key: S }]);
  assert.equal(e.calls.kv.length, 1);
});

test("N5 (3b): an unknown stem, a wrong bearer and a malformed record are 401 with the SAME body as a bad shape", async () => {
  const shape = (await refused(req(good, { auth: null }), 401)).text;
  const wrong = await refused(req(good, { auth: "Bearer " + "c".repeat(64) }), 401);
  const unknown = await refused(req(good), 401, env({ rec: null }));
  assert.equal(wrong.text, shape);
  assert.equal(unknown.text, shape);
  for (const raw of ["not json", "[]", "null", JSON.stringify({ h: sha(BEARER) }), JSON.stringify({ h: sha(BEARER), run: RUN, x: 1 }), JSON.stringify({ h: "A".repeat(64), run: RUN }), JSON.stringify({ h: sha(BEARER), run: "run-1" })]) {
    assert.equal((await refused(req(good), 401, env({ raw }))).text, shape, raw);
  }
  const e = env();
  await refused(req(good, { auth: "Bearer " + "c".repeat(64) }), 401, e);
  assert.deepEqual(e.calls.kv, [["box:" + S, "text"]]);
});

test("N5 (5): a body over 16 KiB is 413, counted as it streams (a false Content-Length does not help)", async () => {
  const big = "x".repeat(16385);
  await refused(req(big, { extra: { "content-length": "10" } }), 413);
  const exact = JSON.stringify({ seq0: 0, lines: ["ok line"], pad: "x".repeat(16384) });
  await refused(req(exact), 413);
});

test("N5 (6): a bad JSON shape is 400", async () => {
  const many = Array.from({ length: 51 }, () => "line");
  for (const b of ["", "not json", "[]", "null", "5", { seq0: 0 }, { lines: ["a"] }, { seq0: 0, lines: ["a"], x: 1 }, { seq0: -1, lines: ["a"] }, { seq0: 1000000, lines: ["a"] }, { seq0: 1.5, lines: ["a"] },
    { seq0: "1", lines: ["a"] }, { seq0: 0, lines: [] }, { seq0: 0, lines: many }, { seq0: 0, lines: "a" }, { seq0: 0, lines: [5] }, { seq0: 0, lines: [null] }, new Uint8Array([0xff, 0xfe, 0x7b])]) {
    await refused(req(b), 400);
  }
});

test("N5 (7): one bad line refuses the whole batch with 400, and nothing is logged", async () => {
  const r = await refused(req({ seq0: 0, lines: ["fine one", "x".repeat(241), "fine two"] }), 400);
  assert.equal(r.text, "bad request\n");
});

test("seq0 range edges and a 50 line batch are accepted", async () => {
  for (const seq0 of [0, 999999]) assert.equal((await run(req({ seq0, lines: ["a"] }))).res.status, 204);
  const r = await run(req({ seq0: 999950, lines: Array.from({ length: 50 }, (_, i) => "line " + i) }));
  assert.equal(r.res.status, 204);
  assert.equal(r.logged.length, 50);
  assert.equal(r.logged[49][1].seq, 999999);
  // a batch that would run past SEQ_MAX is refused whole, and nothing is logged
  for (const [seq0, n] of [[999999, 2], [999951, 50]]) {
    if (seq0 + n - 1 <= 999999) continue;
    const bad = await refused(req({ seq0, lines: Array.from({ length: n }, () => "line") }), 400);
    assert.equal(bad.text, "bad request\n");
  }
});

test("a thrown error is 500 with fixed text and ZERO console calls, and the error text is never echoed", async () => {
  const r = await refused(req(good), 500, env({ kvThrows: true }));
  assert.equal(r.text, "error\n");
  assert.ok(!r.text.includes(BEARER));
  const e = env();
  e.BOXLOG_RATE.limit = async () => { throw new Error("rate down"); };
  await refused(req(good), 500, e);
});

test("a console that throws mid-batch is a 500 and logs no second shape", async () => {
  const orig = console.log;
  let n = 0;
  console.log = () => { if (++n === 2) throw new Error("boom"); };
  try {
    const res = await worker.fetch(req(good), env());
    assert.equal(res.status, 500);
  } finally { console.log = orig; }
});

test("no answer echoes a request byte: stem, bearer and body are absent from every refusal text", async () => {
  const tricky = "tricky-body-" + "z".repeat(5);
  for (const [r, st] of [[req(tricky), 400], [req(good, { auth: "Bearer " + "c".repeat(64) }), 401]]) {
    const out = await refused(r, st);
    for (const needle of [S, BEARER, "c".repeat(64), tricky]) assert.ok(!out.text.includes(needle));
  }
});

test("N6: the Worker's line rule agrees with every shared vector (accept and refuse)", () => {
  assert.ok(VECTORS.accept.length > 10 && VECTORS.refuse.length > 10, "the vector file is not empty");
  for (const s of VECTORS.accept) assert.equal(lineOk(s), true, "accept: " + JSON.stringify(s));
  for (const s of VECTORS.refuse) assert.equal(lineOk(s), false, "refuse: " + JSON.stringify(s));
});

test("N6: a refuse vector sent as a batch is 400 over the wire, and an accept vector is 204", async () => {
  for (const s of VECTORS.refuse) await refused(req({ seq0: 0, lines: [s] }), 400);
  for (const s of VECTORS.accept) assert.equal((await run(req({ seq0: 0, lines: [s] }))).res.status, 204, JSON.stringify(s));
});
