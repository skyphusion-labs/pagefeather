#!/usr/bin/env python3
"""cache_check.py's approach A part (cache_check_a.py, A1 to A11) against a stand-in site, so that it is proven able to go RED
before it runs on a paid site (R18 of TM-AB1210-ERNST, #2155). The stand-in has K isolates, each with its own L1 for the groups
posts and post_meta, a shared "database", the operator headers x-perf-worker and x-oc-stats, and four modes:
  correct  a write bumps the group version; a read is a hit only at the current version (the shape of the #2153 signal)
  stale    the bump is OFF (the A11 mutant): only the writing isolate drops its own entry, so others serve old data
  inert    nothing is ever stored (the pq1210 state): every read is a miss
  lost     like correct, but a write is merged into the cached (stale) row, so a stale title is written back (A6)
Run: python3 -I runtime/tests/cache-check-a-test.py"""
import base64, http.server, json, os, random, re, socketserver, subprocess, sys, threading, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = "tok-" + str(time.time_ns())
K = 5
NONCE = "0a1b2c3d4e"


class Site:
    def __init__(self, mode):
        self.mode = mode
        self.lock = threading.RLock()
        self.rows = {}      # id -> {kind,title,content,excerpt,status,password,meta:[{id,key,value}]}
        self.next = 100
        self.ver = {"posts": 1000, "post_meta": 1000}
        self.l1 = [dict() for _ in range(K)]
        self.users = {"admin": {"id": 1, "pw": "admin-pw", "role": "administrator", "apps": {}}}
        self.uid = 1
        self.sessions = {}
        self.signal = mode in ("correct", "lost")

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
            if self.mode != "inert" and not off:
                ok = e is not None and (e[1] == v if self.signal else True)
                if ok and (self.signal and v is None):
                    ok = False
                if ok:
                    stats[group + ".hit"] = stats.get(group + ".hit", 0) + 1
                    return json.loads(json.dumps(e[0]))
            stats[group + ".miss"] = stats.get(group + ".miss", 0) + 1
            val = load()
            if self.mode != "inert" and not off and not (self.signal and v is None):
                cache[(group, key)] = (json.loads(json.dumps(val)), v)
            return val

    def wrote(self, iso, group, key):
        with self.lock:
            self.l1[iso].pop((group, key), None)      # core's own delete: only the writing isolate
            if self.signal and self.ver.get(group) is not None:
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
            if self.headers.get("x-spike-token") == TOKEN:
                self.send_header("x-perf-worker", json.dumps({"colo": "MOCK", "iso": f"iso-{iso}"}))
                if stats:
                    self.send_header("x-oc-stats", json.dumps({"dbN": 1, "tables": {}, "groups": stats}))
            self.end_headers()
            self.wfile.write(data)

        def who(self):
            ck = self.headers.get("cookie") or ""
            m = re.search(r"mock_sid=([a-z0-9]+)", ck)
            if m and m.group(1) in site.sessions:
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
            site_iso = random.randrange(K)
            off = bool(self.headers.get("x-oc-off")) and self.headers.get("x-spike-token") == TOKEN
            u = urlparse = urllib.parse.urlparse(self.path)
            qs = {k: v[-1] for k, v in urllib.parse.parse_qs(urlparse.query).items()}
            n = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(n) if n else b""
            stats = {}
            kw = dict(stats=stats, iso=site_iso)
            path = urlparse.path
            if path == "/wp-login.php":
                if method == "GET":
                    return self.send(200, b"login", **kw)
                f = {k: v[-1] for k, v in urllib.parse.parse_qs(raw.decode()).items()}
                usr = site.users.get(f.get("log", ""))
                if not usr or usr["pw"] != f.get("pwd"):
                    return self.send(200, b"bad login", **kw)
                sid = "s%x" % random.getrandbits(48)
                with site.lock:
                    site.sessions[sid] = f["log"]
                return self.send(302, b"", extra={"set-cookie": f"mock_sid={sid}; Path=/", "location": "/wp-admin/"}, **kw)
            if path == "/wp-admin/admin-ajax.php":
                return self.send(200, NONCE.encode(), **kw)
            if path == "/_ocversions":
                if self.headers.get("x-spike-token") != TOKEN:
                    return self.send(404, b"", **kw)
                op = qs.get("op", "status")
                with site.lock:
                    if op == "remove":
                        site.ver = {"posts": None, "post_meta": None}
                    elif op == "install":
                        base = int(time.time() * 1000)   # starts above every old value, as install does (R17)
                        site.ver = {"posts": base, "post_meta": base}
                return self.send(200, {"ok": True, "objectCacheVersions": "on" if site.signal else "off"}, **kw)
            if "rest_route" in qs:
                return self.rest(method, qs["rest_route"], qs, raw, off, **kw)
            return self.page(qs, path, off, **kw)

        def rest(self, method, route, qs, raw, off, stats, iso):
            kw = dict(stats=stats, iso=iso)
            u = self.who()
            body = json.loads(raw.decode() or "{}") if raw else {}
            if method != "GET" and self.headers.get("authorization", "").startswith("Basic ") is False and self.headers.get("x-wp-nonce") != NONCE:
                return self.send(403, {"code": "rest_cookie_invalid_nonce"}, **kw)
            m = re.fullmatch(r"/wp/v2/users(?:/(me|\d+))?(?:/application-passwords(?:/([\w-]+))?)?", route)
            if m:
                return self.users(method, route, m, u, body, qs, **kw)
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
                with site.lock:
                    row = site.read(iso, "posts", pid, stats, off) if site.mode == "lost" else {k: v for k, v in site.rows[pid].items() if k != "meta"}
                    # wp_update_post merges into the post it just read (cached or not) and writes every column
                    for k in ("title", "content", "excerpt", "status", "password"):
                        if k in body:
                            row[k] = body[k]
                    if "meta_data" in body:
                        meta = site.rows[pid]["meta"]
                        for x in body["meta_data"]:
                            for mm in meta:
                                if mm["id"] == x.get("id"):
                                    mm["value"] = str(x["value"])
                        site.wrote(iso, "post_meta", pid)
                    site.rows[pid].update(row)
                    site.wrote(iso, "posts", pid)
                return self.send(200, {"id": pid}, **kw)
            if method == "DELETE":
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
                   "content": {"rendered": "" if prot else row["content"], "protected": prot},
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
                    site.users[body["username"]] = {"id": site.uid, "pw": body["password"], "role": body["roles"][0], "apps": {}}
                return self.send(201, {"id": site.uid}, **kw)
            if sel == "me":
                return self.send(200, {"id": site.users[u]["id"], "name": u}, **kw)
            name = next((k for k, v in site.users.items() if str(v["id"]) == sel), None)
            if name is None or not admin:
                return self.send(404 if name is None else 403, {}, **kw)
            usr = site.users[name]
            if "application-passwords" in route:
                if method == "POST":
                    pw = "ap%x" % random.getrandbits(64); uu = "u%x" % random.getrandbits(32)
                    with site.lock:
                        usr["apps"][uu] = pw
                    return self.send(201, {"uuid": uu, "password": pw}, **kw)
                with site.lock:
                    usr["apps"].pop(app, None)
                return self.send(200, {}, **kw)
            if method == "DELETE":
                with site.lock:
                    site.users.pop(name)
                return self.send(200, {}, **kw)
            with site.lock:
                if "roles" in body:
                    usr["role"] = body["roles"][0]
                if "password" in body:
                    usr["pw"] = body["password"]
                    for s in [s for s, n in site.sessions.items() if n == name]:
                        del site.sessions[s]     # a password change destroys the user's sessions
            return self.send(200, {"id": usr["id"]}, **kw)

        def page(self, qs, path, off, stats, iso):
            kw = dict(stats=stats, iso=iso)
            ids = sorted(site.rows)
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


def run_check(mode, extra_env=None):
    site = Site(mode)
    srv = Srv(("127.0.0.1", 0), make_handler(site))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    env = {k: v for k, v in os.environ.items() if k not in ("SPIKE_TOKEN", "A11_EXPECT_RED", "STRICT_SKIPS", "CACHE_EXPECT", "CACHE_ARM_L2")}
    env.update({"B": f"http://127.0.0.1:{srv.server_port}", "ADMIN_PASSWORD": "admin-pw", "SPIKE_TOKEN": TOKEN, "CACHE_CHECK_ONLY_A": "1",
                "A_ISOLATES": "3", "A_WRITES": "6", "A_READERS": "4"})
    env.update(extra_env or {})
    p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "cache_check.py")], env=env, capture_output=True, text=True, timeout=300)
    srv.shutdown()
    return p.returncode, p.stdout + p.stderr


fails = 0


def expect(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ((": " + detail) if (detail and not ok) else ""))
    fails += 0 if ok else 1


def has(out, pat):
    return re.search(pat, out, re.M) is not None


# 1. a correct signal: every A check that can run passes, the rest are named SKIPs
rc, out = run_check("correct")
expect("correct: exit 0", rc == 0, out[-1500:])
for a in ("A1 the cache was live", "A2 at least 3 isolates", "A3 no stale read", "A4 after the write", "A5 a demoted editor", "A6 no lost update", "A8 with the version store removed", "A9 no persistent", "A10 x-oc-off"):
    expect("correct: PASS " + a, has(out, r"^PASS " + re.escape(a)), out[-1500:])
expect("correct: the checks that cannot run say SKIP and why", has(out, r"^SKIP A7 /_pf/wp-cli  .*allowlist") and has(out, r"^SKIP A11  "), out[-800:])
# 2. the A11 mutant: bump off. A3 and A4 (and A6, A8 are not required) go RED; without the expectation the run exits 1
rc, out = run_check("stale")
expect("stale (bump off): exit 1", rc == 1, out[-1500:])
expect("stale: A3 is FAIL", has(out, r"^FAIL A3 "), out[-1500:])
expect("stale: A4 is FAIL", has(out, r"^FAIL A4 "), out[-1500:])
rc, out = run_check("stale", {"A11_EXPECT_RED": "1"})
expect("stale with A11_EXPECT_RED=1: A3 and A4 RED-EXPECTED, A11 PASS, exit 0", rc == 0 and has(out, r"^RED-EXPECTED A3 ") and has(out, r"^RED-EXPECTED A4 ") and has(out, r"^PASS A11 "), out[-1500:])
# 3. A11 on a site that does NOT go red with the bump off: the experiment fails
rc, out = run_check("correct", {"A11_EXPECT_RED": "1"})
expect("correct with A11_EXPECT_RED=1: A11 FAIL (the checks could not fail), exit 1", rc == 1 and has(out, r"^FAIL A11 "), out[-1500:])
# 4. an inert cache (the pq1210 state) is red at A1, not green
rc, out = run_check("inert")
expect("inert cache: A1 is FAIL, exit 1", rc == 1 and has(out, r"^FAIL A1 the cache was live"), out[-1500:])
rc, out = run_check("inert", {"CACHE_EXPECT": "off"})
expect("inert with CACHE_EXPECT=off: A1 is a named SKIP, exit 0", rc == 0 and has(out, r"^SKIP A1  CACHE_EXPECT=off"), out[-1500:])
# 5. a lost update: a stale post object written back is red at A6
rc, out = run_check("stale")
expect("stale: A6 is FAIL (the stale title is written back)", has(out, r"^FAIL A6 "), out[-1500:])
# 6. no operator token: every A check is a named SKIP, never a PASS; STRICT_SKIPS fails it
site = Site("correct"); srv = Srv(("127.0.0.1", 0), make_handler(site)); threading.Thread(target=srv.serve_forever, daemon=True).start()
env = {k: v for k, v in os.environ.items() if k != "SPIKE_TOKEN"}
env.update({"B": f"http://127.0.0.1:{srv.server_port}", "ADMIN_PASSWORD": "admin-pw", "CACHE_CHECK_ONLY_A": "1"})
p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "cache_check.py")], env=env, capture_output=True, text=True, timeout=60)
env["STRICT_SKIPS"] = "1"
p2 = subprocess.run([sys.executable, "-I", os.path.join(HERE, "cache_check.py")], env=env, capture_output=True, text=True, timeout=60)
srv.shutdown()
expect("no SPIKE_TOKEN: 11 named SKIPs, no PASS, exit 0", p.returncode == 0 and p.stdout.count("SKIP A") == 11 and "PASS" not in p.stdout, p.stdout + p.stderr)
expect("no SPIKE_TOKEN with STRICT_SKIPS=1: exit 1", p2.returncode == 1, p2.stdout + p2.stderr)
print("%d failed" % fails)
sys.exit(1 if fails else 0)
