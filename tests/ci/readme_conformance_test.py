#!/usr/bin/env python3
"""tests/ci/readme_conformance.py (#1541): the README block is generated from docs/results.md rows, a hand edit
or a changed row makes --check fail, a STOP row reads "not measured", and a missing row or marker exits 2."""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GEN = os.path.join(HERE, "readme_conformance.py")
fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def run(d, *args):
    p = subprocess.run([sys.executable, "-I", GEN] + list(args) + [os.path.join(d, "R.md"), os.path.join(d, "res.md")],
                       capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


RES = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #9 stock wp | stock | 2026-01-02 | n/a | suite pin wp-dev abc1234 (WP 9.9); x | **5 of 5 expected, 0 unexpected**, skipped 0. |
| #9 tierx wp | Paid (x) | 2026-01-02 | 4 | Main 1234567, engine tag 89abcde, x | **4 expected, 1 unexpected of 5**, skipped 0. 1 LATENCY (#1078). |
| #9 tiery wc and wc-api | Paid (y) | 2026-01-02 | 4 | Main 1234567 | **STOP, not measured.** OURS, #1572. |
| #8 other wp | Paid | 2026-01-01 | 4 | x | **1 of 1 expected, 0 unexpected** |
"""
README = "# T\n\n<!-- conformance:begin run=#9 -->\nold\n<!-- conformance:end -->\n\ntail\n"

with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(RES)
    open(os.path.join(d, "R.md"), "w").write(README)
    rc, out = run(d, "--check")
    ok("--check is RED on a stale block", rc == 1)
    rc, out = run(d)
    text = open(os.path.join(d, "R.md")).read()
    ok("the generator rewrites the block", rc == 0 and "old\n" not in text)
    ok("text outside the markers is kept", text.startswith("# T\n\n") and text.endswith("<!-- conformance:end -->\n\ntail\n"))
    ok("stock comes first and reads as reference", "| stock | stock | 5 of 5 | not run | not run | reference |" in text)
    ok("both count spellings become N of T", "| tierx | Paid (x) | 4 of 5 |" in text)
    ok("a STOP row reads not measured for both suites it names", "| tiery | Paid (y) | not run | not measured | not measured |" in text)
    ok("classes and our issues are linked", "1 latency" in text and "issues/1078)" in text and "ours (data loss)" in text and "issues/1572)" in text)
    ok("rows of another run are left out", "other" not in text)
    ok("build, engine and pins are read from the rows", "Build 1234567, engine 89abcde" in text and "wp-dev abc1234 (WP 9.9)" in text)
    rc, out = run(d, "--check")
    ok("--check is GREEN after the rewrite", rc == 0)
    open(os.path.join(d, "R.md"), "w").write(text.replace("4 of 5", "5 of 5"))
    rc, out = run(d, "--check")
    ok("--check is RED on a hand edit of a cell", rc == 1)
    open(os.path.join(d, "res.md"), "w").write(RES.replace("**4 expected, 1 unexpected of 5**", "4 passed"))
    rc, out = run(d)
    ok("a row with no bold count exits 2", rc == 2)
    open(os.path.join(d, "res.md"), "w").write(RES)
    open(os.path.join(d, "R.md"), "w").write("# no markers\n")
    rc, out = run(d)
    ok("a README with no markers exits 2", rc == 2)
    open(os.path.join(d, "R.md"), "w").write(README.replace("#9", "#7"))
    rc, out = run(d)
    ok("a run tag with no rows exits 2", rc == 2)

# bd1201 (#1572): the optional limit block is generated from rows `| <tag> limit <window> |`, and a hand edit fails --check.
LIMIT_RES = RES + """| #7 limit main 140 w1 | Paid (WfP, b-dosql) | 2026-12-01 | 4 | Main abcdef0, 16 batch creates | **10 of 16 ok, 6 write-loss, 6 resets** |
| #7 limit lazy w1 | Paid (WfP, b-dosql) | 2026-12-02 | 4 | x | **2 of 16 ok, 14 write-loss, 5 resets** |
"""
LIMIT_README = README + "\n<!-- limit:begin run=#7 -->\nold\n<!-- limit:end -->\n"
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(LIMIT_RES)
    open(os.path.join(d, "R.md"), "w").write(LIMIT_README)
    rc, out = run(d, "--check")
    ok("limit: --check is RED on a stale limit block", rc == 1 and "limit block differs" in out)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("limit: the block is generated from the rows (numbers come from results.md)", "| main 140 w1 | Paid (WfP, b-dosql) | 2026-12-01 | 10 of 16 | 6 | 6 |" in got and "| lazy w1 |" in got)
    rc, out = run(d, "--check")
    ok("limit: --check is green after the rewrite", rc == 0)
    open(os.path.join(d, "R.md"), "w").write(got.replace("10 of 16", "16 of 16"))
    rc, out = run(d, "--check")
    ok("limit: a hand edit of a number fails --check", rc == 1)
    open(os.path.join(d, "res.md"), "w").write(LIMIT_RES.replace("**10 of 16 ok, 6 write-loss, 6 resets**", "**ten of sixteen**"))
    open(os.path.join(d, "R.md"), "w").write(LIMIT_README)
    rc, out = run(d)
    ok("limit: a row whose result is not the three counts exits 2", rc == 2)
    open(os.path.join(d, "res.md"), "w").write(RES)
    rc, out = run(d)
    ok("limit: a limit block with no rows exits 2", rc == 2)

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
