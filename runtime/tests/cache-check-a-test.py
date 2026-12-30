#!/usr/bin/env python3
"""cache_check.py's approach A part (cache_check_a.py, A1 to A11) against a stand-in site, so that it is proven able to go RED
before it runs on a paid site (R18 of TM-AB1210-ERNST, #2155). The stand-in has K isolates, each with its own L1 for the groups
posts and post_meta, a shared "database", the operator headers x-perf-worker and x-oc-stats, and four modes:
  correct  a write bumps the group version; a read is a hit only at the current version (the shape of the #2153 signal)
  stale    the bump is OFF (the A11 mutant): only the writing isolate drops its own entry, so others serve old data
  inert    nothing is ever stored (the pq1210 state): every read is a miss
  lost     reads are correct, but a SAVE merges into the isolate's own cached (older) row, so an old title is written back (A6 only)
  lag1     reads of the post body are always one write behind (A3 stale)
  back     the data commit and the version bump are 40 ms apart, so a reader sees the new value, then the old one (A3 backwards, no stale read)
  nometa   posts are cached and bumped; post_meta is never cached (A1 needs both)
  stalemeta  posts are bumped; post_meta has no bump (A3 red from meta, A4 green)
  deadwrite  correct reads, but every save and delete answers 500 (a broken site, not a stale read)
  stale500   the bump is off AND every product save answers 500 (a real stale read, with write errors in A3)
  refuse     reads are correct, but every authenticated read answers 401 even with a valid nonce (bq1211, #2190: A3, A5 and A6 must go RED)
Like WordPress, a COOKIE request with no valid X-WP-Nonce runs as user 0 for every method, GET included: a check that sends no nonce reads nothing.
The stand-in gives requests to the isolates in turn (Site.pick), never at random: any K requests in a row reach all K isolates, so
a check that asks for N isolates cannot fail by the luck of the pick (#3419). A save and its version bump are one step for a reader
(one hold of the lock); only the mode back puts time between them.
Site options: k isolates, pin (all requests go to one isolate after the first save), hide_feed, pool (x-perf names the pool isolate, x-perf-worker a front one), noiso (no isolate id sent).
Run: python3 -I runtime/tests/cache-check-a-test.py"""
import base64, http.server, itertools, json, os, random, re, socketserver, subprocess, sys, threading, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = "tok-" + str(time.time_ns())
K = 5
NONCE = "0a1b2c3d4e"


class Site:
    def __init__(self, mode, k=K, pin=False, hide_feed=False, pool=False, noiso=False, udel=None, ajax0=False):
        self.mode, self.k, self.pin, self.hide_feed, self.pool, self.noiso = mode, k, pin, hide_feed, pool, noiso
        self.udel = udel      # M1: None = a user DELETE works; "500" = it answers 500 and removes nothing; "noop" = it answers 200 and removes nothing
        self.ajax0 = ajax0    # S2: admin-ajax answers "0" (a page, not a nonce) to any session but the admin's
        self.editor_login = None  # F6 sets an event to park A5 after it has read the new user's id
        self.release_editor_login = None
        self.secrets = set()  # S1: every secret this site made (session ids, passwords, application passwords), for the output scan
        self.version_writes = []
        self.turn = itertools.count()   # pick(): the isolate that gets the next request
        self.nonce_in_path = 0  # S1: requests that carried the nonce in the URL

        self.opt = {"description": "orig-desc"}   # the options of the site: only the one the A12 case writes (#2200)
        self.pinned = False
        self.lock = threading.RLock()
        self.rows = {}      # id -> {kind,title,content,excerpt,status,password,meta:[{id,key,value}]}
        self.next = 100
        self.ver = {"posts": 1000, "post_meta": 1000, "options": 1000}
        self.l1 = [dict() for _ in range(k)]
        self.users = {"admin": {"id": 1, "pw": "admin-pw", "role": "administrator", "apps": {}}}
        self.uid = 1
        self.sessions = {}
        on = mode in ("correct", "lost", "lag1", "back", "nometa", "deadwrite", "refuse", "nooptbump")   # stale500 has no bump; nooptbump: every bump but the options one (the #2200 mutant)
        self.sig = {"posts": on or mode == "stalemeta", "post_meta": on, "options": (on or mode == "stalemeta") and mode != "nooptbump"}

    def pick(self):
        # in turn, not at random (#3419): the checker asks for reads from at least N isolates, and a random pick can give fewer
        return 0 if self.pinned else next(self.turn) % self.k

    def read(self, iso, group, key, stats, off):
        with self.lock:
            stats[group + ".get"] = stats.get(group + ".get", 0) + 1
            if group == "post_meta":
                load = lambda: json.loads(json.dumps(self.rows[key]["meta"]))
            else:
                load = lambda: {k: v for k, v in self.rows[key].items() if k != "meta"}
            if key not in self.rows:
                return None
            cache = self.l1[iso]
            e = cache.get((group, key))
            v = self.ver.get(group)
            sg = self.sig[group]
            nocache = self.mode == "inert" or off or (self.mode == "nometa" and group == "post_meta")
            if not nocache:
                ok = e is not None and (e[1] == v if sg else True)
                if ok and (sg and v is None):
                    ok = False
                if ok:
                    stats[group + ".hit"] = stats.get(group + ".hit", 0) + 1
                    return json.loads(json.dumps(e[0]))
            stats[group + ".miss"] = stats.get(group + ".miss", 0) + 1
            val = load()
            if not nocache and not (sg and v is None):
                cache[(group, key)] = (json.loads(json.dumps(val)), v)
            return val

    def read_opt(self, iso, key, stats, off):
        # the options group: one option (the site description), cached per isolate under the group version, exactly as read() does for a post
        with self.lock:
            group = "options"
            stats[group + ".get"] = stats.get(group + ".get", 0) + 1
            cache = self.l1[iso]
            e = cache.get((group, key))
            v = self.ver.get(group)
            sg = self.sig[group]
            nocache = self.mode == "inert" or off
            if not nocache:
                ok = e is not None and (e[1] == v if sg else True)
                if ok and (sg and v is None):
                    ok = False
                if ok:
                    stats[group + ".hit"] = stats.get(group + ".hit", 0) + 1
                    return json.loads(json.dumps(e[0]))
            stats[group + ".miss"] = stats.get(group + ".miss", 0) + 1
            val = self.opt.get(key)
            if not nocache and not (sg and v is None):
                cache[(group, key)] = (json.loads(json.dumps(val)), v)
            return val

    def wrote(self, iso, group, key, delay=0):
        with self.lock:
            self.l1[iso].pop((group, key), None)      # core's own delete: only the writing isolate
        if delay:
            time.sleep(delay)                           # the commit is visible, the bump is not yet (mode back)
        with self.lock:
            if self.sig[group] and self.ver.get(group) is not None:
                self.ver[group] += 1


def make_handler(site):
    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"
        def log_message(self, *a): pass

        def send(self, code, data=b"", ctype="text/html", extra=None, stats=None, iso=None):
            if not isinstance(data, (bytes, bytearray)):
                data = json.dumps(data).encode(); ctype = "application/json"
            self.send_response(code)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(data)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            if self.headers.get("x-spike-token") == TOKEN and not site.noiso:
                if site.pool:
                    self.send_header("x-perf-worker", json.dumps({"colo": "MOCK", "iso": "front"}))   # one front Worker for every request
                    self.send_header("x-perf", json.dumps({"iso": f"iso-{iso}"}))
                else:
                    self.send_header("x-perf-worker", json.dumps({"colo": "MOCK", "iso": f"iso-{iso}"}))
                if stats:
                    self.send_header("x-oc-stats", json.dumps({"dbN": 1, "tables": {}, "groups": stats}))
            self.end_headers()
            self.wfile.write(data)

        def who(self):
            ck = self.headers.get("cookie") or ""
            m = re.search(r"mock_sid=([a-z0-9]+)", ck)
            if m and m.group(1) in site.sessions:
                if self.headers.get("x-wp-nonce") != NONCE:
                    return None   # WordPress: a cookie request with no valid nonce is user 0, for a GET as for a write
                return site.sessions[m.group(1)]
            a = self.headers.get("authorization") or ""
            if a.startswith("Basic "):
                try:
                    u, p = base64.b64decode(a[6:]).decode().split(":", 1)
                except Exception:
                    return None
                usr = site.users.get(u)
                if usr and p in usr["apps"].values():
                    return u
            return None

        def can_write(self, u):
            return u is not None and site.users[u]["role"] in ("administrator", "editor", "author")

        def handle_any(self, method):
            site_iso = site.pick()
            off = bool(self.headers.get("x-oc-off")) and self.headers.get("x-spike-token") == TOKEN
            u = urlparse = urllib.parse.urlparse(self.path)
            qs = {k: v[-1] for k, v in urllib.parse.parse_qs(urlparse.query).items()}
            n = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(n) if n else b""
            stats = {}
            kw = dict(stats=stats, iso=site_iso)
            path = urlparse.path
            if NONCE in self.path:
                site.nonce_in_path += 1
            if path == "/wp-login.php":
                if method == "GET":
                    return self.send(200, b"login", **kw)
                f = {k: v[-1] for k, v in urllib.parse.parse_qs(raw.decode()).items()}
                usr = site.users.get(f.get("log", ""))
                if not usr or usr["pw"] != f.get("pwd"):
                    return self.send(200, b"bad login", **kw)
                if site.editor_login is not None and usr["role"] == "editor":
                    site.editor_login.set()
                    site.release_editor_login.wait()
                    return
                sid = "s%x" % random.getrandbits(48)
                with site.lock:
                    site.sessions[sid] = f["log"]
                    site.secrets.add(sid)
                return self.send(302, b"", extra={"set-cookie": f"mock_sid={sid}; Path=/", "location": "/wp-admin/"}, **kw)
            if path == "/wp-admin/admin-ajax.php":
                sm = re.search(r"mock_sid=([a-z0-9]+)", self.headers.get("cookie") or "")
                if site.ajax0 and not (sm and site.sessions.get(sm.group(1)) == "admin"):
                    return self.send(200, b"0", **kw)
                return self.send(200, NONCE.encode(), **kw)
            if path == "/_ocversions":
                if self.headers.get("x-spike-token") != TOKEN:
                    return self.send(404, b"", **kw)
                op = qs.get("op", "status")
                with site.lock:
                    if op in ("remove", "install"):
                        site.version_writes.append(op)
                    if op == "remove":
                        site.ver = {"posts": None, "post_meta": None, "options": None}
                    elif op == "install":
                        base = int(time.time() * 1000)   # starts above every old value, as install does (R17)
                        site.ver = {"posts": base, "post_meta": base, "options": base}
                vs = {g: {"v": site.ver.get(g), "writers": 0} for g in ("posts", "post_meta", "options")} if site.sig["posts"] else None
                return self.send(200, {"ok": True, "objectCacheVersions": "on" if site.sig["posts"] else "off", **({"versions": vs} if vs else {})}, **kw)
            if "rest_route" in qs:
                return self.rest(method, qs["rest_route"], qs, raw, off, **kw)
            return self.page(qs, path, off, **kw)

        def rest(self, method, route, qs, raw, off, stats, iso):
            kw = dict(stats=stats, iso=iso)
            u = self.who()
            body = json.loads(raw.decode() or "{}") if raw else {}
            if method != "GET" and self.headers.get("authorization", "").startswith("Basic ") is False and self.headers.get("x-wp-nonce") != NONCE:
                return self.send(403, {"code": "rest_cookie_invalid_nonce"}, **kw)
            if site.mode == "refuse" and method == "GET" and u is not None:
                return self.send(401, {"code": "rest_forbidden"}, **kw)   # a site that refuses every authenticated read, nonce or not
            m = re.fullmatch(r"/wp/v2/users(?:/(me|\d+))?(?:/application-passwords(?:/([\w-]+))?)?", route)
            if m:
                return self.users(method, route, m, u, body, qs, **kw)
            if route == "/wp/v2/settings":
                # the site description, the one option the A12 case writes (#2200); GET is the administrator's, as in WordPress
                if u is None or site.users[u]["role"] != "administrator":
                    return self.send(401 if u is None else 403, {"code": "rest_cannot_view"}, **kw)
                if method == "GET":
                    if site.mode == "nodesc":
                        return self.send(200, {"title": "T"}, **kw)
                    return self.send(200, {"title": "T", "description": site.read_opt(iso, "description", stats, off)}, **kw)
                if site.mode == "deadwrite":
                    return self.send(500, {"code": "internal_error"}, **kw)
                with site.lock:
                    site.opt["description"] = body.get("description")   # None deletes the option
                    site.wrote(iso, "options", "description")   # in the same hold: see the PUT of a post
                return self.send(200, {"description": body.get("description")}, **kw)
            m = re.fullmatch(r"/(wp/v2/posts|wc/v3/products)(?:/(\d+))?", route)
            if not m:
                return self.send(404, {"code": "rest_no_route"}, **kw)
            kind = "w" if m.group(1) == "wp/v2/posts" else "p"
            pid = int(m.group(2)) if m.group(2) else None
            if method == "POST" and pid is None:
                if not self.can_write(u):
                    return self.send(401 if u is None else 403, {"code": "rest_cannot_create"}, **kw)
                with site.lock:
                    site.next += 1
                    i = site.next
                    meta = [{"id": i * 10 + j, "key": x["key"], "value": str(x["value"])} for j, x in enumerate(body.get("meta_data") or [])]
                    site.rows[i] = {"kind": kind, "title": body.get("title") or body.get("name") or "", "content": body.get("content", ""), "excerpt": "",
                                    "status": body.get("status", "draft"), "password": body.get("password", ""), "meta": meta}
                    site.wrote(iso, "posts", i); site.wrote(iso, "post_meta", i)
                return self.send(201, {"id": i, "link": f"http://127.0.0.1/?p={i}", "meta_data": meta}, **kw)
            if pid is None or pid not in site.rows:
                return self.send(404, {"code": "rest_post_invalid_id"}, **kw)
            if method in ("PUT", "POST"):
                if not self.can_write(u):
                    return self.send(401 if u is None else 403, {"code": "rest_cannot_edit"}, **kw)
                if site.mode == "deadwrite" or (site.mode == "stale500" and kind == "p"):
                    return self.send(500, {"code": "internal_error"}, **kw)
                if site.pin:
                    site.pinned = True
                delay = 0.04 if site.mode == "back" else 0
                bump_meta = False
                with site.lock:
                    if site.mode == "lost":
                        e = site.l1[iso].get(("posts", pid))   # the isolate's own cached row, whatever its version
                        row = json.loads(json.dumps(e[0])) if e else {k: v for k, v in site.rows[pid].items() if k != "meta"}
                    else:
                        row = {k: v for k, v in site.rows[pid].items() if k != "meta"}
                    # wp_update_post merges into the post it just read (cached or not) and writes every column
                    for k in ("title", "content", "excerpt", "status", "password"):
                        if k in body:
                            if k == "content" and site.mode == "lag1":
                                row["prev"] = site.rows[pid]["content"]
                            row[k] = body[k]
                    if "meta_data" in body:
                        meta = site.rows[pid]["meta"]
                        for x in body["meta_data"]:
                            for mm in meta:
                                if mm["id"] == x.get("id"):
                                    mm["value"] = str(x["value"])
                        bump_meta = True
                    site.rows[pid].update(row)
                    # The save and its bump are one step (#3419). With the lock free between them, a reader on one isolate got the
                    # new row and then, on another, the old entry at the old version: A3 counted it as backwards on a correct site.
                    if not delay:
                        if bump_meta:
                            site.wrote(iso, "post_meta", pid)
                        site.wrote(iso, "posts", pid)
                if delay:   # mode back: that gap, on purpose
                    if bump_meta:
                        site.wrote(iso, "post_meta", pid, delay)
                    site.wrote(iso, "posts", pid, delay)
                return self.send(200, {"id": pid}, **kw)
            if method == "DELETE":
                if site.mode == "deadwrite":
                    return self.send(500, {"code": "internal_error"}, **kw)
                if not self.can_write(u):
                    return self.send(401 if u is None else 403, {"code": "rest_cannot_delete"}, **kw)
                with site.lock:
                    if qs.get("force") == "true":
                        del site.rows[pid]
                    else:
                        site.rows[pid]["status"] = "trash"
                    for g in ("posts", "post_meta"):
                        site.wrote(iso, g, pid)
                return self.send(200, {"id": pid}, **kw)
            row = site.read(iso, "posts", pid, stats, off)
            admin = u is not None and site.users[u]["role"] in ("administrator", "editor")
            if kind == "p":
                if not admin:
                    return self.send(401, {"code": "rest_forbidden"}, **kw)
                return self.send(200, {"id": pid, "name": row["title"], "meta_data": site.read(iso, "post_meta", pid, stats, off)}, **kw)
            if row["status"] != "publish" and not admin:
                return self.send(401, {"code": "rest_forbidden"}, **kw)
            prot = bool(row["password"]) and not admin
            ctx_edit = qs.get("context") == "edit" and admin
            out = {"id": pid, "status": row["status"],
                   "title": {"rendered": row["title"], **({"raw": row["title"]} if ctx_edit else {})},
                   "content": {"rendered": "" if prot else (row.get("prev", row["content"]) if site.mode == "lag1" else row["content"]), "protected": prot},
                   "excerpt": {"rendered": row["excerpt"], **({"raw": row["excerpt"]} if ctx_edit else {})}}
            return self.send(200, out, **kw)

        def users(self, method, route, m, u, body, qs, stats, iso):
            kw = dict(stats=stats, iso=iso)
            if u is None:
                return self.send(401, {"code": "rest_not_logged_in"}, **kw)
            sel, app = m.group(1), m.group(2)
            admin = site.users[u]["role"] == "administrator"
            if method == "POST" and sel is None:
                if not admin:
                    return self.send(403, {}, **kw)
                with site.lock:
                    site.uid += 1
                    site.secrets.add(body["password"])
                    site.users[body["username"]] = {"id": site.uid, "pw": body["password"], "role": body["roles"][0], "apps": {}}
                return self.send(201, {"id": site.uid}, **kw)
            if method == "GET" and sel is None:
                if not admin:
                    return self.send(403, {}, **kw)
                q = qs.get("search", "")
                return self.send(200, [{"id": v["id"], "slug": k} for k, v in site.users.items() if q in k], **kw)
            if sel == "me":
                return self.send(200, {"id": site.users[u]["id"], "name": u}, **kw)
            name = next((k for k, v in site.users.items() if str(v["id"]) == sel), None)
            if name is None or not admin:
                return self.send(404 if name is None else 403, {}, **kw)
            usr = site.users[name]
            if "application-passwords" in route:
                if method == "POST":
                    pw = "ap%x" % random.getrandbits(64); uu = "u%x" % random.getrandbits(32)
                    site.secrets.add(pw)
                    with site.lock:
                        usr["apps"][uu] = pw
                    return self.send(201, {"uuid": uu, "password": pw}, **kw)
                with site.lock:
                    usr["apps"].pop(app, None)
                return self.send(200, {}, **kw)
            if method == "DELETE":
                if site.udel == "500":
                    return self.send(500, {"code": "internal_error"}, **kw)
                if site.udel != "noop":
                    with site.lock:
                        site.users.pop(name)
                return self.send(200, {}, **kw)
            with site.lock:
                if "roles" in body:
                    usr["role"] = body["roles"][0]
                if "password" in body:
                    usr["pw"] = body["password"]
                    site.secrets.add(body["password"])
                    for s in [s for s, n in site.sessions.items() if n == name]:
                        del site.sessions[s]     # a password change destroys the user's sessions
            return self.send(200, {"id": usr["id"]}, **kw)

        def page(self, qs, path, off, stats, iso):
            kw = dict(stats=stats, iso=iso)
            ids = sorted(site.rows)
            if "feed" in qs and site.hide_feed:
                return self.send(200, b"", **kw)
            def show(i):
                r = site.read(iso, "posts", i, stats, off)
                return r if r and r["kind"] == "w" and r["status"] in ("publish",) else None
            if "p" in qs:
                r = show(int(qs["p"]))
                if not r:
                    return self.send(404, b"not found", **kw)
                return self.send(200, f"<h1>{r['title']}</h1><p>{'' if r['password'] else r['content']}</p>".encode(), **kw)
            rows = [(i, show(i)) for i in ids]
            rows = [(i, r) for i, r in rows if r]
            if "s" in qs:
                rows = [(i, r) for i, r in rows if qs["s"] in r["title"] or qs["s"] in r["content"]]
            html = "".join(f"<article><h2>{r['title']}</h2>{'' if r['password'] else r['content']}</article>" for _i, r in rows)
            return self.send(200, html.encode(), **kw)

        def do_GET(self): self.handle_any("GET")
        def do_POST(self): self.handle_any("POST")
        def do_PUT(self): self.handle_any("PUT")
        def do_DELETE(self): self.handle_any("DELETE")
    return H


class Srv(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 128


RUNS = []   # (output, site) of every run_check, for the X1 scan at the end (S1)


def run_check(mode, extra_env=None, token=True, timeout=300, tests_dir=HERE, **opts):
    site = Site(mode, **opts)
    srv = Srv(("127.0.0.1", 0), make_handler(site))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    env = {k: v for k, v in os.environ.items() if k not in ("SPIKE_TOKEN", "A11_EXPECT_RED", "STRICT_SKIPS", "CACHE_EXPECT", "CACHE_ARM_L2", "A_ISOLATES", "A8_ALLOW_REMOVE")}
    env.update({"B": f"http://127.0.0.1:{srv.server_port}", "ADMIN_PASSWORD": "admin-pw", "CACHE_CHECK_ONLY_A": "1",
                "A_ISOLATES": "3", "A_WRITES": "6", "A_READERS": "4"})
    if token:
        env["SPIKE_TOKEN"] = TOKEN
    env.update(extra_env or {})
    p = subprocess.run([sys.executable, "-I", os.path.join(tests_dir, "cache_check.py")], env=env, capture_output=True, text=True, timeout=timeout)
    srv.shutdown()
    RUNS.append((p.stdout + p.stderr, site))
    return p.returncode, p.stdout + p.stderr, site


fails = 0


def expect(name, ok, detail=""):
    global fails
    if detail and not ok:
        # the lines that name the check come first: the tail of a long output does not hold them (#3419)
        whole = next((out for out, _ in reversed(RUNS) if out.endswith(detail)), detail)   # the run this detail is the tail of
        bad = [l for l in whole.splitlines() if l.startswith(("FAIL ", "RED-EXPECTED-BUT-GREEN "))]
        detail = "".join("\n  " + l for l in bad) + "\n" + detail
    print(("PASS " if ok else "FAIL ") + name + ((": " + detail) if (detail and not ok) else ""))
    fails += 0 if ok else 1


def has(out, pat):
    return re.search(pat, out, re.M) is not None


def counts(out):
    m = re.search(r"^(\d+) of (\d+) passed, (\d+) skipped", out, re.M)
    return tuple(int(x) for x in m.groups()) if m else None


# 1. a correct signal: every A check that can run passes, the rest are named SKIPs
rc, out, site = run_check("correct", {"A8_ALLOW_REMOVE": "1"})
expect("correct: exit 0", rc == 0, out[-1500:])
for a in ("A1 the cache was live", "A2 at least 3 isolates", "A3 no stale read", "A4 after the write", "A5 a demoted editor", "A6 no lost update", "A8 with the version store removed", "A9 no persistent", "A10 x-oc-off reads bypass", "A10 x-oc-off gives the same answers"):
    expect("correct: PASS " + a, has(out, r"^PASS " + re.escape(a)), out[-1500:])
expect("A8 opt-in removes then reinstalls the versions table",
       site.version_writes == ["remove", "install", "install"], str(site.version_writes))
expect("correct: the checks that cannot run say SKIP and why", has(out, r"^SKIP A7 /_pf/wp-cli  .*allowlist") and has(out, r"^SKIP A11  "), out[-800:])
c = counts(out)
expect("correct: the summary count equals the PASS lines (a SKIP adds no pass)", c is not None and c[0] == c[1] == len(re.findall(r"^PASS ", out, re.M)) and c[0] > 10, f"{c} {out[-300:]}")
expect("F6: the A5 test user is gone, and no password is printed", len(site.users) == 1 and not has(out, r"Pw-\d+-x1") and not has(out, r"-new\b"), str(list(site.users)))
# 1b. #2200 (O10 of TM-BQ1211-ERNST): the options case, on a correct signal it passes, reads from at least 3 isolates, is read back and prints no value
expect("A12: PASS (no stale read of an option, from 3 isolates, every read judged), the control PASS, the description put back", has(out, r"^PASS A12 no stale read of an option .*stale 0 ") and has(out, r"^PASS A12 control: options were served from the cross-request cache") and has(out, r"^PASS A12 the site description is put back") and site.opt["description"] == "orig-desc", out[-1800:])
expect("A12: the isolates are counted (3 after the first write) and no read was unreadable", has(out, r"^PASS A12 no stale read .*unreadable 0 .*isolates after the first write [3-9] \(need 3\)"), out[-1800:])
expect("O8: A12 prints counts only: no option value, marker or padding in the output", not has(out, r"CC\d+opt") and not has(out, r"orig-desc") and not has(out, r"x{50}"), out[-600:])
# 2. the A11 mutant: bump off. A3 and A4 go RED; without the expectation the run exits 1
rc, out, _ = run_check("stale")
expect("stale (bump off): exit 1", rc == 1, out[-1500:])
expect("stale: A3 is FAIL from a stale read", has(out, r"^FAIL A3 .*stale [1-9]"), out[-1500:])
expect("stale: A4 is FAIL", has(out, r"^FAIL A4 "), out[-1500:])
expect("stale: A6 is FAIL", has(out, r"^FAIL A6 "), out[-1500:])
expect("stale: A10 (the same answers) is FAIL from a stale read", has(out, r"^FAIL A10 x-oc-off gives the same answers .*stale [1-9]"), out[-1500:])
expect("stale: A12 is FAIL from a stale read of the option", has(out, r"^FAIL A12 no stale read .*stale [1-9]"), out[-1500:])
rc, out, _ = run_check("stale", {"A11_EXPECT_RED": "1"})
expect("stale with A11_EXPECT_RED=1: A3, A4 and A12 RED-EXPECTED, A11 PASS, exit 0", rc == 0 and has(out, r"^RED-EXPECTED A3 ") and has(out, r"^RED-EXPECTED A4 ") and has(out, r"^RED-EXPECTED A12 ") and has(out, r"^PASS A11 "), out[-1500:])
expect("stale with A11_EXPECT_RED=1: A10 (the same answers) is RED-EXPECTED from a stale read (#5056)", has(out, r"^RED-EXPECTED A10 x-oc-off gives the same answers .*stale [1-9]") and not has(out, r"^RED-EXPECTED-BUT-GREEN "), out[-1500:])
# #2200 O10: the mutant with the OPTIONS bump skipped (every other bump on): only the options case sees it
rc, out, osite = run_check("nooptbump")
expect("nooptbump (the options bump skipped, posts and post_meta bumped): A12 is FAIL from a stale read, exit 1", rc == 1 and has(out, r"^FAIL A12 no stale read .*stale [1-9]"), out[-1800:])
expect("nooptbump: A3, A4 and A6 stay PASS (the posts signal is fine): only A12 can see this mutant", has(out, r"^PASS A3 ") and has(out, r"^PASS A4 ") and has(out, r"^PASS A6 "), out[-1800:])
expect("nooptbump: the description is still put back (the cleanup does not depend on the verdict)", osite.opt["description"] == "orig-desc", str(osite.opt))
rc, out, _ = run_check("nooptbump", {"A11_EXPECT_RED": "1"})
expect("nooptbump with A11_EXPECT_RED=1: A11 FAIL (A3 and A4 did not go red, so this is not the all-bumps-off site A11 asks for)", rc == 1 and has(out, r"^FAIL A11 "), out[-1500:])
rc, out, _ = run_check("nodesc")
expect("an answer with no description field: A12 FAIL, and says the settings could not be read", rc == 1 and has(out, r"^FAIL A12 the site settings could be read"), out[-1500:])
# 3. A11 is not proven by anything but a stale read
rc, out, _ = run_check("correct", {"A11_EXPECT_RED": "1"})
expect("correct with A11_EXPECT_RED=1: A11 FAIL (the checks could not fail), exit 1", rc == 1 and has(out, r"^FAIL A11 "), out[-1500:])
rc, out, _ = run_check("deadwrite", {"A11_EXPECT_RED": "1"})
expect("F3: a healthy signal and writes that answer 500: A11 FAIL (an error is not a stale read), exit 1", rc == 1 and has(out, r"^FAIL A11 "), out[-1500:])
rc, out, _ = run_check("stale500", {"A11_EXPECT_RED": "1"})
expect("F3: a stale read AND write errors in A3: A11 FAIL (the red is not clean)", rc == 1 and has(out, r"^FAIL A11 ") and has(out, r"^RED-EXPECTED A3 .*stale [1-9]"), out[-1500:])
rc, out, _ = run_check("stale", {"A11_EXPECT_RED": "1"}, hide_feed=True)
expect("F3: a leak in A4 AND a surface that never showed the post: A11 FAIL", rc == 1 and has(out, r"^FAIL A11 .*A4 .*red-from-leak False"), out[-1500:])
rc, out, _ = run_check("stalemeta", {"A11_EXPECT_RED": "1"})
expect("F3: red on A3 only (post_meta has no bump, posts do): A11 FAIL", rc == 1 and has(out, r"^FAIL A11 ") and has(out, r"^RED-EXPECTED A3 "), out[-1500:])
# 4. an inert cache (the pq1210 state) is red at A1, not green
rc, out, _ = run_check("inert")
expect("inert cache: A1 is FAIL, exit 1", rc == 1 and has(out, r"^FAIL A1 the cache was live"), out[-1500:])
expect("inert cache: the A12 control FAILs (a check that never saw a cached option proves nothing)", has(out, r"^FAIL A12 control"), out[-1500:])
rc, out, _ = run_check("inert", {"CACHE_EXPECT": "off"})
expect("inert with CACHE_EXPECT=off: A1 is a named SKIP (waived by name), exit 0", rc == 0 and has(out, r"^SKIP A1  CACHE_EXPECT=off") and not has(out, r"counts as a failure"), out[-1500:])
rc, out, _ = run_check("nometa")
expect("A1 needs BOTH posts and post_meta hits: a cache that never serves post_meta is FAIL", rc == 1 and has(out, r"^FAIL A1 the cache was live"), out[-1500:])
# 5. F7: the lost-update mode is real: reads are right (A3 and A4 PASS), the save writes an old title back (A6 FAIL)
rc, out, _ = run_check("lost")
expect("lost update: A3 PASS, A4 PASS, A6 FAIL (a save merges the isolate's old row)", rc == 1 and has(out, r"^PASS A3 ") and has(out, r"^PASS A4 ") and has(out, r"^FAIL A6 "), out[-1500:])
# a read one write behind is stale; a reader that goes backwards is red even when no read is stale
rc, out, _ = run_check("lag1")
expect("reads one write behind: A3 FAIL with stale reads", rc == 1 and has(out, r"^FAIL A3 .*stale [1-9]"), out[-1500:])
rc, out, _ = run_check("back", {"A_WRITES": "12"})
expect("a reader that goes backwards with no stale read: A3 FAIL, stale 0, backwards above 0", rc == 1 and has(out, r"^FAIL A3 .*stale 0 backwards [1-9]"), out[-1500:])
# a surface that never showed the post proves nothing
rc, out, _ = run_check("correct", hide_feed=True)
expect("a surface that never showed the post: A4 FAIL says so", rc == 1 and has(out, r"^FAIL A4 .*never showed the post"), out[-1500:])
# 6. F2: the isolate floor and the post-write isolate count
for bad in ("0", "1", "x"):
    rc, out, _ = run_check("correct", {"A_ISOLATES": bad})
    expect(f"A_ISOLATES={bad} is refused, exit 1", rc == 1 and has(out, r"^FAIL A isolates: A_ISOLATES must be") and not has(out, r"^PASS A3"), out[-600:])
rc, out, _ = run_check("correct", k=1)
expect("one isolate: A2 FAIL and A3 FAIL, exit 1", rc == 1 and has(out, r"^FAIL A2 ") and has(out, r"^FAIL A3 .*isolates after the first ack 1 \(need 3\)"), out[-1500:])
rc, out, _ = run_check("correct", pin=True)
expect("every request on one isolate after the first save: A3, A4, A5 and A6 each FAIL on the isolate count (bump on, reads right)",
       rc == 1 and all(has(out, r"^FAIL " + a) for a in ("A3 ", "A4 ", "A5 a demoted", "A6 ")) and has(out, r"^FAIL A3 .*stale 0"), out[-2000:])
rc, out, _ = run_check("stale", {"A11_EXPECT_RED": "1"}, pin=True)
expect("A11 does not pass when the red came from too few isolates", rc == 1 and has(out, r"^FAIL A11 "), out[-1500:])
# 7. F1: the isolate id: x-perf iso (the pool object) comes first; none at all is a loud A2 FAIL
rc, out, _ = run_check("correct", pool=True)
expect("a pool site (x-perf-worker names one front Worker, x-perf names the isolate that ran PHP): A2 PASS", rc == 0 and has(out, r"^PASS A2 at least 3 isolates"), out[-1500:])
rc, out, _ = run_check("correct", noiso=True)
expect("no isolate id in any answer: A2 FAIL and says the build does not send it", rc == 1 and has(out, r"^FAIL A2 .*no answer carried an isolate id"), out[-1500:])
# 8. F4: nothing asserted is not green; STRICT_SKIPS means no SKIP outside the fixed list
rc, out, _ = run_check("correct", token=False, timeout=60)
c = counts(out)
expect("no SPIKE_TOKEN: 12 named SKIPs, no PASS, exit 1", rc == 1 and out.count("SKIP A") == 12 and not has(out, r"^PASS") and c == (0, 12, 12), f"{c} {out[-600:]}")
rc, out, site = run_check("correct", {"STRICT_SKIPS": "1", "CACHE_ARM_L2": "on"})
expect("A8 without opt-in skips without changing the versions table",
       has(out, r"^SKIP A8 .*A8_ALLOW_REMOVE=1") and not site.version_writes, out[-1500:])
expect("STRICT_SKIPS=1 with every optional SKIP waived (CACHE_ARM_L2 set): exit 0, only the fixed SKIPs remain", rc == 0, out[-1500:])
rc, out, _ = run_check("correct", {"STRICT_SKIPS": "1"})
expect("STRICT_SKIPS=1 with a SKIP outside the fixed list (no CACHE_ARM_L2): exit 1", rc == 1 and has(out, r"^SKIP A10 L2 arm"), out[-800:])
# 8b. bq1211 (#2190, X1 and X2 of TM-BQ1211-ERNST): an authenticated read sends the nonce, and a read that cannot be judged is RED.
rc, out, _ = run_check("correct")
expect("nonce: on a site that, like WordPress, treats a cookie request with no nonce as user 0, A3 reads every request (unreadable 0)", has(out, r"^PASS A3 .*unreadable 0 ") and has(out, r"^PASS A5 control"), out[-1500:])
expect("nonce: A6 reads title.raw and excerpt.raw on every round", has(out, r"^PASS A6 "), out[-1500:])
rc, out, _ = run_check("refuse")
expect("refuse (every authenticated read answers 401 even with a nonce): exit 1", rc == 1, out[-1500:])
expect("refuse: A3 is FAIL, with unreadable reads counted", has(out, r"^FAIL A3 .*unreadable [1-9]"), out[-1500:])
expect("refuse: A6 is FAIL, and says the reads were unreadable", has(out, r"^FAIL A6 .*unreadable \(HTTP"), out[-1500:])
expect("refuse: the A5 control FAILs (a refusal means nothing when every read is refused)", has(out, r"^FAIL A5 control"), out[-1500:])
expect("refuse: A12 is FAIL too (an unreadable read is a FAIL, never a pass)", has(out, r"^FAIL A12 "), out[-1500:])
# the mutant: the old get(), with no nonce, against the nonce-enforcing site. A3 and A6 must go RED. This is the defect the ab1210 runs met.
import shutil, tempfile
mut = tempfile.mkdtemp(prefix="cca-mutant-")
try:
    for f in ("cache_check.py", "cache_check_a.py", "break_lib.py"):
        shutil.copy(os.path.join(HERE, f), os.path.join(mut, f))
    src = open(os.path.join(mut, "cache_check_a.py")).read()
    old = 'h["X-WP-Nonce"] = nonce'
    expect("mutant setup: the nonce line is in cache_check_a.py", src.count(old) == 1)
    open(os.path.join(mut, "cache_check_a.py"), "w").write(src.replace(old, "pass"))
    rc, out, _ = run_check("correct", tests_dir=mut)
    expect("mutant (get() sends no nonce): A3 FAIL unreadable, A6 FAIL unreadable, exit 1", rc == 1 and has(out, r"^FAIL A3 .*unreadable [1-9]") and has(out, r"^FAIL A6 .*unreadable \(HTTP"), out[-1500:])
finally:
    shutil.rmtree(mut, ignore_errors=True)
# 8c. A1 reports .hit next to .l2hit per group
rc, out, _ = run_check("correct")
expect("A1 prints get, hit, l2hit, miss, l2miss, set and del for posts and post_meta", has(out, r"^PASS A1 the cache was live.*posts get \d+ hit \d+ l2hit \d+ miss \d+ l2miss \d+ set \d+ del \d+; post_meta get"), out[-1500:])
# 9. F6: SIGTERM in the middle of A5 still deletes the test user
site = Site("correct")
site.editor_login = threading.Event()
site.release_editor_login = threading.Event()
srv = Srv(("127.0.0.1", 0), make_handler(site)); threading.Thread(target=srv.serve_forever, daemon=True).start()
env = {k: v for k, v in os.environ.items() if k not in ("STRICT_SKIPS", "A11_EXPECT_RED", "CACHE_EXPECT", "CACHE_ARM_L2")}
env.update({"B": f"http://127.0.0.1:{srv.server_port}", "ADMIN_PASSWORD": "admin-pw", "SPIKE_TOKEN": TOKEN, "CACHE_CHECK_ONLY_A": "1", "A_ISOLATES": "3", "A_WRITES": "6", "A_READERS": "4"})
with subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "cache_check.py")], env=env,
                      stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as pr:
    try:
        parked = site.editor_login.wait(timeout=120)
        if parked:
            pr.terminate()
        else:
            pr.kill()
        out, _ = pr.communicate(timeout=60)
    finally:
        if pr.poll() is None:
            pr.kill()
        site.release_editor_login.set()
        srv.shutdown()
        srv.server_close()
expect("F6: SIGTERM while the A5 user exists: the user is deleted and the run exits 143",
       parked and list(site.users) == ["admin"] and pr.returncode == 143,
       f"editor login reached {parked}, users {list(site.users)}, rc {pr.returncode}")
RUNS.append((out, site))
# M1: the A5 test user is read back after the delete; a failed delete is RED
rc, out, usite = run_check("correct")
expect("M1: a good delete: the A5 delete line PASSes and the user is gone", has(out, r"^PASS A5 the test user is deleted") and len(usite.users) == 1, out[-800:])
rc, out, usite = run_check("correct", udel="500")
expect("M1 stand-in (users DELETE answers 500): exit 1, A5 delete line FAIL", rc == 1 and has(out, r"^FAIL A5 the test user is deleted .*DELETE HTTP 500") and len(usite.users) == 2, f"rc {rc} users {list(usite.users)} {out[-800:]}")
rc, out, usite = run_check("correct", udel="noop")
expect("M1 stand-in (DELETE answers 200 and removes nothing): exit 1, A5 delete line FAIL on the read-back", rc == 1 and has(out, r"^FAIL A5 the test user is deleted .*DELETE HTTP 200, read after HTTP 200") and len(usite.users) == 2, f"rc {rc} users {list(usite.users)} {out[-800:]}")
# S2: a login that gives no nonce stops the run with a plain error, and the user is still deleted
rc, out, site = run_check("correct", ajax0=True)
expect("S2: login_as with no nonce shape: exit non-zero, a one-line error with no page body, the user deleted", rc != 0 and has(out, r"RuntimeError: A5 login_as: no REST nonce") and len(site.users) == 1, f"rc {rc} users {list(site.users)} {out[-800:]}")
# the nonce is never in a URL and never printed, and no secret is in any line of output of ANY run (X1, S1)
def leaks(text, site):
    return sorted(x for x in (site.secrets | {TOKEN, "admin-pw", NONCE}) if x and x in text)
all_out = "\n".join(o for o, _ in RUNS)
secrets_all = set().union(*[st.secrets for _, st in RUNS]) | {TOKEN, "admin-pw", NONCE}
found = sorted(x for x in secrets_all if x in all_out)
expect("X1: no nonce, spike token, admin password, session id or application password in the output of any run (%d runs, %d secrets searched)" % (len(RUNS), len(secrets_all)), not found and len(secrets_all) > 20, f"{len(found)} found")
expect("X1: no request in any run carried the nonce in the URL (%d runs)" % len(RUNS), sum(st.nonce_in_path for _, st in RUNS) == 0, str([st.nonce_in_path for _, st in RUNS]))
expect("X1 control: the output scan finds a secret that is there", leaks("x " + NONCE + " y", RUNS[0][1]) == [NONCE] and bool(RUNS[0][1].secrets))
# mutant: the nonce goes into the URL: the counter must see it
mut = tempfile.mkdtemp(prefix="cca-mutant-")
try:
    for f in ("cache_check.py", "cache_check_a.py", "break_lib.py"):
        shutil.copy(os.path.join(HERE, f), os.path.join(mut, f))
    src = open(os.path.join(mut, "cache_check_a.py")).read()
    old = 'h["X-WP-Nonce"] = nonce'
    expect("mutant setup: the nonce line is in cache_check_a.py", src.count(old) == 1)
    open(os.path.join(mut, "cache_check_a.py"), "w").write(src.replace(old, 'path = path + "&_wpnonce=" + nonce'))
    _, _, msite = run_check("correct", tests_dir=mut)
    expect("X1 mutant (nonce put in the URL): the nonce-in-path counter goes above 0", msite.nonce_in_path > 0, str(msite.nonce_in_path))
finally:
    shutil.rmtree(mut, ignore_errors=True)
print("%d failed" % fails)
sys.exit(1 if fails else 0)
