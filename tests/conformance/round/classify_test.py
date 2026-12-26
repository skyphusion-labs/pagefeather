#!/usr/bin/env python3
"""Tests of the end classification and scoring (#2762 item 4, #2763 rows arm cut, early transient death, node v18, v0.5.0 grants 404).
Run: python3 -I tests/conformance/round/classify_test.py"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402


def cond(arms, failures="none"):
    """A conditions.txt as box-job.sh writes it. arms: {arm: (expected, unexpected, skipped, flaky, duration_ms, want)}."""
    out = []
    for a, (e, u, s, f, d, w) in sorted(arms.items()):
        tot = e + u + s + f
        out.append("arm %s tests: %s" % (a, json.dumps({"expected": e, "unexpected": u, "skipped": s, "flaky": f, "duration": d}, separators=(",", ":"))))
        out.append("arm %s total: %d of expected %d for tier approach-a (%s)" % (a, tot, w, "MATCH" if tot == w else "MISMATCH, a README cell reads not measured"))
    out.append("job failures: " + failures)
    return "\n".join(out).encode()


GOOD = {"wp": (19, 3, 0, 0, 640000, 22), "wc": (193, 36, 0, 0, 6000000, 229), "wc-api": (214, 0, 0, 0, 1000000, 214)}
CTX = dict(scan="release", kind="approach-a", arm_secs=1800, arms=["wp", "wc", "wc-api"])


def ctx(files, **kw):
    d = dict(CTX, files={k: (v if isinstance(v, bytes) else v.encode()) for k, v in files.items()})
    d.update(kw)
    return d


class Line(unittest.TestCase):
    def test_a_hostile_line_is_cut_to_printable_ascii_with_no_mention_reference_backtick_or_command(self):
        t = "@everyone fixes #123 `rm -rf` ::add-mask::abc ::error::x \x1b[31mé\n\r\t" + "A" * 400
        s = C.safe_line(t)
        for bad in ("@", "#", "`", "::", "\x1b", "\n", "\r", "é"):
            self.assertNotIn(bad, s)
        self.assertLessEqual(len(s), C.LINE_LEN)
        self.assertTrue(all(0x20 <= ord(c) <= 0x7e for c in s))

    def test_safe_line_is_idempotent_whatever_the_cut_and_the_length(self):   # pagefeather#3256: the cut lands on a space, and the saved state must read back
        for n in (120, 160, 7):
            for k in range(0, 3 * n):
                for t in ("x" * k + " tail words", "x" * k + "  tail", " " * k + "x y z", ("ab " * k)):
                    s = C.safe_line(t, n)
                    self.assertEqual(C.safe_line(s, n), s, (n, k))
                    self.assertFalse(s.endswith(" "), (n, k))

    def test_the_end_of_a_box_whose_last_failed_line_is_cut_on_a_space_passes_the_state_check(self):   # pagefeather#3256
        import cstate as CS
        r = C.classify_end(ctx({"job.log": "finalize start (job rc 22)\njob FAILED: " + "x" * 107 + " tail words past the cut"}, status="FAILED"))
        self.assertEqual(len(r["line"]), len(C.safe_line(r["line"])))
        r.pop("failures")   # the names section is the failures channel (failures_test), not the line
        r.pop("repeats")   # the same for the repeat rows: the state keeps counts only (#4732, verdict_test)
        self.assertIsNone(CS._end_bad(r))

    def test_a_closing_keyword_cannot_make_a_reference_because_the_hash_is_gone(self):
        self.assertNotIn("#", C.safe_line("Closes #2548 resolves #1"))


class CiBoxCopy(unittest.TestCase):
    def test_the_copy_that_ci_box_holds_can_import_classify(self):   # tools/box/tests/cf1209-test.py imports classify.py from a copy that holds only the paths of cibox-paths.txt
        root = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
        with open(os.path.join(root, "tests", "ci", "cibox-paths.txt"), encoding="utf-8") as f:
            entries = [ln for ln in f.read().split("\n") if ln and not ln.startswith("#")]
        with tempfile.TemporaryDirectory() as d:
            for e in entries:
                src, dst = os.path.join(root, e.rstrip("/")), os.path.join(d, e.rstrip("/"))
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                if os.path.isdir(src):
                    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__"), dirs_exist_ok=True)
                else:
                    shutil.copy2(src, dst)
            p = subprocess.run([sys.executable, "-I", "-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import classify; print(classify.expected_total('wp', 'a'))",
                                os.path.join(d, "tests", "conformance", "round")], capture_output=True, text=True)
            self.assertEqual((p.returncode, p.stdout.strip()), (0, str(C.expected_total("wp", "a"))), p.stderr[-600:])


class Conditions(unittest.TestCase):
    def test_only_integers_and_listed_words_are_taken_from_the_box(self):
        txt = cond(GOOD) + b"\narm wp tests: {\"expected\":\"@evil\",\"unexpected\":1,\"skipped\":0,\"flaky\":0}\narm wc tests: not json\njob failures: none\n"
        p = C.parse_conditions(txt)
        self.assertEqual(p["arms"]["wp"]["expected"], 19)   # the hostile second line did not replace it (regex finditer keeps the last valid dict: it was invalid)
        self.assertTrue(p["arms"]["wc-api"]["match"])
        self.assertEqual(p["arms"]["wp"]["unexpected"], 3)

    def test_a_non_integer_stat_drops_the_arm(self):
        t = b'arm wp tests: {"expected":"1","unexpected":0,"skipped":0,"flaky":0,"duration":5}\n'
        self.assertEqual(C.parse_conditions(t)["arms"], {})


class ArmCut(unittest.TestCase):
    CAP = 1800
    CUT = "arm wp: test total 12 is not the expected 22 for tier approach-a: not measured"

    LOG = "arm wp_run_exit:124 end\njob FAILED: arm wp: test total 12 is not the expected 22 for tier approach-a: not measured;\nfinalize start (job rc 22)\n"
    C1 = {"wp": (10, 2, 0, 0, 1800 * 1000, 22), "wc": (229, 0, 0, 0, 100000, 229), "wc-api": (214, 0, 0, 0, 90000, 214)}

    def cut(self, log=None, arms=None, fail=None):
        c = C.parse_conditions(cond(arms or self.C1, fail or self.CUT))
        return C.arm_cut_only(c, self.CAP, self.LOG if log is None else log)

    def test_a_suite_arm_stopped_by_the_time_cap_is_an_arm_cut(self):
        self.assertTrue(self.cut())

    def test_no_run_exit_124_evidence_is_not_a_cut(self):   # fail closed
        self.assertFalse(self.cut(log=self.LOG.replace("arm wp_run_exit:124 end\n", "")))
        self.assertFalse(self.cut(log=""))

    def test_a_seed_or_prepare_failure_is_not_a_cut(self):
        for x in ("arm wc_seed_exit:1\n", "arm wp_prepare_exit:2\n"):
            self.assertFalse(self.cut(log=x + self.LOG))

    def test_a_teardown_not_proven_is_not_a_cut(self):
        for x in ("SITE s STILL UP\n", "box stack KEPT\n", "LEFT BEHIND\n", "NOT removed\n", "not shown gone\n"):
            self.assertFalse(self.cut(log=x + self.LOG), x)

    def test_a_cut_arm_that_ran_zero_tests_is_not_a_cut(self):
        self.assertFalse(self.cut(arms=dict(self.C1, wp=(0, 0, 0, 0, 1800 * 1000, 22))))

    def test_a_cut_with_no_report_is_not_a_cut_but_a_cut_with_a_partial_report_is(self):   # #3317: cqm3n5 lost the report in the pw pipe
        none = "arm wp run exit 124;arm wp summarize exit 1;arm wp: no report"
        self.assertFalse(C.arm_cut_only(C.parse_conditions(b"job failures: " + none.encode() + b"\n"), self.CAP, self.LOG))
        self.assertTrue(self.cut())   # the same cut, with the partial report counted (10 + 2 of 22): ARM_CUT

    def test_zero_or_two_job_FAILED_lines_is_not_a_cut(self):
        self.assertFalse(self.cut(log="arm wp_run_exit:124 end\n"))
        self.assertFalse(self.cut(log=self.LOG + "job FAILED: again\n"))

    def test_a_job_failure_item_that_is_not_a_cut_item_is_not_a_cut(self):
        self.assertFalse(self.cut(fail=self.CUT + ";arm wp seed failed"))
        self.assertTrue(self.cut(fail=self.CUT + ";arm wp summarize exit 1"))

    def test_a_short_arm_that_missed_its_total_is_not_a_cut(self):   # it ended by itself: a defect
        self.assertFalse(self.cut(arms={"wp": (10, 2, 0, 0, 60000, 22)}))

    def test_another_job_failure_alongside_a_cut_is_not_arm_cut_only(self):
        self.assertFalse(self.cut(fail=self.CUT + ";arm wc: seed failed"))

    def test_no_missed_total_or_no_report_is_not_a_cut(self):
        self.assertFalse(C.arm_cut_only(C.parse_conditions(cond(GOOD)), self.CAP, self.LOG))
        self.assertFalse(C.arm_cut_only(C.parse_conditions(b"job failures: none\n"), self.CAP, self.LOG))

    def test_a_job_failure_sentence_that_names_a_different_arm_is_not_a_cut(self):
        self.assertFalse(self.cut(arms={"wp": (10, 2, 0, 0, 1800 * 1000, 22)}, fail="arm wc: test total 12 is not the expected 229 for tier approach-a: not measured"))


class End(unittest.TestCase):
    def test_a_clean_run_is_done_with_integer_scores(self):
        g = {"wp": (22, 0, 0, 0, 640000, 22), "wc": (229, 0, 0, 0, 6000000, 229), "wc-api": (214, 0, 0, 0, 1000000, 214)}
        r = C.classify_end(ctx({"conditions.txt": cond(g), "job.log": "finalize start (job rc 0)\n"}, status="done"))
        self.assertEqual((r["end"], r["code"], r["rc"]), ("done", "DONE", 0))
        self.assertEqual(r["arms"]["wp"]["total"], 22)

    def test_an_arm_cut_is_classified_arm_cut(self):
        cut = {"wp": (10, 2, 0, 0, 1800 * 1000, 22), "wc": (229, 0, 0, 0, 100000, 229), "wc-api": (214, 0, 0, 0, 90000, 214)}
        r = C.classify_end(ctx({"conditions.txt": cond(cut, ArmCut.CUT), "job.log": ArmCut.LOG}, status="FAILED"))
        self.assertEqual((r["end"], r["code"]), ("arm_cut", "ARM_CUT"))

    def test_an_early_death_with_a_transient_exit_code_and_no_report_is_transient(self):
        for rc, code in ((10, "APT_LOCK"), (13, "CLONE"), (24, "AZURE_HOST_WAIT")):
            r = C.classify_end(ctx({"STOP.txt": "STOPPED: no scan.py; job exit code %d; last log lines: apt failed" % rc, "job.log": ""}, status="FAILED"))
            self.assertEqual((r["end"], r["code"]), ("transient", code))

    def test_the_same_exit_code_after_an_arm_ran_is_a_defect(self):   # not early: something was measured
        r = C.classify_end(ctx({"conditions.txt": cond(GOOD, "arm wc: x"), "job.log": "finalize start (job rc 13)\n"}, status="FAILED"))
        self.assertEqual(r["end"], "defect")

    def test_v0_5_0_grants_404_is_transient_when_nothing_was_measured(self):
        r = C.classify_end(ctx({"STOP.txt": "STOPPED: grants guard answered 404 for the token", "job.log": ""}, status="FAILED"))
        self.assertEqual((r["end"], r["code"]), ("transient", "GRANTS_404"))

    def test_node_v18_on_the_box_is_a_defect_not_a_transient(self):   # #2755 fixed it; a recurrence is a defect
        r = C.classify_end(ctx({"STOP.txt": "STOPPED: node FAILED: node --version reads [v18.19.1], not v24.x; job exit code 11", "job.log": ""}, status="FAILED"))
        self.assertEqual((r["end"], r["code"]), ("defect", "NODE_V18"))
        r = C.classify_end(ctx({"STOP.txt": "STOPPED: job exit code 11", "job.log": ""}, status="FAILED"))
        self.assertEqual((r["end"], r["code"]), ("defect", "NODE_INSTALL"))

    def test_a_refused_preflight_and_a_site_still_up_are_defects(self):
        for rc, code in ((19, "PREFLIGHT_REFUSED"), (21, "SITE_STILL_UP")):
            r = C.classify_end(ctx({"STOP.txt": "STOPPED: job exit code %d" % rc, "job.log": ""}, status="FAILED"))
            self.assertEqual((r["end"], r["code"]), ("defect", code))

    def test_a_store_site_failure_is_its_own_code_and_the_wp_row_stands_on_its_own_report(self):   # pagefeather#3512: box-job.sh exit 26, the store arms failed, every suite arm matched
        r = C.classify_end(ctx({"conditions.txt": cond(GOOD, "none"), "job.log": "finalize start (job rc 26)\njob STORE FAILED (wp and wc rows stand): arm serial exit 1;\n"}, status="FAILED"))
        self.assertEqual((r["end"], r["code"], r["rc"]), ("defect", "STORE_FAILED", 26))
        self.assertTrue(r["arms"]["wp"]["match"] is True and r["arms"]["wc"]["match"] is True)   # the suite rows are read as the box measured them
        r = C.classify_end(ctx({"conditions.txt": cond(GOOD, "none"), "job.log": "finalize start (job rc 22)\njob FAILED: arm cache exit 1;\n"}, status="FAILED"))
        self.assertEqual(r["code"], "JOB_FAILED")   # 22 stays what it was: a suite or job failure

    def test_a_scan_hit_is_a_defect_that_reads_nothing_from_the_box(self):
        r = C.classify_end(ctx({"conditions.txt": cond(GOOD), "STOP.txt": "SECRET sk-live-abcdef"}, scan="hold", status="done"))
        self.assertEqual((r["end"], r["code"], r["line"], r["arms"]), ("defect", "SCAN_HIT", "", {}))

    def test_a_deadline_reads_nothing_from_the_box(self):   # MUST 27
        r = C.classify_end({"deadline": True, "files": {"STOP.txt": b"SECRET"}, "scan": "hold"})
        self.assertEqual((r["end"], r["code"], r["line"], r["arms"]), ("deadline", "DEADLINE", "", {}))

    def test_done_needs_every_requested_suite_arm_to_match(self):
        short = {"wp": (22, 0, 0, 0, 1, 22), "wc": (200, 0, 0, 0, 1, 229), "wc-api": (214, 0, 0, 0, 1, 214)}
        r = C.classify_end(ctx({"conditions.txt": cond(short), "job.log": "finalize start (job rc 0)\n"}, status="done"))
        self.assertNotEqual(r["end"], "done")

    def test_the_line_of_a_defect_is_clean(self):
        r = C.classify_end(ctx({"STOP.txt": "STOPPED: @team #1 `x` ::error::boom job exit code 22", "job.log": ""}, status="FAILED"))
        for bad in ("@", "#", "`", "::"):
            self.assertNotIn(bad, r["line"])


class SummarizeStop(unittest.TestCase):
    """#3319: a setup failure of `runner.py summarize` (exit 3) is diagnosable after teardown purges summarize-<arm>.log: its first fixed-form STOP line is kept in the end line."""
    FILES = {"STOP.txt": "STOPPED: arm wp summarize exit 3; job exit code 22", "job.log": "finalize start (job rc 22)\njob FAILED: arm wp summarize exit 3",
             "summarize-wp.log": "noise first\nSTOP: the report has 1 top-level error(s), so the run did not reach its tests: @x `login` #1 failed\nSTOP: a second line\n"}

    def test_the_first_stop_line_of_the_summarize_log_is_the_line_of_the_end(self):   # red without summarize_stop in _classify_suite
        r = C.classify_end(ctx(self.FILES, status="FAILED"))
        self.assertTrue(r["line"].startswith("wp summarize STOP: the report has 1 top-level error(s)"), r["line"])
        self.assertNotIn("second line", r["line"])

    def test_the_stop_line_is_clean_short_and_passes_the_state_check(self):
        import cstate as CS
        r = C.classify_end(ctx(dict(self.FILES, **{"summarize-wp.log": "STOP: " + "x @ # ` :: y" * 40}), status="FAILED"))
        for bad in ("@", "#", "`", "::"):
            self.assertNotIn(bad, r["line"])
        self.assertLessEqual(len(r["line"]), C.LINE_LEN)
        self.assertEqual(CS._end_bad({k: r[k] for k in ("end", "code", "line", "arms", "rc")}), None)

    def test_the_summarize_line_is_used_only_when_the_stop_names_a_summarize_exit(self):   # #3347, red before: the line won for every cause
        files = dict(self.FILES, **{"STOP.txt": "STOPPED: job exit code 22", "job.log": "finalize start (job rc 22)\nnode v18.1 is too old\n"})
        r = C.classify_end(ctx(files, status="FAILED"))
        self.assertEqual(r["code"], "NODE_V18")
        self.assertFalse(r["line"].startswith("wp summarize STOP"), r["line"])
        r = C.classify_end(ctx(dict(files, **{"STOP.txt": "STOPPED: arm wc summarize exit 3; job exit code 22"}), status="FAILED"))
        self.assertFalse(r["line"].startswith("wp summarize STOP"), r["line"])   # the wc arm names the cause, the wp log is not it

    def test_a_summarize_log_with_no_stop_line_leaves_the_old_line(self):
        r = C.classify_end(ctx(dict(self.FILES, **{"summarize-wp.log": "summarize: 12 tests: expected 12\n"}), status="FAILED"))
        self.assertTrue(r["line"].startswith("STOPPED: arm wp summarize exit 3"), r["line"])


class ExpectedTotal(unittest.TestCase):
    """#3025: the wp total moved from 22 to 118 when the suite pin moved to WordPress 7.2 (#2498). box-job.sh and classify.py say it twice."""

    def box_job_total(self, arm, kind):
        import re
        import subprocess
        here = os.path.dirname(os.path.abspath(__file__))
        src = open(os.path.join(here, "..", "box-job.sh")).read()
        m = re.search(r"^expected_total\(\) \{.*\n(?P<body>  case .*)\n\}$", src, re.M)
        self.assertIsNotNone(m, "box-job.sh expected_total was not found")
        out = subprocess.run(["bash", "-c", "expected_total() {\n%s\n}\nexpected_total \"$1\" \"$2\"" % m.group("body"), "x", arm, kind],
                             capture_output=True, text=True, check=True)
        return int(out.stdout.strip())

    def test_wp_is_118_at_the_wordpress_7_2_suite_pin(self):
        self.assertEqual(C.expected_total("wp", "a"), 118)
        self.assertEqual(self.box_job_total("wp", "a"), 118)

    def test_the_job_and_the_classifier_agree_on_every_arm_and_kind(self):
        for arm in ("wp", "wc", "wc-api"):
            for kind in ("a", "approach-a", "b-dosql", "paid-dosql"):
                self.assertEqual(C.expected_total(arm, kind), self.box_job_total(arm, kind), (arm, kind))


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("CLASSIFY TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 24 else 1)
