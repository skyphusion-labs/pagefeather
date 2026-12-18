#!/usr/bin/env python3
"""Latency run files: the row form and its strict parser (#2995, epic #2998, TM-LT1218).

One file per run, `docs/results/latency/<tag>.md`. The tag is the round tag, `cq` and four lowercase letters or
digits. The form is exact. Every line ends in a newline. There is no CR, no tab, no blank line and no other line.

    # Latency run cq7k2m: date 2026-12-18, main <40 hex>, mode round, 60 s per step
    | Tier | Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts | State |
    | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
    | p-approach-a | browse | 1 | 112 | 240 | 3021 | 0 | 0 | 0 | MEASURED |
    | p-approach-a | browse | 100 | not measured | ... | not measured | ARM_TIMEOUT |

A tier that is present has all 6 cells (3 routes, 2 client counts), once each, in canonical order. A MEASURED row holds
six integers. Any other state is a code from CODES and the six cells read `not measured`. The percentiles cover answered
requests (any HTTP status). A timeout has no latency and counts only under Timeouts.

This module reads and writes only that form. It is stdlib only. Every refusal is a RowError whose text is fixed words
and a line number. A message never holds a byte of the input (TM-LT1218 MUST 27): a row can hold text that the CI log
reads as a command.

CLI:  python3 -I tests/ci/latency_rows.py --check-dir <dir>
Exit 0 when every entry parses (also when the dir is absent), exit 2 on a refusal.
"""
import datetime
import os
import re
import stat
import sys

TAG_RE = re.compile(r"cq[a-z0-9]{4}", re.ASCII)
TIERS = ("p-approach-a", "p-paid-dosql", "w-kind-a", "w-b-dosql")
ROUTES = ("browse", "cached", "uncached")
CLIENTS = (1, 100)
MEASURED = "MEASURED"
CODES = ("ARM_NOT_RUN", "ARM_TIMEOUT", "ARM_FAILED", "LOW_SAMPLE", "PARSE", "SCAN_HOLD", "DEADLINE")
MS_MAX = 120000
REQ_CEILING = 30000
SAMPLE_FLOOR = 20
MAX_BYTES = 16384
STEP_MAX_S = 60
LATENCY_DIR = "docs/results/latency"
NOT_MEASURED = "not measured"
MODES = ("round", "canary")

_HEADER = re.compile(
    r"# Latency run (cq[a-z0-9]{4}): date ([0-9]{4}-[0-9]{2}-[0-9]{2}), main ([0-9a-f]{40}), "
    r"mode (round|canary), (0|[1-9][0-9]{0,5}) s per step", re.ASCII)
_TABLE_HEAD = "| Tier | Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts | State |"
_TABLE_SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
_INT = re.compile(r"0|[1-9][0-9]{0,5}", re.ASCII)  # 6 digits: the largest legal value is 120000; int() never sees a long text
_FILE_NAME = re.compile(r"(cq[a-z0-9]{4})\.md", re.ASCII)
_FIELDS = ("p50", "p95", "requests", "e4xx", "e5xx", "timeouts")
_CELL_ORDER = [(t, r, c) for t in TIERS for r in ROUTES for c in CLIENTS]


class RowError(Exception):
    """A refusal. `code` is a fixed word, `line` is an int (0 when no line applies). The text holds nothing else."""

    def __init__(self, code, line=0):
        self.code = code
        self.line = line
        Exception.__init__(self, "latency row refused: %s at line %d" % (code, line))


def _int(s, line):
    if not _INT.fullmatch(s):
        raise RowError("BAD_INTEGER", line)
    return int(s)


def _parse_row(text, line):
    if len(text) < 4 or not text.startswith("| ") or not text.endswith(" |"):
        raise RowError("BAD_ROW", line)
    parts = text[2:-2].split(" | ")
    if len(parts) != 10:
        raise RowError("BAD_COLUMNS", line)
    tier, route, clients = parts[0], parts[1], parts[2]
    if tier not in TIERS:
        raise RowError("BAD_TIER", line)
    if route not in ROUTES:
        raise RowError("BAD_ROUTE", line)
    if clients not in ("1", "100"):
        raise RowError("BAD_CLIENTS", line)
    clients = int(clients)
    state, nums = parts[9], parts[3:9]
    cell = {"state": state}
    if state == MEASURED:
        vals = [_int(n, line) for n in nums]
        p50, p95, req, e4, e5, to = vals
        if p50 > MS_MAX or p95 > MS_MAX or req < 1 or req > REQ_CEILING:
            raise RowError("OUT_OF_RANGE", line)
        if e4 > req or e5 > req or to > req:
            raise RowError("OUT_OF_RANGE", line)
        if p50 > p95:
            raise RowError("P50_OVER_P95", line)
        if e4 + e5 + to > req:
            raise RowError("ERRORS_OVER_REQUESTS", line)
        if req - to < SAMPLE_FLOOR:
            raise RowError("LOW_SAMPLE", line)
        cell.update(zip(_FIELDS, vals))
    elif state in CODES:
        if any(n != NOT_MEASURED for n in nums):
            raise RowError("NOT_MEASURED_HAS_VALUE", line)
        cell.update((f, None) for f in _FIELDS)
    else:
        raise RowError("BAD_STATE", line)
    return (tier, route, clients), cell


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
    tag, date, sha, mode, step = m.groups()
    try:
        datetime.date(int(date[0:4]), int(date[5:7]), int(date[8:10]))
    except ValueError:
        raise RowError("BAD_DATE", 1) from None
    step_s = int(step)
    if step_s < 1 or step_s > STEP_MAX_S:
        raise RowError("BAD_STEP", 1)
    if len(lines) < 2 or lines[1] != _TABLE_HEAD:
        raise RowError("BAD_TABLE_HEAD", 2)
    if len(lines) < 3 or lines[2] != _TABLE_SEP:
        raise RowError("BAD_TABLE_HEAD", 3)
    cells = {}
    first_line = {}
    last_idx = -1
    for i in range(3, len(lines)):
        key, cell = _parse_row(lines[i], i + 1)
        idx = _CELL_ORDER.index(key)
        if key in cells:
            raise RowError("DUPLICATE_CELL", i + 1)
        if idx < last_idx:
            raise RowError("OUT_OF_ORDER", i + 1)
        last_idx = idx
        cells[key] = cell
        first_line.setdefault(key[0], i + 1)
    if not cells:
        raise RowError("NO_ROWS", 3)
    for tier in TIERS:
        if tier in first_line:
            for r in ROUTES:
                for c in CLIENTS:
                    if (tier, r, c) not in cells:
                        raise RowError("MISSING_CELL", first_line[tier])
    return {"tag": tag, "date": date, "sha": sha, "mode": mode, "step_s": step_s, "cells": cells}


def _is_int(v):
    return type(v) is int


def render_file(run):
    """Render a run dict to the exact bytes of the form, from ints and closed words only. The result is parsed again
    before it is returned, so this function never returns bytes that parse_text refuses."""
    try:
        tag, date, sha, mode, step_s, cells = run["tag"], run["date"], run["sha"], run["mode"], run["step_s"], run["cells"]
    except (KeyError, TypeError):
        raise RowError("BAD_RUN", 0) from None
    if not (isinstance(tag, str) and TAG_RE.fullmatch(tag) and isinstance(date, str) and isinstance(sha, str)
            and mode in MODES and _is_int(step_s) and 0 <= step_s <= 999999):
        raise RowError("BAD_RUN", 0)
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", date, re.ASCII) or not re.fullmatch(r"[0-9a-f]{40}", sha, re.ASCII):
        raise RowError("BAD_RUN", 0)
    out = ["# Latency run %s: date %s, main %s, mode %s, %d s per step" % (tag, date, sha, mode, step_s),
           _TABLE_HEAD, _TABLE_SEP]
    if not isinstance(cells, dict) or any(k not in _CELL_ORDER for k in cells):
        raise RowError("BAD_RUN", 0)
    for key in _CELL_ORDER:
        if key not in cells:
            continue
        cell = cells[key]
        if not isinstance(cell, dict):
            raise RowError("BAD_RUN", 0)
        state = cell.get("state")
        if state == MEASURED:
            vals = [cell.get(f) for f in _FIELDS]
            if not all(_is_int(v) for v in vals):
                raise RowError("BAD_RUN", 0)
            nums = " | ".join("%d" % v for v in vals)
        elif state in CODES:
            nums = " | ".join([NOT_MEASURED] * 6)
        else:
            raise RowError("BAD_RUN", 0)
        out.append("| %s | %s | %d | %s | %s |" % (key[0], key[1], key[2], nums, state))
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
    """Refuse a symlink or a non-directory at docs, docs/results or docs/results/latency under root.
    Returns False when one of them is absent."""
    base = root
    for part in LATENCY_DIR.split("/"):
        base = os.path.join(base, part)
        if _lstat_dir(base) is None:
            return False
    return True


def _read_entry(latency_dir, tag):
    """Read one run file from latency_dir (its ancestors are already checked). The tag is checked first."""
    if not isinstance(tag, str) or not TAG_RE.fullmatch(tag):
        raise RowError("BAD_TAG", 0)
    path = os.path.join(latency_dir, tag + ".md")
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
    if tag + ".md" not in os.listdir(latency_dir):  # a disk that ignores case would open another name
        raise RowError("NOT_FOUND", 0)
    real = os.path.realpath(path)
    if os.path.dirname(real) != os.path.realpath(latency_dir) or os.path.basename(real) != tag + ".md":
        raise RowError("OUTSIDE_DIR", 0)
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


def parse_file(repo_root, tag):
    """Read docs/results/latency/<tag>.md under repo_root. The tag is checked before any path is built."""
    if not isinstance(tag, str) or not TAG_RE.fullmatch(tag):
        raise RowError("BAD_TAG", 0)
    if not _check_chain(repo_root):
        raise RowError("NOT_FOUND", 0)
    return _read_entry(os.path.join(repo_root, LATENCY_DIR), tag)


def check_dir(path):
    """Parse every entry of a latency dir. Returns the number of files read. An absent dir is fine (0). A bad name,
    a subdir, a symlink, an empty file or any bad row raises RowError, with the tag in `tag` when the name was valid."""
    if ".." in path.split(os.sep):
        raise RowError("BAD_DIR", 0)
    path = os.path.normpath(path)  # folds //, /./ and a trailing /. so the root is cut from a clean path
    want = LATENCY_DIR.split("/")
    if path.split(os.sep)[-len(want):] == want:
        root = path[:-len(LATENCY_DIR)] or "."
        if not _check_chain(root):
            return 0
    elif _lstat_dir(path) is None:
        return 0
    count = 0
    for name in sorted(os.listdir(path)):
        m = _FILE_NAME.fullmatch(name)
        if not m:
            raise RowError("BAD_NAME", 0)
        try:
            _read_entry(path, m.group(1))
        except RowError as e:
            e.tag = m.group(1)
            raise
        count += 1
    return count


def main(argv):
    if len(argv) != 3 or argv[1] != "--check-dir":
        print("latency_rows: usage: --check-dir <dir>", file=sys.stderr)
        return 2
    try:
        n = check_dir(argv[2])
    except RowError as e:
        tag = getattr(e, "tag", None)
        who = ("file " + tag) if tag else "a file with a bad name" if e.code == "BAD_NAME" else "the latency dir"
        print("latency_rows: refused: %s in %s at line %d" % (e.code, who, e.line), file=sys.stderr)
        return 2
    except OSError:
        print("latency_rows: refused: UNREADABLE in the latency dir at line 0", file=sys.stderr)
        return 2
    print("latency_rows: %d run file(s) ok" % n)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
