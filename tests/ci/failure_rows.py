#!/usr/bin/env python3
"""Failing-test run files: the name rule, the row form and its strict parser (#3215, part of #3169).

One file per round, `docs/results/failures/<tag>.md`. The tag is the round tag, `cq` and four lowercase letters or digits.
It names the specs that failed or timed out in each suite arm of each tier, so a gap in the README can be named. The names come from
the Playwright report of a box, which is attacker-shaped text (a test title is whatever the suite or a plugin wrote). So nothing
reaches the file except as an ESCAPED name (encode_name), and the parser here is the one reader of the file: CI runs it on every file.

The form is exact. Every line ends in a newline. There is no CR, no tab, no blank line, no other line, and every byte is ASCII.

    # Failing tests of round cq7k2m: date 2026-12-18, main <40 hex>, mode round, form 2
    ## p-approach-a wp: READ, 2 named, 1 unreadable, recording off
    - `admin-bar.test.js > Admin Bar > Should show admin bar`
    - `edit-posts.test.js > Edit Posts > allows a post to be deleted`
    ## p-approach-a wc: NO_REPORT, 0 named, 0 unreadable, recording unknown

A section is one tier and one suite arm, in canonical order (tiers of latency_rows.TIERS, arms wp, wc, wc-api), once each. State READ means the report
was read: the names are the specs that failed, sorted, once each. `unreadable` counts the failing tests whose name is not written: a name over the cap (MAX_NAME escaped characters, MAX_NAMES per arm), a report entry that is not a string, or a
repeat of a name already written. Every other name is written, escaped. Any other state is a code of STATES and the section holds no name and no count.
`form 2` (#4781): every section ends with the recording word of its arm, on, off or unknown. A file with no `form 2` is older: it is still read, and none of its sections has a word.
Only the tags of OLD_FORM_TAGS may be older.
A name is written inside a code span. Outside the SAFE set (letters, digits, space and . _ / - : > ( ) , ' [ ]) every character is escaped as \\xNN, \\uNNNN or \\UNNNNNNNN, so a raw backtick,
`@`, `#`, `::`, newline, control or non-ASCII character never reaches the file, and a name cannot close the span or open a link, a mention, a reference, a table or a command.

This module is stdlib only. Every refusal is a RowError whose text is fixed words and a line number; a message never holds a byte of the input.

The file must also be CARRIED OVER (#3215): every round tag of docs/results.md whose rows say unexpected > 0 must have docs/results/failures/<tag>.md, with one section for
each row (tier and arm), and the names plus `unreadable` of each section must equal the unexpected count of its row. A missing file, a missing section or a short count is a
refusal. The rounds that ran before this check landed are KNOWN_GAPS, listed by tag in the output of every check and never skipped without a word.

CLI:  python3 -I tests/ci/failure_rows.py --check-dir <dir>
          every entry of the dir parses (also when the dir is absent)
      python3 -I tests/ci/failure_rows.py --check-repo <root>
          the dir of <root>, and the carry-over of every round of <root>/docs/results.md against it
Exit 0 when ok, exit 2 on a refusal.
"""
import datetime
import os
import re
import stat
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import latency_rows as LR  # noqa: E402  (the tiers, one list for both run files)

TAG_RE = re.compile(r"cq[a-z0-9]{4}", re.ASCII)
TIERS = LR.TIERS
ARMS = ("wp", "wc", "wc-api")
READ = "READ"
STATES = (READ, "NO_REPORT", "PARSE", "SCAN_HOLD", "DEADLINE")
MODES = LR.MODES
RECORDING_WORDS = ("on", "off", "unknown")   # the words of classify.recording_words (a test holds the two equal)
FAILURES_DIR = "docs/results/failures"
MAX_NAMES = 400            # per section; the rest is counted as unreadable
MAX_NAME = 600             # characters of the ESCAPED name; a longer one is counted as unreadable
MAX_BYTES = 4 * 1024 * 1024
RESULTS_MD = "docs/results.md"
# Rounds whose names were lost before COLLECT kept them (#3215). Each is a tag that has rows with unexpected tests and no file. Add NO tag here after the commit that landed this:
# a new round without its file is red. A tag leaves the list when a hand run gives its file (#3169 names the 39 of cq23hy).
KNOWN_GAPS = ("cq23hy",)
# The rounds whose file was committed before `form 2` (#4781). A closed list: no other tag may use the old form, so a new file cannot leave out the recording word by leaving out
# the header mark. Add a tag here only for a file that COLLECT wrote before `form 2` was on main.
OLD_FORM_TAGS = ("cq0xa2", "cq5a23", "cq61u7", "cq9wye", "cqaxnr", "cqdfh0", "cqftz7", "cqjdbq", "cqlt7b", "cqn4zw", "cqvozi", "cqy1ys")

# The name is ESCAPED, never dropped (#3215). A character outside SAFE is written as \xNN (below 256), \uNNNN or \UNNNNNNNN, lowercase hex; a backslash is \x5c, so the
# escape is reversible (decode_name) and canonical (valid_name accepts only what encode_name gives back). A second colon of a run is \x3a, so `::` never appears.
SAFE = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ._/-:>(),'[]")
_ESC = re.compile(r"\\x([0-9a-f]{2})|\\u([0-9a-f]{4})|\\U([0-9a-f]{8})", re.ASCII)
_NAME_CHARS = re.compile(r"(?:[A-Za-z0-9 ._/:>(),'\[\]-]|\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|\\U[0-9a-f]{8})+", re.ASCII)
_HEADER = re.compile(r"# Failing tests of round (cq[a-z0-9]{4}): date ([0-9]{4}-[0-9]{2}-[0-9]{2}), main ([0-9a-f]{40}), mode (round|canary)(, form 2)?", re.ASCII)
_SECTION = re.compile(r"## (p-approach-a|p-paid-dosql|w-kind-a|w-b-dosql) (wp|wc|wc-api): ([A-Z_]{1,16}), (0|[1-9][0-9]{0,3}) named, (0|[1-9][0-9]{0,3}) unreadable(?:, recording (on|off|unknown))?", re.ASCII)
_FILE_NAME = re.compile(r"(cq[a-z0-9]{4})\.md", re.ASCII)
_ORDER = [(t, a) for t in TIERS for a in ARMS]


class RowError(Exception):
    """A refusal. `code` is a fixed word, `line` is an int (0 when no line applies). The text holds nothing else."""

    def __init__(self, code, line=0):
        self.code = code
        self.line = line
        Exception.__init__(self, "failure row refused: %s at line %d" % (code, line))


def encode_name(raw):
    """The escaped form of a raw name (a str): SAFE characters stay, every other character becomes \\xNN, \\uNNNN or \\UNNNNNNNN, and the second colon of a run becomes \\x3a."""
    out = []
    prev = ""
    for ch in raw:
        if ch in SAFE and not (ch == ":" and prev == ":"):
            out.append(ch)
        else:
            o = ord(ch)
            out.append("\\x%02x" % o if o < 256 else "\\u%04x" % o if o < 0x10000 else "\\U%08x" % o)
        prev = ch
    return "".join(out)


def decode_name(esc):
    """The raw name of an escaped one. Raises ValueError on a code point past U+10FFFF."""
    def one(m):
        return chr(int(m.group(1) or m.group(2) or m.group(3), 16))
    return _ESC.sub(one, esc)


def valid_name(s):
    """True for an escaped name the file may hold: a str of at most MAX_NAME characters of SAFE characters and well formed escapes only (so no backtick, `@`, `#`, newline or byte
    over 127), no `::`, and canonical: encode_name(decode_name(s)) == s."""
    if not isinstance(s, str) or not 0 < len(s) <= MAX_NAME or _NAME_CHARS.fullmatch(s) is None or "::" in s:
        return False
    try:
        return encode_name(decode_name(s)) == s
    except (ValueError, OverflowError):
        return False


def _section_ok(sec):
    """A section dict is {"state", "names", "unreadable"}: the closed state, sorted unique valid names, small counts, nothing else."""
    if not isinstance(sec, dict) or set(sec) != {"state", "names", "unreadable"}:
        return False
    names, un = sec["names"], sec["unreadable"]
    if sec["state"] not in STATES or not isinstance(names, list) or type(un) is not int or not 0 <= un <= 9999:
        return False
    if sec["state"] != READ:
        return names == [] and un == 0
    if len(names) > MAX_NAMES or any(not valid_name(n) for n in names) or names != sorted(set(names)):
        return False
    return True


def parse_text(data):
    """Parse the bytes of one run file. Returns the run dict. Raises RowError on any deviation."""
    if not isinstance(data, bytes):
        raise RowError("NOT_BYTES", 0)
    if len(data) == 0:
        raise RowError("EMPTY", 0)
    if len(data) > MAX_BYTES:
        raise RowError("TOO_LARGE", 0)
    line_no = 1
    for b in data:
        if b == 10:
            line_no += 1
        elif b >= 127:
            raise RowError("NOT_ASCII", line_no)
        elif b < 32:
            raise RowError("CONTROL_CHAR", line_no)
    if data[-1] != 10:
        raise RowError("NO_FINAL_NEWLINE", line_no)
    lines = data.decode("ascii").split("\n")[:-1]
    for i, ln in enumerate(lines, 1):
        if ln == "":
            raise RowError("BLANK_LINE", i)
    m = _HEADER.fullmatch(lines[0])
    if not m:
        raise RowError("BAD_HEADER", 1)
    tag, date, sha, mode, form2 = m.groups()
    if not form2 and tag not in OLD_FORM_TAGS:
        raise RowError("BAD_HEADER", 1)
    try:
        datetime.date(int(date[0:4]), int(date[5:7]), int(date[8:10]))
    except ValueError:
        raise RowError("BAD_DATE", 1) from None
    secs = {}
    last = -1
    i = 1
    while i < len(lines):
        s = _SECTION.fullmatch(lines[i])
        if not s:
            raise RowError("BAD_SECTION", i + 1)
        tier, arm, state, named, unread = s.group(1), s.group(2), s.group(3), int(s.group(4)), int(s.group(5))
        key = (tier, arm)
        if key in secs:
            raise RowError("DUPLICATE_SECTION", i + 1)
        idx = _ORDER.index(key)
        if idx < last:
            raise RowError("OUT_OF_ORDER", i + 1)
        last = idx
        word = s.group(6)
        if (word is None) == bool(form2):   # a form 2 file has the word in every section; an older file has it in none
            raise RowError("BAD_SECTION", i + 1)
        if state not in STATES:
            raise RowError("BAD_STATE", i + 1)
        if state != READ and (named or unread):
            raise RowError("STATE_HAS_NAMES", i + 1)
        if named > MAX_NAMES:
            raise RowError("TOO_MANY_NAMES", i + 1)
        head = i + 1
        i += 1
        names = []
        while i < len(lines) and lines[i].startswith("- "):
            ln = lines[i]
            if len(ln) < 5 or not (ln[2] == "`" and ln[-1] == "`"):
                raise RowError("BAD_NAME_LINE", i + 1)
            name = ln[3:-1]
            if not valid_name(name):
                raise RowError("BAD_NAME", i + 1)
            if names and name <= names[-1]:
                raise RowError("NAMES_NOT_SORTED", i + 1)
            names.append(name)
            i += 1
        if len(names) != named:
            raise RowError("NAME_COUNT", head)
        secs[key] = {"state": state, "names": names, "unreadable": unread}
        if form2:
            secs[key]["recording"] = word
    if not secs:
        raise RowError("NO_SECTIONS", 2)
    return {"tag": tag, "date": date, "sha": sha, "mode": mode, "sections": secs}


def render_file(run):
    """Render a run dict to the exact bytes of the form, from validated names and closed words only. The result is parsed again before it is returned."""
    try:
        tag, date, sha, mode, secs = run["tag"], run["date"], run["sha"], run["mode"], run["sections"]
    except (KeyError, TypeError):
        raise RowError("BAD_RUN", 0) from None
    if not (isinstance(tag, str) and TAG_RE.fullmatch(tag) and isinstance(date, str) and isinstance(sha, str) and mode in MODES):
        raise RowError("BAD_RUN", 0)
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", date, re.ASCII) or not re.fullmatch(r"[0-9a-f]{40}", sha, re.ASCII):
        raise RowError("BAD_RUN", 0)
    if not isinstance(secs, dict) or any(k not in _ORDER for k in secs):
        raise RowError("BAD_RUN", 0)
    out = ["# Failing tests of round %s: date %s, main %s, mode %s, form 2" % (tag, date, sha, mode)]
    for key in _ORDER:
        if key not in secs:
            continue
        sec = secs[key]
        if not isinstance(sec, dict) or sec.get("recording") not in RECORDING_WORDS or not _section_ok({k: v for k, v in sec.items() if k != "recording"}):
            raise RowError("BAD_RUN", 0)
        out.append("## %s %s: %s, %d named, %d unreadable, recording %s" % (key[0], key[1], sec["state"], len(sec["names"]), sec["unreadable"], sec["recording"]))
        out.extend("- `%s`" % n for n in sec["names"])
    data = ("\n".join(out) + "\n").encode("ascii")
    parse_text(data)
    return data


def _lstat_dir(path):
    """lstat a directory component. Returns None when absent. Refuses a symlink or a non-directory."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(st.st_mode):
        raise RowError("SYMLINK", 0)
    if not stat.S_ISDIR(st.st_mode):
        raise RowError("NOT_DIR", 0)
    return st


def _check_chain(root):
    """Refuse a symlink or a non-directory at docs, docs/results or docs/results/failures under root. Returns False when one of them is absent."""
    base = root
    for part in FAILURES_DIR.split("/"):
        base = os.path.join(base, part)
        if _lstat_dir(base) is None:
            return False
    return True


def _read_entry(failures_dir, tag):
    """Read one run file from failures_dir (its ancestors are already checked). The tag is checked first."""
    if not isinstance(tag, str) or not TAG_RE.fullmatch(tag):
        raise RowError("BAD_TAG", 0)
    path = os.path.join(failures_dir, tag + ".md")
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        raise RowError("NOT_FOUND", 0) from None
    if stat.S_ISLNK(st.st_mode):
        raise RowError("SYMLINK", 0)
    if not stat.S_ISREG(st.st_mode):
        raise RowError("NOT_REGULAR", 0)
    if st.st_size > MAX_BYTES:
        raise RowError("TOO_LARGE", 0)
    if tag + ".md" not in os.listdir(failures_dir):  # a disk that ignores case would open another name
        raise RowError("NOT_FOUND", 0)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        raise RowError("UNREADABLE", 0) from None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise RowError("NOT_REGULAR", 0)
        data = os.read(fd, MAX_BYTES + 1)
    finally:
        os.close(fd)
    run = parse_text(data)
    if run["tag"] != tag:
        raise RowError("TAG_MISMATCH", 1)
    return run


def check_dir(path):
    """Parse every entry of a failures dir. Returns the number of files read. An absent dir is fine (0). A bad name, a subdir, a symlink, an empty
    file or any bad row raises RowError, with the tag in `tag` when the name was valid."""
    if ".." in path.split(os.sep):
        raise RowError("BAD_DIR", 0)
    path = os.path.normpath(path)
    want = FAILURES_DIR.split("/")
    if path.split(os.sep)[-len(want):] == want:
        root = path[:-len(FAILURES_DIR)] or "."
        if not _check_chain(root):
            return 0
    elif _lstat_dir(path) is None:
        return 0
    count = 0
    for name in sorted(os.listdir(path)):
        m = _FILE_NAME.fullmatch(name)
        if not m:
            raise RowError("BAD_NAME_FILE", 0)
        try:
            _read_entry(path, m.group(1))
        except RowError as e:
            e.tag = m.group(1)
            raise
        count += 1
    return count


_BOX = re.compile(r"box `(cq[a-z0-9]{4})([pw])-b[0-9]{2}`", re.ASCII)
_KIND = re.compile(r"SITE_KIND ([a-z-]{1,20})", re.ASCII)
_RESULT = re.compile(r"\*\*[0-9]+ expected, ([0-9]+) unexpected of [0-9]+\*\*", re.ASCII)
_JOB = {("p", "approach-a"): "p-approach-a", ("p", "paid-dosql"): "p-paid-dosql", ("w", "a"): "w-kind-a", ("w", "b-dosql"): "w-b-dosql"}


def round_rows(results_text):
    """{tag: {(tier, arm): unexpected or None}} from the suite rows COLLECT wrote to docs/results.md (a row that names a `cq` box and a suite arm). None: the row has no count (NOT RUN)."""
    rounds = {}
    for line in results_text.split("\n"):
        cells = line.split(" | ")
        if len(cells) != 6 or not cells[0].startswith("| "):
            continue
        m = _BOX.search(cells[4])
        arm = cells[0].split(" ")[-1]
        if not m or arm not in ARMS:
            continue
        k = _KIND.search(cells[4])
        job = _JOB.get((m.group(2), k.group(1) if k else ""))
        if job is None:
            e = RowError("BAD_ROW_KIND", 0)
            e.tag = m.group(1)
            raise e
        r = _RESULT.match(cells[5])
        rounds.setdefault(m.group(1), {})[(job, arm)] = int(r.group(1)) if r else None
    return rounds


def check_carry_over(root):
    """The carry-over check (#3215). Returns (tags checked, tags that are known gaps and have no file). Raises RowError with `tag` set."""
    path = os.path.join(root, *RESULTS_MD.split("/"))
    try:
        text = open(path, encoding="utf-8").read()
    except FileNotFoundError:
        return [], []
    rounds = round_rows(text)
    fdir = os.path.join(root, *FAILURES_DIR.split("/"))
    have = _check_chain(root)
    checked, gaps = [], []
    for tag in sorted(rounds):
        rows = rounds[tag]
        has_file = have and os.path.lexists(os.path.join(fdir, tag + ".md"))
        if not has_file:
            if tag in KNOWN_GAPS:
                gaps.append(tag)
                continue
            if any(n for n in rows.values() if n):
                e = RowError("FAILURES_MISSING", 0)
                e.tag = tag
                raise e
            continue
        run = _read_entry(fdir, tag)
        for key, n in rows.items():
            sec = run["sections"].get(key)
            if sec is None:
                e = RowError("SECTION_MISSING", 0)
                e.tag = tag
                raise e
            if n is not None and len(sec["names"]) + sec["unreadable"] != n:
                e = RowError("COUNT_MISMATCH", 0)
                e.tag = tag
                raise e
        checked.append(tag)
    return checked, gaps


def main(argv):
    if len(argv) == 3 and argv[1] == "--check-repo":
        try:
            root = os.path.normpath(argv[2])   # the dir check refuses a `..` in a path it is given, so the root is resolved first
            n = check_dir(os.path.join(root, *FAILURES_DIR.split("/")))
            checked, gaps = check_carry_over(root)
        except RowError as e:
            tag = getattr(e, "tag", None)
            print("failure_rows: refused: %s%s at line %d" % (e.code, (" in round " + tag) if tag else "", e.line), file=sys.stderr)
            return 2
        except OSError:
            print("failure_rows: refused: UNREADABLE at line 0", file=sys.stderr)
            return 2
        print("failure_rows: %d run file(s) ok; carry-over checked for %d round(s): %s" % (n, len(checked), " ".join(checked) or "none"))
        print("failure_rows: known gaps, no file (names lost before #3215): %s" % (" ".join(gaps) or "none"))
        return 0
    if len(argv) != 3 or argv[1] != "--check-dir":
        print("failure_rows: usage: --check-dir <dir> | --check-repo <root>", file=sys.stderr)
        return 2
    try:
        n = check_dir(argv[2])
    except RowError as e:
        tag = getattr(e, "tag", None)
        who = ("file " + tag) if tag else "a file with a bad name" if e.code == "BAD_NAME_FILE" else "the failures dir"
        print("failure_rows: refused: %s in %s at line %d" % (e.code, who, e.line), file=sys.stderr)
        return 2
    except OSError:
        print("failure_rows: refused: UNREADABLE in the failures dir at line 0", file=sys.stderr)
        return 2
    print("failure_rows: %d run file(s) ok" % n)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
