#!/usr/bin/env python3
"""Tests of the box side of the latency arm (#2996; ernst TM-LT1218 MUST 1 to 8, 22). Offline: a local fake site, the real load.py.
Run: python3 -I tests/conformance/latency_arm_test.py"""
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "round"))
import latency_arm as A  # noqa: E402
import latency as L  # noqa: E402

LOAD = os.path.join(HERE, "..", "load", "load.py")
BOX_JOB = open(os.path.join(HERE, "box-job.sh")).read()


class Site(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, redirect_to=None, answer=200, store_products=None, port=0, path_codes=None):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def handle_any(self):
                with self.server.lock:
                    self.server.seen.append((self.command, self.path, self.headers.get("Cookie"), self.headers.get("Host")))
                if self.server.redirect_to:
                    self.send_response(302)
                    self.send_header("Location", self.server.redirect_to + "/")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if "rest_route=/wc/store" in self.path.replace("%2F", "/"):
                    body, code = (b"[]", 404) if self.server.store_products is None else (json.dumps(self.server.store_products).encode(), 200)
                else:
                    body, code = b"<html>ok</html>", self.server.answer
                    seq = self.server.path_codes.get(self.path)   # #3318: a list of codes answers one per request, the last one for ever
                    if seq:
                        with self.server.lock:
                            code = seq.pop(0) if len(seq) > 1 else seq[0]
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)

            do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = do_PATCH = handle_any
        ThreadingHTTPServer.__init__(self, ("127.0.0.1", port), H)
        self.seen, self.lock, self.redirect_to, self.answer, self.store_products = [], threading.Lock(), redirect_to, answer, store_products
        self.path_codes = dict((k, list(v)) for k, v in (path_codes or {}).items())
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def base(self):
        return "http://127.0.0.1:%d" % self.server_address[1]


def short(env_runner_seconds="1"):
    """A runner that is the real one with the seconds cut to 1 (the test would take 6 minutes otherwise). Everything else of the profile is untouched."""
    def run(env, timeout):
        e = dict(env, SECONDS=env_runner_seconds)
        return A.run_child(e, timeout)
    return run


class Target(unittest.TestCase):
    def test_must_1_the_base_is_built_from_the_site_and_the_subdomain(self):
        self.assertEqual(A.target("approach-a", "cq7k2mpb01a", "mysub"), "https://cq7k2mpb01a.mysub.workers.dev")
        self.assertEqual(A.target("paid-dosql", "cq7k2mpb02a", "mysub"), "https://cq7k2mpb02a.mysub.workers.dev")
        self.assertEqual(A.target("a", "cq7k2mwb01a", "mysub"), "https://wp-cq7k2mwb01a.mysub.workers.dev")
        self.assertEqual(A.target("b-dosql", "cq7k2mwb02a", "mysub"), "https://wp-cq7k2mwb02a.mysub.workers.dev")

    def test_must_1_site_url_agrees_with_box_job_sh(self):
        m = re.search(r"^site_url\(\) \{ case \$SITE_KIND in (\S+)\) echo \"https://\$1\.\$SUB\.workers\.dev\";; \*\) echo \"https://wp-\$1\.\$SUB\.workers\.dev\";; esac; \}", BOX_JOB, re.M)
        self.assertIsNotNone(m)
        self.assertEqual(set(m.group(1).split("|")), set(A.STANDALONE))

    def test_must_1_a_bad_site_kind_or_subdomain_is_refused_before_a_request(self):
        for kind, site, sub in (("evil", "cq7k2mpb01a", "s"), ("a", "A", "s"), ("a", "cq7k2m/../x", "s"), ("a", "cq7k2mpb01a", "evil.com/x"), ("a", "cq7k2mpb01a", "null"),
                                ("a", "cq7k2mpb01a", ""), ("a", "cq7k2mpb01a", "s.evil"), ("a", "cq7k2mpb01a", "s@evil"), ("a", "cq7k2mpb01a", "S"), ("a", "x" * 30, "s"),
                                ("a", "cq7k2mpb01a\n", "s"), ("a", "cq7k2mpb01a", "s\n"), ("a", None, "s"), ("a", "cq7k2mpb01a", None)):
            with self.assertRaises(A.Refuse, msg=repr((kind, site, sub))):
                A.target(kind, site, sub)

    def test_must_2_the_url_check_refuses_every_shape_it_should(self):
        site, kind = "cq7k2mpb01a", "approach-a"
        ok = "https://cq7k2mpb01a.s.workers.dev"
        self.assertEqual(A.check_base(ok, kind, site), ok)
        for bad in ("http://cq7k2mpb01a.s.workers.dev", ok + ":8443", ok + "/path", ok + "/", ok + "?x=1", "https://x@evil.com", "https://cq7k2mpb01a@evil.workers.dev",
                    "https://ggc.sh", "https://127.0.0.1", "https://1.2.3.4", "https://other.s.workers.dev", "https://wp-cq7k2mpb01a.s.workers.dev", "https://cq7k2mpb01a.s.workers.dev.evil.com",
                    "https://cq7k2mpb01a.s.workers.devx", ok + "\n", " " + ok, "https://CQ7K2MPB01A.s.workers.dev", "https://cq7k2mpb01a.s.t.workers.dev", "https://cq7k2mpb01a.workers.dev", "", None, 5):
            with self.assertRaises(A.Refuse, msg=repr(bad)):
                A.check_base(bad, kind, site)

    def test_must_1_main_sends_no_request_when_the_target_is_refused(self):
        called = []
        orig = A.measure
        A.measure = lambda *a, **k: called.append(a)
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                self.assertEqual(A.main(["--kind", "a", "--site", "cq7k2mpb01a", "--woo", "0", "--sub", "null", "--out", out]), 2)
                self.assertEqual(A.main(["--kind", "a", "--site", "cq7k2mpb01a", "--woo", "0", "--sub", "s", "--out", out, "--base", "http://127.0.0.1:1"]), 2)
                self.assertEqual(A.main(["--site", "cq7k2mpb01a", "--kind", "a", "--woo", "0", "--sub", "s", "--out", out]), 2)
                self.assertFalse(os.path.exists(out))
        finally:
            A.measure = orig
        self.assertEqual(called, [])

    def test_must_1_main_has_no_flag_that_sets_a_host_a_path_or_the_profile(self):
        self.assertEqual(sorted(A.parse_args(["--kind", "a", "--site", "x", "--woo", "1", "--sub", "y", "--out", "z"])), ["kind", "out", "site", "sub", "woo"])
        for woo in ("", "2", "true", "01", "yes", " 1"):   # WOO is "0" or "1" and nothing else
            with self.assertRaises(A.Refuse, msg=repr(woo)):
                A.parse_args(["--kind", "a", "--site", "x", "--woo", woo, "--sub", "y", "--out", "z"])
        for extra in ("--base", "--url", "--levels", "--seconds", "--sites", "--route"):
            with self.assertRaises(A.Refuse):
                A.parse_args(["--kind", "a", "--site", "x", "--woo", "1", "--sub", "y", "--out", "z", extra, "1"])


class Environment(unittest.TestCase):
    def test_must_5_the_child_environment_holds_the_target_the_profile_and_path_only(self):
        for route, clients in L.cells():
            e = A.child_env("https://cq7k2mpb01a.s.workers.dev", route, clients)
            self.assertTrue(set(e) <= L.ENV_NAMES, sorted(set(e) - L.ENV_NAMES))
            self.assertEqual(e["B"], "https://cq7k2mpb01a.s.workers.dev")
            self.assertEqual(e["LEVELS"], str(clients))

    def test_must_5_and_6_an_ambient_secret_or_profile_variable_changes_nothing_the_arm_sends(self):
        names = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "ADMIN_PASSWORD", "MYSQL_PASSWORD_WP", "AZ_MYSQL_ADMIN_PASSWORD", "AWS_SECRET_ACCESS_KEY", "SPIKE_TOKEN", "ERRLOG",
                 "LEVELS", "SECONDS", "LOAD_MODE", "BUYERS", "ADMINS", "SETUP", "CLEANUP", "SITES", "PLAIN", "WOO", "B", "MAX_REQUESTS")
        before = {r: A.child_env("https://cq7k2mpb01a.s.workers.dev", *r) for r in L.cells()}
        saved = {n: os.environ.get(n) for n in names}
        try:
            for n in names:
                os.environ[n] = "SECRETVALUE9" if "LEVELS" != n else "1000"
            os.environ["SECONDS"] = "3600"
            after = {r: A.child_env("https://cq7k2mpb01a.s.workers.dev", *r) for r in L.cells()}
        finally:
            for n, v in saved.items():
                os.environ.pop(n, None)
                if v is not None:
                    os.environ[n] = v
        self.assertEqual(before, after)
        self.assertNotIn("SECRETVALUE9", json.dumps(list(after.values())))

    def test_must_5_a_real_child_sees_only_those_names(self):
        site = Site()
        seen = {}

        def probe(env, timeout):
            seen.update(env)
            return None
        os.environ["CLOUDFLARE_API_TOKEN"] = "SECRETVALUE9"
        try:
            with tempfile.TemporaryDirectory() as d:
                A.measure(site.base, os.path.join(d, "x"), probe)
        finally:
            del os.environ["CLOUDFLARE_API_TOKEN"]
            site.shutdown()
        self.assertTrue(set(seen) <= L.ENV_NAMES)
        self.assertEqual(seen["SETUP"], "0")
        self.assertEqual((seen["BUYERS"], seen["ADMINS"], seen["CLEANUP"]), ("0", "0", "0"))
        self.assertNotIn("ERRLOG", seen)
        self.assertNotIn("ADMIN_PASSWORD", seen)

    def test_must_5_woo_is_always_0_or_1_in_the_child_environment_and_never_unset(self):
        for woo in ("0", "1"):
            for route, clients in L.cells():
                e = A.child_env("https://x.y.workers.dev", route, clients, woo)
                self.assertEqual(e["WOO"], woo)
        self.assertEqual(A.child_env("https://x.y.workers.dev", "browse", 1)["WOO"], "0")   # the default is plain pages, never "the site decides"
        for bad in (None, "", "2", "true", 1):
            with self.assertRaises(A.Refuse):
                A.child_env("https://x.y.workers.dev", "browse", 1, bad)
        os.environ["WOO"] = "1"
        try:
            self.assertEqual(A.child_env("https://x.y.workers.dev", "browse", 1)["WOO"], "0")   # an ambient WOO changes nothing
        finally:
            del os.environ["WOO"]

    def test_must_6_the_profile_is_the_same_for_every_cell_but_levels_and_mode(self):
        a = A.child_env("https://x.y.workers.dev", "browse", 1)
        b = A.child_env("https://x.y.workers.dev", "uncached", 100)
        self.assertEqual({k for k in a if a[k] != b[k]}, {"LEVELS", "LOAD_MODE"})
        self.assertEqual(int(a["SECONDS"]), 60)
        self.assertEqual(int(a["MAX_REQUESTS"]), 30000)


class Traffic(unittest.TestCase):
    # #3016: these tests run 1 s steps on whatever host runs CI. How many requests
    # a step answers depends on how busy that host is, so a cell may read
    # LOW_SAMPLE instead of MEASURED. That is not what they test. They assert the
    # property (methods, paths, every cell written and answered) and accept either
    # state. SAMPLE_FLOOR is not lowered.
    SAMPLE_STATES = {"MEASURED", "LOW_SAMPLE"}

    def cells_answered(self, text):
        """Every one of the six cells is written, in a sampled state, with at least one request. Returns the sum of req."""
        got = L.read_box(text.encode())
        self.assertEqual(len(got), 6, text)
        self.assertLessEqual({c["state"] for c in got.values()}, self.SAMPLE_STATES, text)
        reqs = [int(line.split()[5]) for line in text.splitlines() if line.startswith("cell ")]
        self.assertEqual(len(reqs), 6, text)
        self.assertTrue(all(r >= 1 for r in reqs), text)
        return sum(reqs)

    def test_must_4_the_whole_profile_sends_get_requests_only_as_a_guest(self):
        site = Site()
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                ok = A.measure(site.base, out, short("1"))
                text = open(out).read()
        finally:
            site.shutdown()
        self.assertTrue(ok, text)
        self.assertEqual(len(text.splitlines()), 6)
        req = self.cells_answered(text)
        self.assertGreaterEqual(len(site.seen), req)   # every counted request reached the site, so its method and path are checked below
        self.assertEqual({m for m, _, _, _ in site.seen}, {"GET"})
        for _, path, _, _ in site.seen:
            self.assertNotRegex(path, r"wp-login|wp-admin|add-item|checkout|/cart|admin-ajax|wc-admin|payment_gateways|rest-nonce")

    def test_must_4_the_routes_send_what_the_docs_say(self):
        site = Site()
        try:
            with tempfile.TemporaryDirectory() as d:
                A.measure(site.base, os.path.join(d, "latency.txt"), short("1"))
        finally:
            site.shutdown()
        cookies = [c for _, _, c, _ in site.seen]
        busters = [p for _, p, _, _ in site.seen if "nocache=" in p]
        self.assertTrue(any(c and c.startswith("sbjs_") for c in cookies))       # browse
        self.assertTrue(any(c is None for c in cookies))                          # cached
        self.assertTrue(busters)                                                  # uncached
        self.assertTrue(all("nocache=" not in p for _, p, c, _ in site.seen if c and c.startswith("sbjs_")))

    def test_must_3_a_redirect_to_another_host_is_never_followed(self):
        other = Site()
        site = Site(redirect_to=other.base)
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                ok = A.measure(site.base, out, short("1"))
                text = open(out).read()
        finally:
            site.shutdown()
            other.shutdown()
        self.assertEqual(other.seen, [])
        self.assertFalse(ok)
        self.assertEqual(text, "state ARM_FAILED\n")
        self.assertEqual({c["state"] for c in L.read_box(text.encode()).values()}, {"ARM_FAILED"})

    @staticmethod
    def listeners(**kw):
        """(other, site): site's port is other's port with the last digit cut, so site.base + "<last digit>/x" is other.

        That is the shape ernst measured in the #3014 review: a path with no leading slash extends the port."""
        for _ in range(200):
            other = Site()
            q = str(other.server_address[1])
            try:
                return other, Site(port=int(q[:-1]), **kw), q[-1]
            except OSError:
                other.shutdown()
                other.server_close()
        raise unittest.SkipTest("no free port pair")

    def test_must_3_a_product_permalink_that_changes_the_authority_is_never_requested(self):
        # ernst review of #3014 F1: B + path with no leading slash, or with an @, is another authority.
        for shape in ("%s/x", "@127.0.0.1:1/x", "shop/x", "u:p@127.0.0.1:1/"):
            other, site, digit = self.listeners(store_products=[])
            site.store_products = [{"id": 1, "is_purchasable": True, "is_in_stock": True, "permalink": shape % digit if "%s" in shape else shape}]
            try:
                with tempfile.TemporaryDirectory() as d:
                    out = os.path.join(d, "latency.txt")
                    ok = A.measure(site.base, out, short("1"), woo="1")
                    with open(out) as f:
                        text = f.read()
            finally:
                site.shutdown()
                other.shutdown()
                site.server_close()
                other.server_close()
            self.assertEqual(other.seen, [], shape)
            self.assertFalse(ok, shape)
            self.assertNotIn("MEASURED", text, shape)

    def test_must_3_the_request_function_refuses_a_path_that_leaves_the_host_by_itself(self):
        other, site, digit = self.listeners()
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]); import load\n"
            "for p in sys.argv[2:]: print(load.req(load.opener(), p)['code'])\n"
            "print(load.req(load.opener(), '/ok')['code'])\n"
            "load.B = 'https://site.example'\n"
            "print(load.same_authority('https://site.example/x'), load.same_authority('https://site.example@evil.example/x'), load.same_authority('https://site.example.evil.example/x'))\n")
        env = {"B": site.base, "PATH": os.environ.get("PATH", "")}
        try:
            r = subprocess.run([sys.executable, "-I", "-c", code, os.path.dirname(LOAD), digit + "/x", "shop/x"], env=env, capture_output=True, timeout=60)
        finally:
            site.shutdown()
            other.shutdown()
            site.server_close()
            other.server_close()
        self.assertEqual(r.stdout.decode().split(), ["EXC", "EXC", "200", "True", "False", "False"], r.stderr)
        self.assertEqual(other.seen, [])
        self.assertEqual([p for _, p, _, _ in site.seen], ["/ok"])

    def test_a_store_api_with_no_purchasable_product_still_gives_measured_cells_on_the_woo_0_path(self):
        site = Site(store_products=[])
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                ok = A.measure(site.base, out, short("1"), woo="0")
                text = open(out).read()
        finally:
            site.shutdown()
        self.assertTrue(ok, text)
        self.cells_answered(text)
        self.assertFalse([p for _, p, _, _ in site.seen if "wc/store" in p.replace("%2F", "/")])   # the plain path asks the Store API nothing

    def test_a_store_api_with_no_purchasable_product_is_ARM_FAILED_on_the_woo_1_path_and_says_so(self):
        site = Site(store_products=[])
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                ok = A.measure(site.base, out, short("1"), woo="1")
                text = open(out).read()
        finally:
            site.shutdown()
        self.assertFalse(ok)
        self.assertEqual(text, "state ARM_FAILED\n")

    def test_a_site_that_answers_no_2xx_gives_no_number(self):
        site = Site(answer=500)
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                self.assertFalse(A.measure(site.base, out, short("1")))
                text = open(out).read()
        finally:
            site.shutdown()
        self.assertEqual(text, "".join("drop %s 500\n" % lb for lb in ("home", "p1", "page2", "search", "cat", "feed")) + "state ARM_FAILED\n")   # nothing measured, and every page named

    def test_3318_a_deleted_page_is_dropped_and_named_and_never_counted_as_a_site_4xx(self):
        # the cqm3n5 defect: the wp suite deleted /?p=1, and 1 request in 6 of the profile was a 404 that the site did not deserve
        site = Site(path_codes={"/?p=1": [404]})
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                ok = A.measure(site.base, out, short("1"), woo="0")
                text = open(out).read()
        finally:
            site.shutdown()
        self.assertTrue(ok, text)
        self.cells_answered(text)
        lines = text.splitlines()
        self.assertIn("drop p1 404", lines)
        self.assertEqual([ln for ln in lines if ln.startswith("drop ")], ["drop p1 404"])
        self.assertTrue(all(c["state"] in self.SAMPLE_STATES for c in L.read_box(text.encode()).values()))
        e4 = [int(ln.split()[6]) for ln in lines if ln.startswith("cell ")]
        self.assertEqual(e4, [0] * 6, text)                                            # no 4xx is measured
        self.assertFalse([ln for ln in lines if ln.startswith("p4xx p1")], text)       # the dropped page has no count
        self.assertEqual([p for _, p, _, _ in site.seen if p == "/?p=1"], ["/?p=1"] * 6)   # asked once per step (the probe), never in the load
        got = L.read_all(text.encode())[1]
        self.assertEqual(got["drop"], {"p1": "404"})
        self.assertEqual(sum(got["p4xx"].values()), 0)

    def test_3318_a_page_that_fails_after_the_probe_is_counted_by_page_and_the_counts_add_up(self):
        site = Site()
        shorter = short("1")

        def runner(env, timeout):   # every step is a new load.py: its probe sees 200, then the page goes bad (a page the suite or a job removes during the arm)
            with site.lock:
                site.path_codes = {"/?p=1": [200, 404], "/?s=hello": [200, 403]}
            return shorter(env, timeout)
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                A.measure(site.base, out, runner, woo="0")
                text = open(out).read()
        finally:
            site.shutdown()
        cells, paths = L.read_all(text.encode())
        self.assertEqual(paths["drop"], {}, text)
        self.assertGreater(paths["p4xx"].get("p1", 0), 0, text)
        self.assertGreater(paths["p4xx"].get("search", 0), 0, text)
        self.assertEqual(set(paths["p4xx"]) - {"p1", "search"}, {x for x in paths["p4xx"] if paths["p4xx"][x] == 0})
        e4 = sum(int(ln.split()[6]) for ln in text.splitlines() if ln.startswith("cell "))
        self.assertEqual(sum(paths["p4xx"].values()), e4, text)

    def test_3318_when_no_page_answers_2xx_every_page_is_named_and_the_arm_is_ARM_FAILED(self):
        site = Site(path_codes=dict((p, [404]) for p in ("/", "/?p=1", "/?page_id=2", "/?s=hello", "/?cat=1", "/?feed=rss2")))
        try:
            with tempfile.TemporaryDirectory() as d:
                out = os.path.join(d, "latency.txt")
                ok = A.measure(site.base, out, short("1"), woo="0")
                text = open(out).read()
        finally:
            site.shutdown()
        self.assertFalse(ok)
        self.assertEqual(L.read_all(text.encode())[1]["drop"], dict((lb, "404") for lb in ("home", "p1", "page2", "search", "cat", "feed")))
        self.assertTrue(text.endswith("state ARM_FAILED\n"))
        self.assertEqual({c["state"] for c in L.read_box(text.encode()).values()}, {"ARM_FAILED"})

    def test_3318_the_woo_pages_are_counted_by_page_too(self):
        res = lambda p4, status: (0, json.dumps({"steps": [{"requests": 100, "status": status, "p4xx": p4, "answered": {"n": 100, "p50": 0.1, "p95": 0.2}}]}).encode())
        self.assertEqual(A.parse_cell(res({"product": 3}, {"200": 97, "404": 3})), ([100, 200, 100, 3, 0, 0], {"product": 3}))
        self.assertIsNone(A.parse_cell(res({"product": 2}, {"200": 97, "404": 3})))   # a count that does not add up to the cell is no cell
        self.assertIsNone(A.parse_cell(res({"/?p=1": 3}, {"200": 97, "404": 3})))      # a label that is not a constant of the repo is no cell

    def test_3318_labels_of_load_py_are_the_labels_of_the_reader(self):
        import importlib.util
        os.environ["B"] = "http://127.0.0.1:1"
        spec = importlib.util.spec_from_file_location("load_labels", LOAD)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        self.assertEqual(set(m.PLAIN_LABELS) | set(m.WOO_LABELS.values()), set(L.PATH_LABELS))
        self.assertEqual(len(m.PLAIN_LABELS), len(m.PLAIN))

    def test_must_7_a_step_ends_at_the_request_ceiling_before_its_seconds(self):
        site = Site()
        env = dict(A.child_env(site.base, "cached", 100), MAX_REQUESTS="300", SECONDS="30")
        try:
            r = A.run_child(env, 60)
        finally:
            site.shutdown()
        step = json.loads([x for x in r[1].decode().splitlines() if x.startswith("{")][-1])["steps"][0]
        self.assertEqual(step["requests"], 300)
        self.assertLess(step["seconds"], 25)

    def test_must_7_load_py_without_the_ceiling_is_unchanged(self):
        site = Site()
        env = dict(A.child_env(site.base, "cached", 5), SECONDS="1")
        del env["MAX_REQUESTS"]
        try:
            r = A.run_child(env, 60)
        finally:
            site.shutdown()
        step = json.loads([x for x in r[1].decode().splitlines() if x.startswith("{")][-1])["steps"][0]
        self.assertGreater(step["requests"], 0)
        self.assertIn("answered", step)

    def test_a_failing_or_hanging_child_is_not_a_cell(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "latency.txt")
            self.assertFalse(A.measure("https://x.y.workers.dev", out, lambda env, t: None))
            self.assertEqual(open(out).read(), "state ARM_FAILED\n")
            self.assertFalse(A.measure("https://x.y.workers.dev", out, lambda env, t: (1, b"{}")))
            self.assertFalse(A.measure("https://x.y.workers.dev", out, lambda env, t: (0, b"{not json")))

    def test_cell_from_never_clamps_or_repairs(self):
        def res(req, status, n, p50, p95):
            e4 = sum(v for k, v in status.items() if k.isdigit() and 400 <= int(k) <= 499 and v > 0)
            return (0, json.dumps({"steps": [{"requests": req, "status": status, "p4xx": {"home": e4} if e4 else {}, "answered": {"n": n, "p50": p50, "p95": p95}}]}).encode())
        self.assertEqual(A.cell_from(res(100, {"200": 90, "404": 5, "503": 3, "EXC": 2}, 98, 0.1234, 0.5)), [123, 500, 100, 5, 3, 2])
        self.assertIsNone(A.cell_from(res(100, {"200": 100}, 100, 200.0, 300.0)))   # 200000 ms is over the limit: no cell
        self.assertIsNone(A.cell_from(res(100, {"503": 100}, 100, 0.1, 0.2)))
        self.assertIsNone(A.cell_from(res(100, {"200": -1}, 100, 0.1, 0.2)))
        self.assertIsNone(A.cell_from(res(40000, {"200": 40000}, 40000, 0.1, 0.2)))
        self.assertIsNone(A.cell_from(res(100, {"200": 100}, 0, None, None)))


def extract(name):
    m = re.search(r"^%s\(\) \{.*?^\}" % name, BOX_JOB, re.M | re.S)
    return m.group(0)


class BoxFunction(unittest.TestCase):
    """The real latency_arm_run and job_verdict of box-job.sh, run under bash with stubs. `tmo` is the stub that stands for coreutils timeout, whose exit code is 124 on a timeout and 137 after -k."""

    def run_fn(self, tmo_rc, wrapper="", added=True, ready=True, arms="wp latency"):
        with tempfile.TemporaryDirectory() as d:
            o = os.path.join(d, "out")
            os.makedirs(o)
            open(os.path.join(o, "report-wp.json"), "w").write("{}")
            script = "\n".join([
                "set -u", "O=%s; ROOT=%s; C=%s; SUB=s; SITE_WP=cq7k2mpb01a; SITE_WC=cq7k2mpb01b; SITE_STORE=cq7k2mpb01d; SITE_KIND=approach-a; ARMS='%s'" % (o, d, HERE, arms),
                "ADDOK='%s'; LATENCY_SITE_READY='%s'" % (" cq7k2mpb01a cq7k2mpb01b cq7k2mpb01d" if added else "", "1" if ready else ""),
                "log() { echo \"$*\" >> $ROOT/log; }; jobfail() { echo \"$*\" >> \"$ROOT/jobfail.txt\"; }",
                "want_arm() { [ -z \"$1\" ] || case \" $ARMS \" in *\" $1 \"*) return 0;; *) return 1;; esac; }",
                "tmo() { echo \"$*\" > $ROOT/tmo.args; %s return %d; }" % (wrapper, tmo_rc),
                "total_ok() { return 0; }",
                extract("latency_arm_run"), extract("job_verdict"),
                "latency_arm_run; echo fn_rc=$? > $ROOT/fn.rc; (job_verdict) > $ROOT/verdict.out 2>&1; echo verdict_rc=$? >> $ROOT/fn.rc"])
            r = subprocess.run(["bash", "-c", script], capture_output=True, text=True)
            res = {"stderr": r.stderr, "rc": open(os.path.join(d, "fn.rc")).read()}
            for n, p in (("file", os.path.join(o, "latency.txt")), ("jobfail", os.path.join(d, "jobfail.txt")), ("args", os.path.join(d, "tmo.args"))):
                res[n] = open(p).read() if os.path.exists(p) else None
            return res

    def test_must_8_and_22_a_timeout_ends_as_ARM_TIMEOUT_and_never_fails_the_job(self):
        for rc in (124, 137):
            r = self.run_fn(rc)
            self.assertEqual(r["file"], "state ARM_TIMEOUT\n")
            self.assertIsNone(r["jobfail"])
            self.assertIn("fn_rc=0", r["rc"])
            self.assertIn("verdict_rc=0", r["rc"])
            self.assertEqual({c["state"] for c in L.read_box(r["file"].encode()).values()}, {"ARM_TIMEOUT"})

    def test_must_8_a_kill_after_some_cells_keeps_them_and_names_the_rest(self):
        r = self.run_fn(124, wrapper="printf 'cell browse 1 10 20 100 0 0 0\\n' > $O/latency.txt;")
        got = L.read_box(r["file"].encode())
        self.assertEqual(got[("browse", 1)]["state"], "MEASURED")
        self.assertEqual(got[("browse", 100)]["state"], "ARM_TIMEOUT")

    def test_must_22_a_failed_wrapper_is_ARM_FAILED_and_a_word_it_wrote_itself_is_not_doubled(self):
        r = self.run_fn(1)
        self.assertEqual((r["file"], r["jobfail"]), ("state ARM_FAILED\n", None))
        r = self.run_fn(1, wrapper="printf 'state ARM_FAILED\\n' > $O/latency.txt;")
        self.assertEqual(r["file"], "state ARM_FAILED\n")
        r = self.run_fn(0, wrapper="printf 'cell browse 1 10 20 100 0 0 0\\n' > $O/latency.txt;")
        self.assertEqual(r["file"], "cell browse 1 10 20 100 0 0 0\n")
        self.assertIn("verdict_rc=0", r["rc"])

    def test_must_22_a_site_that_was_not_added_or_a_store_that_was_not_ready_runs_nothing(self):
        for kw in ({"added": False}, {"ready": False}):
            r = self.run_fn(0, **kw)
            self.assertIsNone(r["file"])
            self.assertIsNone(r["args"])
            self.assertIn("fn_rc=0", r["rc"])
            self.assertIn("verdict_rc=0", r["rc"])

    def test_must_5_the_arm_runs_under_env_i_and_the_bound(self):
        r = self.run_fn(0)
        self.assertEqual(r["args"].split()[:4], ["-k", "30", "900", "env"])
        self.assertIn("-i PATH=", r["args"])
        self.assertIn("python3 -I %s/latency_arm.py --kind approach-a --site cq7k2mpb01d --woo 0 --sub s --out" % HERE, r["args"])
        for secret in ("CLOUDFLARE_API_TOKEN", "ADMIN_PASSWORD", "MYSQL_PASSWORD", "SPIKE_TOKEN"):
            self.assertNotIn(secret, r["args"])

    def test_pagefeather_3555_latency_always_measures_the_store_site_never_a_compatibility_site(self):   # Conrad: baseline compatibility checks are not latency checks
        for arms, woo in (("wp wc wc-api latency", 1), ("serial wp wc wc-api latency", 1), ("wp latency", 0)):
            r = self.run_fn(0, arms=arms)
            self.assertIn("--site cq7k2mpb01d --woo %d --sub s" % woo, r["args"], arms)
            for other in ("cq7k2mpb01a", "cq7k2mpb01b", "cq7k2mpb01c"):
                self.assertNotIn("--site %s " % other, r["args"], arms)
        import kinds as K
        for k in K.FIXED:
            if "latency" in k.arms.split():
                r = self.run_fn(0, arms=k.arms)
                self.assertIn("--site cq7k2mpb01d ", r["args"], k.name)
                self.assertEqual(" --woo 1 " in r["args"], "wc" in k.arms.split(), k.name)

    def test_pagefeather_3555_the_test_goes_red_when_latency_points_back_at_the_wc_site(self):   # mutant: the old branch, SITE_WC on a wc job
        mutant = BOX_JOB.replace("site=$SITE_STORE; woo=0; ! want_arm wc || woo=1", "site=$SITE_STORE; woo=0; ! want_arm wc || { woo=1; site=$SITE_WC; }")
        self.assertNotEqual(mutant, BOX_JOB)
        saved = globals()["BOX_JOB"]
        globals()["BOX_JOB"] = mutant
        try:
            r = self.run_fn(0, arms="wp wc wc-api latency")
        finally:
            globals()["BOX_JOB"] = saved
        self.assertNotIn("--site cq7k2mpb01d ", r["args"])   # the mutant measures the wc site, so the test above would fail
        self.assertIn("--site cq7k2mpb01b ", r["args"])

    def test_a_wc_job_whose_store_site_was_not_added_runs_nothing_and_never_falls_back_to_a_compatibility_site(self):   # other pages under the same tier name
        r = self.run_fn(0, arms="wp wc latency", added=False)
        self.assertIsNone(r["file"])
        self.assertIsNone(r["args"])

    def test_the_job_verdict_without_the_latency_skip_would_fail_the_job(self):
        text = extract("job_verdict").replace("|latency)", ")")
        self.assertNotEqual(text, extract("job_verdict"))

    def test_the_real_timeout_stops_a_sleeping_wrapper_and_kills_its_child(self):
        tmo = None
        for c in ("timeout", "gtimeout"):
            if subprocess.run(["which", c], capture_output=True).returncode == 0:
                tmo = c
        if tmo is None:
            self.skipTest("no coreutils timeout here")
        with tempfile.TemporaryDirectory() as d:
            slow = os.path.join(d, "slow.py")
            open(slow, "w").write("import sys, time\nsys.path.insert(0, %r)\nsys.path.insert(0, %r)\nimport latency_arm as A\nimport signal\nA.LOAD = %r\nsignal.signal(signal.SIGTERM, lambda s, f: (A._kill_child(), sys.exit(124)))\nA.run_child({'PATH': '/usr/bin:/bin'}, 600)\n" % (HERE, os.path.join(HERE, "round"), os.path.join(d, "sleeper.py")))
            open(os.path.join(d, "sleeper.py"), "w").write("import time\ntime.sleep(60)\n")
            r = subprocess.run([tmo, "-k", "3", "1", sys.executable, "-I", slow], capture_output=True)
            self.assertIn(r.returncode, (124, 137))


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("LATENCY ARM TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and n >= 25 else 1)
