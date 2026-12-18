#!/usr/bin/env python3
"""Mutants of the COLLECT member read (pagefeather#3009, #3010, #3011). Each mutant is a copy of tests/conformance with ONE edit to round/collect_io.py; the named tests of main_test.py must go red there.
The read has two layers, the held check and the repeated-name refusal, so the fetch_scan hold tests (a clean alias of a held name) go red only when BOTH are off: that mutant is the 'held check off' of ernst's review.
Run: python3 -I tests/conformance/round/collect_io_mutants_test.py. It runs in GitHub CI; it is slow-ish on a laptop (one copy and one run per mutant)."""
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)   # tests/conformance

HELD_OFF = ("    return any((\"results/\" + n) in held or n in held for n in MEMBERS) or \"STOP.txt\" in held\n", "    return False\n")
DUP_OFF = ("                    if n in seen:\n                        raise Refused(\"MEMBER_DUPLICATE\", \"the archive names a member twice\")\n", "                    if False:\n                        raise Refused(\"MEMBER_DUPLICATE\", \"the archive names a member twice\")\n")
NORM_OFF = ("                n = _norm(m.name)\n", "                n = m.name[2:] if m.name.startswith(\"./\") else m.name\n")   # the old strip: `.//job.log` no longer matches the name
BASELINE_RED = {"test_lock_recovery_does_not_publish_the_rows_twice", "test_the_pr_job_opens_the_issue_then_the_pr"}   # red in a copy of tests/conformance alone: ValueError README_GENERATOR (the generator lives outside the copy)
FETCH_OFF = ("                if _held_reads(held):\n                    raise Refused(\"MEMBER_HELD\"", "                if False:\n                    raise Refused(\"MEMBER_HELD\"")

FETCH_HOLDS = ["test_a_clean_job_log_then_a_nul_job_log_is_a_hold", "test_a_nul_job_log_then_a_clean_job_log_is_a_hold", "test_a_dot_slash_nul_job_log_with_a_clean_job_log_is_a_hold",
               "test_a_clean_double_slash_job_log_with_a_nul_job_log_is_a_hold", "test_a_backslash_nul_job_log_with_a_clean_job_log_is_a_hold"]
STUBS = ["test_a_job_log_named_in_held_back_cap_is_a_hold_even_when_the_stub_releases", "test_a_stop_txt_named_held_is_a_hold_even_when_the_stub_releases"]
DIRECT_HELD = ["test_read_members_refuses_a_held_member_on_its_own"]
DIRECT_DUP = ["test_read_members_refuses_a_repeated_member_name_on_its_own"]

MUTANTS = [   # (name, [edits], tests that must go red)
    ("held check off in _held_reads (both fetch_scan and _read_members)", [HELD_OFF], STUBS + DIRECT_HELD),
    ("repeated-name refusal off", [DUP_OFF], DIRECT_DUP),
    ("held check off AND repeated-name refusal off: a clean alias releases the held name", [HELD_OFF, DUP_OFF], FETCH_HOLDS + STUBS + DIRECT_HELD + DIRECT_DUP),
    ("name normalisation back to the old ./ strip: the .//job.log pair is no longer one name", [NORM_OFF], DIRECT_DUP),
    ("fetch_scan held check off alone: _read_members still refuses (defense in depth), nothing goes red", [FETCH_OFF], []),
]


def run(tree):
    p = subprocess.run([sys.executable, "-I", os.path.join(tree, "round", "main_test.py"), "-v"], capture_output=True, text=True, timeout=600, env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"})
    out = p.stdout + p.stderr
    m = re.findall(r"^MAIN TESTS: ran (\d+)$", out, re.M)
    return p.returncode, set(re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M)), (int(m[-1]) if len(m) == 1 else None), out


def main():
    bad = 0

    def check(ok, text):
        nonlocal bad
        print("%s %s" % ("ok " if ok else "BAD", text))
        bad += not ok

    with tempfile.TemporaryDirectory(prefix="collect-io-mutants-") as tmp:
        base = os.path.join(tmp, "base")
        shutil.copytree(SRC, base, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        rc0, red0, n0, out0 = run(base)   # the copy lacks the repo files outside tests/conformance, so two README tests are red in it: PINNED to those two, so any other red in the baseline fails here
        check(red0 == BASELINE_RED and "README_GENERATOR" in out0 and rc0 == 1 and n0 is not None, "baseline copy: exactly the two named README tests red (%s), count %s" % (", ".join(sorted(red0)), n0))
        rc, red, n, _ = run(SRC)
        check(rc == 0 and not red and n is not None, "baseline tree: rc=%d red=%d count=%s" % (rc, len(red), n))
        for i, (name, edits, want) in enumerate(MUTANTS):
            tree = os.path.join(tmp, "m%d" % i)
            shutil.copytree(SRC, tree, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            f = os.path.join(tree, "round", "collect_io.py")
            s = open(f).read()
            for old, new in edits:
                if old not in s:
                    break
                s = s.replace(old, new)
            else:
                open(f, "w").write(s)
                rc, red, cnt, _ = run(tree)
                extra = red - BASELINE_RED
                # the real rc must agree with the reds read (a run that died reads rc!=0 with no red), and the count line must be the real tree's: "stayed green" can never be "did not run"
                ok = cnt == n and rc == (1 if red else 0) and set(want) <= extra and (bool(want) == bool(extra))
                check(ok, "%s: rc=%d count=%s (want %s) red=%d, wanted %d red" % (name, rc, cnt, n, len(extra), len(want)))
                if not ok and want:
                    print("     missing red: %s" % sorted(set(want) - extra))
                continue
            check(False, "%s: the edit did not apply" % name)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
