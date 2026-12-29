#!/usr/bin/env python3
"""Tests of upgrade-check.py (#2547) against a stub WordPress: python3 -I tests/conformance/upgrade-check-test.py

The stub answers what the check asks (form login, REST totals, wp-admin redirect to upgrade.php, options.php, front and product page). Each
guard is shown to FAIL on its own defect: a db_version that did not move, one that is not the expected number, a lost row, a dead product
page, an options page that hides db_version. A stub proves the decision path, not the real site: the live row is the proof."""
import json, os, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
CHECK = os.path.join(HERE, "upgrade-check.py")


class Site:
    def __init__(self):
        self.no_woo = False
        self.login_code = None   # when set, the login POST answers this status
        self.nonce_code = None   # when set, rest-nonce answers this status
        self.loc = None   # when set, /wp-admin/ answers 302 to this Location (a hostile or odd redirect target)
        self.hits = []    # every path the stub was asked for
        self.db, self.code, self.lose, self.product_status, self.hide_db, self.counts = 61833, 64486, 0, 200, False, {"posts": 1, "pages": 1, "users": 1, "media": 0, "products": 0}


def handler(site):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send(self, code, body=b"", headers=None):
            self.send_response(code)
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            u = urlsplit(self.path)
            q = parse_qs(u.query)
            route = (q.get("rest_route") or [""])[0]
            site.hits.append(self.path)
            if u.path.startswith("/ok/"):
                return self.send(200, b"settled")
            if u.path == "/":
                if route:
                    key = {"/wp/v2/posts": "posts", "/wp/v2/pages": "pages", "/wp/v2/users": "users", "/wp/v2/media": "media", "/wc/v3/products": "products"}.get(route)
                    if key == "products" and site.no_woo:
                        return self.send(404)
                    return self.send(200, b"[]", {"X-WP-Total": str(site.counts[key])}) if key else self.send(404)
                return self.send(200, b"home")
            if u.path == "/wp-login.php":
                return self.send(200, b"login")
            if u.path == "/wp-admin/admin-ajax.php":
                if site.nonce_code:
                    return self.send(site.nonce_code, b"private-body-4937")
                return self.send(200, b"0123456789")
            if u.path == "/wp-admin/":
                if site.loc:
                    return self.send(302, b"", {"Location": site.loc.replace("{B}", "http://127.0.0.1:%d" % self.server.server_port).replace("{PORT}", str(self.server.server_port))})
                if site.db != site.code:
                    return self.send(302, b"", {"Location": "/wp-admin/upgrade.php?_wp_http_referer=%2Fwp-admin%2F"})
                return self.send(200, b"dashboard")
            if u.path == "/wp-admin/upgrade.php":
                if q.get("step") == ["1"]:
                    site.db = site.code
                    site.counts["posts"] -= site.lose
                return self.send(200, b"upgraded")
            if u.path == "/wp-admin/options.php":
                tag = b"" if site.hide_db else ('<input type="text" name="db_version" id="db_version" value="%d" />' % site.db).encode()
                return self.send(200, b"<html>" + tag + b"</html>")
            if u.path == "/product/upgrade-probe/":
                return self.send(site.product_status)
            return self.send(404)

        def do_POST(self):
            u = urlsplit(self.path)
            q = parse_qs(u.query)
            route = (q.get("rest_route") or [""])[0]
            n = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(n)
            if u.path == "/wp-login.php":
                if site.login_code:
                    return self.send(site.login_code, b"private-body-4937")
                return self.send(302, b"", {"Location": "/wp-admin/"})
            key = {"/wp/v2/posts": "posts", "/wp/v2/pages": "pages", "/wp/v2/users": "users", "/wp/v2/media": "media", "/wc/v3/products": "products"}.get(route)
            if key == "products" and site.no_woo:
                return self.send(404)
            if key:
                site.counts[key] += 1
                body = {"id": 7, "permalink": "http://x/product/upgrade-probe/"} if key == "products" else {"id": 1}
                return self.send(201, json.dumps(body).encode(), {"Content-Type": "application/json"})
            return self.send(404)
    return H


def run(site, mode, *paths, env=None):
    srv = HTTPServer(("127.0.0.1", 0), handler(site))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    e = {"PATH": os.environ.get("PATH", ""), "B": "http://127.0.0.1:%d" % srv.server_port, "ADMIN_PASSWORD": "pw-for-the-stub", "UPGRADE_RETRY_S": "0", "EXPECT_DB_VERSION": "64486", "EXPECT_DB_MODE": "moved"}
    e.update(env or {})
    try:
        r = subprocess.run([sys.executable, "-I", CHECK, mode] + list(paths), env=e, capture_output=True, text=True, timeout=120)
    finally:
        srv.shutdown()
    return r


def case(name, mutate, expect_fail=None, env=None, pre=None):
    site = Site()
    if pre:
        pre(site)   # the state of the site the OLD release built, before the seed reads it
    with tempfile.TemporaryDirectory() as d:
        b, a = os.path.join(d, "before.json"), os.path.join(d, "after.json")
        r = run(site, "seed", b)
        assert r.returncode == 0, "%s: the seed failed: %s" % (name, r.stdout[-400:])
        mutate(site)
        r = run(site, "check", b, a, env=env)
        out = r.stdout
        if expect_fail is None:
            assert r.returncode == 0 and "upgrade-check: PASS" in out, "%s: should pass: %s" % (name, out[-600:])
            doc = json.load(open(a))
            assert doc["ok"] and doc["db_version"] == 64486 and "pw-for-the-stub" not in out + json.dumps(doc), name
        else:
            assert r.returncode == 1, "%s: should exit 1, exit %s: %s" % (name, r.returncode, out[-600:])
            assert ("FAIL " + expect_fail) in out, "%s: expected FAIL %s, got: %s" % (name, expect_fail, out[-600:])
    print("ok  ", name)


def case_status():
    """#4937: a failed login or REST nonce keeps the HTTP status in the check, in the seed and in the check after the upgrade. No body, no password."""
    for check_name, attr, code in (("login", "login_code", 503), ("rest-nonce", "nonce_code", 500)):
        with tempfile.TemporaryDirectory() as d:
            b, a = os.path.join(d, "before.json"), os.path.join(d, "after.json")
            site = Site()
            setattr(site, attr, code)
            r = run(site, "seed", b)
            doc = json.load(open(b))
            assert r.returncode == 1 and doc["checks"][check_name].get("status") == code, "seed %s: the status is not kept: %s" % (check_name, doc["checks"])
            assert "private-body-4937" not in json.dumps(doc) and "pw-for-the-stub" not in json.dumps(doc), doc
            site = Site()
            assert run(site, "seed", b).returncode == 0
            setattr(site, attr, code)
            r = run(site, "check", b, a)
            doc = json.load(open(a))
            assert r.returncode == 1 and doc["checks"][check_name].get("status") == code, "check %s: the status is not kept: %s" % (check_name, doc["checks"])
    print("ok   #4937: a failed login and a failed REST nonce keep the HTTP status")


def case_no_woo():
    site = Site()
    site.no_woo = True
    with tempfile.TemporaryDirectory() as d:
        b, a = os.path.join(d, "before.json"), os.path.join(d, "after.json")
        r = run(site, "seed", b)
        assert r.returncode == 1 and "FAIL product-made" in r.stdout, "WooCommerce 404: the seed must FAIL product-made: %s %s" % (r.returncode, r.stdout[-500:])
        site2 = Site()   # a before file with no product and no product count (as a passing seed on a WooCommerce-less site once wrote)
        json.dump({"counts": {"posts": 1, "pages": 1, "users": 1, "media": 0, "products": None}, "db_version": 61833}, open(b, "w"))
        r = run(site2, "check", b, a)
        assert r.returncode == 1 and "FAIL product-page" in r.stdout and "FAIL counts-equal" in r.stdout, "no product in the before file: check must FAIL product-page and counts-equal: %s %s" % (r.returncode, r.stdout[-600:])
    print("ok   WooCommerce missing is red in the seed and in the check, never a skip")


def update_run(site, check=None, env=None):
    global CHECK
    old = CHECK
    CHECK = check or old
    try:
        return run(site, "update", env=env)
    finally:
        CHECK = old


def case_update():
    r = update_run(Site())
    assert r.returncode == 0 and "db-update: PASS" in r.stdout and "pw-for-the-stub" not in r.stdout + r.stderr, "update: a store at the old db_version must pass after step 1: %s" % r.stdout[-500:]
    print("ok   update: a store dumped on the previous WordPress is updated, wp-admin answers 200 and db_version is the code's")
    s = Site(); s.db = s.code
    r = update_run(s)
    assert r.returncode == 0 and "no upgrade page was offered" in r.stdout, "update: a current store passes with no upgrade step: %s" % r.stdout[-400:]
    print("ok   update: a store already at the code's db_version passes, no upgrade page offered")
    s = Site(); s.code = 61833; s.db = 61833
    r = update_run(s)
    assert r.returncode == 1 and "FAIL db-version" in r.stdout, "update: a db_version that is not the expected number must fail: %s" % r.stdout[-400:]
    print("ok   update: a store whose db_version is not the build's fails (db-version pinned)")
    s = Site(); s.hide_db = True
    r = update_run(s)
    assert r.returncode == 1 and "FAIL db-version" in r.stdout and "unreadable" in r.stdout, "update: an options page that hides db_version is could-not-measure: %s" % r.stdout[-400:]
    print("ok   update: an options page that hides db_version is a failure, never a pass")
    r = update_run(Site(), env={"EXPECT_DB_VERSION": ""})
    assert r.returncode != 0 and "EXPECT_DB_VERSION" in r.stdout + r.stderr and "PASS" not in r.stdout, "update: no expected number must refuse: %s" % r.stdout[-300:]
    print("ok   update: refuses to run with no expected db_version")
    src = open(CHECK).read()
    old = 'check("db-version", v == expect, "stored'
    assert src.count(old) == 1
    with tempfile.TemporaryDirectory() as d:
        m = os.path.join(d, "mut.py")
        open(m, "w").write(src.replace(old, 'check("db-version", True, "stored'))
        s = Site(); s.code = 61833; s.db = 61833
        r = update_run(s, check=m)
        assert r.returncode == 0, "MUTANT the db_version pin removed must pass the wrong store (the test can go red): %s" % r.stdout[-300:]
        m2 = os.path.join(d, "mut2.py")
        open(m2, "w").write(src.replace("    ok, note = run_upgrade(o)\n    check(\"wp-admin-load\", ok, note)\n    c, path, _ = follow", "    ok, note = True, \"skipped\"\n    check(\"wp-admin-load\", ok, note)\n    c, path, _ = follow"))
        r = update_run(Site(), check=m2)
        assert r.returncode == 1, "MUTANT the update step skipped must leave the store at the old db_version and fail: %s" % r.stdout[-300:]
    print("ok   update mutants: the db_version pin and the update step each turn the test red")


def case_hostile():
    """pagefeather#3447 (ernst): the Location is the site's choice. It is requested only on B's exact origin without userinfo, and a printed path never carries a value or text. {B} and {PORT} stand for the stub's own origin and port."""
    src = open(CHECK).read()

    def go(loc, check=None):
        s = Site()
        s.loc = loc
        r = update_run(s, check=check)
        return r, s, r.stdout + r.stderr

    evil = Site()
    esrv = HTTPServer(("127.0.0.1", 0), handler(evil))
    threading.Thread(target=esrv.serve_forever, daemon=True).start()
    try:
        r, s, out = go("http://127.0.0.1:%d/ok/x" % esrv.server_port)
        assert r.returncode == 1 and "FAIL wp-admin-settled: HTTP 302 at (other host)" in out and not evil.hits, "other host: not requested, not settled: %s" % out[-500:]
        print("ok   update: a Location on another host is not requested and is not settled")
    finally:
        esrv.shutdown()
    r, s, out = go("{B}.evil.invalid/ok/x")
    assert r.returncode == 1 and "FAIL wp-admin-settled: HTTP 302 at (other host)" in out and "evil.invalid" not in out and not any(h.startswith("/ok/") for h in s.hits), "look-alike host: %s" % out[-500:]
    print("ok   update: a look-alike host (B plus a suffix) is not requested and its name is not printed")
    r, s, out = go("{B}@evil.invalid/ok/x")
    assert r.returncode == 1 and "at (other host)" in out and "evil.invalid" not in out, "userinfo to another host: %s" % out[-500:]
    r, s, out = go("http://user:pw@127.0.0.1:{PORT}/ok/x")
    assert r.returncode == 1 and "at (other host)" in out and not any(h.startswith("/ok/") for h in s.hits) and "user:pw" not in out, "userinfo on the own host: %s" % out[-500:]
    print("ok   update: a Location with userinfo is refused, on the own host too, and is not requested")
    r, s, out = go("/ok/AbCdEf123456789aBcDeF012")
    assert "AbCdEf123456789aBcDeF012" not in out and "FAIL wp-admin-settled" not in out and "at /ok/{x}" in out, "value segment: %s" % out[-500:]
    print("ok   update: a value-like segment in the settled path prints as {x}")
    r, s, out = go("/ok/a%20finalize%20start%20(job%20rc%200)")
    assert "finalize start" not in out and "%20" not in out and "at /?" in out, "text in the path: %s" % out[-500:]
    print("ok   update: text in the settled path never reaches the output (the path reads /?)")
    r, s, out = go("/ok/x?k=secretval#frag")
    assert "secretval" not in out and "frag" not in out and "at /ok/x" in out, "query: %s" % out[-400:]
    print("ok   update: the query and the fragment are not printed")
    with tempfile.TemporaryDirectory() as d:
        def mut(name, old, new, loc, expect_red):
            text = src
            for o, n in zip(old if isinstance(old, tuple) else (old,), new if isinstance(new, tuple) else (new,)):
                assert text.count(o) == 1, name
                text = text.replace(o, n)
            m = os.path.join(d, name + ".py")
            open(m, "w").write(text)
            r, s, out = go(loc, check=m)
            assert expect_red(s, out), "MUTANT %s stayed green (the test cannot go red): %s" % (name, out[-400:])
        mut("host", "if mine is None or _origin(full) != mine:", "if not full.startswith(B):", "{B}.evil.invalid/ok/x", lambda s, out: "at (other host)" not in out)
        mut("userinfo", " or u.username is not None or u.password is not None or \"@\" in u.netloc", "", "http://user:pw@127.0.0.1:{PORT}/ok/x", lambda s, out: any(h.startswith("/ok/") for h in s.hits))
        mut("where", "    p = re.sub(r\"/[0-9]+(?=/|$)\", \"/{id}\", p)\n    if not re.fullmatch", "    return p\n    if not re.fullmatch", "/ok/a%20finalize%20start%20(job%20rc%200)", lambda s, out: "%20" in out)
        mut("token", "\"{x}\" if _tokenish(seg) else seg", "seg", "/ok/AbCdEf123456789aBcDeF012", lambda s, out: "AbCdEf123456789aBcDeF012" in out)
        mut("query", ("    try:\n        p = urllib.parse.urlsplit(path).path or \"/\"", "[A-Za-z0-9._/{}-]*\", p)"), ("    try:\n        p = path or \"/\"", "[A-Za-z0-9._/{}?=_-]*\", p)"), "/ok/x?k=secretval", lambda s, out: "secretval" in out)
    print("ok   update mutants: the origin check, the userinfo refusal, the path rule, the value mask and the query strip each turn the test red")


def main():
    case_update()
    case_hostile()
    case("upgrade runs and every row is equal", lambda s: None)
    case("a db_version that did not move fails", lambda s: setattr(s, "code", 61833), "db-version-moved")
    case("a db_version that is not the expected one fails", lambda s: setattr(s, "code", 64000), "db-version")
    case("a lost row fails", lambda s: setattr(s, "lose", 1), "counts-equal")
    case("a dead product page fails", lambda s: setattr(s, "product_status", 500), "product-page")
    case("an options page that hides db_version is could-not-measure, never a pass", lambda s: setattr(s, "hide_db", True), "db-version")
    case_no_woo()
    case_status()
    at_new = lambda s: setattr(s, "db", 64486)   # the old release builds the same WordPress: db_version is already the code's
    same = {"EXPECT_DB_MODE": "same"}
    case("same WordPress: an upgrade that leaves db_version equal passes in mode same", lambda s: None, env=same, pre=at_new)
    case("same WordPress: a db_version that moved fails in mode same", lambda s: None, "db-version-same", env=same)
    case("same WordPress: a db_version equal to before but not the expected number fails", lambda s: setattr(s, "code", 64000), "db-version", env=same, pre=lambda s: (at_new(s), setattr(s, "db", 64000)))
    case("different WordPress: an unchanged db_version fails in mode moved (a same-WordPress site cannot pass as moved)", lambda s: None, "db-version-moved", pre=at_new)
    for name, env in (("no mode", {"EXPECT_DB_MODE": ""}), ("a mode that is neither", {"EXPECT_DB_MODE": "either"}), ("no expected number", {"EXPECT_DB_VERSION": ""})):
        site = Site()
        with tempfile.TemporaryDirectory() as d:
            b, a = os.path.join(d, "before.json"), os.path.join(d, "after.json")
            run(site, "seed", b)
            r = run(site, "check", b, a, env=env)
            assert r.returncode != 0 and "are required" in r.stdout + r.stderr and "PASS" not in r.stdout, "%s: the check must refuse to run: %s" % (name, r.stdout[-300:] + r.stderr[-300:])
        print("ok  ", "the check refuses to run with " + name)
    print("all upgrade-check tests passed")


if __name__ == "__main__":
    main()
