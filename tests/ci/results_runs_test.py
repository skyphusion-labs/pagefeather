#!/usr/bin/env python3
"""tests/ci/results_runs.py and the run-file reading of readme_conformance.py (#2993).
Each check below has a case that must fail, so a gate that cannot go red shows here."""
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CHK = os.path.join(HERE, "results_runs.py")
GEN = os.path.join(HERE, "readme_conformance.py")
fails = 0
RUNS = "docs/results" + "/runs"  # joined, so doc_links.py reads no planted path string
HDR = "| Id | Plan | Date (UTC) | Wrangler | Command | Result |\n| --- | --- | --- | --- | --- | --- |\n"


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def put(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write(text)


def run_file(issue, tag="zz1", result="**3 of 3 expected, 0 unexpected**"):
    return "## Run %s (#%s)\n\nProse.\n\n%s| %s tierx wp | Paid (x) | 2026-12-01 | 4 | `cmd` | %s |\n" % (tag, issue, HDR, tag, result)


BASE_RES = "# Results\n\n" + HDR + "| old tiery wp | Paid (y) | 2026-11-01 | 4 | x | **1 of 1 expected, 0 unexpected** |\n\n## Old section\n\nText.\n"


def mk(root, runs=None):
    shutil.rmtree(os.path.join(root, "docs", "results", "runs"), ignore_errors=True)
    put(root, "docs/results.md", BASE_RES)
    put(root, "tests/ci/results-sections-baseline.txt", "## Old section\n")
    for n, t in (runs or {}).items():
        put(root, "docs/results/runs/" + n, t)


def chk(root, *a):
    p = subprocess.run([sys.executable, "-I", CHK] + list(a) + [root], capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


with tempfile.TemporaryDirectory() as d:
    mk(d, {"2993-first-run.md": run_file(2993)})
    rc, out = chk(d)
    ok("a well formed run file passes", rc == 0)
    for bad, why in (("2993_first.md", "underscore"), ("993x-a.md", "no slug"), ("2993-Upper.md", "upper case"), ("2993-a--b.md", "double hyphen"),
                     ("02993-a.md", "leading zero"), ("12-a.md", "short issue"), ("2993-a.txt", "extension"), ("README.md", "an index")):
        mk(d)
        put(d, "docs/results/runs/" + bad, run_file(2993))
        rc, out = chk(d)
        ok("file name refused: " + why, rc == 1 and bad in out)
    mk(d, {"2993-a.md": run_file(2993).replace("## Run zz1 (#2993)", "Run zz1 (#2993)")})
    rc, out = chk(d)
    ok("a run file with no heading is refused", rc == 1 and "heading" in out)
    mk(d, {"2993-a.md": run_file(2993) + "\n## Second\n"})
    rc, out = chk(d)
    ok("a run file with two sections is refused", rc == 1 and "exactly one" in out)
    mk(d, {"2993-a.md": run_file(2994)})
    rc, out = chk(d)
    ok("a heading that names another issue is refused", rc == 1 and "does not name #2993" in out)
    mk(d, {"2993-a.md": run_file(2993).replace(HDR, "")})
    rc, out = chk(d)
    ok("a run file with no table header is refused", rc == 1)
    mk(d, {"2993-a.md": "## Run (#2993)\n\n" + HDR})
    rc, out = chk(d)
    ok("a run file with no row is refused", rc == 1 and "no row" in out)
    mk(d)
    os.makedirs(os.path.join(d, "docs/results/runs/2993-sub"))
    rc, out = chk(d)
    ok("a sub-folder in the runs folder is refused", rc == 1)
    mk(d)
    put(d, "docs/results.md", BASE_RES + "\n## New appended section\n\nText.\n")
    rc, out = chk(d)
    ok("a new section appended to docs/results.md is refused", rc == 1 and "New appended section" in out)
    mk(d)
    put(d, "docs/results.md", BASE_RES + "\n```\n## Not a heading, inside a fence\n```\n")
    rc, out = chk(d)
    ok("a ## line inside a code fence is not a section", rc == 0)
    mk(d)
    put(d, "docs/results.md", BASE_RES.replace("## Old section\n", ""))
    rc, out = chk(d)
    ok("a removed section is refused", rc == 1 and "is gone" in out)
    mk(d)
    put(d, "docs/results.md", BASE_RES + "| old tiery wp | Paid (y) | 2026-12-02 | 4 | x | **2 of 2 expected, 0 unexpected** |\n")
    rc, out = chk(d)
    ok("a table row appended to docs/results.md (what COLLECT writes) still passes", rc == 0)
    mk(d)
    put(d, "docs/results.md", BASE_RES + "\n## New\n")
    rc, out = chk(d, "--write-baseline")
    rc2, out2 = chk(d)
    ok("--write-baseline accepts the new list", rc == 0 and rc2 == 0)
    rc, out = chk(tempfile.mkdtemp(dir=d))
    ok("a root with no results.md is an error, not a pass", rc != 0)

# readme_conformance reads run files exactly like results.md rows.
README = "# T\n\n<!-- conformance:begin run=zz1 -->\nold\n<!-- conformance:end -->\n"
ROW = "| zz1 tierx wp | Paid (x) | 2026-12-01 | 4 | Main 1234567 | **3 of 3 expected, 0 unexpected** |\n"


def gen(d, *a):
    p = subprocess.run([sys.executable, "-I", GEN] + list(a) + [os.path.join(d, "R.md"), os.path.join(d, "docs", "results.md")],
                       capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr, open(os.path.join(d, "R.md")).read()


with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
    put(a, "R.md", README)
    put(a, "docs/results.md", "# R\n\n" + HDR + ROW)
    gen(a)
    via_results = gen(a)[2]
    put(b, "R.md", README)
    put(b, "docs/results.md", "# R\n\n" + HDR)
    put(b, RUNS + "/2993-x.md", "## X (#2993)\n\n" + HDR + ROW)
    rc, out, text = gen(b)
    ok("a row in a run file feeds the README exactly as the same row in results.md", rc == 0 and text == via_results and "| tierx | Paid (x) | 2026-12-01 | 3 of 3 |" in text)
    rc, out, text = gen(b, "--check")
    ok("--check is green on the generated block", rc == 0)
    put(b, "R.md", README)
    put(b, RUNS + "/2993-x.md", "## X (#2993)\n\n" + HDR + ROW.replace("**3 of 3 expected, 0 unexpected**", "3 passed"))
    rc, out, text = gen(b)
    ok("a row with no bold count in a run file exits 2, as in results.md", rc == 2)
    put(b, RUNS + "/2993-x.md", "## X (#2993)\n\n" + HDR + "| zz1 tierx | Paid (x) | 2026-12-01 | 4 | c | **1 of 1 expected, 0 unexpected** |\n")
    rc, out, text = gen(b)
    ok("a row whose Id has no suite in a run file exits 2", rc == 2)
    put(b, RUNS + "/2993-x.md", "## X (#2993)\n\n" + HDR + "| zz1 tierx wp | Paid (x) | 2026-12-01 | c | **1 of 1 expected, 0 unexpected** |\n")
    rc, out, text = gen(b)
    ok("a row with fewer than 6 cells in a run file exits 2", rc == 2)
    put(b, RUNS + "/2993-x.md", "## X (#2993)\n\n" + HDR + ROW)
    put(b, RUNS + "/2994-y.md", "## Y (#2994)\n\n" + HDR + ROW.replace("zz1", "zz2").replace("3 of 3", "1 of 1"))
    put(b, "R.md", README.replace("run=zz1", "run=zz1,zz2"))
    rc, out, text = gen(b)
    ok("two run files are both read, in file name order", rc == 0 and "zz1" in text and "zz2" in text)

# The conflict proof: two branches from one base, merged in turn.
# The caller's git config must not reach these throwaway repos: a seat that
# signs commits through GIT_CONFIG_COUNT (the lead does) made every merge fail.
GIT_ENV = {k: v for k, v in os.environ.items()
           if not k.startswith(("GIT_CONFIG", "GIT_AUTHOR_", "GIT_COMMITTER_"))}
GIT_ENV.update({"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})


def git(d, *a):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "-C", d] + list(a),
                          capture_output=True, text=True, env=GIT_ENV)


def branch_adds(d, name, rel, text, append):
    git(d, "checkout", "-q", "-b", name, "base")
    p = os.path.join(d, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "a" if append else "w").write(text)
    git(d, "add", "-A")
    return git(d, "commit", "-q", "-m", name).returncode


with tempfile.TemporaryDirectory() as g:
    git(g, "init", "-q", "-b", "main")
    mk(g)
    git(g, "add", "-A")
    git(g, "commit", "-q", "-m", "base")
    git(g, "tag", "base")
    # the old way: both PRs append a section to the end of docs/results.md
    ok("old way: branch one commits", branch_adds(g, "old1", "docs/results.md", "\n## One (#1001)\n\nrun one\n", True) == 0)
    ok("old way: branch two commits", branch_adds(g, "old2", "docs/results.md", "\n## Two (#1002)\n\nrun two\n", True) == 0)
    git(g, "checkout", "-q", "main")
    ok("old way: the first merge is clean", git(g, "merge", "-q", "--no-edit", "old1").returncode == 0)
    ok("old way: the second merge CONFLICTS", git(g, "merge", "-q", "--no-edit", "old2").returncode != 0)
    git(g, "merge", "--abort")
    # the new way: each PR adds its own run file
    ok("new way: branch one commits", branch_adds(g, "new1", RUNS + "/1001-one.md", run_file(1001), False) == 0)
    ok("new way: branch two commits", branch_adds(g, "new2", RUNS + "/1002-two.md", run_file(1002, "zz2"), False) == 0)
    git(g, "checkout", "-q", "-B", "q", "base")
    ok("new way: the first merge is clean", git(g, "merge", "-q", "--no-edit", "new1").returncode == 0)
    ok("new way: the second merge is clean, no rebase", git(g, "merge", "-q", "--no-edit", "new2").returncode == 0)
    rc, out = chk(g)
    ok("new way: the merged tree passes the check", rc == 0)

# #3018: flags the checker does not know are refused, never read as the root.
with tempfile.TemporaryDirectory() as d:
    mk(d)
    for flag in ("--check", "--nope"):
        rc, out = chk(d, flag)
        ok("an unknown flag %s exits 2 with usage, no traceback" % flag,
           rc == 2 and "usage:" in out and "Traceback" not in out)
    p = subprocess.run([sys.executable, "-I", CHK, d, d], capture_output=True, text=True)
    ok("two roots exit 2 with usage", p.returncode == 2 and "usage:" in p.stdout + p.stderr)
    rc, out = chk(os.path.join(d, "missing"))
    ok("a root with no results.md names the file, no traceback",
       rc == 1 and "no docs/results.md" in out and "Traceback" not in out)

print("%d failed" % fails if fails else "all ok")
sys.exit(1 if fails else 0)
