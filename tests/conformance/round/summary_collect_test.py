#!/usr/bin/env python3
"""The collect side of the failure summary (#4176, TM-RP1226 N13 to N17), the recording word of the run file (#4781, N18) and the assignee of an issue (#4785).
The box side is the real writer (summary_box.build): a drift between it and the reader of COLLECT is red here. Rules run through collect.run_collect and through the two
entry points the workflow runs (collect_main.cloud and collect_main.pr). Offline; every value is made up.
Run: python3 -I tests/conformance/round/summary_collect_test.py"""
import base64
import contextlib
import hashlib
import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import broker as B  # noqa: E402  (the real one: its release list and the names mask_forms uses)
import collect as CO  # noqa: E402
import collect_io as IO  # noqa: E402
import collect_main as M  # noqa: E402
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import failure_text as FT  # noqa: E402
from kinds import Refused  # noqa: E402
import pins  # noqa: E402
import results as R  # noqa: E402
import summary as S  # noqa: E402
import rfakes as F  # noqa: E402
import summary_box as BOX  # noqa: E402
from results_test import FakeApi  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
STEM = "cq7k2mp-b01"
VALUES = {n: ("val-%s-" % n) + "q7" * 24 for n in M.ALL_SECRET_NAMES}
# Text of a box that would act in an issue, a PR, a log or a runner if one byte of its markup got through.
ACTS = "@skyphusion closes #12 [x](https://evil.example/p) <img src=x> ::error:: `tick` fixes skyphusion-labs/pagefeather#9"
BAD = ("@", "#", "](", "http", "<img", "::", "evil.example")
HELD_WORD = "zebrakettleharbor"   # a value the collect job holds, with a shape no mask of its own knows


def report(tests):
    """A Playwright report. tests: [(title, message)], each one failed."""
    specs = [{"title": t, "file": "a.spec.js", "tests": [{"status": "unexpected", "results": [{"status": "failed", "duration": 1200, "error": {"message": msg},
              "errorLocation": {"file": "/w/a.spec.js", "line": 7, "column": 3}}]}]} for t, msg in tests]
    return json.dumps({"stats": {}, "suites": [{"title": "a.spec.js", "file": "a.spec.js", "suites": [], "specs": specs}]}).encode()


def box_form(data):
    """summary-<arm>.json as the box writes it."""
    d = tempfile.mkdtemp()
    try:
        p = os.path.join(d, "report.json")
        with open(p, "wb") as f:
            f.write(data)
        return BOX.build(p, ())
    finally:
        shutil.rmtree(d)


def output(tests=(("adds a product", "expect(received).toBe(expected)\n\nExpected: 3\nReceived: 4"),), summaries=("wp",), recording=None):
    """A released, done box whose wp arm has the failed tests; summary-<arm>.json for each arm of `summaries`."""
    out = F.good_output()
    e, _u, s, fl, d, w = F.PASSING["wp"]
    arms = dict(F.PASSING, wp=(e - len(tests), len(tests), s, fl, d, w))
    out["files"]["report-wp.json"] = report(tests)
    cond = F.conditions(arms)
    for a, word in (recording or {}).items():
        cond += ("\n  arm %s PF_TIER=Hyperdrive recording=%s" % (a, word)).encode()
    out["files"]["conditions.txt"] = cond
    for a in summaries:
        out["files"]["summary-%s.json" % a] = box_form(out["files"]["report-%s.json" % a])
    return out


def repeated_output():
    """A box that ran two new failed tests again: 0 of 5 passes each. The repeats of one failed as the first run did, those of the other did not."""
    titles = ("adds a product", "edits a product")
    out = output(tuple((t, "boom") for t in titles), summaries=())
    names = ["a.spec.js > %s" % t for t in titles]
    d = tempfile.mkdtemp()
    try:
        os.mkdir(os.path.join(d, "counted"))
        for i, (title, msg) in enumerate(zip(titles, ("boom", "another thing")), 1):
            doc = json.loads(report([(title, msg)] * 5))
            doc["config"] = {"metadata": {"pfRecording": "off"}}
            with open(os.path.join(d, "counted", "name-%d.json" % i), "w") as f:
                json.dump(doc, f)
        with open(os.path.join(d, "plan.json"), "w") as f:
            json.dump({"names": [{"name": n, "reason": ""} for n in names], "unreadable": 0}, f)
        with open(os.path.join(d, "report.json"), "wb") as f:
            f.write(out["files"]["report-wp.json"])
        out["files"]["summary-wp.json"] = BOX.build(os.path.join(d, "report.json"), (), d)
    finally:
        shutil.rmtree(d)
    out["files"]["repeats-wp.json"] = json.dumps({"schema": 1, "arm": "wp", "recording": "off", "evidence": "ran", "unreadable": 0,
                                                  "names": [{"name": n, "runs": 5, "passed": 0, "reason": "ok"} for n in names]}).encode()
    return out


def without_errors(verdict):
    return dict(verdict, arms=[{k: v for k, v in e.items() if k != "errors"} for e in verdict["arms"]])


def collect(out_of_box, st_ops=None):
    st, ops = st_ops or F.build(mode="canary")[:2]
    ops.status[STEM], ops.outputs[STEM] = "done", out_of_box
    return CO.run_collect(st, ops, F.NOW), st


def row(out, arm="wp"):
    return next(r for r in out["summary"] if r["arm"] == arm)


def blank(state, arm="wp"):
    return dict(SR.no_read(state), tier="p-approach-a", arm=arm)


def without_summary(out):
    return {k: v for k, v in out.items() if k != "summary"}


def held_box():
    """What BrokerOps.fetch_scan gives for a held scan: no file at all."""
    return {"decision": "hold", "hits": 1, "patterns": {"cloudflare-token": 1}, "files": {}}


def states(out):
    return [(r["arm"], r["state"]) for r in out["summary"]]


def every_arm(state):
    return [(a, state) for a in FR.ARMS]


class NoForms:
    """An ops object with no mask_forms method: everything else is the fake's."""

    def __init__(self, inner):
        self.inner = inner

    def __getattr__(self, name):
        if name == "mask_forms":
            raise AttributeError(name)
        return getattr(self.inner, name)


def late(st_ops_rec):
    """A pass after the deadline of the round: the box still runs and is never read."""
    st, ops, rec = st_ops_rec
    return CO.run_collect(st, ops, rec["deadline"] + 1), st, ops


class Pass(unittest.TestCase):
    def test_the_summary_of_the_box_writer_reaches_the_artifact_as_read(self):
        o, _st = collect(output())
        self.assertTrue(o["closed"], o["codes"])
        r = row(o)
        self.assertEqual((r["state"], r["over"]), ("READ", 0))
        self.assertEqual([(f["name"], f["line"], f["ms"]) for f in r["failures"]], [("a.spec.js > adds a product", 7, 1200)])
        self.assertIn("Expected: 3", r["failures"][0]["text"])
        self.assertEqual([x["state"] for x in o["summary"]], ["READ", "NO_SUMMARY", "NO_SUMMARY"])
        R.validate_out(o)

    def test_the_record_of_each_message_reaches_the_artifact_and_a_value_of_the_job_is_masked_in_it(self):
        """#4808: the box writer to COLLECT. The element lines are masked again with the values the job holds."""
        msg = "strict mode violation: getByRole('alert') resolved to 2 elements:\n    1) <p>one %s</p>\n    2) <input value=\"hunter\"> abcd EFGH ijkl MNOP qrst UVWX\n" % HELD_WORD
        st, ops = F.build(mode="canary")[:2]
        ops.mask_forms = lambda stem, host: (HELD_WORD,)
        out = collect(output((("adds a product", msg),)), (st, ops))[0]
        full = row(out)["failures"][0]["full"]
        self.assertEqual((full["sha"], full["length"], len(full["elements"])), (hashlib.sha256(msg.encode()).hexdigest(), len(msg), 2))
        for hidden in (HELD_WORD, "hunter", "EFGH"):
            self.assertNotIn(hidden, json.dumps(row(out)))
        boxed = collect(repeated_output())[0]
        self.assertEqual([r["full"]["length"] for r in row(boxed)["failures"][0]["repeats"]], [len("boom")] * 5)

    def test_a_fingerprint_that_is_a_value_of_the_job_and_a_long_message_give_a_word(self):
        value = "ab12" * 16
        data = json.dumps({"v": 1, "over": 0, "masked": 0, "failures": [{"name": "n", "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x", "other": 0, "requests": [], "repeats": [],
                                                                        "full": {"sha": value, "length": 3, "elements": []}}]}).encode()
        sec = S.read_box({"summary-wp.json": data}, ["wp"], {"wp": {"state": "READ", "names": ["n"], "unreadable": 0}}, forms=(value,))["wp"]
        self.assertEqual((sec["state"], sec["failures"][0]["full"]["sha"]), ("READ", "secret"))
        long = S.extract(report([("t", "Error: x\n" + "y " * 4000)]), 0)["failures"][0]["full"]
        self.assertEqual(long["sha"], "unread")

    def test_the_records_of_a_box_file_have_one_time_budget(self):
        clock, real = [0.0], FT.fingerprint

        def slow(message, forms=()):
            clock[0] += 3.0
            return real(message, forms)

        with mock.patch.object(FT, "fingerprint", slow), mock.patch.object(S.time, "perf_counter", lambda: clock[0]):
            rows = row(collect(repeated_output())[0])["failures"]
        records = [r["full"] for f in rows for r in [f] + f["repeats"]]
        self.assertEqual((len(records), sum(r["sha"] != "unread" for r in records)), (12, 2))

    def test_the_object_is_written_before_teardown_and_the_state_keeps_no_text(self):
        st, ops, _ = F.build(mode="canary")
        st.order = ops.td.calls
        collect(output(), (st, ops))
        self.assertLess(ops.td.calls.index(("put_summary", STEM)), ops.td.calls.index(("r2_purge", STEM)))
        self.assertNotIn("Expected", st.cs_bytes.decode())

    def test_every_bad_summary_is_a_state_and_changes_no_verdict_row_or_close(self):
        good, _ = collect(output(summaries=()))
        self.assertEqual(row(good), blank("NO_SUMMARY"))
        other = box_form(report([("another test", "boom")]))
        cases = (("not json", "summary-wp.json", b"{x", "REFUSED"), ("another test", "summary-wp.json", other, "REFUSED"),
                 ("over the cap", "summary-wp.json", b" " * (SR.MAX_BYTES + 1), "OVER_CAP"), ("repeated", "summary-wp.json.bad", b"1", "REFUSED"),
                 ("held", "summary-wp.json.held", b"1", "SCAN_HOLD"))
        for what, name, data, state in cases:
            with self.subTest(what):
                out_of_box = output(summaries=())
                out_of_box["files"][name] = data
                o, _ = collect(out_of_box)
                self.assertEqual(row(o), blank(state))
                self.assertEqual(without_summary(o), without_summary(good))

    def test_the_summary_sets_only_the_error_words_of_the_verdict(self):   # N17, #4807: from the box files to the verdict
        def words(o):
            return [x["error"] for x in o["verdict"]["arms"][0]["errors"]]

        good, _ = collect(repeated_output())
        self.assertEqual((words(good), good["verdict"]["verdict"], len(good["verdict"]["arms"][0]["blocking"])), (["same error", "another error"], "new failures", 2))
        for what, data in (("refused", b"{x"), ("over the cap", b" " * (SR.MAX_BYTES + 1)), ("none", None)):
            with self.subTest(what):
                out_of_box = repeated_output()
                if data is None:
                    del out_of_box["files"]["summary-wp.json"]
                else:
                    out_of_box["files"]["summary-wp.json"] = data
                o, _ = collect(out_of_box)
                self.assertEqual(words(o), ["no first error"] * 2)
                self.assertEqual(without_errors(o["verdict"]), without_errors(good["verdict"]))
                self.assertEqual((o["rows"], o["issues"], o["failures"], o["codes"], o["closed"]), (good["rows"], good["issues"], good["failures"], good["codes"], True))

    def test_a_write_that_fails_says_so_and_the_round_closes_the_same(self):
        good, _ = collect(output())
        st, ops, _ = F.build(mode="canary")
        st.sum_fail.add(STEM)
        o, _ = collect(output(), (st, ops))
        self.assertEqual(o["codes"], ["SUMMARY_WRITE"])
        self.assertEqual(row(o), blank("NO_SUMMARY"))
        self.assertEqual((o["rows"], o["verdict"], o["closed"]), (good["rows"], good["verdict"], True))

    def test_an_object_that_does_not_verify_is_refused(self):
        st, ops, _ = F.build(mode="canary")
        real = st.put_summary

        def tampered(run_id, stem, arms):
            real(run_id, stem, arms)
            st.sums[stem] = st.sums[stem].replace(b"Expected: 3", b"Expected: 9")
        st.put_summary = tampered
        o, _ = collect(output(), (st, ops))
        self.assertEqual(row(o), blank("REFUSED"))
        self.assertTrue(o["closed"])

    def test_nothing_the_box_wrote_reaches_the_artifact_unless_open_summary_returned_it(self):
        out_of_box = output(summaries=())
        form = json.loads(box_form(out_of_box["files"]["report-wp.json"]))
        form["extra"] = "PLANTEDPRETEXT"
        out_of_box["files"]["summary-wp.json"] = json.dumps(form).encode()
        o, _ = collect(out_of_box)
        self.assertEqual(row(o), blank("REFUSED"))
        self.assertNotIn("PLANTEDPRETEXT", json.dumps(o))

    def test_a_value_the_job_holds_is_masked_with_the_forms_of_the_ops(self):
        msg = "expect(received).toBe(expected)\n\nExpected: ok\nReceived: %s" % HELD_WORD
        o, _ = collect(output((("t", msg),)))
        self.assertIn(HELD_WORD, row(o)["failures"][0]["text"])   # the job does not hold it, and no mask of its own knows it
        st, ops, _ = F.build(mode="canary")
        ops.held = [HELD_WORD]
        o, _ = collect(output((("t", msg),)), (st, ops))
        self.assertEqual(row(o)["state"], "READ")
        self.assertNotIn(HELD_WORD, json.dumps(o["summary"]))

        def fail(stem, host):
            raise RuntimeError("x")
        st, ops, _ = F.build(mode="canary")
        ops.mask_forms = fail
        o, _ = collect(output((("t", msg),)), (st, ops))
        self.assertEqual(row(o), blank("REFUSED"))   # no forms, no text

    def test_an_ops_with_no_mask_forms_gives_no_text(self):
        msg = "boom %s" % HELD_WORD
        st, ops, _ = F.build(mode="canary")
        ops.held = [HELD_WORD]
        o, _ = collect(output((("t", msg),)), (st, NoForms(ops)))
        self.assertEqual(row(o), blank("REFUSED"))
        self.assertNotIn(HELD_WORD, json.dumps(o))
        self.assertNotIn(HELD_WORD.encode(), st.sums[STEM])

    def test_a_box_past_the_deadline_says_deadline_for_each_suite_arm(self):
        o, _st, _ops = late(F.build(mode="canary"))
        self.assertTrue(o["closed"], o["codes"])
        self.assertEqual(states(o), every_arm("DEADLINE"))

    def test_a_held_box_says_scan_hold_also_when_its_object_is_not_written(self):
        for what, fail in (("written", False), ("not written", True)):
            with self.subTest(what):
                st, ops, _ = F.build(mode="canary")
                if fail:
                    st.sum_fail.add(STEM)
                o, _ = collect(held_box(), (st, ops))
                self.assertTrue(o["closed"], o["codes"])
                self.assertEqual(states(o), every_arm("SCAN_HOLD"))

    def test_a_held_box_needs_no_forms_and_says_the_hold(self):
        def fail(stem, host):
            raise RuntimeError("x")
        st, ops, _ = F.build(mode="canary")
        ops.mask_forms = fail
        o, _ = collect(held_box(), (st, ops))
        self.assertEqual(states(o), every_arm("SCAN_HOLD"))

    def reading(self, failures):
        """collect() with the first `failures` reads of the summary object raising. Returns (out, reads)."""
        st, ops, _ = F.build(mode="canary")
        real, reads = st.get_summary, []

        def get(run_id, stem):
            reads.append(stem)
            if len(reads) <= failures:
                raise RuntimeError("503")
            return real(run_id, stem)
        st.get_summary = get
        o, _ = collect(output(), (st, ops))
        return o, len(reads)

    def test_one_failed_read_of_the_summary_is_read_again(self):
        o, reads = self.reading(1)
        self.assertEqual((row(o)["state"], o["codes"], reads), ("READ", [], 2))

    def test_a_read_that_keeps_failing_is_named_and_changes_nothing_else(self):
        good, _ = collect(output())
        o, reads = self.reading(99)
        self.assertEqual((states(o), o["codes"], reads), (every_arm("REFUSED"), ["SUMMARY_READ"], 2))
        self.assertEqual((o["rows"], o["verdict"], o["closed"]), (good["rows"], good["verdict"], True))


class Members(unittest.TestCase):
    def read(self, members, released, held=()):
        d = tempfile.mkdtemp()
        with tarfile.open(os.path.join(d, "out.tgz"), "w:gz") as t:
            for name, data in members:
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                t.addfile(ti, io.BytesIO(data))
        got = IO._read_members(d, "out.tgz", "STOP.txt", set(released), set(held))
        shutil.rmtree(d)
        return got

    def test_a_summary_is_read_only_when_released_and_once(self):
        m = [("summary-wp.json", b"{}")]
        self.assertEqual(self.read(m, ["results/summary-wp.json"]), {"summary-wp.json": b"{}"})
        self.assertEqual(self.read(m, []), {"summary-wp.json.held": b"1"})
        self.assertEqual(self.read(m, ["results/summary-wp.json"], ["summary-wp.json"]), {"summary-wp.json.held": b"1"})
        self.assertEqual(self.read(m + m, ["results/summary-wp.json"]), {"summary-wp.json.bad": b"1"})
        big = [("summary-wp.json", b" " * (SR.MAX_BYTES + 9))]
        self.assertEqual(len(self.read(big, ["results/summary-wp.json"])["summary-wp.json"]), SR.MAX_BYTES + 1)


class Forms(unittest.TestCase):
    def test_the_broker_ops_give_every_form_of_the_values_and_the_database_password(self):
        import redact as RD

        class Live:
            def state(self, stem):
                return stem

            def using(self, state):
                return contextlib.nullcontext()

            def scan_values(self):
                return ["tokenvalue0123456789"], ["idvalue0123456789abcdef"]

        class Broker:
            LIVE, AZ_SECRET_KEY = Live(), "password"

            def _stem_of_lane(self, stem):
                pass

            def secrets(self, extra, ids):
                return ["longlivedvalue0123456789"] + list(extra), list(ids)

            def load_azure_admin(self, host):
                return {"password": "databasepassword0123"}

        ops = IO.BrokerOps(Broker(), "cq7k2m", {}, "/nonexistent", None)
        ops.lane = lambda stem: None
        forms = ops.mask_forms(STEM, "db.example")
        for v in ("tokenvalue0123456789", "idvalue0123456789abcdef", "longlivedvalue0123456789", "databasepassword0123"):
            self.assertTrue(set(RD.encodings(v)) <= set(forms), v)


class RealBroker(unittest.TestCase):
    """The two seams a fake cannot see (ernst-3): the names of the broker that mask_forms calls, and the release list of the broker scan over a tar shaped like the box's."""

    def test_the_broker_has_every_name_that_mask_forms_calls(self):
        for n in ("LIVE", "AZ_SECRET_KEY", "_stem_of_lane", "secrets", "load_azure_admin"):
            self.assertTrue(hasattr(B, n), n)
        for n in ("state", "using", "scan_values"):
            self.assertTrue(callable(getattr(B.LIVE, n, None)), n)

    def test_the_summary_the_box_tars_is_released_by_the_broker_scan_and_read(self):
        with open(os.path.join(os.path.dirname(HERE), "box-job.sh")) as f:
            job = f.read()
        self.assertIn('"$O/%s"' % S.member("$a"), job)
        form = box_form(report([("adds a product", "boom")]))
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        with tarfile.open(os.path.join(d, B.RESULTS_TGZ), "w:gz") as t:
            for arm in FR.ARMS:
                ti = tarfile.TarInfo("./" + S.member(arm))   # `tar -C $O .` of box-job.sh
                ti.size = len(form)
                t.addfile(ti, io.BytesIO(form))
        files, hits, pat = B.collect_and_scan(d, {}, B.needles(["madeupvalue0123456789abcdef"], []))
        self.assertEqual((hits, pat), (0, {}))
        got = IO._read_members(d, B.RESULTS_TGZ, B.STOP_FILE, {f[0] for f in files})
        self.assertEqual(got, {S.member(a): form for a in FR.ARMS})


class Store(unittest.TestCase):
    def test_the_real_store_signs_reads_back_and_tells_absent_from_broken(self):
        class R2:
            def __init__(self):
                self.d, self.code = {}, None

            def get(self, k):
                if self.code:
                    return self.code, b""
                return (200, self.d[k]) if k in self.d else (404, b"")

            def put(self, k, d):
                self.d[k] = d
                return self.code or 200

        r2 = R2()
        st = IO.RoundStore(r2, F.KEY, markers=IO.RoundStore(r2, None))
        arms = {"wp": SR.no_read("NO_SUMMARY")}
        self.assertIsNone(st.get_summary(F.RUN, STEM))
        st.put_summary(F.RUN, STEM, arms)
        self.assertEqual(st.get_summary(F.RUN, STEM), arms)
        key = next(iter(r2.d))
        signed = r2.d[key]
        r2.d[key] = signed.replace(b"NO_SUMMARY", b"REFUSED")   # still a well-formed object, with another state than the signed one
        self.assertNotEqual(r2.d[key], signed)
        with self.assertRaisesRegex(Refused, "signature"):
            st.get_summary(F.RUN, STEM)
        r2.d[key] = signed
        r2.code = 503
        for call in (lambda: st.get_summary(F.RUN, STEM), lambda: st.put_summary(F.RUN, STEM, arms)):
            with self.assertRaises(IO.Refused):
                call()


class Entry(unittest.TestCase):
    """The two commands of conformance-collect.yml."""

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d)
        self.pf = os.path.join(self.d, "secret_pins.json")
        with open(self.pf, "w") as f:
            json.dump({n: [pins.pin_of(n, v)] for n, v in VALUES.items()}, f)

    def checkout(self):
        """The real files the README generator reads. A mutant copy of tests/conformance has none, so only the test that opens the PR asks for them."""
        shutil.copytree(os.path.join(ROOT, "docs", "results"), os.path.join(self.d, "results"))
        shutil.copy(os.path.join(ROOT, "docs", "results.md"), os.path.join(self.d, "results.md"))
        shutil.copy(os.path.join(ROOT, "README.md"), os.path.join(self.d, "README.md"))

    def cloud(self, out_of_box, past_deadline=False):
        st, ops, rec = F.build(mode="canary")
        if not past_deadline:
            ops.status[STEM], ops.outputs[STEM] = "done", out_of_box
        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            rc = M.cloud(os.path.join(self.d, "out"), environ=VALUES, now=rec["deadline"] + 1 if past_deadline else F.NOW, pins_path=self.pf, make_store=lambda s: st, make_ops=lambda s: ops)
        with open(os.path.join(self.d, "out", "out.json")) as f:
            return rc, json.load(f), log.getvalue()

    def pr(self, api):
        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            rc = M.pr(os.path.join(self.d, "out"), environ=VALUES, api=api, readme=os.path.join(self.d, "README.md"), results=os.path.join(self.d, "results.md"), pins_path=self.pf)
        return rc, log.getvalue()

    def put(self, api, path):
        got = [c[2] for c in api.calls if c[0] == "PUT" and c[1].endswith("/contents/" + path)]
        self.assertEqual(len(got), 1, [c[1] for c in api.calls if c[0] == "PUT"])
        self.assertNotIn("sha", got[0])   # create only
        return base64.b64decode(got[0]["content"])

    def test_the_results_pr_holds_the_masked_evidence_and_no_markup_of_the_box(self):
        tests = (("title " + ACTS, "expect(received).toBe(expected)\n\nExpected: %s\nReceived: 2" % ACTS), ("adds a product", "boom happened"))
        rc, out, log = self.cloud(output(tests, recording={"wp": "off"}))
        self.assertEqual((rc, out["closed"]), (0, True), out["codes"])
        self.assertEqual(row(out)["state"], "READ")
        self.checkout()
        api = FakeApi()
        rc, log2 = self.pr(api)
        self.assertEqual(rc, 0)
        text = self.put(api, "docs/results/" + "failure-summaries/cq7k2m.md")
        names = self.put(api, "docs/results/" + "failures/cq7k2m.md")
        SR.check_names(SR.parse_text(text), FR.parse_text(names))
        self.assertIn(b"boom happened", text)
        self.assertIn(b"## p-approach-a wp: READ, 2 written, 0 over", text)
        for line in text.decode().split("\n"):
            outside = "".join(line.split("`")[::2])   # a name is in its escaped form, inside a code span
            self.assertFalse([b for b in BAD if b in outside.lstrip("# ")], line)
        errors = [ln for ln in text.decode().split("\n") if ln.startswith("  - error: ")]
        self.assertFalse([ln for ln in errors if any(b in ln for b in BAD)], errors)
        body = next(c[2]["body"] for c in api.calls if c[0] == "POST" and c[1].endswith("/pulls"))
        self.assertIn("failure-summary file", body)
        self.assertNotIn("boom happened", body + log + log2)
        self.assertFalse([ln for ln in (log + log2).split("\n") if ln.startswith("::")])
        self.assertIn(b"## p-approach-a wp: READ, 2 named, 0 unreadable, recording off\n", names)

    def test_a_row_the_strict_check_refuses_never_leaves_the_collect_job_and_a_planted_one_never_becomes_a_pr(self):
        _rc, out, _log = self.cloud(output())
        bad = json.loads(json.dumps(out))
        row(bad)["failures"][0]["text"] = "see https://evil.example"
        with self.assertRaisesRegex(ValueError, "OUT_SUMMARY"):
            M.write_out(os.path.join(self.d, "bad"), bad)
        self.assertFalse(os.path.exists(os.path.join(self.d, "bad", "out.json")))

        def not_read_with_text(o):
            o["summary"][1]["failures"] = row(o)["failures"]

        def twice(o):
            o["summary"].append(o["summary"][0])

        def other_arm(o):
            o["summary"][0]["tier"] = "w-kind-a"

        def extra_key(o):
            o["summary"][0]["report"] = "x"

        def no_names(o):
            del o["failures"]

        for change in (not_read_with_text, twice, other_arm, extra_key, no_names):
            with self.subTest(change.__name__):
                o = json.loads(json.dumps(out))
                change(o)
                with self.assertRaises(ValueError):
                    R.validate_out(o)
        with open(os.path.join(self.d, "out", "out.json"), "w") as f:
            json.dump(bad, f)
        api = FakeApi()
        with self.assertRaises(ValueError):
            self.pr(api)
        self.assertEqual(api.calls, [])

    def test_the_artifact_of_a_box_past_the_deadline_says_deadline(self):
        _rc, out, _log = self.cloud(None, past_deadline=True)
        self.assertTrue(out["closed"], out["codes"])
        self.assertEqual(states(out), every_arm("DEADLINE"))

    def test_a_summary_the_artifact_check_refuses_never_costs_the_artifact_of_a_closed_round(self):
        _rc, good, _log = self.cloud(output())
        real = R.build_summaries

        def planted(info):
            rows = real(info)
            rows[0]["failures"][0]["text"] = "see https://evil.example"
            return rows + rows[:1]
        shutil.rmtree(os.path.join(self.d, "out"))
        with mock.patch.object(R, "build_summaries", planted):
            rc, out, log = self.cloud(output())
        self.assertEqual((rc, out["closed"], out["codes"]), (0, True, ["SUMMARY_OUT"]))
        self.assertEqual((out["rows"], out["verdict"], out["failures"]), (good["rows"], good["verdict"], good["failures"]))
        self.assertEqual(states(out), every_arm("REFUSED"))
        self.assertNotIn("evil", json.dumps(out) + log)
        R.summary_file(out)

    def test_a_where_the_artifact_check_refuses_never_costs_the_artifact_of_a_closed_round(self):   # pagefeather#4939
        _rc, good, _log = self.cloud(output())
        shutil.rmtree(os.path.join(self.d, "out"))
        bad = lambda info: {"date": "2026-12-29", "sha": "a" * 40, "tiers": {"w-kind-a": {"region": "https://evil.example"}}}
        with mock.patch.object(R, "build_where", bad):
            rc, out, log = self.cloud(output())
        self.assertEqual((rc, out["closed"], out["codes"]), (0, True, ["WHERE_OUT"]))
        self.assertNotIn("where", out)
        self.assertEqual((out["rows"], out["verdict"], out["failures"], out.get("outbox")), (good["rows"], good["verdict"], good["failures"], good.get("outbox")))
        self.assertIn("COLLECT where dropped", log)
        self.assertNotIn("evil", json.dumps(out) + log)
        M.write_out(os.path.join(self.d, "again"), R.validate_out(out))

    def test_the_summary_path_is_the_one_of_this_round_and_the_file_must_be_the_rendered_one(self):
        _rc, out, _log = self.cloud(output())
        names_path, names = R.failures_file(out)
        path, text = R.summary_file(out)
        self.assertEqual(path, "docs/results/" + "failure-summaries/cq7k2m.md")
        self.assertEqual(R.open_pr(FakeApi(), out, {names_path: names, path: text}), 4242)
        for what, files, code in (("another tag", {names_path: names, "docs/results/" + "failure-summaries/cqaaaa.md": text}, "PATH_NOT_ALLOWED"),
                                  ("a sub path", {names_path: names, "docs/results/" + "failure-summaries/x/cq7k2m.md": text}, "PATH_NOT_ALLOWED"),
                                  ("edited text", {names_path: names, path: text + "x\n"}, "SUMMARY_BAD"), ("no summary file", {names_path: names}, "SUMMARY_BAD")):
            with self.subTest(what):
                api = FakeApi()
                with self.assertRaisesRegex(ValueError, code):
                    R.open_pr(api, out, files)
                self.assertEqual(api.calls, [])

    def test_a_summary_file_that_is_already_on_main_stops_the_pr_before_the_branch(self):
        _rc, out, _log = self.cloud(output())

        class There(FakeApi):
            def __call__(self, method, path, body=None):
                if method == "GET" and "/contents/docs/results/failure-summaries/" in path:
                    self.calls.append((method, path, body))
                    return 200, {"sha": "c" * 40}
                return FakeApi.__call__(self, method, path, body)
        api = There()
        names_path, names = R.failures_file(out)
        path, text = R.summary_file(out)
        with self.assertRaisesRegex(ValueError, "SUMMARY_EXISTS"):
            R.open_pr(api, out, {names_path: names, path: text})
        self.assertEqual([c for c in api.calls if c[0] == "POST"], [])


class Recording(unittest.TestCase):
    """#4781, N18."""

    def names_file(self, recording):
        o, _ = collect(output(summaries=(), recording=recording))
        return R.failures_file(o)[1].encode()

    def test_the_run_file_holds_the_word_of_each_arm(self):
        data = self.names_file({"wp": "on", "wc": "off"})
        self.assertIn(b"mode canary, form 2\n", data)
        secs = FR.parse_text(data)["sections"]
        self.assertEqual([secs[("p-approach-a", a)]["recording"] for a in FR.ARMS], ["on", "off", "unknown"])

    def test_a_new_form_file_with_no_word_or_a_wrong_word_is_refused(self):
        data = self.names_file({"wp": "on"})
        for what, bad in (("no word", data.replace(b", recording on", b"")), ("another word", data.replace(b"recording on", b"recording yes")),
                          ("a word in the old form", data.replace(b", form 2", b"")),
                          ("the old form with a new tag", data.replace(b", form 2", b"").replace(b", recording on", b"").replace(b", recording unknown", b""))):
            with self.subTest(what):
                self.assertNotEqual(bad, data)
                with self.assertRaises(FR.RowError):
                    FR.parse_text(bad)

    def test_the_writer_refuses_a_section_with_no_word(self):
        run = FR.parse_text(self.names_file({}))
        del run["sections"][("p-approach-a", "wp")]["recording"]
        with self.assertRaises(FR.RowError):
            FR.render_file(run)

    def test_each_committed_file_is_still_read(self):
        self.assertGreaterEqual(FR.check_dir(os.path.join(ROOT, *FR.FAILURES_DIR.split("/"))), 12)

    def test_the_words_are_those_of_the_classifier(self):
        import classify as C
        self.assertEqual(FR.RECORDING_WORDS, C.RECORDING_WORDS)


class Assignee(unittest.TestCase):
    """#4785."""
    ISSUE = {"title": "conformance round cq7k2m: x ended in JOB_FAILED", "code": "JOB_FAILED", "body": "b"}

    def api(self, answers):
        posts = []

        class Api(FakeApi):
            def __call__(self, method, path, body=None):
                if method == "POST" and path.endswith("/issues"):
                    posts.append(body)
                    return answers[len(posts) - 1]
                return FakeApi.__call__(self, method, path, body)
        return Api(), posts

    def opened(self, api):
        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            n = R.open_issue(api, self.ISSUE)
        return n, log.getvalue()

    def test_an_issue_that_github_left_without_the_assignee_is_named(self):
        for what, answers in (("dropped with a 201", [(201, {"number": 77, "assignees": []})]), ("refused", [(422, {}), (201, {"number": 77, "assignees": []})])):
            with self.subTest(what):
                api, _posts = self.api(answers)
                self.assertEqual(self.opened(api), (77, "ISSUE_NOT_ASSIGNED 77\n"))

    def test_a_new_issue_has_the_one_assignee(self):
        api, posts = self.api([(201, {"number": 77, "assignees": [{"login": "skyphusion-mackaye"}]})])
        self.assertEqual(self.opened(api), (77, ""))
        self.assertEqual([p["assignees"] for p in posts], [["skyphusion-mackaye"]])

    def test_a_refused_assignee_never_loses_the_issue(self):
        api, posts = self.api([(422, {}), (201, {"number": 78})])
        self.assertEqual(R.open_issue(api, self.ISSUE), 78)
        self.assertEqual([("assignees" in p, p["title"], p["body"]) for p in posts], [(True, self.ISSUE["title"], "b"), (False, self.ISSUE["title"], "b")])

    def test_another_failure_is_not_sent_twice(self):
        api, posts = self.api([(500, {})])
        with self.assertRaisesRegex(ValueError, "API_ISSUE"):
            R.open_issue(api, self.ISSUE)
        self.assertEqual(len(posts), 1)


class Nightly(unittest.TestCase):
    def test_a_merged_summary_file_is_no_move_of_main(self):
        import nightly as N

        def moved(*names):
            def api(method, path, body=None):
                return 200, {"status": "ahead", "files": [{"filename": n} for n in names]}
            return N._moved(api, "a" * 40, "b" * 40)
        self.assertFalse(moved("docs/results.md", "docs/results/" + "failures/cqaaaa.md", "docs/results/" + "failure-summaries/cqaaaa.md"))
        self.assertTrue(moved("docs/results/" + "failure-summaries/cqaaaa.md", "runtime/index/boot.mjs"))


if __name__ == "__main__":
    unittest.main()
