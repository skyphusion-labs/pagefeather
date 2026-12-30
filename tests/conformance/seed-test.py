#!/usr/bin/env python3
"""#759: seed.py refuses a site that is not a throwaway, BEFORE any write. No site: a stub on 127.0.0.1.
  1. no marker (pf-conformance/v1/throwaway answers 404): exit 2, named, and no request but GETs;
  2. a marker that names another host: exit 2, the same;
  3. a marker with throwaway false: exit 2;
  4. localhost without SEED_ALLOW_LOCAL=1: refused like any unmarked site (1 covers it on 127.0.0.1);
  5. the right marker but a login that fails: exit 2 "cannot log in", and the only POST is the login form.
  6. --theme: activation_nonce finds the link's nonce in each escaping (&, &amp;, \\u0026), and none for a theme
     that is not on the page or a slug that only shares a prefix.
The full seed (every item set and checked, and a reseed) is verified against a real local site; see the PR.
  7. the block email editor option starts at yes. The seed writes no. The read-back is no (#916).
     A wc-admin 403 on that option still passes when wc/v3 is no.
     The same 403 still fails when wc/v3 stays yes.
  8. a gutenberg-test-plugins plugin left active (a spec that stopped mid-run) is deactivated and read back; a
     deactivation that does not stick fails the seed.
  9. #924: every failed form login attempt (admin retries and the customer), at wp-login.php or at rest-nonce, is
     recorded in seed.json with its step, the status and the engine headers, and its body is scrubbed. The admin
     check keeps every attempt's reason (login_whys).
  10. SEED_NO_WOO=1 on a WordPress-only site: no WooCommerce request, no customer, the items named as skipped; the
       same statement on a site that has wc/v3 fails.
  11. #1151: after a wp run, revoke-all has killed Basic. The form login still works. The creds password
      on wc-cleanup/v1/reset is 401. The seed mints a new application password first, then resets with
      that password, still before any content step. As soon as the reset answers, the seed revokes that
      password (DELETE of its uuid). Nothing named conformance-reset-* remains. A failed revoke stops the seed.
Run: python3 -I tests/conformance/seed-test.py
"""
import atexit, hashlib, json, os, re, shutil, subprocess, sys, tempfile, threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
SEED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "seed.py")
FAKE_IMAGE = b"\x89PNG\r\n\x1a\n stub image for seed-test"
FAKE_BLOB = hashlib.sha1(b"blob %d\0" % len(FAKE_IMAGE) + FAKE_IMAGE).hexdigest()
# #4703: seed.py takes the blob shas from pins.env beside it and has no override. So the whole runs use a COPY of seed.py
# whose pins.env names the stub image; the real pins are judged on their own below.
REAL_SEED = SEED
PINS = open(os.path.join(os.path.dirname(SEED), "pins.env")).read()
FAKE_DIR = tempfile.mkdtemp(prefix="seed-test-pins-")
atexit.register(shutil.rmtree, FAKE_DIR, True)
shutil.copy(SEED, FAKE_DIR)
with open(os.path.join(FAKE_DIR, "pins.env"), "w") as _f:
    _f.write(re.sub(r'(?m)^WC_IMAGE_BLOBS=.*$', 'WC_IMAGE_BLOBS="%s %s %s"' % ((FAKE_BLOB,) * 3), PINS))
SEED = os.path.join(FAKE_DIR, "seed.py")
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + str(detail)[:300]))
    if not ok:
        fails.append(name)
class H(BaseHTTPRequestHandler):
    marker = None; seen = None
    login_answer = None  # what a login POST gets: None a 200 form, "drop" no answer at all, else (status, headers)
    nonce_answer = None  # with it the login POST is a 302 and rest-nonce gets (status, headers)
    doc = None           # seed.json of the last run(), or None
    def log_message(self, *a): pass
    def reply(self, code, body=b"", ctype="text/html"):
        self.send_response(code); self.send_header("content-type", ctype); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        self.seen.append(("GET", self.path))
        if "pf-conformance/v1/throwaway" in self.path and self.marker is not None:
            return self.reply(200, json.dumps(self.marker).encode(), "application/json")
        if "action=rest-nonce" in self.path and self.nonce_answer:
            return self.planted(*self.nonce_answer)
        self.reply(404 if "rest_route" in self.path else 200, b"<html>login</html>")
    def planted(self, code, headers):
        body = b"private-body-4937 db.internal.example"
        self.send_response(code)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("set-cookie", "wordpress_logged_in=private-cookie-4937")
        self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0); self.rfile.read(n)
        self.seen.append(("POST", self.path))
        if self.login_answer == "drop":
            self.close_connection = True
            return
        if self.nonce_answer:
            return self.planted(302, {"location": "/wp-admin/"})
        if self.login_answer:
            return self.planted(*self.login_answer)
        self.reply(200, b"<html>login error</html>")  # a failed login answers 200 with the form
    do_PUT = do_DELETE = do_POST
def run(marker, extra_env=None):
    seen = []
    H.marker, H.seen = marker, seen
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    out = os.path.join(os.environ.get("TMPDIR", "/tmp"), "seed-test-%d" % os.getpid())
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "B": "http://127.0.0.1:%d" % srv.server_address[1], "ADMIN_PASSWORD": "x"}
    env.update(extra_env or {})
    p = subprocess.run([sys.executable, "-I", SEED, out], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
    srv.shutdown()
    try:
        with open(os.path.join(out, "seed.json")) as f:
            H.doc = json.load(f)
    except (OSError, ValueError):
        H.doc = None
    for f in ("creds.env", "seed.json"):
        try: os.remove(os.path.join(out, f))
        except OSError: pass
    try: os.rmdir(out)
    except OSError: pass
    return p, seen
writes = lambda seen: [x for x in seen if x[0] != "GET"]
p, seen = run(None)
check("no marker: exit 2, named", p.returncode == 2 and "has no throwaway marker" in p.stderr, (p.returncode, p.stderr[-200:]))
check("  and nothing but GETs (no write)", not writes(seen), writes(seen))
p, seen = run({"throwaway": True, "host": "ggc.sh"})
check("a marker naming another host: exit 2", p.returncode == 2 and "has no throwaway marker" in p.stderr and not writes(seen), (p.returncode, writes(seen)))
p, seen = run({"throwaway": False, "host": "127.0.0.1"})
check("a marker with throwaway false: exit 2", p.returncode == 2 and not writes(seen), (p.returncode, writes(seen)))
p, seen = run({"throwaway": True, "host": "127.0.0.1"})
w = writes(seen)
check("the right marker, a failed login: exit 2, cannot log in", p.returncode == 2 and "cannot log in" in p.stderr, (p.returncode, p.stderr[-200:]))
check("  and the only write was the login form", w == [("POST", "/wp-login.php")], w)
p, seen = run(None, {"SEED_ALLOW_LOCAL": "1"})
check("127.0.0.1 with SEED_ALLOW_LOCAL=1 passes the gate (then stops at the login)", p.returncode == 2 and "cannot log in" in p.stderr, (p.returncode, p.stderr[-200:]))
# #4937: a refusal leaves a small seed.json: closed words, the HTTP status and the engine headers. Never a secret or a body.
MARK = {"throwaway": True, "host": "127.0.0.1"}
def refused(login_answer=None, nonce_answer=None, marker=MARK):
    H.login_answer, H.nonce_answer = login_answer, nonce_answer
    p, _seen = run(marker, {"ADMIN_PASSWORD": "Pw-4937-planted"})  # gitleaks:allow (a fake value that the test plants)
    H.login_answer = H.nonce_answer = None
    return p, H.doc
def clean(doc):
    text = json.dumps(doc)
    return set(doc or {}) == {"refused"} and not any(w in text for w in ("Pw-4937", "private-", "db.internal", "wordpress_logged_in", "?", "127.0.0.1"))
for label, kw, want in (
    ("a login POST with no answer", {"login_answer": "drop"},
     {"reason": "no-answer", "step": "wp-login", "status": 0}),
    ("a 500 with x-isolate-reset", {"login_answer": (500, {"x-isolate-reset": "memory", "x-pf-call": "call-4937"})},
     {"reason": "not-a-redirect", "step": "wp-login", "status": 500, "headers": {"x-isolate-reset": "memory"}}),
    ("a 503 with x-overloaded", {"login_answer": (503, {"x-overloaded": "1"})},
     {"reason": "not-a-redirect", "step": "wp-login", "status": 503, "headers": {"x-overloaded": "1"}}),
    ("a 500 with x-platform-error on rest-nonce", {"nonce_answer": (500, {"x-platform-error": "internal"})},
     {"reason": "no-nonce", "step": "rest-nonce", "status": 500, "headers": {"x-platform-error": "internal"}}),
    ("an engine header with a host name in it", {"login_answer": (500, {"x-sql-failure": "db.internal.example", "x-write-loss": "none"})},
     {"reason": "not-a-redirect", "step": "wp-login", "status": 500, "headers": {"x-sql-failure": "other", "x-write-loss": "none"}}),
    ("no throwaway marker", {"marker": None},
     {"reason": "no-throwaway-marker", "step": "marker", "status": 404}),
):
    p, doc = refused(**kw)
    check("#4937 %s: exit 2, and seed.json says why" % label, p.returncode == 2 and (doc or {}).get("refused") == want, (p.returncode, doc, p.stderr[-200:]))
    check("#4937 %s: seed.json holds no password, cookie, body, host or query" % label, clean(doc), doc)

# 6. --theme: the activation link, in every escaping themes.php can carry it (joan's review of #819)
import importlib.util
_spec = importlib.util.spec_from_file_location("seed_under_test", SEED); _seed = importlib.util.module_from_spec(_spec)
_argv = sys.argv; sys.argv = ["seed.py"]; _spec.loader.exec_module(_seed); sys.argv = _argv
q = "themes.php?action=activate{a}stylesheet={s}{a}_wpnonce=0a1b2c3d4e"
for label, a in (("plain &", "&"), ("&amp;", "&amp;"), ("JSON \\u0026", "\\u0026")):
    page = ('<a href="' + q.format(a=a, s="twentytwentythree") + '">Activate</a>').encode()
    check("activation_nonce: " + label, _seed.activation_nonce(page, "twentytwentythree") == "0a1b2c3d4e", _seed.activation_nonce(page, "twentytwentythree"))
page = ('"actions":{"activate":"' + q.format(a="\\u0026", s="twentytwentyone") + '"}').encode()
check("activation_nonce: a theme not on the page gives None", _seed.activation_nonce(page, "twentytwentythree") is None)
check("activation_nonce: a prefix slug does not match", _seed.activation_nonce(page, "twentytwenty") is None)
check("activation_nonce: an empty page gives None", _seed.activation_nonce(b"", "twentytwentythree") is None)
check("first_published_link: empty list", _seed.first_published_link([]) == "")
check("first_published_link: missing link", _seed.first_published_link([{}]) == "")
check("first_published_link: first link", _seed.first_published_link([{"link": "https://ex/a"}]) == "https://ex/a")
check("first_published_link: not a list", _seed.first_published_link(None) == "")
check("settings_timezone: timezone key", _seed.settings_timezone({"timezone": "America/Detroit"}) == "America/Detroit")
check("settings_timezone: timezone_string fallback", _seed.settings_timezone({"timezone_string": "America/Detroit"}) == "America/Detroit")
check("settings_timezone: prefer timezone", _seed.settings_timezone({"timezone": "America/Detroit", "timezone_string": "UTC"}) == "America/Detroit")
check("settings_timezone: empty", _seed.settings_timezone({}) == "")
check("settings_timezone: not a dict", _seed.settings_timezone(None) == "")


for label, prefs, want in (
    ("dismissed dict", {"core/edit-post": {"welcomeGuide": False}}, True),
    ("still shown", {"core/edit-post": {"welcomeGuide": True}}, False),
    ("JSON string", '{"core/edit-post":{"welcomeGuide":false}}', True),
    ("bad JSON", "not-json", False),
):
    check("welcome_guide_dismissed: " + label, _seed.welcome_guide_dismissed(prefs) is want, prefs)

# 7. #916: a stored yes must not survive the seed. Woo's default is no.
import base64, urllib.parse
EMAIL_OPT = "woocommerce_feature_block_email_editor_enabled"
check("email option name matches the seed", EMAIL_OPT == _seed.EMAIL_EDITOR_OPT)

hidden = {"code": "woocommerce_rest_cannot_view", "data": {"status": 403}}
check("email_editor_option_ok: wc/v3 no and wc-admin no", _seed.email_editor_option_ok({"value": "no"}, 200, {EMAIL_OPT: "no"}) is True)
check("email_editor_option_ok: wc/v3 no and wc-admin 403", _seed.email_editor_option_ok({"value": "no"}, 403, hidden) is True)
check("email_editor_option_ok: wc/v3 yes and wc-admin 403", _seed.email_editor_option_ok({"value": "yes"}, 403, hidden) is False)
check("email_editor_option_ok: wc/v3 no and wc-admin yes", _seed.email_editor_option_ok({"value": "no"}, 200, {EMAIL_OPT: "yes"}) is False)
check("email_editor_option_ok: other 403 is not a skip", _seed.email_editor_option_ok({"value": "no"}, 403, {"code": "rest_forbidden"}) is False)

STORE_PAGE_IDS = (
    ("woocommerce_shop_page_id", 11, "shop"),
    ("woocommerce_cart_page_id", 12, "cart"),
    ("woocommerce_checkout_page_id", 13, "checkout"),
    ("woocommerce_myaccount_page_id", 14, "my-account"),
)
PLUGINS = (
    "woocommerce-e2e-test-helper/woocommerce-e2e-test-helper",
    "woocommerce-cleanup/woocommerce-cleanup",
    "wp-mail-logging/wp-mail-logging",
    "wc-email-template-sync-test-helper/wc-email-template-sync-test-helper",
)

class Site(BaseHTTPRequestHandler):
    state = None
    def log_message(self, *a):
        pass
    def reply(self, code, body=b"", ctype="application/json"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        if code in (302, 303):
            self.send_header("location", "/wp-admin/")
        self.end_headers()
        self.wfile.write(body)
    def _json(self, code, obj, headers=None):
        if not headers:
            return self.reply(code, json.dumps(obj).encode())
        return self._fail({"status": code, "headers": headers, "body": obj})
    def _fail(self, f):
        code = Site.state.get("customer_pw") if f.get("echo_password") else f.get("code")
        body = json.dumps({"code": code, "message": "private words db.internal.example %s" % code}).encode()
        if "body" in f:
            body = json.dumps(f["body"]).encode()
        self.send_response(f["status"])
        for hk, hv in f.get("headers", {}).items():
            self.send_header(hk, hv)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def _body(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n) if n else b""
        try:
            return json.loads(raw.decode() or "null")
        except ValueError:
            return None
    def _route(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query, keep_blank_values=True)
        return (q.get("rest_route") or [""])[0], q
    def _basic(self):
        auth = self.headers.get("Authorization") or ""
        if not auth.startswith("Basic "):
            return None
        try:
            raw = base64.b64decode(auth.split(" ", 1)[1]).decode()
            user, pw = raw.split(":", 1)
        except Exception:
            return False
        return pw == self.state["app_pw"] and user == "admin"
    def do_GET(self):
        self._dispatch("GET", None)
    def do_POST(self):
        self._dispatch("POST", self._body())
    def do_PUT(self):
        self._dispatch("PUT", self._body())
    def do_DELETE(self):
        self._dispatch("DELETE", None)
    def _opt_name(self, route):
        prefix = "/wc/v3/settings/advanced/"
        if route.startswith(prefix):
            return route[len(prefix):]
        return ""
    def _dispatch(self, method, body):
        st = self.state
        path = urllib.parse.urlparse(self.path).path
        if "pf-conformance/v1/throwaway" in self.path and method == "GET":
            if st.get("no_marker"):
                return self._json(404, {"code": "rest_no_route"})
            return self._json(200, {"throwaway": True, "host": "127.0.0.1"})
        if path == "/wp-login.php" and method == "GET":
            return self.reply(200, b"<html>login</html>", "text/html")
        if path == "/wp-login.php" and method == "POST":
            st["login_posts"] = st.get("login_posts", 0) + 1
            if st["login_posts"] in st.get("login_fail_on", ()):
                # #924 follow-up: a form login that answers 500 (no redirect), with the engine headers
                body = b"login failed"
                self.send_response(500); self.send_header("content-type", "text/html")
                for k, v in (("x-pf-call", "99999999-8888-7777-6666-555555555555"), ("x-isolate-reset", "memory"), ("x-write-loss", "2")):
                    self.send_header(k, v)
                self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
                return
            return self.reply(302, b"", "text/html")
        if path.startswith("/wp-admin/admin-ajax.php") and "rest-nonce" in self.path:
            st["nonce_calls"] = st.get("nonce_calls", 0) + 1
            if st["nonce_calls"] in st.get("nonce_fail_on", ()):
                # #924: a 500 whose body echoes a secret and a nonce, with the engine headers
                body = ("internal error pw=%s nonce=abcdef0123 tok=QUJDREVGR0hJSktMTU5PUFFSU1RVVg== end" % st["app_pw"]).encode()
                self.send_response(500); self.send_header("content-type", "text/plain")
                for k, v in (("x-pf-call", "11111111-2222-3333-4444-555555555555"), ("x-isolate-reset", "memory"), ("x-write-loss", "1"), ("x-wasm-mib", "121")):
                    self.send_header(k, v)
                self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
                return
            return self.reply(200, b"0123456789", "text/plain")
        # The pinned upstream test images (SEED_GH_RAW points here). No network. raw_fail: that many 503 answers first;
        # raw_bytes: what a 200 carries. Any other GitHub path is recorded as "other" (there is no API call, #4703).
        if path.startswith("/gh-raw/woocommerce/woocommerce/") and method == "GET":
            st.setdefault("gh", []).append("raw")
            if st["gh"].count("raw") <= st.get("raw_fail", 0):
                return self.reply(503, b"busy", "text/plain")
            return self.reply(200, st.get("raw_bytes", FAKE_IMAGE), "image/png")
        if path.startswith("/gh-"):
            st.setdefault("gh", []).append("other")
        if path.startswith("/wp-content/uploads/") and method == "GET":
            name = path.rsplit("/", 1)[-1]
            return self.reply(404 if name in st.get("missing_files", ()) else 200, b"x", "image/png")
        if path in st.get("drop_paths", ()) and not st.setdefault("dropped", []):
            # a request that gets no HTTP answer at all (the status-0 case): close the socket without a reply
            st["dropped"].append(path)
            self.close_connection = True
            try:
                self.connection.shutdown(2)
            except OSError:
                pass
            return
        if path in ("/wp-json", "/wp-json/"):
            return self._json(200, {"routes": {"/": {}}, "namespaces": list(st.get("namespaces", ["wp/v2", "wc/v3"]))})
        if path == "/wp-admin/upgrade.php":
            st["db_upgraded"] = True
            return self.reply(200, b"<p>Database update complete</p>", "text/html")
        if path == "/wp-admin/options-permalink.php" and method == "GET" and st.get("stale_db") and not st.get("db_upgraded"):
            # wp-admin/admin.php: db_version differs from the code's, so the page is the upgrade prompt, with no form
            # the real answer: a 302 to upgrade.php with an empty body (the seed does not follow redirects)
            self.send_response(302)
            self.send_header("Location", "/wp-admin/upgrade.php?_wp_http_referer=%2Fwp-admin%2Foptions-permalink.php")
            self.send_header("content-length", "0")
            self.end_headers()
            return
        if path == "/wp-admin/options-permalink.php" and method == "GET":
            return self.reply(200, b'<input name="_wpnonce" value="0123456789">', "text/html")
        if path == "/wp-admin/options-permalink.php" and method == "POST":
            st["permalink_posted"] = True
            return self.reply(200, b"ok", "text/html")
        route, q = self._route()
        if route == "/wc-cleanup/v1/reset":
            # as the real route: it reads the Basic header itself; a cookie session is refused
            st.setdefault("routes", []).append((method, route))
            auth = self.headers.get("Authorization") or ""
            st["reset_auth"] = auth.split(" ", 1)[0] if auth else None
            pw = None
            if auth.startswith("Basic "):
                try:
                    raw = base64.b64decode(auth.split(" ", 1)[1]).decode()
                    _user, pw = raw.split(":", 1)
                except Exception:
                    pw = None
            st.setdefault("reset_basic_pws", []).append(pw)
            if st.get("reset_fail"):  # #1658: a failing reset with the engine's headers and a body
                body = st["reset_fail"]["body"].encode()
                self.send_response(st["reset_fail"]["status"])
                for hk, hv in st["reset_fail"]["headers"].items():
                    self.send_header(hk, hv)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            # #1151: revoke-all left no application password. Basic with the creds password is 401.
            # Basic with a password this stub just minted is 200. A cookie session stays 403.
            if st.get("revoked_basic"):
                ok = pw is not None and pw in st.get("live_app_pws", ())
                return self._json(200 if ok else 401, {"ok": ok})
            return self._json(200 if auth.startswith("Basic ") else 403, {"ok": True})
        if route == "/pf-conformance/v1/reset-global-styles":
            # #1401: the marker's reset route. gs_missing: an older marker without it (404); gs_reply: what it reports.
            st.setdefault("routes", []).append((method, route))
            if st.get("gs_missing"):
                return self._json(404, {"code": "rest_no_route"})
            if method != "POST":
                return self._json(404, {"code": "rest_no_route"})
            st["gs_headers"] = (self.headers.get("x-pf-conformance-reset"), self.headers.get("x-spike-token"))
            if st["gs_headers"] != ("1", "tok-1401"):
                return self._json(403, {"code": "rest_forbidden"})
            return self._json(200, st.get("gs_reply") or {"reset": True, "posts": 1, "revisions": 44, "left_posts": 0, "left_revisions": 0})
        if route:
            st.setdefault("routes", []).append((method, route))
        if st.get("store_pages") and method == "GET" and path in ("/shop/", "/cart/", "/checkout/", "/my-account/"):
            return self.reply(200, b"page", "text/html")
        if not route:
            st["odd"].append((method, self.path))
            return self.reply(404, b"odd")
        opt = self._opt_name(route)
        if not opt and st.get("store_pages") and route.startswith("/wc/v3/settings/products/"):
            opt = route.rsplit("/", 1)[-1]
        if opt:
            if method == "PUT" and isinstance(body, dict) and "value" in body:
                if not (opt == EMAIL_OPT and st.get("freeze_email")):
                    st["options"][opt] = body["value"]
                st["puts"].append((opt, body["value"]))
            val = st["options"].get(opt, "")
            st["reads"].append((opt, val))
            return self._json(200, {"id": opt, "value": val})
        if route == "/wc-admin/options":
            name = (q.get("options") or [""])[0]
            if name == EMAIL_OPT and st.get("wcadmin_forbid"):
                st["reads"].append((name, 403))
                return self._json(403, {
                    "code": "woocommerce_rest_cannot_view",
                    "message": "Sorry, you cannot view this resource.",
                    "data": {"status": 403},
                })
            val = st["options"].get(name, "")
            st["reads"].append((name, val))
            return self._json(200, {name: val})
        if route == "/wp/v2/settings":
            if method == "POST" and isinstance(body, dict):
                for k in ("title", "timezone", "timezone_string", "email"):
                    if k in body:
                        st["settings"][k] = body[k]
                if "email" in body:
                    st.setdefault("seq", []).append(("email", route))
            return self._json(200, dict(st["settings"]))
        if route == "/wp/v2/posts":
            return self._json(200, [{"id": 1, "link": "http://127.0.0.1/permalink-probe"}])
        if st.get("store_pages") and route.startswith("/wp/v2/pages/"):
            try:
                pid = int(route.rsplit("/", 1)[-1])
            except ValueError:
                pid = 0
            slug = next((s for _opt, i, s in STORE_PAGE_IDS if i == pid), "")
            if not slug:
                return self._json(404, {"code": "rest_post_invalid_id"})
            return self._json(200, {"id": pid, "status": "publish", "slug": slug, "link": "http://127.0.0.1/%s/" % slug})
        if route.startswith("/wc/v3/customers"):
            if method in ("POST", "PUT") and isinstance(body, dict) and "password" in body:
                st.setdefault("seq", []).append(("password", route))
                st["customer_pw"] = body["password"]
                if st.get("save_fail"):
                    return self._fail(st["save_fail"])
            if method == "GET":
                return self._json(200, [] if st.get("odd_id") else [{"id": 5, "email": "customer@woocommercecoree2etestsuite.com"}])
            return self._json(200, {"id": st.get("odd_id") or 5})
        if route == "/wp/v2/users/5":
            shown = None
            if method in ("POST", "PUT") and isinstance(body, dict) and body.get("name"):
                if st.get("name_fail"):
                    return self._fail(st["name_fail"])
                if st.get("name_ignored"):  # 200, nothing stored: the answer holds the user as read again
                    shown = "customer"
                elif st.get("name_lost"):  # 200 with the new name, but no later read sees it
                    shown = body["name"]
                else:
                    st["customer_name"] = body["name"]
            name = shown or st.get("customer_name") or "customer"
            extra = st.get("name_headers") if method != "GET" else None
            if method == "GET":
                st["customer_reads"] = st.get("customer_reads", 0) + 1
                if st["customer_reads"] <= st.get("stale_reads", 0):
                    name = "customer"
            roles = ["customer"]
            if st.get("odd_user"):
                name, roles = "jane@host.example.org", ["admin@host.example.org"]
            if st.get("odd_role"):
                roles = [st["odd_role"]]
            return self._json(200, headers=extra, obj={
                "id": 5, "username": "customer", "roles": roles,
                "email": "customer@woocommercecoree2etestsuite.com",
                "first_name": "Jane", "last_name": "Smith",
                "name": name,
            })
        if route in ("/wp/v2/users/me", "/wp/v2/users/1"):
            basic = self._basic()
            if basic is False:
                return self.reply(401, b"")
            if basic is True:
                return self._json(200, {"id": 1, "username": "admin"})
            if method == "POST" and isinstance(body, dict):
                meta = (body.get("meta") or {}).get("persisted_preferences")
                if isinstance(meta, dict):
                    st["prefs"] = meta
                if "password" in body:
                    st["password_set"] = True
                    st.setdefault("seq", []).append(("password", route))
                if "email" in body:
                    st["admin_user_email"] = body["email"]
                    st.setdefault("seq", []).append(("email", route))
            prefs = st["prefs"] or {"core/edit-post": {"welcomeGuide": False}}
            out = {"id": 1, "meta": {"persisted_preferences": prefs}}
            if st.get("admin_user_email"):
                out["email"] = st["admin_user_email"]
            return self._json(200, out)
        if route == "/wp/v2/users/1/application-passwords" and method == "POST":
            # The password WordPress returns. Spaces are not part of the Basic value.
            # The uuid is the one the seed must revoke after the store reset (#1151).
            minted = st["app_pw"].replace(" ", "")
            st.setdefault("live_app_pws", []).append(minted)
            name = body.get("name") if isinstance(body, dict) else ""
            st.setdefault("app_passwords", []).append({"name": name or "", "uuid": st["app_uuid"]})
            return self._json(200, {"password": st["app_pw"], "uuid": st["app_uuid"]})
        if route == "/wp/v2/users/1/application-passwords" and method == "GET":
            return self._json(200, [
                {"name": "conformance-old", "uuid": "old-uuid"},
                {"name": "conformance-new", "uuid": st["app_uuid"]},
            ])
        if route.startswith("/wp/v2/users/1/application-passwords/") and method == "DELETE":
            uuid = route.rsplit("/", 1)[-1]
            if st.get("fail_app_delete"):
                return self._json(500, {"code": "rest_cannot_delete"})
            st["app_passwords"] = [p for p in st.get("app_passwords") or [] if p.get("uuid") != uuid]
            return self._json(200, {"deleted": True})
        if route == "/wp/v2/media" and method == "GET":
            stem = (q.get("search") or ["image"])[0]
            base = "http://127.0.0.1:%d/wp-content/uploads/" % self.server.server_address[1]
            return self._json(200, [{"id": 40 + len(stem), "source_url": base + "%s.png" % stem,
                                     "media_details": {"sizes": {"thumbnail": {"file": "%s-150x150.png" % stem}}}}])
        if route.startswith("/wp/v2/media/") and method == "DELETE":
            st.setdefault("media_deleted", []).append(route)
            return self._json(200, {"deleted": True})
        if route == "/wp/v2/media" and method == "POST":
            disp = self.headers.get("Content-Disposition") or ""
            st.setdefault("media_posted", []).append(disp)
            mf = st.get("media_fail")  # #1664: the first `times` uploads fail with these headers (times None = every upload)
            if mf and (mf["times"] is None or len(st["media_posted"]) <= mf["times"]):
                body = b'{"code":"internal_server_error"}'
                self.send_response(500)
                for hk, hv in mf["headers"].items():
                    self.send_header(hk, hv)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            fn = re.search(r'filename="([^"]+)"', disp)
            return self._json(201, {"id": 99, "source_url": "http://127.0.0.1/wp-content/uploads/%s" % (fn.group(1) if fn else "x.png")})
        if route == "/wp/v2/plugins":
            gb = st.get("gb", {})
            return self._json(200, [{"plugin": pid, "status": "active"} for pid in PLUGINS] + [{"plugin": k, "status": v} for k, v in gb.items()])
        if route.startswith("/wp/v2/plugins/"):
            pid = route[len("/wp/v2/plugins/"):]
            gb = st.get("gb", {})
            if pid in gb:
                if method == "POST" and isinstance(body, dict) and "status" in body:
                    st.setdefault("gb_posts", []).append((pid, body["status"]))
                    if not st.get("freeze_gb"):
                        gb[pid] = body["status"]
                return self._json(200, {"plugin": pid, "status": gb[pid]})
            return self._json(200, {"plugin": pid, "status": "active"})
        st["odd"].append((method, route))
        return self._json(200, {})

def run_email_editor_seed(extra_env=None, **flags):
    state = {
        "options": {
            "woocommerce_allow_tracking": "no",
            EMAIL_OPT: "yes",
        },
        "started": {EMAIL_OPT: "yes"},
        "settings": {"title": "", "timezone": "", "timezone_string": ""},
        "prefs": None,
        "puts": [],
        "reads": [],
        "odd": [],
        "app_pw": "abcdefghij123456",
        "app_uuid": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "app_passwords": [],
        "password_set": False,
    }
    state.update(flags)
    if state.get("store_pages"):
        for opt, pid, _slug in STORE_PAGE_IDS:
            state["options"][opt] = str(pid)
    Site.state = state
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    out = os.path.join(os.environ.get("TMPDIR", "/tmp"), "seed-email-%d" % os.getpid())
    stub = "http://127.0.0.1:%d" % srv.server_address[1]
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "B": stub, "ADMIN_PASSWORD": "x",
           "SEED_GH_RAW": stub + "/gh-raw", "SEED_RETRY_BACKOFF": "0", "SEED_REREAD_PAUSES": "0 0"}
    env.update(extra_env or {})
    p = subprocess.run([sys.executable, "-I", state.get("seed_py") or SEED, out], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
    srv.shutdown()
    try:
        state["creds_keys"] = sorted(re.findall(r"^export ([A-Z_]+)=", open(os.path.join(out, "creds.env")).read(), re.M))
    except OSError:
        state["creds_keys"] = None
    report = None
    try:
        report = json.load(open(os.path.join(out, "seed.json")))
    except OSError:
        report = None
    for f in ("creds.env", "seed.json"):
        try:
            os.remove(os.path.join(out, f))
        except OSError:
            pass
    try:
        os.rmdir(out)
    except OSError:
        pass
    return p, state, report

def email_chk(report):
    checks = (report or {}).get("checks", {})
    for name, chk in checks.items():
        if name.startswith(EMAIL_OPT + " = no"):
            return chk
    return None

p, state, report = run_email_editor_seed()
chk = email_chk(report)
check(
    "email editor option: seed writes no and the read-back is no",
    isinstance(chk, dict) and chk.get("ok") is True and state["options"].get(EMAIL_OPT) == "no" and (EMAIL_OPT, "no") in state["puts"] and (EMAIL_OPT, "no") in state["reads"] and state["started"][EMAIL_OPT] == "yes",
    (p.returncode, state["options"].get(EMAIL_OPT), state["puts"], state["reads"], chk, state["odd"][:8], (p.stdout or "")[-400:], (p.stderr or "")[-200:]),
)

def customer_chk(report):
    checks = (report or {}).get("checks", {})
    for name, chk in checks.items():
        if name.startswith("customer:"):
            return chk
    return None

chk_c = customer_chk(report)
check(
    "customer display name is Jane Smith",
    isinstance(chk_c, dict) and chk_c.get("ok") is True and state.get("customer_name") == "Jane Smith" and chk_c.get("display") == "Jane Smith",
    (chk_c, state.get("customer_name")),
)

# #4818: the customer step says which request answered what, and what was read back. It judges the FIRST read.
def customer_run(extra_env=None, **flags):
    p, state, report = run_email_editor_seed(extra_env, **flags)
    chk = customer_chk(report) or {}
    line = next((ln for ln in p.stdout.splitlines() if ln.startswith('@event check {') and '"name": "customer:' in ln), "")
    return p, state, report or {}, chk, line

def seen_of(report):
    c = report.get("customer") or {}
    st = lambda r: (r or {}).get("status")
    return {"find": st(c.get("find")), "save": st(c.get("save")), "name": st(c.get("name")), "read": st(c.get("read")),
            "answer": c.get("answer"), "got": (c.get("read") or {}).get("got"), "again": [r.get("got") for r in c.get("again", [])]}

WANT_OK = {"find": 200, "save": 200, "name": 200, "read": 200, "answer": "new", "got": "new", "again": []}
p, state, report, chk, line = customer_run()
check("4818 a good customer step: every request is recorded with its status and time, and there is no second read",
      chk.get("ok") is True and seen_of(report) == WANT_OK and state.get("customer_reads") == 1
      and all(isinstance(report["customer"][k].get("ms"), int) for k in ("find", "save", "name", "read")), (seen_of(report), chk))
check("4818   and every compared field is true", chk.get("fields") == dict.fromkeys(("username", "roles", "email", "first_name", "last_name", "name", "login"), True), chk.get("fields"))

PF_CALL = "22222222-3333-4444-5555-666666666666"
CUSTOMER_CASES = (
    ("the name write answers 500", {"name_fail": {"status": 500, "code": "db_update_error", "headers": {"x-pf-call": PF_CALL, "x-sql-failure": "1"}}},
     dict(WANT_OK, name=500, answer="none", got="old", again=["old", "old"])),
    ("the name write answers 200 and stores nothing", {"name_ignored": True}, dict(WANT_OK, answer="old", got="old", again=["old", "old"])),
    ("the first read is old and a later read is right", {"stale_reads": 1}, dict(WANT_OK, got="old", again=["new", "new"])),
    ("the write answer is right and every read is old", {"name_lost": True}, dict(WANT_OK, got="old", again=["old", "old"])),
    ("the password write answers 500 and every read is right", {"save_fail": {"status": 500, "code": "db_update_error"}}, dict(WANT_OK, save=500)),
)
for label, flags, want in CUSTOMER_CASES:
    p, state, report, chk, line = customer_run(**flags)
    check("4818 %s: the check fails and says which request and what was read" % label,
          chk.get("ok") is False and p.returncode == 1 and seen_of(report) == want, (p.returncode, seen_of(report), chk))
    pw = state.get("customer_pw") or "-no-password-seen-"
    check("4818   %s: no password, mail address, host, message or request id in the check line" % label,
          bool(line) and not any(w in line for w in (pw, "@woo", "127.0.0.1", "db.internal", "private words", PF_CALL)), line[:600])

p, state, report, chk, line = customer_run(name_fail={"status": 500, "code": "db_update_error", "headers": {"x-pf-call": PF_CALL, "x-sql-failure": "1"}})
row = (report.get("customer") or {}).get("name") or {}
check("4818 a refused write keeps the short error code and the engine headers; the request id is in seed.json only",
      row.get("code") == "db_update_error" and row.get("x-sql-failure") == "1" and row.get("x-pf-call") == PF_CALL and "db_update_error" in line and PF_CALL not in line, (row, line[:600]))
p, state, report, chk, line = customer_run(name_fail={"status": 500, "code": "no such user a@b.example"})
row = (report.get("customer") or {}).get("name") or {}
check("4818 an error code that is not a plain short word is reported as other", row.get("code") == "other" and "b.example" not in line, (row, line[:600]))

# The engine headers hold short words or a count. A value with a dot can be a host or an address: it is "other".
HOSTILE = {"x-sql-failure": "db1.internal.example", "x-write-loss": "10.9.8.7", "x-isolate-reset": "someone.name-example.org", "x-pf-call": "edge.internal.example"}
p, state, report, chk, line = customer_run(name_fail={"status": 500, "code": "db_update_error", "headers": HOSTILE})
row = (report.get("customer") or {}).get("name") or {}
check("4818 a host or an address in an engine header reaches neither the check line nor seed.json",
      {k: row.get(k) for k in HOSTILE} == dict.fromkeys(HOSTILE, "other") and bool(line) and not any(v in line or v in json.dumps(report.get("customer")) for v in HOSTILE.values()), (row, line[:600]))
p, state, report, chk, line = customer_run(odd_user=True)
check("4818 a read back name or role that is not an expected word is printed as other, never copied",
      chk.get("ok") is False and chk.get("display") == "other" and chk.get("roles") == ["other"] and bool(line) and "host.example" not in line, (chk, line[:600]))
p, state, report, chk, line = customer_run(odd_id="a@host.example.org")
check("4818 a customer id that is not a number is printed as other",
      chk.get("ok") is False and chk.get("id") == "other" and bool(line) and "host.example" not in line, (chk, line[:600]))
p, state, report, chk, line = customer_run(name_lost=True, extra_env={"SEED_REREAD_PAUSES": "-1 nan"})
check("4818 a pause that cannot be slept does not lose the evidence: the check is recorded with both extra reads",
      chk.get("ok") is False and seen_of(report).get("again") == ["old", "old"], (p.returncode, p.stderr[-300:], chk))

# #4818: a secret an error answer or header holds reaches neither the output nor seed.json. The shapes are closed.
PLANTS = {"a REST nonce": "3fa9c1d2e4", "a nonce of letters only": "abcdefabcd", "a hex token": "9f8e7d6c5b4a39281706"}  # gitleaks:allow (fake values that the test plants)
for what, secret in PLANTS.items():
    p, state, report, chk, line = customer_run(name_fail={"status": 500, "code": secret, "headers": {
        "x-write-loss": secret, "x-sql-failure": secret, "x-isolate-reset": secret, "x-d1-failures": secret}})  # gitleaks:allow (a loop variable over the fake values)
    row = (report.get("customer") or {}).get("name") or {}
    check("4818 %s planted in an error answer is not in the output or seed.json" % what,
          row.get("code") == "other" and secret not in p.stdout + p.stderr and secret not in json.dumps(report),
          (row, line[:600]))
p, state, report, chk, line = customer_run(save_fail={"status": 500, "echo_password": True})
pw = state.get("customer_pw") or "-no-password-seen-"
check("4818 the customer password echoed as the error code is not in the output or seed.json",
      (report.get("customer") or {}).get("save", {}).get("code") == "other" and pw != "-no-password-seen-"
      and pw not in p.stdout + p.stderr and pw not in json.dumps(report), line[:600])
p, state, report, chk, line = customer_run(odd_role="abcdefabcd")
check("4818 a role that is not a WordPress or WooCommerce role is printed as other",
      chk.get("roles") == ["other"] and "abcdefabcd" not in line + json.dumps(report), line[:600])

# #4818: WordPress answers 200 when its own UPDATE fails. The engine counts the failed statement in x-d1-failures.
p, state, report, chk, line = customer_run(name_ignored=True, name_headers={"x-d1-failures": "1"})
row = (report.get("customer") or {}).get("name") or {}
check("4818 a 200 name write with a failed statement says so in the check line and in seed.json",
      row.get("status") == 200 and row.get("x-d1-failures") == "1" and '"x-d1-failures": "1"' in line, (row, line[:600]))

# #4818 mutants, in CI only: each takes one guard out of a copy of seed.py and must flip what a case above asserts.
def mutant(name, old, new, **flags):
    src = open(SEED).read()
    assert src.count(old) == 1, "mutant %s: the edit does not apply" % name
    path = os.path.join(FAKE_DIR, "seed-mutant-%s.py" % name)
    with open(path, "w") as f:
        f.write(src.replace(old, new))
    return customer_run(seed_py=path, **flags)

if os.environ.get("CI"):
    _p, _s, _r, chk, _l = mutant("write2xx", "wrote and all(good.values())", "all(good.values())", save_fail={"status": 500, "code": "db_update_error"})
    check("4818 MUTANT a failed write no longer fails the check: it passes (the write case can go red)", chk.get("ok") is True, chk)
    _p, _s, _r, chk, _l = mutant("lateread", 'row["got"] = name_word(r, display)', 'row["got"] = name_word(r, display); good["name"] = good["name"] or row["got"] == "new"', stale_reads=1)
    check("4818 MUTANT a later read counts in the verdict: it passes (the late read case can go red)", chk.get("ok") is True, chk)
    _p, _s, _r, chk, line = mutant("rawcode", 'short_word(r.get("code"), CODE_WORD)', 'str(r.get("code"))', name_fail={"status": 500, "code": "no such user a@b.example"})
    check("4818 MUTANT the error code is copied as it is: the address reaches the check line", "b.example" in line, line[:600])
    _p, _s, _r, chk, line = mutant("pfcall", 'if k != "x-pf-call"}', '}', name_fail={"status": 500, "code": "db_update_error", "headers": {"x-pf-call": PF_CALL}})
    check("4818 MUTANT the request id stays in the check line (the privacy case can go red)", PF_CALL in line, line[:600])
    _p, _s, _r, chk, line = mutant("dothdr", 'short_word(v, HEADER_WORD)', 'short_word(v, r"[a-z0-9_.-]{1,64}")', name_fail={"status": 500, "code": "db_update_error", "headers": HOSTILE})
    check("4818 MUTANT an engine header may hold a dot: the host reaches the check line (the header case can go red)", "db1.internal.example" in line, line[:600])
    _p, _s, _r, chk, line = mutant("rawname", 'shown = u.get("name") if got in ("new", "old") else got', 'shown = u.get("name")', odd_user=True)
    check("4818 MUTANT the read back name is copied as it is: the address reaches the check line", "host.example" in line, line[:600])
    _p, _s, _r, chk, line = mutant("loosecode", 'short_word(r.get("code"), CODE_WORD)', 'short_word(r.get("code"))', name_fail={"status": 500, "code": "3fa9c1d2e4"})
    check("4818 MUTANT the error code takes any short word: the nonce reaches the check line", "3fa9c1d2e4" in line, line[:600])
    _p, _s, _r, chk, line = mutant("anyrole", 'x if x in ROLE_WORDS else "other"', 'short_word(x)', odd_role="abcdefabcd")
    check("4818 MUTANT a role takes any short word: the planted word reaches the check line", "abcdefabcd" in line, line[:600])
    _p, _s, _r, chk, line = mutant("nod1", '"x-d1-failures", ', '', name_ignored=True, name_headers={"x-d1-failures": "1"})
    check("4818 MUTANT the failed statement count is not read (the 200 case can go red)", "x-d1-failures" not in line, line[:600])
else:
    print("SKIP 4818 mutants: they run in CI only")

p, state, report = run_email_editor_seed(wcadmin_forbid=True)
chk = email_chk(report)
check(
    "email editor option: wc-admin 403 passes when wc/v3 is no",
    isinstance(chk, dict) and chk.get("ok") is True and chk.get("wcv3") == "no" and chk.get("wcadmin_status") == 403 and chk.get("wcadmin") == "woocommerce_rest_cannot_view" and state["options"].get(EMAIL_OPT) == "no" and (EMAIL_OPT, "no") in state["puts"] and (EMAIL_OPT, 403) in state["reads"],
    (p.returncode, state["options"].get(EMAIL_OPT), state["puts"], state["reads"], chk),
)

p, state, report = run_email_editor_seed(wcadmin_forbid=True, freeze_email=True)
chk = email_chk(report)
check(
    "email editor option: wc-admin 403 fails when wc/v3 is yes",
    isinstance(chk, dict) and chk.get("ok") is False and chk.get("wcv3") == "yes" and chk.get("wcadmin_status") == 403 and state["options"].get(EMAIL_OPT) == "yes" and (EMAIL_OPT, 403) in state["reads"] and p.returncode == 1,
    (p.returncode, state["options"].get(EMAIL_OPT), state["puts"], state["reads"], chk),
)

GB_LEFT = "gutenberg-test-plugins/default-post-content"
def gb_chk(report):
    return ((report or {}).get("checks", {})).get("gutenberg-test-plugins stay inactive (the specs toggle them)")

p, state, report = run_email_editor_seed(gb={GB_LEFT: "active", "gutenberg-test-plugins/other": "inactive"})
chk = gb_chk(report)
check(
    "gutenberg-test-plugins: a leftover active one is deactivated and read back inactive",
    isinstance(chk, dict) and chk.get("ok") is True and state["gb"][GB_LEFT] == "inactive" and state.get("gb_posts") == [(GB_LEFT, "inactive")] and chk.get("deactivated") == [GB_LEFT],
    (p.returncode, state.get("gb"), state.get("gb_posts"), chk),
)

p, state, report = run_email_editor_seed(gb={GB_LEFT: "active"}, freeze_gb=True)
chk = gb_chk(report)
check(
    "gutenberg-test-plugins: a deactivation that does not stick fails the seed",
    isinstance(chk, dict) and chk.get("ok") is False and chk.get("still_active") == [GB_LEFT] and p.returncode == 1,
    (p.returncode, state.get("gb"), chk),
)

p, state, report = run_email_editor_seed(gb={"gutenberg-test-plugins/other": "inactive"})
check(
    "gutenberg-test-plugins: none active means no write and no check row",
    gb_chk(report) is None and not state.get("gb_posts"),
    (state.get("gb_posts"), gb_chk(report)),
)

files = {"https://ex/u/image-01.jpg": 200, "https://ex/u/image-01-150x150.jpg": 404, "https://ex/u/image-01-300x300.jpg": 200}
item = {"source_url": "https://ex/u/image-01.jpg", "media_details": {"sizes": {"thumbnail": {"file": "image-01-150x150.jpg"}, "woocommerce_thumbnail": {"file": "image-01-300x300.jpg"}, "full": {"file": "image-01.jpg"}}}}
check("image_files_missing: names the sub-size that answers 404", _seed.image_files_missing(item, get=lambda u: files.get(u, 0)) == ["image-01-150x150.jpg"])
check("image_files_missing: none when every file answers 200", _seed.image_files_missing(item, get=lambda u: 200) == [])

p, state, report = run_email_editor_seed()
check("images whose files load: no delete, no upload", not state.get("media_deleted") and not state.get("media_posted"),
      (state.get("media_deleted"), state.get("media_posted")))
p, state, report = run_email_editor_seed(missing_files=["image-02-150x150.png"])
check("an image whose thumbnail answers 404 is deleted (force) and uploaded again, from the stub (no network)",
      any(r.startswith("/wp/v2/media/") for r in state.get("media_deleted", [])) and any("image-02.png" in d for d in state.get("media_posted", []))
      and state.get("gh") == ["raw"],
      (state.get("media_deleted"), state.get("media_posted"), state.get("gh")))

# #4703: where the image bytes come from, and what a failure says.
def image_run(extra_env=None, **flags):
    p, state, report = run_email_editor_seed(extra_env, missing_files=["image-02-150x150.png"], **flags)
    checks = (report or {}).get("checks", {})
    bad = {k: v for k, v in checks.items() if k.startswith("image image-02.png matches the pin")}
    return state, any("image-02.png" in d for d in state.get("media_posted", [])), state.get("gh", []), bad

state, up, gh, bad = image_run(raw_fail=2)
check("a download that fails twice and then works: three tries, the image is uploaded, no failed pin check",
      up and gh == ["raw"] * 3 and not bad, (up, gh, bad))
state, up, gh, bad = image_run(raw_fail=99)
check("a download that never works: four tries, no upload, the failed check names the status of each",
      not up and gh == ["raw"] * 4 and list(bad) == ["image image-02.png matches the pin (http 503 503 503 503)"]
      and bad[list(bad)[0]].get("http") == [503] * 4 and bad[list(bad)[0]].get("want_blob") == FAKE_BLOB, (up, gh, bad))
state, up, gh, bad = image_run(raw_bytes=FAKE_IMAGE + b"x")
check("wrong bytes from the download: one try, no upload, the check fails with both shas",
      not up and gh == ["raw"] and list(bad) == ["image image-02.png matches the pin"]
      and bad[list(bad)[0]].get("got_blob") not in (None, FAKE_BLOB) and bad[list(bad)[0]].get("want_blob") == FAKE_BLOB, (up, gh, bad))

def checkout(data):
    d = tempfile.mkdtemp(prefix="seed-test-wc-", dir=FAKE_DIR)
    folder = os.path.join(d, "wc-" + _seed.wc_sha(), _seed.IMG_PATH)
    os.makedirs(folder)
    with open(os.path.join(folder, "image-02.png"), "wb") as f:
        f.write(data)
    return d

state, up, gh, bad = image_run({"SEED_WC_DIR": checkout(FAKE_IMAGE)})
check("an image in the box's WooCommerce checkout: uploaded with no download", up and gh == [] and not bad, (up, gh, bad))
state, up, gh, bad = image_run({"SEED_WC_DIR": checkout(b"other bytes")})
check("wrong bytes in the checkout: no upload and no download instead, the check fails",
      not up and gh == [] and len(bad) == 1 and bad[list(bad)[0]].get("source") == "checkout", (up, gh, bad))
state, up, gh, bad = image_run({"SEED_WC_DIR": os.path.join(FAKE_DIR, "no-such-folder")})
check("no checkout in SEED_WC_DIR: the image is downloaded", up and gh == ["raw"] and not bad, (up, gh, bad))

def pins_agree(text):
    v = dict(re.findall(r'(?m)^(WC_SHA|WC_IMAGES_AT|WC_IMAGE_BLOBS)="?([0-9a-f ]+?)"?\s*$', text))
    return bool(v.get("WC_SHA")) and v.get("WC_IMAGES_AT") == v["WC_SHA"] and len(v.get("WC_IMAGE_BLOBS", "").split()) == 3

check("pins.env: the image blob shas were computed at the pinned WC_SHA (WC_IMAGES_AT), and there are three", pins_agree(PINS))
check("the same check goes red when WC_SHA moves and the blob shas do not",
      not pins_agree(re.sub(r"(?m)^WC_SHA=.*$", "WC_SHA=" + "1" * 40, PINS)))
_rspec = importlib.util.spec_from_file_location("seed_real", REAL_SEED); _real = importlib.util.module_from_spec(_rspec); _rspec.loader.exec_module(_real)
check("seed.py reads the three pinned shas from the real pins.env",
      sorted(_real.image_blobs()) == sorted(_real.IMAGES) and all(v in PINS for v in _real.image_blobs().values()))
# pagefeather#5038: a 404 rest_no_route from the store reset names its cause; no other answer does
_gone = b'{"code":"rest_no_route","message":"No route was found","data":{"status":404}}'
check("#5038: the reset answer 404 rest_no_route names the inactive plugin",
      "woocommerce-cleanup is not active" in _real.reset_answer(404, _gone, None).get("cause", "")
      and "without SEED_RESET_STORE" in _real.reset_answer(404, _gone, None).get("cause", ""))
check("#5038: another 404, another status and a 200 name no cause",
      not any("cause" in _real.reset_answer(*a) for a in ((404, b'{"code":"rest_post_invalid_id"}', None), (404, b"<html>Not Found</html>", None),
                                                          (500, _gone, None), (200, b'{"success":true}', None))))
# box-job.sh names the folder that holds the checkout vps-run.sh install wc makes (<work-dir>/wc-<sha>)
BOX = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "box-job.sh")).read()
check("box-job.sh hands the seed the wc work folder it installs into, before any seed",
      "export SEED_WC_DIR=$ROOT/work-wc" in BOX and 'vps-run.sh install wc "$ROOT/work-wc"' in BOX)

def woo_routes(state):
    return [r for _m, r in state.get("routes", []) if r.startswith("/wc/") or r.startswith("/wc-admin/")]

p, state, report = run_email_editor_seed({"SEED_NO_WOO": "1"}, namespaces=["wp/v2"])
checks = (report or {}).get("checks", {})
skipped = sorted(k for k, v in checks.items() if isinstance(v, dict) and v.get("ok") is None and "SEED_NO_WOO" in str(v.get("skipped")))
check(
    "SEED_NO_WOO=1 on a site with no wc/v3: exit 0, no WooCommerce request, no customer in creds.env, the items named as skipped",
    p.returncode == 0 and woo_routes(state) == [] and state["creds_keys"] == ["WP_PASSWORD", "WP_USERNAME"] and len(skipped) >= 3
    and (checks.get("SEED_NO_WOO=1: the site has no WooCommerce (no wc/v3 namespace)") or {}).get("ok") is True,
    (p.returncode, woo_routes(state)[:6], state["creds_keys"], skipped, (report or {}).get("failed")),
)

p, state, report = run_email_editor_seed({"SEED_NO_WOO": "1"})
check(
    "SEED_NO_WOO=1 on a site that HAS wc/v3: the seed fails",
    p.returncode == 1 and "SEED_NO_WOO=1: the site has no WooCommerce (no wc/v3 namespace)" in ((report or {}).get("failed") or []),
    (p.returncode, (report or {}).get("failed")),
)

p, state, report = run_email_editor_seed(namespaces=["wp/v2"])
check(
    "no SEED_NO_WOO: the WooCommerce items run as before (wc/v3 is asked, the customer is in creds.env)",
    any(r.startswith("/wc/v3/") for r in woo_routes(state)) and state["creds_keys"] == ["CUSTOMER_PASSWORD", "CUSTOMER_USERNAME", "WP_PASSWORD", "WP_USERNAME"],
    (woo_routes(state)[:4], state["creds_keys"]),
)

# #924: login order in a full seed: the first admin login (1), the customer (2), the admin after its password write (3).
p, state, report = run_email_editor_seed(nonce_fail_on={3})
rows = (report or {}).get("rest_nonce_failures") or []
admin_chk = ((report or {}).get("checks") or {}).get("admin: the account password IS the application password (form login)") or {}
blob = json.dumps(rows)
check("#924: a hidden admin retry 500 is recorded, with the engine headers",
      len(rows) == 1 and rows[0].get("who") == "admin" and rows[0].get("status") == 500 and rows[0].get("x-pf-call") == "11111111-2222-3333-4444-555555555555"
      and rows[0].get("x-isolate-reset") == "memory" and rows[0].get("x-write-loss") == "1" and rows[0].get("x-wasm-mib") == "121"
      and admin_chk.get("login_attempts") == 2 and admin_chk.get("ok") is True, (rows, admin_chk))
check("#924: the rest-nonce row names its step", rows[:1] and rows[0].get("step") == "rest-nonce", rows)
whys = admin_chk.get("login_whys") or []
check("#924: the check keeps every attempt's reason, the failed one first", len(whys) == 2 and "500" in whys[0] and whys[1] == "ok", whys)
check("#924: the recorded body has no password, nonce or token", state["app_pw"] not in blob and "abcdef0123" not in blob and "QUJDREVG" not in blob and "internal error" in blob, blob)
p, state, report = run_email_editor_seed(nonce_fail_on={2})
rows = (report or {}).get("rest_nonce_failures") or []
check("#924: a customer login 500 is recorded too", len(rows) == 1 and rows[0].get("who") == "customer" and rows[0].get("status") == 500, rows)
p, state, report = run_email_editor_seed()
check("#924: no failure, no rows", not (report or {}).get("rest_nonce_failures"), (report or {}).get("rest_nonce_failures"))
admin_chk = ((report or {}).get("checks") or {}).get("admin: the account password IS the application password (form login)") or {}
check("#924: a first-try login keeps one reason, ok", admin_chk.get("login_whys") == ["ok"], admin_chk)

# #924 follow-up (cf759a 2026-11-22: login_attempts 2, nothing recorded): a failed attempt at wp-login.php is
# recorded too. Form logins in a full seed: the first admin (1), the customer (2), the admin after its write (3).
p, state, report = run_email_editor_seed(login_fail_on={3})
rows = (report or {}).get("rest_nonce_failures") or []
admin_chk = ((report or {}).get("checks") or {}).get("admin: the account password IS the application password (form login)") or {}
check("#924: a wp-login.php 500 on the admin retry is recorded, with its step and the engine headers",
      len(rows) == 1 and rows[0].get("step") == "wp-login" and rows[0].get("who") == "admin" and rows[0].get("status") == 500
      and rows[0].get("x-isolate-reset") == "memory" and rows[0].get("x-write-loss") == "2" and rows[0].get("x-pf-call") == "99999999-8888-7777-6666-555555555555", rows)
check("#924: that retry still logs in, on the second attempt", admin_chk.get("ok") is True and admin_chk.get("login_attempts") == 2, admin_chk)
# Attempt 1 fails at wp-login.php (login POST 3), attempt 2 passes it and fails at rest-nonce (nonce call 3),
# attempt 3 succeeds: two rows, in order, and three reasons.
p, state, report = run_email_editor_seed(login_fail_on={3}, nonce_fail_on={3})
rows = (report or {}).get("rest_nonce_failures") or []
admin_chk = ((report or {}).get("checks") or {}).get("admin: the account password IS the application password (form login)") or {}
whys = admin_chk.get("login_whys") or []
check("#924: two failed attempts leave two rows, wp-login then rest-nonce", [r.get("step") for r in rows] == ["wp-login", "rest-nonce"], rows)
check("#924: and three reasons, the last ok", len(whys) == 3 and whys[-1] == "ok" and "not a redirect" in whys[0] and "no REST nonce" in whys[1] and admin_chk.get("login_attempts") == 3, whys)

p, state, report = run_email_editor_seed(drop_paths=["/wp-json/"])
ne = (report or {}).get("network_errors") or []
idx_chk = ((report or {}).get("checks") or {}).get("permalinks: a raw GET /wp-json/ is the REST index") or {}
check("a status-0 request keeps its exception text in seed.json network_errors",
      state.get("dropped") == ["/wp-json/"] and idx_chk.get("status") == 0 and len(ne) == 1 and ne[0].get("path") == "/wp-json/"
      and ne[0].get("method") == "GET" and "RemoteDisconnected" in (ne[0].get("error") or ""), (ne, idx_chk))
p, state, report = run_email_editor_seed()
check("no network failure, no network_errors", not (report or {}).get("network_errors"), (report or {}).get("network_errors"))

# SEED_ADMIN_EMAIL (#1065, #1285): both admin addresses are written and read back, BEFORE any password write. WordPress
# sends "password changed" to the user's own email, so the order is the safety property. Checked on the plain path (a
# password-only reseed) and on the store reset path.
ADM = "inbox@example.org"
ADM_ROW = "admin email (SEED_ADMIN_EMAIL): the site admin_email and the admin user's email"
def email_before_passwords(state):
    seq = state.get("seq") or []
    em = [i for i, (k, _r) in enumerate(seq) if k == "email"]
    pw = [i for i, (k, _r) in enumerate(seq) if k == "password"]
    return bool(em) and bool(pw) and max(em) < min(pw)
for label, extra in (("a password-only reseed", {}), ("the store reset path", {"SEED_RESET_STORE": "1"})):
    env_ = dict(extra, SEED_ADMIN_EMAIL=ADM)
    p, state, report = run_email_editor_seed(env_, store_pages=True)
    chk = ((report or {}).get("checks") or {}).get(ADM_ROW) or {}
    check("SEED_ADMIN_EMAIL on %s: admin_email and the admin user's email are set and read back" % label,
          chk.get("ok") is True and state["settings"].get("email") == ADM and state.get("admin_user_email") == ADM,
          (chk, state["settings"].get("email"), state.get("admin_user_email")))
    check("SEED_ADMIN_EMAIL on %s: every email write lands before every password write" % label,
          email_before_passwords(state), state.get("seq"))
p, state, report = run_email_editor_seed(store_pages=True)
check("no SEED_ADMIN_EMAIL: neither admin address is touched, and there is no row",
      ADM_ROW not in ((report or {}).get("checks") or {}) and "email" not in state["settings"]
      and not state.get("admin_user_email") and not [k for k, _r in state.get("seq") or [] if k == "email"],
      (state["settings"], state.get("admin_user_email"), state.get("seq")))

def auth_restore_route(route):
    """User and application-password routes. They restore Basic. They are not content."""
    if route in ("/wp/v2/users/me", "/wp/v2/users/1"):
        return True
    return route.startswith("/wp/v2/users/1/application-passwords")

def content_before_reset(pairs):
    """REST routes before the store reset that are not the Basic restore."""
    routes = [r for _m, r in pairs]
    if "/wc-cleanup/v1/reset" not in routes:
        return routes
    before = pairs[:routes.index("/wc-cleanup/v1/reset")]
    return [r for _m, r in before if not auth_restore_route(r)]

def conformance_reset_left(state):
    """Names of conformance-reset-* application passwords the stub still holds."""
    return [p.get("name") for p in state.get("app_passwords") or [] if (p.get("name") or "").startswith("conformance-reset-")]

# SEED_RESET_STORE=1: restore Basic, then reset the store, still before any content step.
# Without the variable there is no reset at all.
p, state, report = run_email_editor_seed({"SEED_RESET_STORE": "1"})
pairs = state.get("routes") or []
rts = [r for _m, r in pairs]
chk = ((report or {}).get("checks") or {}).get("store reset first (SEED_RESET_STORE, wc-cleanup/v1/reset)") or {}
reset_at = rts.index("/wc-cleanup/v1/reset") if "/wc-cleanup/v1/reset" in rts else -1
before = pairs[:reset_at] if reset_at >= 0 else pairs
check("SEED_RESET_STORE: Basic is restored, then the reset, before any content step, and it is recorded",
      reset_at >= 0 and content_before_reset(pairs) == []
      and ("POST", "/wp/v2/users/1/application-passwords") in before
      and chk.get("ok") is True and state.get("reset_auth") == "Basic"
      and (report or {}).get("store_reset", {}).get("status") == 200
      and state.get("reset_basic_pws") == [state["app_pw"]],
      (rts[:4], state.get("reset_basic_pws"), chk, state.get("reset_auth")))
reset_uuid = state.get("app_uuid") or ""
delete_route = "/wp/v2/users/1/application-passwords/" + reset_uuid
after = pairs[reset_at + 1:] if reset_at >= 0 else []
check("#1151: after the reset, the stub saw DELETE for that uuid, and no conformance-reset-* password remains",
      reset_at >= 0 and after[:1] == [("DELETE", delete_route)] and conformance_reset_left(state) == [],
      (after[:4], conformance_reset_left(state)))

# #1151: the creds password is not an application password anymore. Form login still works.
# store_pages lets the rest of the seed finish, so a reset 401 is the failure that stops it.
p, state, report = run_email_editor_seed({"SEED_RESET_STORE": "1"}, revoked_basic=True, store_pages=True)
pairs = state.get("routes") or []
rts = [r for _m, r in pairs]
chk = ((report or {}).get("checks") or {}).get("store reset first (SEED_RESET_STORE, wc-cleanup/v1/reset)") or {}
reset_at = rts.index("/wc-cleanup/v1/reset") if "/wc-cleanup/v1/reset" in rts else -1
before = pairs[:reset_at] if reset_at >= 0 else pairs
check("#1151: a revoked Basic auth is restored, then the store resets, before any content step",
      p.returncode == 0 and chk.get("ok") is True and state.get("reset_auth") == "Basic"
      and (report or {}).get("store_reset", {}).get("status") == 200
      and state.get("reset_basic_pws") == [state["app_pw"]]
      and ("POST", "/wp/v2/users/1/application-passwords") in before
      and content_before_reset(pairs) == []
      and reset_at >= 0 and "/wp/v2/settings" in rts[reset_at + 1:],
      (p.returncode, rts[:6], state.get("reset_basic_pws"), content_before_reset(pairs), chk, (report or {}).get("failed")))
p, state, report = run_email_editor_seed({"SEED_RESET_STORE": "1"}, fail_app_delete=True)
left = conformance_reset_left(state)
err = p.stderr or ""
check("#1151: a failed revoke stops the seed and says the application password is still on the site",
      p.returncode == 1 and left != [] and "still on the site" in err and "The seed is stopping." in err
      and state["app_pw"] not in err,
      (p.returncode, left, err[-240:]))
# #1658: a failing reset keeps its status, the engine headers and a bounded body in the check event and in seed.json
fail = {"status": 500, "headers": {"x-write-loss": "3", "x-sql-failure": "disk I/O error", "x-pf-call": "abcd1234-0000-1111-2222-333344445555"},
        "body": '{"code":"internal_server_error","message":"' + ("boom " * 200) + '"}'}
p, state, report = run_email_editor_seed({"SEED_RESET_STORE": "1"}, reset_fail=fail)
ev = [json.loads(l.split(" ", 2)[2]) for l in (p.stdout or "").splitlines() if l.startswith("@event check ") and "wc-cleanup/v1/reset" in l]
sr = (report or {}).get("store_reset") or {}
check("#1658: a 500 reset keeps status, x-write-loss, x-sql-failure, x-pf-call and a bounded body in the event and seed.json",
      len(ev) == 1 and ev[0].get("ok") is False and ev[0].get("status") == 500
      and ev[0].get("x-write-loss") == "3" and ev[0].get("x-sql-failure") == "disk I/O error"
      and ev[0].get("x-pf-call") == "abcd1234-0000-1111-2222-333344445555"
      and "internal_server_error" in ev[0].get("body", "") and 0 < len(ev[0]["body"]) <= 300
      and sr.get("status") == 500 and sr.get("x-pf-call") == fail["headers"]["x-pf-call"],
      (ev, sr))
# #1664: a write answered x-write-loss: rolled-back is retried (2 retries at most); every other loss STOPs at once
RB = {"x-write-loss": "rolled-back", "x-pf-call": "641e3f81-5787-458b-922b-b1e6e7a29c67"}
UPCHK = "image image-02.png uploads under its own stem"
def retry_run(times, headers):
    p, state, report = run_email_editor_seed({"SEED_RETRY_BACKOFF": "0"}, missing_files=["image-02-150x150.png"], media_fail={"times": times, "headers": headers})
    evs = [json.loads(l.split(" ", 2)[2]) for l in (p.stdout or "").splitlines() if l.startswith("@event seed-retry ")]
    ups = [d for d in state.get("media_posted", []) if "image-02.png" in d]
    return p, evs, ups, ((report or {}).get("checks") or {}).get(UPCHK)
p, evs, ups, chk = retry_run(1, RB)
check("#1664: rolled-back once then 201: one retry event naming step, attempt, status, x-pf-call and x-write-loss; the upload passes",
      len(ups) == 2 and len(evs) == 1 and evs[0].get("attempt") == 1 and evs[0].get("status") == 500 and evs[0].get("x-write-loss") == "rolled-back"
      and evs[0].get("x-pf-call") == RB["x-pf-call"] and "image-02.png" in evs[0].get("step", "") and (chk is None or chk.get("ok") is True)
      and "image-02" not in " ".join((json.loads(l.split(" ", 2)[2]).get("name", "") for l in (p.stdout or "").splitlines() if l.startswith("@event check ") and '"ok": false' in l)),
      (len(ups), evs, chk, p.stdout[-400:]))
p, evs, ups, chk = retry_run(None, RB)
check("#1664: always rolled-back: 3 attempts (2 retries), 2 retry events, then the step STOPs the seed (exit 1)",
      len(ups) == 3 and len(evs) == 2 and [e["attempt"] for e in evs] == [1, 2] and chk is not None and chk.get("ok") is False and p.returncode == 1,
      (len(ups), evs, chk, p.returncode))
for label, hdrs in (("another x-write-loss value", {"x-write-loss": "3", "x-pf-call": "aaaa"}),
                    ("x-sql-failure", {"x-sql-failure": "disk I/O error", "x-pf-call": "aaaa"}),
                    ("x-sql-failure beside rolled-back", {"x-write-loss": "rolled-back", "x-sql-failure": "disk I/O error"}),
                    ("a plain 500, no loss header", {"x-pf-call": "aaaa"})):
    p, evs, ups, chk = retry_run(None, hdrs)
    check("#1664: %s: one attempt, no retry event, the step STOPs" % label,
          len(ups) == 1 and not evs and chk is not None and chk.get("ok") is False and p.returncode == 1, (len(ups), evs, chk, p.returncode))
p, state, report = run_email_editor_seed({"SEED_RESET_STORE": "1", "SEED_ALLOW_LOCAL": "1"}, no_marker=True)
check("SEED_RESET_STORE on a local site without the marker: refused (2), no reset",
      p.returncode == 2 and "/wc-cleanup/v1/reset" not in [r for _m, r in state.get("routes", [])] and "needs the throwaway marker" in (p.stdout + p.stderr), (p.returncode, (p.stdout + p.stderr)[-200:]))
p, state, report = run_email_editor_seed()
check("no SEED_RESET_STORE: the store is never reset", "/wc-cleanup/v1/reset" not in [r for _m, r in state.get("routes", [])], [r for _m, r in state.get("routes", [])][:3])

page = {"id": 7, "status": "publish", "slug": "cart", "link": "https://ex/cart/"}
check("wc_store_page_ok: published cart", _seed.wc_store_page_ok(7, page, "cart") is True)
check("wc_store_page_ok: string id", _seed.wc_store_page_ok("7", page, "cart") is True)
check("wc_store_page_ok: no trailing slash", _seed.wc_store_page_ok(7, dict(page, link="https://ex/cart"), "cart") is True)
check("wc_store_page_ok: home link is not the cart", _seed.wc_store_page_ok(7, dict(page, link="https://ex/?page_id=7"), "cart") is False)
check("wc_store_page_ok: missing page", _seed.wc_store_page_ok(7, None, "cart") is False)
check("wc_store_page_ok: other id", _seed.wc_store_page_ok(7, dict(page, id=8), "cart") is False)
check("wc_store_page_ok: draft", _seed.wc_store_page_ok(7, dict(page, status="draft"), "cart") is False)
check("wc_store_page_ok: zero option", _seed.wc_store_page_ok(0, page, "cart") is False)
rows = [(7, page, "cart"), (None, None, "checkout")]
check("wc_store_pages_missing: names the dead slug", _seed.wc_store_pages_missing(rows) == ["checkout"])

def fake_rest(route):
    if route.endswith("woocommerce_cart_page_id"):
        return 200, {"value": 7}
    if route.endswith("/pages/7"):
        return 200, page
    return 404, {"code": "rest_post_invalid_id"}

got = _seed.fetch_wc_store_pages(fake_rest)
check("fetch_wc_store_pages: four rows", len(got) == 4 and got[1][2] == "cart" and got[1][1]["id"] == 7, got)
check("fetch_wc_store_pages: a dead id is missing", _seed.wc_store_pages_missing(got) == ["shop", "checkout", "my-account"])

check("wc_public_page_ok: cart 200", _seed.wc_public_page_ok("cart", 200, "") is True)
check("wc_public_page_ok: cart 404", _seed.wc_public_page_ok("cart", 404, "") is False)
check("wc_public_page_ok: empty checkout redirects to cart", _seed.wc_public_page_ok("checkout", 302, "https://ex/cart/") is True)
check("wc_public_page_ok: checkout redirect home is not the store", _seed.wc_public_page_ok("checkout", 302, "https://ex/") is False)
check("wc_public_page_ok: checkout 200", _seed.wc_public_page_ok("checkout", 200, "") is True)

# #1401: SEED_RESET_GLOBAL_STYLES=1 resets the user global styles (and their revisions) through the marker's route.
GS = "/pf-conformance/v1/reset-global-styles"
GS_CHECK = "global styles reset (SEED_RESET_GLOBAL_STYLES, pf-conformance/v1/reset-global-styles): 0 posts and 0 revisions left"
gs_posts = lambda st: [r for r in st.get("routes", []) if r == ("POST", GS)]
p, state, report = run_email_editor_seed({"SEED_RESET_GLOBAL_STYLES": "1", "SPIKE_TOKEN": "tok-1401"})
gsr = (report or {}).get("global_styles_reset") or {}
check("#1401 SEED_RESET_GLOBAL_STYLES=1 on a marked throwaway: one POST to the reset route, checked ok, recorded",
      GS_CHECK not in ((report or {}).get("failed") or []) and len(gs_posts(state)) == 1 and ((report or {}).get("checks") or {}).get(GS_CHECK, {}).get("ok") is True
      and gsr.get("status") == 200 and gsr.get("revisions") == 44 and gsr.get("left_revisions") == 0, (p.returncode, gs_posts(state), gsr, p.stderr[-300:]))
p, state, report = run_email_editor_seed({"SEED_RESET_GLOBAL_STYLES": "1", "SPIKE_TOKEN": "tok-1401"}, gs_reply={"reset": True, "posts": 0, "revisions": 5, "left_posts": 1, "left_revisions": 5})
check("#1401 a reset that leaves a post or a revision behind fails the seed",
      GS_CHECK in ((report or {}).get("failed") or []), (p.returncode, (report or {}).get("failed")))
p, state, report = run_email_editor_seed({"SEED_RESET_GLOBAL_STYLES": "1", "SPIKE_TOKEN": "tok-1401"}, gs_missing=True)
failed = (report or {}).get("failed") or []
check("#1401 a marker without the reset route (404) fails, naming the redeploy",
      any("has no reset-global-styles route" in f and "redeploy" in f for f in failed), (p.returncode, failed))
p, state, report = run_email_editor_seed({"SEED_RESET_GLOBAL_STYLES": "1", "SPIKE_TOKEN": "tok-1401"})
check("#1401 the reset POST carries x-pf-conformance-reset: 1 and the spike token",
      state.get("gs_headers") == ("1", "tok-1401"), state.get("gs_headers"))
p, state, report = run_email_editor_seed({"SEED_RESET_GLOBAL_STYLES": "1"})
check("#1401 SEED_RESET_GLOBAL_STYLES=1 without SPIKE_TOKEN: refused (exit 2) before the route is called",
      p.returncode == 2 and "needs SPIKE_TOKEN" in p.stderr and not [r for r in state.get("routes", []) if r[1] == GS], (p.returncode, p.stderr[-200:]))
p, state, report = run_email_editor_seed()
check("#1401 without SEED_RESET_GLOBAL_STYLES: the route is never called, and seed.json has no global_styles_reset",
      not [r for r in state.get("routes", []) if r[1] == GS] and "global_styles_reset" not in (report or {}), (p.returncode, state.get("routes")))
p, state, report = run_email_editor_seed({"SEED_RESET_GLOBAL_STYLES": "1", "SEED_ALLOW_LOCAL": "1"}, no_marker=True)
check("#1401 SEED_RESET_GLOBAL_STYLES=1 on a local site with no marker: refused (exit 2), the route never called",
      p.returncode == 2 and "SEED_RESET_GLOBAL_STYLES=1 needs the throwaway marker" in p.stderr and not [r for r in state.get("routes", []) if r[1] == GS],
      (p.returncode, p.stderr[-200:], state.get("routes")))
# A site whose db_version is older than the build's (a sample store dumped on the previous WordPress): the permalink form is
# behind the upgrade prompt. The seed runs upgrade.php step 1, asks again, and saves the structure.
p, state, report = run_email_editor_seed(stale_db=True)
check("db_version stale: the seed runs upgrade.php step 1 and then POSTs the permalink form",
      state.get("db_upgraded") is True and state.get("permalink_posted") is True, (p.returncode, state.get("db_upgraded"), state.get("permalink_posted")))
p, state, report = run_email_editor_seed()
check("db_version current: no upgrade request, the permalink form is POSTed",
      not state.get("db_upgraded") and state.get("permalink_posted") is True, (state.get("db_upgraded"), state.get("permalink_posted")))
H = {"Location": "http://h:1/wp-admin/upgrade.php?_wp_http_referer=%2Fx"}
check("db_upgrade_pending: a 302 to upgrade.php on this host is, a 302 elsewhere or a 200 form is not",
      _seed.db_upgrade_pending(302, H, b"", "h:1") and _seed.db_upgrade_pending(302, {"location": "/wp-admin/upgrade.php?x=1"}, b"", "h:1")
      and not _seed.db_upgrade_pending(302, {"Location": "http://evil/wp-admin/upgrade.php"}, b"", "h:1")
      and not _seed.db_upgrade_pending(302, {"Location": "/wp-login.php"}, b"", "h:1")
      and not _seed.db_upgrade_pending(200, {}, b'<input name="_wpnonce" value="01">', "h:1")
      and _seed.db_upgrade_pending(200, {}, b'<a href="upgrade.php?step=1&amp;x">', "h:1"))
check("location_path: path only, 160 cap", _seed.location_path({"Location": "http://h/a/b?q=1"}) == "/a/b" and len(_seed.location_path({"Location": "/" + "x" * 300})) == 160)
# #4940: --email-editor save|restore on the same stub: one server, the option changes between the two calls.
def email_modes(steps, **flags):
    state = {"options": {EMAIL_OPT: "no"}, "puts": [], "reads": [], "odd": []}
    state.update(flags)
    Site.state = state
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    out = tempfile.mkdtemp(prefix="seed-opt-")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "B": "http://127.0.0.1:%d" % srv.server_address[1], "ADMIN_PASSWORD": "x"}
    codes = []
    for mode, set_to in steps:
        if set_to:
            state["options"][EMAIL_OPT] = set_to
        codes.append(subprocess.run([sys.executable, "-I", SEED, out, "--email-editor", mode], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60).returncode)
    srv.shutdown()
    shutil.rmtree(out)
    return codes, state

codes, state = email_modes([("save", ""), ("restore", "yes")])
check("--email-editor: restore writes the saved no over a leftover yes, and writes nothing else",
      codes == [0, 0] and state["options"][EMAIL_OPT] == "no" and state["puts"] == [(EMAIL_OPT, "no")] and not state["odd"], (codes, state))
codes, state = email_modes([("save", ""), ("restore", "yes")], freeze_email=True)
check("--email-editor: a write that does not stick exits 1", codes == [0, 1] and state["options"][EMAIL_OPT] == "yes", (codes, state))
codes, state = email_modes([("restore", "yes")])
check("--email-editor: restore with no saved value exits 1 and writes nothing", codes == [1] and not state["puts"], (codes, state))

print("%d failing" % len(fails))
sys.exit(1 if fails else 0)
