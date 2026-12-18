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
    ("fetch_scan held check off alone: _read_members still refuses (defense in depth), nothing goes red", [FETCH_OFF], []),
]


def run(tree):
    p = subprocess.run([sys.executable, "-I", os.path.join(tree, "round", "main_test.py"), "-v"], capture_output=True, text=True, timeout=600, env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"})
    out = p.stdout + p.stderr
    return p.returncode, set(re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M))


def main():
    bad = 0
    with tempfile.TemporaryDirectory(prefix="collect-io-mutants-") as tmp:
        base = os.path.join(tmp, "base")
        shutil.copytree(SRC, base, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        rc0, red0 = run(base)   # the copy lacks the repo files outside tests/conformance, so two README tests are red in it: they are the baseline, not a mutant's reds
        print("baseline copy: rc=%d red=%d (%s)" % (rc0, len(red0), ", ".join(sorted(red0))))
        rc, red = run(SRC)
        print("%s baseline: rc=%d red=%d" % ("ok " if rc == 0 and not red else "BAD", rc, len(red)))
        bad += not (rc == 0 and not red)
        for i, (name, edits, want) in enumerate(MUTANTS):
            tree = os.path.join(tmp, "m%d" % i)
            shutil.copytree(SRC, tree, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            f = os.path.join(tree, "round", "collect_io.py")
            s = open(f).read()
            for old, new in edits:
                if old not in s:
                    print("BAD  %s: the edit did not apply" % name)
                    bad += 1
                    break
                s = s.replace(old, new)
            else:
                open(f, "w").write(s)
                rc, red = run(tree)
                red -= red0
                rc = 1 if red else 0
                ok = set(want) <= red and (bool(want) == (rc != 0))
                print("%s %s: rc=%d red=%d, wanted %d red" % ("ok " if ok else "BAD", name, rc, len(red), len(want)))
                if not ok:
                    print("     missing red: %s" % sorted(set(want) - red))
                    bad += 1
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
