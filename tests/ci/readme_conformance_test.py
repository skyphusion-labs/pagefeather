#!/usr/bin/env python3
"""tests/ci/readme_conformance.py (#1541): the README block is generated from docs/results.md rows, a hand edit
or a changed row makes --check fail, a STOP row reads "not measured", and a missing row or marker exits 2."""
import json
import re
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
    ok("stock comes first and reads as reference", "| stock | stock | 2026-01-02 | 5 of 5 | not measured | not measured | reference |" in text)
    ok("both count spellings become N of T", "| tierx | Paid (x) | 2026-01-02 | 4 of 5 |" in text)
    ok("a STOP row reads not measured for both suites it names", "| tiery | Paid (y) | not measured | not measured | not measured | not measured |" in text)
    ok("classes and our issues are linked", "1 latency" in text and "issues/1078)" in text and "ours (data loss)" in text and "issues/1572)" in text)
    ok("rows of another run are left out", "other" not in text)
    ok("the run, its date and build are read from the rows", "Pagefeather: run #9, 2026-01-02, build 1234567" in text and "Stock: run #9" not in text)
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

# bl1203 (#1683): several runs in one block. Stock from the older run, the rest from the newer run; a `, repeat` row
# is the cell; a NOT RUN row, or no row, reads "not measured"; M comes from the row as given; a zero OURS is not ours.
MULTI = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #5 stock wp | stock | 2026-01-01 | n/a | x | **5 of 5 expected, 0 unexpected**, skipped 0. |
| #5 stock wc-api | stock | 2026-01-01 | n/a | x | **7 of 8 expected, 1 unexpected** |
| #5 old wp | Paid (old) | 2026-01-01 | 4 | Main aaaaaaa | **1 expected, 4 unexpected of 5**. 4 OURS (#5000). |
| #6 old wp | Paid (old) | 2026-01-02 | 4 | Main bbbbbbb | **NOT RUN, no result.** The seed refused. |
| #6 old wp, repeat | Paid (old) | 2026-01-03 | 4 | Main ccccccc | **5 expected, 0 unexpected of 5**, skipped 0. 0 OURS. |
| #6 old wc-api | Paid (old) | 2026-01-02 | 4 | Main bbbbbbb | **240 expected, 2 unexpected, 2 skipped of 244.** Stock 7 of 8 (#5 stock). 2 OPEN. Raw: `docs/results-raw/bl1203/old/`. |
| #6 new wp | Paid (new) | 2026-01-02 | 4 | Main bbbbbbb | **NOT RUN, no result.** |
"""
MULTI_README = "# T\n\n<!-- conformance:begin run=#5,#6 -->\nold\n<!-- conformance:end -->\n"
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(MULTI)
    open(os.path.join(d, "R.md"), "w").write(MULTI_README)
    rc, out = run(d, "--check")
    ok("multi: --check is RED on a stale block", rc == 1)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("multi: stock cells come from the older run", "| stock | stock | 2026-01-01 | 5 of 5 | not measured | 7 of 8 | reference |" in got)
    ok("multi: the repeat row is the cell, over the NOT RUN first row", "| old | Paid (old) | 2026-01-03 | 5 of 5 | not measured | 240 of 244 (2026-01-02) |" in got)
    ok("multi: M is the row's own total and a zero OURS is not ours", "240 of 244" in got and "ours (data loss)" not in got and "2 unexplained" in got)
    ok("multi: a NOT RUN row with no repeat reads not measured", "| new | Paid (new) | not measured | not measured | not measured | not measured | none |" in got)
    ok("multi: the older run's own rows are not used where a newer run has the tier", "1 of 5" not in got and "#5000" not in got)
    ok("multi: the line names both runs and links the classification", "Stock: run #5, 2026-01-01" in got and "Pagefeather: run #6" in got and "build ccccccc" not in got and "[classification](docs/results-raw/bl1203/README.md)" in got)
    rc, out = run(d, "--check")
    ok("multi: --check is GREEN after the rewrite", rc == 0)
    open(os.path.join(d, "R.md"), "w").write(got.replace("240 of 244", "244 of 244"))
    rc, out = run(d, "--check")
    ok("multi: a hand edit of a cell fails --check", rc == 1)
    open(os.path.join(d, "R.md"), "w").write(MULTI_README.replace("#5,#6", "#5,#4"))
    rc, out = run(d)
    ok("multi: a listed run with no rows exits 2", rc == 2)

# The OURS count leads the class cell: "All 3 are OURS" (wp) and "60 OURS" (wc) add to "63 ours (data loss)".
OURS_RES = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #4 stock wp | stock | 2026-01-01 | n/a | x | **5 of 5 expected, 0 unexpected** |
| #4 bd wp | Paid (bd) | 2026-01-01 | 4 | x | **2 expected, 3 unexpected of 5**. All 3 are OURS (#1572). |
| #4 bd wc | Paid (bd) | 2026-01-01 | 4 | x | **1 expected, 9 unexpected of 10**. 60 OURS (#1572), 15 LATENCY (#1078), 39 OPEN, 11 SUITE; 0 OURS-new. |
"""
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(OURS_RES)
    open(os.path.join(d, "R.md"), "w").write(README.replace("#9", "#4"))
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("ours: the OURS count (3 + 60) leads the class cell", "| 63 ours (data loss); 11 suite; 15 latency; 39 unexplained;" in got)

MED_RES = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3 stock wp | stock | 2026-01-01 | n/a | x | **5 of 5 expected, 0 unexpected** |
| #3 ap wp | Paid (ap) | 2026-01-01 | 4 | Main ddddddd | **median 20.5 of 22 over 6 runs (17 to 22).** 9 LATENCY (#2083). |
"""
# cf1209 (#2068): an arm run several times keeps every run; the cell is the median and the range, never one run.
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(MED_RES)
    open(os.path.join(d, "R.md"), "w").write(README.replace("#9", "#3"))
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("median: the cell is the median and the range of the runs", rc == 0 and "| ap | Paid (ap) | 2026-01-01 | median 20.5 of 22 (6 runs, 17 to 22) | not measured | not measured | 9 latency; [#2083]" in got)
    open(os.path.join(d, "res.md"), "w").write(MED_RES.replace("median 20.5 of 22 over 6 runs (17 to 22)", "median 20.5 of 22 over 6 runs"))
    rc, out = run(d)
    ok("median: a median with no range is not a result (exit 2)", rc == 2)

# rc1212 (#2232): word tags, a tier filter `tag:prefix`, a `serial` non-suite row, a plan `As above`, a backtick
# around the build sha, and a raw-dir link that falls back to an earlier tag.
W = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #2 stock wp | stock | 2026-01-01 | n/a | x | **5 of 5 expected, 0 unexpected** |
| #2 other wp | Paid (other) | 2026-01-01 | 4 | Main 9999999 | **1 of 1 expected, 0 unexpected** |
| rc-b1 aa serial | Paid (aa, eastus) | 2026-01-02 | 4 | Main `5c54b93d`, 10 rounds | **10 rounds, no suite.** |
| rc-b1 aa wp | As above | 2026-01-02 | 4 | wp arm | **19 expected, 3 unexpected of 22**, skipped 0. 3 LATENCY. |
| rc-b1 aa wc | As above | 2026-01-02 | 4 | wc arm | **193 expected, 36 unexpected of 229**. Raw: `docs/results-raw/cf1209/`. |
| rc-b2 bb wp | Paid (bb) | 2026-01-03 | 4 | wp arm | **22 expected, 0 unexpected of 22** |
| rc-b2 bb wc | As above | 2026-01-03 | 4 | wc arm | **192 expected, 34 unexpected of 229** |
"""
WREADME = "# T\n\n<!-- conformance:begin run=#2:stock,rc-b1,rc-b2 -->\nold\n<!-- conformance:end -->\n"
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(W)
    open(os.path.join(d, "R.md"), "w").write(WREADME)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("rc1212: a word tag is accepted (1)", rc == 0 and "| aa | Paid (aa, eastus) |" in got and "| bb | Paid (bb) |" in got)
    ok("rc1212: a tier filter reads only the matching tier of that tag (2)", "| stock | stock | 2026-01-01 | 5 of 5 |" in got and "other" not in got)
    ok("rc1212: a serial row is skipped, not fatal (3)", rc == 0 and "serial" not in got)
    ok("rc1212: As above takes the plan of the row before it, a skipped serial row included (3, 4)", "| aa | Paid (aa, eastus) | 2026-01-02 | 19 of 22 | 193 of 229 | not measured |" in got and "| bb | Paid (bb) | 2026-01-03 | 22 of 22 | 192 of 229 |" in got)
    ok("rc1212: the raw link falls back to an earlier tag, newest first (6)", "[classification](docs/results-raw/cf1209/README.md)" in got)
    rc, out = run(d, "--check")
    ok("rc1212: --check is GREEN after the rewrite", rc == 0)

# The serial row holds the Main sha here, so it is not a suite row: put the sha on a suite row to test the build regex.
W5 = W.replace("| wp arm | **19 expected", "| Main `5c54b93d`, wp arm | **19 expected")
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(W5)
    open(os.path.join(d, "R.md"), "w").write(WREADME)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("rc1212: the build in backticks becomes the build (5)", "Pagefeather: run rc-b1, 2026-01-02, build 5c54b93d" in got)

# The build in a skipped serial row still shows in the footer of its tag.
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(W)
    open(os.path.join(d, "R.md"), "w").write(WREADME)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("rc1212: the build of a skipped serial row is in the footer of its tag", rc == 0 and "Pagefeather: run rc-b1, 2026-01-02, build 5c54b93d" in got)

# Bad input still dies.
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "R.md"), "w").write(WREADME)
    open(os.path.join(d, "res.md"), "w").write(W.replace("| rc-b1 aa serial | Paid (aa, eastus) |", "| rc-b1 aa serial | As above |"))
    rc, out = run(d)
    ok("rc1212: As above with no row before it exits 2 (4)", rc == 2 and "As above" in out)
    open(os.path.join(d, "res.md"), "w").write(W)
    open(os.path.join(d, "R.md"), "w").write(WREADME.replace("#2:stock", "#2:nosuchtier"))
    rc, out = run(d)
    ok("rc1212: a tier filter that matches no row exits 2 (2)", rc == 2 and "tier starting nosuchtier" in out)
    open(os.path.join(d, "R.md"), "w").write(WREADME.replace("rc-b2", "Rc_B2"))
    rc, out = run(d)
    ok("rc1212: a malformed tag is not a marker, exit 2 (1)", rc == 2)

# #3133 (round cqx83u): an unclassified failure never reads "none", and a column with different totals says so.
R3 = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #7 stock wp | stock | 2026-01-01 | n/a | x | **22 of 22 expected, 0 unexpected**, skipped 0. |
| #8 tierx wp | Paid (x) | 2026-01-02 | 4 | Main 1234567 | **79 expected, 39 unexpected of 118**, skipped 0. |
| #8 tierx wc | Paid (x) | 2026-01-02 | 4 | Main 1234567 | **214 expected, 15 unexpected of 229**, skipped 0. 5 SUITE, 10 LATENCY. |
| #6 tierx wc-api | Paid (x) | 2026-01-01 | 4 | Main 7654321 | **213 expected, 1 unexpected of 214**, skipped 0. 1 OPEN. |
| #8 tiery wp | Paid (y) | 2026-01-02 | 4 | Main 1234567 | **5 expected, 0 unexpected of 5**, skipped 0. |
"""
R3_README = "# T\n\n<!-- conformance:begin run=#7,#6,#8 -->\nold\n<!-- conformance:end -->\n"
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(R3)
    open(os.path.join(d, "R.md"), "w").write(R3_README)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("3133: a row with unexpected tests and no class reads N unclassified, never none", rc == 0 and "| tierx | Paid (x) | 2026-01-02 | 79 of 118 | 214 of 229 | 213 of 214 | 39 unclassified; 1 suite" not in got and "39 unclassified" in got)
    ok("3133: the classed failures of the same tier are still counted as classed", "5 suite; 10 latency; 1 unexplained; 39 unclassified" in got)
    ok("3133: a tier with no unexpected test still reads none", "| tiery | Paid (y) | 2026-01-02 | 5 of 5 | not measured | not measured | none |" in got)
    ok("3133: a column whose totals differ is named as not like for like", "Not like for like, WordPress: the totals differ (stock 22; tierx 118; tiery 5)" in got)
    ok("3133: a column whose totals agree is not named", "Not like for like, WooCommerce" not in got)
    ok("3133: a tier whose cells come from two runs says so", "tierx mixes runs: wp from #8, wc from #8, wc-api from #6." in got)
    rc, out = run(d, "--check")
    ok("3133: --check is GREEN on the generated block", rc == 0)
    open(os.path.join(d, "res.md"), "w").write(R3.replace("39 unexpected", "0 unexpected"))
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("3133: with no unexpected test the unclassified part is gone (the guard can go red both ways)", "unclassified" not in got)

# #4731: two regions of one setup are one row. The newest result wins, an older cell carries its date, and the region stays readable.
TWO = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #2 aa wp | Paid (aa, Azure eastus) | 2026-01-02 | 4 | x | **19 expected, 3 unexpected of 22** |
| #2 aa wc | Paid (aa, Azure eastus) | 2026-01-02 | 4 | x | **171 expected, 58 unexpected of 229** |
| #3 aa wp | Paid (aa, Azure eastus2) | 2026-01-09 | 4 | x | **103 expected, 15 unexpected of 118** |
| #3 bb wp | Paid (bb, Azure eastus2) | 2026-01-09 | 4 | x | **5 expected, 0 unexpected of 5** |
| #3 bb wc | Paid (bb, Azure eastus2) | 2026-01-09 | 4 | x | **6 expected, 0 unexpected of 6** |
"""
TWO_README = "# T\n\n<!-- conformance:begin run=#2,#3 -->\nold\n<!-- conformance:end -->\n"
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(TWO)
    open(os.path.join(d, "R.md"), "w").write(TWO_README)
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("4731: two regions of one setup are one row, the region is not in its name", rc == 0 and got.count("\n| aa |") == 1 and "| aa | Paid (aa, Azure) |" in got)
    ok("4731: the newest result wins and an older cell of the row shows its date", "| aa | Paid (aa, Azure) | 2026-01-09 | 103 of 118 | 171 of 229 (2026-01-02) | not measured |" in got and "19 of 22" not in got)
    ok("4731: a row whose cells share the newest date shows no date", "| bb | Paid (bb, Azure) | 2026-01-09 | 5 of 5 | 6 of 6 | not measured |" in got)
    ok("4731: the region of each result stays readable", "Azure region of the MySQL server: aa: WordPress eastus2, WooCommerce eastus; bb: eastus2." in got)
    ok("4731: a dated cell still counts in the like for like rule", "Not like for like, WordPress: the totals differ (aa 118; bb 5)" in got
       and "Not like for like, WooCommerce: the totals differ (aa 229; bb 6)" in got)
    rc, out = run(d, "--check")
    ok("4731: --check is green on the merged block", rc == 0)
    open(os.path.join(d, "R.md"), "w").write(got.replace(" (2026-01-02)", ""))
    ok("4731: --check is RED when the date is taken out by hand", run(d, "--check")[0] == 1)
    open(os.path.join(d, "res.md"), "w").write(TWO.replace("| 2026-01-02 |", "| early January |"))
    rc, out = run(d)
    ok("4731: a counted row with no ISO date exits 2", rc == 2 and "date" in out)

# #4731: a row whose results are all old shows its own date, beside a row with new results.
AGE = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #2 old wp | Paid (old) | 2026-01-02 | 4 | x | **19 expected, 3 unexpected of 22** |
| #2 old wc | Paid (old) | 2026-01-02 | 4 | x | **171 expected, 58 unexpected of 229** |
| #2 none wp | Paid (none) | 2026-01-02 | 4 | x | **NOT RUN, no box.** |
| #3 new wp | Paid (new) | 2026-01-09 | 4 | x | **5 expected, 0 unexpected of 5** |
"""
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(AGE)
    open(os.path.join(d, "R.md"), "w").write("# T\n\n<!-- conformance:begin run=#2,#3 -->\nold\n<!-- conformance:end -->\n")
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("4731: the table has a Measured column after Plan", rc == 0 and "| Tier | Plan | Measured | WordPress |" in got)
    ok("4731: a row whose results are all old shows its own date, beside a new row", "| old | Paid (old) | 2026-01-02 | 19 of 22 | 171 of 229 | not measured |" in got
       and "| new | Paid (new) | 2026-01-09 | 5 of 5 |" in got)
    ok("4731: a row with no count reads not measured in Measured", "| none | Paid (none) | not measured | not measured | not measured | not measured |" in got)
    ok("4731: the line under the table says what Measured is, and says nothing of cell dates when there is none",
       "\nMeasured: the date of the newest result in the row.\n" in got and "A date in a cell" not in got)
    open(os.path.join(d, "R.md"), "w").write(got.replace("| 2026-01-02 |", "| 2026-01-09 |"))
    ok("4731: --check is RED when a Measured date is changed by hand", run(d, "--check")[0] == 1)

# #4731: a replaced row can be the only one that cites the classification; it stays linked, and the stock raw folder does not take its place.
LINK = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #1 stock wp | stock | 2026-01-01 | n/a | x | **5 of 5 expected, 0 unexpected**. Raw: `docs/results-raw/cf1209/`. |
| #2 aa wp | Paid (aa, Azure eastus) | 2026-01-02 | 4 | x | **4 expected, 1 unexpected of 5**. 1 OPEN. Raw: `docs/results-raw/rc1212/`. |
| #2 bd wp | Paid (bd) | 2026-01-02 | 4 | x | **4 expected, 1 unexpected of 5**. 1 OPEN. |
| #3 aa wp | Paid (aa, Azure eastus2) | 2026-01-09 | 4 | x | **5 expected, 0 unexpected of 5** |
"""
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(LINK)
    open(os.path.join(d, "R.md"), "w").write("# T\n\n<!-- conformance:begin run=#1:stock,#2,#3 -->\nold\n<!-- conformance:end -->\n")
    rc, out = run(d)
    got = open(os.path.join(d, "R.md")).read()
    ok("4731: the classification link stays on the run's own page, not on the stock raw folder", rc == 0 and "[classification](docs/results-raw/rc1212/README.md)" in got)

# #3215: the README block links the failing-test file of the newest round that has one, by name only, and never a symlink.
RF = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #9 tierx wp | Paid (x) | 2026-01-02 | 4 | Main `1234567`, box `cq7k2mp-b01`, mode round | **4 expected, 1 unexpected of 5**, skipped 0. |
"""
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "res.md"), "w").write(RF)
    open(os.path.join(d, "R.md"), "w").write("# T\n\n<!-- conformance:begin run=#9 -->\nold\n<!-- conformance:end -->\n")
    fd = os.path.join(d, "results", "failures")
    rc, out = run(d)
    ok("3215: no failing-test file, no link", rc == 0 and "failing tests" not in open(os.path.join(d, "R.md")).read())
    os.makedirs(fd)
    open(os.path.join(fd, "cq7k2m.md"), "w").write("x")
    rc, out = run(d)
    ok("3215: a failing-test file of the round is linked", rc == 0 and "[failing tests](docs/results/" + "failures/cq7k2m.md)" in open(os.path.join(d, "R.md")).read())
    rc, out = run(d, "--check")
    ok("3215: --check is green on the linked block", rc == 0)
    os.remove(os.path.join(fd, "cq7k2m.md"))
    rc, out = run(d, "--check")
    ok("3215: --check is RED when the linked file is gone", rc == 1)
    os.symlink("/etc/hostname", os.path.join(fd, "cq7k2m.md"))
    rc, out = run(d)
    ok("3215: a symlink is not a failing-test file", rc == 0 and "failing tests" not in open(os.path.join(d, "R.md")).read())

# #4079: a failed box never replaces an earlier result; the block says so. #4218: a release build is named.
with tempfile.TemporaryDirectory() as d:
    rp, sp = os.path.join(d, "R.md"), os.path.join(d, "res.md")
    fx = "| #9 T1 wp | Paid (t1) | 2026-02-0%d | n/a | %s `%s`, box `cq%sp-b01` | %s |\n"
    good = fx % (1, "Release v0.7.2", "11111111", "aaaa", "**7 expected, 1 unexpected of 8**, skipped 0.")
    bad = fx % (2, "Main", "22222222", "bbbb", "**STOP, box failed: JOB_FAILED; 1 expected, 0 unexpected of 1 seen.**")
    def block_of(rows, tags="#9"):
        open(rp, "w").write("<!-- conformance:begin run=%s -->\nx\n<!-- conformance:end -->\n" % tags)
        open(sp, "w").write("| Id | Plan | Date (UTC) | Wrangler | Command | Result |\n| --- | --- | --- | --- | --- | --- |\n" + rows)
        rc, out = run(d)
        return open(rp).read() if rc == 0 else "rc %d %s" % (rc, out)
    said = "T1, Paid (t1): a later run did not end cleanly, so these results are from an earlier run: WordPress (box failed: JOB_FAILED; 1 expected, 0 unexpected of 1 seen)."
    b = block_of(good + bad)
    ok("4079: a later failed box keeps the earlier result and says so", "| 7 of 8 |" in b and said in b and "22222222" not in b)
    ok("4079: the same across two run tags", "| 7 of 8 |" in block_of(good + bad.replace("#9 ", "#10 "), "#9,#10") and said in open(rp).read())
    b = block_of(bad + good)
    ok("4079: a good run after a failed one has no such line", "| 7 of 8 |" in b and "a later run did not end cleanly" not in b)
    b = block_of(bad)
    ok("4079: a box that only ever failed reads not measured", "| T1 | Paid (t1) | not measured | not measured |" in b and "a later run did not end cleanly" not in b)
    b = block_of(bad + bad.replace("22222222", "33333333").replace("02-02", "02-03"))
    ok("4225: when every run failed, the footer names the newest", "33333333" in b and "22222222" not in b)
    b = block_of(good.replace("v0.7.2", "v\uff10.7.2")) + block_of(good.replace("v0.7.2", "v" + "9" * 60 + ".7.2"))
    ok("4225: an odd release number is not copied", "\uff10" not in b and "9" * 60 not in b)
    b = block_of(good + bad.replace("JOB_FAILED; 1 expected", "X [click](https://example.invalid) <img src=x>; 1 expected"))
    ok("4227: free text in a failed cell is not copied to the README", b and "example.invalid" not in b and "<img" not in b)
    main1 = fx % (1, "Main", "44444444", "dddd", "**5 expected, 3 unexpected of 8**, skipped 0.")
    rel2 = good.replace("02-01", "02-02")
    for name, b in (("one run tag", block_of(main1 + rel2)), ("two run tags", block_of(main1 + rel2.replace("#9 ", "#10 "), "#9,#10"))):
        ok("a later release never replaces main, " + name, "| 5 of 8 |" in b and "44444444" in b and "v0.7.2" not in b)
    b = block_of(main1 + rel2.replace("**7 expected, 1 unexpected of 8**, skipped 0.", "**STOP, box failed: JOB_FAILED.**"))
    ok("a failed release says nothing about main", "| 5 of 8 |" in b and "a later run did not end cleanly" not in b)
    norun = main1.replace("**5 expected, 3 unexpected of 8**, skipped 0.", "**NOT RUN, no box.**")
    ok("4272: a main row that did not run hides no release, either order", all("| 7 of 8 |" in block_of(x) for x in (norun + rel2, rel2 + norun)))
    ok("4272: alone it reads not measured", "| T1 | Paid (t1) | not measured | not measured |" in block_of(norun))
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "conformance", "round"))
    import results as RR
    ok_cell = "**5 expected, 3 unexpected of 8**, skipped 0."
    for res, word in (("**NOT RUN, deadline: the box was removed at its deadline without being read.**", "deadline"),
                      ("**NOT RUN, arm cut by the 14400 s time cap.**", "arm cut by the 14400 s time cap"),
                      ("**NOT RUN, arm cut by the 14400 s time cap; 2 expected, 6 unexpected of 8 seen.**", "arm cut by the 14400 s time cap; 2 expected, 6 unexpected of 8 seen"),
                      ("**NOT RUN, aborted: cqaaaap-b01 JOB_FAILED.**", "aborted: cqaaaap-b01 JOB_FAILED")):
        ok("4273: a form COLLECT writes: " + word, any(re.fullmatch(f, res) for f in RR._RESULT))
        late = main1.replace("44444444", "55555555").replace("02-01", "02-03").replace(ok_cell, res)
        want = "a later run did not end cleanly, so these results are from an earlier run: WordPress (%s)." % word
        for name, b in (("", block_of(main1 + late)), (", a release between", block_of(main1 + rel2 + late)), (", two run tags", block_of(main1 + late.replace("#9 ", "#10 "), "#9,#10"))):
            ok("4273: %s keeps the earlier result and says so%s" % (word, name), "| 5 of 8 |" in b and want in b and "55555555" not in b)
        ok("4273: %s alone reads not measured" % word, "| T1 | Paid (t1) | not measured | not measured |" in block_of(late))
        b = block_of(late.replace("02-03", "01-01") + main1)
        ok("4273: %s before a good run leaves no line" % word, "| 5 of 8 |" in b and "did not end cleanly" not in b)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import readme_conformance as RC
    ok("4281: the forms are the STOP and NOT RUN forms of results.py, no more and no fewer", sorted(RC.UNCLEAN) == sorted(f for f in RR._RESULT if re.match(r"\\\*\\\*(STOP|NOT RUN)", f)))
    for res in ("**STOP, deadline: the box was removed at its deadline without being read.**", "**NOT RUN, box failed: JOB_FAILED.**", "**STOP, aborted: cqaaaap-b01 X.**",
                "**STOP, box failed: JOB_FAILED: some lower words.**", "**NOT RUN, arm cut by the 9000 s time cap: it was slow.**",
                "**NOT RUN, aborted: cqaaaap-b01 JOB_FAILED: the canary stopped.**", "**NOT RUN, aborted: cqaaaap-b01 JOB_FAILED.** [x](https://example.invalid)"):
        b = block_of(main1 + main1.replace("02-01", "02-03").replace(ok_cell, res))
        ok("4281: other words blank the cell: " + res, "| T1 | Paid (t1) | not measured | not measured |" in b and "did not end cleanly" not in b and "example.invalid" not in b)
    b = block_of(main1 + "".join(main1.replace("02-01", d).replace(ok_cell, r) for d, r in (
        ("02-02", "**NOT RUN, no box.**"), ("02-03", "**NOT RUN, deadline: the box was removed at its deadline without being read.**"))))
    ok("4281: no line under a cell that has no count", "| T1 | Paid (t1) | not measured | not measured |" in b and "did not end cleanly" not in b)
    b = block_of(main1 + main1.replace("02-01", "02-03").replace(ok_cell, "**NOT RUN, no result.** The seed refused."))
    ok("4273: a hand-written NOT RUN row still blanks the cell", "| T1 | Paid (t1) | not measured | not measured |" in b)
    b = block_of(main1 + main1.replace("02-01", "02-03").replace(ok_cell, "**NOT RUN, aborted: <img src=x> [a](https://example.invalid).**"))
    ok("4273: free text in such a cell is not copied", "<img" not in b and "example.invalid" not in b)
    b = block_of(main1 + rel2 + bad.replace("02-02", "02-03"))
    ok("a later failed main is still named", "| 5 of 8 |" in b and "a later run did not end cleanly" in b)
    ok("4218: the footer names the release", "build 11111111 (v0.7.2)" in block_of(good))

# #4731: the failure column counts the names of the committed failure list against the pinned baseline, for each suite and setup.
NB_DATA = {"rule": {"repeats": 5, "text": ["x"]}, "pinned_rounds": [{"tag": "cqaaaa", "main": "a" * 40}],
           "suite_shas": {"wordpress": "b" * 40, "woocommerce": "c" * 40}, "wordpress_version": "7.2",
           "suites": {"wp": [{"name": "off.js > off", "class": "by-design", "kinds": ["p-approach-a"], "issue": 1, "doc": {"file": "docs/" + "a.md", "text": "Pagefeather turns this feature off."}},
                             {"name": "old.js > old", "class": "known", "kinds": ["p-approach-a"], "issue": 2},
                             {"name": "flaky.js > flaky", "class": "unstable", "kinds": ["p-approach-a"], "failed": 2, "arms": 3, "issue": 3},
                             {"name": "other.js > other", "class": "known", "kinds": ["w-kind-a"], "issue": 4}],
                      "wc": [], "wc-api": []}}
NAMED = """| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #9 T1 wp | Paid (t1) | 2026-02-01 | n/a | Main `1234567`, box `cqbbbbp-b01`, mode round, SITE_KIND approach-a, ARMS wp wc wc-api | **4 expected, 6 unexpected of 10**, skipped 0. |
| #9 T1 wc | Paid (t1) | 2026-02-01 | n/a | Main `1234567`, box `cqbbbbp-b01`, mode round, SITE_KIND approach-a, ARMS wp wc wc-api | **8 expected, 2 unexpected of 10**, skipped 0. 2 LATENCY (#1078). |
| #9 T1 wc-api | Paid (t1) | 2026-02-01 | n/a | Main `1234567`, box `cqbbbbp-b01`, mode round, SITE_KIND approach-a, ARMS wp wc wc-api | **10 expected, 0 unexpected of 10**, skipped 0. |
"""
LIST = ("# Failing tests of round cqbbbb: date 2026-02-01, main " + "d" * 40 + ", mode round, form 2\n"
        "## p-approach-a wp: READ, 5 named, 1 unreadable, recording unknown\n- `flaky.js > flaky`\n- `fresh.js > fresh`\n- `off.js > off`\n- `old.js > old`\n- `other.js > other`\n"
        "## p-approach-a wc-api: READ, 0 named, 0 unreadable, recording unknown\n")
with tempfile.TemporaryDirectory() as d:
    rp, sp, bp = os.path.join(d, "R.md"), os.path.join(d, "res.md"), os.path.join(d, "base.json")
    fd = os.path.join(d, "results", "failures")
    os.makedirs(fd)
    with open(bp, "w") as f:
        json.dump(NB_DATA, f)

    def named(rows=NAMED, listing=LIST):
        with open(rp, "w") as f:
            f.write("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n")
        with open(sp, "w") as f:
            f.write(rows)
        with open(os.path.join(fd, "cqbbbb.md"), "w") as f:
            f.write(listing)
        rc, out = run(d, "--baseline", bp)
        with open(rp) as f:
            return rc, f.read(), out

    rc, got, out = named()
    ok("4731: the names of the list are counted by class; a name known on another kind is new",
       rc == 0 and "WordPress: 1 by design, 1 known, 1 unstable, 2 new, 1 with no readable name<br>" in got)
    ok("4731: a suite with no section says so and keeps the classes and the bug of its row",
       "<br>WooCommerce: no name list; 2 latency; [#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078)<br>" in got)
    ok("4731: a suite with no failed test reads zero of each", "<br>WooCommerce REST API: 0 by design, 0 known, 0 unstable, 0 new |" in got)
    ok("4731: the line under the table says what the counts are", "tests/ci/name_baseline.json" in got)
    rc, got, out = named(listing=LIST.replace("5 named, 1 unreadable", "5 named, 0 unreadable"))
    ok("4731: a list that does not add up to its row is no list", rc == 0 and "WordPress: no name list; 6 unclassified<br>" in got)
    rc, got, out = named(listing="")
    ok("4731: an empty placeholder is no list", rc == 0 and "; no name list |" in got and "WordPress:" not in got)
    rc, got, out = named(listing=LIST.replace("- `old.js > old`\n", ""))
    ok("4731: a list the strict reader refuses exits 2", rc == 2)
    rc, got, out = named(listing=LIST.replace("round cqbbbb", "round cqcccc"))
    ok("4731: a list of another round exits 2", rc == 2)
    with open(bp, "w") as f:
        f.write("{}")
    rc, got, out = named()
    ok("4731: a baseline the reader refuses exits 2", rc == 2)
    rc, got, out = named(rows=NAMED.replace("SITE_KIND approach-a, ", ""), listing="x")
    ok("4731: a setup with no list at all says so once", rc == 0 and "6 unclassified; 2 latency" not in got and "; no name list |" in got and "WordPress:" not in got)

# #4731, review of PR 4762: a row that is not measured keeps what it says, one row for two suites is one line, and the legend is not a verdict.
with tempfile.TemporaryDirectory() as d:
    rp, sp, bp = os.path.join(d, "R.md"), os.path.join(d, "res.md"), os.path.join(d, "base.json")
    fd = os.path.join(d, "results", "failures")
    os.makedirs(fd)
    with open(bp, "w") as f:
        json.dump(NB_DATA, f)
    with open(os.path.join(fd, "cqbbbb.md"), "w") as f:
        f.write(LIST)

    def cell_of(wc_rows):
        with open(rp, "w") as f:
            f.write("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n")
        with open(sp, "w") as f:
            f.write("\n".join(NAMED.splitlines()[:3]) + "\n" + wc_rows)
        rc, out = run(d, "--baseline", bp)
        with open(rp) as f:
            return rc, f.read()

    head = "Paid (t1) | 2026-02-01 | n/a | x | "
    rc, got = cell_of("| #9 T1 wc | " + head + "**STOP, not measured.** OURS, #1572. |\n"
                      "| #9 T1 wc-api | " + head + "**STOP, box failed: JOB_FAILED; 103 expected, 15 unexpected of 118 seen.** |\n")
    ok("4731: a suite that is not measured keeps the class and the bug its STOP row names",
       rc == 0 and "<br>WooCommerce: not measured; ours (data loss); [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)<br>"
       "WooCommerce REST API: not measured; 15 unclassified |" in got)
    rc, got = cell_of("| #9 T1 wc and wc-api | " + head + "**8 expected, 7 unexpected of 15**, skipped 0. 5 SUITE (#1078). |\n")
    ok("4731: one row for two suites prints its classes once",
       rc == 0 and got.count("5 suite") == 1 and "<br>WooCommerce and WooCommerce REST API: no name list; 5 suite; 2 unclassified; [#1078](" in got)
    rc, got = cell_of("| #9 T1 wc and wc-api | " + head + "**STOP, not measured.** OURS, #1572. |\n")
    ok("4731: one STOP row for two suites is one line", got.count("ours (data loss)") == 1 and "<br>WooCommerce and WooCommerce REST API: not measured; ours" in got)
    ok("4731: the line under the table says the counts are not the round verdict", "These counts are not the round verdict." in got)
    ok("4731: the line under the table says when a list is not used", "no committed list of failed names that adds up to the row" in got)

# #4731 with #4658: the counts depend on the baseline, so a PR that changes an entry must also commit the new table, and `name_baseline.py --alone`
# must admit that generated block and nothing else of README.md. Runs from the commit that brings check_alone (PR 4742).
import copy  # noqa: E402
sys.path.insert(0, HERE)
import name_baseline as NBL  # noqa: E402
ok("4731: name_baseline has check_alone, so the tests of it run", hasattr(NBL, "check_alone"))
if hasattr(NBL, "check_alone"):
    with tempfile.TemporaryDirectory() as d:
        def put(path, text):
            full = os.path.join(d, *path.split("/"))
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "w") as f:
                f.write(text)

        def git(*args):
            return subprocess.run(["git", "-C", d, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false"] + list(args),
                                  capture_output=True, text=True, check=True).stdout.strip()

        def generate():
            subprocess.run([sys.executable, "-I", GEN, "--baseline", os.path.join(d, "tests", "ci", "name_baseline.json"),
                            os.path.join(d, "README.md"), os.path.join(d, "docs", "results.md")], check=True, capture_output=True)

        def readme():
            with open(os.path.join(d, "README.md")) as f:
                return f.read()

        def alone():
            git("add", "-A")
            git("commit", "-q", "-m", "change")
            try:
                got = NBL.check_alone(d, base)
            except NBL.BaselineError as e:
                got = e.code
            git("reset", "-q", "--hard", base)
            return got

        put("docs/results.md", NAMED)
        put("docs/results/" + "failures/cqbbbb.md", LIST)
        put("tests/ci/name_baseline.json", json.dumps(NB_DATA))
        put("README.md", "# T\n\n<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n\ntail\n")
        generate()
        git("init", "-q")
        git("add", "-A")
        git("commit", "-q", "-m", "base")
        base = git("rev-parse", "HEAD")
        changed = copy.deepcopy(NB_DATA)
        changed["suites"]["wp"].append({"name": "fresh.js > fresh", "class": "known", "kinds": ["p-approach-a"], "issue": 5})

        def entry_change():
            put("tests/ci/name_baseline.json", json.dumps(changed))
            generate()

        passes = "the entries change in a PR of their own"
        entry_change()
        ok("4731: an entry change with the table it makes passes --alone", alone() == passes)
        entry_change()
        put("README.md", readme() + "more\n")
        ok("4731: an entry change with a README line outside the block is refused", alone() == "NOT_ALONE")
        entry_change()
        put("README.md", readme().replace("2 new", "0 new").replace("1 new", "0 new"))
        ok("4731: an entry change with a hand edit in the block is refused", alone() == "NOT_ALONE")
        entry_change()
        put("README.md", readme().replace("run=#9 -->", "run=#9,#9 -->"))
        generate()
        ok("4731: an entry change with a changed marker line is refused", alone() == "NOT_ALONE")
        entry_change()
        os.chmod(os.path.join(d, "README.md"), 0o755)
        ok("4731: an entry change with a changed README file mode is refused", alone() == "NOT_ALONE")
        entry_change()
        put("docs/results.md", NAMED + "\n")
        generate()
        ok("4731: an entry change with a changed results.md and its table is refused", alone() == "NOT_ALONE")
        # The diff is of the commits, so the generator must judge the same files: a tree that is not HEAD is refused.
        entry_change()
        put("README.md", readme().replace("2 new", "0 new").replace("1 new", "0 new"))
        git("add", "-A")
        git("commit", "-q", "-m", "hand edit")
        generate()
        try:
            got = NBL.check_alone(d, base)
        except NBL.BaselineError as e:
            got = e.code
        git("reset", "-q", "--hard", base)
        ok("4731: a hand edit in HEAD with a new table only in the tree is refused", got == "NOT_ALONE")
        block = b"<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n"
        outside = getattr(NBL, "_outside_block", None)
        ok("4731: two different bytes outside the block are not equal",
           outside is not None and outside(b"\xff\n" + block) != outside(b"\xfe\n" + block) and outside(block) == outside(block.replace(b"x", b"y")))
else:
    print("  skip 4731: the 4 tests of an entry change with its table: name_baseline has no check_alone on this tree (PR 4742)")

# #4731: the results PR of a round (results.apply_readme) hands the generator the TEXT of each list, the new one too. A name-only placeholder is not a list.
import results as AR  # noqa: E402
with tempfile.TemporaryDirectory() as d:
    marker = "<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n"
    empty, full = os.path.join(d, "empty"), os.path.join(d, "full")
    os.makedirs(empty)
    os.makedirs(full)
    with open(os.path.join(full, "cqbbbb.md"), "w") as f:
        f.write(LIST)
    for name, kw in (("a list already in the checkout", {"failures_dir": full}),
                     ("the list this results PR creates", {"failures_dir": empty, "failures_tag": "cqbbbb", "failures_text": LIST})):
        try:
            got = AR.apply_readme(marker, NAMED, runs_dir=empty, **kw)
        except (TypeError, ValueError) as e:
            got = "%s: %s" % (type(e).__name__, e)
        ok("4731: the results PR counts %s" % name, "WordPress: 0 by design, 0 known, 0 unstable, 5 new, 1 with no readable name<br>" in got)

# #4731: the whole results PR job (collect_main.pr). The README it commits counts the list that the same PR commits, not a list in the checkout.
import base64  # noqa: E402
import contextlib  # noqa: E402
import io  # noqa: E402
import collect_main as CM  # noqa: E402
import pins as PN  # noqa: E402
from results_test import INFO, END_DONE, FakeApi  # noqa: E402
wp_box = dict(INFO["boxes"]["cq7k2mp-b01"], arms=["wp"], end=dict(END_DONE, arms={"wp": END_DONE["arms"]["wp"]}))
new_names = ["new%d.js > planted" % n for n in (1, 2, 3)]
art = {"status": "closed", "tag": "cq7k2m", "codes": [], "issues": [], "closed": True, "rows": AR.build_rows(dict(INFO, boxes={"cq7k2mp-b01": wp_box}))[0],
       "failures": {"date": INFO["date"], "sha": INFO["sha"], "mode": INFO["mode"],
                    "sections": [{"tier": "p-approach-a", "arm": "wp", "expected": 3, "state": "READ", "names": new_names, "unreadable": 0, "recording": "off"}]}}
if hasattr(AR, "VD"):   # #4658: from then on a closed round carries its verdict
    art["verdict"] = {"verdict": AR.VD.UNMEASURED, "mode": "round", "kinds": ["p-approach-a"], "commit": "a" * 40, "baseline_sha256": "b" * 64, "arms": [], "jobs_not_done": [],
                      "latency_missing": []}
with tempfile.TemporaryDirectory() as d:
    os.makedirs(os.path.join(d, "in"))
    with open(os.path.join(d, "in", "out.json"), "w") as f:
        json.dump(art, f)
    with open(os.path.join(d, "pins.json"), "w") as f:
        json.dump({"GH_APP_PRIVATE_KEY": [PN.pin_of("GH_APP_PRIVATE_KEY", "planted-" * 8)]}, f)
    with open(os.path.join(d, "results.md"), "w") as f:
        f.write("| Id | Plan | Date (UTC) | Wrangler | Command | Result |\n| --- | --- | --- | --- | --- | --- |\n")
    with open(os.path.join(d, "README.md"), "w") as f:
        f.write("<!-- conformance:begin run=#2548 -->\nx\n<!-- conformance:end -->\n")
    api = FakeApi()
    for name, to in (("README.md", "README.md"), ("docs/results.md", "results.md")):   # #4893: the head of main holds the files this run reads
        with open(os.path.join(d, to), "rb") as f:
            api.base[name] = f.read()
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            CM.pr(os.path.join(d, "in"), environ={"GH_APP_PRIVATE_KEY": "planted-" * 8}, api=api, readme=os.path.join(d, "README.md"),
                  results=os.path.join(d, "results.md"), pins_path=os.path.join(d, "pins.json"))
    except (TypeError, ValueError) as e:
        print("  %s: %s" % (type(e).__name__, e))
    put = {c[1].split("/contents/")[1]: base64.b64decode(c[2]["content"]).decode() for c in api.calls if c[0] == "PUT"}
    ok("4731: the README of the results PR shows the new names of the round as new",
       "WordPress: 0 by design, 0 known, 0 unstable, 3 new" in put.get("README.md", ""))

    tree = os.path.join(d, "tree")   # the three files of the PR, as its README step reads them
    os.makedirs(os.path.join(tree, "results", "failures"))
    for path, to in (("README.md", "R.md"), ("docs/results.md", "res.md"), ("docs/results/" + "failures/cq7k2m.md", "results/failures/cq7k2m.md")):
        with open(os.path.join(tree, to), "w") as f:
            f.write(put.get(path, ""))
    rc, out = run(tree, "--check")
    ok("4731: --check on the files of the results PR passes with no hand edit", rc == 0)

    stale = os.path.join(d, "stale")
    os.makedirs(stale)
    with open(os.path.join(stale, "cqbbbb.md"), "w") as f:
        f.write(LIST.replace("5 named, 1 unreadable", "6 named, 0 unreadable").replace("- `fresh.js > fresh`\n", "- `fresh.js > fresh`\n- `gone.js > gone`\n"))
    got = AR.apply_readme("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n", NAMED, runs_dir=stale, failures_dir=stale, failures_tag="cqbbbb", failures_text=LIST)
    ok("4731: the text the results PR commits wins over a file of the same name in the checkout", "5 new, 1 with no readable name<br>" in got)

# #4731, second review of PR 4762.
with tempfile.TemporaryDirectory() as d:
    rp, sp, bp = os.path.join(d, "R.md"), os.path.join(d, "res.md"), os.path.join(d, "base.json")
    fd = os.path.join(d, "results", "failures")
    os.makedirs(fd)
    with open(bp, "w") as f:
        json.dump(NB_DATA, f)
    OLD_LIST = LIST.replace("round cqbbbb", "round cqaaaa")   # cqaaaa is the pinned round of NB_DATA
    OLD_ROWS = "".join(line.replace("T1", "T2").replace("t1", "t2").replace("cqbbbbp", "cqaaaap") + "\n" for line in NAMED.splitlines()[2:])

    def table(rows, lists):
        for name in os.listdir(fd):
            os.remove(os.path.join(fd, name))
        for tag, text in lists.items():
            with open(os.path.join(fd, tag + ".md"), "w") as f:
                f.write(text)
        with open(rp, "w") as f:
            f.write("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n")
        with open(sp, "w") as f:
            f.write(rows)
        rc, out = run(d, "--baseline", bp)
        with open(rp) as f:
            return rc, f.read()

    link = "](docs/results/" + "failures/%s.md)"
    rc, got = table(NAMED + OLD_ROWS, {"cqbbbb": LIST, "cqaaaa": OLD_LIST})
    ok("4731: every list that a count came from is linked", rc == 0 and got.count(link % "cqbbbb") == 1 and got.count(link % "cqaaaa") == 1)
    ok("4731: a counted round that the baseline was pinned from is named, and new is explained for it",
       "cqaaaa is one of the runs that the baseline was made from" in got and "failed in one pinned run only" in got)
    rc, got = table(NAMED, {"cqbbbb": LIST})
    ok("4731: no such sentence when no counted round is pinned", rc == 0 and "5 new" not in got and "the baseline was made from" not in got)

    median = NAMED.replace("**4 expected, 6 unexpected of 10**, skipped 0.", "**median 7 of 10 over 3 runs (6 to 8)**")
    rc, got = table(median, {"cqbbbb": LIST.replace("5 named, 1 unreadable", "0 named, 0 unreadable").split("- `")[0]})
    ok("4731: a median row has no unexpected count, so it has no name counts", rc == 0 and "median 7 of 10" in got and "WordPress: 0 by design" not in got)

    rc, got = table(NAMED.replace("SITE_KIND approach-a", "SITE_KIND a"), {"cqbbbb": LIST.replace("p-approach-a", "w-kind-a")})
    ok("4731: a list is not used for a box of the other plan letter", rc == 0 and "no name list" in got and "by design," not in got)

    shared = "".join(line + "\n" for line in NAMED.splitlines()[:3]) + NAMED.splitlines()[3].replace("T1 wc |", "T1 wc and wc-api |").replace("**8 expected, 2 unexpected of 10**", "**8 expected, 1 unexpected of 9**") + "\n"
    both = LIST.split("## p-approach-a wc-api")[0] + "## p-approach-a wc: READ, 1 named, 0 unreadable, recording unknown\n- `x.js > x`\n"
    rc, got = table(shared, {"cqbbbb": both})
    ok("4731: one row for two suites has no name counts, also when a list adds up to it",
       rc == 0 and "<br>WooCommerce and WooCommerce REST API: no name list; 2 latency" in got)

    real_list = os.path.join(d, "elsewhere.md")
    with open(real_list, "w") as f:
        f.write(LIST)
    table(NAMED, {})
    os.symlink(real_list, os.path.join(fd, "cqbbbb.md"))
    with open(rp, "w") as f:
        f.write("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n")
    rc, out = run(d, "--baseline", bp)
    with open(rp) as f:
        got = f.read()
    ok("4731: a list that is a symlink is not counted and not linked", rc == 0 and "by design," not in got and link % "cqbbbb" not in got)
    got = AR.apply_readme("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n", NAMED, runs_dir=d + "/none", failures_dir=fd)
    ok("4731: the results PR does not copy a list that is a symlink", "by design," not in got and "no name list" in got)
    os.remove(os.path.join(fd, "cqbbbb.md"))

    # A refused OLDER list must not hold the rows of the round in hand. Its cell says that there is no list; --check on main stays red for it.
    for name, bad in (("the strict reader refuses", OLD_LIST.replace("- `old.js > old`\n", "")), ("is of another round", LIST)):
        table(NAMED, {})
        with open(os.path.join(fd, "cqaaaa.md"), "w") as f:
            f.write(bad)
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err):
                got = AR.apply_readme("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n", NAMED + OLD_ROWS, runs_dir=d + "/none",
                                      failures_dir=fd, failures_tag="cqbbbb", failures_text=LIST)
        except ValueError as e:
            got = str(e)
        ok("4731: an older list that %s does not stop the results PR" % name,
           "5 new, 1 with no readable name<br>" in got and "WordPress: no name list" not in got and "no name list" in got)
        ok("4731: and it is named by a fixed code (%s)" % name, err.getvalue() == "collect: README_OLD_LIST_REFUSED cqaaaa\n")
    try:
        AR.apply_readme("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n", NAMED, runs_dir=d + "/none", failures_dir=fd,
                        failures_tag="cqbbbb", failures_text=LIST.replace("- `old.js > old`\n", ""))
        got = "no error"
    except ValueError as e:
        got = str(e)
    ok("4731: a refused list of the round in hand still stops the README step", got == "README_GENERATOR")

# #4768: a STOP or NOT RUN row that states failures it saw does not read "none". #4793: a small round newer than the table with a new name gets a generated line.
def small(tag, date, result, kind="approach-a", letter="p", suite="wp", mode="canary"):
    return ("| ca1216-%s T1 %s | Paid (t1) | %s | n/a | Main `1234567`, box `%s%s-b01`, mode %s, SITE_KIND %s, ARMS wp | %s |\n"
            % (tag, suite, date, tag, letter, mode, kind, result))


def names_of(tag, names, kind="p-approach-a", suite="wp"):
    return ("# Failing tests of round %s: date 2026-03-01, main %s, mode canary, form 2\n## %s %s: READ, %d named, 0 unreadable, recording unknown\n" % (tag, "d" * 40, kind, suite, len(names))
            + "".join("- `%s`\n" % n for n in names))


TWO, ONE = "**8 expected, 2 unexpected of 10**, skipped 0.", "**9 expected, 1 unexpected of 10**, skipped 0."
with tempfile.TemporaryDirectory() as d:
    rp, sp, bp = os.path.join(d, "R.md"), os.path.join(d, "res.md"), os.path.join(d, "base.json")
    fd = os.path.join(d, "results", "failures")
    os.makedirs(fd)
    with open(bp, "w") as f:
        json.dump(NB_DATA, f)

    def made(rows, lists):
        for n in os.listdir(fd):
            os.remove(os.path.join(fd, n))
        for tag, text in dict(lists, cqbbbb=LIST).items():
            with open(os.path.join(fd, tag + ".md"), "w") as f:
                f.write(text)
        with open(rp, "w") as f:
            f.write("<!-- conformance:begin run=#9 -->\nx\n<!-- conformance:end -->\n")
        with open(sp, "w") as f:
            f.write(NAMED + rows)
        rc, out = run(d, "--baseline", bp)
        with open(rp) as f:
            got = f.read()
        return rc, got, [line for line in got.splitlines() if "the small round" in line]

    new = {"cqdddd": names_of("cqdddd", ["fresh.js > fresh", "old.js > old"])}
    newer = small("cqdddd", "2026-03-01", TWO)
    line = ("On 2026-03-01 the small round `cqdddd` measured T1 at 8 of 10 on WordPress, with 1 failed test that the [pinned baseline](tests/ci/name_baseline.json) does not list "
            "([names](docs/results/" + "failures/cqdddd.md)).")
    rc, got, lines = made(newer, new)
    ok("4793: a newer small round with a new name has one generated line, above the table", rc == 0 and lines == [line] and got.index(line) < got.index("| Tier |"))
    ok("4793: --check is green on the generated line", run(d, "--check", "--baseline", bp)[0] == 0)
    for what, text in (("edited", got.replace("8 of 10 on WordPress", "10 of 10 on WordPress")), ("taken out", got.replace(line + "\n\n", ""))):
        with open(rp, "w") as f:
            f.write(text)
        ok("4793: --check is RED when the line is %s by hand" % what, text != got and run(d, "--check", "--baseline", bp)[0] == 1)
    rc, got, lines = made(small("cqdddd", "2026-03-01", ONE), {"cqdddd": names_of("cqdddd", ["old.js > old"])})
    ok("4793: a newer small round with no new name has no line", rc == 0 and lines == [])
    for what, day in (("older than", "2026-01-15"), ("of the same day as", "2026-02-01")):
        rc, got, lines = made(small("cqdddd", day, TWO), new)
        ok("4793: a small round %s the table result has no line" % what, rc == 0 and lines == [])
    rc, got, lines = made(newer.replace("mode canary", "mode round"), new)
    ok("4793: a full round that the table does not list has no line", rc == 0 and lines == [])
    rc, got, lines = made(newer, {"cqdddd": names_of("cqdddd", ["fresh.js > fresh"])})
    ok("4793: a small round whose list does not add up to its row has no line", rc == 0 and lines == [])
    two = dict(new, cqeeee=names_of("cqeeee", ["a.js > a", "b.js > b"]), cqffff=names_of("cqffff", ["old.js > old"]))
    rc, got, lines = made(newer + small("cqeeee", "2026-03-02", TWO) + small("cqffff", "2026-03-03", ONE), two)
    ok("4793: the newest small round with a new name is named, and only that one", rc == 0 and len(lines) == 1 and "`cqeeee`" in lines[0] and "2 failed tests" in lines[0])
    rc, got, lines = made(small("cqdddd", "2026-03-01", TWO, kind="a", letter="w"), {"cqdddd": names_of("cqdddd", ["fresh.js > fresh", "other.js > other"], kind="w-kind-a")})
    ok("4793: a setup that the table has no list for is compared by the date of the suite", rc == 0 and len(lines) == 1)

    stop = "**STOP, box failed: JOB_FAILED; 103 expected, 15 unexpected of 118 seen.**"
    for what, result in (("STOP", stop), ("NOT RUN", "**NOT RUN, arm cut by the 9000 s time cap; 103 expected, 15 unexpected of 118 seen.**")):
        rc, got, lines = made(small("cqgggg", "2026-03-01", result, kind="a", letter="w", mode="round").replace("ca1216-cqgggg T1", "#9 T2").replace("Paid (t1)", "Paid (t2)"), {})
        row = next((x for x in got.splitlines() if x.startswith("| T2 ")), "")
        ok("4768: a %s row that states failures it saw reads them as unclassified, not none" % what, rc == 0 and "15 unclassified" in row and "| none" not in row)

import kinds as KN  # noqa: E402
import readme_conformance as RK  # noqa: E402
ok("4731: each job the generator maps is one of kinds.py", sorted(RK.FR._JOB.values()) == sorted(RK.FR.TIERS)
   and all(KN.BY_NAME[t].site_kind == s and ("p" if t.startswith("p-") else "w") == letter for (letter, s), t in RK.FR._JOB.items()))

# #4731: the README keeps one conformance table. A canary row changes no line of it, and no block of the README is left that the generator does not write.
with tempfile.TemporaryDirectory() as d:
    rp, sp = os.path.join(d, "R.md"), os.path.join(d, "res.md")
    with open(rp, "w") as f:
        f.write(README)
    with open(sp, "w") as f:
        f.write(RES)
    rc, out = run(d)
    with open(rp) as f:
        before = f.read()
    with open(sp, "a") as f:
        f.write("| ca1216-cqaaaa x wc | Paid (x) | 2099-02-01 | n/a | Main `12345678`, box `cqaaaap-b01`, mode canary, SITE_KIND a, ARMS wc | **5 expected, 0 unexpected of 5**, skipped 0. |\n")
    rc, out = run(d)
    with open(rp) as f:
        ok("4731: a canary row leaves a README with no canary markers byte-equal", rc == 0 and f.read() == before)
with open(os.path.join(os.path.dirname(os.path.dirname(HERE)), "README.md"), encoding="utf-8") as f:
    real = f.read()
ok("4731: the README holds one conformance table and no canary block", real.count("<!-- conformance:begin") == 1 and "<!-- canary:" not in real and "Latest canary" not in real)

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
