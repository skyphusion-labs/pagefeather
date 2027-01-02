#!/usr/bin/env python3
"""Make and read the dump files of runtime/dbmove.py.

  dbmove-file.py from-sqlite <in.sqlite> <out.jsonl>   SQLite file to a dump
  dbmove-file.py counts <dump.jsonl>                     rows of each table

The format is the format of dumpTo in runtime/index.js: one JSON
object on each line. First {"sql": "CREATE TABLE ..."} for each table, then
the UNIQUE indexes, then {"sql": "INSERT ...", "params": [...]} for each row,
then the other indexes, triggers and views, then {"end": true,
"rows": <total>}. A blob is
{"$b": "<base64>"}. As in dumpTo, an integer, an infinite REAL (9e999 or -9e999)
and a whole-number REAL are SQL terms in VALUES. Any other REAL, and a REAL above
1e30, is a parameter. The end line has ints "exact". Objects named sqlite_* and
_cf_*, the tables of the request frame and the table of `wrangler dev` are not
in a dump.

from-sqlite stops with an error, and writes no file, when a TEXT value is not
UTF-8, or when one line is over the part limit of dbmove.py (the import cannot
send it). counts prints JSON: the rows of
each table, and the total of the end line.
"""
import base64
import json
import os
import re
import sqlite3
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "lib"))
import engine_tables  # noqa: E402  (#4984)
sys.path.append(os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..", "runtime"))
from dbmove import PART_BYTES  # noqa: E402  (#5148)
OBJECTS = (
    "SELECT type, name, sql, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' "
    "AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND sql IS NOT NULL ORDER BY rowid"
)


class Text(bytes):
    """A TEXT value, kept as bytes so a value that is not UTF-8 is found."""


def quote_id(name):
    return '"' + name.replace('"', '""') + '"'


def value(v, where):
    """(the SQL term, the parameters it takes) for one value of a row."""
    if isinstance(v, Text):
        try:
            return "?", [bytes(v).decode("utf-8")]
        except UnicodeDecodeError:
            sys.exit(f"{where}: a TEXT value is not UTF-8")
    if isinstance(v, bytes):
        return "?", [{"$b": base64.b64encode(v).decode("ascii")}]
    if isinstance(v, int):
        return str(v), []
    if isinstance(v, float):
        if v in (float("inf"), float("-inf")):
            return ("9e999" if v > 0 else "-9e999"), []
        # An older SQLite reads some decimal literals one last place off: only a whole REAL is a literal (see dumpTo).
        if not v.is_integer() or abs(v) > 1e30:
            return "?", [v]
        if abs(v) <= 2**53:
            return repr(v), []
        m, power = int(v), 0
        while abs(m) > 2**53 - 1:
            m, power = m // 2, power + 1
        factors = [f"{m}.0"] + [f"{2 ** min(p, 52)}.0" for p in range(power, 0, -52)]
        return f"({'*'.join(factors)})", []
    return "?", [v]


def from_sqlite(src, out):
    if os.path.exists(out):
        sys.exit(f"{out} exists; remove it first")
    con = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
    con.text_factory = Text
    objects = [tuple(bytes(x).decode() for x in o) for o in con.execute(OBJECTS)]
    objects = [o[:3] for o in objects
               if not engine_tables.skipped(o[3]) and o[3].lower() not in engine_tables.PLATFORM_TABLES
               and not (o[0] == "trigger" and engine_tables.replica_watch(o[1]))]
    tables = [o for o in objects if o[0] == "table"]
    # A foreign key can point at a UNIQUE index: that index goes before the first child row (pagefeather#5135).
    early = [o for o in objects if o[0] == "index" and re.match(r"CREATE\s+UNIQUE\s+INDEX\b", o[2], re.I)]
    tmp = out + ".part"
    total = 0
    with open(tmp, "w", encoding="utf-8") as f:
        def line(o, where="the end line"):
            text = json.dumps(o, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
            # One character is at most 4 bytes: a short line needs no second encoding.
            if len(text) * 4 > PART_BYTES and (size := len(text.encode("utf-8"))) > PART_BYTES:
                os.unlink(tmp)
                sys.exit(f"{where}: the line is {size} bytes, over the {PART_BYTES}-byte part limit of the import")
            f.write(text)

        for kind, name, sql in tables + early:
            line({"sql": sql}, f"{kind} {name}")
        for _, name, _ in tables:
            # A generated column takes no value: SQLite refuses it in an INSERT (pagefeather#5147).
            info = con.execute(f"PRAGMA table_xinfo({quote_id(name)})").fetchall()
            stored = [quote_id(bytes(c[1]).decode()) for c in info if not c[6]]
            cur = con.execute(f"SELECT {'*' if len(stored) == len(info) else ', '.join(stored)} FROM {quote_id(name)}")
            cols = [d[0] for d in cur.description]
            insert = f"INSERT INTO {quote_id(name)} ({', '.join(map(quote_id, cols))}) VALUES "
            for i, row in enumerate(cur):
                terms = [value(v, f"{name} row {i + 1}") for v in row]
                line({"sql": insert + f"({', '.join(t for t, _ in terms)})", "params": [p for _, ps in terms for p in ps]},
                     f"table {name} row {i + 1}")
                total += 1
        for kind, name, sql in (o for o in objects if o[0] != "table" and o not in early):
            line({"sql": sql}, f"{kind} {name}")
        line({"end": True, "rows": total, "ints": "exact"})
    os.replace(tmp, out)
    print(json.dumps({"tables": len(tables), "rows": total, "file": out}))


def counts(path):
    rows = {}
    end = None
    prefix = "INSERT INTO "
    with open(path, encoding="utf-8") as f:
        for raw in f:
            if not raw.strip():
                continue
            o = json.loads(raw)
            if o.get("error"):
                sys.exit(f"the dump has an error line: {o['error']}")
            if o.get("end"):
                end = o.get("rows")
                continue
            sql = o.get("sql", "")
            if sql.startswith(prefix):
                name = sql[len(prefix):].split(" (", 1)[0]
                if name.startswith('"') and name.endswith('"'):
                    name = name[1:-1].replace('""', '"')
                rows[name] = rows.get(name, 0) + 1
    if end is None:
        sys.exit("the dump has no end line")
    print(json.dumps({"rows": dict(sorted(rows.items())), "end": end}, indent=1))


def main(argv):
    if len(argv) == 4 and argv[1] == "from-sqlite":
        from_sqlite(argv[2], argv[3])
    elif len(argv) == 3 and argv[1] == "counts":
        counts(argv[2])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
