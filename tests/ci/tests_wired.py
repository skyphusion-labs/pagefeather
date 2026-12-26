#!/usr/bin/env python3
"""Every test file in the repo is run by a workflow, or is on a named allowlist (#1867, epic #2631 criterion 5).

#1010 checked only runtime/tests/*-test.php and *.test.mjs. A test anywhere else that no workflow runs reads like a passed one:
CI is green with the test never executed. This guard walks the whole repo (tracked files plus untracked files that git does not
ignore, so a planted file is seen before it is added).

What a test file is: a file whose BASE NAME matches one of TEST_PATTERNS below. The list is explicit. A new kind of test
file needs a new line there, in a PR that a reviewer reads.

What wired means: a workflow under .github/workflows names the file on a line that is not a comment, OR a runner named in RUNNERS (which must itself be wired) names it on a
line that is not a comment. A par_run list heredoc in ci.yml is workflow text, so it needs no runner entry. Names are matched by the SHORTEST path suffix that no other test file shares (so two files called
deploy-example-test.py are told apart by their directory), with a boundary on both sides (xfoo-test.sh is not foo-test.sh).
DISCOVERED lists the runners that find their tests by a rule (a glob, a Terraform root) instead of by name; the runner must itself be wired.

What the allowlist is: tests/ci/tests-wired-allowlist.txt, one line `exact/path | reason`. No glob, no directory, no empty
reason, and an entry whose file is missing, is not a test file or is wired already fails (a stale entry hides nothing).

Limit (measured, not wished away): a name on a code line is a mention, not proof that the line runs. This guard cannot see a
test that a wired runner names inside a branch that never executes. It proves "named by something that CI runs", and a
planted orphan is shown red by tests/ci/tests_wired_test.py.

  python3 -I tests/ci/tests_wired.py        check the repo (exit 1 on a failure, and it prints the denominator)
"""
import fnmatch
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WORKFLOWS = ".github/workflows"
ALLOWLIST = "tests/ci/tests-wired-allowlist.txt"

# The explicit list of test file kinds, matched on the base name (fnmatch, case sensitive).
TEST_PATTERNS = (
    "*-test.sh", "*_test.sh", "test-*.sh",
    "*-test.py", "*_test.py", "test_*.py",
    "*-test.php", "*_test.php", "test-*.php",
    "*-test.mjs", "*_test.mjs", "*.test.mjs",
    "*-test.cjs", "*.test.cjs",
    "*-test.js", "*.test.js",
    "*-test.pl",
    "*-e2e.sh",
    "*-probe.sh",
    "*.tftest.hcl",
)

# Runners that find their tests by a rule, not by name: runner path -> [(directory, fnmatch pattern of the files directly in it, text
# the runner must contain)]. The runner must be wired, and its text must hold the third item (the pattern it globs, or the
# Terraform root it runs `terraform test` in), so a renamed pattern or root turns this red instead of leaving the tests unrun.
DISCOVERED = {
    "management/run-tests.sh": [("management", "*_test.mjs", "*_test.mjs")],
    "tests/conformance/broker/run_tests.py": [("tests/conformance/broker/tests", "test_*.py", "test_*.py")],
    "deploy/tests/tftest-roots-test.sh": [
        ("deploy/bunny/terraform", "*.tftest.hcl", "deploy/bunny/terraform"),
        ("deploy/bunny/terraform/upstash", "*.tftest.hcl", "deploy/bunny/terraform/upstash"),
        ("tests/ssh-source/tests", "*.tftest.hcl", "tests/ssh-source"),
    ],
}

SKIP_DIRS = ("node_modules", ".git")

# Files that run other tests, and so wire the test files they name on a line that is not a comment. An explicit list: a test
# that only MENTIONS another test (a planted name in a test of this guard, a comment, a path it reads) must not wire it. Each
# runner must itself be wired, and must exist (a stale entry fails). Add one here, in a PR, when a runner runs a test by name.
RUNNERS = (
    "deploy/azure-mysql/tests/tf-test.sh",       # terraform test of names, sprint and mr1214 .tftest.hcl, with tfvars
    "deploy/azure-mysql/tests/join-test.sh",     # terraform test of join-probe/join.tftest.hcl, alone with join.tf (#4717)
    "deploy/conformance-azure/tests/tf-test.sh",  # terraform test of the conformance principal (ca1216, #2759)
    "deploy/import/tests/run.sh",                # the python unit tests of deploy/import, by name
    "deploy/tests/heap-probe-test.sh",           # runs deploy/heap-probe.sh against fixtures
    "deploy/wfp/tests/grants-flow-test.sh",      # runs sqlimport-grants-exempt-test.mjs
    "research/wasmer-edge/deploy-example-test.py",  # runs the shared theme Redis adapter test
    "runtime/tests/write-truth-e2e.sh",          # builds with the pf-wt-test.php mu-plugin fixture
    "tests/ci/cli_matrix_test.py",              # runs the Wasmer matrix controls by name
    "tests/ci/cibox-run.sh",                     # runs tools/box/tests/box-test.py (the ci-box job)
    "tools/box/tests/box-test.py",               # runs the box job tests and the s2 shell tests
)


def repo_files(root=ROOT):
    out = subprocess.run(["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                         capture_output=True, check=True).stdout.decode("utf-8", "replace")
    files = [f for f in out.split("\0") if f]
    return sorted(f for f in set(files) if os.path.isfile(os.path.join(root, f)) and not any(
        p in SKIP_DIRS for p in f.split("/")))


def is_test(path):
    base = path.rsplit("/", 1)[-1]
    return any(fnmatch.fnmatchcase(base, p) for p in TEST_PATTERNS)


def read(root, path):
    try:
        with open(os.path.join(root, path), "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def strip_comments(text):
    """Drop whole-line comments (a line whose first non-blank character is #)."""
    return "\n".join(l for l in text.split("\n") if not l.lstrip().startswith("#"))


def needles(tests):
    """{test path: shortest path suffix that is unique among all test paths}."""
    out = {}
    for t in tests:
        parts = t.split("/")
        for i in range(len(parts) - 1, -1, -1):
            suf = "/".join(parts[i:])
            if sum(1 for o in tests if o == suf or o.endswith("/" + suf)) == 1:
                out[t] = suf
                break
        else:
            out[t] = t
    return out


TOKEN = re.compile(r"[A-Za-z0-9_./-]+")


def tokens(text):
    """The path-like words of a text: letters, digits, dot, underscore, hyphen, slash. A boundary is any other character, so
    xfoo-test.sh is one word and is not foo-test.sh, and "$HERE/foo-test.sh" yields HERE/foo-test.sh."""
    return {t.rstrip(".,") for t in TOKEN.findall(text)}


def names(toks, need, by_base):
    """Every file of by_base (base name -> [paths]) that a word of toks names. A test is named by its needle (the shortest
    unique suffix) or any longer suffix; any other file only by its full path."""
    out = set()
    for tok in toks:
        for p in by_base.get(tok.rsplit("/", 1)[-1], ()):
            n = need.get(p)
            if n is not None:
                if tok == n or tok.endswith("/" + n):
                    out.add(p)
            elif tok == p or tok.endswith("/" + p):
                out.add(p)
    return out


def parse_allowlist(text):
    """([(path, reason)], [errors])."""
    entries, errs = [], []
    for n, line in enumerate(text.split("\n"), 1):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if "|" not in s:
            errs.append("%s:%d: not `path | reason`: %r" % (ALLOWLIST, n, s))
            continue
        path, reason = (x.strip() for x in s.split("|", 1))
        if any(c in path for c in "*?[]{}") or path.endswith("/") or " " in path:
            errs.append("%s:%d: %r is a glob or a directory; only an exact file path is allowed" % (ALLOWLIST, n, path))
        elif len(reason) < 20:
            errs.append("%s:%d: %s: the reason is missing or too short (20 characters at least)" % (ALLOWLIST, n, path))
        else:
            entries.append((path, reason))
    seen = set()
    for p, _ in entries:
        if p in seen:
            errs.append("%s: %s is listed twice" % (ALLOWLIST, p))
        seen.add(p)
    return entries, errs


def analyse(root=ROOT):
    """(tests, wired set, orphans, allowlist errors, stale entries)."""
    files = repo_files(root)
    tests = [f for f in files if is_test(f)]
    need = needles(tests)
    by_base = {}
    for f in files:
        by_base.setdefault(f.rsplit("/", 1)[-1], []).append(f)
    wf_text = "\n".join(read(root, f) for f in files if f.startswith(WORKFLOWS + "/") and f.endswith((".yml", ".yaml")))
    wired = names(tokens(strip_comments(wf_text)), need, by_base)
    for runner, rules in DISCOVERED.items():
        if runner not in wired:
            continue
        text = read(root, runner)
        for d, pat, must in rules:
            if must in text:
                wired |= {t for t in tests if t.startswith(d + "/") and "/" not in t[len(d) + 1:]
                          and fnmatch.fnmatchcase(t.rsplit("/", 1)[-1], pat)}
    # A wired runner names the tests it runs, on a line that is not a comment; a runner it names may run more (box-test.py).
    errs = ["tests/ci/tests_wired.py: RUNNERS lists %s, which is not a file in this repo: remove it" % r for r in RUNNERS if r not in files]
    done = set()
    while True:
        todo = [r for r in RUNNERS if r in wired and r not in done]
        if not todo:
            break
        for r in todo:
            done.add(r)
            wired |= names(tokens(strip_comments(read(root, r))), need, by_base)
    entries, aerrs = parse_allowlist(read(root, ALLOWLIST))
    errs += aerrs
    stale = []
    tset = set(tests)
    for p, _ in entries:
        if p not in tset:
            stale.append("%s: %s is not a test file in this repo (missing, or no TEST_PATTERNS match): remove the entry" % (ALLOWLIST, p))
        elif p in wired:
            stale.append("%s: %s is wired now: remove the entry" % (ALLOWLIST, p))
    allowed = {p for p, _ in entries}
    orphans = [t for t in tests if t not in wired and t not in allowed]
    return tests, wired, orphans, errs + stale, len(allowed & tset)


def main():
    tests, wired, orphans, errs, n_allowed = analyse()
    for o in orphans:
        print("  UNWIRED %s (no workflow, and no wired runner, names it; wire it or add it to %s with a reason)" % (o, ALLOWLIST))
    for e in errs:
        print("  ALLOWLIST " + e)
    print("test files checked: %d, wired: %d, allowlisted: %d, unwired: %d" % (len(tests), len(wired & set(tests)), n_allowed, len(orphans)))
    if len(tests) < 100:
        print("  only %d test files found: the check measured too little" % len(tests), file=sys.stderr)
        return 1
    return 1 if orphans or errs else 0


if __name__ == "__main__":
    sys.exit(main())
