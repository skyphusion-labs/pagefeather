#!/usr/bin/env python3
"""Offline checks of the volume-robustness fixes in runtime/dbmove.py
(issue: import at volume). No network.

  python3 deploy/import/tests/dbmove-volume-test.py

Checks:
  1. last_nonempty_line streams the last non-empty line (so load() does not read
     a multi-10MB dump into memory), and returns None for an empty file.
  2. the completeness check reads that last line as the end line.
  3. parts() splits a dump into parts no larger than PART_BYTES.
  4. an oversized single row aborts with a message that NAMES the row's table,
     not only the byte count (describe_oversized).
Exit 0 only when all pass.
"""
import importlib.util, json, os, sys, tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
DBMOVE = os.path.join(ROOT, "runtime", "dbmove.py")
spec = importlib.util.spec_from_file_location("dbmove", DBMOVE)
dbmove = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dbmove)

fails = 0
def ok(label, cond):
    global fails
    print(("PASS " if cond else "FAIL ") + label)
    if not cond: fails += 1

W = tempfile.mkdtemp()

# 1. last_nonempty_line
p = os.path.join(W, "trail.jsonl")
open(p, "wb").write(b'{"sql":"CREATE"}\n{"end":true,"rows":3}\n\n\n')
ok("last_nonempty_line skips trailing blanks", dbmove.last_nonempty_line(p) == b'{"end":true,"rows":3}\n')
empty = os.path.join(W, "empty.jsonl"); open(empty, "wb").write(b"")
ok("last_nonempty_line returns None for an empty file", dbmove.last_nonempty_line(empty) is None)

# 2. completeness check (the logic load() uses)
last = dbmove.last_nonempty_line(p)
ok("completeness: the end line is detected", bool(last) and json.loads(last).get("end") is True)
noend = os.path.join(W, "noend.jsonl"); open(noend, "wb").write(b'{"sql":"INSERT"}\n')
lastn = dbmove.last_nonempty_line(noend)
ok("completeness: no end line is detected as incomplete", not (lastn and json.loads(lastn).get("end")))

# 3 and 4. parts() with a small PART_BYTES so we need no huge files.
dbmove.PART_BYTES = 100
good = os.path.join(W, "good.jsonl")
rows = [b'{"sql":"INSERT INTO \\"wp_posts\\" (a) VALUES (?)","params":[%d]}\n' % i for i in range(20)]
open(good, "wb").write(b"".join(rows))
got = list(dbmove.parts(good))
ok("parts: every part is within PART_BYTES", all(len(x) <= dbmove.PART_BYTES for x in got))
ok("parts: every byte is carried (reassembly matches)", b"".join(got) == b"".join(rows))
ok("parts: more than one part for 20 small rows at 100 bytes", len(got) > 1)

big = os.path.join(W, "big.jsonl")
line = b'{"sql":"INSERT INTO \\"wp_bigtable\\" (blob) VALUES (?)","params":["%s"]}\n' % (b"x" * 300)
open(big, "wb").write(line)
try:
    list(dbmove.parts(big))
    ok("parts: an oversized row aborts", False)
except SystemExit as e:
    msg = str(e)
    ok("parts: an oversized row aborts with the byte count", "bytes" in msg and "part limit" in msg)
    ok("parts: the abort names the row's table (wp_bigtable)", "wp_bigtable" in msg)

# 5. pagefeather#5135: an old export has its UNIQUE indexes after the rows. parts() sends them before the rows;
# the file is not changed. SQLite with foreign keys on, one transaction a part.
import sqlite3

records = [{"sql": "CREATE TABLE wp_par (id INTEGER PRIMARY KEY, code TEXT NOT NULL)"},
           {"sql": "CREATE TABLE wp_chi (id INTEGER PRIMARY KEY, code TEXT NOT NULL REFERENCES wp_par (code))"}]
records += [{"sql": 'INSERT INTO "wp_par" ("id","code") VALUES (?,?)', "params": [i, "c%d" % i]} for i in range(5)]
records += [{"sql": 'INSERT INTO "wp_chi" ("id","code") VALUES (?,?)', "params": [i, "c%d" % i]} for i in range(5)]
records += [{"sql": "CREATE INDEX wp_chi__code ON wp_chi (code)"}, {"sql": "CREATE TRIGGER wp_chi__t AFTER INSERT ON wp_chi BEGIN SELECT 1; END"},
            {"sql": "CREATE UNIQUE INDEX wp_par__code ON wp_par (code)"}, {"end": True, "rows": 10}]
old = "".join(json.dumps(r) + "\n" for r in records).encode()
fk = os.path.join(W, "fk.jsonl"); open(fk, "wb").write(old)
for size in (1 << 20, 250):
    dbmove.PART_BYTES = size
    sent = list(dbmove.parts(fk))
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.execute("PRAGMA foreign_keys=ON")
    error = ""
    try:
        for part in sent:
            db.execute("BEGIN")
            for l in part.splitlines():
                r = json.loads(l)
                if "sql" in r:
                    db.execute(r["sql"], r.get("params", []))
            db.execute("COMMIT")
        good = (db.execute("SELECT COUNT(*) FROM wp_chi").fetchone() == (5,)
                and db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").fetchone() == (2,)
                and not db.execute("PRAGMA foreign_key_check").fetchall())
    except sqlite3.Error as e:
        good, error = False, str(e)
    ok("#5135 an old export loads with the UNIQUE index before the rows, %d part(s) %s" % (len(sent), error), good)
    made = [json.loads(l).get("sql", "") for part in sent for l in part.splitlines()]
    last = max(i for i, s in enumerate(made) if s.startswith("INSERT"))
    ok("#5135 the plain index and the trigger stay after the rows",
       all(next(i for i, s in enumerate(made) if s.startswith(k)) > last for k in ("CREATE INDEX", "CREATE TRIGGER")))
ok("#5135 the file is not changed", open(fk, "rb").read() == old)
open(fk, "wb").write(old + b'{"sql":"CREATE UNIQUE INDEX late ON wp_par (id)"}\n')
try:
    next(dbmove.parts(fk))
    ok("#5135 a line after the end record is refused before the first part", False)
except SystemExit as e:
    ok("#5135 a line after the end record is refused before the first part", "after the end line" in str(e))

# 6. #5135: parts() neither drops nor repeats a line. With no CREATE TABLE line there is no place for the index,
# so the file is sent as it is.
dbmove.PART_BYTES = 1 << 20
table = b'{"sql":"CREATE TABLE t (a)"}\n'
row = b'{"sql":"INSERT INTO t VALUES (?)","params":[1]}\n'
index = b'{"sql":"CREATE UNIQUE INDEX u ON t (a)"}\n'
end = b'{"end":true,"rows":1}\n'
for label, lines, same_order in (("no table line", [row, index, end], True),
                                 ("old order", [table, row, index, end], False),
                                 ("new order", [table, index, row, end], True),
                                 ("blank lines, no last newline", [table, b"\n", row, b"\n", index, end.rstrip(b"\n")], False)):
    p = os.path.join(W, "lines.jsonl"); open(p, "wb").write(b"".join(lines))
    out = b"".join(dbmove.parts(p)).splitlines(keepends=True)
    ok("#5135 %s: the lines sent are the lines of the file (%d in, %d out)" % (label, len(lines), len(out)),
       sorted(out) == sorted(lines) and (out == lines) == same_order)

# 7. pagefeather#5084: load() warns before part 0 about a backup that may hold rounded integers.
import contextlib, io
def warned(value, mark):
    p = os.path.join(W, "big.jsonl")
    end = dict({"end": True, "rows": 1}, **({"ints": "exact"} if mark else {}))
    open(p, "w").write("".join(json.dumps(r) + "\n" for r in [{"sql": "CREATE TABLE t (a)"},
                       {"sql": 'INSERT INTO "t" ("a") VALUES (?)', "params": [value]}, end]))
    err, seen = io.StringIO(), []
    class Reply(io.BytesIO):
        def __enter__(self): return self
    def call(method, url, body):
        seen.append(err.getvalue())
        return Reply(b'{"ok":true,"statements":1,"databaseBytes":1}')
    dbmove.call = call
    with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
        dbmove.load("http://x", p, False)
    return seen[0]
ok("#5084 an old export with a large integer warns before part 0 and names the table", 'table "t"' in warned(9223372036854776000, False))
ok("#5084 an old export without one says nothing", warned(9007199254740991, False) == "")
ok("#5084 2^53 and a large negative integer warn", 'table "t"' in warned(9007199254740992, False) and 'table "t"' in warned(-9007199254740992, False))
ok("#5084 a new export with an exact large integer says nothing", warned(9223372036854775807, True) == "")

print("%d failing check(s)" % fails)
sys.exit(fails)
