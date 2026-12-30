#!/usr/bin/env python3
"""Tests of the COLLECT entry points and the outside world adapters (#2762; ernst TM-CA1216 MUST 12, 16, 23, 25, 31).
Run: python3 -I tests/conformance/round/main_test.py. Every secret here is planted and fake; a run that prints one, or its base64, fails the suite."""
import base64
import contextlib
import io
import json
import os
import re
import sys
import tarfile
import tempfile
import unittest
import urllib.parse
from unittest.mock import Mock, patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import app_auth as AA  # noqa: E402
import classify as C  # noqa: E402
import collect as CO  # noqa: E402
import collect_io as IO  # noqa: E402
import collect_main as M  # noqa: E402
import broker as REALB  # noqa: E402
import pins  # noqa: E402
import r2 as R2  # noqa: E402
import record as REC  # noqa: E402
import results as R  # noqa: E402
import rfakes as F  # noqa: E402
from parallel import Refused as PRefused  # noqa: E402
from kinds import Refused as KRefused  # noqa: E402

VALUES = {n: ("val-%s-" % n) + "q7" * 24 for n in M.ALL_SECRET_NAMES}


def pins_file(d, values=VALUES):
    p = os.path.join(d, "secret_pins.json")
    with open(p, "w") as f:
        json.dump({n: [pins.pin_of(n, v)] for n, v in values.items()}, f)
    return p


def no_secret_in(testcase, text):
    for n, v in VALUES.items():
        testcase.assertNotIn(v, text, n)
        testcase.assertNotIn(base64.b64encode(v.encode()).decode(), text, n)
        testcase.assertNotIn(base64.urlsafe_b64encode(v.encode()).decode(), text, n)


class Cloud(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.pf = pins_file(self.d)
        self.env = dict(VALUES)

    def run_cloud(self, env=None, **kw):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = M.cloud(os.path.join(self.d, "out"), environ=self.env if env is None else env, now=F.NOW, pins_path=self.pf, **kw)
        out = json.load(open(os.path.join(self.d, "out", "out.json")))
        return rc, out, buf.getvalue()

    def test_a_good_environment_with_no_round_runs_and_writes_a_valid_artifact(self):
        rc, out, log = self.run_cloud(make_store=lambda sec: F.FakeStore(None), make_ops=lambda sec: None)
        self.assertEqual((rc, out["status"]), (0, "no_round"))
        R.validate_out(out)
        no_secret_in(self, log + json.dumps(out))

    def test_a_canary_abort_names_the_first_defect_in_the_summary_line(self):   # #3376: round-wait (fleet-chezmoi 3015) reads `codes` of this exact line as <stem>:<CODE>
        st, ops, rec = F.build(kinds=("p-approach-a", "w-b-dosql"), mode="canary")
        w = "cq7k2mw-b02"
        ops.status[w], ops.outputs[w] = "FAILED", F.stop_output("node FAILED: reads [v18.1.0]", 11)
        rc, out, log = self.run_cloud(make_store=lambda sec: st, make_ops=lambda sec: ops)
        first = log.splitlines()[0]
        self.assertEqual(rc, 0)   # #4658 M1: the word is not measured; the `verdict` job makes the run red, not this step
        self.assertRegex(first, r"^COLLECT closed tag cq7k2m codes [A-Za-z0-9_:,-]+ rows [0-9]+ issues [0-9]+$")
        codes = first.split(" codes ", 1)[1].split(" rows ", 1)[0].split(",")
        self.assertIn(w + ":NODE_V18", codes)
        self.assertEqual(first, "COLLECT %s tag %s codes %s rows %d issues %d" % (out["status"], out["tag"], ",".join(out["codes"]), len(out["rows"]), len(out["issues"])))

    def test_each_secret_replaced_in_turn_means_no_cloud_call_at_all(self):   # MUST 31, red case of the addendum
        for name in M.CLOUD_SECRETS:
            seen = []
            env = dict(self.env, **{name: "attacker-controlled-value-" + "z" * 30})
            rc, out, log = self.run_cloud(env, make_store=lambda sec: seen.append("store"), make_ops=lambda sec: seen.append("ops"))
            self.assertEqual((seen, out["status"], out["codes"]), ([], "pin_refused", ["PIN_MISMATCH"]), name)
            self.assertIn(name, out["issues"][0]["body"])
            self.assertIn("A round may be open", out["issues"][0]["body"])
            self.assertIn("COLLECT REFUSED PIN_MISMATCH %s" % name, log)
            no_secret_in(self, log + json.dumps(out))
            self.assertNotIn("attacker-controlled", log + json.dumps(out))

    def test_an_absent_or_empty_secret_and_a_missing_pin_file_refuse_the_same_way(self):
        for name in M.CLOUD_SECRETS:
            for env in ({k: v for k, v in self.env.items() if k != name}, dict(self.env, **{name: ""})):
                seen = []
                rc, out, _ = self.run_cloud(env, make_store=lambda sec: seen.append(1))
                self.assertEqual((seen, out["codes"]), ([], ["PIN_ABSENT"]), name)
        seen = []
        self.pf = os.path.join(self.d, "missing.json")
        rc, out, _ = self.run_cloud(make_store=lambda sec: seen.append(1))
        self.assertEqual((seen, out["codes"]), ([], ["PIN_FILE_BAD"]))

    def test_an_exception_text_never_reaches_the_artifact_or_the_log(self):   # MUST 25e
        def boom(sec):
            raise RuntimeError("Vultr said default_password=%s" % VALUES["VULTR_API_KEY"])
        rc, out, log = self.run_cloud(make_store=boom)
        self.assertEqual((rc, out["codes"]), (1, ["RUNTIMEERROR"]))
        no_secret_in(self, log + json.dumps(out))
        self.assertNotIn("default_password", log + json.dumps(out))

    def test_a_full_pass_against_the_fakes_leaks_no_planted_value_into_log_or_artifact(self):
        st, ops, rec = F.build()
        ops.status["cq7k2mp-b01"], ops.outputs["cq7k2mp-b01"] = "done", F.good_output()
        rc, out, log = self.run_cloud(make_store=lambda sec: st, make_ops=lambda sec: ops)
        self.assertEqual((rc, out["status"], out["closed"], len(out["rows"])), (0, "closed", True, 3))
        no_secret_in(self, log + json.dumps(out))

    def test_a_box_whose_last_failed_line_is_cut_on_a_space_does_not_stop_the_pass(self):   # pagefeather#3256: the real shape of round cqm3n5
        stem = "cq7k2mp-b01"
        st, ops, rec = F.build()
        last = "x" * 107 + " tail words the cut drops"   # "job FAILED: " is 12 characters, so the 120th of the line is a space
        ops.status[stem] = "FAILED"
        ops.outputs[stem] = {"decision": "release", "hits": 0, "patterns": {}, "files": {"conditions.txt": b"", "job.log": ("finalize start (job rc 22)\njob FAILED: " + last + "\n").encode()}}
        rc, out, log = self.run_cloud(make_store=lambda sec: st, make_ops=lambda sec: ops)
        self.assertNotIn("COLLECT STOPPED", log)
        self.assertEqual(rc, 0)   # #4658 M1: the word is not measured; the `verdict` job makes the run red, not this step
        line = st.cstate()["boxes"][stem]["end"]["line"]
        self.assertEqual(line, M.CO.C.safe_line(line))
        self.assertFalse(line.endswith(" "))

    def test_a_stop_on_an_unread_record_names_the_http_status_as_a_number(self):   # pagefeather#3843
        def stops(sec):
            raise CO.RecordBad("RECORD_UNREADABLE", 503)
        rc, out, log = self.run_cloud(make_store=stops)
        self.assertEqual((rc, out["status"], out["codes"]), (1, "stopped", ["RECORD_UNREADABLE"]))
        self.assertIn("COLLECT STOPPED RECORD_UNREADABLE http_status=503\n", log)
        self.assertIn("code RECORD_UNREADABLE, HTTP status 503.", out["issues"][0]["body"])
        R.validate_out(out)

    def test_a_refused_state_names_the_check_and_the_box_in_the_log_and_the_issue(self):   # pagefeather#3256
        stem = "cq7k2mp-b01"
        st, ops, rec = F.build()
        cs = CO.CS.empty(rec["run_id"], "")
        cs["boxes"][stem] = CO.CS.box_entry()
        cs["boxes"][stem]["end"] = {"end": "defect", "code": "UNCLASSIFIED", "line": "ends with a space ", "arms": {}, "rc": None}
        with self.assertRaises(CO.K.Refused) as cm:
            CO.CS.validate(cs)
        self.assertEqual((cm.exception.code, cm.exception.subject), ("CSTATE_BOX_END_LINE", stem))
        self.assertNotIn("ends with a space", str(cm.exception))

        def stops(sec):
            raise cm.exception
        rc, out, log = self.run_cloud(make_store=stops)
        self.assertEqual((rc, out["codes"]), (1, ["CSTATE_BOX_END_LINE"]))
        self.assertIn("COLLECT STOPPED CSTATE_BOX_END_LINE box " + stem, log)
        self.assertIn("at box " + stem, out["issues"][0]["body"])
        self.assertIn("the again job dispatches the next pass", out["issues"][0]["body"])
        self.assertNotIn("scheduled run", out["issues"][0]["body"])   # the cron did not fire: the text must name the mechanism that does
        self.assertEqual((out["status"], out["issues"][0]["title"]), ("stopped", "conformance COLLECT stopped: CSTATE_BOX_END_LINE"))   # pagefeather#3259: the chain goes on, and the code is in the dedup key

    def test_each_kept_pass_logs_one_line_per_box_until_cleanup(self):
        stem = "cq7k2mp-b01"
        st, ops, rec = F.build()
        ops.status[stem], ops.outputs[stem] = "done", F.good_output()
        ops.td.r2_ok = False
        for _ in range(2):
            rc, out, log = self.run_cloud(make_store=lambda sec: st, make_ops=lambda sec: ops)
            self.assertEqual((rc, out["status"]), (0, "open"))
            lines = [line for line in log.splitlines() if line.startswith("COLLECT kept")]
            self.assertTrue(lines == ["COLLECT kept %s r2=R2_NOT_EMPTY" % stem])
            self.assertLessEqual(len(lines[0]), 300)

        cs = st.cstate()
        cs["boxes"][stem]["teardown"]["r2"] = "kept:UNKNOWN"
        st.cs_bytes = CO.CS.seal(cs, st.key)
        with patch.object(CO.T.Teardown, "box", side_effect=RuntimeError):
            rc, out, log = self.run_cloud(make_store=lambda sec: st, make_ops=lambda sec: ops)
        self.assertEqual((rc, out["status"]), (0, "open"))
        lines = [line for line in log.splitlines() if line.startswith("COLLECT kept")]
        self.assertTrue(lines == ["COLLECT kept %s r2=OTHER" % stem])

        ops.td.r2_ok = True
        rc, out, log = self.run_cloud(make_store=lambda sec: st, make_ops=lambda sec: ops)
        self.assertEqual((rc, out["status"]), (0, "closed"))
        self.assertFalse("COLLECT kept" in log)

    def test_the_workflow_secret_names_are_the_pinned_set(self):
        self.assertEqual(len(set(M.ALL_SECRET_NAMES)), len(M.ALL_SECRET_NAMES))
        self.assertEqual(set(VALUES) - set(M.ALL_SECRET_NAMES), set())


class Pr(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.pf = pins_file(self.d)
        rows, _ = R.build_rows(__import__("results_test").INFO)
        self.out = {"status": "closed", "tag": "cq7k2m", "codes": [], "rows": rows, "closed": True, "verdict": F.PASS_VERDICT,
                    "issues": [{"title": "conformance round cq7k2m: x ended in JOB_FAILED", "code": "JOB_FAILED", "body": "Round cq7k2m. Code: JOB_FAILED.\n"}]}
        os.makedirs(os.path.join(self.d, "in"))
        json.dump(self.out, open(os.path.join(self.d, "in", "out.json"), "w"))
        open(os.path.join(self.d, "results.md"), "w").write("| Id | a |\n| --- | --- |\n| x | y |\n")
        open(os.path.join(self.d, "README.md"), "w").write("<!-- conformance:begin run=#2548 -->\nx\n<!-- conformance:end -->\n")

    def go(self, env=None, api=None):
        if hasattr(api, "base"):   # the head of main holds the files of this checkout (#4893)
            for name, path in (("docs/results.md", "results.md"), ("README.md", "README.md")):
                with open(os.path.join(self.d, path), "rb") as f:
                    api.base[name] = f.read()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = M.pr(os.path.join(self.d, "in"), environ=env or VALUES, api=api, readme=os.path.join(self.d, "README.md"), results=os.path.join(self.d, "results.md"), pins_path=self.pf)
        return rc, buf.getvalue()

    def test_the_pr_job_opens_the_issue_then_the_pr(self):
        from results_test import FakeApi
        api = FakeApi()
        rc, log = self.go(api=api)
        self.assertEqual(rc, 0)
        self.assertEqual([c[1].rsplit("/", 1)[1] for c in api.calls if c[0] == "POST"], ["issues", "refs", "pulls"])
        self.assertIn("pr 4242", log)

    def test_the_pr_job_names_the_build_from_the_tag_list_and_never_from_the_artifact(self):   # #4218, #4225: the call in pr(), not only release_label
        import base64
        from results_test import FakeApi
        p = os.path.join(self.d, "in", "out.json")
        with open(p) as f:
            out = json.load(f)
        sha8 = out["rows"][0].split("`")[1]
        with open(p, "w") as f:
            json.dump(dict(out, rows=[r.replace("Main `", "Release v9.9.9 `") for r in out["rows"]]), f)
        for tags, want in (([], "Main `%s`" % sha8), ([{"name": "v0.7.2", "commit": {"sha": sha8 * 5}}], "Release v0.7.2 `%s`" % sha8)):
            class Tagged(FakeApi):
                def __call__(self, method, path, body=None):
                    return (200, tags) if "/tags?" in path else super().__call__(method, path, body)
            api = Tagged()
            self.assertEqual(self.go(api=api)[0], 0)
            put = next(c[2] for c in api.calls if c[0] == "PUT" and c[1].endswith("/docs/results.md"))
            text = base64.b64decode(put["content"]).decode()
            self.assertIn("| %s, box " % want, text)
            self.assertNotIn("v9.9.9", text)

        class NoTags(FakeApi):   # #4227: the tag list cannot be read, so nothing is published
            def __call__(self, method, path, body=None):
                return (500, {}) if "/tags?" in path else super().__call__(method, path, body)
        api = NoTags()
        with self.assertRaisesRegex(ValueError, "API_TAGS"):
            self.go(api=api)
        self.assertEqual([c for c in api.calls if c[0] == "PUT" or c[1].endswith(("/refs", "/pulls"))], [])

    def test_the_pr_job_creates_the_where_run_file(self):   # pagefeather#4939
        from results_test import FakeApi
        import where as WH
        p = os.path.join(self.d, "in", "out.json")
        now = dict(WH.not_measured(), region="lax", ms_p50="12.5")
        with open(p, "w") as f:
            json.dump(dict(self.out, where={"date": "2026-12-29", "sha": "a" * 40, "tiers": {"w-kind-a": now}}), f)
        api = FakeApi()
        self.assertEqual(self.go(api=api)[0], 0)
        put = next(c[2] for c in api.calls if c[0] == "PUT" and c[1].endswith("/docs/results/where/cq7k2m.md"))
        text = __import__("base64").b64decode(put["content"]).decode()
        self.assertIn("| Tier | Value | cq7k2m | no pinned round |", text)
        self.assertIn("| w-kind-a | ms per query p50 | 12.5 | not measured |", text)

    def test_lock_recovery_does_not_publish_the_rows_twice(self):
        from results_test import FakeApi
        st, r, ops = Store().seeded(mode="round")
        ops.status["cq7k2mp-b01"], ops.outputs["cq7k2mp-b01"] = "done", F.good_output()
        delete = r.delete
        r.delete = lambda k: 500
        api = FakeApi()

        def recovery_ops(sec):
            self.assertIsNone(M._ops(sec, st))
            return ops

        for expected_rows in (3, 0):
            with contextlib.redirect_stdout(io.StringIO()):
                rc = M.cloud(os.path.join(self.d, "in"), environ=VALUES, now=F.NOW, pins_path=self.pf,
                             make_store=lambda sec: st, make_ops=(lambda sec: ops) if expected_rows else recovery_ops)
            self.assertEqual(rc, 0)
            with open(os.path.join(self.d, "in", "out.json")) as f:
                self.assertEqual(len(json.load(f)["rows"]), expected_rows)
            self.assertEqual(self.go(api=api)[0], 0)
            r.delete = delete
            st.drop_outbox(F.RUN)   # job `delivered`, after a green results-pr (#4760)
        self.assertFalse(REC.LOCK_KEY in r.o)
        self.assertEqual([c[1].rsplit("/", 1)[1] for c in api.calls if c[0] == "POST"], ["issues", "refs", "pulls"])

    def test_a_replaced_app_key_makes_no_api_call(self):
        from results_test import FakeApi
        api = FakeApi()
        rc, log = self.go(env=dict(VALUES, GH_APP_PRIVATE_KEY="not-the-pinned-key-" + "z" * 30), api=api)
        self.assertEqual((rc, api.calls), (1, []))
        self.assertIn("PIN_MISMATCH GH_APP_PRIVATE_KEY", log)

    def test_the_app_id_constant_must_be_set_by_a_reviewed_pr(self):
        self.assertEqual(M.GH_APP_ID, 6258046)   # the shipped constant (lead ca1216 follow-up); the same App as start.GH_APP_ID
        keep, M.GH_APP_ID = M.GH_APP_ID, None
        try:
            rc, log = self.go()
        finally:
            M.GH_APP_ID = keep
        self.assertEqual(rc, 1)
        self.assertIn("APP_ID_NOT_SET", log)

    def test_a_tampered_artifact_is_refused_as_data(self):
        self.out["rows"][0] = self.out["rows"][0].replace("Main", "@x Main")
        json.dump(self.out, open(os.path.join(self.d, "in", "out.json"), "w"))
        from results_test import FakeApi
        api = FakeApi()
        with self.assertRaises(ValueError):
            self.go(api=api)
        self.assertEqual(api.calls, [])


class CloudExit(unittest.TestCase):
    def test_a_hold_past_the_deadline_writes_the_artifact_and_the_run_exits_red(self):   # ernst #2778 finding 1
        d = tempfile.mkdtemp()
        out = {"status": "open", "tag": "cq7k2m", "codes": ["LEFTOVERS", "LEFTOVERS_PAST_DEADLINE"], "rows": [], "closed": False,
               "issues": [{"title": "conformance round holds: final listing KEPT", "code": "LEFTOVERS_PAST_DEADLINE", "body": "b"}]}
        real = M.CO.run_collect
        M.CO.run_collect = lambda store, ops, now, *, log_kept=None, saved=None: out
        try:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = M.cloud(os.path.join(d, "out"), environ=dict(VALUES), now=F.NOW, pins_path=pins_file(d), make_store=lambda s: None, make_ops=lambda s: None)
        finally:
            M.CO.run_collect = real
        self.assertEqual(rc, 1)
        self.assertEqual(json.load(open(os.path.join(d, "out", "out.json")))["issues"][0]["code"], "LEFTOVERS_PAST_DEADLINE")


class PrDedup(unittest.TestCase):
    def test_two_issues_of_one_title_in_one_artifact_are_posted_once(self):   # ernst #2778 note 4
        from results_test import FakeApi
        d = tempfile.mkdtemp()
        i = {"title": "conformance round holds: items KEPT", "code": "KEPT_PAST_LIMIT", "body": "b"}
        os.makedirs(os.path.join(d, "in"))
        json.dump({"status": "open", "tag": "cq7k2m", "codes": [], "rows": [], "closed": False, "issues": [i, dict(i)]}, open(os.path.join(d, "in", "out.json"), "w"))
        api = FakeApi()
        with contextlib.redirect_stdout(io.StringIO()):
            rc = M.pr(os.path.join(d, "in"), environ=dict(VALUES), api=api, pins_path=pins_file(d))
        self.assertEqual(rc, 0)
        self.assertEqual(len([c for c in api.calls if c[0] == "POST" and c[1].endswith("/issues")]), 1)


class FakeR2:
    def __init__(self):
        self.o, self.puts = {}, []

    def get(self, k):
        return (200, self.o[k]) if k in self.o else (404, b"")

    def put(self, k, d):
        self.o[k] = d
        self.puts.append(k)
        return 200

    def put_if_absent(self, k, d):
        if k in self.o:
            return False
        self.o[k] = d
        self.puts.append(k)
        return True

    def delete(self, k):
        self.o.pop(k, None)
        return 204

    def exists(self, k):
        return k in self.o

    def list(self, p):
        return sorted(k for k in self.o if k.startswith(p))


class FakeS3:
    """An opener for r2.R2 over a dict: GET, PUT, DELETE and LIST. `fail[(method, key)]` is a list of statuses answered first, one per call; `calls` records every (method, key)."""

    def __init__(self):
        self.o, self.fail, self.calls = {}, {}, []

    def __call__(self, req):
        u = urllib.parse.urlsplit(req.full_url)
        method, key = req.get_method(), u.path.split("/", 2)[2] if u.path.count("/") >= 2 else ""
        q = urllib.parse.parse_qs(u.query)
        if "list-type" in q:
            key = ""
        self.calls.append((method, key))
        if self.fail.get((method, key)):
            return self.fail[(method, key)].pop(0), b""
        if "list-type" in q:
            keys = sorted(k for k in self.o if k.startswith(q["prefix"][0]))
            return 200, ("<R>" + "".join("<Key>%s</Key>" % k for k in keys) + "<IsTruncated>false</IsTruncated></R>").encode()
        if method == "GET":
            return (200, self.o[key]) if key in self.o else (404, b"")
        if method == "DELETE":
            self.o.pop(key, None)
            return 204, b""
        self.o[key] = req.data
        return 200, b""


H1 = REC.history_key(F.RUN, 1)


class Retry(unittest.TestCase):
    """pagefeather#3843: a record GET is repeated on 0, 429 and 5xx only, within a per-pass budget. Nothing sleeps: the wait is injected."""

    def seeded(self, retry=None):
        st0, _, _ = F.build()
        s3, waits = FakeS3(), []
        s3.o[H1] = st0.rec_bytes
        s3.o[REC.LOCK_KEY] = F.RUN.encode()
        r = R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=s3, retry=retry or R2.GetRetry(sleep=waits.append, clock=lambda: 0.0))
        return IO.RoundStore(r, F.KEY, markers=IO.RoundStore(r, None)), s3, waits

    def gets(self, s3, key):
        return s3.calls.count(("GET", key))

    def test_one_transient_failure_of_a_history_read_passes(self):
        for status in (0, 429, 500, 503, 599):
            st, s3, waits = self.seeded()
            s3.fail[("GET", H1)] = [status]
            self.assertEqual(st.load()[0]["run_id"], F.RUN, status)
            self.assertEqual((self.gets(s3, H1), waits), (2, [1.0]), status)

    def test_a_failure_that_stays_refuses_with_the_status(self):
        for status in (0, 429, 503):
            st, s3, waits = self.seeded()
            s3.fail[("GET", H1)] = [status] * 9
            with self.assertRaises(CO.RecordBad) as c:
                st.load()
            self.assertEqual((c.exception.code, c.exception.status), ("RECORD_UNREADABLE", status))
            self.assertEqual((self.gets(s3, H1), waits), (3, [1.0, 3.0]), status)

    def test_a_final_status_is_read_once(self):
        for status in (403, 404, 400, 412):
            st, s3, waits = self.seeded()
            s3.fail[("GET", H1)] = [status] * 9
            with self.assertRaises(CO.RecordBad) as c:
                st.load()
            self.assertEqual((c.exception.code, c.exception.status), ("RECORD_UNREADABLE", status))
            self.assertEqual((self.gets(s3, H1), waits), (1, []), status)

    def test_a_bad_mac_is_read_once(self):
        st, s3, waits = self.seeded()
        st.key = b"z" * 32
        with self.assertRaises(CO.RecordBad) as c:
            st.load()
        self.assertEqual((c.exception.code, c.exception.status, self.gets(s3, H1), waits), ("RECORD_MAC", None, 1, []))

    def test_a_write_is_sent_once(self):
        st, s3, waits = self.seeded()
        for m in ("PUT", "DELETE"):
            s3.fail[(m, H1)] = [503] * 9
        self.assertEqual(st.r2.put(H1, b"x"), 503)
        self.assertIsNone(st.r2.put_if_absent(H1, b"x"))
        self.assertEqual(st.r2.delete(H1), 503)
        self.assertEqual((s3.calls, waits), ([("PUT", H1), ("PUT", H1), ("DELETE", H1)], []))

    def test_after_one_object_stays_unread_no_later_read_is_repeated(self):
        st, s3, waits = self.seeded()
        s3.fail[("GET", H1)] = [503] * 9
        s3.fail[("GET", REC.LOCK_KEY)] = [503]
        self.assertEqual((st.r2.get(H1)[0], st.r2.get(REC.LOCK_KEY)[0]), (503, 503))
        self.assertEqual((len(s3.calls), waits), (4, [1.0, 3.0]))

    def test_the_time_a_pass_may_add_is_bounded(self):
        now = [0.0]
        retry = R2.GetRetry(sleep=lambda w: now.__setitem__(0, now[0] + w), clock=lambda: now[0])
        calls = []

        def slow_then_ok():   # each attempt takes the 60 s timeout; the first of each pair fails
            calls.append(1)
            now[0] += 60.0
            return (0, b"") if len(calls) % 2 else (200, b"x")
        results = [retry(slow_then_ok)[0] for _ in range(5)]
        self.assertEqual(results, [200, 200, 0, 200, 0])   # two repeats fit (61 s each); the third object is not repeated, and no later one is
        self.assertEqual(len(calls), 7)
        self.assertLessEqual(retry.added, R2.GET_BUDGET_S + 60.0)
        self.assertTrue(retry.gave_up)

    def test_the_lock_and_the_state_refusals_carry_the_status(self):
        for key, code in ((REC.LOCK_KEY, "LOCK_UNREADABLE"), ("run/%s/collect.json" % F.RUN, "CSTATE_UNREADABLE")):
            st, s3, _ = self.seeded()
            if key == REC.LOCK_KEY:
                closed = F.build()[2]
                closed.update(state="closed", counter=2)
                for e in closed["stems"]:
                    e["state"] = "torn_down"
                s3.o[REC.history_key(F.RUN, 2)] = REC.seal(closed, F.KEY)
            s3.fail[("GET", key)] = [502] * 9
            with self.assertRaises(CO.RecordBad) as c:
                st.load()
            self.assertEqual((c.exception.code, c.exception.status), (code, 502))

    def test_a_pass_that_cannot_read_prints_the_status_and_puts_it_in_the_issue(self):
        st, s3, _ = self.seeded()
        s3.fail[("GET", H1)] = [503] * 9
        lines = []
        out = CO.run_collect(st, None, F.NOW, log_kept=lines.append)
        self.assertEqual((out["status"], out["codes"]), ("record_bad", ["RECORD_UNREADABLE"]))
        self.assertIn("HTTP status 503.", out["issues"][0]["body"])
        self.assertEqual(lines, ["COLLECT read refused RECORD_UNREADABLE http_status=503"])
        R.validate_out(out)


class Store(unittest.TestCase):
    def seeded(self, **kw):
        st0, ops, rec = F.build(**kw)
        r = FakeR2()
        r.o[REC.history_key(F.RUN, 1)] = st0.rec_bytes
        r.o[REC.LOCK_KEY] = F.RUN.encode()
        return IO.RoundStore(r, F.KEY, markers=IO.RoundStore(r, None)), r, ops

    def test_no_run_means_no_round(self):
        self.assertIsNone(IO.RoundStore(FakeR2(), F.KEY).load())

    def test_the_open_round_is_verified_and_a_save_writes_history_state_and_record(self):
        st, r, ops = self.seeded()
        rec, cs = st.load()
        rec["counter"] += 1
        rec["stems"][0]["state"] = "ended"
        cs["counter"] += 1
        st.save(rec, cs)
        self.assertEqual(r.puts, ["run/%s/collect.json" % F.RUN, REC.history_key(F.RUN, 2)])   # the state first, then ONE exclusive create of the next history object
        self.assertEqual(st.load()[0]["stems"][0]["state"], "ended")

    def test_r2_signed_record_requires_the_exact_rebuilt_stem_order(self):
        st, r, _ = self.seeded()
        rec, _ = st.load()
        rec["stems"].reverse()
        r.o[REC.history_key(F.RUN, 1)] = REC.seal(rec, F.KEY)
        with self.assertRaisesRegex(CO.RecordBad, "^PLAN_RECORD_MISMATCH$"):
            st.load()

    def test_a_save_that_breaks_the_advance_rule_writes_nothing(self):
        st, r, ops = self.seeded()
        rec, cs = st.load()
        rec["counter"] += 2
        with self.assertRaises(CO.RecordBad):
            st.save(rec, cs)
        self.assertEqual(r.puts, [])

    def test_a_forged_a_replayed_and_a_double_open_record_are_refused(self):
        st, r, ops = self.seeded()
        good = r.o[REC.history_key(F.RUN, 1)]
        r.o[REC.history_key(F.RUN, 1)] = good.replace(b"cq7k2mp-b01", b"cq7k2mp-b02", 1)
        with self.assertRaises(CO.RecordBad) as c:
            st.load()
        self.assertEqual(c.exception.code, "RECORD_MAC")
        r.o[REC.history_key(F.RUN, 1)] = good
        r.o[REC.history_key(F.RUN, 5)] = good   # a gap in the chain: a deleted object is a refusal, not a rollback
        with self.assertRaises(CO.RecordBad) as c:
            st.load()
        self.assertEqual(c.exception.code, "RECORD_HISTORY_GAP")

    def test_a_record_under_another_run_id_is_refused(self):
        st, r, ops = self.seeded()
        r.o["run/run00000000ffff/h/000001"] = r.o[REC.history_key(F.RUN, 1)]
        with self.assertRaises(CO.RecordBad):
            st.load()

    def test_the_lock_is_released_and_read_gone(self):
        st, r, ops = self.seeded()
        st.release_lock(F.RUN)
        self.assertNotIn(REC.LOCK_KEY, r.o)

    def test_lock_read_500_at_close_keeps_rows(self):
        st, r, ops = self.seeded()
        stem = "cq7k2mp-b01"
        ops.status[stem], ops.outputs[stem] = "done", F.good_output()
        get = r.get
        r.get = lambda k: (500, b"") if k == REC.LOCK_KEY else get(k)
        out = CO.run_collect(st, ops, F.NOW)
        self.assertEqual((out["status"], out["closed"], len(out["rows"])), ("closed", True, 3))
        self.assertEqual(out["codes"], ["LOCK_RELEASE_FAILED"])
        self.assertIn(REC.LOCK_KEY, r.o)

    def test_lock_delete_500_at_close_is_reported_even_if_the_delete_took_effect(self):
        st, r, ops = self.seeded(state="torn_down")
        delete = r.delete

        def fail(key):
            delete(key)
            return 500

        r.delete = fail
        self.assertEqual(CO.run_collect(st, ops, F.NOW)["codes"], ["LOCK_RELEASE_FAILED"])

    def test_next_pass_releases_the_closed_round_lock_and_reads_it_gone(self):
        st, r, ops = self.seeded(state="torn_down")
        CO.run_collect(st, ops, F.NOW)
        st.drop_outbox(F.RUN)   # delivered (#4760); verdict_test.Undelivered has the case where it is not
        r.o[REC.LOCK_KEY] = F.RUN.encode()
        exists, readback = r.exists, []

        def observe(key):
            if key == REC.LOCK_KEY:   # the marker is read back too (#4764, marker_test.py)
                readback.append(exists(key))
                return readback[-1]
            return exists(key)

        r.exists = observe
        out = CO.run_collect(st, None, F.NOW)
        self.assertEqual((out["status"], out["codes"]), ("closed", []))
        self.assertFalse(REC.LOCK_KEY in r.o)
        self.assertEqual(readback, [False])

    def test_closed_round_recovery_leaves_another_runs_lock_alone(self):
        st, r, ops = self.seeded(state="torn_down")
        other = b"run0000000000ff"
        r.o[REC.LOCK_KEY] = other
        self.assertEqual(CO.run_collect(st, ops, F.NOW)["codes"], ["LOCK_RELEASE_FAILED"])
        self.assertTrue(r.o.get(REC.LOCK_KEY) == other)
        st.drop_outbox(F.RUN)   # delivered (#4760)
        out = CO.run_collect(st, None, F.NOW)
        self.assertEqual((out["status"], out["codes"]), ("no_round", []))
        self.assertTrue(r.o.get(REC.LOCK_KEY) == other)

    def test_a_collect_state_that_cannot_be_read_is_never_taken_as_empty(self):   # ernst #2778 finding 4
        st, r, ops = self.seeded()
        real = r.get
        r.get = lambda k: (500, b"") if k.endswith("collect.json") else real(k)
        with self.assertRaises(CO.RecordBad) as c:
            st.load()
        self.assertEqual(c.exception.code, "CSTATE_UNREADABLE")
        r.get = lambda k: (404, b"") if k.endswith("collect.json") else real(k)   # only a 404 is "no state yet"
        self.assertEqual(st.load()[1]["boxes"], {})

    def test_a_second_create_of_one_history_object_is_refused(self):
        st, r, ops = self.seeded()
        rec, cs = st.load()
        rec["counter"] += 1
        st.save(rec, cs)
        with self.assertRaises(KRefused) as c:
            REC.write_record(st, F.KEY, rec, REC.read_record(st, F.KEY, F.RUN))   # the counter was written already: the same history key cannot be created twice
        self.assertIn(c.exception.code, ("HISTORY_EXISTS", "ADVANCE_COUNTER"))

    def test_a_failed_history_create_does_not_overwrite_the_saved_end_of_a_passing_box(self):   # ernst #2778 finding 2
        st, r, ops = self.seeded()
        stem = "cq7k2mp-b01"
        ops.status[stem], ops.outputs[stem] = "done", F.good_output()
        real, n = r.put_if_absent, [0]

        def flaky(k, d):
            n[0] += 1
            return None if n[0] == 1 else real(k, d)
        r.put_if_absent = flaky
        CO.run_collect(st, ops, F.NOW)   # the end save: the state is saved, the history create answers nothing usable. The pass goes on (the counters are stepped back, #3319 F1), the box stays up and the final save lands
        reads = len([c for c in ops.log if c[0] == "box_status"])
        o = CO.run_collect(st, ops, F.CREATED + F.DEADLINE_OFF + 1)   # the next pass is past the deadline: the saved end still stands
        self.assertTrue(o["closed"], o)
        self.assertEqual(len([c for c in ops.log if c[0] == "box_status"]), reads)   # the purged box is never read again
        self.assertEqual(len(o["rows"]), 3)
        self.assertFalse(any("NOT RUN" in x for x in o["rows"]), o["rows"])

    def test_a_save_with_no_first_record_writes_nothing(self):   # ernst #2778 note 7
        st = IO.RoundStore(FakeR2(), F.KEY)
        st0, ops, rec = F.build()
        cs = __import__("cstate").empty(F.RUN, "")
        with self.assertRaises(CO.RecordBad) as c:
            st.save(rec, cs)
        self.assertEqual(c.exception.code, "RECORD_MISSING")
        self.assertEqual(st.r2.puts, [])

    def test_a_listing_of_more_than_one_page_is_read_whole(self):   # ernst #2778 finding 3
        keys = ["run/k%05d" % i for i in range(2500)]
        seen = []

        def opener(req):
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(req.full_url).query)
            start = int(q["continuation-token"][0].split("-")[0]) if "continuation-token" in q else 0
            seen.append(start)
            page = keys[start:start + 1000]
            more = start + 1000 < len(keys)
            tail = "<IsTruncated>true</IsTruncated><NextContinuationToken>%d-x&amp;y</NextContinuationToken>" % (start + 1000) if more else "<IsTruncated>false</IsTruncated>"
            return 200, ("<ListBucketResult>" + "".join("<Key>%s</Key>" % k for k in page) + tail + "</ListBucketResult>").encode()
        r = R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=opener)
        self.assertEqual(r.list("run/"), keys)
        self.assertEqual(seen, [0, 1000, 2000])

    def test_a_truncated_page_without_a_token_and_an_endless_list_both_refuse_by_code(self):
        r = R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=lambda req: (200, b"<IsTruncated>true</IsTruncated><Key>run/a</Key>"))
        with self.assertRaises(R2.R2Refused) as c:
            r.list("run/")
        self.assertEqual(c.exception.code, "LIST_TRUNCATED")
        n = [0]

        def endless(req):
            n[0] += 1
            return 200, b"<IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken><Key>run/a</Key>"
        with self.assertRaises(R2.R2Refused) as c:
            R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=endless).list("run/")
        self.assertEqual((c.exception.code, n[0]), ("LIST_TRUNCATED", R2.MAX_LIST_PAGES))
        with self.assertRaises(R2.R2Refused) as c:
            R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=lambda req: (500, b"")).list("run/")
        self.assertEqual(c.exception.code, "LIST_UNREADABLE")

    def test_the_lock_of_another_run_is_never_deleted(self):
        st, r, ops = self.seeded()
        r.o[REC.LOCK_KEY] = b"run0000000000ff"
        with self.assertRaises(KRefused) as c:
            st.release_lock(F.RUN)
        self.assertEqual(c.exception.code, "LOCK_NOT_OURS")
        self.assertIn(REC.LOCK_KEY, r.o)


class OutsideWorld(unittest.TestCase):
    def test_r2_put_if_absent_reads_201_created_412_exists_and_anything_else_unknown(self):
        mk = lambda code: R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=lambda req: (code, b"") if req.headers.get("If-none-match") == "*" else (500, b""))
        self.assertEqual([mk(c).put_if_absent("run/run000000000001/h/000001", b"x") for c in (200, 412, 500)], [True, False, None])

    def test_cf_token_find_follows_every_page_and_returns_every_id(self):   # ernst #2778 finding 3
        pages = {1: [{"id": "1" * 32, "name": "other"}, {"id": "2" * 32, "name": "cq7k2mp-b01-cf"}], 2: [{"id": "3" * 32, "name": "cq7k2mp-b01-cf"}], 3: []}
        b = FakeBroker()
        b.cf = lambda tok, m, p, body=None: (200, {"result": pages[int(re.search(r"[?&]page=(\d+)", p).group(1))], "result_info": {"total_pages": 3}})
        ops = IO.BrokerOps(b, "cq7k2m", {}, tempfile.mkdtemp(), arm=None)
        self.assertEqual(ops.cf_token_find("cq7k2mp-b01-cf"), ["2" * 32, "3" * 32])   # the token on page 2 is found
        b.cf = lambda tok, m, p, body=None: (200, {"result": [], "result_info": {"total_pages": 1}})
        name = "cq7k2mw-b01-cf"
        self.assertEqual(ops.cf_token_find(name), [])   # none only after a complete list
        self.assertTrue(ops.cur == "w")
        with self.assertRaises(KRefused):
            ops.cf_token_find("cq7k2mp-b01-cf-extra")
        for bad in ((500, {}), (200, {"result": []}), (200, {"result": [], "result_info": {"total_pages": "2"}})):
            b.cf = lambda tok, m, p, body=None, bad=bad: bad
            with self.assertRaises(KRefused):
                ops.cf_token_find(name)
        b.cf = lambda tok, m, p, body=None: (200, {"result": [], "result_info": {"total_pages": 10 ** 6}})
        with self.assertRaises(KRefused):
            ops.cf_token_find(name)   # a list longer than the cap is not read as whole

    def test_r2_signs_only_the_run_prefix(self):
        kw = dict(endpoint="https://x.r2.cloudflarestorage.com", bucket="bkt", kid="id", secret="sec")
        self.assertIn("X-Amz-Signature=", R2.presign("GET", key="run/run0/record.json", query=None, **kw))
        for bad in ("box/cq7k2mp-b01/creds.env", "run/../box/x", "run//x", "/run/x", "runx/y", "run/" + "a" * 300, None):
            with self.assertRaises(R2.R2Refused, msg=str(bad)[:20]):
                R2.presign("GET", key=bad, query=None, **kw) if bad is not None else R2.presign("GET", key=None, query={"prefix": "box/"}, **kw)
        with self.assertRaises(R2.R2Refused):
            R2.R2("http://x", "b", "i", "s")

    def test_a_truncated_list_is_refused_not_read_as_whole(self):
        r = R2.R2("https://x.r2.cloudflarestorage.com", "b", "i", "s", opener=lambda req: (200, b"<IsTruncated>true</IsTruncated><Key>run/a</Key>"))
        with self.assertRaises(R2.R2Refused):
            r.list("run/")

    def test_arm_urls_use_the_group_of_the_server_and_refuse_the_live_host(self):
        seen = []
        arm = IO.ArmClient("tok", "SUB", opener=lambda req: (seen.append((req.get_method(), req.full_url)) or (200, b'{"name":"cq7k2mp-b01","value":[{"name":"cq7k2mp-b01"}]}')))
        self.assertEqual(arm.get("mr1214p-mysql-1.mysql.database.azure.com", "cq7k2mp-b01"), (200, "cq7k2mp-b01"))
        self.assertEqual(arm.list("mr1214p-mysql-1.mysql.database.azure.com"), ["cq7k2mp-b01"])
        self.assertIn("/resourceGroups/rg-mr1214p-mysql-1/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1/firewallRules/cq7k2mp-b01?api-version=", seen[0][1])
        n = len(seen)
        for h in ("pf-mysql-test.mysql.database.azure.com", "mr1214p-mysql-9.mysql.database.azure.com"):
            with self.assertRaises(KRefused):
                arm.delete(h, "cq7k2mp-b01")
        self.assertEqual(len(seen), n)

    def test_only_two_named_members_are_read_from_the_output_archive(self):
        d = tempfile.mkdtemp()
        with tarfile.open(os.path.join(d, FakeBroker.RESULTS_TGZ), "w:gz") as t:
            for name, data in (("./conditions.txt", b"c"), ("../evil", b"e"), ("results-wp.json", b"r"), ("big/conditions.txt", b"b")):
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                t.addfile(ti, io.BytesIO(data))
            ti = tarfile.TarInfo("link")
            ti.type, ti.linkname = tarfile.SYMTYPE, "/etc/passwd"
            t.addfile(ti)
            ti = tarfile.TarInfo("job.log")   # oversized: never read (a repeated name is refused, see test_read_members_refuses_a_repeated_member_name_on_its_own)
            ti.size = IO.MEMBER_MAX + 1
            t.addfile(ti, io.BytesIO(b"x" * (IO.MEMBER_MAX + 1)))
        open(os.path.join(d, FakeBroker.STOP_FILE), "w").write("STOPPED")
        got = IO._read_members(d, FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, {"STOP.txt", "results/conditions.txt", "results/job.log"})
        self.assertEqual(sorted(got), ["STOP.txt", "conditions.txt"])
        self.assertEqual(got["conditions.txt"], b"c")

    def test_the_app_token_asks_for_one_repo_and_three_permissions_and_is_masked(self):
        calls = []

        class Resp:
            def __init__(self, s, b):
                self.status, self.b = s, b

            def read(self):
                return self.b

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def opener(req, timeout=0):
            calls.append((req.get_method(), req.full_url, req.data))
            if req.full_url.endswith("/installation"):
                return Resp(200, b'{"id": 9}')
            return Resp(201, b'{"token": "ghs_planted_token_value"}')
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            api = AA.installation_api(123, "PEM", "skyphusion-labs/pagefeather", opener=opener, sign=lambda pem, msg: b"sig")
        body = json.loads(calls[1][2])
        self.assertEqual(body, {"repositories": ["pagefeather"], "permissions": {"contents": "write", "pull_requests": "write", "issues": "write"}})
        self.assertNotIn("workflows", json.dumps(body))
        self.assertEqual(buf.getvalue().strip(), "::add-mask::ghs_planted_token_value")
        self.assertEqual(AA.make_jwt(1, "PEM", now=1000, sign=lambda p, m: b"s").count("."), 2)


class FakeBroker:
    """The names of broker.py that BrokerOps calls, recording each call."""
    OWN_IDS, BASE_TOKEN_IDS, JOB_TOKEN_SHAPE, JOB_ACCT = {"o" * 32}, {"b" * 32}, "account", "a" * 32
    RESULTS_TGZ, STOP_FILE = "out_out.tgz", "out_STOP.txt"

    def __init__(self, members=None):
        self.calls, self.REVOKED = [], set()
        self.members = members

    def configure_round(self, *a):
        self.calls.append(("configure", a[0]))

    def load_round_state(self):
        self.calls.append(("state",))

    def boxlog_unregister(self, stem):
        self.calls.append(("boxlog_unregister", stem))
        return {"delete": 200, "get": 404, "gone": True}

    def vultr_api(self, m, p):
        self.calls.append((m, p))
        return 200, {"instance": {"label": "pfbox-x"}, "firewall_group": {"description": "d"}}

    def vultr_list(self, p, k):
        return [{"id": "1", "label": "pfbox-a", "description": "pfbox-b sentinel"}]

    def token_path(self, shape, what, acct, tid=""):
        return "/t/%s/%s" % (what, tid)

    def readtok(self, n):
        return "tok"

    def cf(self, tok, m, p, body=None):
        self.calls.append((m, p))
        return 200, {"result": {"name": "cq7k2mp-b01-cf"}}

    def s3(self, m, key=None, q=None, *, stem):
        return 404, b""

    def purge_prefix(self, p):
        return {"ok": True}

    def box_status(self, stem):
        return "done"

    def fetch_outputs(self, stem, dest):
        assert stem in self.REVOKED
        os.makedirs(dest)
        if self.members is None:
            with open(os.path.join(dest, self.STOP_FILE), "wb") as f:
                f.write(b"S")
        else:
            with tarfile.open(os.path.join(dest, self.RESULTS_TGZ), "w:gz") as t:
                for name, data in (self.members.items() if isinstance(self.members, dict) else self.members):   # a list of (member name, bytes) can repeat a name
                    ti = tarfile.TarInfo(name if isinstance(self.members, list) else "./" + name)
                    ti.size = len(data)
                    t.addfile(ti, io.BytesIO(data))
        return {"rc": 0}

    def scan_outputs(self, dest, stem, *, azure, azure_host, rec=None):
        """The REAL broker scan and release decision over the fetched bytes (planted needles only), so the release list and rec are the broker own, not a stub of them."""
        rec = rec if rec is not None else {}
        files, hits, pat = REALB.collect_and_scan(dest, rec, REALB.needles(["s" * 20], ["i" * 8]))
        v = REALB.release_decision(files, hits, pat)
        return {"decision": v[0], "hits": hits, "patterns": pat, "files": v[1] if v[0] == "release" else []}


class Ops(unittest.TestCase):
    class LaneBroker(FakeBroker):
        def configure_round(self, lane, *args):
            super().configure_round(lane, *args)
            self.lane = lane

        def require_lane(self, stem):
            if self.lane != stem[6]:
                raise RuntimeError

        def purge_prefix(self, prefix):
            self.require_lane(prefix.split("/")[1])
            return super().purge_prefix(prefix)

        def s3(self, method, key=None, query=None, *, stem):
            self.require_lane(key.split("/")[1])
            return super().s3(method, key, query, stem=stem)

        def boxlog_unregister(self, stem):
            self.require_lane(stem)
            return super().boxlog_unregister(stem)

        def diff_and_sweep(self, *, sweep, stem):
            self.require_lane(stem)
            return {"clean": True}

    def test_kept_box_cleans_up_after_prime_leaves_the_other_lane_active(self):
        st, _, _ = F.build(state="kept")
        stem = "cq7k2mp-b01"
        b = self.LaneBroker()
        b.cf = lambda *args: (200, {"result": [], "result_info": {"total_pages": 1}})
        arm = Mock(spec=IO.ArmClient)
        arm.get.return_value = (404, None)
        arm.list.return_value = []
        with tempfile.TemporaryDirectory() as root:
            ops = IO.BrokerOps(b, F.TAG, {}, root, arm=arm).prime()
            self.assertTrue(b.lane == "w")
            with patch.object(b, "box_status", side_effect=AssertionError) as status:
                CO.run_collect(st, ops, F.NOW)
            status.assert_not_called()
        result = st.cstate()["boxes"][stem]["teardown"]
        for item in ("r2", "creds", "cf", "boxlog"):
            self.assertTrue(result.get(item) == "gone", item)
        self.assertTrue(st.record()["stems"][0]["state"] == "torn_down")

    def _kept_line_for_cf_report(self, rep, detail_override="REAL"):
        """COLLECT kept line of a stem whose Cloudflare sweep reports `rep`: the real BrokerOps.cf_sweep and the real broker refusal words, a fake broker under them (pagefeather#3086)."""
        stem = "cq7k2mp-b01"
        st, ops, rec = F.build()
        ops.status[stem], ops.outputs[stem] = "done", F.good_output()
        b = self.LaneBroker()
        b.baseline_refusal_code = REALB.baseline_refusal_code
        b.diff_and_sweep = lambda *, sweep, stem: rep
        with tempfile.TemporaryDirectory() as root:
            real = IO.BrokerOps(b, F.TAG, {}, root, arm=None).prime()
            if detail_override == "REAL":
                ops.td.cf_sweep = real.cf_sweep
            else:
                ops.td.cf_sweep = lambda s: {"clean": False, "detail": detail_override}
            lines = []
            CO.run_collect(st, ops, F.NOW, log_kept=lines.append)
        return [line for line in lines if line.startswith("COLLECT kept")]

    def test_a_not_clean_cf_sweep_logs_the_fixed_words_of_the_report(self):
        lines = self._kept_line_for_cf_report({"clean": False, "modified": ["x"]})
        self.assertEqual(lines, ["COLLECT kept cq7k2mp-b01 cf=CF_NOT_CLEAN detail=not-at-baseline modified"])

    def test_an_object_name_planted_in_the_cf_report_never_reaches_the_line(self):
        marker = "PLANTEDNAMEq7z"
        rep = {"clean": False, "modified": [marker], "left": {"kv": [marker]}, "unreadable": ["r2count " + marker], "to_delete": {"d1": [marker]}}
        lines = self._kept_line_for_cf_report(rep)
        self.assertEqual(len(lines), 1)
        self.assertIn("detail=not-at-baseline unreadable-r2count to-delete left modified", lines[0])
        self.assertNotIn(marker, lines[0])
        self.assertNotIn(marker.lower(), lines[0])

    def test_a_cf_detail_outside_the_fixed_words_prints_other(self):
        for bad in ("Modified PLANTEDNAMEq7z", "left;rm -rf", "a" * 300, "", None, 7):
            with self.subTest(bad=bad):
                lines = self._kept_line_for_cf_report({"clean": False}, detail_override=bad)
                self.assertEqual(lines, ["COLLECT kept cq7k2mp-b01 cf=CF_NOT_CLEAN detail=other"])

    def test_each_cleanup_call_selects_its_lane_independently(self):
        # Token lookup or an earlier cleanup call can already have selected this lane.
        stem = "cq7k2mp-b01"
        for method, expected in (("r2_purge", True), ("creds_status", 404), ("cf_sweep", {"clean": True})):
            with self.subTest(method=method), tempfile.TemporaryDirectory() as root:
                b = self.LaneBroker()
                ops = IO.BrokerOps(b, F.TAG, {}, root, arm=None).prime()
                self.assertTrue(b.lane == "w")
                teardown = CO.T.Teardown(ops, [stem])
                observed = {}
                teardown._try(observed, stem, method, lambda: getattr(ops, method)(stem))
                self.assertTrue(observed.get(method) == expected)

    def test_raw_calls_map_to_the_broker_and_each_lane_is_configured_once(self):
        b = FakeBroker()
        ops = IO.BrokerOps(b, "cq7k2m", {}, tempfile.mkdtemp(), arm=None).prime()
        self.assertEqual([c for c in b.calls if c[0] == "configure"], [("configure", "p"), ("configure", "w")])
        self.assertEqual(ops.protected_tokens, frozenset({"o" * 32, "b" * 32}))
        self.assertEqual(ops.vultr_get("instance", "1"), (200, "pfbox-x"))
        self.assertEqual(ops.vultr_get("firewall", "1"), (200, "d"))
        self.assertEqual(ops.vultr_list("firewall"), [("1", "pfbox-b sentinel")])
        self.assertEqual(ops.cf_token_get("cq7k2mp-b01", "c" * 32), (200, "cq7k2mp-b01-cf"))
        self.assertTrue(ops.cur == "p")
        self.assertEqual(ops.creds_status("cq7k2mp-b01"), 404)
        self.assertEqual(len([c for c in b.calls if c[0] == "configure"]), 3)
        ops.box_status("cq7k2mp-b01")
        ops.box_status("cq7k2mw-b01")
        self.assertTrue(ops.cur == "w")
        self.assertEqual(len([c for c in b.calls if c[0] == "configure"]), 4)   # a lane switch configures again
        self.assertTrue(ops.cf_token_delete("cq7k2mp-b01", "c" * 32) == 200)
        self.assertTrue(ops.cur == "p")

    def test_fetch_needs_the_revoke_mark_and_leaves_no_directory_behind(self):
        b = FakeBroker()
        root = tempfile.mkdtemp()
        ops = IO.BrokerOps(b, "cq7k2m", {}, root, arm=None)
        with self.assertRaises(AssertionError):
            ops.fetch_scan("cq7k2mp-b01", "approach-a-az", "mr1214p-mysql-1.mysql.database.azure.com")
        ops.mark_revoked("cq7k2mp-b01")
        r = ops.fetch_scan("cq7k2mp-b01", "approach-a-az", "mr1214p-mysql-1.mysql.database.azure.com")
        self.assertEqual((r["decision"], r["files"]), ("release", {"STOP.txt": b"S"}))
        self.assertEqual(os.listdir(root), [])

    def test_released_fetch_classifies_a_done_box_with_rc_zero(self):
        stem = "cq7k2mp-b04"
        members = {"job.log": b"finalize start (job rc 0)\n", "conditions.txt": b"job failures: none\n"}
        b = FakeBroker(members)
        with tempfile.TemporaryDirectory() as root:
            ops = IO.BrokerOps(b, F.TAG, {}, root, arm=None)
            ops.mark_revoked(stem)
            r = ops.fetch_scan(stem, "paid-dosql-upg", None)
        end = C.classify_end({"scan": r["decision"], "status": ops.box_status(stem),
                              "kind": "paid-dosql", "arms": ["upgrade"], "files": r["files"]})
        self.assertEqual((end["end"], end["code"], end["rc"]), ("done", "DONE", 0))
        self.assertEqual(r["files"], members)

    def _fetch(self, members):
        b = FakeBroker(members)
        with tempfile.TemporaryDirectory() as root:
            ops = IO.BrokerOps(b, F.TAG, {}, root, arm=None)
            ops.mark_revoked("cq7k2mp-b04")
            return ops.fetch_scan("cq7k2mp-b04", "paid-dosql-upg", None)

    def test_a_member_the_scan_held_back_as_unscannable_is_never_read(self):
        """ernst SHOULD-FIX 1 (pagefeather#2968): a NUL between the characters of a job.log value is held_back_binary, the broker still decides release, and its release list lacks job.log."""
        nul = b"\0".join(bytes([c]) for c in b"finalize start (job rc 0)") + b"\n"
        r = self._fetch({"job.log": nul, "conditions.txt": b"job failures: none\n"})
        self.assertNotIn("job.log", r["files"])
        self.assertFalse(any(b"\0" in v for v in r["files"].values()))
        self.assertEqual(r["decision"], "hold")   # a member this round reads was not scannable: hold the row, never classify on a part of it
        self.assertEqual(r["files"], {})
        self.assertEqual(r["patterns"], {"unscannable": 1})

    NUL = b"\0".join(bytes([c]) for c in b"finalize start (job rc 0)") + b"\n"
    CLEAN = b"finalize start (job rc 0)\n"

    def _held_row(self, members):
        r = self._fetch(members)
        self.assertEqual((r["decision"], r["files"]), ("hold", {}))
        self.assertEqual(r["patterns"], {"unscannable": 1})

    def test_a_clean_job_log_then_a_nul_job_log_is_a_hold(self):
        """pagefeather#3009: a clean alias releases the NAME, so the held check, not the release list, must stop the read of the NUL member."""
        self._held_row([("job.log", self.CLEAN), ("job.log", self.NUL)])

    def test_a_nul_job_log_then_a_clean_job_log_is_a_hold(self):
        self._held_row([("job.log", self.NUL), ("job.log", self.CLEAN)])

    def test_a_dot_slash_nul_job_log_with_a_clean_job_log_is_a_hold(self):
        self._held_row([("./job.log", self.NUL), ("job.log", self.CLEAN)])

    def test_a_clean_double_slash_job_log_with_a_nul_job_log_is_a_hold(self):
        self._held_row([(".//job.log", self.CLEAN), ("job.log", self.NUL)])

    def test_a_backslash_nul_job_log_with_a_clean_job_log_is_a_hold(self):
        self._held_row([("job.log", self.CLEAN), (".\\job.log", self.NUL)])

    def _stub_fetch(self, members, rec_patch, released):
        """A stub broker that RELEASES while naming a member held: the real broker never does (it holds both cases), so only a stub reaches these two guards."""
        class Lying(FakeBroker):
            def scan_outputs(self, dest, stem, *, azure, azure_host, rec=None):
                rec.update(rec_patch)
                return {"decision": "release", "hits": 0, "patterns": {}, "files": [(n, b"") for n in released]}
        with tempfile.TemporaryDirectory() as root:
            ops = IO.BrokerOps(Lying(members), F.TAG, {}, root, arm=None)
            ops.mark_revoked("cq7k2mp-b04")
            return ops.fetch_scan("cq7k2mp-b04", "paid-dosql-upg", None)

    def test_a_job_log_named_in_held_back_cap_is_a_hold_even_when_the_stub_releases(self):
        r = self._stub_fetch({"job.log": self.CLEAN}, {"held_back_cap": ["job.log"]}, ["results/job.log"])
        self.assertEqual((r["decision"], r["files"]), ("hold", {}))

    def test_a_stop_txt_named_held_is_a_hold_even_when_the_stub_releases(self):
        r = self._stub_fetch(None, {"held_back_binary": ["STOP.txt"]}, ["STOP.txt"])
        self.assertEqual((r["decision"], r["files"]), ("hold", {}))

    def test_latency_member_release_and_size(self):
        self.assertEqual(IO.LAT.MAX_FILE, 4096)
        for size in (100, 4096, 4097):
            data = b"x" * size
            with tempfile.TemporaryDirectory() as d:
                with tarfile.open(os.path.join(d, FakeBroker.RESULTS_TGZ), "w:gz") as t:
                    member = tarfile.TarInfo("latency.txt")
                    member.size = size
                    t.addfile(member, io.BytesIO(data))
                for released in (set(), {"results/latency.txt"}):
                    with self.subTest(size=size, released=released):
                        expected = {}
                        if released:
                            expected = {"latency.txt": data} if size <= IO.LAT.MAX_FILE else {"latency.big": b"1"}
                        guard = contextlib.nullcontext()
                        if "latency.txt" not in expected:
                            guard = patch.object(tarfile.TarFile, "extractfile", side_effect=AssertionError("unexpected read"))
                        with guard:
                            got = IO._read_members(d, FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, released)
                        self.assertEqual(got, expected)

    def test_read_members_refuses_a_repeated_member_name_on_its_own(self):
        for names in (("job.log", "job.log"), ("./job.log", "job.log"), (".//job.log", "job.log")):
            with tempfile.TemporaryDirectory() as d:
                with tarfile.open(os.path.join(d, FakeBroker.RESULTS_TGZ), "w:gz") as t:
                    for name in names:
                        ti = tarfile.TarInfo(name)
                        ti.size = 1
                        t.addfile(ti, io.BytesIO(b"j"))
                with self.assertRaises(KRefused) as c:
                    IO._read_members(d, FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, {"results/job.log"})
                self.assertEqual(c.exception.code, "MEMBER_DUPLICATE")

    def test_read_members_refuses_a_held_member_on_its_own(self):
        with tempfile.TemporaryDirectory() as d:
            with tarfile.open(os.path.join(d, FakeBroker.RESULTS_TGZ), "w:gz") as t:
                ti = tarfile.TarInfo("job.log")
                ti.size = 1
                t.addfile(ti, io.BytesIO(b"j"))
            for held in ({"job.log"}, {"results/job.log"}, {"./job.log"}, {"STOP.txt"}):
                with self.assertRaises(KRefused) as c:
                    IO._read_members(d, FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, {"results/job.log", "STOP.txt"}, held)
                self.assertEqual(c.exception.code, "MEMBER_HELD")

    def test_the_read_follows_the_release_list_even_when_the_decision_is_release(self):
        with tempfile.TemporaryDirectory() as d:
            with tarfile.open(os.path.join(d, FakeBroker.RESULTS_TGZ), "w:gz") as t:
                for name, data in (("./conditions.txt", b"c"), ("job.log", b"j")):
                    ti = tarfile.TarInfo(name)
                    ti.size = len(data)
                    t.addfile(ti, io.BytesIO(data))
            open(os.path.join(d, FakeBroker.STOP_FILE), "w").write("S")
            got = IO._read_members(d, FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, {"results/job.log"})
        self.assertEqual(got, {"job.log": b"j"})

    def test_a_released_summarize_log_is_read_a_held_or_repeated_one_costs_only_itself(self):   # #3319
        def tgz(names):
            d = tempfile.mkdtemp()
            with tarfile.open(os.path.join(d, FakeBroker.RESULTS_TGZ), "w:gz") as t:
                for name in names:
                    ti = tarfile.TarInfo(name)
                    ti.size = 8
                    t.addfile(ti, io.BytesIO(b"STOP: x\n"))
            return d
        rel = {"results/summarize-wp.log", "results/summarize-wc.log", "results/job.log"}
        got = IO._read_members(tgz(["summarize-wp.log", "job.log"]), FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, rel)
        self.assertEqual(sorted(got), ["job.log", "summarize-wp.log"])
        got = IO._read_members(tgz(["summarize-wp.log"]), FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, {"results/job.log"})
        self.assertEqual(got, {})   # not released: not read
        got = IO._read_members(tgz(["summarize-wp.log"]), FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, rel, {"summarize-wp.log"})
        self.assertEqual(got, {})   # held back: not read, and the row is not held
        for alias in ("./summarize-wp.log", "x/../summarize-wp.log"):   # #3347: the function normalises `held` itself, as it says
            got = IO._read_members(tgz(["summarize-wp.log"]), FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, rel, {alias})
            self.assertEqual(got, {}, alias)
        got = IO._read_members(tgz(["summarize-wp.log", "summarize-wp.log", "summarize-wc.log"]), FakeBroker.RESULTS_TGZ, FakeBroker.STOP_FILE, rel)
        self.assertEqual(sorted(got), ["summarize-wc.log"])   # a repeated name is dropped

    def test_released_job_log_and_conditions_still_reach_classify(self):
        members = {"job.log": b"finalize start (job rc 0)\n", "conditions.txt": b"job failures: none\n"}
        r = self._fetch(members)
        self.assertEqual((r["decision"], r["files"]), ("release", members))

    def test_the_rerun_without_a_start_helper_refuses_by_name(self):
        with self.assertRaises(KRefused) as c:
            IO.BrokerOps(FakeBroker(), "cq7k2m", {}, tempfile.mkdtemp(), arm=None).start_box("cq7k2mp-b11", {})
        self.assertEqual(c.exception.code, "RERUN_NOT_WIRED")


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("MAIN TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 36 else 1)
