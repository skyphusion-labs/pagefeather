#!/usr/bin/env python3
r"""Read a b-dosql site's rows over /_mysqlexport and write a mysqldump file (skyphusion-labs/pagefeather#1750).

  dosql-to-mysqldump.py --url URL --ddl NATIVE.sql --out DUMP.sql
      [--prefix wp_] [--tables a,b] [--exclude a,b] [--page 2000] [--token-file F]

The dump is read by deploy/import.sh (A_LOAD_VIA=mysql) through mysql-prepare.py: a
DROP TABLE IF EXISTS, the target's NATIVE CREATE TABLE, and INSERT INTO ... VALUES, per table.
Rows only come from the source (#479 M1: the driver's DDL differs from native, so the target's
own DDL is the input). --ddl is the output of `mysqldump --no-data --skip-comments` of the
TARGET (any number of tables; CREATE TABLE statements are the ones used).

Tables moved: every source table under --prefix (default wp_), minus the exclusions (default
<prefix>skyph_cache_versions: the load makes that one fresh, #1659), or exactly --tables. The
driver tables (_wp_sqlite_*) and anything outside the prefix never move. A source table that is
selected but has no native CREATE TABLE is an error naming it (the target lacks it). A native
table the source does not have is dropped and made empty, as a full replace.

COMPLETENESS RULE. Every selected table must satisfy all of: COUNT before the copy = rows paged
= COUNT after the copy, and MAX(rowid) before = last rowid paged = MAX(rowid) after. Reads on
b-dosql can miss rows (#519) and a write during the copy changes the count. Any shortfall exits
non-zero naming the table, and NO dump is left behind.

The spike token is read from --token-file or the SPIKE_TOKEN environment variable, never argv,
and is never printed. Work files are in a mode 700 directory made with umask 077, removed on exit,
INT and TERM. The output file is mode 600 (it holds password hashes and e-mail addresses).

Values: NULL; integers; floats (repr); text as '...' with mysqldump's escapes (\\ \' \0 \n \r
\Z); a blob ({"$b": base64}) as 0x<hex>, an empty blob as ''. Output is UTF-8 (utf8mb4).
"""
import argparse
import base64
import json
import os
import re
import shutil
import signal
import sqlite3
import sys
import tempfile
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request

DRIVER = re.compile(r"^(_wp_sqlite_|sqlite_|_cf_|_wp_undo)")
IDENT = re.compile(r"^[A-Za-z0-9_]{1,64}$")
ESC = {"\\": "\\\\", "'": "\\'", "\0": "\\0", "\n": "\\n", "\r": "\\r", "\x1a": "\\Z"}
ESC_RE = re.compile(r"[\\'\0\n\r\x1a]")


def fail(msg):
    sys.exit("dosql-to-mysqldump: " + msg)


def text_literal(s):
    return "'" + ESC_RE.sub(lambda m: ESC[m.group(0)], s) + "'"


NUMBER = re.compile(r"^[-+]?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?$")  # the pattern mysql-prepare.py reads unquoted
SAFE_INT = 2**53 - 1  # /_mysqlexport sends JSON: a larger integer was already rounded (ernst M4)


def literal(v):
    """The literal for ONE value, chosen by its JSON type and never by its content (ernst M1).
    str -> always quoted; number -> must match the pattern mysql-prepare.py reads; {"$b": b64} (that
    one key) -> 0x hex; null -> NULL; any other shape stops the run."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        fail("a boolean in a row (SQLite has none)")
    if isinstance(v, int):
        if abs(v) > SAFE_INT:
            fail("an integer beyond 2^53: the export already rounded it")
        out = str(v)
    elif isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            fail("a float that is not finite")
        out = repr(v)
    elif isinstance(v, str):
        return text_literal(v)
    elif isinstance(v, dict) and list(v) == ["$b"] and isinstance(v["$b"], str):
        raw = base64.b64decode(v["$b"], validate=True)
        return "0x" + raw.hex().upper() if raw else "''"
    else:
        fail("a value of an unknown shape: " + type(v).__name__)
    if not NUMBER.match(out):
        fail("a number that mysql-prepare.py would not read as one: " + out)
    return out


def split_statements(text):
    """Statements of a dump, quote aware. Comments and conditional comments are skipped."""
    out = []
    buf = []
    q = None
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if q:
            buf.append(c)
            if c == "\\" and q != "`":
                buf.append(text[i + 1:i + 2])
                i += 2
                continue
            if c == q:
                if text[i + 1:i + 2] == q:
                    buf.append(q)
                    i += 2
                    continue
                q = None
        elif c in ("'", '"', "`"):
            q = c
            buf.append(c)
        elif c == "-" and text.startswith("-- ", i) and not "".join(buf).strip():
            j = text.find("\n", i)
            i = n if j < 0 else j + 1
            continue
        elif c == "/" and text.startswith("/*", i) and not "".join(buf).strip():
            j = text.find("*/", i)
            i = n if j < 0 else j + 2
            continue
        elif c == ";":
            st = "".join(buf).strip()
            if st:
                out.append(st)
            buf = []
        else:
            buf.append(c)
        i += 1
    if "".join(buf).strip():
        fail("the DDL file ends inside a statement")
    return out


def native_ddl(path):
    """{table: (create statement text, [column names])} from a mysqldump --no-data file."""
    with open(path, encoding="utf-8") as f:
        sts = split_statements(f.read())
    out = {}
    for st in sts:
        m = re.match(r"CREATE TABLE `([^`]+)`", st)
        if not m:
            continue
        cols = [x.group(1) for x in re.finditer(r"^\s+`([^`]+)` ", st, re.M)]
        if not IDENT.match(m.group(1)) or not all(IDENT.match(c) for c in cols):
            fail("a table or column name in the native DDL that is not [A-Za-z0-9_]{1,64}: " + m.group(1)[:40])
        if not cols:
            fail("no columns found in the CREATE TABLE of " + m.group(1))
        out[m.group(1)] = (st, cols)
    if not out:
        fail("no CREATE TABLE in " + path)
    return out


class Source:
    def __init__(self, base, token):
        u = urllib.parse.urlsplit(base)
        if u.scheme not in ("http", "https") or not u.hostname:
            fail("--url must be https://host")
        if u.scheme != "https" and not (u.scheme == "http" and u.hostname in ("127.0.0.1", "::1") and os.environ.get("DOSQL_TEST_LOOPBACK_HTTP") == "1"):
            fail("--url must be https:// (the token and the rows must not cross the network in the clear)")
        if "@" in u.netloc or u.username is not None or u.password is not None:
            fail("--url must not carry a user name or password")
        try:
            port = u.port
        except ValueError:
            fail("--url has a bad port")
        host = f"[{u.hostname}]" if ":" in u.hostname else u.hostname
        self.base = f"{u.scheme}://{host}" + (f":{port}" if port else "")
        self.token = token
        # http exists only as the loopback test seam: no proxy may carry it anywhere else.
        self.opener = urllib.request.build_opener(NoRedirect, *([urllib.request.ProxyHandler({})] if u.scheme == "http" else []))

    def get(self, params):
        req = urllib.request.Request(self.base + "/_mysqlexport?" + urllib.parse.urlencode(params), headers={"x-spike-token": self.token, "user-agent": "dosql-to-mysqldump"})
        try:
            with self.opener.open(req, timeout=120) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            why = 'a site built before #535 has no such route' if e.code == 404 else 'check the token and the URL'
            if e.code == 400:  # the export names what it cannot send (#5166)
                try:
                    why = ascii(str(json.load(e)["error"]))[1:-1][:400] + ". Nothing was written."
                except (ValueError, KeyError, TypeError):
                    pass
            fail(f"the source answered HTTP {e.code} for /_mysqlexport ({why})")
        except (urllib.error.URLError, OSError, ValueError) as e:
            fail("could not read /_mysqlexport: " + type(e).__name__)


class BadText:
    """A TEXT value of a snapshot with bytes that are not UTF-8 (#5166)."""


def snapshot_text(raw):
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return BadText()


class LocalSource:
    """Expose the same page and count contract from a private SQLite snapshot."""

    def __init__(self, path):
        uri = Path(path).resolve(strict=True).as_uri() + "?mode=ro"
        self.db = sqlite3.connect(uri, uri=True)
        self.db.execute("PRAGMA trusted_schema=OFF")
        self.db.text_factory = snapshot_text
        self.db.execute("BEGIN")
        self.scan = None
        self.names = [name for (name,) in self.db.execute(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'"
        )]

    @staticmethod
    def quote(name):
        return '"' + name.replace('"', '""') + '"'

    def get(self, params):
        if "stats" in params:
            tables = {}
            for name in self.names:
                count = self.db.execute(f"SELECT COUNT(*) FROM {self.quote(name)}").fetchone()[0]
                tables[name] = {"rows": count, "maxRowid": count}
            return {"tables": tables}
        table = params["table"]
        if table not in self.names:
            fail("no such table in the SQLite snapshot")
        offset, limit = int(params["after"]), int(params["limit"])
        if offset == 0:
            # Keep the SQLite cursor in one read transaction rather than rescan earlier pages.
            self.scan = (table, 0, self.db.execute(f"SELECT * FROM {self.quote(table)}"))
        if self.scan is None or self.scan[:2] != (table, offset):
            fail("the SQLite export requested a page out of order")
        cur = self.scan[2]
        fetched = cur.fetchmany(limit)
        for number, row in enumerate(fetched, offset + 1):
            for column, value in zip(cur.description, row):
                if isinstance(value, BadText):
                    fail(ascii(f"table {table}, column {column[0]}, row {number}")[1:-1] + ": a TEXT value is not valid UTF-8, "
                         "and a MySQL utf8mb4 column cannot hold it; repair or remove the value and run the export again. "
                         "Nothing was written.")
        rows = [[{"$b": base64.b64encode(value).decode("ascii")} if isinstance(value, bytes) else value
                 for value in row] for row in fetched]
        self.scan = (table, offset + len(rows), cur)
        return {"columns": [col[0] for col in cur.description], "rows": rows, "n": len(rows),
                "last": offset + len(rows), "done": len(rows) < limit}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def selected(stats, prefix, only, exclude):
    """(tables to move, {table: why not}). Names come from the source ONLY to be matched: a name that
    is not [A-Za-z0-9_]{1,64} is never sent back to the source nor written (ernst M3)."""
    names = sorted(stats["tables"])
    skipped = {}
    if only is not None:
        missing = [t for t in only if t not in stats["tables"]]
        if missing:
            fail("--tables names a table the source does not have: " + ", ".join(missing))
        return sorted(only), skipped
    out = []
    for t in names:
        if not IDENT.match(t):
            skipped[ascii(t)[:80]] = "name is not [A-Za-z0-9_]{1,64}"
        elif DRIVER.match(t):
            skipped[t] = "driver table"
        elif not t.startswith(prefix):
            skipped[t] = "outside the prefix"
        elif t in exclude:
            skipped[t] = "excluded"
        else:
            out.append(t)
    return out, skipped


def run(a, token, work):
    ddl = native_ddl(a.ddl)
    # The native table definitions may come from a destination with another
    # prefix. Keep the intermediate dump under the source prefix so the
    # importer also renames role and usermeta keys in the rows.
    if a.prefix + "options" not in ddl:
        candidates = [name[:-len("options")] for name in ddl if name.endswith("options")
                      and name[:-len("options")] + "posts" in ddl
                      and name[:-len("options")] + "usermeta" in ddl]
        if len(candidates) == 1 and candidates[0]:
            native_prefix = candidates[0]
            normalized = {}
            for name, (create, cols) in ddl.items():
                if not name.startswith(native_prefix):
                    continue
                mapped = a.prefix + name[len(native_prefix):]
                if not IDENT.fullmatch(mapped):
                    fail("the normalized native table name is too long")
                normalized[mapped] = (create.replace(f"CREATE TABLE `{name}`", f"CREATE TABLE `{mapped}`", 1), cols)
            ddl = normalized
    src = LocalSource(a.sqlite) if a.sqlite else Source(a.url, token)
    try:
        return dump(a, work, ddl, src)
    finally:
        if a.sqlite:
            src.db.close()


def dump(a, work, ddl, src):
    exclude = set(filter(None, (a.exclude if a.exclude is not None else a.prefix + "skyph_cache_versions").split(",")))
    only = [t for t in a.tables.split(",") if t] if a.tables else None
    for t in (only or []) + sorted(exclude):
        if not IDENT.match(t):
            fail("a table name that is not an identifier: " + t[:40])
    before = src.get({"stats": "1"})
    tabs, skipped = selected(before, a.prefix, only, exclude)
    if not tabs:
        fail(f"no table under the prefix {a.prefix} in the source")
    for t in tabs:
        if t not in ddl:
            fail(f"{t}: the source has it but the target's native DDL does not (the target lacks that table: a plugin?). Exclude it with --exclude to leave it behind.")
    native = [t for t in ddl if t.startswith(a.prefix) and t not in exclude and (only is None or t in only)]
    part = os.path.join(work, "dump.sql")
    counts = {}
    with open(part, "w", encoding="utf-8", newline="\n") as f:
        f.write("-- b-dosql export for deploy/import (skyphusion-labs/pagefeather#1750)\n")
        for t in native:
            create, cols = ddl[t]
            f.write(f"DROP TABLE IF EXISTS `{t}`;\n{create};\n")
            if t not in tabs:
                counts[t] = 0
                continue
            n, last = 0, 0
            after = 0
            while True:
                pg = src.get({"table": t, "after": str(after), "limit": str(a.page)})
                if sorted(pg.get("columns", [])) != sorted(cols):
                    fail(f"{t}: the source columns {sorted(pg.get('columns', []))} are not the target's native columns {sorted(cols)}")
                if pg["n"] != len(pg["rows"]):
                    fail(f"{t}: a page says {pg['n']} rows and holds {len(pg['rows'])}")
                order = [pg["columns"].index(c) for c in cols]
                rows = []
                for row in pg["rows"]:
                    if len(row) != len(cols):
                        fail(f"{t}: a row has {len(row)} values, the table {len(cols)} columns")
                    rows.append("(" + ",".join(literal(row[i]) for i in order) + ")")
                if rows:
                    f.write(f"INSERT INTO `{t}` VALUES " + ",".join(rows) + ";\n")
                n += len(rows)
                if rows and pg["last"] <= after:
                    fail(f"{t}: a page did not advance")
                after = pg["last"] if rows else after
                last = after
                if pg["done"]:
                    break
            counts[t] = n
            w = before["tables"][t]
            if n != w["rows"] or last != w["maxRowid"]:
                fail(f"{t}: INCOMPLETE export: {n} rows paged, last rowid {last}; the source counted {w['rows']} rows, max rowid {w['maxRowid']} before the copy (reads can miss rows, #519, or a write landed). Nothing was written.")
    after_stats = src.get({"stats": "1"})
    for t in tabs:
        b, c = before["tables"][t], after_stats["tables"].get(t)
        if c is None or c != b:
            fail(f"{t}: the source changed during the copy: before {b}, after {c}. Nothing was written.")
        if counts[t] != c["rows"]:
            fail(f"{t}: INCOMPLETE export: {counts[t]} rows paged, the source counts {c['rows']} after the copy. Nothing was written.")
    for t in sorted(set(after_stats["tables"]) - set(before["tables"])):
        if t in selected(after_stats, a.prefix, only, exclude)[0]:
            fail(f"{t}: a table appeared in the source during the copy. Nothing was written.")
    return part, counts, skipped


def main():
    ap = argparse.ArgumentParser(description="b-dosql /_mysqlexport to a mysqldump file")
    source = ap.add_mutually_exclusive_group(required=True)
    source.add_argument("--url")
    source.add_argument("--sqlite")
    ap.add_argument("--ddl", required=True, help="mysqldump --no-data of the TARGET (native CREATE TABLEs)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--prefix", default="wp_")
    ap.add_argument("--tables", help="exactly these tables (comma list)")
    ap.add_argument("--exclude", help="comma list; default <prefix>skyph_cache_versions")
    ap.add_argument("--page", type=int, default=2000)
    ap.add_argument("--token-file", help="file holding the spike token (else SPIKE_TOKEN in the environment)")
    a = ap.parse_args()
    if not re.match(r"^[A-Za-z0-9_]{1,40}$", a.prefix):
        fail("--prefix must be 1 to 40 of A-Z a-z 0-9 _")
    if not 1 <= a.page <= 2000:
        fail("--page must be 1 to 2000")
    if a.sqlite:
        token = ""
    elif a.token_file:
        st = os.stat(a.token_file)
        if not os.path.isfile(a.token_file) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            fail("--token-file must be a regular file owned by you with mode 600")
        with open(a.token_file) as f:
            token = f.read().strip()
    else:
        token = os.environ.get("SPIKE_TOKEN", "")
    if a.url and not token:
        fail("no spike token: --token-file FILE or SPIKE_TOKEN in the environment")
    os.umask(0o077)
    outdir = os.path.dirname(os.path.abspath(a.out))
    if not os.path.isdir(outdir):
        fail("no directory for --out: " + outdir)
    work = tempfile.mkdtemp(prefix="dosql-export.")  # under $TMPDIR, mode 700 (umask 077), never beside the output

    def bye(sig, _frame):
        shutil.rmtree(work, ignore_errors=True)
        sys.exit(128 + sig)

    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, bye)
    try:
        part, counts, skipped = run(a, token, work)
        # The dump is written into the work directory, then copied to --out through a new mode 600 file.
        # A NEW file with a random name (O_EXCL, mode 600): a file or hard link that is already there is never reused.
        fd, tmp = tempfile.mkstemp(prefix=os.path.basename(a.out) + ".", suffix=".part", dir=outdir)
        try:
            with open(part, "rb") as src, os.fdopen(fd, "wb") as dst:
                shutil.copyfileobj(src, dst)
            os.replace(tmp, a.out)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print(json.dumps({"out": a.out, "tables": len(counts), "rows": sum(counts.values()), "per_table": counts, "not_moved": skipped}, indent=1, sort_keys=True))
    print("completeness: every table's rows paged = count before = count after, and the last rowid reached MAX(rowid)", file=sys.stderr)


if __name__ == "__main__":
    main()
