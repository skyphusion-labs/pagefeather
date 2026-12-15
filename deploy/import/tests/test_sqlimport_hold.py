#!/usr/bin/env python3
"""sqlimport.py hold / unhold, and where mysql.sh calls them (#2594).

A client load into a live approach A store failed ROWS DIFFER: the site's cron wrote rows during the load. The import
now holds the cron (POST /_hold) before the first change and ends the hold only after the row check passes.
Run: python3 deploy/import/tests/test_sqlimport_hold.py
"""
import http.server
import json
import os
import re
import subprocess
import sys
import threading
import unittest

here = os.path.dirname(os.path.abspath(__file__))
client = os.path.join(here, "..", "sqlimport.py")
mode = {"m": "ok"}
seen = []
state = {"until": None, "leg": 0}


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, obj=None, raw=None):
        b = raw if raw is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def answer(self):
        seen.append((self.command, self.path, self.headers.get("x-spike-token")))
        m = mode["m"]
        if m == "forbidden":
            return self.send(403, raw=b"forbidden")
        if m == "old":  # a build before #2594: WordPress answers /_hold with its 404 page
            return self.send(404, raw=b"<!DOCTYPE html><title>Page not found</title>")
        if m == "error":
            return self.send(500, raw=b"error")
        if m == "off":
            return self.send(200, {"ok": True, "held": False, "until": None, "cron": "off"})
        if self.command == "POST":
            if "off=1" in self.path:
                state["until"] = None
            else:
                state["until"] = 1_700_003_600_000
        held = state["until"] is not None and m != "stuck"
        out = {"ok": True, "held": held, "until": state["until"] if held else None}
        if m != "noleg":  # "noleg": a build before the legRunning field
            # "leg": a cron leg that started before the hold runs for state["leg"] more GETs; "legstuck": it never ends
            running = m == "legstuck" or (m == "leg" and self.command == "GET" and state["leg"] > 0)
            if m == "leg" and self.command == "GET" and state["leg"] > 0:
                state["leg"] -= 1
            out["legRunning"] = running
        return self.send(200, out)

    def do_GET(self):
        self.answer()

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        self.answer()


def run(*args):
    return subprocess.run([sys.executable, client, *args], capture_output=True, text=True,
                          env={**os.environ, "SPIKE_TOKEN": "fixture-only", "HOLD_LEG_SETTLE_S": "0.05", "HOLD_LEG_WAIT_S": "1"})


class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.srv.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        seen.clear(); state["until"] = None; state["leg"] = 0; mode["m"] = "ok"

    def test_hold_posts_ms_and_reads_back(self):
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 0, r.stderr)
        # The read back, then a second quiet read LEG_SETTLE_S later: no cron leg runs (#1748 live run 2).
        self.assertEqual([s[:2] for s in seen], [("POST", "/_hold?ms=3600000"), ("GET", "/_hold"), ("GET", "/_hold")])
        self.assertTrue(all(s[2] == "fixture-only" for s in seen))
        self.assertIn("held until 2023-11-14T23:13:20Z (read back)", r.stdout)

    def test_hold_waits_for_a_running_leg(self):
        mode["m"] = "leg"; state["leg"] = 3
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("still running; waiting for it to end", r.stderr)
        self.assertIn("the running cron leg has ended (read back twice)", r.stdout)
        self.assertIn("held until", r.stdout)
        self.assertEqual(sum(1 for s in seen if s[0] == "GET"), 5, "3 reads with the leg running, then 2 quiet ones")

    def test_hold_stops_when_the_leg_never_ends(self):
        mode["m"] = "legstuck"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 1)
        self.assertIn("CRON LEG STILL RUNNING after 1 s with the hold set. Nothing was changed", r.stderr)

    def test_build_without_leg_field_warns_and_goes_on(self):
        mode["m"] = "noleg"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("does not report a running cron leg", r.stderr)
        self.assertIn("held until", r.stdout)

    def test_unhold_reads_back_false(self):
        run("hold", self.url); seen.clear()
        r = run("unhold", self.url)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([s[:2] for s in seen], [("POST", "/_hold?off=1"), ("GET", "/_hold")])
        self.assertIn("ended and read back", r.stdout)

    def test_cron_off_is_not_a_failure(self):
        mode["m"] = "off"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("cron is off", r.stdout)

    def test_old_build_warns_and_goes_on(self):
        mode["m"] = "old"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 0)
        self.assertIn("WARNING cron hold: NOT held: /_hold answered 404", r.stderr)
        self.assertIn("ROWS DIFFER", r.stderr)

    def test_hold_not_read_back_stops(self):
        mode["m"] = "stuck"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 1)
        self.assertIn("CRON NOT HELD: /_hold answered 200, read back 200", r.stderr)
        self.assertIn("Nothing was changed", r.stderr)

    def test_server_error_stops(self):
        mode["m"] = "error"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 1)
        self.assertIn("CRON NOT HELD: /_hold answered 500", r.stderr)

    def test_transport_error_stops(self):
        r = run("hold", "http://127.0.0.1:9")
        self.assertEqual(r.returncode, 1)
        self.assertIn("CRON NOT HELD: /_hold answered 0", r.stderr)

    def test_hold_optional_goes_on(self):
        mode["m"] = "error"
        r = subprocess.run([sys.executable, client, "hold", self.url], capture_output=True, text=True,
                           env={**os.environ, "SPIKE_TOKEN": "fixture-only", "HOLD_OPTIONAL": "1"})
        self.assertEqual(r.returncode, 0)
        self.assertIn("WARNING cron hold: NOT held: /_hold answered 500", r.stderr)
        self.assertIn("HOLD_OPTIONAL=1", r.stderr)

    def test_unhold_failure_warns(self):
        mode["m"] = "error"
        r = run("unhold", self.url)
        self.assertEqual(r.returncode, 0)
        self.assertIn("WARNING cron hold: hold NOT ended", r.stderr)

    def test_wrong_token_stops(self):
        mode["m"] = "forbidden"
        r = run("hold", self.url)
        self.assertEqual(r.returncode, 1)
        self.assertIn("refused the token (403). Nothing was changed", r.stderr)

    def test_mysql_sh_order(self):
        src = open(os.path.join(here, "..", "mysql.sh")).read()
        body = src[src.index("a_load() {"):]
        pos = {k: body.index(k) for k in ("a_load_ddl\n", 'sqlimport.py" hold "$URL"', 'sqlimport.py" unversion', "a_load_client\n",
                                          "rows: every table matches", 'sqlimport.py" unhold "$URL"')}
        order = sorted(pos, key=pos.get)
        self.assertEqual(order, ["a_load_ddl\n", 'sqlimport.py" hold "$URL"', 'sqlimport.py" unversion', "a_load_client\n",
                                 "rows: every table matches", 'sqlimport.py" unhold "$URL"'])
        self.assertRegex(body, re.compile(r'\[ "\$\{A_LOAD_VIA:-\}" != mysql \] \|\| python3 "\$IMP/sqlimport.py" unhold "\$URL"'))


if __name__ == "__main__":
    unittest.main()
