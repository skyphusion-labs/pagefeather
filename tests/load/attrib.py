#!/usr/bin/env python3
"""Latency attribution client for sprint mr1214 (#2549). MEASURE ONLY: it changes no product behaviour.

One request is split into parts (network, queue, boot, php, database, hop, body send, unattributed) and the share of each part is
reported at p50 and p95 per cell (tier x request class x clients x phase). Subcommands:

  cell    run one cell against one site and append one JSON line per request to --raw
  floor   the edge floor: fresh-connection requests to /cdn-cgi/trace (no Worker), the network part of every other row
  join    add the Workers Logs perf line (m:perf, joined by x-perf-id) to approach A rows
  report  the share tables (JSON and Markdown) from a joined file
  rows    the per-request rows of a joined file, a few fields each, plain JSONL (rows-<cfg>.jsonl, the name redact.py allows), bounded in size (#2548, sprint mr1214 item 4)

  progress write the small progress line (cell, state, elapsed, requests, 5xx, aborts, client errors) the job puts to R2 every 60 s (#2571)

Fail fast (#2571): a cell prints one JSON line and exits 0 (done), 3 (NOT RUN: the not_run field says why; no row is written), 4 (stopped: its error share passed
ERROR_RATE_LIMIT in the first ERROR_RATE_WINDOW_S seconds) or 5 (a --smoke cell met an error). Every stop appends a line to --stop-file at once.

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
# Fail fast (#2571). A cell whose share of errors (every row that is not a 200 or 201: 5xx, aborts, client errors) passes ERROR_RATE_LIMIT in its first
# ERROR_RATE_WINDOW_S seconds, read once ERROR_RATE_MIN_N requests are in, STOPS: its rows so far are kept, a line goes to the stop file, the job goes on to
# the next cell. The limit is high on purpose: a site that is only slow under load answers some 5xx (errors began at 25 clients in the box runs); a cell
# where MORE THAN HALF of the requests fail is broken, not saturated, and the rest of its minutes would only repeat it. A smoke cell (--smoke) is stricter:
# ONE error row stops it, because an idle site must answer every request.
ERROR_RATE_LIMIT = 0.5
ERROR_RATE_MIN_N = 20
ERROR_RATE_WINDOW_S = 180
# Login retries are bounded: a transient failure (5xx, a connect failure, no nonce) is retried after these waits in seconds (30 s in all); the whole login phase
# of a cell has LOGIN_BUDGET_S, then the sessions not made are lost sessions. A cell that holds no session is NOT RUN, never an empty cell.
LOGIN_WAITS_S = (2, 4, 8, 16)
LOGIN_BUDGET_S = 180
# Exit codes of `cell`: 0 done; 3 NOT RUN (the reason is the not_run field of the JSON line on stdout); 4 stopped by the error rate; 5 a smoke cell met an error.
EXIT_NOT_RUN, EXIT_RATE_STOP, EXIT_SMOKE = 3, 4, 5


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

def _login_once(base, user, pw):
    """One login: (session or None, reason, transient). A 5xx, a connect failure or a missing nonce is transient (worth a retry); a 200 (the form again) or
    a 4xx is a wrong user or password, which no retry changes."""
    o = opener()
    req(o, base, "/wp-login.php")
    form = urllib.parse.urlencode({"log": user, "pwd": pw, "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"})
    r = req(o, base, "/wp-login.php", form, {"Content-Type": "application/x-www-form-urlencoded"})
    if r["code"] != 302:
        return None, "the login answered %s" % r["code"], r["code"] == "EXC" or (isinstance(r["code"], int) and r["code"] >= 500)
    n = req(o, base, "/wp-admin/admin-ajax.php?action=rest-nonce")
    o.nonce = n["body"].decode().strip() if n["code"] == 200 else ""
    if not session_ok(o):
        return None, "the login redirected but the session holds no nonce", True
    return o, "", False


def login(base, user, pw):
    return _login_once(base, user, pw)[0]


def login_retry(base, adm, waits=None, sleep=None):
    """(session or None, reason): the login, retried after each wait in `waits` while the failure is transient. The wait is bounded by sum(waits)."""
    waits = LOGIN_WAITS_S if waits is None else waits
    sleep = sleep or time.sleep
    reason = ""
    for i in range(len(waits) + 1):
        o, reason, transient = _login_once(base, *adm)
        if o is not None:
            return o, ""
        if not transient:
            return None, reason
        if i < len(waits):
            sleep(waits[i])
    return None, "%s (after %d tries)" % (reason, len(waits) + 1)


def session_ok(o):
    """A session is good only when the REST nonce it holds is a real one: a lost session answers "0" or an empty body, and then every
    rest-write answers 403 and every admin page redirects to the login."""
    return bool(re.fullmatch(r"[0-9A-Za-z]{6,32}", getattr(o, "nonce", "") or "")) and o.nonce != "0"


def login_all(base, adm, n, tries=3, log=None, why=None, budget_s=LOGIN_BUDGET_S, waits=None, sleep=None):
    """n admin sessions, logged in ONE AT A TIME, then every one checked again after the last login (a session that does not hold is
    logged in again, up to `tries` rounds). WordPress keeps a user's sessions in one usermeta value that each login reads, adds to and
    writes back, so 100 simultaneous logins of one user lose each other's tokens (mr1214 box run w3: rest-write 403 and admin redirects at
    100 clients, none at 1). Serial logins cannot lose one. A None in the result is a session that never held.
    The FIRST login is retried with a bounded wait (login_retry): if it never holds, every session is None at once and `why` (a list) gets the reason,
    so a dead site costs 30 s, not 100 logins. The whole phase has budget_s; a session not made by then is None."""
    t_end = time.time() + budget_s
    first, reason = login_retry(base, adm, waits, sleep)
    if first is None:
        if why is not None:
            why.append(reason)
        return [None] * n
    sessions = [first] + [login(base, *adm) if time.time() < t_end else None for _ in range(n - 1)]
    for rnd in range(tries):
        bad = [i for i, o in enumerate(sessions) if o is None or not session_ok(o) or not nonce_holds(base, o)]
        if log:
            log("login_all round %d: %d of %d sessions do not hold" % (rnd, len(bad), n))
        if not bad:
            break
        for i in bad:
            if time.time() >= t_end:
                break
            sessions[i] = login(base, *adm)
    out = [o if (o is not None and session_ok(o) and nonce_holds(base, o)) else None for o in sessions]
    if why is not None and not any(out):
        why.append("no admin session held after %d rounds" % tries)
    return out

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


LOC_PARAMS = ("page", "path")


def redirect_to(r):
    """Where a 3xx answer goes, for a stop line and a row: the Location PATH and only its `page` and `path` query values (the wc-admin route),
    never another query value, which could carry a nonce or a key. "" for a non-redirect or a redirect with no Location. Capped at 160 chars (#2649)."""
    if r.get("code") not in (301, 302, 303, 307, 308):
        return ""
    loc = (r.get("h") or {}).get("Location")
    if not loc:
        return ""
    u = urllib.parse.urlsplit(loc)
    q = [(k, v) for k, v in urllib.parse.parse_qsl(u.query) if k in LOC_PARAMS]
    return ((u.path or "/") + ("?" + urllib.parse.urlencode(q, safe="/") if q else ""))[:160]


def woo_ready(base, adm, log=None):
    """Mark the WooCommerce onboarding profile skipped, the way a shop owner ends up after the setup wizard, then read wc-admin back. On a new store
    WooCommerce 11 answers GET /wp-admin/admin.php?page=wc-admin with a 302 to ...&path=/setup-wizard (OnboardingSetupWizard::redirect_to_profiler, hooked on
    current_screen: wc-admin with no `path` while OnboardingProfile::needs_completion() is true, that is `woocommerce_onboarding_profile` has neither completed
    nor skipped), so the woo-admin class timed a redirect, not the dashboard (#2649). Returns (ok, reason). ok only when the dashboard answers 200 afterwards."""
    o = login(base, *adm)
    if o is None or not session_ok(o):
        return False, "no admin session held for the onboarding step"
    r = req(o, base, "/?rest_route=/wc-admin/onboarding/profile", {"skipped": True}, {"X-WP-Nonce": o.nonce})
    if r["code"] not in (200, 201):
        return False, "the onboarding profile call answered %s" % r["code"]
    r = req(o, base, "/wp-admin/admin.php?page=wc-admin")
    if r["code"] != 200:
        return False, "wc-admin answers %s%s after the profile was skipped" % (r["code"], (" to " + redirect_to(r)) if redirect_to(r) else "")
    return True, ""


def path_label(path):
    """The request path as a page label, safe to keep: no query VALUES, no cookie, no nonce, no nocache token. The query KEYS stay (sorted, joined with
    +) because they name the page type: `/?s=hello` is `/?s`, a `/?cat=1` is `/?cat`. A REST call `/?rest_route=/wp/v2/pages` is its route, `/wp/v2/pages`."""
    base, _, q = str(path).split("#")[0].partition("?")
    keys = []
    for part in q.split("&") if q else []:
        if "=" not in part:
            continue  # a bare key can be a secret; only key=value items name a page type
        k, _, v = part.partition("=")
        if k == "rest_route":
            return urllib.parse.unquote(v).split("?")[0][:120] or base
        if k and k != "nocache":
            keys.append(re.sub(r"[^A-Za-z0-9_\[\]-]", "", k)[:30])
    return base[:200] + ("?" + "+".join(sorted(set(keys))) if keys else "")


def one_request(cls, o, base, tok, tag, paths=None):
    paths = paths or PLAIN_PATHS
    pid = "a%011x" % random.getrandbits(44)
    h = {"x-spike-token": tok, "x-perf-id": pid} if (tok and cls in TOKEN_CLASSES) else {}
    asked = None
    if cls == "guest-cached":
        asked = random.choice(paths)
        r = req(o, base, asked)
    elif cls == "guest-uncached":
        asked = random.choice(paths)
        r = req(o, base, nc(asked), headers=dict(h, **{"Cache-Control": "no-cache"}))
    elif cls == "admin-page":
        asked = random.choice(ADMIN_PATHS)
        r = req(o, base, asked, headers=h)
    elif cls == "rest-write":
        asked = "/?rest_route=/wp/v2/pages"
        r = req(o, base, asked, {"title": "%s %08x" % (tag, random.getrandbits(32)), "status": "draft"}, dict(h, **{"X-WP-Nonce": getattr(o, "nonce", "")}))
    elif cls == "woo-admin":
        asked = "/wp-admin/admin.php?page=wc-admin"
        r = req(o, base, asked, headers=h)
    else:
        sys.exit("unknown class " + cls)
    r["label"] = path_label(asked)
    return pid if h else None, r


class Tally:
    """The counts of one cell, for the progress line and the error-rate stop (#2571). Under the caller's lock.
    e5xx: HTTP 5xx. aborts: a connect failure or a timeout (code EXC). client: the client's own errors (a LOGIN that never held, a 3xx or 4xx: a lost session,
    a redirect to the login). Every row that is not a 200 or a 201 is in exactly one of the three."""
    def __init__(self):
        self.n = self.e5xx = self.aborts = self.client = 0

    def add(self, code):
        self.n += 1
        if code in (200, 201):
            return
        if code == "EXC":
            self.aborts += 1
        elif isinstance(code, int) and 500 <= code <= 599:
            self.e5xx += 1
        else:
            self.client += 1

    @property
    def errors(self):
        return self.e5xx + self.aborts + self.client


def rate_stop(n, errors, elapsed, limit=ERROR_RATE_LIMIT, min_n=ERROR_RATE_MIN_N, window=ERROR_RATE_WINDOW_S):
    """The reason a cell must stop for its error rate, or None. Read only inside the first `window` seconds and once `min_n` requests are in."""
    if elapsed > window or n < min_n or n <= 0:
        return None
    if errors / float(n) > limit:
        return "error rate %.0f%% (%d of %d requests) passed the %.0f%% limit within the first %d s of the cell" % (100.0 * errors / n, errors, n, 100.0 * limit, window)
    return None


def progress_doc(cfg, cell, users, rep, phase, state, elapsed, tally=None, stop=""):
    t = tally or Tally()
    return {"cfg": cfg, "cell": cell, "users": users, "rep": rep, "phase": phase, "state": state, "elapsed_s": int(elapsed), "requests": t.n, "e5xx": t.e5xx,
            "aborts": t.aborts, "client_errors": t.client, "stop": stop, "at": time.strftime("%FT%TZ", time.gmtime())}


def write_progress(path, doc):
    """The progress file, atomically (a reader never sees half a line). Counts and fixed words only: no URL, no token, no user."""
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as fh:
        fh.write(json.dumps(doc, sort_keys=True) + "\n")
    os.replace(tmp, path)


def append_stop(path, text):
    if path:
        with open(path, "a") as fh:
            fh.write("STOPPED: %s\n" % text)


def run_cell(a):
    """One cell. Returns the exit code: 0 done, EXIT_NOT_RUN (no rows could be made: the reason is printed as not_run), EXIT_RATE_STOP, EXIT_SMOKE."""
    base = a.site.rstrip("/")
    smoke = getattr(a, "smoke", False)
    progress_file, stop_file = getattr(a, "progress_file", ""), getattr(a, "stop_file", "")
    tok = read_token(a.token_file) if a.token_file else None
    need_admin = a.cls in ("admin-page", "rest-write", "woo-admin")
    adm = read_admin(a.admin_file) if need_admin else None
    tag = "mr1214l-%08x" % random.getrandbits(32)
    label = "smoke " if smoke else ""
    tally = Tally()
    t_begin = time.time()

    def prog(state, stop=""):
        if progress_file:
            write_progress(progress_file, progress_doc(a.cfg, label + a.cls, a.users, a.rep, a.phase, state, time.time() - t_begin, tally, stop))

    def not_run(reason):
        # no empty cell: nothing was timed, and the reason says why (the job writes it to notes.txt as NOT RUN)
        prog("not-run", reason)
        print(json.dumps({"cell": a.cls, "users": a.users, "rep": a.rep, "phase": a.phase, "not_run": reason}))
        return EXIT_NOT_RUN

    def smoke_stop(reason):
        append_stop(stop_file, "smoke cell %s %s: %s" % (a.cfg, a.cls, reason))
        prog("stopped", reason)
        print(json.dumps({"cell": a.cls, "users": a.users, "smoke_stop": reason}))
        return EXIT_SMOKE

    paths = None
    if a.cls in ("guest-cached", "guest-uncached"):
        paths = resolve_paths(base, PLAIN_PATHS, log=lambda m: print(m, file=sys.stderr))
        if not paths:
            return not_run("no guest path ends in a 200 page: nothing to time")
    sessions = None
    if need_admin:
        why = []
        sessions = login_all(base, adm, a.users, log=lambda m: print(m, file=sys.stderr), why=why)
        if not any(sessions):
            reason = (why[0] if why else "no admin session held")
            return smoke_stop(reason) if smoke else not_run(reason)
        if smoke and not all(sessions):
            return smoke_stop("%d of %d admin sessions did not hold (a lost session)" % (sum(1 for o in sessions if o is None), a.users))
    stop = time.time() + a.seconds
    lock = threading.Lock()
    n = [0]
    rows = []
    halt = threading.Event()
    verdict = []   # the first reason a worker found to halt the cell: (kind, reason)

    def worker(i):
        o = sessions[i] if need_admin else opener()
        if need_admin and o is None:
            with lock:
                rows.append(dict(cfg=a.cfg, cls=a.cls, users=a.users, rep=a.rep, phase=a.phase, code="LOGIN", total=0.0, ttfb=None, t0=time.time()))
                tally.add("LOGIN")
            return
        while time.time() < stop and not halt.is_set() and (not a.max_requests or n[0] < a.max_requests):
            with lock:
                n[0] += 1
            pid, r = one_request(a.cls, o if need_admin else opener(), base, tok, tag, paths)
            row = dict(cfg=a.cfg, cls=a.cls, users=a.users, rep=a.rep, phase=a.phase, id=pid, t0=round(r["t0"], 3), code=r["code"],
                       total=round(r["total"], 4), ttfb=round(r["ttfb"], 4) if r["ttfb"] is not None else None, hdr=kept_headers(r["h"]),
                       path=r.get("label"))
            loc = redirect_to(r)
            if loc:
                row["loc"] = loc
            if not (r["code"] in (200, 201)) and a.errlog:
                with lock, open(a.errlog, "a") as fh:
                    fh.write(json.dumps({"cfg": a.cfg, "cls": a.cls, "users": a.users, "rep": a.rep, "c": r["code"], "t0": row["t0"], "s": row["total"],
                                         "h": kept_headers(r["h"], True), "loc": row.get("loc", "")}) + "\n")
            with lock:
                rows.append(row)
                tally.add(r["code"])
                if not verdict:
                    why_stop = None
                    if smoke and r["code"] not in (200, 201):
                        verdict.append(("smoke", "a request answered %s%s" % (r["code"], (" to " + row["loc"]) if row.get("loc") else "")))
                    else:
                        why_stop = rate_stop(tally.n, tally.errors, time.time() - t_begin)
                        if why_stop:
                            verdict.append(("rate", why_stop))
                    if verdict:
                        halt.set()
                        append_stop(stop_file, "%scell %s %s %s clients rep %s: %s" % (label, a.cfg, a.cls, a.users, a.rep, verdict[0][1]))
                        prog("stopped" if verdict[0][0] == "smoke" else "cell-stopped", verdict[0][1])

    done = threading.Event()

    def reporter():
        while not done.wait(5):
            with lock:
                prog("running")

    prog("running")
    threading.Thread(target=reporter, daemon=True).start()
    t_start = time.time()
    with cf.ThreadPoolExecutor(a.users) as ex:
        list(ex.map(worker, range(a.users)))
    t_end = time.time()
    done.set()
    with open(a.raw, "a") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")
        fh.write(json.dumps({"cfg": a.cfg, "cls": "cell-window", "users": a.users, "rep": a.rep, "phase": a.phase, "cell": a.cls, "start": round(t_start, 3), "end": round(t_end, 3), "n": len(rows)}) + "\n")
    out = {"cell": a.cls, "users": a.users, "rep": a.rep, "phase": a.phase, "n": len(rows), "start_utc": time.strftime("%FT%TZ", time.gmtime(t_start)), "end_utc": time.strftime("%FT%TZ", time.gmtime(t_end))}
    if verdict:
        out["stopped"] = verdict[0][1]
        print(json.dumps(out))
        return EXIT_SMOKE if verdict[0][0] == "smoke" else EXIT_RATE_STOP
    prog("cell-done")
    print(json.dumps(out))
    return 0

def run_floor(a):
    base = a.site.rstrip("/")
    with open(a.raw, "a") as fh:
        for _ in range(a.n):
            r = req(opener(), base, "/cdn-cgi/trace")
            fh.write(json.dumps(dict(cfg=a.cfg, cls="floor", users=1, rep=a.rep, phase=a.phase, t0=round(r["t0"], 3), code=r["code"], total=round(r["total"], 4), ttfb=round(r["ttfb"], 4) if r["ttfb"] is not None else None, hdr={})) + "\n")
            time.sleep(0.2)


# ---------------------------------------------------------------------------------------------- join and report

CPU_KEY = "cpuTimeMs"
# The perf-line fields a joined row keeps. iso, isoAgeS, rtAgeS and opMisses/opCompiled are for the CPU tail (#2548 item 4): which isolate, how old, whether it compiled.
PERF_KEEP = ("lockWaitMs", "bootWaitMs", "phpMs", "dbMs", "dbN", "dbConnN", "dbConnMs", "wallMs", "boot", "iso", "isoAgeS", "rtAgeS", "opMisses", "opCompiled")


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
                    r["perf"] = {k: p.get(k) for k in PERF_KEEP}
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


ROWS_MAX = 200000   # rows kept per file; over it a fixed stride keeps every k-th row (w7c: 15,295 rows in the biggest cell, about 63,000 in a cfg)
ROW_FIELDS = ("cfg", "cls", "users", "path", "status", "total_s", "cpuTimeMs", "boot", "bootWaitMs", "lockWaitMs", "iso", "dbN", "dbMs", "phpMs",
              "opMisses", "opCompiled", "isoAgeS", "rtAgeS")


def row_of(r):
    """One joined request as the kept row: the listed fields only, a field the row does not have is left out (never null-filled), nothing from the headers."""
    perf = r.get("perf") or {}
    out = {"cfg": r.get("cfg"), "cls": r.get("cls"), "users": r.get("users"), "path": r.get("path"), "status": r.get("code"), "total_s": r.get("total")}
    if perf.get("cpuMs") is not None:
        out["cpuTimeMs"] = perf["cpuMs"]
    for k in ("boot", "bootWaitMs", "lockWaitMs", "iso", "dbN", "dbMs", "phpMs", "opMisses", "opCompiled", "isoAgeS", "rtAgeS"):
        if perf.get(k) is not None:
            out[k] = perf[k]
    return {k: v for k, v in out.items() if v is not None}


def run_rows(a):
    rows = []
    for line in open(a.joined):
        if not line.strip():
            continue
        r = json.loads(line)
        if r.get("cls") in ("cell-window", "floor") or r.get("rep") == 0:  # the same rows the report uses
            continue
        rows.append(row_of(r))
    stride = max(1, -(-len(rows) // a.max_rows))
    kept = rows[::stride]
    with open(a.out, "w") as fo:
        for r in kept:
            fo.write(json.dumps(r, sort_keys=True, separators=(",", ":")) + "\n")
    out = {"rows_in": len(rows), "rows_out": len(kept), "stride": stride, "bytes": os.path.getsize(a.out)}
    print(json.dumps(out))
    return out


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sp = ap.add_subparsers(dest="cmd", required=True)
    c = sp.add_parser("cell")
    c.add_argument("--site", required=True); c.add_argument("--cfg", required=True); c.add_argument("--cls", required=True, choices=CLASSES)
    c.add_argument("--users", type=int, required=True); c.add_argument("--seconds", type=float, required=True); c.add_argument("--rep", type=int, default=1)
    c.add_argument("--phase", default="warm", choices=("warm", "cold")); c.add_argument("--raw", required=True); c.add_argument("--errlog", default="")
    c.add_argument("--token-file", default=""); c.add_argument("--admin-file", default=""); c.add_argument("--max-requests", type=int, default=0)
    c.add_argument("--smoke", action="store_true", help="a smoke cell: ONE error row stops it (exit 5) and a line goes to --stop-file at once")
    c.add_argument("--progress-file", default="", help="the cell's counts as one JSON line, rewritten every 5 s (the job puts it to R2 every 60 s)")
    c.add_argument("--stop-file", default="", help="a line is appended here the moment a smoke cell or the error-rate rule stops a cell")
    w = sp.add_parser("woo-ready", help="mark the WooCommerce onboarding skipped and require wc-admin to answer 200 (#2649); exit 0 ready, 1 not")
    w.add_argument("--site", required=True); w.add_argument("--admin-file", required=True)
    g = sp.add_parser("progress", help="write a progress line outside a cell (a step, a stop), or --refresh the time of the line that is there")
    g.add_argument("--out", required=True); g.add_argument("--cfg", default=""); g.add_argument("--cell", default=""); g.add_argument("--state", default="")
    g.add_argument("--stop", default=""); g.add_argument("--refresh", action="store_true")
    f = sp.add_parser("floor")
    f.add_argument("--site", required=True); f.add_argument("--cfg", required=True); f.add_argument("--raw", required=True); f.add_argument("--n", type=int, default=15)
    f.add_argument("--rep", type=int, default=0); f.add_argument("--phase", default="warm")
    j = sp.add_parser("join")
    j.add_argument("--raw", required=True); j.add_argument("--logs", required=True); j.add_argument("--out", required=True)
    w = sp.add_parser("rows")
    w.add_argument("--joined", required=True); w.add_argument("--out", required=True); w.add_argument("--max-rows", type=int, default=ROWS_MAX)
    r = sp.add_parser("report")
    r.add_argument("--joined", required=True); r.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    if a.cmd == "woo-ready":
        ok, why = woo_ready(a.site.rstrip("/"), read_admin(a.admin_file))
        print("woo-ready: %s" % ("ok" if ok else why))
        return 0 if ok else 1
    if a.cmd == "progress":
        if a.refresh:  # the job's 60 s loop: a step with no client running (deploy, the cold idle) still shows a fresh `at`, so a stale line means a stuck box
            try:
                d = json.load(open(a.out))
            except (OSError, ValueError):
                return 0
            d["at"] = time.strftime("%FT%TZ", time.gmtime())
            write_progress(a.out, d)
            return 0
        if not a.cell or not a.state:
            sys.exit("progress needs --cell and --state (or --refresh)")
        write_progress(a.out, progress_doc(a.cfg, a.cell, 0, 0, "", a.state, 0, None, a.stop))
        return 0
    r = {"cell": run_cell, "floor": run_floor, "join": run_join, "report": run_report, "rows": run_rows}[a.cmd](a)
    return r if isinstance(r, int) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
