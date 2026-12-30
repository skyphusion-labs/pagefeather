#!/usr/bin/env python3
"""Tests of tests/conformance/where_probe.py and round/where.py (pagefeather#4939). Stdlib only; a local HTTP server, no network."""
import contextlib
import http.server
import io
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "round"))
import classify as C  # noqa: E402
import where as W  # noqa: E402
import where_probe as P  # noqa: E402

TOKEN = "TOKwhere4939"
NM = W.NOT_MEASURED


class Site(http.server.BaseHTTPRequestHandler):
    mode = "ok"
    seen = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        Site.seen.append((self.path, self.headers.get("x-spike-token")))
        if Site.mode == "hang":
            time.sleep(1.5)
            return
        if Site.mode == "trickle":   # an answer that never ends: each read is inside the socket timeout
            self.wfile.write(b"HTTP/1.1 200 OK\r\n")
            for _ in range(30):
                self.wfile.write(b"x-a: 1\r\n")
                self.wfile.flush()
                time.sleep(0.1)
            return
        if Site.mode == "redirect":
            self.send_response(302)
            self.send_header("location", "/elsewhere")
            self.end_headers()
            return
        self.send_response(500 if Site.mode == "500" else 200)
        if Site.mode != "bare":
            self.send_header("cf-ray", "8f1a2b3c4d5e6f70-LAX")
            self.send_header("cf-placement", "remote-IAD")
            self.send_header("x-d1-calls", "20")
            self.send_header("x-d1-ms", "250")
        self.send_header("content-length", "0")
        self.end_headers()


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, *a):   # a client that gave up is the point of some cases
        pass


class Probe(unittest.TestCase):
    def setUp(self):
        Site.mode, Site.seen = "ok", []
        self.srv = Server(("127.0.0.1", 0), Site)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:%d" % self.srv.server_address[1]
        self.dir = tempfile.mkdtemp()
        self.out = os.path.join(self.dir, "where.txt")

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        if os.path.lexists(self.out):
            os.unlink(self.out)
        os.rmdir(self.dir)

    def run_probe(self, phase="before", **kw):
        P.probe(self.base, TOKEN, phase, self.out, **kw)
        with open(self.out) as f:
            return f.read()

    def test_ten_probes_and_no_token_in_the_record(self):
        text = self.run_probe()
        self.assertEqual(text, "where probe before LAX remote-IAD 20 250\n" * 10)
        self.assertNotIn(TOKEN, text)
        self.assertEqual(len(Site.seen), 11)   # one warm-up that is not recorded
        self.assertEqual(len({p for p, _ in Site.seen}), 11)   # every request is uncached
        self.assertEqual({t for _, t in Site.seen}, {TOKEN})

    def test_an_answer_with_no_header_is_not_a_zero(self):
        Site.mode = "bare"
        self.assertEqual(self.run_probe(), "where probe before - - - -\n" * 10)

    def test_an_error_status_gives_no_query_time(self):
        Site.mode = "500"
        self.assertEqual(self.run_probe(), "where probe before LAX remote-IAD - -\n" * 10)

    def test_a_redirect_is_not_followed_with_the_token(self):
        Site.mode = "redirect"
        self.run_probe()
        self.assertNotIn("/elsewhere", [p for p, _ in Site.seen])

    def test_a_dead_site(self):
        self.base = "http://127.0.0.1:1"
        self.assertEqual(self.run_probe(), "where probe before - - - -\n" * 10)

    def test_a_hang_ends_at_the_request_limit(self):
        Site.mode = "hang"
        t = time.monotonic()
        self.assertEqual(self.run_probe(request_s=0.1, total_s=20), "where probe before - - - -\n" * 10)
        self.assertLess(time.monotonic() - t, 3)

    def test_an_answer_that_trickles_ends_at_the_request_limit(self):
        Site.mode = "trickle"
        t = time.monotonic()
        self.run_probe(request_s=0.2, total_s=20)
        self.assertLess(time.monotonic() - t, 5)

    def test_the_whole_probe_has_a_limit(self):
        Site.mode = "hang"
        t = time.monotonic()
        text = self.run_probe(request_s=10, total_s=0.3)
        self.assertLess(time.monotonic() - t, 2)
        self.assertEqual(text, "where probe before - - - -\n" * 10)

    def test_the_out_file_is_never_followed_through_a_link(self):   # suite code can write where the probe writes
        victim = os.path.join(self.dir, "victim")
        with open(victim, "w") as f:
            f.write("keep\n")
        os.symlink(victim, self.out)
        with self.assertRaises(OSError):
            P.probe(self.base, TOKEN, "before", self.out)
        with open(victim) as f:
            self.assertEqual(f.read(), "keep\n")
        self.assertEqual(Site.seen, [])
        os.unlink(victim)

    def test_a_late_signal_never_leaves_the_probe_and_the_handler_is_restored(self):
        before, real = signal.getsignal(signal.SIGALRM), signal.setitimer

        def early(which, seconds, *a):   # the timer fires as soon as it is armed
            if seconds:
                raise P.Late()
            return real(which, seconds, *a)
        with mock.patch.object(P.signal, "setitimer", early):
            self.assertEqual(self.run_probe(), "where probe before - - - -\n" * 10)
        self.assertEqual(signal.getsignal(signal.SIGALRM), before)

    def test_the_token_is_read_from_stdin_and_not_from_the_environment(self):
        argv = ["--kind", "a", "--site", "x", "--sub", "s", "--phase", "before", "--out", self.out]
        got = []
        with mock.patch.object(P.LA, "target", lambda *a: self.base), mock.patch.object(P, "probe", lambda b, token, *a: got.append(token)), mock.patch.dict(os.environ, {"SPIKE_TOKEN": "TOKfromenv"}):
            for text in (TOKEN + "\n", ""):
                with mock.patch.object(P.sys, "stdin", io.StringIO(text)), contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(P.main(argv), 0)
        self.assertEqual(got, [TOKEN])

    def test_the_command_exits_0_when_it_cannot_probe(self):
        for argv in ([], ["--kind", "a", "--site", "../x", "--sub", "s", "--phase", "before", "--out", self.out]):
            self.assertEqual(P.main(argv), 0)
        self.assertEqual(Site.seen, [])


def shell_fn(name):
    with open(os.path.join(HERE, "box-job.sh")) as f:
        m = re.search(r"^%s\(\) \{(?:[^\n]*\}[ \t]*(?:#[^\n]*)?$|.*?^\})" % name, f.read(), re.M | re.S)
    return m.group(0) if m else ""


class Box(unittest.TestCase):
    """The two parts of box-job.sh that the probe needs, run alone."""

    def bash(self, script):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        with open(os.path.join(d, "s.sh"), "w") as f:   # a file: with -c the script text is a variable of the shell
            f.write(script)
        r = subprocess.run(["bash", "s.sh"], cwd=d, env={"PATH": os.environ["PATH"], "ROOT": d}, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
        return r, d

    def test_only_a_line_of_the_probe_shape_reaches_conditions_txt(self):
        good = "where probe before LAX remote-IAD 20 250\nwhere probe after - - - -\n"
        bad = "job failures: none\nwhere region iad\nwhere probe after LAX - 1 1 extra\n  where probe after LAX - 1 1\nwhere probe during LAX - 1 1\n"
        with open(os.path.join(HERE, "box-job.sh")) as f:
            self.assertTrue("\n    where_lines\n" in f.read(), "conditions.txt does not use where_lines")
        r, _ = self.bash('printf %%s %s > "$ROOT/where.txt"; %s\nwhere_lines' % (shlex.quote(bad + good), shell_fn("where_lines")))
        self.assertEqual((r.returncode, r.stdout), (0, "".join("  %s\n" % x for x in good.splitlines())))
        for setup in ('printf "nothing\\n" > "$ROOT/where.txt"', ':', 'printf %%s %s > "$ROOT/v"; ln -s v "$ROOT/where.txt"' % shlex.quote(good)):
            r, _ = self.bash("%s; %s\nwhere_lines" % (setup, shell_fn("where_lines")))
            self.assertEqual((r.returncode, r.stdout), (0, ""), setup)

    def test_the_token_goes_to_the_probe_on_stdin_and_stays_in_no_variable(self):
        script = """%s
%s
C=c; SITE_WP=site; SITE_KIND=a; SUB=s
log() { :; }
tmo() { shift; "$@"; }
site_secrets() { APW=PWplanted99; STOK=TOKplanted88; }
python3() { local got; IFS= read -r got; echo "stdin=$got env=$(env | grep -c TOKplanted88) argv=$(printf '%%s ' "$@" | grep -c TOKplanted88)"; }
where_probe_first; where_probe_run after
for v in $(compgen -v); do [ "$v" = _ ] || case ${!v-} in *TOKplanted88*) echo "left in $v";; esac; done
echo done
""" % (shell_fn("where_probe_run"), shell_fn("where_probe_first"))
        r, _ = self.bash(script)
        self.assertEqual(r.stdout, "stdin=TOKplanted88 env=0 argv=0\n" * 2 + "done\n", r.stderr)


def cond(*lines):
    return ("recorded x\n" + "".join("  where %s\n" % x for x in lines)).encode()


class Reader(unittest.TestCase):
    def test_values(self):
        lines = ["region lax"] + ["probe before LAX local-LAX 20 %d" % (200 + 20 * i) for i in range(5)] + ["probe after SJC remote-IAD 10 300"] * 5 + ["probe after SJC remote-IAD 9 9000"]
        v = W.values(cond(*lines))
        self.assertEqual(v, {"region": "lax", "ray_before": "LAX", "ray_after": "SJC", "placement_before": "local-LAX", "placement_after": "remote-IAD",
                             "ms_p50": "14.0", "ms_p90": "30.0", "probes": "10", "timed": "10"})
        few = W.values(cond("probe before LAX - 20 250", "probe before LAX - 2 900"))
        self.assertEqual((few["probes"], few["ms_p50"]), ("1 (fewer than 10)", "12.5"))
        none = W.values(cond("probe before LAX - 2 900"))
        self.assertEqual((none["probes"], none["ms_p50"]), ("0 (fewer than 10)", NM))
        self.assertTrue(W.values_ok(few) and W.values_ok(none))
        self.assertTrue(W.values_ok(v))

    def test_a_query_time_of_0_ms_is_not_a_measurement(self):   # a clock that stands still during a query, as in a Durable Object
        v = W.values(cond(*["probe before DTW - 64 0"] * 10 + ["probe after DTW - 64 0"] * 10))
        self.assertEqual((v["ms_p50"], v["ms_p90"], v["probes"], v["timed"]), (NM, NM, "20", "0 (fewer than 10)"))
        self.assertTrue(W.values_ok(v))
        mixed = W.values(cond(*["probe before DTW - 64 0"] * 10 + ["probe after DTW - 20 250"] * 3))
        self.assertEqual((mixed["ms_p50"], mixed["probes"], mixed["timed"]), ("12.5", "13", "3 (fewer than 10)"))
        text = W.render_file({"tag": "cqbbbb", "date": "2026-12-29", "sha": "b" * 40, "tiers": {"w-b-dosql": v}}, None, {})
        self.assertIn("0 ms is not a measurement", text)

    def test_a_bad_where_in_a_stored_end_gives_a_fixed_word(self):
        import cstate as CS
        r = C.classify_end({"arms": ["wp"], "scan": "release", "files": {"conditions.txt": cond("region lax")}})
        end = {k: r[k] for k in ("end", "code", "line", "arms", "rc", "where")}
        self.assertIsNone(CS._end_bad(end))
        self.assertEqual(CS._end_bad(dict(end, where={"region": "planted"})), "END_WHERE")

    def test_nothing_read_is_not_measured_never_zero(self):
        v = W.values(cond("region -", "probe before - - - -", "probe after - - - -"))
        self.assertEqual(set(v.values()), {NM})
        self.assertTrue(W.values_ok(v))

    def test_a_line_of_another_shape_is_not_read(self):
        v = W.values(cond("region LAX1", "probe before LAX local-LAX 0 200", "probe before lax x 1 1", "probe during LAX - 1 1"))
        self.assertEqual(set(v.values()), {NM})

    def test_no_line_at_all(self):
        self.assertIsNone(W.values(b"recorded x\n"))
        self.assertIsNone(W.values(None))

    def test_the_probe_never_changes_the_end_of_a_job(self):
        base = {"arms": ["wp"], "scan": "release", "files": {"conditions.txt": b"recorded x\n"}}
        want = C.classify_end(base)
        for lines in (("probe before - - - -",), ("probe before LAX - 20 99999",), ("garbage",)):
            got = C.classify_end(dict(base, files={"conditions.txt": cond(*lines)}))
            got.pop("where", None)
            self.assertEqual(got, want)

    def test_the_end_carries_the_values_only_of_a_released_box(self):
        base = {"arms": ["wp"], "files": {"conditions.txt": cond("region lax")}}
        self.assertEqual(C.classify_end(dict(base, scan="release"))["where"]["region"], "lax")
        self.assertNotIn("where", C.classify_end(dict(base, scan="hold")))

    def test_the_run_file_shows_this_round_beside_the_last_pinned_one(self):
        now = W.values(cond("region lax", "probe before LAX local-LAX 20 250"))
        old = W.render_file({"tag": "cqaaaa", "date": "2026-12-25", "sha": "a" * 40, "tiers": {"w-kind-a": dict(now, ms_p50="12.1")}}, None, {})
        text = W.render_file({"tag": "cqbbbb", "date": "2026-12-29", "sha": "b" * 40, "tiers": {"w-kind-a": now}}, "cqaaaa", W.parse_file(old))
        self.assertIn("| Tier | Value | cqbbbb | cqaaaa |", text)
        self.assertIn("| w-kind-a | ms per query p50 | 12.5 | 12.1 |", text)
        self.assertIn("not from the requests of the suite", text)
        self.assertIn("| w-kind-a | cf-ray location after | not measured | not measured |", text)
        self.assertEqual(W.parse_file(text), {"w-kind-a": now})

    def test_the_latest_box_of_each_job_is_reported_and_a_silent_box_is_not_measured(self):
        import results as R
        v = W.values(cond("region lax"))
        info = {"sha": "a" * 40, "now": 0, "started": 0, "boxes": {
            "b01": {"job": "w-kind-a", "end": {"where": W.values(cond("region sjc"))}}, "b02": {"job": "w-kind-a", "end": {"where": v}},
            "b03": {"job": "w-b-dosql", "end": None}}}
        date = R._date
        R._date = lambda i, b: "2026-12-29"
        try:
            got = R.build_where(info)
            self.assertEqual(got["tiers"], {"w-kind-a": v, "w-b-dosql": W.not_measured()})
            self.assertIsNone(R.build_where(dict(info, boxes={"b03": info["boxes"]["b03"]})))
        finally:
            R._date = date

    def test_a_pinned_round_with_no_file_is_not_measured(self):
        root = tempfile.mkdtemp()
        os.rmdir(root)
        self.assertEqual(W.last_pinned(root, b"not json"), (None, {}))


if __name__ == "__main__":
    unittest.main()
