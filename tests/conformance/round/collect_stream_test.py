#!/usr/bin/env python3
"""Tests of the box log stream in COLLECT (pf#3325 part 2; ernst TM-BS1219 N3, N10, SM-11). Run: python3 -I tests/conformance/round/collect_stream_test.py.
The ONE use of a streamed line is the end `line` of a box that ended with none. These tests prove it is filled only behind the N10 gate, scanned first, marked with fixed words, and never an input
to a verdict; and that a stream failure never fails a box."""
import copy
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import boxlog as BL  # noqa: E402
import collect as CO  # noqa: E402
import cstate as CS  # noqa: E402
import results as R  # noqa: E402
import rfakes as F  # noqa: E402

STEM = "cq7k2mp-b01"
PLANTED = ["finalize start (job rc 0)", "node v18", "grants 404", "arm wp total: 118 of expected 118 for tier wfp (MATCH"]   # N3: each one would flip a verdict if it were read as one


class StreamOps(F.FakeRoundOps):
    def __init__(self, lines=(), key_absent=True, read_error=None, capped=False):
        super().__init__()
        self.lines, self.key_absent, self.read_error, self.capped, self.reads = list(lines), key_absent, read_error, capped, 0

    def boxlog_key_absent(self, stem):
        self.log.append(("boxlog_key_absent", stem))
        return self.key_absent

    def boxlog_read(self, stem, run_id, since, now):
        self.log.append(("boxlog_read", stem))
        self.reads += 1
        if self.read_error:
            raise BL.ApiError(self.read_error)
        return [(1000 + i, i, ln) for i, ln in enumerate(self.lines)], {"capped": 1 if self.capped else 0}


def empty_end_round(ops):
    st, o0, rec = F.build()
    o0.__class__ = type("O", (StreamOps,), {})
    for k, v in vars(ops).items():
        setattr(o0, k, v)
    o0.status[STEM] = "FAILED"
    o0.outputs[STEM] = {"decision": "release", "hits": 0, "patterns": {}, "files": {"conditions.txt": b"", "job.log": b""}}
    return st, o0, rec


def verdict(st):
    e = st.cstate()["boxes"][STEM]["end"]
    return {k: copy.deepcopy(e[k]) for k in ("end", "code", "rc", "arms")}


def baseline():
    st, ops, rec = empty_end_round(StreamOps())
    o = CO.run_collect(st, ops, F.NOW)
    return verdict(st), o


class Fill(unittest.TestCase):
    def test_the_last_usable_line_fills_an_empty_end_and_is_marked(self):
        st, ops, rec = empty_end_round(StreamOps(["boot ok", "hb 3", "install step 4 failed"]))
        o = CO.run_collect(st, ops, F.NOW)
        e = st.cstate()["boxes"][STEM]["end"]
        self.assertEqual((e["line"], e["line_src"]), ("install step 4 failed", "stream"))
        self.assertEqual(ops.reads, 1)
        self.assertTrue(any("The line below is the last line the box streamed" in i["body"] and "install step 4 failed" in i["body"] for i in o["issues"]), o["issues"])

    def test_the_four_planted_lines_change_no_verdict_no_row_and_no_action(self):   # N3 red test
        want, o0 = baseline()
        st, ops, rec = empty_end_round(StreamOps(PLANTED))
        o = CO.run_collect(st, ops, F.NOW)
        self.assertEqual(verdict(st), want)
        self.assertEqual((o["codes"], o["status"], o["rows"]), (o0["codes"], o0["status"], o0["rows"]))
        self.assertEqual(ops.started, [])   # no re-run
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["line_src"], "stream")   # they only filled the line

    def test_a_stream_failure_never_fails_a_box_or_changes_a_verdict(self):
        want, o0 = baseline()
        for kw in ({"read_error": "HTTP_STATUS"}, {"read_error": "INTERNAL"}, {"capped": True, "lines": ["x y"]}, {"lines": []}):
            st, ops, rec = empty_end_round(StreamOps(**kw))
            o = CO.run_collect(st, ops, F.NOW)
            self.assertEqual(verdict(st), want, kw)
            self.assertEqual((o["status"], o["rows"]), (o0["status"], o0["rows"]), kw)
        st, ops, rec = empty_end_round(StreamOps(["a b"]))
        ops.boxlog_read = None   # the reader is not wired
        CO.run_collect(st, ops, F.NOW)
        self.assertEqual(verdict(st), want)

    def test_fixed_codes_for_each_failure(self):
        for kw, code in (({"read_error": "HTTP_STATUS"}, "STREAM_READ_FAILED"), ({"capped": True, "lines": ["x y"]}, "STREAM_READ_FAILED"), ({"lines": []}, "STREAM_LOST"),
                         ({"lines": ["hb 1", "boxlog: sent=1"]}, "STREAM_LOST"), ({"key_absent": False, "lines": ["fine line"]}, "STREAM_WITHHELD")):
            st, ops, rec = empty_end_round(StreamOps(**kw))
            o = CO.run_collect(st, ops, F.NOW)
            e = st.cstate()["boxes"][STEM]["end"]
            self.assertEqual((e.get("stream"), e["line"]), (code, ""), kw)
            self.assertTrue(any(R.STREAM_WORDS[code] in i["body"] for i in o["issues"]))


class Gate(unittest.TestCase):
    def test_no_read_unless_the_key_is_404_in_this_pass(self):   # N10
        st, ops, rec = empty_end_round(StreamOps(["fine line"], key_absent=False))
        CO.run_collect(st, ops, F.NOW)
        self.assertEqual(ops.reads, 0)

    def test_no_read_when_the_key_check_is_not_wired(self):
        st, ops, rec = empty_end_round(StreamOps(["fine line"]))
        ops.boxlog_key_absent = lambda s: None   # an answer that is not True is unproven
        CO.run_collect(st, ops, F.NOW)
        self.assertEqual(ops.reads, 0)

    def test_no_read_when_the_token_is_not_proven_gone(self):
        st, ops, rec = empty_end_round(StreamOps(["fine line"]))
        real = CO.T.Teardown.revoke
        CO.T.Teardown.revoke = lambda self, stem, tid: "kept"
        try:
            CO.run_collect(st, ops, F.NOW)
        finally:
            CO.T.Teardown.revoke = real
        self.assertEqual(ops.reads, 0)

    def test_a_done_box_and_a_box_with_a_line_are_never_read(self):
        st, ops, rec = F.build()
        ops.__class__ = type("O", (StreamOps,), {})
        ops.lines, ops.key_absent, ops.read_error, ops.capped, ops.reads = ["x y"], True, None, False, 0
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        CO.run_collect(st, ops, F.NOW)
        self.assertEqual(ops.reads, 0)


class Scan(unittest.TestCase):
    def test_a_line_that_hits_the_scan_is_never_shown_and_the_next_clean_one_is(self):
        st, ops, rec = empty_end_round(StreamOps(["clean earlier", "login password=hunter22 failed"]))
        CO.run_collect(st, ops, F.NOW)
        e = st.cstate()["boxes"][STEM]["end"]
        self.assertEqual(e["line"], "clean earlier")

    def test_only_scan_hits_give_withheld_and_the_text_is_nowhere(self):
        st, ops, rec = empty_end_round(StreamOps(["login password=hunter22 failed"]))
        o = CO.run_collect(st, ops, F.NOW)
        self.assertEqual(st.cstate()["boxes"][STEM]["end"].get("stream"), "STREAM_WITHHELD")
        self.assertNotIn("hunter22", repr(st.cstate()) + repr(o))

    def test_a_scan_that_cannot_hit_withholds_everything(self):   # the positive control
        st, ops, rec = empty_end_round(StreamOps(["fine line"]))
        real = CO._stream_scan_works
        CO._stream_scan_works = lambda: False
        try:
            CO.run_collect(st, ops, F.NOW)
        finally:
            CO._stream_scan_works = real
        self.assertEqual(st.cstate()["boxes"][STEM]["end"].get("stream"), "STREAM_WITHHELD")

    def test_the_real_probe_hits(self):
        self.assertTrue(CO._stream_scan_works())


class Proof(unittest.TestCase):
    def test_round_proof_builds_from_the_record_and_public_render_refuses_an_open_round(self):
        st, ops, rec = F.build()
        p = CO.round_proof(rec, None, ops)   # an open round, no sha check
        self.assertEqual((p["closed"], p["sha_on_main"]), (False, False))
        with self.assertRaises(BL.ApiError):
            BL.public_render(STEM, F.RUN, [], {"dropped": 0}, p)
        closed = dict(rec, state="closed", stems=[dict(e, state="torn_down") for e in rec["stems"]])
        ops.sha_on_main = lambda sha: True
        p = CO.round_proof(closed, None, ops)
        self.assertTrue(p["closed"] and p["sha_on_main"] and STEM in p["torn_down"])
        self.assertTrue(BL.public_ok(p, STEM))


class Schema(unittest.TestCase):
    def test_cstate_accepts_the_new_keys_and_refuses_a_bad_one(self):
        base = {"end": "defect", "code": "UNCLASSIFIED", "line": "", "arms": {}, "rc": None}
        self.assertIsNone(CS._end_bad(dict(base)))
        self.assertIsNone(CS._end_bad(dict(base, stream="STREAM_LOST")))
        self.assertIsNone(CS._end_bad(dict(base, line="x y", line_src="stream")))
        for bad in (dict(base, stream="OTHER"), dict(base, line_src="x"), dict(base, line_src="stream"), dict(base, line="x y", stream="STREAM_LOST")):
            self.assertIsNotNone(CS._end_bad(bad), bad)


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    print("COLLECT STREAM TESTS: ran %d" % r.testsRun)
    sys.exit(0 if r.wasSuccessful() else 1)
