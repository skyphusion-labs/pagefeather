#!/usr/bin/env python3
"""Where the b-dosql heap goes, by owner, in three states (hb1202, #1591). THROWAWAY site only: it evicts the site's
object before each measured request (so the runtime is fresh) and, for the batch, creates 5 products per run.

    B=https://<throwaway> THROWAWAY=<its exact host> SPIKE_TOKEN=... ADMIN_PASSWORD=... [ADMIN_USER=admin] \\
      [TURNSTILE_TEST_TOKEN=XXXX.DUMMY.TOKEN.XXXX] [STATES=boot-rest,boot,dashboard,batch5] [NPRODS=5] [EVICT_WAIT=1] [PRE_GET=<path>] [NO_TRACE=1] python3 tests/wfp/heap-owners.py run <label> [N] > <label>.jsonl
    python3 tests/wfp/heap-owners.py table <label>.jsonl

The instrument is runtime/heap-reading.mjs (read the proof first: tests/heap-reading-proof.test.mjs). Per state it
sends N times: /_evict, the measured request with x-mem-trace: heap (the operator-only trace gains the live heap at each mark and
at the end, and the cost of a live copy of the autoloaded options and the in-process object cache), then /_heap (the heap at rest
after the request, the memory ledger, OPcache and the extensions). Every row carries the build id read from /_build just before
the row. A row is JSON: statuses, headers and the trace only, never a body or a cookie.
States: boot-rest (a booted runtime, no request: /_heap?boot=1), boot (the first front page request on a fresh runtime),
dashboard (the WooCommerce home dashboard on a fresh runtime, then again on the same runtime; the store must have the onboarding skipped, or the page answers a 302 to the setup wizard), batch5 (a 5 product
wc/v3/products/batch on a fresh runtime, then again on the same runtime)."""
import json, os, re, statistics, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../runtime/tests"))

MIB = 1048576


def target_ok(b, throwaway):
    host = re.sub(r"^https?://", "", b or "").split("/")[0]
    return bool(throwaway) and host == throwaway and not any(w in host for w in ("wispress", "ggc", "woocap", "zarapo"))


def jbody(r):
    try:
        return json.loads(r.get("body") or b"null")
    except ValueError:
        return None


def build_id(o, req):
    r = req(o, "/_build")
    j = jbody(r) or {}
    return j.get("build")


def trace_of(r):
    h = r.get("h") or {}
    raw = h.get("x-mem-trace") if h else None
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return {"parse_error": True, "len": len(raw or "")}


def hget(r, k):
    h = r.get("h") or {}
    return h.get(k) if h else None


def row(label, state, step, i, bid, r, trace, after, extra=None):
    out = {"run": label, "state": state, "step": step, "i": i, "t": round(time.time(), 3), "build": bid, "code": r.get("code"), "s": r.get("s"),
           "wasm": hget(r, "x-wasm-mib"), "loc": (hget(r, "location") or "")[:60], "boot": hget(r, "x-boot"), "reset": hget(r, "x-isolate-reset"), "platformError": hget(r, "x-platform-error"), "writeLoss": hget(r, "x-write-loss"),
           "trace": trace, "after": after}
    if extra:
        out.update(extra)
    return out


def measured(o, req, label, state, step, i, method, path, data, headers, evict):
    if evict:
        req(o, "/_evict", b"", {"x-pf-evict-drop": "1"}, "POST")
        # time for the retired runtime to be collected before the measured request; at least 1 s, the drain before the abort (#3294)
        time.sleep(max(1.0, float(os.environ.get("EVICT_WAIT") or 0)))
        if os.environ.get("PRE_GET"): req(o, os.environ["PRE_GET"])  # a cold isolate first served a read, then the measured request
    bid = build_id(o, req)
    h = {"x-mem-trace": "heap", "x-perf-id": "%s.%s.%s.%d.%d" % (label, state, step, i, int(time.time()))}
    if os.environ.get("NO_TRACE"): h.pop("x-mem-trace", None)  # is the heap trace itself part of the failure?
    h.update(headers or {})
    h.update(json.loads(os.environ.get("EXTRA_HEADERS") or "{}"))  # an A/B arm, e.g. {"x-ast-cache-off": "1"}; the arm name (ARM) is recorded on the row
    r = req(o, path + ("&" if "?" in path else "?") + "nocache=%s-%d" % (label, int(time.time() * 1000)) if method == "GET" else path, data, h, method)
    after = jbody(req(o, "/_heap"))
    print(json.dumps(row(label, state, step, i, bid, r, trace_of(r), after, {"arm": os.environ.get("ARM")})), flush=True)
    return r


def run(label, n):
    import break_lib
    from break_lib import opener, req
    if not target_ok(break_lib.B, os.environ.get("THROWAWAY")):
        sys.exit("heap-owners: B is not the THROWAWAY host; refusing (set THROWAWAY to the throwaway site's exact host)")
    o = opener()
    states = set((os.environ.get("STATES") or "boot-rest,boot,dashboard,batch5").split(","))
    # the boot-rest state: a runtime booted, no request served
    for i in range(n if "boot-rest" in states else 0):
        req(o, "/_evict", b"", {"x-pf-evict-drop": "1"}, "POST")
        time.sleep(1.0)  # #3294: the drain before the abort; /_heap before it would read the OLD runtime
        bid = build_id(o, req)
        a = jbody(req(o, "/_heap?boot=1"))
        print(json.dumps(row(label, "boot-rest", "rest", i, bid, {"code": 200}, None, a)), flush=True)
    for i in range(n if "boot" in states else 0):
        measured(o, req, label, "boot", "first-front-page", i, "GET", "/", None, None, True)
    req(o, "/wp-login.php")
    form = {"log": os.environ.get("ADMIN_USER", "admin"), "pwd": os.environ["ADMIN_PASSWORD"], "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"}
    if os.environ.get("TURNSTILE_TEST_TOKEN"):
        form["cf-turnstile-response"] = os.environ["TURNSTILE_TEST_TOKEN"]
    r = req(o, "/wp-login.php", form)
    assert r["code"] == 302, "login answered %s" % r["code"]
    nonce = (req(o, "/wp-admin/admin-ajax.php?action=rest-nonce").get("body") or b"").decode().strip()
    assert re.fullmatch(r"[a-f0-9]{10}", nonce), "no REST nonce"
    for i in range(n if "dashboard" in states else 0):
        measured(o, req, label, "dashboard", "fresh-runtime", i, "GET", "/wp-admin/admin.php?page=wc-admin", None, None, True)
        measured(o, req, label, "dashboard", "same-runtime-2nd", i, "GET", "/wp-admin/admin.php?page=wc-admin", None, None, False)
    for i in range(n if "batch5" in states else 0):
        for step, ev in (("fresh-runtime", True), ("same-runtime-2nd", False)):
            prods = [{"name": "hb1202 heap %s %d %d" % (label, i, k), "type": "simple", "regular_price": "%d.00" % (10 + k), "status": "publish"} for k in range(int(os.environ.get("NPRODS") or 5))]
            measured(o, req, label, "batch5", step, i, "POST", "/?rest_route=/wc/v3/products/batch", json.dumps({"create": prods}).encode(),
                     {"X-WP-Nonce": nonce, "Content-Type": "application/json"}, ev)


def table(paths):
    rows = [json.loads(l) for p in paths for l in open(p) if l.strip()]
    med = lambda xs: round(statistics.median(xs), 2) if xs else None
    print("build ids:", sorted({r["build"] for r in rows}))
    for st in ("boot-rest", "boot", "dashboard", "batch5"):
        for step in sorted({r["step"] for r in rows if r["state"] == st}):
            rs = [r for r in rows if r["state"] == st and r["step"] == step]
            print(st, step, "rows", len(rs), "codes", sorted({str(r["code"]) for r in rs}), "wasm", [r["wasm"] for r in rs])


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "run":
        run(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 3)
    elif len(sys.argv) >= 3 and sys.argv[1] == "table":
        table(sys.argv[2:])
    else:
        sys.exit(__doc__)
