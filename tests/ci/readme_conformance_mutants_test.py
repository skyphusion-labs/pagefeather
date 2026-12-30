#!/usr/bin/env python3
"""Mutants of the name counts of the README table and of the `--alone` rule for it (#4731). Each mutant is a copy of the tree parts that
readme_conformance_test.py reads, with ONE edit; the named cases of that test must go red there.
Run: python3 -I tests/ci/readme_conformance_mutants_test.py. It runs in GitHub CI only: one copy and one test run per mutant.
`--static` only checks, in about a second, that each search text occurs once in its file."""
import concurrent.futures
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PARTS = ("tests/ci", "tests/conformance")
GEN, NB, RES, COL = "tests/ci/readme_conformance.py", "tests/ci/name_baseline.py", "tests/conformance/round/results.py", "tests/conformance/round/collect_main.py"

MUTANTS = [   # (name, file, search, replacement, start of a case that must go red)
    ("outside of the block not compared", NB, "if before is None or before != after:", "if before is None:", "4731: an entry change with a README line outside"),
    ("--check result ignored", NB, "    return run.returncode == 0\n", "    return True\n", "4731: an entry change with a hand edit in the block"),
    ("docs/results.md may change too", NB, 'and "docs/results.md" not in changed and', "and", "4731: an entry change with a changed results.md"),
    ("tree not compared with HEAD", NB, " or tree.stdout:", ":", "4731: a hand edit in HEAD"),
    ("marker line left out of the outside bytes", NB, "text[:m.end()] + text[end:]", "text[:m.start()] + text[end:]", "4731: an entry change with a changed marker line"),
    ("README file mode not compared", NB, "modes[0].stdout.split()[0] != modes[1].stdout.split()[0]", "False", "4731: an entry change with a changed README file mode"),
    ("a list symlink is read", GEN, " or os.path.islink(path)", "", "4731: a list that is a symlink"),
    ("a list symlink is copied", RES, " and not os.path.islink(src)", "", "4731: the results PR does not copy a list"),
    ("one row for two suites gets counts", GEN, 'None if shared and s != "wp"', "None if False", "4731: one row for two suites has no name counts"),
    ("a median row gets counts", GEN, 'if not (RAN_OF.match(row["result"]) or RAN_UN.match(row["result"])):', "if False:", "4731: a median row"),
    ("the plan letter of the box not read", GEN, "kind = FR._JOB.get((box.group(2), site.group(1))) if box and site else None",
     "kind = FR._JOB.get((box.group(2), site.group(1)), FR._JOB.get(('w', site.group(1)))) if box and site else None", "4731: a list is not used for a box of the other plan letter"),
    ("add-up rule dropped", GEN, ' or len(sec["names"]) + sec["unreadable"] != unexpected_of(row["result"])', "", "4731: a list that does not add up"),
    ("list of another round accepted", GEN, 'if listed["tag"] != box.group(1):', "if False:", "4731: a list of another round exits 2"),
    ("only the newest list is linked", GEN, "for t in sorted(counted - {fail_tag})]", "for t in []]", "4731: every list that a count came from is linked"),
    ("pinned rounds not named", GEN, "        if pinned:\n", "        if False:\n", "4731: a counted round that the baseline was pinned from"),
    ("a round that is not pinned is named", GEN, 'pinned = sorted(counted & {r["tag"] for r in baseline()["pinned_rounds"]})', "pinned = sorted(counted)", "4731: no such sentence when no counted round"),
    ("a bad older list is copied", RES, "if _old_list_ok(data, n[:-3]):", "if True:", "4731: an older list that the strict reader refuses"),
    ("the text of this PR is not used", RES, 'if failures_text is not None and n == "%s.md" % failures_tag:', "if False:", "4731: the results PR counts the list this results PR creates"),
    ("the checkout lists are not copied", RES, "                        out_f.write(data)\n", "                        pass\n", "4731: the results PR counts a list already in the checkout"),
    ("collect_main hands over no text", COL, 'failures_text=', 'failures_text=None and ', "4731: the README of the results PR shows the new names"),
    ("seen failures of a STOP row not read", GEN, "m = RAN_UN.match(result) or STOP_SEEN.match(result)", "m = RAN_UN.match(result)", "4768: a STOP row"),
    ("no line for a small round", GEN, "for line in lines] + out)", "for line in []] + out)", "4793: a newer small round with a new name"),
    ("a small round with no new name has a line", GEN, 'if names and names[1]["new"] and', "if names and", "4793: a newer small round with no new name"),
    ("an old small round has a line", GEN, 'if kind is None or (dates and row["date"] <= max(dates)):', "if kind is None:", "4793: a small round older than"),
    ("a full round has a line", GEN, ' and "mode canary" in line else None', " else None", "4793: a full round that the table does not list"),
    ("the oldest small round is named", GEN, 'row["date"] >= found[(kind, suite)][0]', 'row["date"] < found[(kind, suite)][0]', "4793: the newest small round"),
]


def copy_tree(to):
    for part in PARTS:
        shutil.copytree(os.path.join(ROOT, part), os.path.join(to, part), ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy(os.path.join(ROOT, "README.md"), os.path.join(to, "README.md"))


def red_cases(tree):
    p = subprocess.run([sys.executable, "-I", "-B", os.path.join(tree, "tests", "ci", "readme_conformance_test.py")], capture_output=True, text=True, timeout=900)
    return p.returncode, [line[len("  FAIL "):] for line in p.stdout.split("\n") if line.startswith("  FAIL ")]


def one(mutant):
    """"" when the mutant is killed by its case, else why not."""
    name, path, search, replacement, case = mutant
    with tempfile.TemporaryDirectory() as d:
        copy_tree(d)
        full = os.path.join(d, *path.split("/"))
        with open(full, encoding="utf-8") as f:
            text = f.read()
        with open(full, "w", encoding="utf-8") as f:
            f.write(text.replace(search, replacement, 1))
        _rc, red = red_cases(d)
    return "" if any(c.startswith(case) for c in red) else "%s: no red case starts with %r (red: %d)" % (name, case, len(red))


def main(argv):
    wrong = []
    for name, path, search, _r, _c in MUTANTS:
        with open(os.path.join(ROOT, *path.split("/")), encoding="utf-8") as f:
            n = f.read().count(search)
        if n != 1:
            wrong.append("%s: the search text occurs %d times in %s" % (name, n, path))
    if not wrong and "--static" not in argv:
        with tempfile.TemporaryDirectory() as d:   # the control: a copy with no edit has no red case
            copy_tree(d)
            rc, red = red_cases(d)
        if rc != 0 or red:
            wrong.append("control: the copy with no edit is not green (rc %d, %s)" % (rc, "; ".join(red)))
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=os.cpu_count() or 2) as pool:
                wrong += [w for w in pool.map(one, MUTANTS) if w]
    for w in wrong:
        print("FAIL " + w)
    print("%d mutant(s), %d problem(s)" % (len(MUTANTS), len(wrong)))
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
