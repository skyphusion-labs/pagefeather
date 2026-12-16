#!/usr/bin/env python3
"""tests/ci/tests_wired.py goes red on an orphan test, refuses a glob in the allowlist, and does not trust a look-alike name (#1867).

Each case builds a small git repo in a temp directory (a workflow, some tests, an allowlist) and runs analyse() on it. A guard
that is only ever run green proves nothing, so most cases plant the defect and expect the red.

  python3 -I tests/ci/tests_wired_test.py
"""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import tests_wired as tw  # noqa: E402


def make(files):
    d = tempfile.mkdtemp(prefix="tests-wired-")
    for p, text in files.items():
        full = os.path.join(d, p)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w") as fh:
            fh.write(text)
    subprocess.run(["git", "init", "-q", d], check=True)
    return d


BASE = {
    ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - run: bash tests/ok-test.sh\n      - run: bash tests/run-all.sh\n",
    "tests/ok-test.sh": "#!/bin/bash\n",
    "tests/run-all.sh": "#!/bin/bash\nbash tests/inner-test.sh\n# bash tests/commented-test.sh\n",
    "tests/inner-test.sh": "#!/bin/bash\n",
    "tests/commented-test.sh": "#!/bin/bash\n",
    tw.ALLOWLIST: "",
}


class Wired(unittest.TestCase):
    def setUp(self):
        self._runners = tw.RUNNERS
        tw.RUNNERS = ("tests/run-all.sh",)

    def tearDown(self):
        tw.RUNNERS = self._runners

    def run_case(self, extra=None, drop=()):
        files = dict(BASE)
        files.update(extra or {})
        for d in drop:
            files.pop(d, None)
        root = make(files)
        return tw.analyse(root)

    def test_base_has_one_orphan_the_commented_name(self):
        tests, wired, orphans, errs, _ = self.run_case()
        self.assertEqual(orphans, ["tests/commented-test.sh"], "a name in a comment line must not wire a test")
        self.assertEqual(errs, [])
        self.assertIn("tests/inner-test.sh", wired, "a runner that a workflow runs wires the test it names")

    def test_a_wired_file_that_is_not_a_runner_does_not_wire_what_it_mentions(self):
        wf = BASE[".github/workflows/ci.yml"] + "      - run: python3 tests/mentions.py\n"
        _, _, orphans, errs, _ = self.run_case({".github/workflows/ci.yml": wf, "tests/mentions.py": "x = 'tests/lonely-test.sh'\n", "tests/lonely-test.sh": "x\n"})
        self.assertIn("tests/lonely-test.sh", orphans)
        self.assertEqual(errs, [])

    def test_a_runner_that_is_not_wired_wires_nothing_and_a_missing_runner_is_an_error(self):
        _, _, orphans, errs, _ = self.run_case(drop=("tests/run-all.sh",))
        self.assertIn("tests/inner-test.sh", orphans)
        self.assertTrue(any("RUNNERS lists tests/run-all.sh" in e for e in errs))
        wf = "jobs:\n  a:\n    steps:\n      - run: bash tests/ok-test.sh\n"
        _, _, orphans, _, _ = self.run_case({".github/workflows/ci.yml": wf})
        self.assertIn("tests/inner-test.sh", orphans, "run-all.sh exists but no workflow runs it")

    def test_planted_orphan_goes_red_and_is_named(self):
        _, _, orphans, _, _ = self.run_case({"deep/new/dir/planted-e2e.sh": "#!/bin/bash\n"})
        self.assertIn("deep/new/dir/planted-e2e.sh", orphans)

    def test_each_pattern_kind_is_seen(self):
        names = ["a-test.sh", "a_test.py", "test_a.py", "a-test.php", "a.test.mjs", "a.test.cjs", "a-test.pl", "a-e2e.sh", "a-probe.sh", "a.tftest.hcl"]
        _, _, orphans, _, _ = self.run_case({"x/" + n: "x\n" for n in names})
        for n in names:
            self.assertIn("x/" + n, orphans, n)

    def test_lookalike_name_does_not_wire(self):
        _, _, orphans, _, _ = self.run_case({"tests/xok-test.sh": "#!/bin/bash\n"})
        self.assertIn("tests/xok-test.sh", orphans, "xok-test.sh is not ok-test.sh")

    def test_same_base_name_in_two_dirs_is_told_apart(self):
        wf = BASE[".github/workflows/ci.yml"] + "      - run: python3 one/dup-test.py\n"
        _, _, orphans, _, _ = self.run_case({".github/workflows/ci.yml": wf, "one/dup-test.py": "x\n", "two/dup-test.py": "x\n"})
        self.assertEqual([o for o in orphans if "dup" in o], ["two/dup-test.py"])

    def test_allowlist_entry_clears_an_orphan_with_a_reason(self):
        al = "tests/commented-test.sh | needs a live account that CI does not have\n"
        _, _, orphans, errs, n = self.run_case({tw.ALLOWLIST: al})
        self.assertEqual((orphans, errs, n), ([], [], 1))

    def test_allowlist_glob_is_refused(self):
        for line in ("tests/*-test.sh | every test here needs a live account",
                     "tests/ | the whole directory needs a live account",
                     "tests/commented-test.s? | needs a live account that CI does not have",
                     "tests/{commented,other}-test.sh | needs a live account that CI does not have"):
            _, _, orphans, errs, _ = self.run_case({tw.ALLOWLIST: line + "\n"})
            self.assertTrue(any("glob or a directory" in e for e in errs), line)
            self.assertIn("tests/commented-test.sh", orphans, "a refused glob must still leave the orphan red: " + line)

    def test_allowlist_needs_a_reason(self):
        _, _, _, errs, _ = self.run_case({tw.ALLOWLIST: "tests/commented-test.sh | later\n"})
        self.assertTrue(any("reason" in e for e in errs))
        _, _, _, errs, _ = self.run_case({tw.ALLOWLIST: "tests/commented-test.sh\n"})
        self.assertTrue(any("not `path | reason`" in e for e in errs))

    def test_stale_entries_are_refused(self):
        reason = " | a reason that is long enough to count\n"
        for line, word in (("tests/gone-test.sh", "not a test file"), ("tests/ok-test.sh", "wired now"), ("tests/plain.txt", "not a test file")):
            _, _, _, errs, _ = self.run_case({tw.ALLOWLIST: line + reason, "tests/plain.txt": "x\n"})
            self.assertTrue(any(word in e for e in errs), line)

    def test_duplicate_entry_is_refused(self):
        line = "tests/commented-test.sh | needs a live account that CI does not have\n"
        _, _, _, errs, _ = self.run_case({tw.ALLOWLIST: line + line})
        self.assertTrue(any("twice" in e for e in errs))

    def test_discovered_runner_wires_its_directory_only_when_its_text_holds_the_rule(self):
        saved = dict(tw.DISCOVERED)
        try:
            tw.DISCOVERED.clear()
            tw.DISCOVERED["tests/disc/run.py"] = [("tests/disc/t", "test_*.py", "test_*.py")]
            wf = BASE[".github/workflows/ci.yml"] + "      - run: python3 tests/disc/run.py\n"
            files = {".github/workflows/ci.yml": wf, "tests/disc/t/test_a.py": "x\n", "tests/disc/t/sub/test_b.py": "x\n"}
            _, _, orphans, _, _ = self.run_case(dict(files, **{"tests/disc/run.py": "discover(pattern='test_*.py')\n"}))
            self.assertNotIn("tests/disc/t/test_a.py", orphans)
            self.assertIn("tests/disc/t/sub/test_b.py", orphans, "discovery is not recursive here, so a deeper file is still red")
            _, _, orphans, _, _ = self.run_case(dict(files, **{"tests/disc/run.py": "discover(pattern='other_*.py')\n"}))
            self.assertIn("tests/disc/t/test_a.py", orphans, "a runner whose pattern changed no longer wires the directory")
        finally:
            tw.DISCOVERED.clear()
            tw.DISCOVERED.update(saved)

    def test_untracked_file_is_seen_before_git_add(self):
        root = make(BASE)
        subprocess.run(["git", "-C", root, "add", "-A"], check=True)
        with open(os.path.join(root, "late-test.sh"), "w") as fh:
            fh.write("x\n")
        self.assertIn("late-test.sh", tw.analyse(root)[2])


if __name__ == "__main__":
    unittest.main(verbosity=1)
