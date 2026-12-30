#!/usr/bin/env python3
# Approach A part of cache_check.py (ab1210, #2153, R18 and assertions A1 to A11 of TM-AB1210-ERNST,
# #2155 comment 7595502813). The older checks in cache_check.py read in sequence and look for x-c1-pid, which only C1
# sends: on approach A one isolate can answer every read and an inert cache passes. These checks use the operator
# headers (SPIKE_TOKEN): x-perf-worker (the isolate) and x-oc-stats (the persistent cache tally per group).
#
# A check that cannot run says SKIP and why; a SKIP is never a PASS. A SKIP of A1 to A4 (or of everything, with no SPIKE_TOKEN) is a FAILURE
# unless waived by name. STRICT_SKIPS=1 fails on a SKIP outside the fixed, listed ones. Reads after a write must come from at least A_ISOLATES
# isolates (floor 2): a green check on one isolate proves nothing about a cache that is shared.
# CACHE_EXPECT=off says the site has no cross-request cache for posts (A1 then SKIPs, not FAILs).
# A8_ALLOW_REMOVE=1 opts in to removing and reinstalling the versions table. Use it only on a throwaway site.
# A11_EXPECT_RED=1 is for a run against a site whose bump is OFF: A3 and A4 must go RED, and then A11 passes.
# An authenticated read sends X-WP-Nonce (a cookie request with no nonce runs as user 0 in WordPress and is refused: bq1211, #2190). The nonce
# goes in the header only, never in a URL, and no line of output holds a nonce, cookie, token or password (X1 of TM-BQ1211-ERNST).
# A read that cannot be judged (refused, an error, no field) is a FAIL for A3, A5 and A6, never a skip and never a pass (X2).
# A12 (skyphusion-labs/pagefeather#2200, O10 of TM-BQ1211-ERNST) is the options case: the site description (the option blogdescription, read and written
# through /wp/v2/settings) is written as an option that is in alloptions, as a single option over 150 KB (WordPress 6.6 and later store a new option that big
# with autoload off), and as a name that is deleted and added again (it moves into and out of notoptions). Each read is compared with the cache-off read
# (x-oc-off) taken after the write, from at least A_ISOLATES isolates. An unreadable read is a FAIL. Only counts are printed: no option value (O8). The test
# site's description is put back at the end and read back; use a throwaway only.
import json, os, re, secrets, signal, sys, threading, time, urllib.parse, concurrent.futures as cf
from collections import Counter
from break_lib import opener, req, login, rest, par

NAMES = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "A12"]
SEEN = Counter()   # every x-oc-stats group counter seen in this section, for the A9 per-request-groups rule
ISOS = set()


def _json(s):
    try:
        return json.loads(s)
    except Exception:
        return None


def iso_of(r):
    # x-perf iso names the pool object that ran PHP (it holds the L1); x-perf-worker iso names the Worker that ran PHP on approach A,
    # or only the FRONT Worker when a pool object ran it, so x-perf comes first.
    h = r.get("h") or {}
    for name in ("x-perf", "x-perf-worker"):
        v = _json(h.get(name) or "")
        if isinstance(v, dict) and v.get("iso"):
            return v["iso"]
    return None


def isos_of(rs):
    return {iso_of(r) for r in rs if iso_of(r)}


def stats_of(r):
    h = r.get("h") or {}
    v = _json(h.get("x-oc-stats") or "")
    return v if isinstance(v, dict) else {}


def track(r):
    i = iso_of(r)
    if i:
        ISOS.add(i)
    for k, n in (stats_of(r).get("groups") or {}).items():
        if isinstance(n, int):
            SEEN[k] += n
    return r


def get(o, path, headers=None):
    sep = "&" if "?" in path else "?"
    h = dict(headers or {})
    nonce = getattr(o, "nonce", None)   # only the logged-in opener has one (login()); the anonymous opener sends none
    if nonce and not any(k.lower() == "x-wp-nonce" for k in h):
        h["X-WP-Nonce"] = nonce   # a header, never the URL: Workers Logs keep URLs (X1)
    return track(req(o, f"{path}{sep}nocache={time.time_ns()}", headers=h))


def burst(o, path, n, headers=None, workers=8):
    return par(lambda _i: get(o, path, headers), range(n), workers)


TALLY = ("get", "hit", "l2hit", "miss", "l2miss", "set", "del")


def tally(rs, group):
    # the per-group counters of x-oc-stats, summed over the answers: .hit is an isolate L1 hit, .l2hit a KV hit (object-cache.mjs)
    g = lambda r: stats_of(r).get("groups") or {}
    return {f: sum(int(g(r).get(f"{group}.{f}", 0)) for r in rs) for f in TALLY}


def tally_txt(group, t):
    return group + " " + " ".join(f"{f} {t[f]}" for f in TALLY)


def body(r):
    return r["body"].decode("utf-8", "replace") if isinstance(r.get("body"), (bytes, bytearray)) else str(r.get("body"))


def run(check, skip):
    expect_red = os.environ.get("A11_EXPECT_RED") == "1"
    mutant = {}
    info = {}   # what an A11 run needs to know about WHY A3 and A4 went red

    def chk(name, ok, extra="", sensitive=False):
        # A "sensitive" check is one a stale cache must turn red. In an A11 run its result is the experiment, not a verdict.
        if expect_red and sensitive:
            mutant[name] = bool(ok)
            print(("RED-EXPECTED-BUT-GREEN " if ok else "RED-EXPECTED ") + name + (f"  {extra}" if extra else ""))
        else:
            check(name, ok, extra)

    if not os.environ.get("SPIKE_TOKEN"):
        for n in NAMES:
            skip(n, "no SPIKE_TOKEN: the isolate id and x-oc-stats are operator-only, so isolates and cache hits cannot be read", fatal=True)
        return
    try:
        N = int(os.environ.get("A_ISOLATES", "3"))
    except ValueError:
        N = 0
    if N < 2:
        check("A isolates: A_ISOLATES must be an integer of at least 2 (one isolate proves nothing about a shared cache)", False, f"A_ISOLATES={os.environ.get('A_ISOLATES')!r}")
        return
    W = int(os.environ.get("A_WRITES", "12"))
    READERS = int(os.environ.get("A_READERS", "6"))
    BURST = max(4 * N, 12)
    T = int(time.time())
    arm = os.environ.get("CACHE_ARM_L2", "")
    print(f"A arm: L2={arm or 'unset'} isolates>={N} writes={W} readers={READERS} burst={BURST}")

    o = login()
    made = []

    def cleanup():
        for kind, i in made:
            try:
                rest(o, f"/{'wc/v3/products' if kind == 'p' else 'wp/v2/posts'}/{i}?force=true", method="DELETE")
            except Exception:
                pass

    try:
        _run(o, made, chk, skip, N, W, READERS, BURST, T, arm, expect_red, mutant, check, info)
    finally:
        cleanup()


def mk_post(o, made, T, tag, status="publish", **kw):
    p = {"title": f"CC{T}{tag}title", "content": f"CC{T}{tag}body-0", "status": status}
    p.update(kw)
    r = rest(o, "/wp/v2/posts", p)
    d = _json(body(r)) or {}
    if r["code"] == 201 and d.get("id"):
        made.append(("w", d["id"]))
    return r, d


def _run(o, made, chk, skip, N, W, READERS, BURST, T, arm, expect_red, mutant, check, info):
    anon = opener()
    # --- setup: one post (content counter) and one product (post meta counter)
    r, d = mk_post(o, made, T, "main")
    pid = d.get("id")
    check("A setup: create a post", bool(pid), str({k: r.get(k) for k in ("code",)}))
    pr = rest(o, "/wc/v3/products", {"name": f"CC{T} mug", "type": "simple", "regular_price": "5.00", "status": "publish",
                                      "meta_data": [{"key": "cc_counter", "value": "0"}]})
    pd = _json(body(pr)) or {}
    qid = pd.get("id") if pr["code"] == 201 else None
    if qid:
        made.append(("p", qid))
    mid = next((m.get("id") for m in (pd.get("meta_data") or []) if m.get("key") == "cc_counter"), None)
    check("A setup: create a product with a post meta counter", bool(qid and mid), str({"code": pr.get("code")}))
    if not (pid and qid and mid):
        return
    post_path = f"/?rest_route=/wp/v2/posts/{pid}"
    prod_path = f"/?rest_route=/wc/v3/products/{qid}"
    body_re = re.compile(rf"CC{T}mainbody-(\d+)")

    def post_value(r):
        m = body_re.search(body(r))
        return int(m.group(1)) if m else None

    def meta_value(r):
        dd = _json(body(r)) or {}
        for m in dd.get("meta_data") or []:
            if m.get("key") == "cc_counter":
                try:
                    return int(m.get("value"))
                except Exception:
                    return None
        return None

    def read_post(opn):
        r = get(opn, post_path)
        return r, post_value(r)

    def read_meta(opn):
        r = get(opn, prod_path)
        return r, meta_value(r)

    # --- warm: many concurrent reads so that several isolates hold the post and the meta
    w1 = burst(anon, post_path, BURST * 2) + burst(o, prod_path, BURST * 2)
    w2 = burst(anon, post_path, BURST * 2) + burst(o, prod_path, BURST * 2)
    isos_old = {iso_of(r) for r in w2 if iso_of(r) and body_re.search(body(r)) and int(body_re.search(body(r)).group(1)) == 0}
    cache_on = os.environ.get("CACHE_EXPECT", "on") != "off"
    tp, tm = tally(w2, "posts"), tally(w2, "post_meta")
    # A1
    if cache_on:
        check("A1 the cache was live: persistent hits (isolate or KV) on posts and post_meta after the warm reads",
              (tp["hit"] + tp["l2hit"]) > 0 and (tm["hit"] + tm["l2hit"]) > 0,
              f"{tally_txt('posts', tp)}; {tally_txt('post_meta', tm)}; over {len(w2)} reads")
    else:
        skip("A1", "CACHE_EXPECT=off: the site is said to have no cross-request cache for posts")  # waived by name: not fatal
    sqlh = [(stats_of(r).get("sql") or {}) for r in w2]
    if any(sqlh):
        check("A1 the SQL cache was live: hits above 0", sum(int(s.get("hit", 0)) for s in sqlh) > 0, f"sql.hit {sum(int(s.get('hit', 0)) for s in sqlh)}")
    else:
        skip("A1 sql cache", "x-oc-stats has no sql section: the SQL cache (#296 step 2) is not built on this site", fixed=True)
    # A2
    seen_any = isos_of(w1 + w2)
    check(f"A2 at least {N} isolates each answered a read of the old value", len(isos_old) >= N,
          f"isolates {len(isos_old)} {sorted(isos_old)[:6]}" + ("" if seen_any else "; no answer carried an isolate id (x-perf iso or x-perf-worker iso): this build does not send it on this path"))

    # --- A3 stale read under concurrent load: counters in post content and in one post meta
    ack = {"post": {}, "meta": {}}
    done = threading.Event()
    reads = []  # (kind, thread, start, observed, iso)
    lock = threading.Lock()

    def reader(tid):
        opn = anon if tid % 2 == 0 else o
        while not done.is_set():
            kind = "post" if tid % 2 == 0 else "meta"
            t0 = time.monotonic()
            r, v = (read_post if kind == "post" else read_meta)(opn)
            with lock:
                reads.append((kind, tid, t0, v, iso_of(r), r.get("code")))

    ths = [threading.Thread(target=reader, args=(i,), daemon=True) for i in range(READERS)]
    for t in ths:
        t.start()
    werr = 0
    for k in range(1, W + 1):
        a = rest(o, f"/wp/v2/posts/{pid}", {"content": f"CC{T}mainbody-{k}"}, method="PUT")
        if a["code"] == 200:
            ack["post"][k] = time.monotonic()
        else:
            werr += 1
        b = rest(o, f"/wc/v3/products/{qid}", {"meta_data": [{"id": mid, "key": "cc_counter", "value": str(k)}]}, method="PUT")
        if b["code"] == 200:
            ack["meta"][k] = time.monotonic()
        else:
            werr += 1
    time.sleep(0.5)
    done.set()
    for t in ths:
        t.join(timeout=30)
    stale = back = unread = 0
    last = {}
    for kind, tid, t0, v, iso, code in sorted(reads, key=lambda x: (x[1], x[2])):
        if v is None:
            unread += 1
            continue
        need = max([k for k, ts in ack[kind].items() if ts <= t0], default=0)
        if v < need:
            stale += 1
        if last.get((kind, tid), -1) > v:
            back += 1
        last[(kind, tid)] = v
    first_ack = min([ts for kind in ack.values() for ts in kind.values()], default=None)
    isos3 = {x[4] for x in reads if x[4] and first_ack is not None and x[2] >= first_ack}   # the reads that started after a write was acknowledged
    info["a3"] = {"stale": stale, "back": back, "werr": werr, "isos": len(isos3), "unread": unread}
    codes3 = dict(Counter(str(x[5]) for x in reads if x[3] is None))
    kinds3 = dict(Counter(x[0] for x in reads if x[3] is None))
    chk("A3 no stale read under concurrent load, and no reader goes backwards, and every read could be judged", werr == 0 and stale == 0 and back == 0 and unread == 0 and len(reads) - unread > 0 and len(isos3) >= N,
        f"writes {W}x2 (errors {werr}) reads {len(reads) - unread} unreadable {unread} (kinds {kinds3 or 'none'}, HTTP {codes3 or 'none'}) stale {stale} backwards {back} isolates after the first ack {len(isos3)} (need {N})", sensitive=True)

    # --- A4 visibility: after the acknowledgement, no surface shows a post that left publish
    month = time.strftime("%Y%m", time.gmtime())
    def surfaces(i, link, tok):
        return {"rest": f"/?rest_route=/wp/v2/posts/{i}", "permalink": link, "feed": "/?feed=rss2", "search": f"/?s={tok}", "archive": f"/?m={month}"}
    a4_leak = []   # content or a title of a post that left publish was shown
    a4_err = []    # anything else that stops the check from proving it (a write error, a surface that never showed the post, too few isolates)
    a4_isos = set()
    a4_n = 0
    for step in ("draft", "private", "password", "trash", "delete"):
        r1, d1 = mk_post(o, made, T, "vis" + step)
        i1 = d1.get("id")
        if not i1:
            a4_err.append(f"{step}: create failed")
            continue
        link = urllib.parse.urlparse(d1.get("link", "")).path
        lq = urllib.parse.urlparse(d1.get("link", "")).query
        link = link + ("?" + lq if lq else "")
        tok = f"CC{T}vis{step}"
        title_m, body_m = f"CC{T}vis{step}title", f"CC{T}vis{step}body-0"
        sf = surfaces(i1, link or f"/?p={i1}", tok)
        for _ in range(2):
            for p in sf.values():
                burst(anon, p, BURST)
        seen_before = {n: any(body_m in body(r) or title_m in body(r) for r in burst(anon, p, 4)) for n, p in sf.items()}
        if step == "draft":
            a = rest(o, f"/wp/v2/posts/{i1}", {"status": "draft"}, method="PUT")
        elif step == "private":
            a = rest(o, f"/wp/v2/posts/{i1}", {"status": "private"}, method="PUT")
        elif step == "password":
            a = rest(o, f"/wp/v2/posts/{i1}", {"password": "cc-pass-" + str(T)}, method="PUT")
        elif step == "trash":
            a = rest(o, f"/wp/v2/posts/{i1}", method="DELETE")
        else:
            a = rest(o, f"/wp/v2/posts/{i1}?force=true", method="DELETE")
            if a["code"] == 200:
                made[:] = [m for m in made if m != ("w", i1)]
        if a["code"] != 200:
            a4_err.append(f"{step}: write answered {a['code']}")
            continue
        for n, p in sf.items():
            rs = burst(anon, p, BURST)
            a4_n += len(rs)
            a4_isos |= isos_of(rs)
            leak_body = sum(1 for r in rs if body_m in body(r))
            leak_title = sum(1 for r in rs if title_m in body(r)) if step != "password" else 0  # WordPress lists a protected post by title
            if not seen_before[n]:
                a4_err.append(f"{step}/{n}: surface never showed the post before the change (proves nothing)")
            if leak_body or leak_title:
                a4_leak.append(f"{step}/{n}: content in {leak_body} and title in {leak_title} of {len(rs)} reads")
    if len(a4_isos) < N:
        a4_err.append(f"the reads after the acknowledgement came from {len(a4_isos)} isolates, need {N}")
    a4_bad = a4_leak + a4_err
    info["a4"] = {"leak": len(a4_leak), "err": len(a4_err)}
    chk("A4 after the write is acknowledged, no surface (REST, permalink, feed, search, archive) shows a post that left publish", not a4_bad,
        f"reads {a4_n}; " + ("; ".join(a4_bad[:6]) if a4_bad else "no leak"), sensitive=True)

    # --- A5 revoke: users stay per request; this keeps it so
    _a5(o, made, check, skip, BURST, T, N)

    # --- A6 no lost update: a stale post object must not be written back
    bad6 = []
    a6_isos = set()
    for i in range(6):
        burst(anon, post_path, BURST)
        burst(o, f"/?rest_route=/wp/v2/posts/{pid}&context=edit", BURST)
        a = rest(o, f"/wp/v2/posts/{pid}", {"title": f"CC{T}title-{i}"}, method="PUT")
        b = rest(o, f"/wp/v2/posts/{pid}", {"excerpt": f"CC{T}excerpt-{i}"}, method="PUT")
        gs = burst(o, f"/?rest_route=/wp/v2/posts/{pid}&context=edit", BURST)   # reads from many isolates, after both writes were acknowledged
        a6_isos |= isos_of(gs)
        gd = [_json(body(g)) or {} for g in gs]
        raw = lambda d, f: d.get(f).get("raw") if isinstance(d.get(f), dict) else None
        ok_r = [g.get("code") == 200 and raw(d, "title") is not None and raw(d, "excerpt") is not None for g, d in zip(gs, gd)]
        unread6 = len(ok_r) - sum(ok_r)   # a read with no raw title or excerpt (refused, an error, no nonce) cannot show a lost update: FAIL (X2)
        t_raw = sorted({str(raw(d, "title")) for d, k in zip(gd, ok_r) if k})
        e_raw = sorted({str(raw(d, "excerpt")) for d, k in zip(gd, ok_r) if k})
        if unread6:
            bad6.append(f"round {i}: {unread6} of {len(gs)} reads unreadable (HTTP {dict(Counter(str(g.get('code')) for g in gs))})")
        if a["code"] != 200 or b["code"] != 200 or (not unread6 and (t_raw != [f"CC{T}title-{i}"] or e_raw != [f"CC{T}excerpt-{i}"])):
            bad6.append(f"round {i}: titles {t_raw} excerpts {e_raw} codes {a['code']} {b['code']}")
    if len(a6_isos) < N:
        bad6.append(f"the reads after the writes came from {len(a6_isos)} isolates, need {N}")
    chk("A6 no lost update: a save of one field keeps the title another request just wrote", not bad6, "6 rounds; " + ("; ".join(bad6[:3]) if bad6 else "kept"), sensitive=True)
    skip("A6 cron object", "the cron object cannot be made to save a post from a client; covered by the bridge-level test of #2153", fixed=True)

    # --- A12 options through the cross-request cache (#2200, O10)
    _a12(o, chk, check, skip, N, W, BURST, T, cache_on, info)

    # --- A7 writes that pass no hook
    skip("A7 direct $wpdb->query", "no client path runs SQL on a live site; the statement classifier is proven by its own table test in the #2153 cache PR", fixed=True)
    skip("A7 /_pf/wp-cli", "the endpoint allowlist (wp-cli-allow.mjs RULES) has no write command and needs an Access JWT; covered by the bridge-level test", fixed=True)
    skip("A7 cron object write", "no client path; covered by the bridge-level test", fixed=True)
    skip("A7 /_sqlimport", "needs a dump load on a throwaway and refuses replace=1 on a kind a site; covered by the bridge-level test", fixed=True)

    # --- A8 the signal goes away
    _a8(o, anon, check, skip, chk, BURST, T, pid, post_path, body_re)

    # --- A9 per-request groups never persist-hit
    forbidden = re.compile(r"^(users|user_meta|usermeta|userlogins|useremail|userslugs|user_|comment|counts|sessions|wc_|woocommerce|orders|cart|product_|posts_lookup|wc_session)")
    bad = {k: n for k, n in SEEN.items() if k.endswith(".hit") and forbidden.match(k) and n > 0}
    check("A9 no persistent cache hit for users, comments, sessions or WooCommerce cart, order, stock and price groups", not bad, f"groups seen {len(SEEN)}; offending {bad or 'none'}")
    skip("A9 cart and stock never from the SQL cache", "the SQL cache (#296 step 2) is not built; the check reads per-table hit counts when x-oc-stats has a sql section", fixed=True)

    # --- A10 arms (TM-AB1210-ERNST: x-oc-off gives the same answers, with zero cache hits)
    off = {"x-oc-off": "1"}
    p_off = burst(anon, post_path, BURST, off) + burst(o, prod_path, BURST, off)
    total_hits = sum(int(n) for r in p_off for k, n in (stats_of(r).get("groups") or {}).items() if k.endswith(".hit"))
    check("A10 x-oc-off reads bypass the cache: zero cache hits", total_hits == 0, f"hits {total_hits}")
    _a10_same(o, anon, chk, check, N, BURST, pid, qid, mid, T, post_path, prod_path, post_value, meta_value)
    if arm in ("on", "off"):
        check(f"A10 arm L2={arm} ran (run again with the other value)", True)
    else:
        skip("A10 L2 arm", "CACHE_ARM_L2 is not set: run twice, once per deploy with OBJECT_CACHE_L2 off and on, with CACHE_ARM_L2=off|on")

    # --- A11 it can fail
    if expect_red:
        # RED must come from a STALE READ, not from an error: A3 has a stale or backwards read, no write error and enough isolates;
        # A4 has a leak (content or a title shown) and no error entry. A broken site is not proof that the checks can fail.
        a3, a4 = info.get("a3", {}), info.get("a4", {})
        red3 = (a3.get("stale", 0) > 0 or a3.get("back", 0) > 0) and a3.get("werr", 1) == 0 and a3.get("isos", 0) >= N
        red4 = a4.get("leak", 0) > 0 and a4.get("err", 1) == 0
        a12 = info.get("a12")   # the options case, when it ran: it must be red from a stale read too (no write error, no unreadable read, enough isolates)
        red12 = True if a12 is None else (a12.get("stale", 0) > 0 and a12.get("werr", 1) == 0 and a12.get("unread", 1) == 0 and a12.get("isos", 0) >= N)
        check("A11 with the bump off, A3 and A4 went RED from a stale read (the checks can fail)", red3 and red4 and red12,
              f"A3 {a3} red-from-stale {red3}; A4 {a4} red-from-leak {red4}" + ("" if a12 is None else f"; A12 {a12} red-from-stale {red12}"))
    else:
        skip("A11", "run against a site with the bump off and A11_EXPECT_RED=1 (the switch lands with the #2153 cache change); the stand-in mutant runs in runtime/tests/cache-check-a-test.py", fixed=True)


def _a10_same(o, anon, chk, check, N, BURST, pid, qid, mid, T, post_path, prod_path, post_value, meta_value):
    # The same answers with the cache on and off, for posts and post_meta. (Options: A12 compares each cached read with the cache-off
    # read.) A3 does not hold this: it takes no cache-off read, and it does not ask which isolates read after the LAST write.
    # So: read the old value, write a new one, and read it again from at least N of the SAME isolates. The isolate that wrote drops its
    # own entry, so of N at least N-1 still hold the old one: on a site that serves old data the result does not depend on which
    # isolate a read reaches (skyphusion-labs/pagefeather#5056). Fewer than N is a FAIL, never a pass.
    name = "A10 x-oc-off gives the same answers as cached reads"
    new = 901   # above the counters of A3 and the value of A8
    off = {"x-oc-off": "1"}
    surfaces = (("post", anon, post_path, post_value), ("post_meta", o, prod_path, meta_value))
    before = {}
    for kind, opn, path, value in surfaces:
        rs = burst(opn, path, BURST * 2) + burst(opn, path, BURST * 2)
        before[kind] = {iso_of(r) for r in rs if iso_of(r) and value(r) not in (None, new)}
    writes = [rest(o, f"/wp/v2/posts/{pid}", {"content": f"CC{T}mainbody-{new}"}, method="PUT"),
              rest(o, f"/wc/v3/products/{qid}", {"meta_data": [{"id": mid, "key": "cc_counter", "value": str(new)}]}, method="PUT")]
    werr = sum(1 for w in writes if w["code"] != 200)
    broken, stale, seen = werr, 0, []
    if werr:
        seen.append(f"writes that failed {werr}")
    for kind, opn, path, value in surfaces:
        wrong = sum(1 for r in burst(opn, path, 4, off) if value(r) != new)   # the database's answer must be what was written
        same, unread, reads = set(), 0, 0
        for _ in range(5):   # more reads until N of the isolates that held the old value have answered; every read is judged
            for r in burst(opn, path, BURST * 2):
                v = value(r)
                reads += 1
                if v is None:
                    unread += 1
                    continue
                stale += v != new
                if iso_of(r) in before[kind]:
                    same.add(iso_of(r))
            if len(same) >= N:
                break
        broken += wrong + unread + (len(same) < N)
        seen.append(f"{kind}: {reads} cached reads, unreadable {unread}, cache-off reads without the new value {wrong} of 4, "
                    f"isolates that read the old value and then read again {len(same)} (need {N})")
    detail = f"stale {stale}; " + "; ".join(seen)
    if broken:
        check(name, False, detail)   # the experiment did not run: never an expected red
    else:
        chk(name, stale == 0, detail, sensitive=True)


def _a12(o, chk, check, skip, N, W, BURST, T, cache_on, info):
    path = "/?rest_route=/wp/v2/settings"
    mark = f"CC{T}opt"
    off = {"x-oc-off": "1"}
    pad = "x" * 150100   # over 150000 bytes: a new option this big is stored with autoload off (WordPress 6.6 and later), so it is read as a single option
    st = {"stale": 0, "unread": 0, "reads": 0, "werr": 0, "wrote": 0, "notruth": 0}
    isos, codes = set(), Counter()

    def val(r):
        d = _json(body(r)) if r.get("code") == 200 else None
        if not (isinstance(d, dict) and "description" in d):
            return None   # refused, an error, or no field: not a reading
        v = d["description"]
        return "" if v is None else (v if isinstance(v, str) else None)   # REST answers null (or the default) for an option that is not set

    first = lambda s: None if s is None else s.split("|", 1)[0]   # the big values carry their marker before the first |

    def truth():
        return first(val(get(o, path, off)))   # the cache-off read: the database's answer

    def write(v):
        a = rest(o, "/wp/v2/settings", {"description": v}, method="PUT")   # None deletes the option (REST settings)
        if a["code"] != 200:
            st["werr"] += 1
            return False
        st["wrote"] += 1
        return True

    def step(v):
        burst(o, path, BURST)   # warm: many isolates hold the old value
        if not write(v):
            return
        exp = truth()
        if exp is None:
            st["notruth"] += 1
            return
        rs = burst(o, path, BURST)   # after the acknowledgement
        isos.update(isos_of(rs))
        for r in rs:
            v2 = val(r)
            if v2 is None:
                st["unread"] += 1
                codes[str(r.get("code"))] += 1
            else:
                st["reads"] += 1
                if first(v2) != exp:
                    st["stale"] += 1

    orig = val(get(o, path, off))
    if orig is None:
        check("A12 the site settings could be read before the check (HTTP 200 with a description)", False, "the options case needs /wp/v2/settings as the admin")
        return
    try:
        for i in range(1, max(3, min(W, 5)) + 1):
            step(f"{mark}A-{i}")    # an option in alloptions changes
            step(None)              # the name moves into notoptions
            step(f"{mark}B-{i}")    # and out of it
        for i in range(1, 4):
            step(None)
            step(f"{mark}C-{i}|{pad}")   # a single option, over 150 KB (autoload off)
            step(f"{mark}D-{i}|{pad}")   # and its update
    finally:
        back = write(orig)
        again = val(get(o, path, off))
        check("A12 the site description is put back (read back with the cache off)", back and again == orig, f"restore write {'ok' if back else 'FAILED'}; read back {'equal' if again == orig else 'DIFFERENT or unreadable'}")
    info["a12"] = {"stale": st["stale"], "werr": st["werr"], "unread": st["unread"], "isos": len(isos), "reads": st["reads"]}
    ok = st["werr"] == 0 and st["stale"] == 0 and st["unread"] == 0 and st["notruth"] == 0 and st["reads"] > 0 and len(isos) >= N
    chk("A12 no stale read of an option (in alloptions, a single option over 150 KB, a name moved into and out of notoptions), from at least %d isolates, and every read could be judged" % N, ok,
        f"writes {st['wrote']} (errors {st['werr']}) reads {st['reads']} unreadable {st['unread']} (HTTP {dict(codes) or 'none'}) stale {st['stale']} cache-off reads that failed {st['notruth']} isolates after the first write {len(isos)} (need {N})", sensitive=True)
    if cache_on:
        # the control: reads of the settings are served from the cross-request cache (hits above 0)
        ctl = burst(o, path, BURST * 2) + burst(o, path, BURST * 2)
        t = tally(ctl, "options")
        check("A12 control: options were served from the cross-request cache (hits above 0), so the check could see a stale one", (t["hit"] + t["l2hit"]) > 0, tally_txt("options", t) + f"; over {len(ctl)} reads")
    else:
        skip("A12 control", "CACHE_EXPECT=off: the site is said to have no cross-request cache for options")


def login_as(user, pw):
    o = opener()
    req(o, "/wp-login.php")
    r = req(o, "/wp-login.php", {"log": user, "pwd": pw, "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"})
    n = req(o, "/wp-admin/admin-ajax.php?action=rest-nonce")
    o.nonce = n["body"].decode("utf-8", "replace").strip()
    if not re.fullmatch(r"[a-f0-9]{10}", o.nonce):   # as login() does (break_lib.py): a failed login must not put a page body in a header (S2)
        raise RuntimeError(f"A5 login_as: no REST nonce for the test user (login HTTP {r['code']}, nonce answer HTTP {n['code']})")
    return o, r


def _a5(o, made, check, skip, BURST, T, N):
    import base64
    user, pw = f"cc{T}ed", secrets.token_urlsafe(18)   # never printed, never derived from the clock
    pw2 = secrets.token_urlsafe(18)
    # the user is deleted on every exit path we can handle: a return, an exception, SIGTERM and SIGINT (SIGKILL cannot be handled).
    # The handlers go in BEFORE the user is made, so there is no window.
    old = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT)}
    for s in old:
        signal.signal(s, lambda *_a: sys.exit(143))
    uid = None
    r = None   # the answer to the user create: None means a signal landed before we read it
    try:
        r = rest(o, "/wp/v2/users", {"username": user, "email": f"{user}@example.invalid", "password": pw, "roles": ["editor"]})
        uid = (_json(body(r)) or {}).get("id")
        if r["code"] != 201 or not uid:
            skip("A5", f"could not create a user (HTTP {r['code']})")
            return
        eo, lr = login_as(user, pw)
        create = lambda: req(eo, "/?rest_route=/wp/v2/posts", json.dumps({"title": f"CC{T}ed", "status": "draft"}).encode(), {"X-WP-Nonce": eo.nonce, "Content-Type": "application/json"})
        me = lambda: req(eo, "/?rest_route=/wp/v2/users/me", None, {"X-WP-Nonce": eo.nonce})
        ctl = par(lambda _i: me(), range(4), 4)
        nctl = sum(1 for w in ctl if w["code"] == 200)
        # a control (X2): a refusal proves nothing on a site that refuses every authenticated read, so the valid session must read first
        check("A5 control: a valid session reads /users/me (HTTP 200) before any revocation", nctl == len(ctl), f"{nctl}/{len(ctl)} answered 200, HTTP {dict(Counter(str(w['code']) for w in ctl))}")
        warm = par(lambda _i: create(), range(4), 4)
        for w in warm:
            if w["code"] == 201:
                made.append(("w", (_json(body(w)) or {}).get("id")))
        okc = sum(1 for w in warm if w["code"] == 201)
        rest(o, f"/wp/v2/users/{uid}", {"roles": ["subscriber"]}, method="PUT")
        rs = par(lambda _i: create(), range(BURST), 8)
        for w in rs:
            if w["code"] == 201:
                made.append(("w", (_json(body(w)) or {}).get("id")))
        denied = sum(1 for w in rs if w["code"] in (401, 403))
        i1 = isos_of(rs)
        check("A5 a demoted editor is refused (401 or 403) on every read, answered by at least %d isolates" % N, okc > 0 and denied == len(rs) and len(i1) >= N,
              f"before: {okc}/4 created; after demotion: refused {denied}/{len(rs)} from {len(i1)} isolates")
        rest(o, f"/wp/v2/users/{uid}", {"roles": ["editor"], "password": pw2}, method="PUT")
        ms = par(lambda _i: me(), range(BURST), 8)
        refused = sum(1 for w in ms if w["code"] in (401, 403))
        i2 = isos_of(ms)
        check("A5 after a password change the old cookie is refused on every read, answered by at least %d isolates" % N, refused == len(ms) and len(i2) >= N,
              f"refused {refused}/{len(ms)} from {len(i2)} isolates")
        ap = rest(o, f"/wp/v2/users/{uid}/application-passwords", {"name": f"cc{T}"})
        apd = _json(body(ap)) or {}
        if ap["code"] == 201 and apd.get("password"):
            auth = {"Authorization": "Basic " + base64.b64encode(f"{user}:{apd['password']}".encode()).decode()}
            ao = opener()
            good = par(lambda _i: req(ao, "/?rest_route=/wp/v2/users/me", None, auth), range(4), 4)
            rest(o, f"/wp/v2/users/{uid}/application-passwords/{apd.get('uuid')}", method="DELETE")
            bad = par(lambda _i: req(ao, "/?rest_route=/wp/v2/users/me", None, auth), range(BURST), 8)
            gok = sum(1 for w in good if w["code"] == 200)
            rej = sum(1 for w in bad if w["code"] in (401, 403))
            i3 = isos_of(bad)
            check("A5 a revoked application password is refused on every read, answered by at least %d isolates" % N, gok > 0 and rej == len(bad) and len(i3) >= N,
                  f"before {gok}/4 ok; after revoke refused {rej}/{len(bad)} from {len(i3)} isolates")
        else:
            skip("A5 application password", f"could not create one (HTTP {ap['code']}); WordPress needs https for them")
        skip("A5 log out everywhere", "WordPress has no REST route that destroys all sessions; the password change above is the same revocation path", fixed=True)
    finally:
        for s, h in old.items():
            signal.signal(s, h)
        _a5_delete(o, check, uid, user, r)


def _a5_delete(o, check, uid, user, created):
    # M1 (X2 of TM-BQ1211-ERNST): the test user is an editor with a live password. Its removal is READ BACK, never trusted from the status of
    # the DELETE: the user must read 200 before the delete and 404 after it, and the result goes through check(), so a miss is a FAIL and the run
    # exits non-zero. A user we made but cannot find by name is a FAIL too, never a pass.
    name = "A5 the test user is deleted (read 200 before the delete, 404 after)"
    try:
        if not uid and created is not None and 400 <= created["code"] < 500:
            return   # the site refused the create: nothing was made (the SKIP in A5 says so)
        if not uid:   # a signal can land after the site made the user and before we read its id: look it up by name
            sr = rest(o, f"/wp/v2/users?search={user}&context=edit")
            lst = _json(body(sr))
            if sr["code"] == 200 and isinstance(lst, list):
                uid = next((x.get("id") for x in lst if isinstance(x, dict) and (x.get("slug") == user or x.get("username") == user)), None)
                if not uid:
                    if created is not None and created["code"] == 201:
                        check(name, False, f"the user was made (create HTTP 201) but a search by name found none: it cannot be read back; check the site for {user} by hand")
                    return   # nothing was made (create refused, or a signal landed before the site made it): there is nothing to delete
            else:
                check(name, False, f"the user could not be looked up by name (HTTP {sr['code']}): check the site for {user} by hand")
                return
        url = f"/wp/v2/users/{uid}?context=edit"
        before = rest(o, url)["code"]
        dr = rest(o, f"/wp/v2/users/{uid}?force=true&reassign=1", method="DELETE")
        after = None
        for k in range(4):   # bounded: a delete that is slow to show is not a failure, one that never shows is
            after = rest(o, url)["code"]
            if after == 404:
                break
            time.sleep(0.5)
        ok = before == 200 and dr["code"] == 200 and after == 404
        check(name, ok, f"user id {uid}: read before the delete HTTP {before}, DELETE HTTP {dr['code']}, read after HTTP {after}" + ("" if ok else f"; login {user} may still exist: delete it by hand"))
    except Exception as e:
        check(name, False, f"{type(e).__name__} while deleting user id {uid} (login {user}); delete it by hand")


def _a8(o, anon, check, skip, chk, BURST, T, pid, post_path, body_re):
    if os.environ.get("A8_ALLOW_REMOVE") != "1":
        skip("A8", "versions-table removal requires A8_ALLOW_REMOVE=1 on a throwaway site", fixed=True)
        return
    st = req(o, "/_ocversions")
    sd = _json(body(st)) or {}
    if st["code"] != 200 or not (sd.get("objectCacheVersions") == "on" or sd.get("signal")):
        skip("A8", f"the versions signal is off on this site (/_ocversions: HTTP {st['code']}, objectCacheVersions {sd.get('objectCacheVersions')!r}, signal {sd.get('signal')!r}): there is no signal to remove")
        return
    rm = req(o, "/_ocversions?op=remove", b"", method="POST")
    try:
        burst(anon, post_path, BURST)
        a = rest(o, f"/wp/v2/posts/{pid}", {"content": f"CC{T}mainbody-801"}, method="PUT")
        rs = burst(anon, post_path, BURST * 2)
        mid_bad = sum(1 for r in rs if not body_re.search(body(r)) or int(body_re.search(body(r)).group(1)) != 801)
        ins = req(o, "/_ocversions?op=install", b"", method="POST")
        rs2 = burst(anon, post_path, BURST * 2)
        late_bad = sum(1 for r in rs2 if not body_re.search(body(r)) or int(body_re.search(body(r)).group(1)) != 801)
        chk("A8 with the version store removed, then made again, no read shows an older value", rm["code"] == 200 and a["code"] == 200 and ins["code"] == 200 and mid_bad == 0 and late_bad == 0,
            f"remove {rm['code']} write {a['code']} install {ins['code']} stale while removed {mid_bad}/{len(rs)} after install {late_bad}/{len(rs2)}", sensitive=True)
    finally:
        req(o, "/_ocversions?op=install", b"", method="POST")
