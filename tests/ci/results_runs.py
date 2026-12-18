#!/usr/bin/env python3
"""Where a hand-recorded run goes (#2993). Standard library only.

    python3 -I tests/ci/results_runs.py [repo root]
    python3 -I tests/ci/results_runs.py --write-baseline [repo root]

Two PRs that each append to the end of docs/results.md conflict, so a new run is one new file:
docs/results/runs/<issue>-<slug>.md. Two PRs that add two files never conflict. This check fails (exit 1) on:

1. A file in docs/results/runs/ whose name is not `<issue>-<slug>.md`: issue is 3 to 5 digits with no
   leading zero, slug is lower case words of a-z and 0-9 joined by single hyphens.
2. A run file that is not one `## ` section: its first line is the `## ` heading, the heading names
   `#<issue>` of the file name, there is no second `## ` heading, the table header
   `| Id | Plan | Date (UTC) | Wrangler | Command | Result |` is present, and at least one row follows it.
   Every other row rule is readme_conformance.py's, which reads these files.
3. A sub-folder in docs/results/runs/. The folder holds run files only: no index, no README, because
   a shared index would bring the conflict back.
4. A `## ` heading in docs/results.md that is not in tests/ci/results-sections-baseline.txt, or a listed
   heading that is gone. The history stays as it is: a new section goes in a run file. COLLECT writes
   table rows only (tests/conformance/round/results.py apply_rows), never a heading, so it passes.

The baseline is the list of the `## ` headings of docs/results.md, in order, outside code fences.
--write-baseline rewrites it. Run it after a rebase onto a main that gained sections from a PR merged
earlier (a PR that adds a section to docs/results.md before this check landed).
It prints each failure and what it checked, and exits 1 on zero checked files.
"""
import argparse
import os
import re
import sys

NAME = re.compile(r"^(?P<issue>[1-9][0-9]{2,4})-(?P<slug>[a-z0-9]+(?:-[a-z0-9]+)*)\.md$")
HEADER = "| Id | Plan | Date (UTC) | Wrangler | Command | Result |"
RUNS = os.path.join("docs", "results", "runs")
RESULTS = os.path.join("docs", "results.md")
BASELINE = os.path.join("tests", "ci", "results-sections-baseline.txt")


def headings(text):
    """The `## ` heading lines, in order, outside fenced code."""
    out, fence = [], None
    for line in text.split("\n"):
        m = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if m:
            if fence is None:
                fence = m.group(1)[0]
            elif m.group(1)[0] == fence:
                fence = None
            continue
        if fence is None and line.startswith("## "):
            out.append(line.rstrip())
    return out


def check_run(name, text):
    errs = []
    m = NAME.match(name)
    if not m:
        return ["%s: file name is not <issue>-<slug>.md (issue 3 to 5 digits, slug lower case words joined by hyphens)" % name]
    hs = headings(text)
    first = next((l for l in text.split("\n") if l.strip()), "")
    if not first.startswith("## "):
        errs.append("%s: the first line is not a `## ` heading" % name)
    if len(hs) != 1:
        errs.append("%s: holds %d `## ` headings, it must hold exactly one" % (name, len(hs)))
    elif not re.search(r"#%s(?![0-9])" % m.group("issue"), hs[0]):
        errs.append("%s: the heading does not name #%s" % (name, m.group("issue")))
    lines = text.split("\n")
    if HEADER not in lines:
        errs.append("%s: the table header line is missing" % name)
    else:
        rows = [l for l in lines[lines.index(HEADER) + 2:] if l.startswith("| ")]
        if not rows:
            errs.append("%s: no row follows the table header" % name)
    return errs


def check(root):
    errs, n = [], 0
    runs = os.path.join(root, RUNS)
    if os.path.isdir(runs):
        for name in sorted(os.listdir(runs)):
            path = os.path.join(runs, name)
            n += 1
            if os.path.isdir(path):
                errs.append("%s: a folder, the runs folder holds run files only" % name)
                continue
            with open(path, encoding="utf-8") as f:
                errs += check_run(name, f.read())
    with open(os.path.join(root, RESULTS), encoding="utf-8") as f:
        have = headings(f.read())
    with open(os.path.join(root, BASELINE), encoding="utf-8") as f:
        want = [l.rstrip("\n") for l in f if l.strip()]
    n += len(have)
    for h in have:
        if h not in want:
            errs.append("docs/results.md: new section %r. A new run goes in docs/results/runs/<issue>-<slug>.md" % h)
    for h in want:
        if h not in have:
            errs.append("docs/results.md: section %r is gone. The history stays; if it moved legitimately run --write-baseline" % h)
    if have != want and not errs:
        errs.append("docs/results.md: the order or repeats of the sections differ from the baseline")
    return errs, n


def parse(argv):
    # argparse refuses an unknown flag (such as --check, which latency_block.py
    # takes) with a usage line and rc 2, instead of reading it as the root (#3018).
    ap = argparse.ArgumentParser(prog="results_runs.py",
                                 description="Check docs/results.md against its section baseline and the run files.")
    ap.add_argument("--write-baseline", action="store_true",
                    help="rewrite tests/ci/results-sections-baseline.txt from docs/results.md")
    ap.add_argument("root", nargs="?", default=".", help="repository root (default: .)")
    return ap.parse_args(argv)


def main(argv):
    a = parse(argv)
    root, write = a.root, a.write_baseline
    if not os.path.isfile(os.path.join(root, RESULTS)):
        print("results_runs: no %s under %s" % (RESULTS, root))
        return 1
    if write:
        with open(os.path.join(root, RESULTS), encoding="utf-8") as f:
            hs = headings(f.read())
        with open(os.path.join(root, BASELINE), "w", encoding="utf-8") as f:
            f.write("\n".join(hs) + "\n")
        print("baseline written: %d sections" % len(hs))
        return 0
    errs, n = check(root)
    for e in errs:
        print("results_runs: " + e)
    if not n:
        print("results_runs: checked nothing")
        return 1
    if errs:
        return 1
    print("results_runs: ok, %d items checked" % n)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
