#!/usr/bin/env python3
"""Latency attribution client for sprint mr1214 (#2549). MEASURE ONLY: it changes no product behaviour.

One request is split into parts (network, queue, boot, php, database, hop, body send, unattributed) and the share of each part is
reported at p50 and p95 per cell (tier x request class x clients x phase). Subcommands:

  cell    run one cell against one site and append one JSON line per request to --raw
  floor   the edge floor: fresh-connection requests to /cdn-cgi/trace (no Worker), the network part of every other row
  join    add the Workers Logs perf line (m:perf, joined by x-perf-id) to approach A rows
  report  the share tables (JSON and Markdown) from a joined file

Secrets: the spike token and the admin login are read from FILES (--token-file, --admin-file), never argv or the environment.
A token on a request makes the answer no-store, so the class guest-cached never carries one (its answer is the cache's).

Where each part comes from (the limits are printed in the report, and are the same as perf-headers.mjs and db-clock.mjs state):
- network: the p50 of the floor probe taken on the same host (a fresh connection each time, as every row here is).
- body send: client total minus time to first byte.
- b-dosql (Server-Timing, token): inbox + outbox = hop to the Durable Object and back; queue; boot; php minus db; db.
- approach A (Workers Logs perf line, token, joined by x-perf-id): lockWaitMs = queue; bootWaitMs = boot; phpMs minus dbMs = php; dbMs = db.
- worker (approach A, needs wallMs): wallMs minus boot minus php, the Worker's own time outside php.request (route, cache lookup, response).
- unattributed covers, for a row WITH a joined log line: time before the Worker runs beyond the floor probe (the probe never starts a Worker),
  and the gap between the lock wait and wallMs. For a row WITHOUT one (source none) it is the WHOLE server time, so a low join rate raises
  the unattributed share by itself: read a cell's `sources` before its unattributed share.
- cpu (approach A, needs a joined Worker CPU reading): Worker CPU time of the request (cpuTimeMs of the Workers Logs event of the same
  invocation, joined by request id), limited to what the other parts leave over. Date.now() moves only at I/O in a Worker, so CPU time
  that falls between I/O points is on no clock part; this part names it. A row with a perf line and no CPU reading has cpu 0, and
  `cpu_rows` of the cell report says how many rows had one: read a cell's cpu share against that count.
- unattributed: whatever is left after cpu, that is WAIT: time the clocks and the CPU reading do not cover (edge, queueing in front of
  the Worker, the network beyond the floor probe). It is shown, never folded into a part.
The join key is the x-perf-id header the client sets, echoed in the m:perf line. A request that does not join has no perf line in the
logs that were read: `join` prints rows_with_id, joined, log_perf_lines and the log queries' truncated_windows so that a short read
of the logs shows up as a join rate, not as a quiet rise of `unattributed` (mr1214 box w4: the logs were read in one query capped at
2000 events, so a busy window lost its oldest requests; see tools/box/jobs/mr1214-latency/lat_cf.py logs-query).
php is the wall time of the php.request call at I/O points (php-request.mjs: phpOnlyMs), and the database calls run inside it, so php
excluding database = phpMs - dbMs.
"""
import argparse, math, concurrent.futures as cf, http.cookiejar, json, os, random, re, statistics, sys, threading, time, urllib.error, urllib.parse, urllib.request

UA = {"User-Agent": "pf-mr1214-attrib/1"}
PLAIN_PATHS = ["/", "/?p=1", "/?page_id=2", "/?s=hello", "/?cat=1", "/?feed=rss2"]
ADMIN_PATHS = ["/wp-admin/", "/wp-admin/edit.php", "/wp-admin/post-new.php?post_type=page"]
CLASSES = ("guest-cached", "guest-uncached", "admin-page", "rest-write", "woo-admin")
TOKEN_CLASSES = ("guest-uncached", "admin-page", "rest-write", "woo-admin")
KEEP = ("server-timing", "x-php-ms", "x-boot", "x-d1-ms", "x-d1-calls", "x-perf-queue", "x-object-ms", "cf-ray", "cf-cache-status",
        "x-sql-failure", "x-write-loss", "x-pf-call", "retry-after", "x-wasm-mib", "x-php-overflow", "x-isolate-reset", "content-type")
SECRET_HEADER = re.compile(r"^(x-spike-token|x-wp-nonce|set-cookie|cookie|authorization|nonce|cart-token)$")


def read_token(path):
    with open(path) as f:
        t = f.read().strip()
    if not re.fullmatch(r"[A-Za-z0-9_.-]{8,200}", t):
        sys.exit("the token file does not hold a token")
    return t


def read_admin(path):
    with open(path) as f:
        d = json.load(f)
    if not (isinstance(d.get("user"), str) and isinstance(d.get("password"), str)):
        sys.exit("the admin file has no user and password")
    return d["user"], d["password"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def opener():
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect)


def req(o, base, path, data=None, headers=None, method=None, timeout=60):
    h = dict(UA, **(headers or {}))
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        h.setdefault("Content-Type", "application/json")
    elif isinstance(data, str):
        data = data.encode()
    t = time.time()
    ttfb = None
    try:
        r = o.open(urllib.request.Request(base + path, data=data, headers=h, method=method), timeout=timeout)
        ttfb = time.time() - t
        code, body, hd = r.status, r.read(), r.headers
    except urllib.error.HTTPError as e:
        ttfb = time.time() - t
        code, body, hd = e.code, e.read(), e.headers
    except Exception as e:  # a connect failure or a timeout is a result
        return {"code": "EXC", "body": repr(e).encode()[:200], "h": {}, "total": time.time() - t, "ttfb": ttfb, "t0": t}
    return {"code": code, "body": body, "h": hd, "total": time.time() - t, "ttfb": ttfb, "t0": t}


def kept_headers(h, errlog=False):
    out = {}
    for k, v in (h.items() if h else []):
        k = k.lower()
        if errlog:
            out[k] = "<redacted>" if SECRET_HEADER.match(k) or not (k.startswith("x-") or k in KEEP or k in ("date", "server")) else v
        elif k in KEEP:
            out[k] = v
    return out


def pctl(xs, p):
    """Nearest-rank percentile of a non-empty list; p in 0..100."""
    s = sorted(xs)
    i = max(0, min(len(s) - 1, int(math.ceil(p / 100.0 * len(s))) - 1))
    return s[i]


# ---------------------------------------------------------------------------------------------- parts and shares (pure)

def server_timing(v):
    """{name: ms} from a Server-Timing header, and the 'ahead N' count of the queue entry."""
    out = {}
    for part in (v or "").split(","):
        m = re.match(r'\s*([a-z-]+);dur=([0-9.]+)(?:;desc="([^"]*)")?', part)
        if m:
            out[m.group(1)] = float(m.group(2))
            if m.group(1) == "queue" and m.group(3):
                a = re.search(r"ahead (\d+)", m.group(3))
                if a:
                    out["ahead"] = int(a.group(1))
    return out


PARTS = ("network", "hop", "queue", "boot", "php", "db", "worker", "send", "cpu", "unattributed")


def parts_of(row, floor_s):
    """The parts of one row in seconds, plus 'source': where they came from. Never negative; the remainder is unattributed.
    A row without a timing source gets network, send and 'server' (time to first byte minus the floor) only."""
    total = float(row["total"])
    ttfb = float(row["ttfb"]) if row.get("ttfb") is not None else total
    p = {k: 0.0 for k in PARTS}
    p["network"] = min(floor_s, ttfb)
    p["send"] = max(total - ttfb, 0.0)
    perf = row.get("perf")
    st = server_timing((row.get("hdr") or {}).get("server-timing"))
    if perf:  # approach A, the joined Workers Logs line (ms)
        db = float(perf.get("dbMs") or 0) / 1000.0
        php = float(perf.get("phpMs") or 0) / 1000.0
        p["queue"] = float(perf.get("lockWaitMs") or 0) / 1000.0
        p["boot"] = float(perf.get("bootWaitMs") or 0) / 1000.0
        p["db"] = db
        p["php"] = max(php - db, 0.0)
        # worker: the Worker's own time that is neither boot nor php (wallMs starts after the lock wait and holds boot and php, so
        # what is left is the isolate's route, cache and response work outside php.request). Only when the log line has wallMs.
        wall = perf.get("wallMs")
        if wall is not None:
            p["worker"] = max(float(wall) / 1000.0 - p["boot"] - php, 0.0)
        source = "a-log"
    elif "queue" in st or "object" in st:  # b-dosql, Server-Timing (ms)
        db = st.get("db", 0.0) / 1000.0
        php = st.get("php", 0.0) / 1000.0
        p["queue"] = st.get("queue", 0.0) / 1000.0
        p["boot"] = st.get("boot", 0.0) / 1000.0
        p["db"] = db
        p["php"] = max(php - db, 0.0)
        if "inbox" in st and "in" in st and "object" in st:
            p["hop"] = max(st["inbox"] + (st["object"] - st["inbox"] - st["in"]), 0.0) / 1000.0
        source = "b-st"
    else:
        p["unattributed"] = max(ttfb - p["network"], 0.0)
        return dict(p, source="none")
    known = sum(p[k] for k in PARTS if k not in ("unattributed", "cpu"))
    rest = max(total - known, 0.0)
    cpu = perf.get("cpuMs") if perf else None
    has_cpu = cpu is not None
    # Worker CPU takes only what the clock parts left over: CPU that overlaps a clock part (php, boot) is already in that part.
    p["cpu"] = min(max(float(cpu), 0.0) / 1000.0, rest) if has_cpu else 0.0
    p["unattributed"] = rest - p["cpu"]
    over = known - total
    return dict(p, source=source, over=max(over, 0.0), has_cpu=has_cpu)


def band(rows_parts, lo, hi):
    """Rows whose total sits between the lo-th and hi-th percentile of totals: the share of each part is the sum of the part over the
    sum of the totals in that band, so the shares add to 1 (the remainder is its own part). n is the band's row count."""
    if not rows_parts:
        return None
    totals = [r["total"] for r in rows_parts]
    a, b = pctl(totals, lo), pctl(totals, hi)
    sel = [r for r in rows_parts if a <= r["total"] <= b]
    tot = sum(r["total"] for r in sel)
    if not sel or tot <= 0:
        return None
    shares = {k: sum(r[k] for r in sel) / tot for k in PARTS}
    return {"n": len(sel), "total_mean_s": round(tot / len(sel), 4), "shares": {k: round(v, 4) for k, v in shares.items()},
            "ms": {k: round(1000 * sum(r[k] for r in sel) / len(sel), 1) for k in PARTS}}


def floor_of(rows):
    xs = [r["total"] for r in rows if r.get("cls") == "floor" and r.get("code") == 200]
    return statistics.median(xs) if xs else 0.0


def cell_report(rows, floor_s):
    ok = [r for r in rows if r.get("code") in (200, 201) and isinstance(r.get("total"), (int, float))]
    errs = [r for r in rows if r not in ok]
    status = {}
    for r in rows:
        status[str(r.get("code"))] = status.get(str(r.get("code")), 0) + 1
    out = {"n": len(rows), "ok": len(ok), "errors": len(errs), "status": status}
    if not ok:
        return out
    parts = []
    for r in ok:
        q = parts_of(r, floor_s)
        q["total"] = float(r["total"])
        parts.append(q)
    out["sources"] = {s: sum(1 for q in parts if q["source"] == s) for s in set(q["source"] for q in parts)}
    out["total_s"] = {"p50": round(pctl([q["total"] for q in parts], 50), 3), "p95": round(pctl([q["total"] for q in parts], 95), 3)}
    out["p50"] = band(parts, 40, 60)
    out["p95"] = band(parts, 92, 98) if len(parts) >= 20 else None
    out["p95_note"] = "" if len(parts) >= 100 else "n under 100: the p95 band holds few rows"
    out["over_clamped"] = sum(1 for q in parts if q.get("over", 0) > 0.001)
    out["cpu_rows"] = sum(1 for q in parts if q.get("has_cpu"))
    return out


# ---------------------------------------------------------------------------------------------- the load

def login(base, user, pw):
    o = opener()
    req(o, base, "/wp-login.php")
    form = urllib.parse.urlencode({"log": user, "pwd": pw, "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"})
    r = req(o, base, "/wp-login.php", form, {"Content-Type": "application/x-www-form-urlencoded"})
    if r["code"] != 302:
        return None
    n = req(o, base, "/wp-admin/admin-ajax.php?action=rest-nonce")
    o.nonce = n["body"].decode().strip() if n["code"] == 200 else ""
    return o if session_ok(o) else None


def session_ok(o):
    """A session is good only when the REST nonce it holds is a real one: a lost session answers "0" or an empty body, and then every
    rest-write answers 403 and every admin page redirects to the login."""
    return bool(re.fullmatch(r"[0-9A-Za-z]{6,32}", getattr(o, "nonce", "") or "")) and o.nonce != "0"


def login_all(base, adm, n, tries=3, log=None):
    """n admin sessions, logged in ONE AT A TIME, then every one checked again after the last login (a session that does not hold is
    logged in again, up to `tries` rounds). WordPress keeps a user's sessions in one usermeta value that each login reads, adds to and
    writes back, so 100 simultaneous logins of one user lose each other's tokens (mr1214 box run w3: rest-write 403 and admin redirects at
    100 clients, none at 1). Serial logins cannot lose one. A None in the result is a session that never held."""
    sessions = [login(base, *adm) for _ in range(n)]
    for rnd in range(tries):
        bad = [i for i, o in enumerate(sessions) if o is None or not session_ok(o) or not nonce_holds(base, o)]
        if log:
            log("login_all round %d: %d of %d sessions do not hold" % (rnd, len(bad), n))
        if not bad:
            break
        for i in bad:
            sessions[i] = login(base, *adm)
    return [o if (o is not None and session_ok(o) and nonce_holds(base, o)) else None for o in sessions]


def nonce_holds(base, o):
    """The session still answers the nonce call with the same nonce it was given at login."""
    n = req(o, base, "/wp-admin/admin-ajax.php?action=rest-nonce")
    return n["code"] == 200 and n["body"].decode().strip() == o.nonce


def resolve_paths(base, paths, log=None, hops=5):
    """The final URL of each guest path, found once and not timed. WordPress answers /?p=1, /?page_id=2, /?cat=1 and /?feed=rss2 with a 301 to
    the pretty permalink, and a 301 is a redirect, not a page (mr1214 box run w3: two thirds of the guest rows were 301). Only a path that ends
    in a 200 on this host is kept, and the kept path is the final one."""
    host = urllib.parse.urlsplit(base).netloc
    out, skipped = [], []
    for path in paths:
        cur, ok = path, False
        for _ in range(hops):
            r = req(opener(), base, cur)
            if r["code"] == 200:
                ok = True
                break
            loc = (r["h"].get("Location") if r["h"] else None) if r["code"] in (301, 302, 307, 308) else None
            if not loc:
                break
            u = urllib.parse.urlsplit(urllib.parse.urljoin(base + cur, loc))
            if u.netloc != host:
                break
            cur = u.path + ("?" + u.query if u.query else "")
        if ok and cur not in out:
            out.append(cur)
        elif not ok:
            skipped.append(path)
    if log and skipped:
        log("resolve_paths: not a 200 page, left out: %s" % " ".join(skipped))
    return out


def nc(path):
    return path + ("&" if "?" in path else "?") + "nocache=%08x" % random.getrandbits(32)


def one_request(cls, o, base, tok, tag, paths=None):
    paths = paths or PLAIN_PATHS
    pid = "a%011x" % random.getrandbits(44)
    h = {"x-spike-token": tok, "x-perf-id": pid} if (tok and cls in TOKEN_CLASSES) else {}
    if cls == "guest-cached":
        r = req(o, base, random.choice(paths))
    elif cls == "guest-uncached":
        r = req(o, base, nc(random.choice(paths)), headers=dict(h, **{"Cache-Control": "no-cache"}))
    elif cls == "admin-page":
        r = req(o, base, random.choice(ADMIN_PATHS), headers=h)
    elif cls == "rest-write":
        r = req(o, base, "/?rest_route=/wp/v2/pages", {"title": "%s %08x" % (tag, random.getrandbits(32)), "status": "draft"}, dict(h, **{"X-WP-Nonce": getattr(o, "nonce", "")}))
    elif cls == "woo-admin":
        r = req(o, base, "/wp-admin/admin.php?page=wc-admin", headers=h)
    else:
        sys.exit("unknown class " + cls)
    return pid if h else None, r


def run_cell(a):
    base = a.site.rstrip("/")
    tok = read_token(a.token_file) if a.token_file else None
    need_admin = a.cls in ("admin-page", "rest-write", "woo-admin")
    adm = read_admin(a.admin_file) if need_admin else None
    tag = "mr1214l-%08x" % random.getrandbits(32)
    paths = None
    if a.cls in ("guest-cached", "guest-uncached"):
        paths = resolve_paths(base, PLAIN_PATHS, log=lambda m: print(m, file=sys.stderr))
        if not paths:
            sys.exit("no guest path ends in a 200 page: nothing to time")
    sessions = login_all(base, adm, a.users, log=lambda m: print(m, file=sys.stderr)) if need_admin else None
    stop = time.time() + a.seconds
    lock = threading.Lock()
    n = [0]
    rows = []

    def worker(i):
        o = sessions[i] if need_admin else opener()
        if need_admin and o is None:
            with lock:
                rows.append(dict(cfg=a.cfg, cls=a.cls, users=a.users, rep=a.rep, phase=a.phase, code="LOGIN", total=0.0, ttfb=None, t0=time.time()))
            return
        while time.time() < stop and (not a.max_requests or n[0] < a.max_requests):
            with lock:
                n[0] += 1
            pid, r = one_request(a.cls, o if need_admin else opener(), base, tok, tag, paths)
            row = dict(cfg=a.cfg, cls=a.cls, users=a.users, rep=a.rep, phase=a.phase, id=pid, t0=round(r["t0"], 3), code=r["code"],
                       total=round(r["total"], 4), ttfb=round(r["ttfb"], 4) if r["ttfb"] is not None else None, hdr=kept_headers(r["h"]))
            if not (r["code"] in (200, 201)) and a.errlog:
                with lock, open(a.errlog, "a") as fh:
                    fh.write(json.dumps({"cfg": a.cfg, "cls": a.cls, "users": a.users, "rep": a.rep, "c": r["code"], "t0": row["t0"], "s": row["total"],
                                         "h": kept_headers(r["h"], True)}) + "\n")
            with lock:
                rows.append(row)

    t_start = time.time()
    with cf.ThreadPoolExecutor(a.users) as ex:
        list(ex.map(worker, range(a.users)))
    t_end = time.time()
    with open(a.raw, "a") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")
        fh.write(json.dumps({"cfg": a.cfg, "cls": "cell-window", "users": a.users, "rep": a.rep, "phase": a.phase, "cell": a.cls, "start": round(t_start, 3), "end": round(t_end, 3), "n": len(rows)}) + "\n")
    print(json.dumps({"cell": a.cls, "users": a.users, "rep": a.rep, "phase": a.phase, "n": len(rows), "start_utc": time.strftime("%FT%TZ", time.gmtime(t_start)), "end_utc": time.strftime("%FT%TZ", time.gmtime(t_end))}))


def run_floor(a):
    base = a.site.rstrip("/")
    with open(a.raw, "a") as fh:
        for _ in range(a.n):
            r = req(opener(), base, "/cdn-cgi/trace")
            fh.write(json.dumps(dict(cfg=a.cfg, cls="floor", users=1, rep=a.rep, phase=a.phase, t0=round(r["t0"], 3), code=r["code"], total=round(r["total"], 4), ttfb=round(r["ttfb"], 4) if r["ttfb"] is not None else None, hdr={})) + "\n")
            time.sleep(0.2)


# ---------------------------------------------------------------------------------------------- join and report

CPU_KEY = "cpuTimeMs"


def _cpu_ms(env):
    """The Worker CPU time (ms) of an event envelope: $workers.cpuTimeMs. None when the event has none (a custom log line of a Worker
    with invocation logs off carries none; the invocation event does)."""
    v = (env.get("$workers") or {}).get(CPU_KEY) if isinstance(env.get("$workers"), dict) else None
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _rid(env):
    """The Workers request id of an event envelope: the key that ties an invocation event to the custom log lines of the same request."""
    for k in ("$workers", "$metadata"):
        d = env.get(k)
        if isinstance(d, dict) and isinstance(d.get("requestId"), str) and d["requestId"]:
            return d["requestId"]
    return None


def scan(obj):
    """(perf lines, cpu by request id) found anywhere in a Workers Logs answer. A perf line is an m:perf object, a dict or a string that
    is JSON holding one; it carries `rid` (the Workers request id of the event it sits in) when the event has one. cpu is {rid: ms} from
    every event envelope that has $workers.cpuTimeMs, the perf line's own event included."""
    found, cpu = [], {}

    def walk(x, rid):
        if isinstance(x, dict):
            if "$workers" in x or "$metadata" in x:
                rid = _rid(x) or rid
                c = _cpu_ms(x)
                if rid and c is not None:
                    cpu[rid] = c
            if x.get("m") == "perf" and x.get("id"):
                found.append(dict(x, rid=rid) if rid else x)
            for v in x.values():
                walk(v, rid)
        elif isinstance(x, list):
            for v in x:
                walk(v, rid)
        elif isinstance(x, str) and x.startswith("{") and '"perf"' in x:
            try:
                walk(json.loads(x), rid)
            except ValueError:
                pass
    walk(obj, None)
    return found, cpu


def perf_lines(obj):
    """Every m:perf object found anywhere in a Workers Logs answer (see scan)."""
    return scan(obj)[0]


def run_join(a):
    logs, cpu, truncated = {}, {}, 0
    for line in open(a.logs):
        line = line.strip()
        if line:
            obj = json.loads(line)
            lines, c = scan(obj)
            cpu.update(c)
            for p in lines:
                old = logs.get(p["id"])
                logs[p["id"]] = p if not old or (old.get("rid") is None and p.get("rid")) else old
            if isinstance(obj, dict):
                truncated += int(obj.get("truncated_windows") or 0)
    n = j = jc = 0
    with open(a.raw) as fi, open(a.out, "w") as fo:
        for line in fi:
            r = json.loads(line)
            if r.get("id"):
                n += 1
                if r["id"] in logs:
                    p = logs[r["id"]]
                    r["perf"] = {k: p.get(k) for k in ("lockWaitMs", "bootWaitMs", "phpMs", "dbMs", "dbN", "dbConnN", "dbConnMs", "wallMs", "boot")}
                    c = cpu.get(p.get("rid")) if p.get("rid") else None
                    if c is None and isinstance(p.get("cpuMs"), (int, float)):
                        c = float(p["cpuMs"])
                    if c is not None:
                        r["perf"]["cpuMs"] = c
                        jc += 1
                    j += 1
            fo.write(json.dumps(r) + "\n")
    out = {"rows_with_id": n, "joined": j, "log_perf_lines": len(logs), "cpu_joined": jc, "truncated_windows": truncated,
           "join_rate": round(j / n, 4) if n else None}
    print(json.dumps(out))
    return out


def run_report(a):
    rows = [json.loads(l) for l in open(a.joined) if l.strip()]
    cells = {}
    floors = {}
    for r in rows:
        if r.get("cls") == "cell-window":
            continue
        if r.get("cls") == "floor":
            floors.setdefault(r["cfg"], []).append(r)
            continue
        if r.get("rep") == 0:  # the warm-up cell: run to warm the site, never reported
            continue
        cells.setdefault((r["cfg"], r["cls"], r["users"], r["phase"]), []).append(r)
    out = {"floor_s": {c: round(floor_of(v), 4) for c, v in floors.items()}, "cells": []}
    for (cfg, cls, users, phase), rs in sorted(cells.items()):
        fl = floor_of(floors.get(cfg, []))
        rep = cell_report(rs, fl)
        rep.update(cfg=cfg, cls=cls, users=users, phase=phase, reps=len(set(r["rep"] for r in rs)))
        out["cells"].append(rep)
    json.dump(out, open(a.out, "w"), indent=1)
    md = ["| cfg | class | clients | phase | reps | n | errors | p50 s | p95 s | share of p50: " + " ".join(PARTS) + " | share of p95: " + " ".join(PARTS) + " |", "|" + "---|" * (9 + 2)]
    for c in out["cells"]:
        if "total_s" not in c:
            md.append("| %s | %s | %s | %s | %s | %s | %s | | | | |" % (c["cfg"], c["cls"], c["users"], c["phase"], c["reps"], c["n"], c["errors"]))
            continue
        f = lambda b: " ".join("%.0f%%" % (100 * b["shares"][k]) for k in PARTS) if b else "n/a"
        md.append("| %s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s |" % (c["cfg"], c["cls"], c["users"], c["phase"], c["reps"], c["n"], c["errors"], c["total_s"]["p50"], c["total_s"]["p95"], f(c["p50"]), f(c["p95"])))
    open(a.out.rsplit(".", 1)[0] + ".md", "w").write("\n".join(md) + "\n")


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sp = ap.add_subparsers(dest="cmd", required=True)
    c = sp.add_parser("cell")
    c.add_argument("--site", required=True); c.add_argument("--cfg", required=True); c.add_argument("--cls", required=True, choices=CLASSES)
    c.add_argument("--users", type=int, required=True); c.add_argument("--seconds", type=float, required=True); c.add_argument("--rep", type=int, default=1)
    c.add_argument("--phase", default="warm", choices=("warm", "cold")); c.add_argument("--raw", required=True); c.add_argument("--errlog", default="")
    c.add_argument("--token-file", default=""); c.add_argument("--admin-file", default=""); c.add_argument("--max-requests", type=int, default=0)
    f = sp.add_parser("floor")
    f.add_argument("--site", required=True); f.add_argument("--cfg", required=True); f.add_argument("--raw", required=True); f.add_argument("--n", type=int, default=15)
    f.add_argument("--rep", type=int, default=0); f.add_argument("--phase", default="warm")
    j = sp.add_parser("join")
    j.add_argument("--raw", required=True); j.add_argument("--logs", required=True); j.add_argument("--out", required=True)
    r = sp.add_parser("report")
    r.add_argument("--joined", required=True); r.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    {"cell": run_cell, "floor": run_floor, "join": run_join, "report": run_report}[a.cmd](a)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
