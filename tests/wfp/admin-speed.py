#!/usr/bin/env python3
"""Admin document speed on a throwaway, per screen, boots included and excluded, warm and cold (hb1202, #1593 item 4).

    B=https://<throwaway> THROWAWAY=<its exact host> SPIKE_TOKEN=... ADMIN_PASSWORD=... [N=36] [SCREENS=dashboard,orders,products] \\
      python3 tests/wfp/admin-speed.py <label> > <label>.jsonl
    python3 tests/wfp/admin-speed.py summary <label>.jsonl

What it measures: the client wall time of the admin DOCUMENT request (the HTML, with the preloaded REST answers of #1587 in
it), logged in, back to back, N per screen. It does NOT load the page's scripts, styles or the REST calls a browser makes after the
document, so it is a lower bound on a browser's load, not a browser measurement. "cold" loads follow a /_evict (a fresh runtime);
"warm" loads follow each other on whatever runtime the site has (a load that met a boot says so: x-boot 1). The summary gives p50 and p95
with boots included and excluded, and the boot count. The build id (/_build) is read before every screen and recorded on every row."""
import json, os, re, statistics, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../runtime/tests"))

PATHS = {"dashboard": "/wp-admin/admin.php?page=wc-admin", "orders": "/wp-admin/admin.php?page=wc-orders", "products": "/wp-admin/edit.php?post_type=product"}


def pct(xs, p):
    xs = sorted(xs)
    if not xs:
        return None
    k = (len(xs) - 1) * p / 100.0
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return round(xs[lo] + (xs[hi] - xs[lo]) * (k - lo), 2)


EVICT_DROP = {"x-pf-evict-drop": "1"}  # #3294: the operator opt-in for a fresh runtime on the same build
# #3294: /_evict answers first and aborts after a drain (at least 250 ms when idle); a page sent before the abort answers 503.
EVICT_SETTLE_S = 1.0


def run(label):
    import break_lib
    from break_lib import opener, req
    host = re.sub(r"^https?://", "", break_lib.B).split("/")[0]
    if not os.environ.get("THROWAWAY") or host != os.environ["THROWAWAY"] or "wispress" in host or "ggc" in host:
        sys.exit("admin-speed: B is not the THROWAWAY host; refusing")
    n = int(os.environ.get("N", "36"))
    o = opener(); req(o, "/wp-login.php")
    r = req(o, "/wp-login.php", {"log": os.environ.get("ADMIN_USER", "admin"), "pwd": os.environ["ADMIN_PASSWORD"], "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"})
    assert r["code"] == 302, "login answered %s" % r["code"]
    for sc in (os.environ.get("SCREENS") or "dashboard,orders,products").split(","):
        # A MySQL tier (approach A, WfP kind a) has no /_build and no /_evict: they fall through to WordPress's 404 page. Then the
        # build id is recorded as null, and only the warm loads run (there is no runtime of the site's own to evict, so a "cold"
        # load would be a warm one under another name). The summary then has no cold rows, and x-boot is never sent (#1738).
        try:
            bid = (json.loads(req(o, "/_build")["body"] or b"{}") or {}).get("build")
        except ValueError:
            bid = None
        # #3294: /_evict keeps the runtime now; x-pf-evict-drop: 1 asks for the old drop, so a "cold" load still boots.
        can_evict = req(o, "/_evict", b"", EVICT_DROP, "POST")["code"] == 200
        if not can_evict:
            print("admin-speed: /_evict does not answer 200 on this site; warm loads only", file=sys.stderr)
        for mode in (("cold", "warm") if can_evict else ("warm",)):
            for i in range(n):
                if mode == "cold":
                    req(o, "/_evict", b"", EVICT_DROP, "POST")
                    time.sleep(EVICT_SETTLE_S)
                r = req(o, PATHS[sc] + "&nocache=%s-%d" % (label, int(time.time() * 1000)) if "?" in PATHS[sc] else PATHS[sc])
                h = r.get("h") or {}
                print(json.dumps({"run": label, "screen": sc, "mode": mode, "i": i, "build": bid, "code": r["code"], "s": r["s"], "boot": h.get("x-boot"),
                                  "wasm": h.get("x-wasm-mib"), "reset": h.get("x-isolate-reset"), "loc": (h.get("location") or "")[:50]}), flush=True)


def summary(paths):
    rows = [json.loads(l) for p in paths for l in open(p) if l.strip()]
    print("builds:", sorted({r["build"] for r in rows}))
    print("| screen | mode | loads | boots | answers not 200 | p50 incl | p95 incl | p50 excl | p95 excl |")
    print("|---|---|---|---|---|---|---|---|---|")
    for sc in sorted({r["screen"] for r in rows}):
        for mode in ("cold", "warm"):
            rs = [r for r in rows if r["screen"] == sc and r["mode"] == mode]
            if not rs:
                continue
            ok = [r for r in rs if r["code"] == 200]
            inc = [r["s"] for r in ok]
            exc = [r["s"] for r in ok if r["boot"] != "1"]
            print("| %s | %s | %d | %d | %d | %s | %s | %s | %s |" % (sc, mode, len(rs), sum(1 for r in rs if r["boot"] == "1"), len(rs) - len(ok), pct(inc, 50), pct(inc, 95), pct(exc, 50), pct(exc, 95)))


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "summary":
        summary(sys.argv[2:])
    elif len(sys.argv) == 2:
        run(sys.argv[1])
    else:
        sys.exit(__doc__)
