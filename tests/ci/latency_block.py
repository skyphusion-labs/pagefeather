#!/usr/bin/env python3
"""Latency block on the three start pages, generated from one run file each (#2997, epic #2998).

Each start page holds one block between two markers:

    <!-- latency:begin run=cq7k2m -->
    ...generated...
    <!-- latency:end -->

The `run=` value names ONE run file, docs/results/latency/<tag>.md, or the word `none`. The tag is checked
(`cq` and 4 lowercase letters or digits) before any path is built. The block is rendered from the parsed
integers and closed words of that one file (tests/ci/latency_rows.py), never from raw text, so a block cannot
hold HTML, a link, a second marker or a workflow command. A page is pinned to its run, so a new run on main
breaks no open PR. Moving a page to a newer run is a deliberate edit of the marker, then a write run.
The tier of each page is a constant below. A tier that the run did not measure reads "not measured".
The generator never fills a cell from another run.

Usage:
  latency_block.py --check [--report-newer] [--root DIR]    exit 0 equal, 1 drift, 2 any refusal
  latency_block.py [--root DIR]                             rewrite the blocks in place

--report-newer prints one line per run file that is newer than the pinned run. It prints only a
validated tag and date, and it never changes the exit status.

Messages hold fixed words, a constant page name, a validated tag and a line number. They never hold a byte
of a page or of a run file, so the log cannot be used to inject a workflow command.
"""
import os
import re
import stat
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import latency_rows  # noqa: E402

REPO = os.path.dirname(os.path.dirname(HERE))
PAGES = (
    ("docs/guide/start-here.md", "p-paid-dosql"),
    ("docs/guide/start-paid.md", "p-approach-a"),
    ("docs/guide/start-here-mysql.md", "p-approach-a"),
)
PAGE_MAX = 1 << 20
BEGIN_LINE = re.compile(r"<!-- latency:begin run=(cq[a-z0-9]{4}|none) -->", re.ASCII)
END_LINE = "<!-- latency:end -->"
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", re.ASCII)
CODE = re.compile(r"[A-Z_]{1,32}", re.ASCII)
TIER_WORDS = {
    "p-approach-a": "Paid, MySQL option",
    "p-paid-dosql": "Paid, built-in database",
    "w-kind-a": "Workers for Platforms, MySQL option",
    "w-b-dosql": "Workers for Platforms, built-in database",
}
ALPHA = "Latency is being worked on, and it is one reason Pagefeather is pre-alpha."
NONE_TEXT = "No automated run has measured this yet. " + ALPHA
NO_TIER = "This run did not measure this tier. " + ALPHA
NOT_MEASURED = "not measured"
FIELDS = ("p50", "p95", "requests", "e4xx", "e5xx", "timeouts")


class Refusal(Exception):
    """A refusal with a fixed message. Its text never holds input bytes."""


def say(msg, stream=None):
    print("latency_block: " + msg, file=stream or sys.stderr)


def tag_ok(tag):
    return isinstance(tag, str) and re.fullmatch(r"cq[a-z0-9]{4}", tag, re.ASCII) is not None


def cell_text(run_cell, field, first):
    if run_cell["state"] == latency_rows.MEASURED:
        v = run_cell[field]
        if type(v) is not int or v < 0:
            raise Refusal("a cell is not an integer")
        return "%d" % v
    if first:
        code = run_cell["state"]
        if latency_rows.CODES.count(code) != 1 or not CODE.fullmatch(code):
            raise Refusal("a cell holds an unknown code")
        return "%s (%s)" % (NOT_MEASURED, code)
    return NOT_MEASURED


def render(root, tag, tier):
    """The block text for one page: ends in one newline."""
    if tag == "none":
        return NONE_TEXT + "\n"
    run = latency_rows.parse_file(root, tag)
    if run["tag"] != tag or not DATE.fullmatch(run["date"]) or not re.fullmatch(r"[0-9a-f]{40}", run["sha"], re.ASCII):
        raise Refusal("a run header is not valid")
    if run["mode"] not in ("round", "canary") or type(run["step_s"]) is not int:
        raise Refusal("a run header is not valid")
    link = "[`%s/%s.md`](../results/latency/%s.md)" % (latency_rows.LATENCY_DIR, tag, tag)
    out = []
    mine = [k for k in run["cells"] if k[0] == tier]
    if not mine:
        out.append("**Latency, run %s** (%s, build %s, %s). %s" % (tag, run["date"], run["sha"][:8], run["mode"], NO_TIER))
        out.append("")
        out.append("The run file: %s." % link)
        return "\n".join(out) + "\n"
    out.append("**Latency, run %s** (%s, build %s, mode %s, %d s per step). Tier: %s (`%s`)."
               % (tag, run["date"], run["sha"][:8], run["mode"], run["step_s"], TIER_WORDS[tier], tier))
    out.append("")
    out.append("| Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts |")
    out.append("| --- | --- | --- | --- | --- | --- | --- | --- |")
    for route in latency_rows.ROUTES:
        for clients in latency_rows.CLIENTS:
            c = run["cells"].get((tier, route, clients))
            if c is None:
                raise Refusal("a run is missing a cell")
            vals = [cell_text(c, f, i == 0) for i, f in enumerate(FIELDS)]
            out.append("| %s | %s | %s |" % (route, clients, " | ".join(vals)))
    out.append("")
    out.append("The p50 and p95 cover answered requests (any HTTP status). A request with no HTTP answer (a timeout or a broken connection) has no latency and counts only under Timeouts.")
    out.append("")
    out.append("The numbers come from one test box in one region at one time. The run file: %s." % link)
    out.append("")
    out.append(ALPHA)
    return "\n".join(out) + "\n"


def read_page(root, rel):
    path = os.path.join(root, *rel.split("/"))
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode) or st.st_size > PAGE_MAX:
        raise Refusal("a page is not a regular file or is too large")
    with open(path, "rb") as f:
        data = f.read(PAGE_MAX + 1)
    return path, data.decode("utf-8")


def locate(text):
    """Return (tag, start, end): the block is text[start:end]. Refuse any marker mistake."""
    if text.count("latency:begin") != 1 or text.count("latency:end") != 1:
        raise Refusal("a page needs exactly one begin marker and one end marker")
    m = re.search(r"^<!-- latency:begin run=[^\n]*$", text, re.M)
    if not m:
        raise Refusal("the begin marker is not on a line of its own")
    ok = BEGIN_LINE.fullmatch(m.group(0))
    if not ok:
        raise Refusal("the begin marker is not in the form run=<tag> or run=none")
    start = m.end() + 1
    if text[m.end():start] != "\n":
        raise Refusal("the begin marker has no line end")
    e = re.search(r"^<!-- latency:end -->$", text[start - 1:], re.M)
    if not e:
        raise Refusal("the end marker is missing, or is before the begin marker")
    end = start - 1 + e.start()
    if end < start:
        raise Refusal("the end marker is missing, or is before the begin marker")
    return ok.group(1), start, end


def process(root, write, report):
    # Render and compare all three pages first, so a refusal on page 2 or 3 changes nothing (#3002).
    work = []
    for rel, tier in PAGES:
        path, text = read_page(root, rel)
        tag, start, end = locate(text)
        work.append((rel, path, text, tag, start, end, render(root, tag, tier)))
    status = 0
    for rel, path, text, tag, start, end, want in work:
        if text[start:end] == want:
            say("%s matches run %s" % (rel, tag), sys.stdout)
        elif write:
            put(path, (text[:start] + want + text[end:]).encode("utf-8"))
            say("%s rewritten from run %s" % (rel, tag), sys.stdout)
        else:
            say("%s differs from run %s. Run tests/ci/latency_block.py" % (rel, tag))
            status = 1
        if report:
            newer(root, tag, rel)
    return status


def put(path, data):
    """Write a page through a new temp file. A temp path that exists, even as a symlink, is a refusal."""
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def newer(root, pinned, rel):
    """Report-only: say which run files are newer than the pinned run. Never changes the exit status."""
    try:
        base = os.path.join(root, *latency_rows.LATENCY_DIR.split("/"))
        have = None
        if pinned != "none":
            have = latency_rows.parse_file(root, pinned)["date"]
        names = sorted(n for n in os.listdir(base) if re.fullmatch(r"cq[a-z0-9]{4}\.md", n, re.ASCII))[:200]
        for n in names:
            t = n[:-3]
            if t == pinned:
                continue
            try:
                d = latency_rows.parse_file(root, t)["date"]
            except Exception:
                continue
            if DATE.fullmatch(d) and (have is None or d > have):
                say("%s: a newer run exists: %s (%s)" % (rel, t, d), sys.stdout)
    except Exception:
        return


def main(argv):
    args = list(argv)
    root = REPO
    if "--root" in args:
        i = args.index("--root")
        if i + 1 >= len(args):
            say("--root needs a directory")
            return 2
        root = args[i + 1]
        del args[i:i + 2]
    check = "--check" in args
    report = "--report-newer" in args
    rest = [a for a in args if a not in ("--check", "--report-newer")]
    if rest:
        say("unknown argument")
        return 2
    try:
        return process(root, not check, report)
    except latency_rows.RowError as e:
        code = e.code if isinstance(e.code, str) and CODE.fullmatch(e.code) else "REFUSED"
        line = e.line if type(e.line) is int and 0 <= e.line < 10 ** 6 else 0
        say("refused a run file: %s, line %d" % (code, line))
        return 2
    except Refusal as e:
        say("refused: " + str(e))
        return 2
    except (OSError, UnicodeError):
        say("refused: a page or a run file cannot be read or written")
        return 2
    except Exception:
        # Any other crash is a refusal with fixed text, never a traceback and never the drift code (MUST 27, 28).
        say("refused: an unexpected error")
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
