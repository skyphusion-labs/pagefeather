#!/usr/bin/env python3
"""README conformance table, generated from docs/results.md and docs/results/runs/*.md (#1541, #2993).

The README holds a block between two markers:

    <!-- conformance:begin run=#1558,#1682 -->
    ...generated...
    <!-- conformance:end -->

The `run=` value is one or more run tags, comma separated, oldest first. A tag is `#<number>` or
lowercase words joined by hyphens (`rc1212-b11`). A tag may carry a tier filter, `tag:prefix` (for example
`#2068:stock`): then only the rows of that tag whose tier starts with the prefix are read.
Every docs/results.md row whose Id starts with a tag is read. An Id is `<tag> <tier> <suite>`, where suite
is wp, wc or wc-api (one row may hold `wc and wc-api`; a row may end `, repeat`). A row whose Id ends in
` serial` is not a suite arm: it is skipped, but its plan counts for the next rule and its build counts for the footer. A plan cell `As above`
takes the plan of the row before it in the same tag (the script exits 2 when there is none).
A tier is one setup: the plan text of its rows WITHOUT the Azure region (#4731), so a move to a new region makes no second row. The regions of the rows
behind the cells are named in one line under the table.
A table cell comes from the LAST listed run that has a row for that tier and suite; the Measured column is the date of the newest count in the row, and a cell with an older date carries it; inside that run
a `, repeat` row wins over the first row. The cell is the row's own bold result:
`**N of T expected, ...**`, `**N expected, M unexpected of T**` (M skipped may follow), or
`**median M of T over K runs (A to B)**` (several runs of one arm, #2068: the cell is
"median M of T (K runs, A to B)"), or `**STOP...**` / `**NOT RUN...**` (read as "not measured"). No row at all also reads "not measured".
A row COLLECT writes for a box that did not end cleanly (`**STOP, box failed: ...**`, #4079; `**NOT RUN, deadline: ...**`, `arm cut ...` or `aborted: ...`, #4273) does not replace an earlier result of that tier and suite; a line under the table then says so, with the reason.
Nothing in the block is typed by hand, so the README cannot drift from the measured rows.

A second, optional block holds the measured write-load limit of the built-in database (#1572):

    <!-- limit:begin run=#1572 -->
    ...generated...
    <!-- limit:end -->

Every docs/results.md row whose Id starts with `<tag> limit ` is read. Its bold result is
`**N of T ok, W write-loss, R resets**`. The block is a table of those rows, so the README holds no number that
docs/results.md does not.

The README holds one conformance table (#4731). A canary or nightly run has no block of its own and changes no cell: its
rows stay in docs/results.md. One exception (#4793): the block starts with a dated line for each setup and suite where a
canary that is newer than the table has a failed name that the baseline does not list. The newest such canary is named.
The line goes when the table holds a result of that setup and suite that is as new. It is made from the canary row
(`mode canary`, box and SITE_KIND) and its name list, with the list rules below. So there is no line for a canary of the
same day as the table result, for one with no name list that adds up to the row, or for a name that could not be read.

The failure column counts failed tests by name (#4731). The list of a cell is the section for its site kind and suite in docs/results/failures/<round tag>.md (the round
and the job come from the box, its plan letter and SITE_KIND of the row's command; a list has one section per job, so it does not say which box of that job it came from), and
tests/ci/name_baseline.py compares it with tests/ci/name_baseline.json: by design, known, unstable and new. A list counts only when the row states its own unexpected count (a
median row does not) and the names plus unreadable equal it. A counted round that the baseline was pinned from is named under the table. A cell with failed tests and no such list reads "no name list" and keeps the
classes of its row. A row for two suites has no list for either. A list or a baseline that the strict readers refuse exits 2.
An EMPTY list file is not refused here: it reads as no list. `failure_rows.py --check-repo` refuses it.

The classification link is the first raw-run directory (`docs/results-raw/<dir>/`) cited by a row the table
used: the newest tag's rows first, then earlier tags, newest first. A stock row's folder is not used while another row of a listed run cites one (#4731). The failing test names are linked too (#3215): a round's rows name their box (`box cq7k2mw-b01`), and the newest round whose file
`docs/results/failures/<cq tag>.md` exists is linked after the classification (the folder is `results/failures/` next to RESULTS, or the one given by `--failures DIR`),
and so is each other round whose list gave a count of the table. For the link only the file NAME matters; for the counts the list is read with the strict reader of tests/ci/failure_rows.py. The build is `Main <sha>` or `Release vX.Y.Z <sha>` (#4218) in a
row's command cell, with or without a backtick before the sha.

Rows come from RESULTS (docs/results.md, the history) and from every `*.md` file in the runs folder
(docs/results/runs/, one file per hand-recorded run, #2993), read in sorted file name order and joined after
RESULTS. A row in a run file is read by the same code and the same strict rules as a row in RESULTS. The runs
folder is `results/runs/` next to RESULTS, or the folder given by `--runs DIR`. A missing folder holds no rows.

Usage:
  readme_conformance.py [--check] [--runs DIR] [--failures DIR] [--baseline FILE] [README] [RESULTS]
Without --check the block is rewritten in place. With --check the script exits 1 when the block
differs from what docs/results.md gives, and prints the expected block.
Exit 2 when the markers, the run tag or any row is missing or cannot be read.
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import failure_rows as FR  # noqa: E402  (the one reader of the failing-test files)
import name_baseline as NB  # noqa: E402  (the one reader and comparison of the pinned names)

BASELINE = os.path.join(HERE, NB.BASELINE_NAME)
ROW_BOX = re.compile(r"box `(cq[a-z0-9]{4})([pw])-b[0-9]{2}`")
ROW_KIND = re.compile(r"\bSITE_KIND ([a-z-]+),")
TAG = r"(?:#\d+|[a-z0-9]+(?:-[a-z0-9]+)*)(?::[A-Za-z0-9_.-]+)?"
BEGIN = re.compile(r"<!-- conformance:begin run=(%s(?:,%s)*) -->\n" % (TAG, TAG))
RAW_DIR = re.compile(r"docs/results-raw/([A-Za-z0-9_-]+)/")
END = "<!-- conformance:end -->"
LIMIT_BEGIN = re.compile(r"<!-- limit:begin run=(#\d+) -->\n")
LIMIT_END = "<!-- limit:end -->"
LIMIT_RESULT = re.compile(r"^\*\*(\d+) of (\d+) ok, (\d+) write-loss, (\d+) resets\*\*")
SUITES = ("wp", "wc", "wc-api")
SUITE_NAMES = {"wp": "WordPress", "wc": "WooCommerce", "wc-api": "WooCommerce REST API"}
RAN_OF = re.compile(r"^\*\*(\d+) of (\d+) expected, (\d+) unexpected\*\*")
RAN_UN = re.compile(r"^\*\*(\d+) expected, (\d+) unexpected(?:, (\d+) skipped)? of (\d+)\.?\*\*")
RAN_MED = re.compile(r"^\*\*median (\d+(?:\.\d+)?) of (\d+) over (\d+) runs \((\d+) to (\d+)\)\.?\*\*")
STOP = re.compile(r"^\*\*(STOP|NOT RUN)")
STOP_SEEN = re.compile(r"^\*\*(?:STOP|NOT RUN)[^*]*?\b(\d+) unexpected of \d+ seen\b")
ISSUE = re.compile(r"#(\d{3,5})\b")
REPO = "https://github.com/skyphusion-labs/pagefeather/issues/"
REGION = re.compile(r"(, Azure) ([a-z]+[0-9]*)(?=\))")   # "Azure eastus2)" at the end of a plan cell (#4731)
ISO_DATE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
SMALL_ID = re.compile(r"^(?:[a-z0-9]+(?:-[a-z0-9]+)*) (.+) (wp|wc|wc-api)$")


def setup_of(plan):
    """The name of a setup: its plan text without the Azure region."""
    return REGION.sub(r"\1", plan)


def date_of(row):
    found = ISO_DATE.findall(row["date"])
    if not found:
        die("row has a count and no YYYY-MM-DD date: %s %s" % (row["tag"], row["tier"]))
    return found[-1]


def regions_of(picks, by):
    """The Azure regions of the rows behind the counts of one setup: "eastus2", or "WordPress eastus2, WooCommerce eastus"; "" for none."""
    got = [(s, REGION.search(picks[s]["plan"])) for s in SUITES if s in picks and by[s] != "not measured"]
    got = [(s, m.group(2)) for s, m in got if m]
    if len({r for _s, r in got}) > 1:
        return ", ".join("%s %s" % (SUITE_NAMES[s], r) for s, r in got)
    return got[0][1] if got else ""


def die(msg):
    print("readme_conformance: " + msg, file=sys.stderr)
    sys.exit(2)


def cells(line):
    parts = [c.strip() for c in line.strip().strip("|").split(" | ")]
    return parts if len(parts) >= 6 else None


def read_rows(results_text, tag, prefix=None):
    rows = []
    skipped = []  # command cells of skipped non-suite rows: their build ids still belong to the tag
    prev_plan = None
    for line in results_text.splitlines():
        if not line.startswith("| " + tag + " "):
            continue
        c = cells(line)
        if c is None:
            die("row cannot be split into 6 cells: " + line[:80])
        rid, plan, date, _wr, command, result = c[0], c[1], c[2], c[3], " | ".join(c[4:-1]), c[-1]
        name = rid[len(tag) + 1:]
        if plan == "As above":
            if prev_plan is None:
                die("plan cell is 'As above' with no row before it in " + tag + ": " + rid)
            plan = prev_plan
        prev_plan = plan
        if name.endswith(" serial"):
            skipped.append(command)
            continue
        m = re.match(r"^(.*?) (wc and wc-api|wp|wc|wc-api)(, repeat)?$", name)
        if not m:
            die("row Id does not end in a suite: " + rid)
        tier = m.group(1)
        if prefix is not None and not tier.startswith(prefix):
            continue
        suites = ("wc", "wc-api") if m.group(2) == "wc and wc-api" else (m.group(2),)
        rows.append({"tier": tier, "plan": plan, "date": date, "command": command, "result": result,
                     "suites": suites, "repeat": bool(m.group(3)), "tag": tag})
    if not rows:
        die("no docs/results.md row starts with " + tag + (" with a tier starting " + prefix if prefix else ""))
    return rows, skipped


def cell(result):
    m = RAN_OF.match(result)
    if m:
        return "%s of %s" % (m.group(1), m.group(2))
    m = RAN_UN.match(result)
    if m:
        return "%s of %s" % (m.group(1), m.group(4))
    m = RAN_MED.match(result)
    if m:
        return "median %s of %s (%s runs, %s to %s)" % m.groups()
    if STOP.match(result):
        return "not measured"
    die("result cell has no bold count or STOP: " + result[:80])


# The rows COLLECT writes for a box or arm that did not end cleanly: a failed job (#4079), the deadline, the time cap, a stopped canary (#4273). Each pattern is the same text as in
# _RESULT of tests/conformance/round/results.py (the test compares them, #4281). A row in any other words is a person's statement: it blanks the cell and its text is not copied.
_N = r"[0-9]{1,7}"
# the words of a failed site add in such a row (#4185): the same lists as ADD_CLASSES and ADD_STEPS in tests/conformance/round/classify.py
_ADD_CLASSES = ("grants-404", "grants-5xx", "grants-other", "grants-job", "ocv-status", "ocv-install", "ocv-readback", "upload", "redact", "unreachable", "install", "build-failed",
                "post-check", "incomplete", "refused", "terraform", "wrangler", "mysql", "timeout", "empty", "other")
_ADD_STEPS = ("none", "build", "data-plane", "user-upload", "dispatcher", "site-wait", "grants-guard", "install", "measure", "artifact", "site-check")
UNCLEAN = (r"\*\*NOT RUN, deadline: the box was removed at its deadline without being read\.\*\*",
           r"\*\*NOT RUN, arm cut by the [0-9]{1,6} s time cap(; %s expected, %s unexpected of %s seen)?\.\*\*" % (_N, _N, _N),
           r"\*\*NOT RUN, aborted: cq[a-z0-9]{4}[pw]-b[0-9]{2} [A-Z0-9_]{1,40}\.\*\*",
           r"\*\*STOP, box failed: [A-Z0-9_]{1,40}(; site add (%s) at step (%s))?(; %s expected, %s unexpected of %s seen)?\.\*\*" % ("|".join(_ADD_CLASSES), "|".join(_ADD_STEPS), _N, _N, _N))


def unclean(result):
    """The reason in a row COLLECT wrote for a run that did not end cleanly, with any counts it saw; "" for every other row."""
    if not any(re.fullmatch(p, result) for p in UNCLEAN):
        return ""
    return result.split(", ", 1)[1][:-len(".**")].split(": the box was removed", 1)[0]


RELEASE = r"v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}"


def is_release(row):
    return bool(re.match(r"Release %s `" % RELEASE, row["command"]))


CLASS_NAMES = {"SUITE": "suite", "LATENCY": "latency", "NOT REPRODUCED": "not reproduced", "OPEN": "unexplained"}
CLASS_ALT = "SUITE|LATENCY|NOT REPRODUCED|OPEN|OURS(?!-new)"
# "N CLASS", "All N are CLASS", "The one failure (...) is CLASS" (a row with one or all failures named in prose).
COUNTS = (re.compile(r"(\d+) (%s)\b" % CLASS_ALT), re.compile(r"All (\d+) are (%s)\b" % CLASS_ALT),
          re.compile(r"The one failure[^:]*? is (%s)\b" % CLASS_ALT))
OURS_RE = re.compile(r"(?:(\d+) |All (\d+) are )?OURS\b(?!-new)")


def unexpected_of(result):
    """The unexpected count a result cell states, 0 when it states none. A STOP or NOT RUN row can state the failures it saw (#4768)."""
    m = RAN_OF.match(result)
    if m:
        return int(m.group(3))
    m = RAN_UN.match(result) or STOP_SEEN.match(result)
    if not m:
        return 0
    return int(m.group(1) if m.re is STOP_SEEN else m.group(2))


def classified_of(txt):
    """How many failures one result cell classes: every counted class, one per prose form, and one per OURS."""
    n = sum(int(c) for c, _k in COUNTS[0].findall(txt)) + sum(int(c) for c, _k in COUNTS[1].findall(txt)) + len(COUNTS[2].findall(txt))
    for m in OURS_RE.finditer(txt):
        c = m.group(1) or m.group(2)
        n += int(c) if c is not None else 1
    return n


def notes(rows, skip_issues=(), count_unclassified=True):
    """Failure classes and our open bugs, read from the result cells of the rows a tier's cells came from.
    A row with unexpected tests that its cell does not class is counted as unclassified (#3133): a tier never reads "none" while a test failed."""
    classes = {}
    ours = False
    issues = []
    unclassified = 0
    for r in rows:
        txt = r["result"]
        unclassified += max(0, unexpected_of(txt) - classified_of(txt))
        for n, k in COUNTS[0].findall(txt) + COUNTS[1].findall(txt):
            classes[k] = classes.get(k, 0) + int(n)
        for k in COUNTS[2].findall(txt):
            classes[k] = classes.get(k, 0) + 1
        for m in OURS_RE.finditer(txt):
            n = m.group(1) or m.group(2)
            if n is None or int(n) > 0:
                ours = True
        for i in ISSUE.findall(txt):
            if "#" + i not in skip_issues and i not in issues:
                issues.append(i)
    parts = []
    if classes.get("OURS"):
        parts.append("%d ours (data loss)" % classes["OURS"])
    elif ours:
        parts.append("ours (data loss)")
    for k in ("SUITE", "LATENCY", "OPEN", "NOT REPRODUCED"):
        if k in classes:
            parts.append("%d %s" % (classes[k], CLASS_NAMES[k]))
    if unclassified and count_unclassified:
        parts.append("%d unclassified" % unclassified)
    if issues:
        parts.append(", ".join("[#%s](%s%s)" % (i, REPO, i) for i in issues))
    return "; ".join(parts) if parts else "none"


def listed_names(row, suite, failures_dir, baseline):
    """(round tag, the names that failed in the run of `row` by class), or None when the run has no committed list. `baseline` is a function that loads it once."""
    box, site = ROW_BOX.search(row["command"]), ROW_KIND.search(row["command"])
    kind = FR._JOB.get((box.group(2), site.group(1))) if box and site else None
    if failures_dir is None or kind is None:
        return None
    if not (RAN_OF.match(row["result"]) or RAN_UN.match(row["result"])):   # a median row states no unexpected count, so no list adds up to it
        return None
    path = os.path.join(failures_dir, box.group(1) + ".md")
    if not os.path.isfile(path) or os.path.islink(path):
        return None
    try:
        with open(path, "rb") as f:
            data = f.read(FR.MAX_BYTES + 1)
        if not data:   # a name-only placeholder (results.apply_readme, #3215): it links the file and lists nothing
            return None
        listed = FR.parse_text(data)
    except (OSError, FR.RowError) as e:
        die("failing-test file of %s: %s" % (box.group(1), e))
    if listed["tag"] != box.group(1):
        die("failing-test file of %s is of another round" % box.group(1))
    sec = listed["sections"].get((kind, suite))
    # A list that does not add up to its row is not the list of that run (a second box of the same kind, for example).
    if sec is None or sec["state"] != FR.READ or len(sec["names"]) + sec["unreadable"] != unexpected_of(row["result"]):
        return None
    return box.group(1), NB.compare(baseline(), kind, suite, sec["state"], sec["names"], sec["unreadable"])


def name_counts(row, suite, failures_dir, baseline):
    """listed_names as the words of a failure cell."""
    found = listed_names(row, suite, failures_dir, baseline)
    if found is None:
        return None
    tag, got = found
    text = "%d by design, %d known, %d unstable, %d new" % tuple(len(got[k]) for k in ("by_design", "known", "unstable", "new"))
    return tag, text + (", %d with no readable name" % got["unreadable"] if got["unreadable"] else "")


def kind_of(row):
    """The job kind of the box of a row ("p-approach-a"), or None."""
    box, site = ROW_BOX.search(row["command"]), ROW_KIND.search(row["command"])
    return FR._JOB.get((box.group(2), site.group(1))) if box and site else None


def small_rounds(results_text):
    """The suite rows of every small round (mode canary), in file order. A row that does not have this shape is not one."""
    for line in results_text.splitlines():
        c = cells(line) if line.startswith("| ") and "mode canary" in line else None
        m = SMALL_ID.match(c[0]) if c else None
        days = ISO_DATE.findall(c[2]) if m else []
        if days:
            yield {"tier": m.group(1), "suite": m.group(2), "date": days[-1], "command": " | ".join(c[4:-1]), "result": c[-1]}


def newer_names(results_text, shown, failures_dir, baseline):
    """One line for each setup and suite where a small round that is newer than the table has a failed name that the baseline does not list (#4793).
    `shown` holds (job kind, suite, date) of every counted cell of the table. The newest such round is named. It goes when the table holds a newer result."""
    found = {}
    for row in small_rounds(results_text):
        kind, suite = kind_of(row), row["suite"]
        dates = [d for k, s, d in shown if s == suite and k == kind] or [d for _k, s, d in shown if s == suite]
        if kind is None or (dates and row["date"] <= max(dates)):
            continue
        names = listed_names(row, suite, failures_dir, baseline)
        if names and names[1]["new"] and ((kind, suite) not in found or row["date"] >= found[(kind, suite)][0]):
            found[(kind, suite)] = (row["date"], row["tier"], SUITES.index(suite), names[0], cell(row["result"]), len(names[1]["new"]))
    return ["On %s the small round `%s` measured %s at %s on %s, with %s that the [pinned baseline](tests/ci/name_baseline.json) does not list ([names](docs/results/failures/%s.md))."
            % (day, tag, tier, ran, SUITE_NAMES[SUITES[i]], "1 failed test" if n == 1 else "%d failed tests" % n, tag)
            for day, tier, i, tag, ran, n in sorted(found.values())]


def failure_cell(picks, by, chosen, tags, failures_dir, baseline):
    """The failure column of one setup, and the round tags of the lists that its counts came from."""
    shared = "wc" in picks and picks.get("wc-api") is picks["wc"]   # one row for both suites: its total is of neither list, and its classes print once
    counts = {s: None if shared and s != "wp" else name_counts(picks[s], s, failures_dir, baseline) for s in SUITES if s in picks and by[s] != "not measured"}
    if not any(counts.values()):
        old = notes(chosen, tags)
        return (old if old == "none" else old + "; no name list"), set()
    parts = []
    for s in SUITES:
        if shared and s == "wc-api":
            continue
        name = "%s and %s" % (SUITE_NAMES[s], SUITE_NAMES["wc-api"]) if shared and s == "wc" else SUITE_NAMES[s]
        if s not in counts:   # not measured: the row can still name a class, a bug or failures it saw
            extra = notes([picks[s]], tags) if s in picks else "none"
            text = "not measured" + ("" if extra == "none" else "; " + extra)
        elif counts[s]:
            extra = notes([picks[s]], tags, count_unclassified=False)
            text = counts[s][1] + ("" if extra == "none" else "; " + extra)
        else:
            extra = notes([picks[s]], tags)
            text = extra if extra == "none" else "no name list; " + extra
        parts.append("%s: %s" % (name, text))
    return "<br>".join(parts), {c[0] for c in counts.values() if c}


def build(results_text, tags, failures_dir=None, baseline_path=BASELINE):
    """One table from several runs. Tier identity is the setup (the plan text without the region). A cell comes from the last main run with a row
    for that tier and suite (a release run only where no main run measured it), and inside that run a ', repeat' row wins. Tier names come from the first run."""
    specs = [t.split(":", 1) if ":" in t else [t, None] for t in tags]
    tags = [t for t, _p in specs]
    read = [(t, read_rows(results_text, t, p)) for t, p in specs]
    per = [(t, rs) for t, (rs, _sk) in read]
    skipped = {t: sk for t, (_rs, sk) in read}
    names, order = {}, []
    for _t, rows in per:
        for r in rows:
            if setup_of(r["plan"]) not in names:
                names[setup_of(r["plan"])] = r["tier"]
                order.append(setup_of(r["plan"]))
    stock = [p for p in order if names[p].startswith("stock")]
    order = stock + [p for p in order if p not in stock]
    used = []
    totals = {s: {} for s in SUITES}    # suite -> plan -> the T of "N of T" (#3133: a column is like for like only when every T is the same)
    later_unclean = []                  # (tier, plan, [words]): a tier whose newest run did not end cleanly, so its count is from an earlier run (#4079, #4273)
    mixed = []                          # (tier, [(suite, run tag)]): a tier whose cells come from more than one run
    regions = []                        # "tier: region" for the line under the table
    dated = False                       # any cell carries its date
    counted = set()                     # the round tags of the lists behind the name counts
    loaded = []
    shown = []                          # (job kind, suite, date) of every counted cell: what a small round is newer than (#4793)

    def baseline():
        if not loaded:
            try:
                loaded.append(NB.load(baseline_path))
            except NB.BaselineError as e:
                die(str(e))
        return loaded[0]
    out = ["| Tier | Plan | Measured | " + " | ".join(SUITE_NAMES[s] for s in SUITES) + " | Failures by class, our open bugs |",
           "| --- | --- | --- | " + " | ".join("---" for _ in SUITES) + " | --- |"]
    for p in order:
        by, picks, chosen, failed = {}, {}, [], []
        for s in SUITES:
            pick, last = None, None
            mine = [r for _t, rows in per for r in rows if setup_of(r["plan"]) == p and s in r["suites"]]
            main_ran = any(not is_release(r) and not STOP.match(r["result"]) for r in mine)   # the table compares main: a release row counts only where no main run measured the suite
            rel_ran = not main_ran and any(is_release(r) and not STOP.match(r["result"]) for r in mine)   # then a main row that did not run hides nothing (#4272); a failed box is still named below
            for _t, rows in per:  # later runs overwrite earlier ones
                cand = [r for r in rows if setup_of(r["plan"]) == p and s in r["suites"] and not (main_ran and is_release(r))
                        and not (rel_ran and not is_release(r) and STOP.match(r["result"]) and not unclean(r["result"]))]
                if cand:
                    last = cand[-1]
                    ran = [r for r in cand if not unclean(r["result"])]
                    if ran or pick is None or unclean(pick["result"]):   # no clean run yet: the newest one
                        pick = ([r for r in ran if r["repeat"]] or ran or cand)[-1]
            if last is not None and unclean(last["result"]) and not STOP.match(pick["result"]):   # only when the cell has a count (#4281)
                failed.append("%s (%s)" % (SUITE_NAMES[s], unclean(last["result"])))   # the code and any counts it saw, so a worse newer count is not hidden
            if pick:
                by[s] = cell(pick["result"])
                picks[s] = pick
                if pick not in chosen:
                    chosen.append(pick)
        used += chosen
        if failed:
            later_unclean.append((names[p], p, failed))
        for s in SUITES:
            m = re.search(r" of (\d+)(?: |$)", by.get(s, ""))
            if m:
                totals[s][p] = m.group(1)
        src = [(s, picks[s]["tag"]) for s in SUITES if s in picks]
        if len({t for _s, t in src}) > 1:
            mixed.append((names[p], src))
        if names[p].startswith("stock"):
            note = "reference"
        else:
            note, from_lists = failure_cell(picks, by, chosen, tags, failures_dir, baseline)
            counted |= from_lists
        where = regions_of(picks, by)
        if where:
            regions.append("%s: %s" % (names[p], where))
        dates = {s: date_of(picks[s]) for s in picks if by[s] != "not measured"}
        shown += [(kind_of(picks[s]), s, day) for s, day in dates.items()]
        newest = max(dates.values(), default="not measured")   # the Measured column, so a row with only old results does not look new
        for s, day in dates.items():   # after the totals are read: a date is a label, not part of the count
            if day < newest:
                by[s] += " (%s)" % day
                dated = True
        out.append("| %s | %s | %s | %s | %s |" % (names[p], p, newest, " | ".join(by.get(s, "not measured") for s in SUITES), note))
    out.append("")
    for s in SUITES:
        if len(set(totals[s].values())) > 1:
            out.append("Not like for like, %s: the totals differ (%s), so the counts in that column are not comparable." % (
                SUITE_NAMES[s], "; ".join("%s %s" % (names[p], t) for p, t in totals[s].items())))
    for tier, src in mixed:
        out.append("%s mixes runs: %s." % (tier, ", ".join("%s from %s" % (s, t) for s, t in src)))
    for tier, plan, words in later_unclean:
        out.append("%s, %s: a later run did not end cleanly, so these results are from an earlier run: %s." % (tier, plan, ", ".join(words)))
    if counted:
        out.append("By design, known, unstable and new: each failed test name against the [pinned baseline](tests/ci/name_baseline.json). These counts are not the round verdict. No name list: the run has no committed list of failed names that adds up to the row.")
        pinned = sorted(counted & {r["tag"] for r in baseline()["pinned_rounds"]})
        if pinned:
            one = len(pinned) == 1
            out.append("%s %s that the baseline was made from. For %s, new is not a test against an independent baseline: a name that failed in one pinned run only is not listed, so it counts as new."
                       % (" and ".join(pinned), "is one of the runs" if one else "are runs", "it" if one else "them"))
    if regions:
        out.append("Azure region of the MySQL server: %s." % "; ".join(regions))
    out.append("Measured: the date of the newest result in the row." + (" A date in a cell: that result is older." if dated else ""))
    parts = []
    for t in tags:
        rows = [r for r in used if r["tag"] == t]
        if not rows:
            continue
        who = "Stock" if all(setup_of(r["plan"]) in stock for r in rows) else "Pagefeather"
        dates = ", ".join(sorted({r["date"] for r in rows}))
        cmds = [r["command"] for r in rows] + skipped[t]
        builds = sorted({sha + (" (%s)" % v if v else "") for c in cmds for v, sha in re.findall(r"\b(?:Main|Release (%s)) `?([0-9a-f]{7,40})\b" % RELEASE, c)})
        parts.append("%s: run %s, %s%s" % (who, t, dates, ", build " + ", ".join(builds) if builds else ""))
    # The classification page is the raw-run directory the newest run's rows cite, else an earlier run's.
    raw = None
    every = [r for _t, rows in per for r in rows]   # a replaced row can be the only one that cites the classification (#4731)
    for pool in ([r for r in used if setup_of(r["plan"]) not in stock], [r for r in every if setup_of(r["plan"]) not in stock], used):
        for t in reversed(tags):
            for r in pool:
                if r["tag"] == t and raw is None:
                    m = RAW_DIR.search(r["result"] + " " + r["command"])
                    if m:
                        raw = "docs/results-raw/%s/README.md" % m.group(1)
    fail_tag = None   # the newest round of the used rows that has a failing-test file (#3215); a symlink or a non-file is not one
    if failures_dir is not None:
        for r in used:   # `used` runs newest tag first, so the first file found is the newest round's
            for q in re.findall(r"box `(cq[a-z0-9]{4})[pw]-b[0-9]{2}`", r["command"]):
                fp = os.path.join(failures_dir, q + ".md")
                if fail_tag is None and os.path.isfile(fp) and not os.path.islink(fp):
                    fail_tag = q
    out.append("Passed tests of expected, per suite. %s. Every row and its command: [results](docs/results.md)." % "; ".join(parts)
               + (" Why each test failed: [classification](%s)." % raw if raw else "")
               + (" Which tests failed: %s." % ", ".join(["[failing tests](docs/results/failures/%s.md)" % fail_tag]
                                                         + ["[failing tests of %s](docs/results/failures/%s.md)" % (t, t) for t in sorted(counted - {fail_tag})]) if fail_tag else ""))
    lines = newer_names(results_text, shown, failures_dir, baseline)
    return "\n".join([line + "\n" for line in lines] + out) + "\n"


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


def load_results(results, runs_dir=None):
    """docs/results.md text, then every run file (sorted by name) in the runs folder, one text."""
    rtext = open(results, encoding="utf-8").read()
    runs = runs_dir if runs_dir is not None else os.path.join(os.path.dirname(results), "results", "runs")
    if os.path.isdir(runs):
        for name in sorted(os.listdir(runs)):
            if name.endswith(".md"):
                with open(os.path.join(runs, name), encoding="utf-8") as f:
                    rtext += "\n" + f.read()
    return rtext


def main(argv):
    check = "--check" in argv
    runs_dir = None
    failures_dir = None
    baseline_path = BASELINE
    args = []
    it = iter([a for a in argv if a != "--check"])
    for a in it:
        if a == "--runs":
            runs_dir = next(it, None)
            if runs_dir is None:
                die("--runs needs a folder")
        elif a == "--failures":
            failures_dir = next(it, None)
            if failures_dir is None:
                die("--failures needs a folder")
        elif a == "--baseline":
            baseline_path = next(it, None)
            if baseline_path is None:
                die("--baseline needs a file")
        else:
            args.append(a)
    readme = args[0] if len(args) > 0 else "README.md"
    results = args[1] if len(args) > 1 else "docs/results.md"
    try:
        text = open(readme, encoding="utf-8").read()
        rtext = load_results(results, runs_dir)
    except OSError as e:
        die(str(e))
    m = BEGIN.search(text)
    if not m or END not in text[m.end():]:
        die("markers not found in " + readme)
    if failures_dir is None:
        failures_dir = os.path.join(os.path.dirname(os.path.abspath(results)), "results", "failures")
    blocks = [(m, END, build(rtext, m.group(1).split(","), failures_dir, baseline_path), "conformance")]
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
