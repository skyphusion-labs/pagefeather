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
                return self.send(200, b"0123456789")
            if u.path == "/wp-admin/":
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


def main():
    case("upgrade runs and every row is equal", lambda s: None)
    case("a db_version that did not move fails", lambda s: setattr(s, "code", 61833), "db-version-moved")
    case("a db_version that is not the expected one fails", lambda s: setattr(s, "code", 64000), "db-version")
    case("a lost row fails", lambda s: setattr(s, "lose", 1), "counts-equal")
    case("a dead product page fails", lambda s: setattr(s, "product_status", 500), "product-page")
    case("an options page that hides db_version is could-not-measure, never a pass", lambda s: setattr(s, "hide_db", True), "db-version")
    case_no_woo()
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
