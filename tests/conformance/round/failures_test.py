#!/usr/bin/env python3
"""Tests of the failing-test names COLLECT keeps (#3215, Part of #3169). Every case runs the real COLLECT pass or the real reader over bytes the test builds.
Run: python3 -I tests/conformance/round/failures_test.py"""
import copy
import io
import json
import os
import sys
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402
import cstate as CS  # noqa: E402
from kinds import Refused  # noqa: E402
import collect as CO  # noqa: E402
import collect_io as IO  # noqa: E402
import failures as FL  # noqa: E402
import results as R  # noqa: E402
import rfakes as F  # noqa: E402

FR = FL.FR
CS_SMALL = 24 * 1024   # the state of a whole round at the cap: counts only
TAG = F.TAG
TIERS = ("p-approach-a", "p-paid-dosql", "w-kind-a", "w-b-dosql")
OK = "wp-site.spec.ts > Posts > can publish"


def report(specs, suites_title="wp-site.spec.ts"):
    """A Playwright report. specs: list of (title, [test statuses]) under one suite; a title of the form (suite, title, file) puts it elsewhere."""
    out = []
    for s in specs:
        title, statuses = s[0], s[1]
        out.append({"title": title, "file": suites_title, "tests": [{"status": st, "results": [{"status": "failed" if st == "unexpected" else "passed"}]} for st in statuses]})
    n = {k: sum(1 for s in specs for st in s[1] if st == k) for k in ("expected", "unexpected", "skipped", "flaky")}
    return json.dumps({"stats": n, "suites": [{"title": suites_title, "file": suites_title, "specs": [], "suites": [{"title": "Posts", "specs": out, "suites": []}]}]}).encode()


def output(reports, arms_u):
    """A released output: conditions for wp, wc, wc-api with the unexpected counts of arms_u and a report member for each name of `reports`."""
    arms = {a: (10, arms_u.get(a, 0), 0, 0, 1000, 10 + arms_u.get(a, 0)) for a in ("wp", "wc", "wc-api")}
    files = {"conditions.txt": F.conditions(arms), "job.log": b"finalize start (job rc 0)\n"}
    for a, data in reports.items():
        files["report-%s.json" % a] = data
    return {"decision": "release", "hits": 0, "patterns": {}, "files": files}


def closed_round(outputs, kinds=("p-paid-dosql",)):
    st, ops, rec = F.build(kinds=kinds, mode="round")
    for e in rec["stems"]:
        if e["state"] == "released":
            ops.status[e["stem"]] = "done"
            ops.outputs[e["stem"]] = outputs(e["kind"])
    return CO.run_collect(st, ops, F.NOW), st


def good(u_wp=2, drop=0):
    """A report that lists u_wp failing specs, and conditions that say u_wp (drop = how many of them the report does not list)."""
    specs = [("fails %d" % i, ["unexpected"]) for i in range(u_wp - drop)] + [("passes", ["expected"])]
    return output({"wp": report(specs)}, {"wp": u_wp})


class Reader(unittest.TestCase):
    def read(self, specs):
        return FL.read_report(report(specs))

    def test_a_failed_spec_is_a_name_and_a_passed_skipped_or_flaky_one_is_not(self):
        r = self.read([("a", ["unexpected"]), ("b", ["expected"]), ("c", ["skipped"]), ("d", ["flaky"])])
        self.assertEqual(r, {"state": "READ", "names": ["wp-site.spec.ts > Posts > a"], "unreadable": 0,
                             "skipped": {"explained": ["wp-site.spec.ts > Posts > c"], "alone": [], "unreadable": 0}})

    def test_failed_and_skipped_names_share_the_name_cap_of_a_section(self):
        specs = [("f%03d" % i, ["unexpected"]) for i in range(FR.MAX_NAMES - 1)] + [("s1", ["skipped"]), ("s2", ["skipped"])]
        r = self.read(specs)
        self.assertEqual((len(r["skipped"]["explained"]), r["skipped"]["unreadable"]), (1, 1))
        self.assertTrue(FL.verdict_ok({"wp": r}))
        self.assertEqual(FL.counts({"wp": r})["wp"]["skipped"], [1, 0, 1])
        self.assertTrue(FL.counts_ok(FL.counts({"wp": r})))
        over = dict(r, skipped=dict(r["skipped"], alone=["a.spec.js > one more"]))
        self.assertFalse(FL.verdict_ok({"wp": over}))

    def test_an_annotation_list_that_cannot_be_read_explains_nothing(self):
        data = json.loads(report([("a", ["unexpected"]), ("c", ["skipped"])]))
        data["suites"][0]["suites"][0]["specs"][1]["tests"][0]["annotations"] = "skip"
        self.assertEqual(FL.read_report(json.dumps(data).encode())["skipped"]["alone"], ["wp-site.spec.ts > Posts > c"])

    def test_names_plus_unreadable_is_the_unexpected_count_of_the_report(self):
        odd = ["bad`tick", "at@sign", "colon::colon", "line\nbreak", "caf\u00e9", "arrow -> x", "pipe | x", "lt<x", "dollar$x"]
        specs = [("ok %d" % i, ["unexpected"]) for i in range(3)] + [(b, ["unexpected"]) for b in odd] + [("twice", ["unexpected", "unexpected"]), ("twice", ["unexpected"]), ("x" * 700, ["unexpected"])]
        r = self.read(specs)
        self.assertEqual(len(r["names"]) + r["unreadable"], 3 + len(odd) + 3 + 1)
        self.assertEqual(len(r["names"]), 3 + len(odd) + 1)   # every odd name is KEPT, escaped; `twice` once
        self.assertEqual(r["unreadable"], 2 + 1)   # the second test of `twice`, its repeat, and the name over the cap

    def test_every_name_is_kept_escaped_and_decodes_to_the_raw_name(self):
        raws = ["at@user", "ref #123", "tick`x", "two``ticks", "crlf\r\nx", "zero\u200bwidth", "rtl\u202eover", "arrow \u2192 x", "dash \u2014 x", "a -> b", "co::lon", "back\\slash"]
        r = self.read([(x, ["unexpected"]) for x in raws])
        self.assertEqual((len(r["names"]), r["unreadable"]), (len(raws), 0))
        got = {FR.decode_name(n.split(" > ")[-1]) for n in r["names"]}
        self.assertEqual(got, set(raws))
        for n in r["names"]:
            self.assertTrue(n.isascii())
            for c in "@#`\r\n\u200b\u202e":
                self.assertNotIn(c, n)
            self.assertNotIn("::", n)

    def test_only_a_name_past_the_cap_or_a_part_that_is_not_a_string_is_unreadable(self):
        r = self.read([("x" * (FR.MAX_NAME + 1), ["unexpected"]), (7, ["unexpected"]), ("fine", ["unexpected"])])
        self.assertEqual((len(r["names"]), r["unreadable"]), (1, 2))

    def test_a_report_that_is_not_the_shape_is_PARSE_and_never_no_failures(self):
        for blob in (b"", b"{", b"[]", b"{}", b'{"suites":[]}', b'{"stats":{},"suites":{}}', b"\xff\xfe", None, "text", b"{" * 5000):
            self.assertEqual(FL.read_report(blob)["state"], "PARSE", repr(blob)[:20])
        self.assertEqual(FL.read_report(b"x" * (FL.MAX_REPORT + 1))["state"], "PARSE")

    def test_a_report_nested_past_the_depth_cap_is_PARSE(self):
        node = {"title": "t", "specs": [], "suites": []}
        for _ in range(FL.MAX_DEPTH + 2):
            node = {"title": "t", "specs": [], "suites": [node]}
        self.assertEqual(FL.read_report(json.dumps({"stats": {}, "suites": [node]}).encode())["state"], "PARSE")

    def test_more_names_than_the_cap_are_counted_and_not_written(self):
        r = self.read([("n%04d" % i, ["unexpected"]) for i in range(FR.MAX_NAMES + 5)])
        self.assertEqual((len(r["names"]), r["unreadable"]), (FR.MAX_NAMES, 5))

    def test_a_deadline_or_a_held_box_reads_no_report(self):
        files = {"report-wp.json": report([("a", ["unexpected"])])}
        for kw in (dict(deadline=True, scan="release"), dict(deadline=False, scan="hold")):
            v = FL.box_verdict(("wp",), files=files, **kw)
            self.assertEqual(v["wp"]["names"], [])
            self.assertIn(v["wp"]["state"], ("DEADLINE", "SCAN_HOLD"))

    def test_a_missing_report_is_NO_REPORT_and_a_marked_one_is_PARSE(self):
        v = FL.read_box({"report-wc.json.bad": b"1"}, ("wp", "wc"))
        self.assertEqual((v["wp"]["state"], v["wc"]["state"]), ("NO_REPORT", "PARSE"))


class CollectEndToEnd(unittest.TestCase):
    def file(self, out):
        self.assertEqual((out["status"], out["closed"]), ("closed", True))
        R.validate_out(out)
        path, text = R.failures_file(out)
        return path, text, FR.parse_text(text.encode("ascii"))

    def test_a_released_report_gives_the_file_and_the_counts_add_up(self):
        out, _ = closed_round(lambda k: good(3))
        path, text, run = self.file(out)
        self.assertEqual(path, "docs/results/failures/%s.md" % TAG)
        sec = run["sections"][("p-paid-dosql", "wp")]
        self.assertEqual((sec["state"], len(sec["names"]), sec["unreadable"]), ("READ", 3, 0))
        self.assertEqual(R.failures_incomplete(out["failures"]), [])
        self.assertNotIn("FAILURES_INCOMPLETE", out["codes"])
        self.assertIn("`wp-site.spec.ts > Posts > fails 0`", text)

    def test_a_job_with_no_failure_writes_empty_sections_that_still_add_up(self):
        out, _ = closed_round(lambda k: good(0))
        _, _, run = self.file(out)
        self.assertEqual(len(run["sections"][("p-paid-dosql", "wp")]["names"]), 0)
        self.assertEqual(R.failures_incomplete(out["failures"]), [])

    def test_a_held_box_writes_no_name_and_the_section_says_why(self):
        def held(k):
            o = good(2)
            o["decision"], o["hits"], o["patterns"], o["files"] = "hold", 3, {"token": 3}, {}
            return o
        out, _ = closed_round(held)
        _, text, run = self.file(out)
        self.assertEqual({s["state"] for s in run["sections"].values()}, {"SCAN_HOLD"})
        self.assertNotIn("- `", text)
        self.assertEqual(R.failures_incomplete(out["failures"]), [])   # no count to hold it to: nothing was read

    def test_a_deadline_writes_no_name(self):
        st, ops, rec = F.build(kinds=("p-paid-dosql",), mode="round")
        out = CO.run_collect(st, ops, rec["deadline"] + 1)
        _, text, run = self.file(out)
        self.assertEqual({s["state"] for s in run["sections"].values()}, {"DEADLINE"})
        self.assertNotIn("- `", text)

    def test_injected_names_are_escaped_in_the_file_and_the_counts_still_add_up(self):
        evil = ["@user", "#123", "a`b", "a``b", "crlf\r\nx", "zero\u200bw", "rtl\u202eo", "a::b"]
        specs = [("ok", ["unexpected"])] + [(e, ["unexpected"]) for e in evil]
        out, _ = closed_round(lambda k: output({"wp": report(specs)}, {"wp": len(specs)}))
        _, text, run = self.file(out)
        sec = run["sections"][("p-paid-dosql", "wp")]
        self.assertEqual((len(sec["names"]), sec["unreadable"]), (len(specs), 0))
        self.assertEqual(R.failures_incomplete(out["failures"]), [])
        lines = [ln for ln in text.split("\n") if ln.startswith("- ")]
        self.assertEqual(len(lines), len(specs))
        for ln in lines:
            self.assertEqual((ln[2], ln[-1], ln.count("`")), ("`", "`", 2))   # one code span, nothing inside closes it
            for bad in ("@", "#", "\r", "\u200b", "\u202e", "::"):
                self.assertNotIn(bad, ln)
        self.assertTrue(text.isascii())
        self.assertIn("\\x40user", text)
        self.assertIn("\\x23123", text)

    def test_a_report_that_lists_fewer_failures_than_the_conditions_say_is_FAILURES_INCOMPLETE(self):
        out, _ = closed_round(lambda k: good(3, drop=1))
        self.assertIn("FAILURES_INCOMPLETE", out["codes"])
        issue = [i for i in out["issues"] if i["code"] == "FAILURES_INCOMPLETE"][0]
        self.assertIn("p-paid-dosql wp: 2 written, 0 unreadable, 3 unexpected", issue["body"])
        self.assertNotIn("fails", issue["body"])   # numbers only, never a name
        self.assertEqual(len(R.failures_incomplete(out["failures"])), 1)

    def test_a_missing_report_for_an_arm_with_failures_is_incomplete_and_one_for_a_clean_arm_is_not(self):
        out, _ = closed_round(lambda k: output({}, {"wp": 2}))
        self.assertEqual([s.split(":")[0] for s in R.failures_incomplete(out["failures"])], ["p-paid-dosql wp"])
        out, _ = closed_round(lambda k: output({}, {}))
        self.assertEqual(R.failures_incomplete(out["failures"]), [])

    def test_the_stored_verdict_is_part_of_the_signed_state_and_a_bad_one_is_refused(self):
        v = FL.box_verdict(("wp",), deadline=False, scan="release", files={"report-wp.json": report([("a", ["unexpected"])])})
        self.assertTrue(FL.verdict_ok(v))
        for mut in (lambda x: x["wp"].update(state="X"), lambda x: x["wp"].update(names=["b`c"]), lambda x: x["wp"].update(names=["b", "a"]),
                    lambda x: x["wp"].update(unreadable=-1), lambda x: x.update(extra={}), lambda x: x["wp"].update(extra=1)):
            m = copy.deepcopy(v)
            mut(m)
            self.assertFalse(FL.verdict_ok(m))


def hostile(i):
    """A name at the cap in the worst shape: backslashes are four characters each when escaped and doubled again in JSON. Unique by its leading number. The whole name is 600 escaped characters."""
    head = "%04d" % i
    title = head + "\\" * 130
    return title


def cap_names(n=FR.MAX_NAMES):
    """The escaped, sorted names a reader gives for n hostile specs."""
    return FL.read_report(report([(hostile(i), ["unexpected"]) for i in range(n)]))["names"]


def cap_output(per_arm=FR.MAX_NAMES, arms=("wp", "wc", "wc-api")):
    specs = [(hostile(i), ["unexpected"]) for i in range(per_arm)]
    return output({a: report(specs) for a in arms}, {a: per_arm for a in arms})


class NamesObject(unittest.TestCase):
    """The names are kept in one signed object per box, never in the 64 KiB collect state (#3215, ernst F1)."""

    def test_the_cap_name_is_a_name_of_the_cap_length(self):
        r = FL.read_report(report([(hostile(1), ["unexpected"])]))
        self.assertEqual((len(r["names"]), r["unreadable"]), (1, 0))
        self.assertGreater(len(r["names"][0]), FR.MAX_NAME - 100)
        self.assertLessEqual(len(r["names"][0]), FR.MAX_NAME)

    def test_a_full_four_tier_round_at_the_cap_seals_closes_and_keeps_every_name(self):
        out, st = closed_round(lambda k: cap_output(), kinds=TIERS)
        self.assertEqual((out["status"], out["closed"]), ("closed", True))
        self.assertNotIn("OPS_ERROR", out["codes"])
        self.assertNotIn("FAILURES_INCOMPLETE", out["codes"])
        self.assertEqual(R.failures_incomplete(out["failures"]), [])
        secs = out["failures"]["sections"]
        self.assertGreaterEqual(len(secs), 4)
        for s in secs:
            self.assertEqual((len(s["names"]), s["unreadable"], s["expected"]), (FR.MAX_NAMES, 0, FR.MAX_NAMES))
        self.assertLess(len(st.cs_bytes), CS_SMALL)   # the state holds counts only, however long the names are
        self.assertEqual(len(st.objs), len(TIERS))
        for b in st.objs.values():
            self.assertLessEqual(len(b), CS.FAIL_MAX_BYTES)
        R.validate_out(out)
        R.failures_file(out)

    def test_the_state_of_sixteen_boxes_at_the_cap_seals_in_counts_only(self):
        cs = CS.empty(F.RUN, "2026-12-19")
        full = {a: {"state": "READ", "names": cap_names(), "unreadable": 0} for a in FL.SUITE_ARMS}
        for n in range(16):
            stem = sorted(F.build(kinds=TIERS)[2]["stems"], key=lambda e: e["stem"])[n % 8]["stem"]
            b = CS.box_entry()
            b["end"] = {"end": "done", "code": "DONE", "line": "", "arms": {}, "rc": 0, "failures": FL.counts(full)}
            cs["boxes"][stem] = b   # 8 stems, each at the cap; the bound of 16 boxes is 2 x this
        body = CS.seal(cs, F.KEY)
        self.assertLess(len(body), CS_SMALL)

    def test_the_names_do_not_sit_in_the_state_and_the_old_shape_is_refused(self):
        full = {"wp": {"state": "READ", "names": ["a.ts > S > x"], "unreadable": 0}}
        self.assertTrue(FL.verdict_ok(full) and not FL.counts_ok(full))
        self.assertTrue(FL.counts_ok(FL.counts(full)))
        for bad in ({"wp": {"state": "READ", "named": 401, "unreadable": 0}}, {"wp": {"state": "SCAN_HOLD", "named": 1, "unreadable": 0}}, {"wp": {"state": "READ", "named": 1}}, {}, {"x": {"state": "READ", "named": 0, "unreadable": 0}}):
            self.assertFalse(FL.counts_ok(bad))

    def test_the_object_is_bound_to_its_run_stem_and_key_and_its_cap_holds_three_arms_at_the_cap(self):
        full = {a: {"state": "READ", "names": cap_names(), "unreadable": 0} for a in FL.SUITE_ARMS}
        stem = sorted(F.build(kinds=TIERS)[2]["stems"], key=lambda e: e["stem"])[0]["stem"]
        body = CS.seal_failures(F.RUN, stem, full, F.KEY)
        self.assertLessEqual(len(body), CS.FAIL_MAX_BYTES)
        self.assertEqual(CS.open_failures(body, F.KEY, F.RUN, stem), full)
        other = sorted(F.build(kinds=TIERS)[2]["stems"], key=lambda e: e["stem"])[1]["stem"]
        for args in ((body, F.KEY, F.RUN, other), (body, F.KEY, "run000000000002", stem), (body, b"j" * 32, F.RUN, stem), (body[:-3] + b"00}", F.KEY, F.RUN, stem)):
            with self.assertRaises(Refused):
                CS.open_failures(*args)
        with self.assertRaises(Refused):   # the state domain does not open it and it does not open as a state
            CS.open_signed(body, F.KEY, F.RUN)
        too_big = {"wp": {"state": "READ", "names": ["x" * FR.MAX_NAME] * (FR.MAX_NAMES + 1), "unreadable": 0}}
        with self.assertRaises(Refused):
            CS.seal_failures(F.RUN, stem, too_big, F.KEY)

    def test_one_box_that_cannot_store_its_names_does_not_stop_the_others(self):
        st, ops, rec = F.build(kinds=("p-paid-dosql", "w-kind-a"), mode="round")
        stems = [e["stem"] for e in rec["stems"] if e["state"] == "released"]
        for s in stems:
            ops.status[s] = "done"
            ops.outputs[s] = good(3)
        bad = stems[0]
        st.put_fail.add(bad)
        out = CO.run_collect(st, ops, F.NOW)
        ent = {e["stem"]: e["state"] for e in st.record()["stems"]}
        self.assertEqual(ent[bad], "kept")   # not torn down: its names are not safe, the outputs are not purged by this pass
        self.assertEqual(ent[stems[1]], "torn_down")
        self.assertIn("OPS_ERROR", out["codes"])
        self.assertFalse(out["closed"])
        self.assertNotIn(("r2_purge", bad), ops.td.calls)

    def test_the_names_are_stored_before_the_box_is_purged(self):
        st, ops, rec = F.build(kinds=("p-paid-dosql",), mode="round")
        st.order = ops.td.calls
        s = [e["stem"] for e in rec["stems"] if e["state"] == "released"][0]
        ops.status[s] = "done"
        ops.outputs[s] = good(3)
        CO.run_collect(st, ops, F.NOW)
        calls = ops.td.calls
        self.assertIn(("put_failures", s), calls)
        self.assertIn(("r2_purge", s), calls)
        self.assertLess(calls.index(("put_failures", s)), calls.index(("r2_purge", s)))
        self.assertLess(calls.index(("put_failures", s)), min(i for i, c in enumerate(calls) if c[0] == "vultr_delete"))

    def test_an_object_that_is_lost_or_does_not_match_the_counts_is_FAILURES_INCOMPLETE_never_a_guess(self):
        for how in ("lost", "swapped"):
            st, ops, rec = F.build(kinds=("p-paid-dosql",), mode="round")
            s = [e["stem"] for e in rec["stems"] if e["state"] == "released"][0]
            ops.status[s] = "done"
            ops.outputs[s] = good(3)
            orig = st.get_failures

            def get(run_id, stem, orig=orig, how=how):
                if how == "lost":
                    raise Refused("FAILURES_READ", "fake")
                v = orig(run_id, stem)
                v["wp"]["names"] = v["wp"]["names"][:1]
                return v
            st.get_failures = get
            out = CO.run_collect(st, ops, F.NOW)
            self.assertIn("FAILURES_INCOMPLETE", out["codes"], how)
            self.assertNotEqual(R.failures_incomplete(out["failures"]), [])


class Size(unittest.TestCase):
    """The report cap holds a wc arm that fails as many tests as the names cap (#3218)."""

    def test_the_arithmetic_of_the_cap(self):
        base, per = 389118, 5766   # from the measured stock-wc (417,948 bytes, 5 failing) and kinda-wc (648,579 bytes, 45 failing)
        self.assertEqual(base + 5 * per, 417948)
        self.assertGreater(base + FR.MAX_NAMES * per, 2 * 1024 * 1024)   # the old cap was too small for a wc arm at MAX_NAMES
        self.assertGreater(FL.MAX_REPORT, base + FR.MAX_NAMES * per)
        self.assertGreaterEqual(FL.MAX_REPORT, 4 * 1024 * 1024)

    def test_a_report_of_a_wc_arm_at_the_names_cap_reads_and_stays_cheap(self):
        import time
        pad = "p" * 5200   # about the weight of one failing test of a real wc report (stack, steps, attachments)
        specs = []
        for i in range(FR.MAX_NAMES):
            specs.append({"title": "t%04d" % i, "file": "wp-site.spec.ts", "tests": [{"status": "unexpected", "results": [{"status": "failed", "error": {"message": pad}}]}]})
        base = json.dumps({"stats": {"unexpected": FR.MAX_NAMES}, "suites": [{"title": "wp-site.spec.ts", "file": "wp-site.spec.ts", "specs": [], "suites": [{"title": "Posts", "specs": specs, "suites": []}]}],
                           "pad": "b" * 389118}).encode()
        self.assertGreater(len(base), 2 * 1024 * 1024)
        self.assertLessEqual(len(base), FL.MAX_REPORT)
        t0 = time.monotonic()
        r = FL.read_report(base)
        dt = time.monotonic() - t0
        self.assertEqual((r["state"], len(r["names"]), r["unreadable"]), ("READ", FR.MAX_NAMES, 0))
        self.assertLess(dt, 5.0)   # measured about 0.5 s; the bound is loose on purpose, it only catches a quadratic walk
        self.assertEqual(FL.read_report(b"x" * (FL.MAX_REPORT + 1))["state"], "PARSE")


class PrJob(unittest.TestCase):
    def pr(self, out, files=None):
        api = F.FakeGitApi() if hasattr(F, "FakeGitApi") else __import__("fakes").FakeGitApi()
        if files is None:
            files = dict([R.failures_file(out), R.summary_file(out)]) if "failures" in out else {}   # #4176: the two files go together
        n = R.open_pr(api, out, files)
        return api, n

    def good(self):
        out, _ = closed_round(lambda k: good(2))
        return out

    def test_the_pr_creates_the_failing_test_file_create_only(self):
        out = self.good()
        api, n = self.pr(out)
        self.assertEqual(n, 4242)
        puts = [c for c in api.puts() if "docs/results/failures/" in c[1]]
        self.assertEqual(len(puts), 1)
        self.assertNotIn("sha", puts[0][2])
        self.assertIn("failing-test file", [c for c in api.calls if c[0] == "POST" and c[1].endswith("/pulls")][0][2]["body"])

    def test_a_results_pr_built_with_one_name_dropped_is_refused_before_any_api_call(self):
        out = self.good()
        out = copy.deepcopy(out)
        out["failures"]["sections"][0]["names"].pop()
        api = __import__("fakes").FakeGitApi()
        with self.assertRaises(ValueError) as c:
            R.open_pr(api, out, dict([R.failures_file(out)]))
        self.assertEqual(str(c.exception), "FAILURES_INCOMPLETE")
        self.assertEqual(api.calls, [])

    def test_a_file_that_is_not_the_one_the_names_render_to_is_refused(self):
        out = self.good()
        path, text = R.failures_file(out)
        api = __import__("fakes").FakeGitApi()
        with self.assertRaises(ValueError) as c:
            R.open_pr(api, out, {path: text.replace("fails 0", "fails 9")})
        self.assertEqual(str(c.exception), "FAILURES_BAD")
        self.assertEqual(api.calls, [])

    def test_an_artifact_with_failures_and_no_file_in_the_files_is_refused_before_any_api_call(self):
        out = self.good()
        for files in ({}, {"docs/results.md": "x"}):
            api = __import__("fakes").FakeGitApi()
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out, files)
            self.assertEqual(str(c.exception), "FAILURES_BAD")
            self.assertEqual(api.calls, [])

    def test_the_path_check_refuses_every_other_path(self):
        out = self.good()
        path, text = R.failures_file(out)
        D = "docs/" + "results/failures/"
        other = D + "cq0000" + ".md"
        for bad in ("docs/results/failures/%s.txt" % TAG, D + "../x" + ".md", "docs/results/failures/sub/%s.md" % TAG, other, "docs/" + "x" + ".md",
                    "docs/results/failures/%s.md" % TAG.upper(), "docs/results/failures/%s.md\n" % TAG, "/" + path, " " + path):
            api = __import__("fakes").FakeGitApi()
            with self.assertRaises(ValueError, msg=bad) as c:
                R.open_pr(api, out, {bad: text})
            self.assertEqual(str(c.exception), "PATH_NOT_ALLOWED", bad)
            self.assertEqual(api.calls, [], bad)
        api = __import__("fakes").FakeGitApi()
        with self.assertRaises(ValueError):   # two failing-test files
            R.open_pr(api, out, {path: text, other: text})
        self.assertEqual(api.calls, [])

    def test_an_existing_file_or_a_symlinked_folder_is_refused(self):
        out = self.good()
        for kw, code in ((dict(modes={"docs": "040000", "results": "040000", "latency": "040000"}, files=("docs/results/failures/%s.md" % TAG,)), "FAILURES_EXISTS"),):
            api = __import__("fakes").FakeGitApi(**kw)
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out, dict([R.failures_file(out), R.summary_file(out)]))
            self.assertIn(str(c.exception), ("FAILURES_EXISTS", "FAILURES_TREE"))
            self.assertEqual(api.writes(), [])

    def test_validate_out_refuses_a_failures_object_with_a_bad_name_a_repeat_or_an_extra_key(self):
        out = self.good()
        def bad_name(o):
            o["failures"]["sections"][0]["names"][0] = "a`b"
        def repeat(o):
            o["failures"]["sections"].append(dict(o["failures"]["sections"][0]))
        def extra(o):
            o["failures"]["sections"][0]["x"] = 1
        def key(o):
            o["failures"]["x"] = 1
        def open_round(o):
            o["closed"], o["status"] = False, "open"
        for m in (bad_name, repeat, extra, key):
            o = copy.deepcopy(out)
            m(o)
            with self.assertRaises(ValueError, msg=m.__name__) as c:
                R.validate_out(o)
            self.assertEqual(str(c.exception), "OUT_FAILURES", m.__name__)


class Readme(unittest.TestCase):
    def test_the_readme_block_of_the_new_round_links_the_file_this_pr_creates(self):
        out = closed_round(lambda k: good(2))[0]
        repo = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
        results = R.apply_rows(open(os.path.join(repo, "docs", "results.md")).read(), out["rows"])
        readme = open(os.path.join(repo, "README.md")).read()
        with tempfile.TemporaryDirectory() as d:
            none = R.apply_readme(readme, results, failures_dir=d)
            link = R.apply_readme(readme, results, failures_tag=out["tag"], failures_dir=d)
        self.assertNotIn("[failing tests]", none)
        self.assertIn("[failing tests](docs/results/failures/%s.md)" % out["tag"], link)


class Members(unittest.TestCase):
    def tar(self, members, held=frozenset(), released=None):
        d = tempfile.mkdtemp()
        with tarfile.open(os.path.join(d, "out.tgz"), "w:gz") as t:
            for name, data in members:
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                t.addfile(ti, io.BytesIO(data))
        rel = released if released is not None else {"results/" + n for n, _ in members}
        return IO._read_members(d, "out.tgz", "STOP", rel, held)

    def test_a_released_report_is_read_and_the_row_members_still_are(self):
        got = self.tar([("conditions.txt", b"c"), ("report-wp.json", b"{}")])
        self.assertEqual(sorted(got), ["conditions.txt", "report-wp.json"])

    def test_a_held_or_unreleased_report_is_not_read_and_does_not_hold_the_row(self):
        got = self.tar([("conditions.txt", b"c"), ("report-wp.json", b"{}")], held={"results/report-wp.json"})
        self.assertEqual(sorted(got), ["conditions.txt"])
        got = self.tar([("conditions.txt", b"c"), ("report-wp.json", b"{}")], released={"results/conditions.txt"})
        self.assertEqual(sorted(got), ["conditions.txt"])

    def test_an_oversize_or_repeated_report_is_marked_bad_and_never_read(self):
        got = self.tar([("report-wp.json", b"x" * (FL.MAX_REPORT + 1)), ("conditions.txt", b"c")])
        self.assertEqual(sorted(got), ["conditions.txt", "report-wp.json.bad"])
        got = self.tar([("report-wp.json", b"{}"), ("report-wp.json", b"{}")])
        self.assertEqual(sorted(got), ["report-wp.json.bad"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
