#!/usr/bin/env python3
"""Tests of the rows, the PR artifact and the results PR (#2762 item 8; ernst TM-CA1216 MUST 23, 24, 25d).
Run: python3 -I tests/conformance/round/results_test.py"""
import hashlib
import base64
import copy
import json
import os
import re
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import results as R  # noqa: E402
import rfakes as F  # noqa: E402

END_DONE = {"end": "done", "code": "DONE", "line": "", "rc": 0, "arms": {a: {"expected": e, "unexpected": u, "skipped": 0, "flaky": 0, "total": e + u, "want": e + u, "match": True}
                                                                            for a, (e, u) in {"wp": (19, 3), "wc": (193, 36), "wc-api": (214, 0)}.items()}}
INFO = {"tag": "cq7k2m", "sha": "a" * 40, "mode": "round", "date": "2026-12-17",
        "boxes": {"cq7k2mp-b01": {"job": "p-approach-a", "site_kind": "approach-a", "arms": ["serial", "wp", "wc", "wc-api"], "arm_secs": 14400, "end": END_DONE, "rerun": False}}}


def out_of(rows, issues=(), closed=True):
    out = {"status": "closed", "tag": "cq7k2m", "codes": [], "rows": list(rows), "issues": list(issues), "closed": closed}
    if closed:
        out["verdict"] = F.PASS_VERDICT
    return out


class Rows(unittest.TestCase):
    def test_rows_use_the_epic_tag_and_the_readme_reads_them(self):
        rows, issues = R.build_rows(INFO)
        self.assertEqual(issues, [])
        self.assertEqual(len(rows), 3)
        self.assertTrue(rows[0].startswith("| #2548 approach A wp | Paid (approach A, Hyperdrive, Azure eastus2) | 2026-12-17 | n/a | Main `aaaaaaaa`, box `cq7k2mp-b01`"))
        self.assertIn("**19 expected, 3 unexpected of 22**, skipped 0.", rows[0])
        R.validate_out(out_of(rows))
        # the generator of the README accepts them (the one reader that must never exit 2)
        import subprocess
        text = "\n".join(["| Id | Plan | Date (UTC) | Wrangler | Command | Result |", "| --- | --- | --- | --- | --- | --- |"] + rows) + "\n"
        rd = "<!-- conformance:begin run=#2548 -->\nx\n<!-- conformance:end -->\n"
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "r.md"), "w").write(rd)
            open(os.path.join(d, "res.md"), "w").write(text)
            p = subprocess.run([sys.executable, "-I", os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "tests", "ci", "readme_conformance.py"), os.path.join(d, "r.md"), os.path.join(d, "res.md")],
                               capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn("19 of 22", open(os.path.join(d, "r.md")).read())

    def test_a_b_dosql_row_with_only_the_wp_arm_writes_one_wp_row_and_no_fail_cell(self):   # pagefeather#2990: b-dosql is WordPress only (#1572); no wc row, no NOT RUN, no fail
        import subprocess
        import tempfile
        i = copy.deepcopy(INFO)
        wp_only = dict(END_DONE, arms={"wp": END_DONE["arms"]["wp"]})
        i["boxes"] = {"cq7k2mw-b02": {"job": "w-b-dosql", "site_kind": "b-dosql", "arms": ["wp"], "arm_secs": 14400, "end": wp_only, "rerun": False}}
        rows, issues = R.build_rows(i)
        self.assertEqual(issues, [])
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0].startswith("| #2548 WfP b-dosql wp |"))
        self.assertIn("ARMS wp |", rows[0])
        self.assertNotIn("NOT RUN", rows[0])
        R.validate_out(out_of(rows))
        text = "\n".join(["| Id | Plan | Date (UTC) | Wrangler | Command | Result |", "| --- | --- | --- | --- | --- | --- |"] + rows) + "\n"
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "r.md"), "w").write("<!-- conformance:begin run=#2548 -->\nx\n<!-- conformance:end -->\n")
            open(os.path.join(d, "res.md"), "w").write(text)
            p = subprocess.run([sys.executable, "-I", os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "tests", "ci", "readme_conformance.py"), os.path.join(d, "r.md"), os.path.join(d, "res.md")],
                               capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)

    def test_a_canary_row_never_starts_with_the_epic_tag(self):
        i = copy.deepcopy(INFO)
        i["mode"] = "canary"
        rows, _ = R.build_rows(i)
        self.assertTrue(all(r.startswith("| ca1216-cq7k2m ") for r in rows))

    def test_a_non_suite_kind_gets_an_arms_row_the_readme_does_not_read(self):
        i = copy.deepcopy(INFO)
        i["boxes"] = {"cq7k2mp-b03": {"job": "p-upgrade-a", "site_kind": "approach-a", "arms": ["upgrade"], "arm_secs": 0, "end": {"end": "done", "code": "DONE", "line": "", "rc": 0, "arms": {}}, "rerun": False}}
        rows, _ = R.build_rows(i)
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0].startswith("| #2548-arms approach A upgrade upgrade |"))
        R.validate_out(out_of(rows))

    def test_a_kind_with_no_suite_arm_gets_the_done_row_only_for_a_done_end_with_exit_zero(self):   # ernst #2778 finding 6
        for end in ({"end": "arm_cut", "code": "ARM_CUT", "line": "", "rc": 22, "arms": {}}, {"end": "done", "code": "DONE", "line": "", "rc": None, "arms": {}},
                    {"end": "defect", "code": "JOB_FAILED", "line": "", "rc": 22, "arms": {}}):
            i = copy.deepcopy(INFO)
            i["boxes"] = {"cq7k2mp-b03": {"job": "p-upgrade-a", "site_kind": "approach-a", "arms": ["upgrade"], "arm_secs": 0, "end": end, "rerun": False}}
            rows, issues = R.build_rows(i)
            self.assertEqual((len(rows), len(issues)), (1, 1), end)
            self.assertNotIn("exited 0", rows[0])
            self.assertTrue(rows[0].startswith("| #2548-arms approach A upgrade upgrade |") and "**STOP, box failed: %s.**" % ("NO_CLEAN_EXIT" if end["end"] == "done" else end["code"]) in rows[0], rows[0])   # #4079
            R.validate_out(out_of(rows, issues))

    def test_a_defect_makes_an_issue_with_the_cause_and_one_failed_row_per_suite(self):
        i = copy.deepcopy(INFO)
        i["boxes"]["cq7k2mp-b01"]["end"] = {"end": "defect", "code": "JOB_FAILED", "line": "arm wc seed failed", "rc": 22, "arms": {}}
        rows, issues = R.build_rows(i)
        self.assertEqual([r.split(" | ")[0] for r in rows], ["| #2548 approach A " + a for a in ("wp", "wc", "wc-api")])
        self.assertTrue(all(r.endswith("| **STOP, box failed: JOB_FAILED.** |") for r in rows))
        self.assertNotIn("seed failed", "".join(rows))   # the box's own line stays in the issue
        self.assertEqual([x["code"] for x in issues], ["JOB_FAILED"])
        self.assertIn("```\narm wc seed failed\n```", issues[0]["body"])
        R.validate_out(out_of(rows, issues))

    def test_a_scan_hit_issue_lists_each_family_and_count_and_no_value(self):   # pagefeather#3168
        i = copy.deepcopy(INFO)
        b = i["boxes"]["cq7k2mp-b01"]
        b["end"] = {"end": "defect", "code": "SCAN_HIT", "line": "", "rc": None, "arms": {}}
        b["scan"] = {"hits": 3, "patterns": {"password-assign": 1, "mysql-url-login": 2, "SECRET-VALUE-XYZ": 1}}   # the last key is a planted value-shaped name: never echoed
        rows, issues = R.build_rows(i)
        body = issues[0]["body"]
        self.assertTrue(rows and all(r.endswith("| **STOP, box failed: SCAN_HIT.** |") for r in rows))
        self.assertIn("mysql-url-login 2", body)
        self.assertIn("password-assign 1", body)
        self.assertIn("OTHER 1", body)
        self.assertNotIn("SECRET-VALUE-XYZ", body)
        self.assertIn("never held", body)   # the issue says the outputs are not kept, as the runbook does
        R.validate_out(out_of([], issues))

    def test_a_defect_issue_lists_the_measured_arm_totals_and_the_safe_line(self):   # pagefeather#3168
        i = copy.deepcopy(INFO)
        b = i["boxes"]["cq7k2mp-b01"]
        arms = {"wp": {"expected": 80, "unexpected": 0, "skipped": 0, "total": 80, "want": 118, "match": False},
                "wc": {"expected": 217, "unexpected": 12, "skipped": 0, "total": 229, "want": 229, "match": True}}
        b["end"] = {"end": "defect", "code": "JOB_FAILED", "line": "job FAILED: arm serial exit 1", "rc": 22, "arms": arms}
        rows, issues = R.build_rows(i)
        body = issues[0]["body"]
        self.assertIn("wp 80 of 118 (expected 80, unexpected 0, skipped 0)", body)
        self.assertIn("wc 229 of 229 (expected 217, unexpected 12, skipped 0)", body)
        self.assertIn("```\njob FAILED: arm serial exit 1\n```", body)
        self.assertNotIn("Scan families", body)   # no scan entry: nothing about families
        self.assertTrue(rows[0].endswith("| **STOP, box failed: JOB_FAILED; 80 expected, 0 unexpected of 80 seen.** |"), rows[0])   # #4079: the counts are named, the cell is not a result
        self.assertTrue(rows[2].endswith("| **STOP, box failed: JOB_FAILED.** |"), rows[2])
        R.validate_out(out_of(rows, issues))

    def test_an_arm_name_or_count_that_is_not_plain_is_not_echoed(self):   # pagefeather#3168
        i = copy.deepcopy(INFO)
        i["boxes"]["cq7k2mp-b01"]["end"] = {"end": "defect", "code": "JOB_FAILED", "line": "", "rc": 22,
                                           "arms": {"wp SECRET-VALUE-XYZ": {"total": 1}, "wc": {"total": "SECRET-VALUE-XYZ", "want": True}}}
        rows, issues = R.build_rows(i)
        self.assertNotIn("SECRET-VALUE-XYZ", issues[0]["body"] + "".join(rows))
        R.validate_out(out_of(rows, issues))
        i["boxes"]["cq7k2mp-b01"]["end"]["code"] = "x** | SECRET-VALUE-XYZ"
        rows, _ = R.build_rows(i)
        self.assertIn("**STOP, box failed: UNCLASSIFIED.**", rows[0])


class ReleaseLabel(unittest.TestCase):   # #4218
    TAGS = [{"name": "v0.7.2", "commit": {"sha": "a" * 40}}, {"name": "v0.8.0-rc.1", "commit": {"sha": "b" * 40}}, {"name": "v0.10.0", "commit": {"sha": "c" * 40}},
            {"name": "v0.9.0", "commit": {"sha": "c" * 40}}, {"name": "v1.0.0 x|", "commit": {"sha": "d" * 40}}]

    def label(self, sha8, tags=None, code=200, was="Main"):
        rows, _ = R.build_rows(dict(INFO, sha=sha8 * 5))
        rows = [r.replace("| Main `", "| %s `" % was) for r in rows]
        got = R.release_label(lambda m, p, b=None: (code, self.TAGS if tags is None else tags), rows)
        R.validate_out(out_of(got))
        self.assertEqual([r.split("`", 2)[2] for r in got], [r.split("`", 2)[2] for r in rows])   # nothing after the sha changes
        return got[0].split(" | ")[4].split(",")[0]

    def test_a_release_commit_is_named_and_a_main_commit_stays_main(self):
        self.assertEqual(self.label("a" * 8), "Release v0.7.2 `aaaaaaaa`")
        self.assertEqual(self.label("e" * 8), "Main `eeeeeeee`")

    def test_a_candidate_or_odd_tag_is_not_a_release_and_the_highest_of_two_names_wins(self):
        self.assertEqual(self.label("b" * 8), "Main `bbbbbbbb`")
        self.assertEqual(self.label("d" * 8), "Main `dddddddd`")
        self.assertEqual(self.label("c" * 8), "Release v0.10.0 `cccccccc`")

    def test_a_name_in_the_artifact_is_never_believed(self):
        self.assertEqual(self.label("e" * 8, was="Release v9.9.9"), "Main `eeeeeeee`")
        self.assertEqual(self.label("a" * 8, was="Release v9.9.9"), "Release v0.7.2 `aaaaaaaa`")

    def test_an_unreadable_list_refuses(self):
        for tags, code in ((None, 500), ({}, 200), ([{"name": "v1.0.0"}], 200), ([{"name": "v1.0.0", "commit": {"sha": "a"}}], 200)):
            with self.assertRaises(ValueError) as e:
                self.label("a" * 8, tags, code)
            self.assertEqual(str(e.exception), "API_TAGS")

    def test_the_second_page_is_read(self):
        full = [{"name": "x%d" % n, "commit": {"sha": "f" * 40}} for n in range(100)]
        rows, _ = R.build_rows(INFO)
        got = R.release_label(lambda m, p, b=None: (200, self.TAGS if p.endswith("&page=2") else full), rows)
        self.assertIn("Release v0.7.2 `aaaaaaaa`", got[0])

    def test_an_odd_release_name_is_refused_as_data(self):
        rows, _ = R.build_rows(INFO)
        for bad in ("Release v0.7.2-rc.1", "Release 0.7.2", "Release v0.7", "Release v0.7.2 @team", "Release", "Release v00.1.2"):
            with self.assertRaises(ValueError, msg=bad):
                R.validate_out(out_of([rows[0].replace("Main `", bad + " `")]))


class Artifact(unittest.TestCase):
    def test_a_hostile_row_or_issue_is_refused_as_data(self):   # MUST 24
        rows, _ = R.build_rows(INFO)
        good = out_of(rows)
        R.validate_out(good)
        bad_rows = [rows[0].replace("**19 expected", "**19 expected @team"), rows[0] + " extra", rows[0].replace("Main `aaaaaaaa`", "Main `aaaaaaaa` Closes #1"),
                    rows[0].replace("| n/a |", "| n/a | x |"), rows[0].replace("2026-12-17", "2026-12-17\n| x"), "| #2548 x | y |", rows[0].replace("wp |", "wp ::add-mask::x |", 1)]
        for r in bad_rows:
            with self.assertRaises(ValueError, msg=r[:60]):
                R.validate_out(out_of([r]))
        for t in ("see #1234", "@someone", "::error::x", "```x"):
            with self.assertRaises(ValueError, msg=t):
                R.validate_out(out_of([], [{"title": "t", "code": "X", "body": t}]))
        with self.assertRaises(ValueError):
            R.validate_out(dict(good, extra=1))
        with self.assertRaises(ValueError):
            R.validate_out(dict(good, rows=rows * 30))

    def test_an_issue_body_holds_one_code_block_at_most(self):
        with self.assertRaises(ValueError):
            R.validate_out(out_of([], [{"title": "t", "code": "X", "body": "```\na\n```\n```\nb\n```"}]))


class Files(unittest.TestCase):
    def test_apply_rows_puts_an_older_round_above_the_rows_of_a_newer_one(self):
        t = "| Id |\n| --- |\n| a box `cqaaaap-b01` |\n| b box `cqbbbbw-b02` |\n| c box `cqbbbbp-b01` |\n\n[x]: y"
        out = R.apply_rows(t, ["| late |"], newer=["cqbbbb"]).split("\n")
        self.assertEqual(out.index("| late |"), 3)
        self.assertEqual(R.apply_rows(t, ["| late |"], newer=["cqzzzz"]).split("\n").index("| late |"), 5)

    def test_apply_rows_appends_after_the_table_before_the_links(self):
        t = "# Results\n\n| Id | a |\n| --- | --- |\n| x | y |\n\n[link](a)\n"
        out = R.apply_rows(t, ["| new | row |"])
        self.assertEqual(out.split("\n")[5:7], ["| new | row |", ""])
        self.assertTrue(out.endswith("[link](a)\n"))
        with self.assertRaises(ValueError):
            R.apply_rows("no table", ["| r |"])


class FakeApi:
    def __init__(self, fail_at=None):
        self.calls, self.fail_at = [], fail_at
        self.search = (200, {"items": []})
        self.base = {}   # path: bytes of the file at the head of main; the file of the checkout when not set (#4893)

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if method == "GET" and "/git/ref/" in path:
            return 200, {"object": {"sha": "b" * 40}}
        if method == "GET" and "/tags?" in path:
            return 200, []   # no release tag: every build is a main build
        if method == "GET" and "/pulls?" in path:
            return 200, []   # no results PR of this round yet (#4760)
        if method == "POST" and path.endswith("/git/refs"):
            return 201, {}
        if method == "GET" and "/git/trees/" in path:
            return 200, {"tree": [], "truncated": False}   # no `docs` tree yet: the latency run file may be created
        if method == "GET" and ("/contents/docs/results/latency/" in path or "/contents/docs/results/failures/" in path or "/contents/docs/results/failure-summaries/" in path or "/contents/docs/results/where/" in path) and "ref=" in path and "conformance-results" not in path:
            return 404, {}   # create only (TM-LT1218 MUST 15): the file is absent at the head of the base
        if method == "GET" and path.endswith("?ref=" + "b" * 40):
            p = path.split("/contents/", 1)[1].split("?")[0]
            data = self.base.get(p)
            if data is None:
                with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", p), "rb") as f:
                    data = f.read()
            return 200, {"sha": hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()}
        if method == "GET" and "/contents/" in path:
            return 200, {"sha": "c" * 40}
        if method == "PUT":
            return 200, {}
        if method == "POST" and path.endswith("/pulls"):
            return 201, {"number": 4242}
        if method == "GET" and path.startswith("/search/issues"):
            return self.search
        if method == "POST" and path.endswith("/issues"):
            return 201, {"number": 77, "assignees": [{"login": a} for a in (body or {}).get("assignees", [])]}
        return 404, {}


class Dedup(unittest.TestCase):   # ernst #2778 finding 5
    ISSUE = {"title": "conformance round cq7k2m: x ended in JOB_FAILED", "code": "JOB_FAILED", "body": "b"}

    def test_an_issue_that_the_app_did_not_open_does_not_stop_the_issue(self):
        for user in ({"login": "someone", "type": "User"}, {"login": "pf-conformance-results[bot]", "type": "User"}, None):
            api = FakeApi()
            api.search = (200, {"items": [{"title": self.ISSUE["title"], "number": 5, "state": "open", "user": user}]})
            self.assertEqual(R.open_issue(api, self.ISSUE), 77)
        api.search = (200, {"items": [{"title": self.ISSUE["title"], "number": 5, "state": "open", "user": {"login": "pf-conformance-results[bot]", "type": "Bot"}}]})
        self.assertEqual(R.open_issue(api, self.ISSUE), 5)

    def test_an_open_issue_with_the_same_title_is_not_opened_again(self):
        api = FakeApi()
        api.search = (200, {"items": [{"title": self.ISSUE["title"], "number": 9, "state": "open", "user": {"login": "pf-conformance-results[bot]", "type": "Bot"}}]})
        self.assertEqual(R.open_issue(api, self.ISSUE), 9)
        self.assertEqual([c for c in api.calls if c[0] == "POST"], [])

    def test_another_title_or_none_open_posts_once(self):
        api = FakeApi()
        api.search = (200, {"items": [{"title": "something else", "number": 9, "state": "open"}]})
        self.assertEqual(R.open_issue(api, self.ISSUE), 77)
        self.assertEqual(len([c for c in api.calls if c[0] == "POST"]), 1)

    def test_an_unreadable_search_refuses_and_posts_nothing(self):
        api = FakeApi()
        api.search = (500, {})
        with self.assertRaises(ValueError):
            R.open_issue(api, self.ISSUE)
        self.assertEqual([c for c in api.calls if c[0] == "POST"], [])


class Pr(unittest.TestCase):
    def test_the_pr_changes_only_the_two_files_through_the_contents_api_and_never_merges(self):
        rows, _ = R.build_rows(INFO)
        api = FakeApi()
        n = R.open_pr(api, out_of(rows), {"docs/results.md": "R", "README.md": "M"})
        self.assertEqual(n, 4242)
        puts = [c for c in api.calls if c[0] == "PUT"]
        self.assertEqual(sorted(c[1].split("/contents/")[1] for c in puts), ["README.md", "docs/results.md"])
        self.assertEqual(base64.b64decode(puts[1][2]["content"]).decode(), "R")
        self.assertTrue(all(c[2]["branch"] == "conformance-results/cq7k2m" for c in puts))
        paths = " ".join(c[1] for c in api.calls)
        for word in ("merge", "reviews", "auto_merge", "approve", "graphql", "workflows"):
            self.assertNotIn(word, paths)
        body = [c for c in api.calls if c[1].endswith("/pulls")][0][2]["body"]
        self.assertNotRegex(body, r"(?i)\b(close[sd]?|fix(es|ed)?|resolve[sd]?)\b")
        self.assertIn("Part of #2548", body)

    def test_any_other_path_is_refused_before_one_api_call(self):   # MUST 24
        rows, _ = R.build_rows(INFO)
        for p in (".github/workflows/ci.yml", "docs/runbooks/conformance.md", "../README.md", "README.md/x", "tests/conformance/round/kinds.py"):
            api = FakeApi()
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out_of(rows), {"docs/results.md": "R", p: "x"})
            self.assertEqual((str(c.exception), api.calls), ("PATH_NOT_ALLOWED", []))

    def test_an_invalid_artifact_opens_nothing(self):
        api = FakeApi()
        with self.assertRaises(ValueError):
            R.open_pr(api, out_of(["| #2548 forged | row |"]), {"docs/results.md": "R"})
        self.assertEqual([c for c in api.calls if c[0] in ("POST", "PUT")], [])

    def test_a_failing_commit_stops_before_the_pr(self):
        rows, _ = R.build_rows(INFO)
        api = FakeApi()
        orig = api.__call__
        def broken(method, path, body=None):
            return (500, {}) if method == "PUT" else orig(method, path, body)
        with self.assertRaises(ValueError):
            R.open_pr(broken, out_of(rows), {"docs/results.md": "R"})
        self.assertFalse(any(c[1].endswith("/pulls") for c in api.calls))

CANARY = [
    "| ca1216-cq2rf0-arms WfP kind a import import | Paid (WfP, kind a, Azure eastus) | 2026-12-18 | n/a | Main `77aa899b`, box `cq2rf0w-b03`, mode canary, SITE_KIND a, ARMS import | **done, the box job exited 0.** |",
    "| ca1216-cq2rf0-arms WfP b-dosql upgrade upgrade | Paid (WfP, b-dosql, built-in Durable Object SQLite) | 2026-12-18 | n/a | Main `77aa899b`, box `cq2rf0w-b05`, mode canary, SITE_KIND b-dosql, ARMS upgrade | **done, the box job exited 0.** |",
]
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


class ReadmeMarker(unittest.TestCase):   # the REAL generator, the real README and docs/results.md (pagefeather#3027)
    def generate(self, readme, results):
        """The README block the ONE generator (tests/ci/readme_conformance.py) writes for this marker and these rows, on copies; the same script and runs folder apply_readme uses."""
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            rp, sp = os.path.join(d, "README.md"), os.path.join(d, "results.md")
            with open(rp, "w") as f:
                f.write(readme)
            with open(sp, "w") as f:
                f.write(results)
            r = subprocess.run([sys.executable, "-I", os.path.join(REPO_ROOT, "tests", "ci", "readme_conformance.py"), "--runs", os.path.join(REPO_ROOT, "docs", "results", "runs"),
                                "--failures", os.path.join(REPO_ROOT, "docs", "results", "failures"), rp, sp],
                               capture_output=True, text=True, timeout=120, cwd=d)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(rp) as f:
                return f.read()

    def setUp(self):
        # Start from the real files, minus the round tag and its rows. Once a full round lands, main holds #2548 in the marker, in docs/results.md AND in the README block, so the block of the
        # stripped marker is regenerated here, not copied (pagefeather#3171: the copy kept the #2548 cells under a marker without #2548, and COLLECT's results PR for round cq23hy failed).
        readme = open(os.path.join(REPO_ROOT, "README.md")).read()
        m = re.search(r"<!-- conformance:begin run=([^ ]+) -->", readme)
        tags = [t for t in m.group(1).split(",") if t != "#2548"]
        readme = readme.replace(m.group(0), "<!-- conformance:begin run=%s -->" % ",".join(tags), 1)
        results = open(os.path.join(REPO_ROOT, "docs", "results.md")).read()
        self.results = "\n".join(l for l in results.split("\n") if not l.startswith("| #2548 "))
        self.readme = self.generate(readme, self.results)

    def test_the_stripped_baseline_is_a_fixed_point_of_the_generator(self):   # pagefeather#3171
        self.assertEqual(self.generate(self.readme, self.results), self.readme)

    def test_the_readme_collect_wrote_is_a_fixed_point_of_the_generator(self):   # pagefeather#3171: a marker that keeps an older run covering the same cells as the new round
        rows, _ = R.build_rows(INFO)
        results = R.apply_rows(self.results, rows)
        out = R.apply_readme(self.readme, results)
        self.assertNotEqual(out, self.readme)
        self.assertEqual(self.generate(out, results), out)   # regenerating what COLLECT wrote gives the same bytes
        self.assertEqual(R.apply_readme(out, results), out)

    def test_a_late_round_keeps_the_newer_counts_in_the_readme(self):
        newer, _ = R.build_rows(INFO)
        older = [re.sub(r"\*\*\d+ expected, \d+ unexpected of \d+\*\*", "**3 expected, 0 unexpected of 991**", r).replace(INFO["tag"], "cq0ld0") for r in newer]
        merged = R.apply_rows(self.results, newer)
        want = R.apply_readme(self.readme, merged)
        self.assertNotIn("3 of 991", want)
        self.assertIn("3 of 991", R.apply_readme(self.readme, R.apply_rows(merged, older)))   # appended last, it replaces the newer round
        self.assertNotIn("3 of 991", R.apply_readme(self.readme, R.apply_rows(merged, older, newer=[INFO["tag"]])))

    def test_a_suite_canary_leaves_the_readme_byte_equal(self):   # #4731: one conformance table; a canary or nightly round does not touch the README
        rows, _ = R.build_rows(dict(INFO, mode="canary"))
        results = R.apply_rows(self.results, [rows[0].replace("2026-12-17", "2099-01-01")])
        self.assertEqual(R.apply_readme(self.readme, results, failures_tag=INFO["tag"]), self.readme)

    def test_a_canary_that_measured_nothing_leaves_the_readme_unchanged(self):   # #4079
        i = copy.deepcopy(dict(INFO, mode="canary", date="2099-01-01"))
        i["boxes"]["cq7k2mp-b01"]["end"] = {"end": "defect", "code": "JOB_FAILED", "line": "", "rc": 22, "arms": {}}
        rows, _ = R.build_rows(i)
        self.assertEqual(len(rows), 3)
        self.assertEqual(R.apply_readme(self.readme, R.apply_rows(self.results, rows)), self.readme)

    def test_non_suite_canary_rows_leave_the_readme_unchanged(self):
        new = R.apply_rows(self.results, CANARY)
        self.assertEqual(R.apply_readme(self.readme, new), self.readme)

    def test_a_round_with_no_suite_rows_leaves_the_readme_unchanged(self):
        self.assertEqual(R.apply_readme(self.readme, self.results), self.readme)

    def test_a_round_with_suite_rows_adds_the_tag_and_the_block(self):
        rows, _ = R.build_rows(INFO)
        out = R.apply_readme(self.readme, R.apply_rows(self.results, rows))
        self.assertNotEqual(out, self.readme)
        self.assertIn(",#2548 -->", out)

    def run_file_split(self, d, tag="rc1212-b13"):
        """Moves the rows of one README tag out of docs/results.md into a run file under d/runs/. Returns (results without them, runs dir, base dir). Both dirs hold a copy of the repo's
        own docs/results/runs/ files, because the README marker may name a run that lives only there (#3133:stock); the base dir lacks only the moved tag."""
        import shutil
        rows = [l for l in self.results.split("\n") if l.startswith("| %s " % tag)]
        self.assertTrue(rows)
        runs, empty = os.path.join(d, "runs"), os.path.join(d, "empty")
        real = os.path.join(REPO_ROOT, "docs", "results", "runs")
        shutil.copytree(real, runs)
        shutil.copytree(real, empty)
        with open(os.path.join(runs, "1212-%s.md" % tag), "w") as f:
            f.write("# %s\n\n| Id | Tier | Date | Build | Setup | Result |\n| --- | --- | --- | --- | --- | --- |\n%s\n" % (tag, "\n".join(rows)))
        rest = "\n".join(l for l in self.results.split("\n") if l not in rows)
        return rest, runs, empty

    def test_a_tag_whose_rows_live_only_in_a_run_file_is_read_from_the_runs_folder(self):   # #3007
        with tempfile.TemporaryDirectory() as d:
            rest, runs, empty = self.run_file_split(d)
            want = R.apply_readme(self.readme, self.results, runs_dir=empty)
            with self.assertRaises(ValueError):   # what COLLECT did before #3007: the copy of results.md alone, no run files
                R.apply_readme(self.readme, rest, runs_dir=empty)
            self.assertEqual(R.apply_readme(self.readme, rest, runs_dir=runs), want)

    def test_a_relative_runs_folder_is_the_callers_not_the_temp_dirs(self):   # the generator runs with cwd in its temp dir
        with tempfile.TemporaryDirectory() as d:
            rest, runs, _ = self.run_file_split(d)
            cwd = os.getcwd()
            os.chdir(d)
            try:
                out = R.apply_readme(self.readme, rest, runs_dir="runs")
            finally:
                os.chdir(cwd)
            self.assertEqual(out, R.apply_readme(self.readme, rest, runs_dir=runs))

    def test_the_tag_is_not_added_twice(self):
        rows, _ = R.build_rows(INFO)
        results = R.apply_rows(self.results, rows)
        once = R.apply_readme(self.readme, results)
        twice = R.apply_readme(once, results)
        self.assertEqual(re.search(r"conformance:begin run=([^ ]+) -->", twice).group(1).split(",").count("#2548"), 1)

    def test_a_marker_run_that_exists_only_in_a_run_file_is_read(self):   # pagefeather#3146: the generator must see docs/results/runs
        import tempfile
        tag = "rc1212-b13"
        rows = [l for l in self.results.split("\n") if l.startswith("| %s " % tag)]
        self.assertTrue(rows)
        results = "\n".join(l for l in self.results.split("\n") if l not in rows)
        readme = re.sub(r"<!-- conformance:begin run=[^ ]+ -->", "<!-- conformance:begin run=#2068:stock,%s -->" % tag, self.readme, count=1)   # the marker names only runs this test supplies
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "3146-run.md"), "w") as f:
                f.write("# A hand-recorded run\n\n| Id | Plan | Date (UTC) | Wrangler | Command | Result |\n| --- | --- | --- | --- | --- | --- |\n" + "\n".join(rows) + "\n")
            out = R.apply_readme(readme, results, runs_dir=d)   # the block is rebuilt from the marker, so the output differs from the input; what matters is that it is built
            self.assertIn("<!-- conformance:begin run=#2068:stock,%s -->" % tag, out)
            self.assertIn("| WfP b-dosql |", out)   # the b13 rows are the only source of this row
        with tempfile.TemporaryDirectory() as empty:   # the same texts and no run file: the generator refuses, as the strict rules say
            with self.assertRaises(ValueError) as cm:
                R.apply_readme(readme, results, runs_dir=empty)
            self.assertEqual(str(cm.exception), "README_GENERATOR")


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("RESULTS TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 15 else 1)
