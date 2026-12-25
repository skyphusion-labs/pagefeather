#!/usr/bin/env python3
"""tests/ci/latency_block.py (#2997, TM-LT1218 MUST 26 to 28 and 30, the generator half of MUST 16).

Each test plants one defect in a temporary repo root and runs the real generator against it:
a deleted marker, two blocks, hand text, a changed digit (in the block and in the run file),
a pin that names a path, a row that holds a workflow command, an absent run, a symlink."""
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GEN = os.path.join(HERE, "latency_block.py")
PAGES = ("docs/guide/start-here.md", "docs/guide/start-paid.md", "docs/guide/start-here-mysql.md")
fails = 0
BASE = None


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def run(root, *args):
    p = subprocess.run([sys.executable, "-I", GEN, "--root", root] + list(args), capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


def page(pin="none"):
    return ("# T\n\nintro\n\n## Latency\n\n<!-- latency:begin run=%s -->\n<!-- latency:end -->\n\ntail\n" % pin)


def good_run(tag="cq7k2m", date="2026-12-18", p50="112", extra_tier=True):
    head = "# Latency run %s: date %s, main 0123456789abcdef0123456789abcdef01234567, mode round, 60 s per step\n" % (tag, date)
    head += "| Tier | Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts | State |\n"
    head += "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n"
    rows = []
    tiers = [("p-approach-a", "7"), ("p-paid-dosql", "9")] if extra_tier else [("p-approach-a", "7")]
    for tier, k in tiers:
        for route in ("browse", "cached", "uncached"):
            for clients in ("1", "100"):
                v = p50 if (tier, route, clients) == ("p-approach-a", "browse", "1") else "2" + k
                rows.append("| %s | %s | %s | %s | 300 | 3021 | 1 | 2 | 3 | MEASURED |" % (tier, route, clients, v))
    return head + "\n".join(rows) + "\n"


def make_root(d, pin="none", runs=None):
    for rel in PAGES:
        p = os.path.join(d, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w").write(page(pin))
    os.makedirs(os.path.join(d, "docs", "results", "latency"), exist_ok=True)
    for tag, text in (runs or {}).items():
        open(os.path.join(d, "docs", "results", "latency", tag + ".md"), "w").write(text)


def rd(d, i=0):
    return open(os.path.join(d, *PAGES[i].split("/"))).read()


def wr(d, text, i=0):
    open(os.path.join(d, *PAGES[i].split("/")), "w").write(text)


def fresh(pin="cq7k2m", runs=None):
    d = tempfile.mkdtemp(prefix="lb-", dir=BASE)
    make_root(d, pin, {"cq7k2m": good_run()} if runs is None else runs)
    rc, out = run(d)
    assert rc == 0, out
    return d


with tempfile.TemporaryDirectory() as base:
    BASE = base

    d = fresh()
    rc, out = run(d, "--check")
    ok("--check is GREEN after the write", rc == 0)
    t = rd(d)
    ok("the block holds the run, date and 8 hex of the build", "run cq7k2m" in t and "2026-12-18" in t and "build 01234567" in t and "0123456789abcdef0123" not in t)
    ok("the table has the 8 columns", "| Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts |" in t)
    ok("the row of the tier reads from the run", "| browse | 1 | 112 | 300 | 3021 | 1 | 2 | 3 |" in rd(d, 1) and "| browse | 1 | 29 | 300 | 3021 | 1 | 2 | 3 |" in rd(d, 0))
    ok("start-here shows tier p-paid-dosql, start-paid shows p-approach-a",
       "(`p-paid-dosql`)" in rd(d, 0) and "(`p-approach-a`)" in rd(d, 1) and "(`p-approach-a`)" in rd(d, 2))
    ok("a paid-dosql cell holds its own number and not the other tier's", "| uncached | 100 | 29 |" in rd(d, 0) and "| uncached | 100 | 27 |" not in rd(d, 0))
    ok("the sentences: answered requests, timeouts apart, one box, alpha",
       "cover answered requests" in t and "no HTTP answer (a timeout or a broken connection) has no latency and counts only under Timeouts" in t and "one test box in one region at one time" in t and "one reason Pagefeather is pre-alpha" in t)
    ok("a relative link to the run file", "](../results/latency/cq7k2m.md)" in t)
    ok("text outside the markers is kept", t.startswith("# T\n\nintro\n\n## Latency\n\n") and t.endswith("<!-- latency:end -->\n\ntail\n"))

    # exit criterion 3: one digit changed in the run row, page still pinned to the run
    f = os.path.join(d, "docs", "results", "latency", "cq7k2m.md")
    open(f, "w").write(good_run(p50="113"))
    rc, out = run(d, "--check")
    ok("MUST 28: one digit changed in the run row makes --check exit 1 (criterion 3)", rc == 1)
    open(f, "w").write(good_run())
    rc, out = run(d, "--check")
    ok("restoring the row makes --check green again", rc == 0)

    # one digit changed in the block
    t = rd(d, 1)
    wr(d, t.replace("| 3021 |", "| 3022 |", 1), 1)
    rc, out = run(d, "--check")
    ok("MUST 28: one digit changed in the block makes --check exit 1", rc == 1)
    rc, out = run(d)
    rc2, out2 = run(d, "--check")
    ok("a write run repairs the block", rc == 0 and rc2 == 0)

    # hand text between the markers
    t = rd(d, 2)
    wr(d, t.replace("<!-- latency:end -->", "Hand typed note.\n<!-- latency:end -->"), 2)
    rc, out = run(d, "--check")
    ok("MUST 28: hand text between the markers makes --check exit 1", rc == 1)
    rc, out = run(d)
    ok("a write run removes the hand text", rc == 0 and "Hand typed" not in rd(d, 2))

    # markers deleted, two blocks
    t = rd(d, 0)
    wr(d, t.replace("<!-- latency:end -->\n", ""), 0)
    rc, out = run(d, "--check")
    ok("MUST 28: the end marker deleted is exit 2", rc == 2)
    wr(d, t.replace("<!-- latency:begin run=cq7k2m -->\n", "").replace("<!-- latency:end -->\n", ""), 0)
    rc, out = run(d, "--check")
    ok("MUST 28: both markers deleted is exit 2", rc == 2)
    blk = t[t.index("<!-- latency:begin"):t.index("<!-- latency:end -->") + len("<!-- latency:end -->\n")]
    wr(d, t + "\n" + blk, 0)
    rc, out = run(d, "--check")
    ok("MUST 28: a second block typed by hand is exit 2", rc == 2)
    rc, out = run(d)
    ok("the write mode refuses two blocks too and rewrites nothing", rc == 2 and rd(d, 0) == t + "\n" + blk)
    wr(d, t.replace("<!-- latency:end -->", "<!-- latency:end -->\n<!-- latency:end -->"), 0)
    rc, out = run(d, "--check")
    ok("MUST 28: a second end marker is exit 2", rc == 2)
    wr(d, t.replace("<!-- latency:begin run=cq7k2m -->", "<!-- latency:end -->\n<!-- latency:begin run=cq7k2m -->", 1).replace("\n<!-- latency:end -->\n\ntail", "\n\ntail"), 0)
    rc, out = run(d, "--check")
    ok("MUST 28: the end marker before the begin marker is exit 2", rc == 2)

    # MUST 27: pins that name a path
    for pin in ("../../../etc/passwd", "cq7k2m/../x", "CQ7K2M", "cq" + "a" * 198, "cq7k2", "cq7k2m ", "cq7k2m.md", "", "NONE"):
        d2 = tempfile.mkdtemp(prefix="lb-", dir=BASE)
        make_root(d2, pin, {"cq7k2m": good_run()})
        rc, out = run(d2, "--check")
        ok("MUST 27: pin %r is exit 2" % pin[:20], rc == 2 and (pin not in out or pin in ("cq7k2m", "NONE") or len(pin) < 3))
    d2 = tempfile.mkdtemp(prefix="lb-", dir=BASE)
    make_root(d2, "../../../etc/passwd", {})
    rc, out = run(d2)
    ok("MUST 27: the write mode refuses a path pin and reads nothing", rc == 2 and "passwd" not in out and "etc" not in out)

    # MUST 27: a row with a workflow command never reaches the log
    evil = good_run().replace("| p-approach-a | browse | 1 | 112 |", "| p-approach-a | ::add-mask::SECRET1 | 1 | 112 |", 1)
    d2 = fresh(runs={"cq7k2m": good_run()})
    open(os.path.join(d2, "docs", "results", "latency", "cq7k2m.md"), "w").write(evil)
    rc, out = run(d2, "--check")
    ok("MUST 27: a row that holds ::add-mask:: is exit 2", rc == 2)
    ok("MUST 27: none of its bytes is in stdout or stderr", "::" not in out and "add-mask" not in out and "SECRET1" not in out)
    evil2 = good_run().replace("# Latency run cq7k2m:", "::stop-commands::x # Latency run cq7k2m:", 1)
    open(os.path.join(d2, "docs", "results", "latency", "cq7k2m.md"), "w").write(evil2)
    rc, out = run(d2, "--check")
    ok("MUST 27: a header that holds a workflow command prints none of it", rc == 2 and "::" not in out and "stop-commands" not in out)
    wr(d2, rd(d2, 0).replace("run=cq7k2m", "run=::error::x"), 0)
    rc, out = run(d2, "--check")
    ok("MUST 27: a marker that holds a workflow command prints none of it", rc == 2 and "::" not in out and "error" not in out)

    # MUST 30: pin to an absent run is exit 2, not an empty block
    d2 = tempfile.mkdtemp(prefix="lb-", dir=BASE)
    make_root(d2, "cqzzzz", {"cq7k2m": good_run()})
    rc, out = run(d2, "--check")
    ok("MUST 30: a pin to an absent run file is exit 2", rc == 2)
    rc, out = run(d2)
    ok("MUST 30: the write mode refuses it as well and the page keeps its empty block", rc == 2 and rd(d2) == page("cqzzzz"))

    # MUST 30: one cell not measured, others keep numbers
    nm = good_run().replace("| p-approach-a | cached | 100 | 27 | 300 | 3021 | 1 | 2 | 3 | MEASURED |",
                            "| p-approach-a | cached | 100 | not measured | not measured | not measured | not measured | not measured | not measured | ARM_TIMEOUT |")
    d2 = fresh(runs={"cq7k2m": nm})
    t = rd(d2, 1)
    ok("MUST 30: a not-measured cell shows the words and its code", "| cached | 100 | not measured (ARM_TIMEOUT) | not measured | not measured | not measured | not measured | not measured |" in t)
    ok("MUST 30: the other cells of the block keep their numbers", "| browse | 1 | 112 | 300 | 3021 | 1 | 2 | 3 |" in t and "| uncached | 100 | 27 |" in t)
    rc, out = run(d2, "--check")
    ok("MUST 30: that block checks green", rc == 0)

    # MUST 30: run=none
    d2 = tempfile.mkdtemp(prefix="lb-", dir=BASE)
    make_root(d2, "none", {"cq7k2m": good_run()})
    rc, out = run(d2)
    t = rd(d2)
    ok("MUST 30: run=none renders one fixed sentence and no number", rc == 0 and "No automated run has measured this yet." in t and "one reason Pagefeather is pre-alpha" in t and not re.search(r"[0-9]{3}", t.split("latency:begin")[1]))

    # MUST 30: a tier the run did not hold
    d2 = fresh(runs={"cq7k2m": good_run(extra_tier=False)})
    t = rd(d2, 0)
    ok("MUST 30: a missing tier reads not measured and holds no number", "did not measure this tier" in t and "| browse |" not in t)

    # MUST 30: one run, whole: a newer run for the same tier does not leak in
    d2 = fresh(runs={"cq7k2m": good_run(), "cq9z9z": good_run(tag="cq9z9z", date="2027-01-02", p50="177")})
    ok("MUST 30: the block shows the pinned run only", "177" not in rd(d2, 1) and "run cq7k2m" in rd(d2, 1))
    rc, out = run(d2, "--check", "--report-newer")
    ok("SHOULD 5: --report-newer names a newer run by tag and never changes the exit status", rc == 0 and "a newer run exists: cq9z9z (2027-01-02)" in out)
    open(os.path.join(d2, "docs", "results", "latency", "cq9z9z.md"), "w").write("garbage ::error::x\n")
    rc, out = run(d2, "--check", "--report-newer")
    ok("SHOULD 5: a bad newer file prints none of its bytes and the exit status stays 0", rc == 0 and "::" not in out and "garbage" not in out)
    wr(d2, rd(d2, 1).replace("| 3021 |", "| 3022 |", 1), 1)
    rc, out = run(d2, "--check", "--report-newer")
    ok("SHOULD 5: with drift the exit status is still 1 (the report adds nothing)", rc == 1)

    # MUST 16, generator half: a symlinked run file
    d2 = fresh(runs={"cq7k2m": good_run(), "cq1a1a": good_run(tag="cq1a1a")})
    lp = os.path.join(d2, "docs", "results", "latency", "cq7k2m.md")
    os.remove(lp)
    os.symlink(os.path.join(d2, "docs", "results", "latency", "cq1a1a.md"), lp)
    rc, out = run(d2, "--check")
    ok("MUST 16: a symlinked run file is exit 2", rc == 2)
    d3 = fresh()
    os.rename(os.path.join(d3, "docs", "results", "latency"), os.path.join(d3, "elsewhere"))
    os.symlink(os.path.join(d3, "elsewhere"), os.path.join(d3, "docs", "results", "latency"))
    rc, out = run(d3, "--check")
    ok("MUST 16: a symlinked latency directory is exit 2", rc == 2)
    d4 = fresh()
    pg = os.path.join(d4, *PAGES[0].split("/"))
    os.rename(pg, pg + ".real")
    os.symlink(pg + ".real", pg)
    rc, out = run(d4, "--check")
    ok("MUST 16: a symlinked page is exit 2", rc == 2)
    d6 = fresh()
    os.remove(os.path.join(d6, *PAGES[1].split("/")))
    rc, out = run(d6, "--check")
    ok("a missing page is exit 2", rc == 2 and "Traceback" not in out)
    # G1: an unexpected crash in the parser is exit 2 with fixed text
    d3 = fresh(pin="cq7k2m")
    code = ("import sys\n"
            "sys.path.insert(0, %r)\n"
            "import latency_block as B, latency_rows as R\n"
            "def boom(*a):\n"
            "    raise ZeroDivisionError('::add-mask::SECRET9')\n"
            "R.parse_file = boom\n"
            "sys.exit(B.main(['--root', %r, '--check']))\n") % (HERE, d3)
    p = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True)
    out = p.stdout + p.stderr
    ok("G1: a parser crash is exit 2, no traceback, none of its bytes", p.returncode == 2 and "Traceback" not in out and "SECRET9" not in out and "::" not in out)
    d2 = fresh()
    open(os.path.join(d2, "docs", "results", "latency", "cq7k2m.md"), "w").write(good_run(p50="9" * 5000))
    rc, out = run(d2, "--check")
    ok("a 5000 digit cell in the pinned run file is exit 2, no traceback, no run of 20 digits", rc == 2 and "Traceback" not in out and not re.search(r"[0-9]{20}", out))

    # #3002 item 1: the temp path of the write mode
    d2 = fresh()
    outside = os.path.join(base, "outside.txt")
    open(outside, "w").write("KEEP\n")
    pg = os.path.join(d2, *PAGES[0].split("/"))
    wr(d2, rd(d2, 0).replace("| 29 |", "| 99 |"), 0)
    os.symlink(outside, pg + ".tmp")
    rc, out = run(d2)
    ok("#3002: a symlink at <page>.tmp is exit 2, its target keeps its bytes, the page is no symlink",
       rc == 2 and open(outside).read() == "KEEP\n" and not os.path.islink(pg))
    # #3002 item 2: a refusal on page 2 leaves page 1 unchanged
    d2 = fresh()
    stale = rd(d2, 0).replace("<!-- latency:end -->", "stale\n<!-- latency:end -->")
    wr(d2, stale, 0)
    wr(d2, rd(d2, 1).replace("<!-- latency:end -->\n", ""), 1)
    rc, out = run(d2)
    ok("#3002: a refusal on page 2 changes nothing on page 1", rc == 2 and rd(d2, 0) == stale)

    # #3002 item 3: two more symlink places (MUST 16: any part of the path)
    for part in (("docs",), ("docs", "results")):
        d2 = fresh()
        src_ = os.path.join(d2, *part)
        os.rename(src_, src_ + "-real")
        os.symlink(src_ + "-real", src_)
        rc, out = run(d2, "--check")
        ok("MUST 16: a symlink at %s is exit 2" % "/".join(part), rc == 2)

    d5 = fresh()
    big = os.path.join(d5, "docs", "results", "latency", "cq7k2m.md")
    open(big, "w").write(good_run() + "x" * 20000)
    rc, out = run(d5, "--check")
    ok("MUST 27: a run file over 16 KiB is exit 2", rc == 2)

# MUST 26: the generator names no way to run data as code
src = open(GEN).read()
bad = [w for w in (r"\beval\b", r"\bexec\b", r"\bsubprocess\b", r"\bsocket\b", r"\burllib\b", r"\bimportlib\b", r"__import__",
                   r"os\.system", r"string\.Template", r"\.format\(", r"\bpickle\b", r"\bos\.popen\b") if re.search(w, src)]
ok("MUST 26: the generator source names no eval, exec, subprocess, socket, urllib, importlib, __import__, os.system, Template or .format( (found: %s)" % ", ".join(bad), not bad)
ok("MUST 26: the page paths are constants in the source", all(p in src for p in PAGES))

print("%d failure(s)" % fails)
sys.exit(1 if fails else 0)
