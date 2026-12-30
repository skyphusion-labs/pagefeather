#!/usr/bin/env python3
"""Offline test of serial-flow.py (pq1210, #2101): the HTML nonce extraction against fixtures, and the whole driver against a
stub WordPress on 127.0.0.1 that plants a nonce, a cookie and a password and refuses a request that is not serial, not
logged in, or missing the right nonce. Every output (the CSV, stdout, stderr) is scanned for the planted values. The scrub
and the extractors each have a MUTANT run (a copy of serial-flow.py with that one edit); a mutant that does not turn the test
red fails the test."""
import csv
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "serial-flow.py")
fails = 0
MU = "--mutants" in sys.argv[1:]   # #5050: the mutants run only with --mutants, which CI passes
seen_mutants = []   # every mutant of the list, run or left out


def ok(name, cond):
    global fails
    print("  %s %s" % ("ok  " if cond else "FAIL", name))
    if not cond:
        fails += 1


def load(path):
    spec = importlib.util.spec_from_file_location("serial_flow_under_test", path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


sf = load(SRC)

NONCE_QD, NONCE_TRASH, NONCE_REST = "qdNONCEa1b2c3", "trNONCEd4e5f6", "rsNONCEg7h8i9"
COOKIE_VAL, PASSWORD, TEST_ID = "CKVALplanted9z8y7x6w", "PWplanted-Zk4q81", 77

# ---- fixtures: the HTML the extractors read -------------------------------------------------------------------------
DASH = ('<html><form name="screen" id="adv-settings"><input type="hidden" name="_wpnonce" value="decoyDECOY111"></form>'
        '<form name="post" action="http://x.example/wp-admin/post.php" method="post" id="quick-press" class="initial-form">'
        '<input type="hidden" id="_wpnonce" name="_wpnonce" value="%s" />'
        '<input type="hidden" name="_wp_http_referer" value="/wp-admin/" />'
        '<input type="hidden" name="post_ID" value="%d" id="post_ID" />'
        '<input type="hidden" name="action" id="quickpost-action" value="post-quickdraft-save" />'
        '<input type="text" name="post_title" value="not hidden"><input type="submit" name="save"></form>'
        '<form id="later"><input type="hidden" name="_wpnonce" value="laterDECOY222"></form></html>') % (NONCE_QD, TEST_ID)
EDIT = ('<table><tr><a href="http://x.example/wp-admin/post.php?post=76&amp;action=trash&amp;_wpnonce=otherNONCE000">Trash</a>'
        '<a href="http://x.example/wp-admin/post.php?post=%d&amp;action=edit">Edit</a>'
        '<a href="http://x.example/wp-admin/post.php?post=%d&amp;action=trash&amp;_wpnonce=%s">Trash</a></tr></table>') % (TEST_ID, TEST_ID, NONCE_TRASH)
POSTNEW_MW = '<script>wp.apiFetch.use( wp.apiFetch.createNonceMiddleware( "%s" ) );</script>' % NONCE_REST
POSTNEW_JSON = '<script>var wpApiSettings = {"root":"https:\\/\\/x.example\\/wp-json\\/","nonce":"%s","versionString":"wp\\/v2\\/"};</script>' % NONCE_REST
POSTNEW_ENC = ('<script>var other = {"nonce":"otherNONCE000"}; wp.apiFetch.use(1); var wpApiSettings = JSON.parse( decodeURIComponent( '
               '"%%7B%%22root%%22%%3A%%22x%%22%%2C%%22nonce%%22%%3A%%22%s%%22%%7D" ) );</script>') % NONCE_REST

print("-- extraction from fixtures")
f = sf.hidden_fields(DASH, "quick-press")
ok("quick-press: the hidden fields, the nonce and post id of THAT form (the decoy form's nonce is not taken)",
   f == {"_wpnonce": NONCE_QD, "_wp_http_referer": "/wp-admin/", "post_ID": str(TEST_ID), "action": "post-quickdraft-save"})
ok("quick-press absent: None", sf.hidden_fields("<html><form id='other'></form></html>", "quick-press") is None)
ok("trash link: the nonce for the right post, with &amp; decoded; the other post's link is not taken", sf.trash_nonce(EDIT, TEST_ID) == NONCE_TRASH)
ok("trash link for a post that is not listed: None", sf.trash_nonce(EDIT, 5) is None)
ok("rest nonce from the apiFetch middleware", sf.rest_nonce(POSTNEW_MW) == NONCE_REST)
ok("rest nonce from wpApiSettings JSON", sf.rest_nonce(POSTNEW_JSON) == NONCE_REST)
ok("rest nonce from wpApiSettings URL-encoded (an earlier nonce in the page is not taken)", sf.rest_nonce(POSTNEW_ENC) == NONCE_REST)
ok("rest nonce absent: None", sf.rest_nonce("<html>no api here, nonce: abcdef123456</html>") is None)
ok("scrub_path: no query, no fragment, ids templated",
   sf.scrub_path("/wp-admin/post.php?post=77&action=trash&_wpnonce=%s" % NONCE_TRASH) == "/wp-admin/post.php"
   and sf.scrub_path("/wp-json/wp/v2/posts/91?force=true") == "/wp-json/wp/v2/posts/{id}"
   and sf.scrub_path("/wp-admin/?x=1#frag") == "/wp-admin/"
   and sf.scrub_path("/a b") == "/?")


# ---- the stub WordPress ---------------------------------------------------------------------------------------------
class Stub:
    def __init__(self, break_step=None, login_cookie=True, rest_id=91, dash_loc=None):
        self.log, self.inflight, self.max_inflight, self.lock, self.break_step = [], 0, 0, threading.Lock(), break_step
        self.login_cookie, self.rest_id, self.dash_loc = login_cookie, rest_id, dash_loc
        self.bad = []   # requests the driver should never make


def make_handler(st):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _cookies(self):
            out = {}
            for part in (self.headers.get("Cookie") or "").split(";"):
                if "=" in part:
                    k, v = part.strip().split("=", 1)
                    out[k] = v
            return out

        def _logged(self):
            return self._cookies().get("wordpress_logged_in_abc") == COOKIE_VAL

        def _send(self, code, body=b"", extra=()):
            self.send_response(code)
            for k, v in extra:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _handle(self, method):
            t0 = time.monotonic()
            with st.lock:
                st.inflight += 1
                st.max_inflight = max(st.max_inflight, st.inflight)
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n else b""
                u = urllib.parse.urlsplit(self.path)
                q = urllib.parse.parse_qs(u.query)
                step, code, resp, extra = None, 404, b"", ()
                if method == "POST" and u.path == "/wp-login.php":
                    f = urllib.parse.parse_qs(body.decode())
                    step = "login"
                    if self._cookies().get("wordpress_test_cookie") and f.get("log") == ["admin"] and f.get("pwd") == [PASSWORD]:
                        code, extra = 302, [("Set-Cookie", "wordpress_test_cookie=deleted; path=/"), ("Location", "/wp-admin/")]
                        if st.login_cookie:
                            extra.append(("Set-Cookie", "wordpress_logged_in_abc=%s; path=/; HttpOnly" % COOKIE_VAL))
                    else:
                        code = 200
                elif not self._logged():
                    code, extra = 302, [("Location", "/wp-login.php")]
                elif method == "GET" and u.path == "/wp-admin/":
                    step, code, resp = "dashboard", 200, DASH.encode()
                    if st.dash_loc:
                        code, resp, extra = 302, b"", [("Location", st.dash_loc)]
                elif method == "POST" and u.path == "/wp-admin/post.php" and not u.query:
                    f = urllib.parse.parse_qs(body.decode())
                    step = "quickdraft"
                    good = f.get("_wpnonce") == [NONCE_QD] and f.get("post_ID") == [str(TEST_ID)] and f.get("action") == ["post-quickdraft-save"] and f.get("title")
                    code, extra = (302, [("Location", "/wp-admin/")]) if good else (403, ())
                elif method == "GET" and u.path == "/wp-admin/edit.php":
                    step, code, resp = "edit_list", 200, EDIT.encode()
                elif method == "GET" and u.path == "/wp-admin/post.php":
                    step = "trash"
                    good = q.get("_wpnonce") == [NONCE_TRASH] and q.get("post") == [str(TEST_ID)] and q.get("action") == ["trash"]
                    code, extra = (302, [("Location", "/wp-admin/edit.php?trashed=1")]) if good else (403, ())
                elif method == "GET" and u.path == "/wp-admin/post-new.php":
                    step, code, resp = "post_new", 200, POSTNEW_MW.encode()
                elif method == "POST" and u.path == "/wp-json/wp/v2/posts":
                    step = "rest_save"
                    j = json.loads(body.decode() or "{}")
                    good = self.headers.get("X-WP-Nonce") == NONCE_REST and j.get("status") == "draft"
                    code, resp = (201, json.dumps({"id": st.rest_id, "status": "draft"}).encode()) if good else (403, b"{}")
                elif method == "DELETE" and u.path == "/wp-json/wp/v2/posts/91":
                    step = "rest_delete"
                    good = self.headers.get("X-WP-Nonce") == NONCE_REST and q.get("force") == ["true"]
                    code, resp = (200, b"{}") if good else (403, b"{}")
                if step is None and code == 404:
                    st.bad.append((method, u.path))
                if step == st.break_step:
                    code = 500
                self._send(code, resp, extra)
                st.log.append((step, method, t0, time.monotonic()))
            finally:
                with st.lock:
                    st.inflight -= 1

        def do_GET(self):
            self._handle("GET")

        def do_POST(self):
            self._handle("POST")

        def do_DELETE(self):
            self._handle("DELETE")

    return H


def serve(st):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(st))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def drive(script, st, rounds, sleep_ms, out, password=PASSWORD):
    srv = serve(st)
    try:
        env = dict(os.environ, B="http://127.0.0.1:%d" % srv.server_address[1], ADMIN_PASSWORD=password)
        p = subprocess.run([sys.executable, "-I", script, "--out", out, "--rounds", str(rounds), "--sleep-ms", str(sleep_ms)],
                           env=env, capture_output=True, text=True, timeout=120)
    finally:
        srv.shutdown()
    return p


def leaked(*texts):
    blob = "\n".join(texts)
    return [v for v in (NONCE_QD, NONCE_TRASH, NONCE_REST, COOKIE_VAL, PASSWORD, "wordpress_logged_in", "wp-login.php?", "_wpnonce", "X-WP-Nonce") if v in blob]


tmp = tempfile.mkdtemp(prefix="serial-flow-test.")

print("-- the whole driver against the stub, default 300 ms sleep, 2 rounds")
out = os.path.join(tmp, "a.csv")
st = Stub()
p = drive(SRC, st, 2, 300, out)
rows = open(out).read().splitlines()
ok("exit 0 (stderr: %s)" % p.stderr.strip()[:80], p.returncode == 0)
ok("a header, a login and 7 steps in each of 2 rounds = 16 lines", len(rows) == 16 and rows[0] == "round,step,method,path,status,wall_ms")
want = ["dashboard", "quickdraft", "edit_list", "trash", "post_new", "rest_save", "rest_delete"]
ok("the steps run in order, each round", [r.split(",")[1] for r in rows[2:9]] == want and [r.split(",")[1] for r in rows[9:]] == want)
ok("paths carry no query and the REST id is {id}", rows[5].split(",")[3] == "/wp-admin/post.php" and rows[8].split(",")[3] == "/wp-json/wp/v2/posts/{id}" and not any("?" in r for r in rows))
ok("the statuses are the expected ones", [r.split(",")[4] for r in rows[1:9]] == ["302", "200", "302", "200", "302", "200", "201", "200"])
ok("wall ms is a number on every row", all(float(r.split(",")[5]) >= 0 for r in rows[1:]))
ok("one request at a time (max in flight 1) and no request the driver should not make (no asset, no extra page)", st.max_inflight == 1 and not st.bad)
gaps = [st.log[i][2] - st.log[i - 1][3] for i in range(1, len(st.log))]
ok("at least 250 ms between one reply and the next request (the 300 ms sleep; min gap %.0f ms)" % (min(gaps) * 1000), min(gaps) >= 0.25)
ok("no nonce, cookie, password or query in the CSV, stdout or stderr", not leaked("\n".join(rows), p.stdout, p.stderr))
ok("the CSV file is mode 600", oct(os.stat(out).st_mode & 0o777) == "0o600")

print("-- a failing step: exit 1, names the step, no value in the output")
for brk in ("rest_save", "dashboard", "trash"):
    out = os.path.join(tmp, "f-%s.csv" % brk)
    p = drive(SRC, Stub(break_step=brk), 1, 0, out)
    rows = open(out).read().splitlines()
    ok("%s answers 500: exit 1, stderr names step %s and HTTP 500, no planted value" % (brk, brk if brk != "trash" else "trash"),
       p.returncode == 1 and ("step %s" % brk) in p.stderr and "HTTP 500" in p.stderr and not leaked("\n".join(rows), p.stdout, p.stderr))
    ok("%s: the row of the failed request is in the CSV, with status 500" % brk, rows[-1].split(",")[1] == brk and rows[-1].split(",")[4] == "500")
print("-- a 3xx names WHERE it goes: the path and the NAMES of the query keys, never a value (#2116, #2382)")
PLANT = "PLANTEDvalue9Zk3"
PLANT2 = "Zk3PLANTEDvalue9"
PLANT3 = "resetvalue"   # no digit, under 12 characters: only the no-= and the strict-key guards can stop it
LOC = "/wp-admin/upgrade.php?_wp_http_referer=%s&step=1&redirect_to=http%%3A%%2F%%2Fx.invalid%%2F%s" % (PLANT, PLANT)
out = os.path.join(tmp, "r1.csv")
p = drive(SRC, Stub(dash_loc=LOC), 1, 0, out)
ok("a dashboard 302: exit 1, stderr names the Location path and the key names",
   p.returncode == 1 and "HTTP 302, expected 200, redirect to /wp-admin/upgrade.php keys=_wp_http_referer,step,redirect_to" in p.stderr)
ok("a planted value in the Location query never prints (stdout, stderr, CSV)", PLANT not in p.stdout + p.stderr + open(out).read() and "x.invalid" not in p.stderr)
p = drive(SRC, Stub(dash_loc="/wp-login.php?redirect_to=%s&reauth=1" % PLANT), 1, 0, os.path.join(tmp, "r2.csv"))
ok("a login bounce reads as a login bounce, with its key names", "redirect to /wp-login.php keys=redirect_to,reauth" in p.stderr and PLANT not in p.stderr)
p = drive(SRC, Stub(dash_loc="https://evil.invalid/%s?k=%s" % (PLANT, PLANT)), 1, 0, os.path.join(tmp, "r3.csv"))
ok("a Location on another host says only 'other host'", "redirect to other host" in p.stderr and PLANT not in p.stderr and "evil" not in p.stderr)
p = drive(SRC, Stub(dash_loc="/wp-admin/x.php?" + "&".join("k%d=v" % i for i in range(20)) + "&" + "L" * 300 + "=v"), 1, 0, os.path.join(tmp, "r4.csv"))
ok("at most 6 key names, each cut at 24 characters", "keys=k0,k1,k2,k3,k4,k5" in p.stderr and "k6" not in p.stderr and "L" * 25 not in p.stderr)
p = drive(SRC, Stub(dash_loc="/reset/%s/x.php" % PLANT2), 1, 0, os.path.join(tmp, "r5.csv"))
ok("a token-like path segment prints as {x}, the value never", "redirect to /reset/{x}/x.php" in p.stderr and PLANT2 not in p.stderr)
p = drive(SRC, Stub(dash_loc="/a/" + "b" * 200), 1, 0, os.path.join(tmp, "r6.csv"))
ok("an over-long path segment prints as {x}", "redirect to /a/{x}" in p.stderr and "b" * 25 not in p.stderr)
p = drive(SRC, Stub(dash_loc="/" + "/".join(["abc"] * 40)), 1, 0, os.path.join(tmp, "r7.csv"))
ok("the path is cut at 80 characters", p.stderr.split("redirect to ", 1)[1].split(" keys=")[0].strip().__len__() <= 80)
p = drive(SRC, Stub(dash_loc="/p?%s&ok=1" % PLANT3), 1, 0, os.path.join(tmp, "r8.csv"))
ok("a query part with no raw = is skipped (a bare ?value)", "keys=ok" in p.stderr and PLANT3 not in p.stderr)
p = drive(SRC, Stub(dash_loc="/p?kx%%3D%s=1&ok=1" % PLANT3), 1, 0, os.path.join(tmp, "r9.csv"))
ok("an encoded = in a key name skips the key, never strips it into the name", "keys=ok" in p.stderr and PLANT3 not in p.stderr and "kxreset" not in p.stderr)
p = drive(SRC, Stub(dash_loc="/p?%s=1&ok=1" % PLANT2), 1, 0, os.path.join(tmp, "r10.csv"))
ok("a key that looks like a token is skipped", "keys=ok" in p.stderr and PLANT2 not in p.stderr)
p = drive(SRC, Stub(), 1, 0, os.path.join(tmp, "bad-pw.csv"), password="notThePassword")
ok("a wrong password: exit 1, step login, the password is not in the output", p.returncode == 1 and "login" in p.stderr and "notThePassword" not in p.stdout + p.stderr)

def safe_missing_cookie(script, out):
    p = drive(script, Stub(login_cookie=False), 1, 0, out)
    return p.returncode == 1 and p.stderr.startswith("serial-flow: FAILED: step login: no logged-in cookie") and not leaked(open(out).read(), p.stdout, p.stderr)


class NoAnswer:
    def __init__(self, *_args, **_kwargs):
        pass

    def request(self, *_args, **_kwargs):
        raise OSError(PASSWORD)

    def close(self):
        pass


def safe_no_answer(mod):
    out = io.StringIO()
    session = mod.Session("http://127.0.0.1", 0, csv.writer(out), out.flush)
    session.conn_cls = NoAnswer
    try:
        session.request(1, "dashboard", "GET", "/wp-admin/")
    except mod.Fail as error:
        return str(error) == "round 1 step dashboard: no answer (OSError)" and not leaked(out.getvalue(), str(error))
    return False


ok("a 302 without a logged-in cookie stops with a safe login message", safe_missing_cookie(SRC, os.path.join(tmp, "no-cookie.csv")))
ok("an unanswered request names only the exception class", safe_no_answer(sf))
out = os.path.join(tmp, "bad-rest-id.csv")
p = drive(SRC, Stub(rest_id=float("inf")), 1, 0, out)
def source_line(text):
    with open(SRC) as src:
        return next(n for n, line in enumerate(src, 1) if text in line)


def failure_at(result, kind, source, filename="serial-flow.py"):
    expected = "serial-flow: FAILED: %s at %s:%d" % (kind, filename, source_line(source))
    return result.returncode == 1 and result.stderr.strip() == expected and not leaked(result.stdout, result.stderr)


ok("an unexpected REST id error reports the innermost source line",
   failure_at(p, "OverflowError", "new_id = int(") and not leaked(open(out).read()))

print("-- usage")
base_env = dict(os.environ, B="http://127.0.0.1:9", ADMIN_PASSWORD="x")
for args, why in (([ "--rounds", "0"], "rounds 0"), (["--rounds", "51"], "rounds 51"), (["--sleep-ms", "9999"], "sleep 9999")):
    r = subprocess.run([sys.executable, "-I", SRC, "--out", os.path.join(tmp, "u.csv")] + args, env=base_env, capture_output=True, text=True)
    ok("%s is refused with exit 2" % why, r.returncode == 2)
r = subprocess.run([sys.executable, "-I", SRC, "--out", os.path.join(tmp, "u.csv")], env=dict(base_env, B="http://example.com"), capture_output=True, text=True)
ok("plain http to a non-loopback host is refused (the password would cross in clear): exit 2", r.returncode == 2)
r = subprocess.run([sys.executable, "-I", SRC, "--out", os.path.join(tmp, "u.csv")], env={k: v for k, v in base_env.items() if k != "ADMIN_PASSWORD"}, capture_output=True, text=True)
ok("no ADMIN_PASSWORD: exit 2", r.returncode == 2)
r = subprocess.run([sys.executable, "-I", SRC, "--out", os.path.join(tmp, PASSWORD, "u.csv")], env=base_env, capture_output=True, text=True)
ok("a CSV open failure reports its source line without the path from the error",
   failure_at(r, "FileNotFoundError", "fd = os.open("))


def mutant(name, old, new):
    seen_mutants.append(name)
    if not MU:
        return None
    s = open(SRC).read()
    if s.count(old) != 1:
        ok("MUTANT %s: the edit applied" % name, False)
        return None
    path = os.path.join(tmp, "mut-%s.py" % name)
    open(path, "w").write(s.replace(old, new))
    return path


print("-- mutants: each scrub and extractor, removed, turns an assertion red")
m = mutant("scrub", 'self.writer.writerow([rnd, step, method, scrub_path(target), status, "%.1f" % ms])',
           'self.writer.writerow([rnd, step, method, target, status, "%.1f" % ms])')
if m:
    out = os.path.join(tmp, "m1.csv")
    p = drive(m, Stub(), 1, 0, out)
    ok("MUTANT the CSV writes the request target: the trash nonce LEAKS into the CSV (the scrub test can go red)", NONCE_TRASH in open(out).read())
m = mutant("failmsg", 'raise Fail("round %d step %s: HTTP %d, expected %s%s" % (rnd, step, status, "/".join(str(x) for x in expect), go))',
           'raise Fail("round %d step %s: HTTP %d, target %s" % (rnd, step, status, target))')
if m:
    out = os.path.join(tmp, "m2.csv")
    p = drive(m, Stub(break_step="trash"), 1, 0, out)
    ok("MUTANT the failure message carries the target: the nonce LEAKS to stderr", bool(leaked(p.stderr)))
m = mutant("loc-values", 'out + (" keys=" + ",".join(keys[:6]) if keys else "")', 'out + ("?" + u.query)')
if m:
    p = drive(m, Stub(dash_loc=LOC), 1, 0, os.path.join(tmp, "m5.csv"))
    ok("MUTANT the Location query is printed: the planted value LEAKS to stderr (the no-value test can go red)", PLANT in p.stderr)
m = mutant("loc-host", 'return "other host"', 'return location')
if m:
    p = drive(m, Stub(dash_loc="https://evil.invalid/%s?k=%s" % (PLANT, PLANT)), 1, 0, os.path.join(tmp, "m6.csv"))
    ok("MUTANT another host is printed whole: the planted value LEAKS (the host test can go red)", PLANT in p.stderr)
m = mutant("loc-nokey", 'out + (" keys=" + ",".join(keys[:6]) if keys else "")', 'out')
if m:
    p = drive(m, Stub(dash_loc=LOC), 1, 0, os.path.join(tmp, "m7.csv"))
    ok("MUTANT the key names dropped: the key-name assertion goes red", "keys=_wp_http_referer" not in p.stderr)
m = mutant("loc-seg", '"{x}" if _tokenish(seg) else seg', 'seg')
if m:
    p = drive(m, Stub(dash_loc="/reset/%s/x.php" % PLANT2), 1, 0, os.path.join(tmp, "m8.csv"))
    ok("MUTANT no segment mark: the planted path segment LEAKS (the segment test can go red)", PLANT2 in p.stderr)
m = mutant("loc-cut", ".split(\"/\"))[:80]", ".split(\"/\"))")
if m:
    p = drive(m, Stub(dash_loc="/" + "/".join(["abc"] * 40)), 1, 0, os.path.join(tmp, "m9.csv"))
    ok("MUTANT no 80 cut: a long path prints whole (the cut test can go red)", len(p.stderr.split("redirect to ", 1)[1].split(" keys=")[0].strip()) > 80)
m = mutant("loc-noeq", '        if "=" not in part:\n            continue\n', "")
if m:
    p = drive(m, Stub(dash_loc="/p?%s&ok=1" % PLANT3), 1, 0, os.path.join(tmp, "m10.csv"))
    ok("MUTANT a part without = is kept: the bare value LEAKS as a key name", PLANT3 in p.stderr)
m = mutant("loc-strip", 'if not re.fullmatch(r"[A-Za-z0-9_.-]+", k) or _tokenish(k) or k in keys:', 'k = re.sub(r"[^A-Za-z0-9_.-]", "", k)\n        if _tokenish(k) or k in keys:')
if m:
    p = drive(m, Stub(dash_loc="/p?kx%%3D%s=1&ok=1" % PLANT3), 1, 0, os.path.join(tmp, "m11.csv"))
    ok("MUTANT a bad key is stripped, not skipped: the value LEAKS through the encoded =", "kxreset" in p.stderr)
m = mutant("loc-keytoken", "or _tokenish(k) or k in keys:", "or k in keys:")
if m:
    p = drive(m, Stub(dash_loc="/p?%s=1&ok=1" % PLANT2), 1, 0, os.path.join(tmp, "m12.csv"))
    ok("MUTANT no token rule on keys: a token-like key LEAKS", PLANT2 in p.stderr)
m = mutant("cookie", 'self.writer.writerow([rnd, step, method, scrub_path(target), status, "%.1f" % ms])',
           'self.writer.writerow([rnd, step, method, scrub_path(target), status, "%.1f" % ms, h.get("Cookie")])')
if m:
    out = os.path.join(tmp, "m3.csv")
    drive(m, Stub(), 1, 0, out)
    ok("MUTANT the Cookie header is written: the cookie LEAKS into the CSV", COOKIE_VAL in open(out).read())
m = mutant("nosleep", "        time.sleep(self.sleep_s)\n", "")
if m:
    st = Stub()
    drive(m, st, 1, 300, os.path.join(tmp, "m4.csv"))
    gaps = [st.log[i][2] - st.log[i - 1][3] for i in range(1, len(st.log))]
    ok("MUTANT the sleep removed: the gap check goes red (min gap %.0f ms)" % (min(gaps) * 1000), min(gaps) < 0.25)
m = mutant("formid", 'self.inside = a.get("id") == self.form_id', 'self.inside = True')
if m:
    mod = load(m)
    ok("MUTANT every form is the quick-press form: the decoy nonce is taken (the form-id test can go red)", mod.hidden_fields(DASH, "quick-press")["_wpnonce"] != NONCE_QD)
m = mutant("trashpost", 'q.get("post") == [str(post_id)] and ', "")
if m:
    mod = load(m)
    ok("MUTANT the post id is not matched: another post's trash link is taken", mod.trash_nonce(EDIT, TEST_ID) != NONCE_TRASH)
m = mutant("no-answer-message", "err = type(e).__name__", "err = repr(e)")
if m:
    ok("MUTANT an exception message fails the no-answer output check", not safe_no_answer(load(m)))
m = mutant("no-cookie-password", 'a login challenge is on)")', 'a login challenge is on): " + password)')
if m:
    ok("MUTANT a password in the no-cookie message fails the login output check", not safe_missing_cookie(m, os.path.join(tmp, "no-cookie-mutant.csv")))

m = mutant("no-location", 'print("serial-flow: FAILED: %s at %s:%d" % (type(e).__name__, filename, frame.tb_lineno), file=sys.stderr)',
           'print("serial-flow: FAILED: %s" % type(e).__name__, file=sys.stderr)')
if m:
    r = subprocess.run([sys.executable, "-I", m, "--out", os.path.join(tmp, PASSWORD, "u.csv")],
                       env=base_env, capture_output=True, text=True)
    ok("MUTANT the class alone fails the source location check",
       r.returncode == 1 and not failure_at(r, "FileNotFoundError", "fd = os.open(", os.path.basename(m)))

print(("mutants: ran %d of %d in the list" % (len(seen_mutants), len(seen_mutants))) if MU else "mutants: left out %d (run with --mutants)" % len(seen_mutants))
import shutil
shutil.rmtree(tmp, ignore_errors=True)
print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
