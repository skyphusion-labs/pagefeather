#!/usr/bin/env python3
"""Failure summary files: the section rule, the form of the file and its strict parser (#4176, TM-RP1226 N14 to N17, modified SM-11 and SM-12).

One file per round, `docs/results/failure-summaries/<tag>.md`, next to the names file `docs/results/failures/<tag>.md` (failure_rows.py).
It says for each failed browser test what it failed on: the class (a time limit is `timeout`; a wrong value is not), the failed line, the time,
the masked first line of the error, and the requests to the site when a reader of them exists. The same section_ok runs in COLLECT, in the job
that opens the results PR and in CI here.

The form is exact. Every line ends in a newline. Every byte is ASCII. There is no blank line and no other line.

    # Failure summaries of round cq7k2m: date 2026-12-18, main <40 hex>, mode round
    ## p-approach-a wp: READ, 2 written, 0 over, 1 masked
    - `media.test.js > uploads a JPEG`: timeout, line 12, column 3, 10000 ms, run 0, 0 other
      - error: `TimeoutError: page.goto: Timeout 10000 ms exceeded.`
      - request: GET `/wp-admin/upload.php` 200 35 ms

A failure can have, between its error line and its requests, one line for each failed first try of the repeat runs (#4807), in run order:

      - repeat 2: timeout, line 12, error: `TimeoutError: page.goto: Timeout 10000 ms exceeded.`

A file that would pass MAX_BYTES with these lines keeps them in each section that has room, smallest first; no section is left out for them.
A masked figure over 0 ends with ` (lines left out for size are counted)` (#4821). A header without these words (an older file) is read too.

A failure (after its error line) and a repeat line (indented below it) can have the record of the WHOLE message (#4808): its SHA-256 and length, or why
there is none, and the element lines of a strict mode violation. Nothing judges with it yet. A section gets its repeat lines back before these records.

      - message: sha256 <64 hex>, 412 characters
      - element: `1) div role=alert Added to cart /div`

A section is one tier and one suite arm, in canonical order, once each. `written` is the failures below it, sorted by name, once each. `over`
counts the failed tests that are not written. `masked` counts what the filter masked. `run` is the repeat number (0 is the first run). `other`
counts the requests to hosts that are not the site. A `-` is a figure the report does not hold. An empty error text reads `(none)`.
A state other than READ holds no failure and no count.

This module is stdlib only. Every refusal is a RowError whose text is fixed words and a line number; a message never holds a byte of the input.

CLI:  python3 -I tests/ci/failure_summary_rows.py --check-repo <root>
          every file of the dir parses, and each section agrees with the names file of the same round, tier and arm (absent dir: ok)
Exit 0 when ok, exit 2 on a refusal.
"""
import datetime
import functools
import os
import re
import stat
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import failure_rows as FR  # noqa: E402  (the tags, tiers, arms, modes and the one name rule)
import failure_text as FT  # noqa: E402  (the masks)

RowError = FR.RowError
SUMMARY_DIR = "docs/results/failure-summaries"
SUMMARY_PATH_RE = re.compile(r"docs/results/failure-summaries/cq[a-z0-9]{4}\.md", re.ASCII)   # the one new path the results PR may create (SM-15)
READ = FR.READ
STATES = (READ, "NO_SUMMARY", "REFUSED", "OVER_CAP", "SCAN_HOLD", "DEADLINE")
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")
MAX_BYTES = 512 * 1024
MAX_FAILURES = 60          # per arm
MAX_REQUESTS = 50          # per failure
MAX_LINE, MAX_COLUMN, MAX_MS, MAX_RUN, MAX_REQ_MS = 999999, 9999, 3600000, 5, 600000
MAX_COUNT = 999999
FAILURE_KEYS = frozenset({"name", "class", "line", "column", "ms", "run", "text", "other", "requests", "repeats"})
REPEAT_KEYS = ("run", "class", "line", "text")   # one failed first try of the repeat runs (#4807)
REQUEST_KEYS = frozenset({"method", "path", "status", "ms"})
FULL_KEYS = frozenset({"sha", "length", "elements"})   # `full` (#4808): the record of the whole message, on a failure and on a repeat line; absent in an older file
SECTION_KEYS = frozenset({"state", "failures", "over", "masked"})
_ORDER = [(t, a) for t in FR.TIERS for a in FR.ARMS]
_N = r"(0|[1-9][0-9]{0,6})"
_OPT = r"(0|[1-9][0-9]{0,6}|-)"
_HEADER = re.compile(r"# Failure summaries of round (cq[a-z0-9]{4}): date ([0-9]{4}-[0-9]{2}-[0-9]{2}), main ([0-9a-f]{40}), mode (round|canary)", re.ASCII)
_CUT = " (lines left out for size are counted)"   # #4821: said beside a figure over 0; an older file does not have it
_SECTION = re.compile(r"## (p-approach-a|p-paid-dosql|w-kind-a|w-b-dosql) (wp|wc|wc-api): ([A-Z_]{1,16}), %s written, %s over, %s masked(?:%s)?" % (_N, _N, _N, re.escape(_CUT)), re.ASCII)
_FAILURE = re.compile(r"- `([^`]{1,600})`: ([a-z-]{1,20}), line %s, column %s, %s ms, run %s, %s other" % (_OPT, _OPT, _OPT, _N, _N), re.ASCII)
# The text and path cells have a grammar of their own (N14, N15), apart from the masks: one defect in a mask cannot remove both controls.
_TEXT = r"(?:(?!::)[A-Za-z0-9 ._,:()=/-]){1,%d}" % FT.TEXT_MAX
_PART = r"(?:\(x\)|[A-Za-z0-9._-]{1,64})"
_PATH = r"(?:/|(?:/%s){1,%d}/?)" % (_PART, FT.PATH_PARTS)
_TEXT_CELL, _PATH_CELL = re.compile(_TEXT, re.ASCII), re.compile(_PATH, re.ASCII)
_ERROR = re.compile(r"  - error: `(%s)`" % _TEXT, re.ASCII)
_REQUEST = re.compile(r"  - request: (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) `(%s)` %s %s ms" % (_PATH, _N, _N), re.ASCII)
_REPEAT = re.compile(r"  - repeat %s: ([a-z-]{1,20}), line %s, error: `(%s)`" % (_N, _OPT, _TEXT), re.ASCII)
_HEX = re.compile(r"[0-9a-f]{64}", re.ASCII)
_PRINT = r"message: (?:sha256 ([0-9a-f]{64}), %s characters|no fingerprint \((%s)\))" % (_N, "|".join(FT.NO_SHA))
_ELEMENT = r"element: `(%s)`" % _TEXT
_FILE_NAME = re.compile(r"(cq[a-z0-9]{4})\.md", re.ASCII)


def no_read(state):
    return {"state": state, "failures": [], "over": 0, "masked": 0}


def _int(x, lo, hi):
    return type(x) is int and lo <= x <= hi


def _opt(x, lo, hi):
    return x is None or _int(x, lo, hi)


def request_ok(r):
    return (isinstance(r, dict) and set(r) == REQUEST_KEYS and r["method"] in METHODS and isinstance(r["path"], str) and len(r["path"]) <= FT.PATH_MAX and _PATH_CELL.fullmatch(r["path"]) is not None and FT.clean_path(r["path"]) == (r["path"], 0) and not FT.residue(r["path"])
            and (r["status"] == 0 and type(r["status"]) is int or _int(r["status"], 100, 599)) and _int(r["ms"], 0, MAX_REQ_MS))


def _text_ok(t):
    return isinstance(t, str) and _str_ok(t, FT.clean_text, FT.residue)   # a list or a dict has no hash: it is refused before the cache


@functools.lru_cache(maxsize=65536)
def _str_ok(t, clean, residue):
    """render_file builds and reads several levels of one file, so each text is asked for many times. The two masks are part of the key: a test that
    changes one gets no answer of the other."""
    return (t == "" or _TEXT_CELL.fullmatch(t) is not None) and clean(t) == (t, 0) and t != "(none)" and not residue(t)


def _full_ok(row):
    """The `full` record of a row, when it has one."""
    if "full" not in row:
        return True
    x = row["full"]
    if not (isinstance(x, dict) and set(x) == FULL_KEYS and isinstance(x["elements"], list) and len(x["elements"]) <= FT.ELEMENTS and all(t != "" and _text_ok(t) for t in x["elements"])):
        return False
    if x["sha"] in FT.NO_SHA:
        return x["length"] is None
    return isinstance(x["sha"], str) and _HEX.fullmatch(x["sha"]) is not None and _int(x["length"], 1, FT.FULL_MAX)


def same_print(a, b):
    """True only for two records with one fingerprint. A missing record, or a word in place of a fingerprint, is never equal, not even to itself.
    Nothing judges with it yet (#4808). A box can forge a fingerprint, so a verdict may use it only after a separate decision."""
    return bool(a) and bool(b) and a["sha"] not in FT.NO_SHA and (a["sha"], a["length"]) == (b["sha"], b["length"])


def _repeats_ok(rows):
    """At most one line for each repeat, in run order."""
    if not isinstance(rows, list) or len(rows) > MAX_RUN:
        return False
    if not all(isinstance(r, dict) and set(r) - {"full"} == set(REPEAT_KEYS) and _full_ok(r) and _int(r["run"], 1, MAX_RUN) and r["class"] in FT.CLASSES and _opt(r["line"], 1, MAX_LINE) and _text_ok(r["text"]) for r in rows):
        return False
    runs = [r["run"] for r in rows]
    return runs == sorted(set(runs))


def failure_ok(f):
    return (isinstance(f, dict) and set(f) - {"full"} == FAILURE_KEYS and _full_ok(f) and FR.valid_name(f["name"]) and f["class"] in FT.CLASSES
            and _opt(f["line"], 1, MAX_LINE) and _opt(f["column"], 1, MAX_COLUMN) and _opt(f["ms"], 0, MAX_MS) and _int(f["run"], 0, MAX_RUN) and _int(f["other"], 0, MAX_COUNT)
            and _text_ok(f["text"]) and _repeats_ok(f["repeats"])
            and isinstance(f["requests"], list) and len(f["requests"]) <= MAX_REQUESTS and all(request_ok(r) for r in f["requests"]))


def section_ok(sec):
    """The strict check of one tier and arm: the closed keys, every bound of N14, every text and path a fixed point of its mask."""
    if not isinstance(sec, dict) or set(sec) != SECTION_KEYS or sec["state"] not in STATES or not isinstance(sec["failures"], list):
        return False
    if not _int(sec["over"], 0, MAX_COUNT) or not _int(sec["masked"], 0, MAX_COUNT):
        return False
    if sec["state"] != READ:
        return sec == no_read(sec["state"])
    if len(sec["failures"]) > MAX_FAILURES or not all(failure_ok(f) for f in sec["failures"]):
        return False
    names = [f["name"] for f in sec["failures"]]
    return names == sorted(set(names))


def _count_of(sec):
    return len(sec["failures"]) + sec["over"]


def agreement(sec, names):
    """None when a READ section agrees with the names section of the same box and arm, else the code: each written name is listed there, and written plus
    over is the number of failed tests there. COLLECT, the job that opens the results PR and CI all ask this one function."""
    if sec["state"] != READ:
        return None
    if not isinstance(names, dict) or names.get("state") != READ or not set(f["name"] for f in sec["failures"]) <= set(names["names"]):
        return "NAME_NOT_LISTED"
    return None if _count_of(sec) == len(names["names"]) + names["unreadable"] else "COUNT_MISMATCH"


def _fig(x):
    return "-" if x is None else "%d" % x


def _full_lines(row, indent):
    if "full" not in row:
        return []
    x = row["full"]
    said = "no fingerprint (%s)" % x["sha"] if x["sha"] in FT.NO_SHA else "sha256 %s, %d characters" % (x["sha"], x["length"])
    return ["%s- message: %s" % (indent, said)] + ["%s- element: `%s`" % (indent, t) for t in x["elements"]]


def _read_full(lines, i, indent, row):
    """Reads the record of `row` at lines[i], when there is one. Returns the next line."""
    m = re.fullmatch(indent + "- " + _PRINT, lines[i], re.ASCII) if i < len(lines) else None
    if not m:
        return i
    sha, length, word = m.groups()
    row["full"] = {"sha": sha or word, "length": int(length) if sha else None, "elements": []}
    i += 1
    while i < len(lines):
        e = re.fullmatch(indent + "- " + _ELEMENT, lines[i], re.ASCII)
        if not e:
            break
        row["full"]["elements"].append(e.group(1))
        i += 1
    return i


def _section_lines(key, sec):
    out = ["## %s %s: %s, %d written, %d over, %d masked%s" % (key[0], key[1], sec["state"], len(sec["failures"]), sec["over"], sec["masked"], _CUT if sec["masked"] else "")]
    for f in sec["failures"]:
        out.append("- `%s`: %s, line %s, column %s, %s ms, run %d, %d other" % (f["name"], f["class"], _fig(f["line"]), _fig(f["column"]), _fig(f["ms"]), f["run"], f["other"]))
        out.append("  - error: `%s`" % (f["text"] or "(none)"))
        out.extend(_full_lines(f, "  "))
        for r in f["repeats"]:
            out.append("  - repeat %d: %s, line %s, error: `%s`" % (r["run"], r["class"], _fig(r["line"]), r["text"] or "(none)"))
            out.extend(_full_lines(r, "    "))
        out.extend("  - request: %s `%s` %d %d ms" % (r["method"], r["path"], r["status"], r["ms"]) for r in f["requests"])
    return out


def _size(lines):
    return sum(len(x) + 1 for x in lines)


def _bare(row):
    return {k: v for k, v in row.items() if k != "full"}


def without_full(sec):
    return dict(sec, failures=[dict(_bare(f), repeats=[_bare(r) for r in f["repeats"]]) for f in sec["failures"]])


def without_repeats(sec):
    return dict(sec, failures=[dict(f, repeats=[]) for f in sec["failures"]])


def render_file(run):
    """A run dict to the exact bytes of the form. A section that would pass MAX_BYTES is written as OVER_CAP, in canonical order; the result is parsed again."""
    try:
        tag, date, sha, mode, secs = run["tag"], run["date"], run["sha"], run["mode"], run["sections"]
    except (KeyError, TypeError):
        raise RowError("BAD_RUN", 0) from None
    if not (isinstance(tag, str) and FR.TAG_RE.fullmatch(tag) and isinstance(date, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", date, re.ASCII)
            and isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha, re.ASCII) and mode in FR.MODES):
        raise RowError("BAD_RUN", 0)
    if not isinstance(secs, dict) or not secs or any(k not in _ORDER for k in secs) or not all(section_ok(s) for s in secs.values()):
        raise RowError("BAD_RUN", 0)
    keys = [k for k in _ORDER if k in secs]
    out = ["# Failure summaries of round %s: date %s, main %s, mode %s" % (tag, date, sha, mode)]
    # Each section starts with no repeat line and no record of #4808, and takes them back while the file has room (#4835): the lines of one large
    # section never take the lines of another one, and they never push out a section of the first run. The repeat lines come back before the records.
    short = {k: _section_lines(k, no_read("OVER_CAP")) for k in keys}
    lean = {k: _section_lines(k, without_repeats(without_full(secs[k]))) for k in keys}
    used, chosen = _size(out) + sum(_size(x) for x in short.values()), dict(short)
    for level in (lean, {k: _section_lines(k, without_full(secs[k])) for k in keys}, {k: _section_lines(k, secs[k]) for k in keys}):
        for key in sorted(keys, key=lambda k: _size(level[k][1:])):   # the smallest first (equal ones in canonical order): one large box cannot push out the others
            extra = _size(level[key]) - _size(chosen[key])
            if (level is lean or chosen[key] is not short[key]) and used + extra <= MAX_BYTES:
                chosen[key] = level[key]
                used += extra
    for key in keys:
        out += chosen[key]
    data = ("\n".join(out) + "\n").encode("ascii")
    parse_text(data)
    return data


def _figure(s):
    return None if s == "-" else int(s)


def parse_text(data):
    """Parse the bytes of one summary file. Returns the run dict. Raises RowError on any deviation."""
    if not isinstance(data, bytes):
        raise RowError("NOT_BYTES", 0)
    if not data:
        raise RowError("EMPTY", 0)
    if len(data) > MAX_BYTES:
        raise RowError("TOO_LARGE", 0)
    line_no = 1
    for b in data:
        if b == 10:
            line_no += 1
        elif b >= 127 or b < 32:
            raise RowError("BAD_BYTE", line_no)
    if data[-1] != 10:
        raise RowError("NO_FINAL_NEWLINE", line_no)
    lines = data.decode("ascii").split("\n")[:-1]
    m = _HEADER.fullmatch(lines[0])
    if not m:
        raise RowError("BAD_HEADER", 1)
    tag, date, sha, mode = m.groups()
    try:
        datetime.date(int(date[0:4]), int(date[5:7]), int(date[8:10]))
    except ValueError:
        raise RowError("BAD_DATE", 1) from None
    secs, last, i = {}, -1, 1
    while i < len(lines):
        s = _SECTION.fullmatch(lines[i])
        if not s:
            raise RowError("BAD_SECTION", i + 1)
        key = (s.group(1), s.group(2))
        if _ORDER.index(key) <= last:
            raise RowError("OUT_OF_ORDER", i + 1)
        last = _ORDER.index(key)
        sec = {"state": s.group(3), "failures": [], "over": int(s.group(5)), "masked": int(s.group(6))}
        head = i + 1
        i += 1
        while i < len(lines) and lines[i].startswith("- "):
            f = _FAILURE.fullmatch(lines[i])
            if not f:
                raise RowError("BAD_FAILURE", i + 1)
            at = i + 1
            e = _ERROR.fullmatch(lines[i + 1]) if i + 1 < len(lines) else None
            if not e:
                raise RowError("BAD_ERROR_LINE", i + 2)
            first = {}
            i = _read_full(lines, i + 2, "  ", first)
            again = []
            while i < len(lines) and lines[i].startswith("  - repeat "):
                r = _REPEAT.fullmatch(lines[i])
                if not r:
                    raise RowError("BAD_REPEAT", i + 1)
                again.append({"run": int(r.group(1)), "class": r.group(2), "line": _figure(r.group(3)), "text": "" if r.group(4) == "(none)" else r.group(4)})
                i = _read_full(lines, i + 1, "    ", again[-1])
            reqs = []
            while i < len(lines) and lines[i].startswith("  - request: "):
                r = _REQUEST.fullmatch(lines[i])
                req = {"method": r.group(1), "path": r.group(2), "status": int(r.group(3)), "ms": int(r.group(4))} if r else None
                if req is None or not request_ok(req):
                    raise RowError("BAD_REQUEST", i + 1)
                reqs.append(req)
                i += 1
            row = {"name": f.group(1), "class": f.group(2), "line": _figure(f.group(3)), "column": _figure(f.group(4)), "ms": _figure(f.group(5)),
                   "run": int(f.group(6)), "other": int(f.group(7)), "text": "" if e.group(1) == "(none)" else e.group(1), "requests": reqs, "repeats": again, **first}
            if not failure_ok(row):
                raise RowError("BAD_FAILURE", at)
            sec["failures"].append(row)
        if len(sec["failures"]) != int(s.group(4)):
            raise RowError("FAILURE_COUNT", head)
        if not section_ok(sec):
            raise RowError("BAD_SECTION_BODY", head)
        secs[key] = sec
    if not secs:
        raise RowError("NO_SECTIONS", 2)
    return {"tag": tag, "date": date, "sha": sha, "mode": mode, "sections": secs}


def check_names(run, names_run):
    """Every section agrees with the names file of the same round, tier and arm (agreement): the summary cannot name a test that did not fail, or lose one."""
    if any(run[k] != names_run[k] for k in ("tag", "date", "sha", "mode")):
        raise RowError("HEADER_MISMATCH", 1)
    for key, sec in run["sections"].items():
        code = agreement(sec, names_run["sections"].get(key))
        if code:
            raise RowError(code, 0)


def _read(path):
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode):
        raise RowError("SYMLINK", 0)
    if not stat.S_ISREG(st.st_mode):
        raise RowError("NOT_REGULAR", 0)
    if st.st_size > MAX_BYTES:
        raise RowError("TOO_LARGE", 0)
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        return os.read(fd, MAX_BYTES + 1)
    finally:
        os.close(fd)


def check_repo(root):
    """Returns the number of files checked. An absent dir is fine (0). Raises RowError, with `tag` set when the file name was valid."""
    base = root
    for part in SUMMARY_DIR.split("/"):
        base = os.path.join(base, part)
        if FR._lstat_dir(base) is None:
            return 0
    names_dir = os.path.join(root, *FR.FAILURES_DIR.split("/"))
    have_names = FR._check_chain(root)
    count = 0
    for name in sorted(os.listdir(base)):
        m = _FILE_NAME.fullmatch(name)
        if not m:
            raise RowError("BAD_NAME_FILE", 0)
        try:
            run = parse_text(_read(os.path.join(base, name)))
            if run["tag"] != m.group(1):
                raise RowError("TAG_MISMATCH", 1)
            if not have_names:
                raise RowError("NOT_FOUND", 0)
            check_names(run, FR._read_entry(names_dir, m.group(1)))
        except RowError as e:
            e.tag = m.group(1)
            raise
        count += 1
    return count


def main(argv):
    if len(argv) != 3 or argv[1] != "--check-repo":
        print("failure_summary_rows: usage: --check-repo <root>", file=sys.stderr)
        return 2
    try:
        n = check_repo(os.path.normpath(argv[2]))
    except RowError as e:
        tag = getattr(e, "tag", None)
        print("failure_summary_rows: refused: %s%s at line %d" % (e.code, (" in round " + tag) if tag else "", e.line), file=sys.stderr)
        return 2
    except OSError:
        print("failure_summary_rows: refused: UNREADABLE at line 0", file=sys.stderr)
        return 2
    print("failure_summary_rows: %d summary file(s) ok" % n)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
