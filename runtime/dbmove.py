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


def last_nonempty_line(path):
    # The last non-empty line, read by streaming (O(1) memory): the dump can be
    # tens of MB at volume, and reading the whole file just to check its end
    # line would load it all into memory on the client.
    last = None
    with open(path, "rb") as f:
        for line in f:
            if line.strip():
                last = line
    return last


def describe_oversized(line):
    # A single row larger than PART_BYTES cannot be sent (the Worker refuses a
    # body over 2 MB). Name the row's table so the operator knows what to trim,
    # instead of only the byte count.
    try:
        sql = json.loads(line).get("sql", "")
    except Exception:
        sql = ""
    where = (sql[:80] + ("..." if len(sql) > 80 else "")) if sql else "(could not parse the line)"
    return (f"a single row is {len(line)} bytes, over the {PART_BYTES}-byte part limit "
            f"(the Worker refuses a body over 2 MB): {where}\n"
            f"Trim this row at the source or import it by hand.")


INSERT_TABLE = re.compile(r'^INSERT INTO\s+("(?:[^"]|"")+"|`[^`]+`|[A-Za-z0-9_]+)')


def rounded_tables(path):
    """The tables of an export made before pagefeather#5084 whose rows hold a whole number beyond 2^53 - 1:
    JavaScript may have rounded it, and the file cannot say. A new export is marked ints "exact"."""
    found = set()
    if json.loads(last_nonempty_line(path)).get("ints") == "exact":
        return []
    with open(path, "rb") as f:
        for line in f:
            try:
                record = json.loads(line)
                m = INSERT_TABLE.match(str(record.get("sql") or ""))
                params = record.get("params")
            except (ValueError, AttributeError):
                continue  # a blank line, or one the site refuses
            if m and isinstance(params, list) and any(type(v) is int and abs(v) > 2 ** 53 - 1 for v in params):
                t = m.group(1)
                found.add(t[1:-1].replace('""', '"') if t[0] in '"`' else t)
    return sorted(found)


def late_unique(path):
    """(line number of the last CREATE TABLE, {line number: line} of the UNIQUE indexes after the rows).

    An export made before pagefeather#5135 has every index after the rows, and a child row whose foreign key
    points at a UNIQUE index is then refused. The whole file is read before the first part is sent, so a
    line after the end record stops the load with nothing written. Only the index lines are held.
    """
    first_row, last_table, late, ended = None, -1, {}, False
    with open(path, "rb") as f:
        for i, line in enumerate(f):
            if not line.strip():
                continue
            if ended:
                sys.exit(f"line {i + 1} comes after the end line: nothing was sent")
            try:
                record = json.loads(line)
                ended = bool(record.get("end"))
                sql = str(record.get("sql") or "")
            except (ValueError, AttributeError):
                continue  # the site refuses the line
            if re.match(r"CREATE\s+TABLE\b", sql, re.I):
                last_table = i
            elif first_row is None and re.match(r"INSERT\s+INTO\b", sql, re.I):
                first_row = i
            elif first_row is not None and re.match(r"CREATE\s+UNIQUE\s+INDEX\b", sql, re.I):
                late[i] = line if line.endswith(b"\n") else line + b"\n"
    if not late or last_table < 0 or last_table >= first_row:
        return -1, {}  # nothing to move, no table to put it after, or not the order of an export: send it as it is
    return last_table, late


def ordered_lines(path):
    """The lines of the file, UNIQUE indexes before the rows. The file itself is not changed."""
    after, late = late_unique(path)
    with open(path, "rb") as f:
        for i, line in enumerate(f):
            if i not in late:
                yield line
            if i == after:
                yield from late.values()


def parts(path):
    part = []
    size = 0
    for line in ordered_lines(path):
        if len(line) > PART_BYTES:
            sys.exit(describe_oversized(line))
        if size + len(line) > PART_BYTES and part:
            yield b"".join(part)
            part, size = [], 0
        part.append(line)
        size += len(line)
    if part:
        yield b"".join(part)


def load(base, path, replace):
    last = last_nonempty_line(path)
    if not last or not json.loads(last).get("end"):
        sys.exit("the dump has no end line: it is incomplete")
    for t in rounded_tables(path):
        print(f"warning: table {json.dumps(t)}: this export is older than the exact integer format, and a whole "
              "number above 2^53 in it may be rounded. Check the table after the import.", file=sys.stderr)
    url = base.rstrip("/") + "/_dbimport"
    total = 0
    for i, body in enumerate(parts(path)):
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
