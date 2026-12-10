#!/usr/bin/env python3
# Object cache coherence: an admin change must show on the next uncached page,
# whichever PHP worker answers. For a persistent object cache (C1 with
# OBJECT_CACHE=apcu), and harmless without one.
# Usage: B=https://<site> ADMIN_PASSWORD=... python3 tests/cache_check.py
# Each check prints PASS or FAIL. Exits 1 on any FAIL. It writes a product and
# changes the site tagline (then sets the tagline back).
#
# Approach A (ab1210, #2153): a second part, cache_check_a.py, runs after these checks with SPIKE_TOKEN set. It reads isolates
# (x-perf-worker) and persistent cache hits (x-oc-stats), and holds assertions A1 to A11 of TM-AB1210-ERNST (#2155). The checks
# below look for x-c1-pid, which only C1 sends, so on approach A they pass with one isolate and with an inert cache; they are
# kept for C1 and for the WooCommerce price, stock and delete checks. CACHE_CHECK_ONLY_A=1 runs the A part alone.
# A check that cannot run prints SKIP and why. A SKIP of a deciding check (A1 to A4, or everything with no SPIKE_TOKEN) is a FAILURE
# unless it is waived by name (CACHE_EXPECT=off for A1). STRICT_SKIPS=1 also fails on any SKIP outside the fixed, listed ones.
#
# Each read is repeated READS times (default 8) so that every PHP worker answers
# at least once in practice. A check passes only if EVERY read shows the new
# value and none shows the old one. The "before" reads prove that the page shows
# the value at all, so a later pass is not a page that never had it.
import json, os, sys, time, urllib.parse
sys.path.insert(0, os.path.dirname(__file__))
from break_lib import opener, req, short, login, rest

READS = int(os.environ.get("READS", "8"))
results = []
skips = []


def check(name, ok, extra=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  {extra}" if extra else ""))


def skip(name, why, fixed=False, fatal=False):
    # fixed: a SKIP the part always makes and names (no client path); STRICT_SKIPS=1 means "no SKIP outside the fixed ones".
    # fatal: a check that decides the run (A1 to A4, or the whole part with no SPIKE_TOKEN) could not run: that is a failure, never a pass.
    skips.append((name, fixed))
    if fatal:
        results.append(False)
    print(f"SKIP {name}  {why}" + ("  (counts as a failure: this check could not run)" if fatal else ""))


def reads(path):
    g = opener()
    out = []
    for i in range(READS):
        sep = "&" if "?" in path else "?"
        r = req(g, f"{path}{sep}nocache={time.time_ns()}{i}")
        out.append(r)
    return out


# C1 sends x-c1-pid (the PHP worker). Where a site sends it, a pass needs reads
# from at least 2 workers, or the check proved nothing about a shared cache.
def pids(rs):
    return sorted({r["h"].get("x-c1-pid") for r in rs if r["h"] and r["h"].get("x-c1-pid")})


def all_have(rs, new, old=None):
    codes = [r["code"] for r in rs]
    hit_new = sum(1 for r in rs if r["code"] == 200 and new in r["body"])
    hit_old = sum(1 for r in rs if old is not None and old in r["body"])
    p = pids(rs)
    workers_ok = len(p) >= 2 or not any(r["h"] and r["h"].get("x-c1-pid") for r in rs)
    return hit_new == len(rs) and hit_old == 0 and workers_ok, f"new {hit_new}/{len(rs)} old {hit_old} codes {sorted(set(map(str, codes)))} workers {len(p)}"


def legacy():
    o = login()
    T = int(time.time())
    name = f"Cache Mug {T}"
    r = rest(o, "/wc/v3/products", {"name": name, "type": "simple", "regular_price": "10.00", "status": "publish", "manage_stock": True, "stock_quantity": 7})
    pid = json.loads(r["body"]).get("id") if r["code"] == 201 else None
    check("admin: create a product (10.00, stock 7)", pid, str(short(r)))
    if not pid:
        return
    # The product's own permalink: /?p=<id> answers 301 to it (canonical redirect).
    link = urllib.parse.urlparse(json.loads(r["body"]).get("permalink", ""))
    page = link.path + ("?" + link.query if link.query else "")
    api = "/?rest_route=/wc/store/v1/products/%d" % pid

    ok, d = all_have(reads(page), b"10.00")
    check("before: every read of the product page shows 10.00", ok, d)

    r = rest(o, f"/wc/v3/products/{pid}", {"regular_price": "13.75"}, method="PUT")
    check("admin: price to 13.75", r["code"] == 200, str(short(r)))
    ok, d = all_have(reads(page), b"13.75", b"10.00")
    check("after: every read shows 13.75, none 10.00", ok, d)

    ok, d = all_have(reads(api), b'"is_in_stock":true')
    check("before: Store API says in stock on every read", ok, d)
    r = rest(o, f"/wc/v3/products/{pid}", {"stock_quantity": 0}, method="PUT")
    check("admin: stock to 0", r["code"] == 200, str(short(r)))
    ok, d = all_have(reads(api), b'"is_in_stock":false', b'"is_in_stock":true')
    check("after: Store API says out of stock on every read", ok, d)

    # An option (alloptions is the most cached object of all): the site tagline.
    r = rest(o, "/wp/v2/settings", method="GET")
    old_tag = json.loads(r["body"]).get("description", "") if r["code"] == 200 else None
    check("admin: read the tagline", old_tag is not None, str(short(r)))
    new_tag = f"Tagline {T}"
    r = rest(o, "/wp/v2/settings", {"description": new_tag}, method="POST")
    check("admin: tagline changed", r["code"] == 200, str(short(r)))
    ok, d = all_have(reads("/?feed=rss2"), new_tag.encode())
    check("after: every read of the feed shows the new tagline", ok, d)
    r = rest(o, "/wp/v2/settings", {"description": old_tag or ""}, method="POST")
    check("admin: tagline set back", r["code"] == 200, str(short(r)))

    r = rest(o, f"/wc/v3/products/{pid}?force=true", method="DELETE")
    check("admin: delete the product", r["code"] == 200, str(short(r)))
    rs = reads(api)
    check("after: Store API answers 404 for the deleted product on every read", all(x["code"] == 404 for x in rs), str(sorted(set(str(x["code"]) for x in rs))))



if os.environ.get("CACHE_CHECK_ONLY_A") != "1":
    legacy()
import cache_check_a
cache_check_a.run(check, skip)
strict = os.environ.get("STRICT_SKIPS") == "1" and any(not fixed for _n, fixed in skips)
print(f"{sum(results)} of {len(results)} passed, {len(skips)} skipped" + (" (STRICT_SKIPS: a skip outside the fixed list fails)" if strict else ""))
# a run in which nothing was asserted is not green
sys.exit(0 if results and all(results) and not strict else 1)
