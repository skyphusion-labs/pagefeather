#!/usr/bin/env python3
"""tests/ci/latency_rows.py (#2995, TM-LT1218 MUST 14, 16, 17, 19, 20, 21, 27, 29): one red case per refusal shape,
a round trip on good files, path cases on a real disk, and the rule that no refusal text holds a byte of the input."""
import ast
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import latency_rows as lr  # noqa: E402

MOD = os.path.join(HERE, "latency_rows.py")
SHA = "0123456789abcdef0123456789abcdef01234567"
HEAD = "# Latency run cq7k2m: date 2026-12-18, main %s, mode round, 60 s per step" % SHA
TH = "| Tier | Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts | State |"
TS = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
GOOD = "| p-approach-a | %s | %s | 112 | 240 | 3021 | 0 | 0 | 0 | MEASURED |"
NM = "| p-approach-a | %s | %s | " + " | ".join(["not measured"] * 6) + " | ARM_TIMEOUT |"
fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def tier_rows(tier="p-approach-a", measured="112 | 240 | 3021 | 0 | 0 | 0", state="MEASURED"):
    return ["| %s | %s | %d | %s | %s |" % (tier, r, c, measured, state) for r in lr.ROUTES for c in lr.CLIENTS]


def doc(rows=None, head=HEAD, th=TH, ts=TS):
    rows = tier_rows() if rows is None else rows
    return ("\n".join([head, th, ts] + rows) + "\n").encode("ascii")


def refused(data, code, line=None):
    try:
        lr.parse_text(data)
    except lr.RowError as e:
        return e.code == code and (line is None or e.line == line)
    return False


def row_refused(row, code, idx=0):
    rows = tier_rows()
    rows[idx] = row
    return refused(doc(rows), code, 4 + idx)


def measured(p50="112", p95="240", req="3021", e4="0", e5="0", to="0", tier="p-approach-a", route="browse", cl="1"):
    return "| %s | %s | %s | %s | %s | %s | %s | %s | %s | MEASURED |" % (tier, route, cl, p50, p95, req, e4, e5, to)


# good files and round trip
good1 = doc()
good2 = doc(tier_rows() + tier_rows("w-b-dosql", "5 | 9 | 100 | 1 | 2 | 3"))
nm = doc(["| p-approach-a | %s | %d | %s | ARM_NOT_RUN |" % (r, c, " | ".join(["not measured"] * 6)) for r in lr.ROUTES for c in lr.CLIENTS])
mixed_rows = tier_rows()
mixed_rows[3] = NM % ("cached", "100")
mixed = doc(mixed_rows)
for name, b in (("one tier", good1), ("two tiers", good2), ("all not measured", nm), ("one not measured cell", mixed)):
    try:
        run = lr.parse_text(b)
        ok("good file parses and round trips: " + name, lr.render_file(run) == b)
    except lr.RowError:
        ok("good file parses and round trips: " + name, False)
r = lr.parse_text(good1)
ok("parse result shape", r["tag"] == "cq7k2m" and r["date"] == "2026-12-18" and r["sha"] == SHA and r["mode"] == "round"
   and r["step_s"] == 60 and r["cells"][("p-approach-a", "browse", 1)] == {
       "state": "MEASURED", "p50": 112, "p95": 240, "requests": 3021, "e4xx": 0, "e5xx": 0, "timeouts": 0})
nmr = lr.parse_text(mixed)["cells"][("p-approach-a", "cached", 100)]
ok("not measured cell holds None, never a number", nmr["state"] == "ARM_TIMEOUT" and nmr["p50"] is None and nmr["timeouts"] is None)
ok("every closed code parses as a not measured row", all(
    lr.parse_text(doc([x.replace("ARM_NOT_RUN", c) for x in [
        "| p-approach-a | %s | %d | %s | ARM_NOT_RUN |" % (rt, cl, " | ".join(["not measured"] * 6)) for rt in lr.ROUTES for cl in lr.CLIENTS]]))
    for c in lr.CODES))
ok("render_file output is canonical whatever the dict order", lr.render_file(
    dict(r, cells=dict(reversed(list(r["cells"].items()))))) == good1)

# MUST 19: integers
ok("MUST19 negative", row_refused(measured(p50="-1"), "BAD_INTEGER"))
ok("MUST19 decimal", row_refused(measured(p50="1.5"), "BAD_INTEGER"))
ok("MUST19 exponent", row_refused(measured(p50="1e3"), "BAD_INTEGER"))
ok("MUST19 leading zero", row_refused(measured(p50="007"), "BAD_INTEGER"))
ok("MUST19 plus sign", row_refused(measured(p50="+5"), "BAD_INTEGER"))
ok("MUST19 empty cell", row_refused(measured(p50=""), "BAD_INTEGER"))
ok("MUST19 Arabic-Indic digit", refused(good1.replace(b"112 | 240", "\u0661\u0662 | 240".encode("utf-8"), 1), "NOT_ASCII", 4))
ok("MUST19 8 digits", row_refused(measured(p50="12345678", p95="12345678"), "BAD_INTEGER"))
ok("MUST19 7 digits", row_refused(measured(p50="1000000", p95="1000000"), "BAD_INTEGER"))
ok("MUST19 6 digits over the range", row_refused(measured(p50="999999", p95="999999"), "OUT_OF_RANGE"))
ok("MUST19 5000 digits is a RowError, not a ValueError", row_refused(measured(p50="9" * 5000, p95="9" * 5000), "BAD_INTEGER"))
ok("MUST19 4301 digits", row_refused(measured(p50="9" * 4301, p95="9" * 4301), "BAD_INTEGER"))
ok("MUST19 p50 over MS_MAX", row_refused(measured(p50="120001", p95="120001"), "OUT_OF_RANGE"))
ok("MUST19 p50 at MS_MAX is fine", lr.parse_text(doc([measured(p50="120000", p95="120000")] + tier_rows()[1:])) is not None)
ok("MUST19 p50 above p95", row_refused(measured(p50="241", p95="240"), "P50_OVER_P95"))
ok("MUST19 errors above requests", row_refused(measured(req="100", e4="60", e5="41"), "ERRORS_OVER_REQUESTS"))
ok("MUST19 one error cell above requests", row_refused(measured(req="100", e4="101"), "OUT_OF_RANGE"))
ok("MUST19 requests above the ceiling", row_refused(measured(req="30001"), "OUT_OF_RANGE"))
ok("MUST19 requests at the ceiling is fine", lr.parse_text(doc([measured(req="30000")] + tier_rows()[1:])) is not None)
ok("MUST19 requests 0", row_refused(measured(req="0"), "OUT_OF_RANGE"))
ok("sample under the floor", row_refused(measured(req="25", to="6"), "LOW_SAMPLE"))
ok("sample at the floor is fine", lr.parse_text(doc([measured(req="25", to="5")] + tier_rows()[1:])) is not None)

# MUST 21: shapes
rows = tier_rows()
ok("MUST21 blank line in the table", refused(doc(rows[:2] + [""] + rows[2:]), "BLANK_LINE", 6))
ok("MUST21 blank line at the end", refused(good1 + b"\n", "BLANK_LINE"))
ok("MUST21 tab", refused(good1.replace(b" | 112 |", b"\t| 112 |", 1), "CONTROL_CHAR", 4))
ok("MUST21 CR", refused(good1.replace(b"\n", b"\r\n", 1), "CONTROL_CHAR", 1))
ok("MUST21 NUL", refused(good1.replace(b"112", b"1\x002", 1), "CONTROL_CHAR", 4))
ok("MUST21 missing final newline", refused(good1[:-1], "NO_FINAL_NEWLINE"))
ok("MUST21 extra prose line", refused(good1 + b"Some prose.\n", "BAD_ROW", 10))
ok("MUST21 prose before the table", refused(HEAD.encode() + b"\nprose\n" + TH.encode() + b"\n" + TS.encode() + b"\n", "BAD_TABLE_HEAD", 2))
ok("MUST21 wrong column count, too few", row_refused("| p-approach-a | browse | 1 | 1 | 2 | 3 | 0 | 0 | MEASURED |", "BAD_COLUMNS"))
ok("MUST21 wrong column count, too many", row_refused(measured() [:-2] + " | 1 |", "BAD_COLUMNS"))
ok("row without its edge bars", row_refused(measured()[2:], "BAD_ROW"))
ok("row with a space after the last bar", row_refused(measured() + " ", "BAD_ROW"))
ok("empty file", refused(b"", "EMPTY"))
ok("only header and table head, no rows", refused(("\n".join([HEAD, TH, TS]) + "\n").encode(), "NO_ROWS"))
ok("header only", refused((HEAD + "\n").encode(), "BAD_TABLE_HEAD", 2))
ok("no separator line reports line 3", refused(("\n".join([HEAD, TH]) + "\n").encode(), "BAD_TABLE_HEAD", 3))
ok("high bit byte", refused(good1.replace(b"browse", b"br\xc3\xb6wse", 1), "NOT_ASCII", 4))
ok("not bytes", refused("text", "NOT_BYTES"))
ok("size over 16384", refused(good1 + b"#" * 16384, "TOO_LARGE"))
ok("size at 16384 is not refused for size", not refused(b"a" * 16384, "TOO_LARGE"))

# structure
rows = tier_rows()
ok("duplicate cell", refused(doc(rows[:2] + [rows[1]] + rows[2:]), "DUPLICATE_CELL", 6))
ok("missing cell", refused(doc(rows[:5]), "MISSING_CELL", 4))
ok("missing cell in the middle", refused(doc(rows[:2] + rows[3:]), "MISSING_CELL", 4))
ok("out of order, clients", refused(doc([rows[1], rows[0]] + rows[2:]), "OUT_OF_ORDER", 5))
ok("out of order, route", refused(doc(rows[2:4] + rows[0:2] + rows[4:]), "OUT_OF_ORDER", 6))
ok("out of order, tier", refused(doc(tier_rows("w-b-dosql") + tier_rows()), "OUT_OF_ORDER", 10))
ok("a tier with one cell only", refused(doc(tier_rows() + tier_rows("w-kind-a")[:1]), "MISSING_CELL", 10))
ok("bad tier", row_refused(measured(tier="p-approach-b"), "BAD_TIER"))
ok("bad tier, case", row_refused(measured(tier="P-approach-a"), "BAD_TIER"))
ok("bad route", row_refused(measured(route="admin"), "BAD_ROUTE"))
ok("bad clients, 2", row_refused(measured(cl="2"), "BAD_CLIENTS"))
ok("bad clients, 01", row_refused(measured(cl="01"), "BAD_CLIENTS"))
ok("bad clients, 1000", row_refused(measured(cl="1000"), "BAD_CLIENTS"))
ok("bad state word", row_refused(measured().replace("MEASURED", "OK"), "BAD_STATE"))
ok("lowercase measured", row_refused(measured().replace("MEASURED", "measured"), "BAD_STATE"))
ok("not measured row with a number", row_refused(NM.replace("not measured", "5", 1) % ("browse", "1"), "NOT_MEASURED_HAS_VALUE"))
ok("not measured words in a MEASURED row", row_refused(measured(p50="not measured"), "BAD_INTEGER"))
ok("a code for a MEASURED row with numbers", row_refused(measured().replace("MEASURED", "ARM_FAILED"), "NOT_MEASURED_HAS_VALUE"))

# header
for name, h, code in (
        ("short sha", HEAD.replace(SHA, SHA[:39]), "BAD_HEADER"),
        ("upper sha", HEAD.replace(SHA, SHA.upper().replace("0X", "0x")), "BAD_HEADER"),
        ("sha 41", HEAD.replace(SHA, SHA + "a"), "BAD_HEADER"),
        ("date 2026-02-30", HEAD.replace("2026-12-18", "2026-02-30"), "BAD_DATE"),
        ("date month 13", HEAD.replace("2026-12-18", "2026-13-01"), "BAD_DATE"),
        ("date shape", HEAD.replace("2026-12-18", "2026-1-18"), "BAD_HEADER"),
        ("mode", HEAD.replace("mode round", "mode soak"), "BAD_HEADER"),
        ("mode canary is fine", HEAD.replace("mode round", "mode canary"), None),
        ("step 0", HEAD.replace("60 s", "0 s"), "BAD_STEP"),
        ("step 61", HEAD.replace("60 s", "61 s"), "BAD_STEP"),
        ("step 1 is fine", HEAD.replace("60 s", "1 s"), None),
        ("step 060", HEAD.replace("60 s", "060 s"), "BAD_HEADER"),
        ("step 6e1", HEAD.replace("60 s", "6e1 s"), "BAD_HEADER"),
        ("tag upper", HEAD.replace("cq7k2m", "CQ7K2M"), "BAD_HEADER"),
        ("tag long", HEAD.replace("cq7k2m", "cq7k2mm"), "BAD_HEADER"),
        ("tag not cq", HEAD.replace("cq7k2m", "xx7k2m"), "BAD_HEADER"),
        ("trailing text", HEAD + " extra", "BAD_HEADER")):
    if code is None:
        try:
            lr.parse_text(doc(head=h))
            ok("header " + name, True)
        except lr.RowError:
            ok("header " + name, False)
    else:
        ok("header " + name, refused(doc(head=h), code, 1))
ok("table head changed", refused(doc(th=TH.replace("p50 ms", "p50 s")), "BAD_TABLE_HEAD", 2))
ok("table separator changed", refused(doc(ts=TS.replace("---", "--")), "BAD_TABLE_HEAD", 3))

# render_file refuses what it cannot render
def _raises(fn):
    try:
        fn()
    except lr.RowError:
        return True
    except Exception:
        return False
    return False


cell = r["cells"][("p-approach-a", "browse", 1)]
ok("render refuses a float", _raises(lambda: lr.render_file(dict(r, cells={("p-approach-a", "browse", 1): dict(cell, p50=1.5)}))))
ok("render refuses a bool", _raises(lambda: lr.render_file(dict(r, cells={("p-approach-a", "browse", 1): dict(cell, p50=True)}))))
ok("render refuses a text number", _raises(lambda: lr.render_file(dict(r, cells={("p-approach-a", "browse", 1): dict(cell, p50="12\n")}))))
ok("render refuses a state with a newline", _raises(lambda: lr.render_file(dict(r, cells={("p-approach-a", "browse", 1): dict(cell, state="MEASURED\n| x")}))))
ok("render refuses a tag with a newline", _raises(lambda: lr.render_file(dict(r, tag="cq7k2m\nx"))))
ok("render refuses a mode with text", _raises(lambda: lr.render_file(dict(r, mode="round\n"))))
ok("render refuses an unknown cell key (clients as text)", _raises(lambda: lr.render_file(dict(r, cells=dict(list(r["cells"].items()) + [(("w-kind-a", "browse", "100"), cell)])))))
ok("render refuses a cell that is not a dict", _raises(lambda: lr.render_file(dict(r, cells=dict(list(r["cells"].items())[:-1] + [(("p-approach-a", "uncached", 100), None)])))))
ok("render refuses cells that are not a dict", _raises(lambda: lr.render_file(dict(r, cells=[]))))
ok("render refuses an incomplete tier", _raises(lambda: lr.render_file(dict(r, cells={k: v for k, v in r["cells"].items() if k[1:] != ("cached", 1)}))))
bad_cells = {k: (dict(v, p50=999, p95=1) if k == ("p-approach-a", "browse", 1) else v) for k, v in r["cells"].items()}
ok("render refuses an invalid number set", _raises(lambda: lr.render_file(dict(r, cells=bad_cells))))

# MUST 27: no input byte in any message
TOX = ["::add-mask::hunter2", "::error::pwned", "::stop-commands::abc"]
leaks = []
for t in TOX:
    bad = [good1 + (t + "\n").encode(), good1.replace(b"112", t.encode(), 1), good1.replace(b"p-approach-a", t.encode(), 1),
           good1.replace(b"cq7k2m", t.encode(), 1), good1.replace(b"MEASURED", t.encode(), 1), good1.replace(b"browse", t.encode(), 1),
           good1.replace(b"# Latency", t.encode(), 1), (t + "\n").encode() + good1, good1.replace(b"\n", ("\n" + t + "\n").encode(), 2)]
    for b in bad:
        try:
            lr.parse_text(b)
            leaks.append("accepted")
        except lr.RowError as e:
            txt = str(e) + repr(e.args) + e.code
            if "::" in txt or "hunter2" in txt or "pwned" in txt or "abc" in txt:
                leaks.append(txt)
ok("MUST27 no hostile row byte is in a RowError text (%d cases)" % (len(TOX) * 9), not leaks)
ok("MUST27 the text is fixed words and a line number",
   re.fullmatch(r"latency row refused: [A-Z_]+ at line [0-9]+", str(lr.RowError("BAD_ROW", 7))) is not None)

# paths on a real disk (MUST 16, 14)
with tempfile.TemporaryDirectory() as d:
    root = os.path.join(d, "repo")
    lat = os.path.join(root, "docs", "results", "latency")
    os.makedirs(lat)

    def put(name, data, base=None):
        with open(os.path.join(base or lat, name), "wb") as f:
            f.write(data)

    def perr(tag, root_=None):
        try:
            lr.parse_file(root_ or root, tag)
        except lr.RowError as e:
            return e.code
        return None

    put("cq7k2m.md", good1)
    ok("parse_file reads a good file", lr.parse_file(root, "cq7k2m")["tag"] == "cq7k2m")
    ok("tag CQ7K2M refused before any path is built", perr("CQ7K2M") == "BAD_TAG")
    ok("tag ../x", perr("../x") == "BAD_TAG")
    ok("tag with newline", perr("cq7k2m\n") == "BAD_TAG")
    ok("tag with path", perr("cq7k2m/../cq7k2m") == "BAD_TAG")
    ok("tag of 200 characters", perr("cq" + "a" * 198) == "BAD_TAG")
    ok("tag not a string", perr(None) == "BAD_TAG")
    ok("tag of another round is NOT_FOUND", perr("cq0000") == "NOT_FOUND")
    put("cq1111.md", good1)
    ok("header tag must equal the file tag", perr("cq1111") == "TAG_MISMATCH")
    put("cq2222.md", b"")
    ok("empty file refused", perr("cq2222") == "EMPTY")
    put("cq3333.md", b"x" * 16385)
    ok("size is checked before the read (file over the cap)", perr("cq3333") == "TOO_LARGE")
    os.mkdir(os.path.join(lat, "cq4444.md"))
    ok("a dir in place of the file", perr("cq4444") == "NOT_REGULAR")
    outside = os.path.join(d, "outside.md")
    put("outside.md", good1, base=d)
    os.symlink(outside, os.path.join(lat, "cq5555.md"))
    ok("MUST16 symlink file", perr("cq5555") == "SYMLINK")
    os.symlink(os.path.join(lat, "cq7k2m.md"), os.path.join(lat, "cq6666.md"))
    ok("MUST16 symlink file that stays inside the dir is still refused", perr("cq6666") == "SYMLINK")

    # symlinked ancestors, each place
    for rel in ("docs", "docs/results", "docs/results/latency"):
        r2 = os.path.join(d, "repo2-" + rel.replace("/", "_"))
        os.makedirs(os.path.join(r2, "docs", "results", "latency"))
        real = os.path.join(d, "real-" + rel.replace("/", "_"))
        parent = os.path.join(r2, *rel.split("/")[:-1]) if "/" in rel else r2
        target = os.path.join(parent, rel.split("/")[-1])
        os.rename(target, real)
        os.symlink(real, target)
        os.makedirs(os.path.join(real, *(["results", "latency"] if rel == "docs" else ["latency"] if rel == "docs/results" else [])), exist_ok=True)
        full = os.path.join(r2, "docs", "results", "latency")
        os.makedirs(full, exist_ok=True) if os.path.isdir(os.path.dirname(full)) else None
        try:
            put("cq7k2m.md", good1, base=full)
        except OSError:
            pass
        ok("MUST16 symlinked %s refused by parse_file" % rel, perr("cq7k2m", r2) == "SYMLINK")
        p = subprocess.run([sys.executable, "-I", MOD, "--check-dir", full], capture_output=True, text=True)
        ok("MUST16 symlinked %s refused by --check-dir (exit 2)" % rel, p.returncode == 2)
    r3 = os.path.join(d, "repo3")
    os.makedirs(os.path.join(r3, "docs", "results"))
    with open(os.path.join(r3, "docs", "results", "latency"), "wb") as f:
        f.write(good1)
    ok("a file in place of the latency dir", perr("cq7k2m", r3) == "NOT_DIR")
    ok("absent dir under parse_file is NOT_FOUND", perr("cq7k2m", os.path.join(d, "nowhere")) == "NOT_FOUND")

    # CLI
    def cli(*a):
        p = subprocess.run([sys.executable, "-I", MOD] + list(a), capture_output=True, text=True)
        return p.returncode, p.stdout, p.stderr

    good_dir = os.path.join(d, "g", "docs", "results", "latency")
    os.makedirs(good_dir)
    put("cq7k2m.md", good1, base=good_dir)
    put("cq8888.md", good2.replace(b"cq7k2m", b"cq8888"), base=good_dir)
    rc, out, err = cli("--check-dir", good_dir)
    ok("CLI good dir exits 0 and counts", rc == 0 and "2 run file(s) ok" in out and err == "")
    rc, out, err = cli("--check-dir", os.path.join(d, "absent", "docs", "results", "latency"))
    ok("CLI absent dir exits 0", rc == 0)
    rc, out, err = cli("--check-dir", os.path.join(d, "g", "docs", "results", "latency") + "/")
    ok("CLI trailing slash is fine", rc == 0)
    here = os.getcwd()
    os.chdir(os.path.join(d, "g"))
    rc, out, err = cli("--check-dir", "docs/results/latency")
    ok("CLI relative path as CI writes it", rc == 0)
    os.chdir(here)
    rc, out, err = cli()
    ok("CLI no args exits 2", rc == 2)
    rc, out, err = cli("--check-dir")
    ok("CLI missing dir arg exits 2", rc == 2)
    rc, out, err = cli("--check-dir", good_dir, "extra")
    ok("CLI extra arg exits 2", rc == 2)
    rc, out, err = cli("--check-dir", "a/../b")
    ok("CLI dotdot dir exits 2", rc == 2)

    def bad_dir(name, data=None, mk=None):
        b = os.path.join(d, "bd-" + name, "docs", "results", "latency")
        os.makedirs(b)
        put("cq7k2m.md", good1, base=b)
        if data is not None:
            put(name, data, base=b)
        if mk:
            mk(b)
        return cli("--check-dir", b)

    rc, out, err = bad_dir("empty", mk=lambda b: put("cq9999.md", b"", b))
    ok("CLI an empty file exits 2 and names tag and line", rc == 2 and "cq9999" in err and "EMPTY" in err and out == "")
    rc, out, err = bad_dir("badname", mk=lambda b: put("notes.md", b"x", b))
    ok("CLI a bad name exits 2 with the fixed words", rc == 2 and "a file with a bad name" in err and "notes" not in err)
    rc, out, err = bad_dir("upper", mk=lambda b: put("CQ7K2N.md", good1, b))
    ok("CLI an upper case name exits 2", rc == 2 and "CQ7K2N" not in err)
    rc, out, err = bad_dir("subdir", mk=lambda b: os.mkdir(os.path.join(b, "cq9999.md")))
    ok("CLI a subdir named like a run exits 2", rc == 2)
    rc, out, err = bad_dir("subdir2", mk=lambda b: os.mkdir(os.path.join(b, "x")))
    ok("CLI a subdir exits 2", rc == 2)
    rc, out, err = bad_dir("link", mk=lambda b: os.symlink(os.path.join(b, "cq7k2m.md"), os.path.join(b, "cq9999.md")))
    ok("CLI a symlink entry exits 2", rc == 2 and "SYMLINK" in err)
    rc, out, err = bad_dir("badrow", mk=lambda b: put("cq9999.md", good1.replace(b"cq7k2m", b"cq9999").replace(b"112", b"-1", 1), b))
    ok("CLI a bad row exits 2 with its line", rc == 2 and "BAD_INTEGER" in err and "cq9999 at line 4" in err)
    rc, out, err = bad_dir("mismatch", mk=lambda b: put("cq9999.md", good1, b))
    ok("CLI header tag different from the name exits 2", rc == 2 and "TAG_MISMATCH" in err)
    # F1: other spellings of the same dir must read the same files
    sp = os.path.join(d, "sp")
    spl = os.path.join(sp, "docs", "results", "latency")
    os.makedirs(spl)
    put("cq7k2m.md", b"garbage\n", base=spl)
    for name, arg in (("trailing dot", spl + "/."), ("double slash", sp + "/docs//results/latency"), ("dot part", sp + "/docs/./results/latency"),
                      ("trailing slashes", spl + "//"), ("dot first", sp + "/./docs/results/latency")):
        rc, out, err = cli("--check-dir", arg)
        ok("F1 --check-dir with a bad file, spelling: " + name, rc == 2 and "cq7k2m" in err and "BAD_HEADER" in err)
    os.chdir(sp)
    for name, arg in (("relative trailing dot", "docs/results/latency/."), ("relative double slash", "docs//results/latency"),
                      ("relative dot part", "docs/./results/latency"), ("relative ./ start", "./docs/results/latency")):
        rc, out, err = cli("--check-dir", arg)
        ok("F1 --check-dir with a bad file, spelling: " + name, rc == 2 and "BAD_HEADER" in err)
    os.chdir(here)
    # F2: a long integer is a refusal with exit 2 and no traceback
    rc, out, err = bad_dir("longint", mk=lambda b: put("cq9999.md", good1.replace(b"cq7k2m", b"cq9999").replace(b"112", b"9" * 5000, 1), b))
    ok("F2 CLI 5000 digit cell exits 2, names tag and line 4, no traceback", rc == 2 and "BAD_INTEGER in file cq9999 at line 4" in err and "Traceback" not in err and out == "")
    # MUST 27 through the CLI
    for t in TOX:
        hostile = good1.replace(b"cq7k2m", b"cq9999").replace(b"112", t.encode(), 1)
        rc, out, err = bad_dir("host" + str(TOX.index(t)), mk=lambda b, h=hostile: put("cq9999.md", h, b))
        ok("MUST27 CLI prints no hostile byte (%s)" % t[:12], rc == 2 and "::" not in out + err and "hunter2" not in out + err and "pwned" not in out + err)
        rc, out, err = bad_dir("hostn" + str(TOX.index(t)), mk=lambda b, n=t: put(n + ".md", b"x", b))
        ok("MUST27 CLI prints no hostile file name (%s)" % t[:12], rc == 2 and "::" not in out + err and "hunter2" not in out + err and "pwned" not in out + err)

# source check: the module names none of the dangerous calls
src = open(MOD).read()
tree = ast.parse(src)
names = set()
for n in ast.walk(tree):
    if isinstance(n, ast.Name):
        names.add(n.id)
    elif isinstance(n, ast.Attribute):
        names.add(n.attr)
    elif isinstance(n, ast.Import):
        names.update(a.name.split(".")[0] for a in n.names)
    elif isinstance(n, ast.ImportFrom):
        names.add((n.module or "").split(".")[0])
BAD = {"eval", "exec", "subprocess", "socket", "urllib", "http", "importlib", "__import__", "system", "popen", "ctypes", "pickle", "marshal", "shutil", "requests"}
ok("the module names none of eval, exec, subprocess, socket, urllib, importlib, __import__, os.system", not (names & BAD))
ok("the module text holds none of those words either", not re.search(r"\b(eval|exec|subprocess|socket|urllib|importlib|__import__|os\.system)\b", src))
ok("the source check can fail (a planted name is seen)", bool({"eval"} & {n.id for n in ast.walk(ast.parse("eval('1')")) if isinstance(n, ast.Name)}))
ok("constants match the contract", lr.MS_MAX == 120000 and lr.REQ_CEILING == 30000 and lr.SAMPLE_FLOOR == 20 and lr.MAX_BYTES == 16384
   and lr.STEP_MAX_S == 60 and lr.LATENCY_DIR == "docs/results/latency" and lr.TIERS == ("p-approach-a", "p-paid-dosql", "w-kind-a", "w-b-dosql")
   and lr.ROUTES == ("browse", "cached", "uncached") and lr.CLIENTS == (1, 100) and len(lr.CODES) == 7 and lr.TAG_RE.pattern == "cq[a-z0-9]{4}")

print("%d failed" % fails)
sys.exit(1 if fails else 0)
