#!/usr/bin/env python3
"""deploy/tests/precheck.sh lists only checks that are ci steps (#1845).

precheck.sh is the one local command that runs main's fast checks before a push. Every line `check "<step name>" <command>`
in it must name a step of a ci part (exactly, as the step is named in ci.yml), and every path in its command (a word with a
`/`) must be a file that exists and that the step's own `run:` text names (comment lines do not count). So a ci step that is
renamed, or stops calling a script, turns this red until precheck.sh follows, and a check cannot be added to precheck.sh that
CI does not run.

  python3 -I tests/ci/precheck_wired.py    check the repo (exit 1 on a failure)
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EXEMPT = ("ci", "coverage")


def precheck_entries(text):
    """[(step name, [words of the command])] for each `check "name" cmd...` line."""
    out = []
    for line in text.split("\n"):
        m = re.match(r'^check "([^"]+)" (.+)$', line)
        if m:
            out.append((m.group(1), m.group(2).split()))
    return out


def ci_steps(text):
    """{step name: [run lines that are not comments]} over every part (every job but ci and coverage)."""
    steps = {}
    job = None
    cur = None
    for line in text.split("\n"):
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            job = m.group(1)
            cur = None
            continue
        if job is None or job in EXEMPT:
            continue
        m = re.match(r"^      - name:\s*(.*)$", line)
        if m:
            v = m.group(1).strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1]
            cur = steps.setdefault(v, [])
            continue
        if re.match(r"^      - ", line):
            cur = None
            continue
        if cur is not None and not re.match(r"^\s*#", line):
            cur.append(line)
    return steps


def check(precheck_text, ci_text, exists=os.path.exists):
    errs = []
    entries = precheck_entries(precheck_text)
    if not entries:
        errs.append("precheck.sh lists no check")
    steps = ci_steps(ci_text)
    for name, words in entries:
        if name not in steps:
            errs.append("precheck check %r is not a ci step name" % name)
            continue
        body = "\n".join(steps[name])
        paths = [w for w in words if "/" in w]
        if not paths:
            errs.append("precheck check %r runs no script path" % name)
        for p in paths:
            if not exists(os.path.join(ROOT, p)):
                errs.append("precheck check %r: %s does not exist" % (name, p))
            elif p not in body:
                errs.append("precheck check %r: ci step does not run %s" % (name, p))
    return errs


def main():
    pre = open(os.path.join(ROOT, "deploy", "tests", "precheck.sh"), encoding="utf-8").read()
    ci = open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
    errs = check(pre, ci)
    for e in errs:
        print("FAIL " + e)
    print("precheck_wired: %d check(s) listed, %d failure(s)" % (len(precheck_entries(pre)), len(errs)))
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main())
