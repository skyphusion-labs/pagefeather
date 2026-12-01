#!/usr/bin/env python3
"""README conformance table, generated from docs/results.md (#1541).

The README holds a block between two markers:

    <!-- conformance:begin run=#1558 -->
    ...generated...
    <!-- conformance:end -->

The `run=` tag names the conformance run. Every docs/results.md row whose Id starts with that tag
is read. An Id is `<tag> <tier> <suite>`, where suite is wp, wc or wc-api (one row may hold
`wc and wc-api`). The table cell is the row's own bold result: `**N of T expected, ...**`,
`**N expected, M unexpected of T**`, or `**STOP...**`. Nothing in the block is typed by hand,
so the README cannot drift from the measured rows.

A second, optional block holds the measured write-load limit of the built-in database (#1572):

    <!-- limit:begin run=#1572 -->
    ...generated...
    <!-- limit:end -->

Every docs/results.md row whose Id starts with `<tag> limit ` is read. Its bold result is
`**N of T ok, W write-loss, R resets**`. The block is a table of those rows, so the README holds no number that
docs/results.md does not.

Usage:
  readme_conformance.py [--check] [README] [RESULTS]
Without --check the block is rewritten in place. With --check the script exits 1 when the block
differs from what docs/results.md gives, and prints the expected block.
Exit 2 when the markers, the run tag or any row is missing or cannot be read.
"""
import re
import sys

BEGIN = re.compile(r"<!-- conformance:begin run=(#\d+) -->\n")
END = "<!-- conformance:end -->"
LIMIT_BEGIN = re.compile(r"<!-- limit:begin run=(#\d+) -->\n")
LIMIT_END = "<!-- limit:end -->"
LIMIT_RESULT = re.compile(r"^\*\*(\d+) of (\d+) ok, (\d+) write-loss, (\d+) resets\*\*")
SUITES = ("wp", "wc", "wc-api")
SUITE_NAMES = {"wp": "WordPress", "wc": "WooCommerce", "wc-api": "WooCommerce REST API"}
RAN_OF = re.compile(r"^\*\*(\d+) of (\d+) expected, (\d+) unexpected\*\*")
RAN_UN = re.compile(r"^\*\*(\d+) expected, (\d+) unexpected of (\d+)\*\*")
STOP = re.compile(r"^\*\*STOP")
CLASS = re.compile(r"(\d+) (SUITE|LATENCY|NOT REPRODUCED)\b")
ISSUE = re.compile(r"#(\d{3,5})\b")
REPO = "https://github.com/skyphusion-labs/pagefeather/issues/"


def die(msg):
    print("readme_conformance: " + msg, file=sys.stderr)
    sys.exit(2)


def cells(line):
    parts = [c.strip() for c in line.strip().strip("|").split(" | ")]
    return parts if len(parts) >= 6 else None


def read_rows(results_text, tag):
    rows = []
    for line in results_text.splitlines():
        if not line.startswith("| " + tag + " "):
            continue
        c = cells(line)
        if c is None:
            die("row cannot be split into 6 cells: " + line[:80])
        rid, plan, date, _wr, command, result = c[0], c[1], c[2], c[3], " | ".join(c[4:-1]), c[-1]
        name = rid[len(tag) + 1:]
        m = re.match(r"^(.*?) (wc and wc-api|wp|wc|wc-api)$", name)
        if not m:
            die("row Id does not end in a suite: " + rid)
        tier = m.group(1)
        suites = ("wc", "wc-api") if m.group(2) == "wc and wc-api" else (m.group(2),)
        rows.append({"tier": tier, "plan": plan, "date": date, "command": command, "result": result,
                     "suites": suites})
    if not rows:
        die("no docs/results.md row starts with " + tag)
    return rows


def cell(result):
    m = RAN_OF.match(result)
    if m:
        return "%s of %s" % (m.group(1), m.group(2))
    m = RAN_UN.match(result)
    if m:
        return "%s of %s" % (m.group(1), m.group(3))
    if STOP.match(result):
        return "not measured"
    die("result cell has no bold count or STOP: " + result[:80])


def notes(rows):
    """Failure classes and our open bugs, read from the result cells of one tier."""
    classes = {}
    ours = False
    issues = []
    for r in rows:
        found = CLASS.findall(r["result"])
        for n, k in found:
            classes[k] = classes.get(k, 0) + int(n)
        if "NOT REPRODUCED" in r["result"] and not any(k == "NOT REPRODUCED" for _, k in found):
            classes["NOT REPRODUCED"] = classes.get("NOT REPRODUCED", 0) + 1  # a single test named in prose
        if "OURS" in r["result"].replace("OURS-new", ""):
            ours = True
        for i in ISSUE.findall(r["result"]):
            if i not in issues:
                issues.append(i)
    parts = []
    if ours:
        parts.append("ours (data loss)")
    for k in ("SUITE", "LATENCY", "NOT REPRODUCED"):
        if k in classes:
            parts.append("%d %s" % (classes[k], k.lower()))
    if issues:
        parts.append(", ".join("[#%s](%s%s)" % (i, REPO, i) for i in issues))
    return "; ".join(parts) if parts else "none"


def build(results_text, tag):
    rows = read_rows(results_text, tag)
    tiers = []
    for r in rows:
        if r["tier"] not in tiers:
            tiers.append(r["tier"])
    stock = [t for t in tiers if t.startswith("stock")]
    order = stock + [t for t in tiers if t not in stock]
    dates = sorted({r["date"] for r in rows})
    builds = sorted({m for r in rows for m in re.findall(r"\bMain ([0-9a-f]{7,40})\b", r["command"])})
    engines = sorted({m for r in rows for m in re.findall(r"engine(?: tag)? ([0-9a-f]{7,40})\b", r["command"])})
    pins = []
    for r in rows:
        for p in re.findall(r"suite pin ([^;|]+?\))", r["command"]):
            if p not in pins:
                pins.append(p)
    out = ["| Tier | Plan | " + " | ".join(SUITE_NAMES[s] for s in SUITES) + " | Failures by class, our open bugs |",
           "| --- | --- | " + " | ".join("---" for _ in SUITES) + " | --- |"]
    for t in order:
        trows = [r for r in rows if r["tier"] == t]
        by = {}
        for r in trows:
            for s in r["suites"]:
                by[s] = cell(r["result"])
        plan = trows[0]["plan"]
        note = "reference" if t in stock else notes(trows)
        out.append("| %s | %s | %s | %s |" % (t, plan, " | ".join(by.get(s, "not run") for s in SUITES), note))
    out.append("")
    out.append("Passed tests of expected, per suite. Run %s, %s. Build %s, engine %s. Suite pins: %s. "
               "Every row, its command and its raw run: [results](docs/results.md). "
               "Each failing test with its class: [classification](docs/results-raw/ev1130/README.md)."
               % (tag, ", ".join(dates), ", ".join(builds) or "n/a", ", ".join(engines) or "n/a",
                  "; ".join(pins) or "n/a"))
    return "\n".join(out) + "\n"


def build_limit(results_text, tag):
    """The write-load limit table (#1572), one line per docs/results.md row whose Id starts with '<tag> limit '."""
    rows = []
    for line in results_text.splitlines():
        if not line.startswith("| " + tag + " limit "):
            continue
        c = cells(line)
        if c is None:
            die("limit row cannot be split into 6 cells: " + line[:80])
        m = LIMIT_RESULT.match(c[-1])
        if not m:
            die("limit row result is not '**N of T ok, W write-loss, R resets**': " + c[0])
        rows.append((c[0][len(tag) + 7:], c[1], c[2], m.groups()))
    if not rows:
        die("no docs/results.md row starts with '%s limit '" % tag)
    out = ["| Window | Plan | Date (UTC) | Batch writes answered ok | write-loss events | Isolate resets |", "| --- | --- | --- | --- | --- | --- |"]
    for name, plan, date, (ok, total, wl, rs) in rows:
        out.append("| %s | %s | %s | %s of %s | %s | %s |" % (name, plan, date, ok, total, wl, rs))
    out.append("")
    out.append("One window is 16 batch product creates on one throwaway site. Run %s. Build ids, the protocol and the raw lines: [results](docs/results.md)." % tag)
    return "\n".join(out) + "\n"


def main(argv):
    check = "--check" in argv
    args = [a for a in argv if a != "--check"]
    readme = args[0] if len(args) > 0 else "README.md"
    results = args[1] if len(args) > 1 else "docs/results.md"
    try:
        text = open(readme, encoding="utf-8").read()
        rtext = open(results, encoding="utf-8").read()
    except OSError as e:
        die(str(e))
    m = BEGIN.search(text)
    if not m or END not in text[m.end():]:
        die("markers not found in " + readme)
    blocks = [(m, END, build(rtext, m.group(1)), "conformance")]
    lm = LIMIT_BEGIN.search(text)
    if lm:
        if LIMIT_END not in text[lm.end():]:
            die("limit end marker not found in " + readme)
        blocks.append((lm, LIMIT_END, build_limit(rtext, lm.group(1)), "limit"))
    # Rewrite from the last block to the first, so earlier offsets stay valid.
    new = text
    differs = []
    for bm, endm, want, name in sorted(blocks, key=lambda b: -b[0].start()):
        end = new.index(endm, bm.end())
        have = new[bm.end():end]
        if have != want:
            differs.append((name, bm.group(1), want))
            new = new[:bm.end()] + want + new[end:]
    if check:
        if differs:
            for name, tag, want in differs:
                print("README %s block differs from docs/results.md. Run tests/ci/readme_conformance.py. Expected:" % name)
                print(want)
            return 1
        print("README blocks match docs/results.md (%s)" % ", ".join("%s %s" % (b[3], b[0].group(1)) for b in blocks))
        return 0
    if differs:
        open(readme, "w", encoding="utf-8").write(new)
        print("README blocks rewritten: " + ", ".join(d[0] for d in differs))
    else:
        print("README blocks already current")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
