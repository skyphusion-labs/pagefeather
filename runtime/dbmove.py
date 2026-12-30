#!/usr/bin/env python3
"""Move a WordPress database in or out of the PHP object (DB_IN_DO=on).

  dbmove.py export <base-url> <file> [--from-d1]   dump to a JSON lines file
  dbmove.py import <base-url> <file> [--replace]   load a dump into the object
  dbmove.py counts <base-url>                      per-table row counts (/_dbcounts)

SPIKE_TOKEN in the environment is sent as x-spike-token. Every request sends
User-Agent: wp-on-cf-import/1. A deployed workers.dev site refuses urllib's
default ("Python-urllib/3.x") at the edge with HTTP 403 "error code: 1010"
(measured 2026-11-06 on wp-import-test). Local wrangler dev has no such
check, so only a deployed run shows it. The dump format is in
index.js (dumpTo). Export stops with an error if the dump has no end line.
Import reads the whole file before it sends anything (check). It stops with
nothing sent when a line is not in a form /_dbimport accepts, is over
PART_BYTES, or comes after the end line, when there is no end line, or when
"rows" in the end line is not the number of INSERT lines. It does not run the
SQL: an error that only the database finds (a constraint, a reserved table
name) still stops the import at its part.
Import sends the file in parts of at most PART_BYTES (the Worker refuses a body
over 2 MB); each part is one transaction in the object. A part that fails is
rolled back and import stops; parts before it stay.
The object must hold no tables. --replace drops every table first (in the
transaction of the first part). Any page view of an empty object creates the
SQLite driver's own tables, so a new site usually needs --replace. The second
and later parts are sent with append=1: the tables of the first part exist.
(Before 2026-11-06 they were not, and every dump of more than one part stopped
at part 1 with "tables or indexes exist".)
"""
import json
import os
import re
import sys
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "deploy", "lib"))
from http_no_redirect import urlopen_no_redirect  # noqa: E402

PART_BYTES = 1_500_000
USER_AGENT = "wp-on-cf-import/1"


def call(method, url, body=None):
    req = urllib.request.Request(url, data=body, method=method, headers={"User-Agent": USER_AGENT})
    token = os.environ.get("SPIKE_TOKEN")
    if token:
        req.add_header("x-spike-token", token)
    if body is not None:
        req.add_header("content-type", "application/x-ndjson")
    return urlopen_no_redirect(req, timeout=300)


def export(base, path, from_d1):
    url = base.rstrip("/") + "/_dbexport" + ("?from=d1" if from_d1 else "")
    last = None
    lines = 0
    with call("GET", url) as r, open(path, "wb") as f:
        for line in r:
            f.write(line)
            lines += 1
            last = line
    end = json.loads(last) if last else {}
    if not end.get("end"):
        sys.exit(f"export incomplete: last line {last[:200] if last else None!r}")
    print(f"exported {lines} lines, {end['rows']} rows, to {path}")


INSERT_TABLE = re.compile(r'^INSERT INTO\s+("(?:[^"]|"")+"|`[^`]+`|[A-Za-z0-9_]+)')
# White space as JavaScript reads it (trim() and \s in importInto). Python's own set is another one: it has
# U+001C to U+001F and U+0085, and does not have U+FEFF.
JS_SPACE = ("\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
            "\u2028\u2029\u202f\u205f\u3000\ufeff")
# What importInto counts as a row. re.A: without it, re.I also takes letters such as U+0131 for an I.
INSERT_LINE = re.compile(f"[{JS_SPACE}]*(?:INSERT|REPLACE)(?![A-Za-z0-9_])", re.I | re.A)


def table_name(sql):
    m = INSERT_TABLE.match(sql)
    if not m:
        return None
    t = m.group(1)
    return t[1:-1].replace('""', '"') if t[0] in '"`' else t


def truthy(value):
    """As JavaScript reads it: importInto takes "error" and "end" this way."""
    return value not in (None, False, "")  # 0 is equal to False; [] and {} are true


def atob_accepts(text):
    """As atob(), which importInto uses for the text of a blob ("$b"): the forgiving base64 decode of the HTML
    standard. ASCII white space is ignored and the padding may be left out."""
    text = re.sub(r"[\t\n\f\r ]+", "", text)
    if len(text) % 4 == 0:
        text = re.sub(r"={1,2}\Z", "", text)
    return len(text) % 4 != 1 and re.fullmatch(r"[A-Za-z0-9+/]*", text) is not None


def bindable(value):
    """Can importInto bind this parameter? A blob is {"$b": "<base64>"}. A list or another object cannot be bound."""
    if isinstance(value, dict):
        return isinstance(value.get("$b"), str) and atob_accepts(value["$b"])
    return not isinstance(value, list)


def not_json(name):
    raise ValueError(name)  # NaN and Infinity: Python reads them, JSON.parse does not


def refuse(why):
    sys.exit(f"{why}: nothing was sent")


def oversized(number, line):
    # Name the table so the operator knows what to trim. Never the line: a row can be customer data.
    try:
        table = table_name(json.loads(line.decode("utf-8", "replace"))["sql"])
    except Exception:
        table = None
    where = f", table {json.dumps(table)}" if table else ""
    refuse(f"line {number} is {len(line)} bytes, over the {PART_BYTES}-byte part limit "
           f"(the Worker refuses a body over 2 MB){where}. Trim this row at the source or import it by hand")


def check(path):
    """Read the whole file once, before the first part is sent. Stops on a file that /_dbimport would refuse part
    way: with --replace the site then has a part of the database (pagefeather#5148).

    Returns (after, late, rounded). late is {line index: line} of the UNIQUE indexes that come after the rows, and
    after is the index of the last CREATE TABLE line, where they are sent: an export made before pagefeather#5135
    has every index after the rows, and a child row whose foreign key points at a UNIQUE index is then refused.
    rounded is the tables of an export made before pagefeather#5084 whose rows hold a whole number beyond 2^53 - 1:
    JavaScript may have rounded it, and the file cannot say. A new export is marked ints "exact".
    Only the index lines and the table names are held.
    """
    first_row, last_table, late, large = None, -1, {}, set()
    rows, number, end, end_number = 0, 0, None, 0
    with open(path, "rb") as f:
        for i, line in enumerate(f):
            number = i + 1
            if len(line) > PART_BYTES:
                oversized(number, line)
            # As the Worker reads the body: bad UTF-8 is replaced, and a byte order mark at the start is dropped.
            text = line.decode("utf-8", "replace")
            if i == 0:
                text = text.removeprefix("\ufeff")
            if not text.strip(JS_SPACE):
                continue
            if end:
                refuse(f"line {number} comes after the end line (line {end_number})")
            try:
                record = json.loads(text, parse_constant=not_json)
            except (ValueError, RecursionError):
                record = None
            if not isinstance(record, dict):
                refuse(f"line {number} is not a JSON object")
            if truthy(record.get("error")):
                refuse(f"line {number} is an error line")
            if truthy(record.get("end")):
                end, end_number = record, number
                continue
            sql, params = record.get("sql"), record.get("params")
            if not isinstance(sql, str):
                refuse(f"line {number} has no SQL text")
            if truthy(params) and not isinstance(params, list):
                refuse(f"line {number} has params that are not a list")
            if params and not all(map(bindable, params)):
                refuse(f"line {number} has a parameter that is a list, or an object with no base64 text in $b")
            if INSERT_LINE.match(sql):
                rows += 1
                first_row = i if first_row is None else first_row
                if params and any(type(v) is int and abs(v) > 2 ** 53 - 1 for v in params):
                    large.add(table_name(sql))
            elif re.match(r"CREATE\s+TABLE\b", sql, re.I):
                last_table = i
            elif first_row is not None and re.match(r"CREATE\s+UNIQUE\s+INDEX\b", sql, re.I):
                late[i] = line if line.endswith(b"\n") else line + b"\n"
    if not end:
        refuse(f"line {number} is the last line and there is no end line: the dump is incomplete")
    said = end.get("rows")
    if type(said) not in (int, float) or said != rows:
        # importInto refuses this at the last part, when the other parts are already loaded.
        has = f"says {json.dumps(said)} rows" if type(said) in (int, float) else "has no row count"
        refuse(f"line {end_number} is the end line and {has}, but the file has {rows} INSERT lines")
    rounded = [] if end.get("ints") == "exact" else sorted(large - {None})
    if not late or last_table < 0 or last_table >= first_row:
        return -1, {}, rounded  # nothing to move, no table to put it after, or not the order of an export
    return last_table, late, rounded


def ordered_lines(path, after, late):
    """The lines of the file, UNIQUE indexes before the rows. The file itself is not changed."""
    with open(path, "rb") as f:
        for i, line in enumerate(f):
            if i not in late:
                yield line
            if i == after:
                yield from late.values()


def parts(path, checked=None):
    after, late, _ = checked or check(path)
    part = []
    size = 0
    for line in ordered_lines(path, after, late):
        if size + len(line) > PART_BYTES and part:
            yield b"".join(part)
            part, size = [], 0
        part.append(line)
        size += len(line)
    if part:
        yield b"".join(part)


def load(base, path, replace):
    checked = check(path)
    for t in checked[2]:
        print(f"warning: table {json.dumps(t)}: this export is older than the exact integer format, and a whole "
              "number above 2^53 in it may be rounded. Check the table after the import.", file=sys.stderr)
    url = base.rstrip("/") + "/_dbimport"
    total = 0
    for i, body in enumerate(parts(path, checked)):
        try:
            query = ("?replace=1" if replace else "") if i == 0 else "?append=1"
            with call("POST", url + query, body) as r:
                reply = json.load(r)
        except urllib.request.HTTPError as e:
            sys.exit(f"part {i} failed: HTTP {e.code} {e.read()[:500]!r}")
        if not reply.get("ok"):
            sys.exit(f"part {i} failed: {reply}")
        total += reply["statements"]
        print(f"part {i}: {reply['statements']} statements, database {reply['databaseBytes']} bytes")
    print(f"imported {total} statements")


def counts(base):
    # Per-table row counts from the object (/_dbcounts): bounded, so it works at
    # a size where a full export does not (issue #165). Printed like
    # dbmove-file.py counts, so count-check.py can compare the two.
    url = base.rstrip("/") + "/_dbcounts"
    with call("GET", url) as r:
        data = json.load(r)
    print(json.dumps({"rows": data.get("rows", {}), "databaseBytes": data.get("databaseBytes")}))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "counts" and len(sys.argv) == 3:
        counts(sys.argv[2])
    elif cmd in ("export", "import") and len(sys.argv) >= 4:
        if cmd == "export":
            export(sys.argv[2], sys.argv[3], "--from-d1" in sys.argv[4:])
        else:
            load(sys.argv[2], sys.argv[3], "--replace" in sys.argv[4:])
    else:
        sys.exit(__doc__)
