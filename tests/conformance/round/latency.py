#!/usr/bin/env python3
"""The latency arm of a conformance round: the fixed profile and the one reader of what a box says (#2996, epic #2998; ernst TM-LT1218).

A box runs the arm after its last suite arm (tests/conformance/latency_arm.py) and ships ONE text file, `latency.txt`, 4 KiB at most. This module is the
single source of the profile (routes, clients, seconds, the request ceiling; MUST 6, 7) and the only reader of that file (MUST 18 to 20, 29).

The file has two line shapes and nothing else:

    cell <route> <clients> <p50 ms> <p95 ms> <requests> <4xx> <5xx> <timeouts>      one per measured cell
    state <ARM_TIMEOUT|ARM_FAILED>                                                   at most once: why the cells it lacks are missing
    p4xx <label> <count>                                                             at most once per label: the 4xx answers of that page over the measured cells (#3318)
    drop <label> <status|EXC>                                                        at most once per label: a page the profile did NOT measure, and what it answered (#3318)

A label is one word of PATH_LABELS, a constant of this repo, never text from the site. Each line is read by ONE fullmatch regex. A line of any other shape, a blank line, a CR, a tab or a byte over 126 refuses the whole file (code PARSE for every cell).
A cell line with a bad number makes that one cell PARSE. A cell named twice is PARSE (never "last wins"). No number is repaired or clamped.
Every expected cell has a result: a number, or `not measured` with a code of the closed list in latency_rows.CODES (MUST 29). Nothing is copied from an older run.
Stdlib only; runs under `python3 -I`.
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
import latency_rows as LR  # noqa: E402

ARM = "latency"
FILE_NAME = "latency.txt"
MAX_FILE = 4096                       # MUST 20: the box file is 4 KiB at most
ROUTES = LR.ROUTES                    # browse, cached, uncached
CLIENTS = LR.CLIENTS                  # 1, 100
STEP_S = 60                           # MUST 6: one fixed number of seconds per step, 60 at most (LR.STEP_MAX_S)
REQ_CEILING = LR.REQ_CEILING          # MUST 7: the per step ceiling of started requests (load.py MAX_REQUESTS)
STEP_TIMEOUT_S = 120                  # one load.py run: STEP_S of load, then the slowest in-flight request (load.py gives a request 60 s) is allowed to end
LOAD_SECONDS = STEP_S * len(ROUTES) * len(CLIENTS)   # 360 s of load; the arm bound (kinds.ARM_BOUND_S["latency"]) is 900 s

# MUST 4, 6: what each route sends, in load.py terms. All three are anonymous GETs of the site's own pages (the home page, the shop page and one product page, a guest).
#   browse   : LOAD_MODE=cached-sbjs, a visitor's request: no query buster, and the order attribution cookies a real browser sends. A cache that varies on the Cookie header misses.
#   cached   : LOAD_MODE=cached, no query buster and no cookie: the page cache may answer.
#   uncached : LOAD_MODE=nocache, a unique ?nocache= on every request: the page cache is bypassed and the request reaches PHP and the database.
ROUTE_MODE = {"browse": "cached-sbjs", "cached": "cached", "uncached": "nocache"}
FIXED_ENV = (("SETUP", "0"), ("BUYERS", "0"), ("ADMINS", "0"), ("CLEANUP", "0"),
             ("SECONDS", str(STEP_S)), ("MAX_REQUESTS", str(REQ_CEILING)),
             ("PLAIN_PROBE", "1"))   # no login, no cart, no checkout, no admin page; ERRLOG and ADMIN_PASSWORD stay unset
ENV_NAMES = frozenset({"PATH", "B", "LEVELS", "LOAD_MODE", "WOO"} | {k for k, _ in FIXED_ENV})   # the whole environment of a load.py child (MUST 5)

BOX_CODES = ("ARM_TIMEOUT", "ARM_FAILED")           # what a box may say for itself
_INT = re.compile(r"0|[1-9][0-9]{0,5}", re.ASCII)
_CELL = re.compile(r"cell (browse|cached|uncached) (1|100)((?: [\x21-\x7e]{1,20}){6})", re.ASCII)
_STATE = re.compile(r"state (ARM_TIMEOUT|ARM_FAILED)", re.ASCII)
PATH_LABELS = ("home", "p1", "page2", "search", "cat", "feed", "shop", "product")   # tests/load/load.py PLAIN_LABELS and WOO_LABELS (a test compares)
_LBL = "(" + "|".join(PATH_LABELS) + ")"
_P4XX = re.compile(r"p4xx " + _LBL + r" (0|[1-9][0-9]{0,5})", re.ASCII)
_DROP = re.compile(r"drop " + _LBL + r" ([1-5][0-9]{2}|EXC)", re.ASCII)
_FIELDS = ("p50", "p95", "requests", "e4xx", "e5xx", "timeouts")


def cells():
    """The six expected cells of a tier, in the canonical order of the row form."""
    return [(r, c) for r in ROUTES for c in CLIENTS]


def not_measured(code):
    return {k: {"state": code, "v": []} for k in cells()}


def _cell_ok(vals):
    """vals: six ints. Returns MEASURED, LOW_SAMPLE or PARSE by the rules of the row form (TM-LT1218 MUST 19)."""
    p50, p95, req, e4, e5, to = vals
    if p50 > LR.MS_MAX or p95 > LR.MS_MAX or req < 1 or req > REQ_CEILING:
        return "PARSE"
    if e4 > req or e5 > req or to > req or p50 > p95 or e4 + e5 + to > req:
        return "PARSE"
    if req - to < LR.SAMPLE_FLOOR:
        return "LOW_SAMPLE"
    return LR.MEASURED


def no_paths():
    return {"p4xx": {}, "drop": {}}


def read_box(data):
    """data: the bytes of latency.txt, or None when the box shipped none. Returns {(route, clients): {"state", "v"}} for EVERY expected cell.
    `v` is six ints for MEASURED and [] for every other state."""
    return read_all(data)[0]


def read_all(data):
    """(cells, paths): the cells of read_box and the page lines (#3318): {"p4xx": {label: count}, "drop": {label: status}}. A file that is refused as a whole has no paths either."""
    if data is None or len(data) == 0:
        return not_measured("ARM_NOT_RUN"), no_paths()
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_FILE:
        return not_measured("PARSE"), no_paths()
    data = bytes(data)
    if data[-1:] != b"\n" or any(b < 32 and b != 10 or b > 126 for b in data):
        return not_measured("PARSE"), no_paths()
    lines = data.decode("ascii").split("\n")[:-1]
    got, dup, state = {}, set(), None
    paths = no_paths()
    for ln in lines:
        m = _CELL.fullmatch(ln)
        if m:
            key = (m.group(1), int(m.group(2)))
            if key in got or key in dup:
                got.pop(key, None)
                dup.add(key)
            else:
                got[key] = m.group(3).split()
            continue
        s = _STATE.fullmatch(ln)
        if s and state is None:
            state = s.group(1)
            continue
        pm, dm = _P4XX.fullmatch(ln), _DROP.fullmatch(ln)
        if pm and pm.group(1) not in paths["p4xx"]:
            paths["p4xx"][pm.group(1)] = int(pm.group(2))
            continue
        if dm and dm.group(1) not in paths["drop"]:
            paths["drop"][dm.group(1)] = dm.group(2)
            continue
        return not_measured("PARSE"), no_paths()   # a line of no shape, an unasked cell, a second state line or a page named twice refuses the whole file (MUST 20)
    miss = state or "ARM_FAILED"      # a file with cells missing and no word says: the arm ended without finishing
    out = {}
    for key in cells():
        if key in dup:
            out[key] = {"state": "PARSE", "v": []}
        elif key in got:
            if not all(_INT.fullmatch(x) for x in got[key]):
                out[key] = {"state": "PARSE", "v": []}
                continue
            vals = [int(x) for x in got[key]]
            st = _cell_ok(vals)
            out[key] = {"state": st, "v": vals if st == LR.MEASURED else []}
        else:
            out[key] = {"state": miss, "v": []}
    if not paths_ok(paths, [x["v"] for x in out.values() if x["state"] == LR.MEASURED]):
        return not_measured("PARSE"), no_paths()   # more 4xx named by page than the cells count is a file that disagrees with itself
    return out, paths


def paths_ok(paths, measured):
    """The page lines of a verdict (#3318): only the closed labels, counts in range, drop words of the closed shape, and the 4xx counted by page
    not above the 4xx the measured cells count (`measured`: the six-int lists of the MEASURED cells; the 4xx column is index 3)."""
    if not isinstance(paths, dict) or set(paths) != {"p4xx", "drop"} or not isinstance(paths["p4xx"], dict) or not isinstance(paths["drop"], dict):
        return False
    for lb, n in paths["p4xx"].items():
        if lb not in PATH_LABELS or type(n) is not int or n < 0 or n > 999999:
            return False
    for lb, w in paths["drop"].items():
        if lb not in PATH_LABELS or not isinstance(w, str) or _DROP.fullmatch("drop %s %s" % (lb, w)) is None:
            return False
    return sum(paths["p4xx"].values()) <= sum(v[3] for v in measured)


def verdict(cell_map, paths=None):
    """The latency verdict of one box: a code from the closed list (MEASURED when all six cells are numbers, else the first cell's code) and the six cells as a list."""
    lst = [{"r": r, "c": c, "s": cell_map[(r, c)]["state"], "v": list(cell_map[(r, c)]["v"])} for (r, c) in cells()]
    code = next((x["s"] for x in lst if x["s"] != LR.MEASURED), LR.MEASURED)
    return {"code": code, "cells": lst, "paths": paths if paths is not None else no_paths()}


def box_verdict(deadline=False, scan="release", files=None):
    """What the box told, by the same order of precedence as the suite end (TM-CA1216 MUST 18, 27): a deadline or a held scan reads NOTHING from the box."""
    if deadline:
        return verdict(not_measured("DEADLINE"))
    if scan != "release":
        return verdict(not_measured("SCAN_HOLD"))
    files = files or {}
    if files.get("latency.big"):
        return verdict(not_measured("PARSE"))
    cells_, paths = read_all(files.get(FILE_NAME))
    return verdict(cells_, paths)


def verdict_ok(v):
    """A stored verdict (collect state) is well formed: the closed code, the six cells in order, numbers only for MEASURED and in range."""
    if isinstance(v, dict) and "paths" in v and not paths_ok(v["paths"], [x["v"] for x in v["cells"] if isinstance(x, dict) and x.get("s") == LR.MEASURED and isinstance(x.get("v"), list) and len(x["v"]) == 6 and all(type(n) is int for n in x["v"])] if isinstance(v.get("cells"), list) else []):
        return False
    if not isinstance(v, dict) or set(v) - {"paths"} != {"code", "cells"} or not isinstance(v["cells"], list) or len(v["cells"]) != len(cells()):
        return False
    for x, (r, c) in zip(v["cells"], cells()):
        if not isinstance(x, dict) or set(x) != {"r", "c", "s", "v"} or x["r"] != r or x["c"] != c or not isinstance(x["v"], list):
            return False
        if x["s"] == LR.MEASURED:
            if len(x["v"]) != 6 or any(type(n) is not int for n in x["v"]) or _cell_ok(x["v"]) != LR.MEASURED:
                return False
        elif x["s"] not in LR.CODES or x["v"] != []:
            return False
    want = next((x["s"] for x in v["cells"] if x["s"] != LR.MEASURED), LR.MEASURED)
    return v["code"] == want


def box_cells(end):
    """The six cells of one box for the run file, from its stored end. An end with no latency verdict (the box died before it was read) is not measured with a code that says why."""
    v = end.get("latency") if isinstance(end, dict) else None
    if v is not None and verdict_ok(v):
        return {(x["r"], x["c"]): {"state": x["s"], "v": x["v"]} for x in v["cells"]}
    code = (end or {}).get("code") if isinstance(end, dict) else None
    return not_measured({"DEADLINE": "DEADLINE", "SCAN_HIT": "SCAN_HOLD"}.get(code, "ARM_NOT_RUN"))
