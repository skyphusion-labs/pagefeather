#!/usr/bin/env python3
"""Convert and load portable SQLite data using the destination's own transport."""
import argparse
import base64
from contextlib import closing
import gzip
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
from urllib import parse, request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engine_tables  # noqa: E402  (#4984, #3793)

WRANGLER = Path(__file__).resolve().parents[1] / "wr"
D1_STATEMENT_BYTES = 100_000
D1_COMPOUND_TERMS = 5
PLACES_NAMED = 20


def quoted(identifier):
    return '"' + identifier.replace('"', '""') + '"'


def readonly(path):
    connection = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    connection.execute("PRAGMA trusted_schema=OFF")
    return connection


def inventory(connection):
    rows = connection.execute(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid"
    )
    return [row for row in rows if not internal_object(row)]


def internal_object(row):
    return ((row[0] == "trigger" and engine_tables.replica_watch(row[1]))
            or any(internal(name) for name in row[1:3]))


def internal(name):
    name = name.lower()
    return (name.startswith(("sqlite_", "_cf_", "__miniflare_", "_pagefeather_", "_wp_undo"))
            or engine_tables.skipped(name))


def check(connection):
    if connection.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite integrity check failed")
    names = {item[1] for item in inventory(connection) if item[0] == "table"}
    if not {"wp_posts", "wp_options", "wp_usermeta", "_wp_sqlite_global_variables"} <= names:
        raise ValueError("expected a wp_ WordPress database made by the SQLite driver")
    if "wp_blogs" in names:
        raise ValueError("WordPress multisite is unsupported")


def authorize(action, first, second, _database, _trigger):
    if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH, sqlite3.SQLITE_CREATE_VTABLE,
                  sqlite3.SQLITE_DROP_VTABLE):
        return sqlite3.SQLITE_DENY
    if action == sqlite3.SQLITE_PRAGMA:
        name = first.lower()
        if name not in ("table_xinfo", "table_list") and (name, (second or "").lower()) not in {
            ("foreign_keys", "off"), ("defer_foreign_keys", "on"), ("defer_foreign_keys", "true"),
        }:
            return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def read_ndjson(source, connection):
    rows = 0
    done = False
    rounded = set()
    for line in source:
        item = json.loads(line)
        if done or item.get("error"):
            raise ValueError("invalid SQLite export stream")
        sql = item.get("sql")
        if item.get("end") is True and type(item.get("rows")) is int and item["rows"] == rows:
            done = True
        elif isinstance(sql, str):
            if not re.match(r"(?:CREATE (?:TABLE|(?:UNIQUE )?INDEX|TRIGGER|VIEW)|INSERT INTO)\s", sql, re.I):
                raise ValueError("unsupported statement in SQLite export")
            args = [base64.b64decode(value["$b"], validate=True) if isinstance(value, dict) else value
                    for value in item.get("params", ())]
            # pagefeather#5084: an export of an older Worker carries numbers as parameters, and JavaScript may have
            # rounded a large one. A new export has them in the statement, so it has no integer parameter.
            table = re.match(r'INSERT INTO\s+("(?:[^"]|"")+"|`[^`]+`|\w+)', sql)
            if table and table[1] not in rounded and any(type(a) is int and abs(a) > 2**53 - 1 for a in args):
                rounded.add(table[1])
                print(f"sqlite-transfer: warning: table {table[1]} holds a whole number beyond 2^53 - 1, and the export "
                      "is from an older Worker: it may be rounded. Update the site and export it again.", file=sys.stderr)
            try:
                connection.execute(sql, args)
            except OverflowError:
                # pagefeather#5155: an older Worker wrote a large number as a rounded integer parameter.
                raise ValueError(f"table {table[1] if table else '(unknown)'}: a whole number is too large for SQLite. "
                                 "The export is from an older Worker: update the site and export it again.") from None
            rows += sql.upper().startswith("INSERT INTO ")
        else:
            raise ValueError("invalid SQLite export row count or record")
    if not done:
        raise ValueError("SQLite export has no complete end record")


SQL_TOKENS = re.compile(r"""--[^\n]*|/\*.*?\*/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]""", re.S)


def normalize_nul(sql):
    """Wrangler can write NUL bytes inside quoted SQLite TEXT values."""
    if "\0" not in sql:
        return sql

    def literal(match):
        text = match.group()
        if text.startswith("'") and "\0" in text:
            payload = text[1:-1].replace("''", "'").encode("utf-8")
            return f"CAST(X'{payload.hex()}' AS TEXT)"
        return text

    sql = SQL_TOKENS.sub(literal, sql)
    if "\0" in sql:
        raise ValueError("unexpected NUL outside a SQLite text literal")
    return sql


def materialize(source, destination, format):
    # Only the new private connection can be modified by the incoming SQL.
    with tempfile.TemporaryDirectory(dir=destination.parent) as scratch:
        temporary = Path(scratch, "transfer.sqlite")
        with closing(sqlite3.connect(temporary)) as con, con:
            con.execute("PRAGMA trusted_schema=OFF")
            con.set_authorizer(authorize)
            opener = gzip.open if source.suffix == ".gz" else open
            with opener(source, "rt", encoding="utf-8") as stream:
                if format == "ndjson":
                    read_ndjson(stream, con)
                else:
                    # Split only at complete SQLite statements, including trigger bodies.
                    pieces = []
                    for line in stream:
                        for part in re.findall(r"[^;]+;?|;", line):
                            pieces.append(part)
                            if part.endswith(";") and sqlite3.complete_statement("".join(pieces).replace("\0", "x")):
                                con.execute(normalize_nul("".join(pieces)))
                                pieces.clear()
                    if any(part.strip() and not part.lstrip().startswith("--") for part in pieces):
                        raise ValueError("incomplete SQLite SQL export")
            con.set_authorizer(None)
            check(con)
            for (name,) in con.execute("SELECT name FROM sqlite_schema WHERE type='trigger'").fetchall():
                if engine_tables.replica_watch(name):
                    con.execute("DROP TRIGGER " + quoted(name))
            for (name,) in con.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall():
                if internal(name) and not name.startswith("sqlite_"):
                    con.execute("DROP TABLE " + quoted(name))
        temporary.chmod(0o600)
        os.link(temporary, destination)


def rows_per_table(con, tables):
    return {name: con.execute(f"SELECT COUNT(*) FROM {quoted(name)}").fetchone()[0] for name in tables}


def stored_rows(con, query):
    """The rows of `query`, with each TEXT as its bytes, so a value that is not UTF-8 can be read."""
    old = con.text_factory
    con.text_factory = bytes
    try:
        cursor = con.execute(query)
    finally:
        con.text_factory = old
    while True:
        con.text_factory = bytes
        try:
            row = cursor.fetchone()
        finally:
            con.text_factory = old
        if row is None:
            return
        yield row


def sql_term(v):
    """One result of the expressions of `statements` as an SQL term. A number is as Python writes it. A text is the
    literal that quote() made. If that is not UTF-8, its bytes go as a BLOB that SQL reads as TEXT (pagefeather#5156)."""
    if not isinstance(v, bytes):
        return repr(v)
    try:
        return v.decode("utf-8")
    except UnicodeDecodeError:
        if not (v.startswith(b"'") and v.endswith(b"'")):
            raise ValueError("a TEXT value of the SQLite file cannot be written as SQL") from None
        stored = v[1:-1].replace(b"''", b"'")
        return f"CAST(X'{stored.hex()}' AS TEXT)"


def stored_columns(con, table):
    """The columns that hold a value of their own: not a generated column."""
    return [col for col in con.execute(f"PRAGMA table_xinfo({quoted(table)})") if not col[6]]


def rowid_name(con, table, columns):
    """The name that reads the rowid of `table`, or None."""
    if con.execute("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?", (table,)).fetchone()[0]:
        return None
    used = {col[1].lower() for col in columns}
    return next((key for key in ("rowid", "_rowid_", "oid") if key not in used), None)


def stop_at_places(what, places, total):
    """Stops when a check found a bad place. `places` holds the first ones; `total` counts all of them."""
    if total:
        more = f"\nOnly the first {len(places)} are named." if total > len(places) else ""
        raise ValueError(f"{what}: {total}. Repair them, then run the command again.\n  " + "\n  ".join(places) + more)


def can_defer(con, names):
    """False when the file has a foreign key that SQLite cannot check, also in a table with no row. With a deferred
    check SQLite looks such a key up at each INSERT into the parent table and refuses the statement, so that load must
    not defer (pagefeather#5197)."""
    for name in names:
        try:
            con.execute(f"PRAGMA foreign_key_check({quoted(name)})").fetchone()
        except sqlite3.OperationalError as error:
            if "foreign key mismatch" not in str(error):
                raise
            return False
    return True


def check_parents(con, counts):
    """D1 and Bunny Database keep foreign keys on, so they refuse a row with no parent. Say so before the load
    (pagefeather#5197). A table with no row is not checked: a key that SQLite cannot check does not stop the load of an empty table
    (see can_defer)."""
    places, total = [], 0
    for name, rows in counts.items():
        if not rows:
            continue
        try:
            for _table, rowid, parent, _key in con.execute(f"PRAGMA foreign_key_check({quoted(name)})"):
                total += 1
                if len(places) < PLACES_NAMED:
                    where = f"table {name}" if rowid is None else f"table {name}, rowid {rowid}"
                    places.append(f"{where}: no such row in table {parent}")
        except sqlite3.OperationalError as error:
            raise ValueError(f"table {name}: SQLite cannot check its foreign keys: {error}") from None
    stop_at_places("references to a row that does not exist", places, total)


def check_utf8(con, counts):
    """A Bunny Database fails a request that returns a TEXT value that is not UTF-8 (pagefeather#5222). The values
    are never printed."""
    places, total = [], 0
    for name in counts:
        columns = [col for col in con.execute(f"PRAGMA table_xinfo({quoted(name)})") if col[6] != 1]
        key = rowid_name(con, name, columns)
        selected = ",".join([quoted(key) if key else "NULL"] + [
            f"CASE WHEN typeof({quoted(col[1])}) = 'text' THEN {quoted(col[1])} END" for col in columns])
        for row in stored_rows(con, f"SELECT {selected} FROM {quoted(name)}"):
            for col, value in zip(columns, row[1:]):
                try:
                    (value or b"").decode("utf-8")
                except UnicodeDecodeError:
                    total += 1
                    if len(places) < PLACES_NAMED:
                        places.append(f"table {name}, column {col[1]}" + (f", rowid {row[0]}" if key else ""))
    stop_at_places("TEXT values that are not valid UTF-8, which a Bunny Database cannot return", places, total)


def parents_first(con, names):
    """`names` with each table after the tables that its foreign keys point to. Else the order stays as it was, also for
    a table that points to itself and for tables that point to each other (pagefeather#5197)."""
    # SQLite matches a table name without the case of ASCII letters.
    known = {name.encode().lower(): name for name in names}
    parents = {}
    for name in names:
        keys = (row[2].encode().lower() for row in con.execute(f"PRAGMA foreign_key_list({quoted(name)})"))
        parents[name] = {known[key] for key in keys if key in known}
    above = {}
    for name in names:
        seen, todo = set(), list(parents[name])
        while todo:
            parent = todo.pop()
            if parent not in seen:
                seen.add(parent)
                todo.extend(parents[parent])
        above[name] = seen
    order, left = [], list(names)
    while left:
        # Ready: each parent is written, or is in a cycle with this table.
        name = next(n for n in left if all(p not in left or n in above[p] for p in parents[n]))
        order.append(name)
        left.remove(name)
    return order


def row_order(con, schema):
    """The order of the tables for the rows of a load into D1 or Bunny Database. A parent table has its rows first: D1
    does not hold a deferred check over a large file, and some files get no deferred check (pagefeather#5197)."""
    return parents_first(con, [row[1] for row in schema if row[0] == "table"])


def statements(con, schema, order=None):
    """The statements that make the file again. `order` changes the order of the tables for the rows alone."""
    tables = [(name, ddl) for kind, name, _, ddl in schema if kind == "table"]
    for _, ddl in tables:
        if re.match(r"CREATE\s+VIRTUAL\s+TABLE", ddl, re.I):
            raise ValueError("virtual tables are unsupported in SQLite transfers")
        yield ddl
    # A foreign key can point at a UNIQUE index: that index goes before the first child row (pagefeather#5135).
    early = [row for row in schema if row[0] == "index" and re.match(r"CREATE\s+UNIQUE\s+INDEX\b", row[3], re.I)]
    for row in early:
        yield row[3]
    for name in order or [name for name, _ in tables]:
        cols = [quoted(col[1]) for col in stored_columns(con, name)]
        expressions = [
            f"CASE WHEN typeof({col}) = 'text' AND instr({col}, char(0)) > 0 "
            f"THEN 'CAST(X''' || hex({col}) || ''' AS TEXT)' "
            # pagefeather#5155: quote() drops the sign of -0.0, so a REAL zero comes as a number.
            f"WHEN typeof({col}) = 'real' AND {col} = 0 THEN {col} ELSE quote({col}) END"
            for col in cols
        ]
        insert = f"INSERT INTO {quoted(name)} ({','.join(cols)}) VALUES"
        query = f"SELECT {','.join(expressions)} FROM {quoted(name)}"
        for row in stored_rows(con, query):
            yield insert + "(" + ",".join(sql_term(v) for v in row) + ")"
    if con.execute("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").fetchone():
        for name, _ in tables:
            for (seq,) in con.execute("SELECT seq FROM sqlite_sequence WHERE name=?", (name,)):
                yield f"DELETE FROM sqlite_sequence WHERE name=CAST(X'{name.encode().hex()}' AS TEXT)"
                yield f"INSERT INTO sqlite_sequence VALUES(CAST(X'{name.encode().hex()}' AS TEXT),{int(seq)})"
    for row in schema:
        if row[0] != "table" and row not in early:
            yield row[3]


def db_query(tables):
    return " UNION ALL ".join(
        f"SELECT CAST(X'{name.encode().hex()}' AS TEXT) AS name, COUNT(*) AS n FROM {quoted(name)}"
        for name in tables
    )


EMPTY_QUERY = "SELECT COUNT(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'"


def d1(config, database, command, *flags):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", database):
        raise ValueError("expected a D1 database name or ID")
    result = subprocess.run([WRANGLER, "d1", command, database, "--remote", "--config", config, *flags],
                            check=True, text=True, stdout=subprocess.PIPE)
    return result.stdout


def d1_statements(con, schema):
    for number, statement in enumerate(statements(con, schema, row_order(con, schema)), 1):
        if len(statement.encode("utf-8")) + 1 > D1_STATEMENT_BYTES:
            raise ValueError(f"D1 import statement {number} exceeds the 100,000-byte SQL limit. "
                             "The target was left unchanged by this attempt.")
        yield statement


def load_d1(con, schema, counts, config, database, check_only=False):
    def select(sql):
        result = json.loads(d1(config, database, "execute", "--json", "--command", sql))
        if not result or any(row.get("success") is not True for row in result):
            raise ValueError("D1 query did not succeed")
        return [row for group in result for row in group["results"]]

    check_parents(con, counts)
    if select(EMPTY_QUERY) != [{"n": 0}]:
        raise ValueError("D1 import needs an empty destination database")
    if check_only:
        for _ in d1_statements(con, schema):
            pass
        return
    with tempfile.TemporaryDirectory() as directory:
        script = Path(directory, "load.sql")
        with script.open("w", encoding="utf-8") as out:
            # For a table that points to itself and for tables that point to each other. D1 holds it over a small
            # file only.
            if can_defer(con, counts):
                out.write("PRAGMA defer_foreign_keys=on;\n")
            for stmt in d1_statements(con, schema):
                out.write(stmt + ";\n")
        d1(config, database, "execute", "--yes", "--file", script)
    remote = {}
    names = list(counts)
    for start in range(0, len(names), D1_COMPOUND_TERMS):
        remote.update((row["name"], row["n"]) for row in select(db_query(names[start:start + D1_COMPOUND_TERMS])))
    if remote != counts:
        raise ValueError("D1 per-table row count read-back differs")


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


class BunnyPipeline:
    def __init__(self, endpoint, credential):
        url = parse.urlsplit(endpoint)
        loopback = (os.environ.get("BUNNY_SQL_TEST_LOOPBACK_HTTP") == "1"
                    and url.hostname == "127.0.0.1" and url.scheme == "http")
        bunny = (url.scheme in ("https", "libsql") and url.port is None
                 and re.fullmatch(r"[a-z0-9-]+\.lite\.bunnydb\.net", url.hostname or ""))
        if not ((bunny or loopback) and not (url.username or url.password or url.query or url.fragment)
                and url.path in ("", "/", "/v2/pipeline")):
            raise ValueError("expected the Bunny Database endpoint")
        self.endpoint = f"{'http' if loopback else 'https'}://{url.netloc}/v2/pipeline"
        state = credential.stat(follow_symlinks=False)
        if credential.is_symlink() or not credential.is_file() or state.st_uid != os.getuid() or state.st_mode & 0o077:
            raise ValueError("Bunny token file must be private and owned by the operator")
        token = credential.read_text().strip()
        if not re.fullmatch(r"[!-~]+", token):
            raise ValueError("Bunny token file is empty or malformed")
        self.client = request.build_opener(NoRedirect(), *([request.ProxyHandler({})] if loopback else []))
        self.token = token
        self.baton = None

    def __call__(self, sql=(), close=False):
        calls = []
        for statement in sql:
            if isinstance(statement, str):
                stmt = {"sql": statement}
            else:
                query, args = statement
                stmt = {"sql": query, "args": args}
            calls.append({"type": "execute", "stmt": stmt})
        if close:
            calls.append({"type": "close"})
        payload = json.dumps({"baton": self.baton, "requests": calls}).encode()
        with self.client.open(request.Request(self.endpoint, data=payload, headers={
            "Authorization": f"Bearer {self.token}", "Content-Type": "application/json",
        }), timeout=30) as response:
            result = json.load(response)
        self.baton = result.get("baton")
        replies = result["results"]
        failed = next((reply for reply in replies if reply["type"] != "ok"), None)
        if failed is not None or len(replies) != len(calls):
            raise ValueError("Bunny rejected a SQLite transfer statement" + self.reason(failed))
        return [reply["response"]["result"]["rows"] for reply in replies if reply["response"]["type"] == "execute"]

    def reason(self, reply):
        """The error text of a failed reply, without the token and without any part of a statement."""
        text = ((reply or {}).get("error") or {}).get("message")
        if not isinstance(text, str) or not text:
            return ""
        text = text.replace(self.token, "(token)")
        # SQLite quotes a part of the statement in these two messages, and that part can be a value.
        text = re.sub(r"(near|unrecognized token:) .*", r"\1 (part of the statement left out)", text, flags=re.S)
        return ": " + " ".join(text.split())[:300]

    def rollback(self):
        if self.baton:
            try:
                self(("ROLLBACK",), close=True)
            except Exception:
                print("sqlite transfer: Bunny rollback could not be confirmed", file=sys.stderr)


def load_bunny(con, schema, counts, endpoint, credential, check_only=False):
    pipeline = BunnyPipeline(endpoint, credential)
    check_utf8(con, counts)
    check_parents(con, counts)
    if check_only:
        if pipeline((EMPTY_QUERY,), close=True)[0][0][0]["value"] != "0":
            raise ValueError("Bunny import needs an empty destination database")
        return
    try:
        # For a table that points to itself and for tables that point to each other: the keys are checked at the commit
        # and stay on (pagefeather#5197).
        defer = ["PRAGMA defer_foreign_keys=ON"] if can_defer(con, counts) else []
        results = pipeline(("BEGIN IMMEDIATE", *defer, EMPTY_QUERY))
        if not pipeline.baton or results[-1][0][0]["value"] != "0":
            raise ValueError("Bunny import needs an empty destination database")
        group, size = [], 0
        for statement in statements(con, schema, row_order(con, schema)):
            length = len(statement.encode())
            if group and (size + length > 500_000 or len(group) == 24):
                pipeline(group)
                group, size = [], 0
            group.append(statement)
            size += length
        if group:
            pipeline(group)
        remote = {}
        names = list(counts)
        for start in range(0, len(names), 20):
            rows = pipeline((db_query(names[start:start + 20]),))[0]
            remote.update((name["value"], int(count["value"])) for name, count in rows)
        if remote != counts:
            raise ValueError("Bunny per-table row count read-back differs")
        pipeline(("COMMIT",), close=True)
    except BaseException:
        pipeline.rollback()
        raise


def bunny_value(item):
    match item["type"]:
        case "null":
            return None
        case "integer":
            return int(item["value"])
        case "float":
            return float(item["value"])
        case "text":
            return item["value"]
        case "blob":
            # The pipeline protocol can send base64 without its padding.
            return base64.b64decode(item["base64"] + "=" * (-len(item["base64"]) % 4), validate=True)
    raise ValueError("unknown value type in Bunny export")


def copy_bunny_table(pipeline, con, table):
    name = quoted(table)
    columns = stored_columns(con, table)
    column_sql = ",".join(quoted(col[1]) for col in columns)
    primary = [col[1] for col in sorted(columns, key=lambda col: col[5]) if col[5]]
    if not con.execute("SELECT wr FROM pragma_table_list WHERE type='table' AND name=?", (table,)).fetchone()[0]:
        key = rowid_name(con, table, columns)
        primary = [key] if key else []
    if not primary:
        raise ValueError(f"{table}: could not find a stable key for exporting Bunny rows")
    keys = ",".join(map(quoted, primary))
    # A JSON string cannot hold bytes that are not UTF-8, so TEXT comes as its bytes, with a flag (#5166).
    selected = ",".join(f"typeof({c})='text',CASE WHEN typeof({c})='text' THEN CAST({c} AS BLOB) ELSE {c} END"
                        for c in (quoted(key) for key in primary + [col[1] for col in columns]))
    value = "CASE WHEN ? THEN CAST(? AS TEXT) ELSE ? END"
    insert = f"INSERT INTO {name} ({column_sql}) VALUES ({','.join(value for _ in columns)})"
    marks, cursor = [], []
    received = 0
    expected = bunny_value(pipeline((f"SELECT COUNT(*) FROM {name}",))[0][0][0])
    while True:
        where = f"WHERE ({keys}) > ({','.join(marks)})" if cursor else ""
        page = pipeline(((f"SELECT {selected} FROM {name} {where} ORDER BY {keys} LIMIT 100", cursor),))[0]
        if not page:
            break
        rows = []
        for row in page:
            params = []
            for flag, field in zip(row[2 * len(primary)::2], row[2 * len(primary) + 1::2]):
                data = bunny_value(field)
                params += (bunny_value(flag), data, data)
            rows.append(params)
        con.executemany(insert, rows)
        last = page[-1][1:2 * len(primary):2]
        # The unary plus keeps CAST from giving the other side of the comparison a TEXT affinity.
        marks = ["+CAST(? AS TEXT)" if bunny_value(flag) else "?" for flag in page[-1][0:2 * len(primary):2]]
        if last == cursor:
            raise ValueError(f"{table}: Bunny export cursor did not advance")
        cursor = last
        received += len(page)
    if received != expected:
        raise ValueError(f"{table}: Bunny returned {received} of {expected} rows")


def export_bunny(destination, endpoint, credential):
    pipeline = BunnyPipeline(endpoint, credential)
    with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
        temporary = Path(directory, "bunny.sqlite")
        try:
            pipeline(("BEGIN",))
            if not pipeline.baton:
                raise ValueError("Bunny did not open a read transaction")
            schema = pipeline((
                "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid",
            ))[0]
            objects = [tuple(bunny_value(field) for field in row) for row in schema]
            objects = [row for row in objects if not internal_object(row)]
            with closing(sqlite3.connect(temporary)) as con, con:
                con.execute("PRAGMA trusted_schema=OFF")
                con.set_authorizer(authorize)
                for kind, _name, _table, ddl in objects:
                    if kind == "table":
                        con.execute(ddl)
                for kind, name, _table, _ddl in objects:
                    if kind == "table":
                        copy_bunny_table(pipeline, con, name)
                if con.execute("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").fetchone():
                    sequence = pipeline(("SELECT name, seq FROM sqlite_sequence",))[0]
                    tables = {row[1] for row in objects if row[0] == "table"}
                    for field_name, field_seq in sequence:
                        name, seq = bunny_value(field_name), bunny_value(field_seq)
                        if name in tables:
                            con.execute("DELETE FROM sqlite_sequence WHERE name=?", (name,))
                            con.execute("INSERT INTO sqlite_sequence VALUES(?,?)", (name, seq))
                for kind, _name, _table, ddl in objects:
                    if kind != "table":
                        con.execute(ddl)
                con.set_authorizer(None)
                check(con)
            pipeline(("ROLLBACK",), close=True)
        except BaseException:
            pipeline.rollback()
            raise
        temporary.chmod(0o600)
        os.link(temporary, destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    convert = sub.add_parser("materialize")
    convert.add_argument("source", type=Path)
    convert.add_argument("destination", type=Path)
    convert.add_argument("--format", choices=("sql", "ndjson"), required=True)
    d1_load = sub.add_parser("load-d1")
    d1_load.add_argument("database", type=Path)
    d1_load.add_argument("--config", type=Path, required=True)
    d1_load.add_argument("--target", required=True)
    d1_load.add_argument("--check-only", action="store_true")
    bunny_load = sub.add_parser("load-bunny")
    bunny_load.add_argument("database", type=Path)
    bunny_load.add_argument("--endpoint", required=True)
    bunny_load.add_argument("--token-file", type=Path, required=True)
    bunny_load.add_argument("--check-only", action="store_true")
    bunny_export = sub.add_parser("export-bunny")
    bunny_export.add_argument("destination", type=Path)
    bunny_export.add_argument("--endpoint", required=True)
    bunny_export.add_argument("--token-file", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "materialize":
            materialize(args.source, args.destination, args.format)
            return
        if args.command == "export-bunny":
            export_bunny(args.destination, args.endpoint, args.token_file)
            return
        with closing(readonly(args.database)) as con:
            check(con)
            schema = inventory(con)
            counts = rows_per_table(con, [row[1] for row in schema if row[0] == "table"])
            if args.command == "load-d1":
                load_d1(con, schema, counts, args.config, args.target, args.check_only)
            else:
                load_bunny(con, schema, counts, args.endpoint, args.token_file, args.check_only)
        if args.check_only:
            print("Verified the destination database is empty")
        else:
            print(f"Verified {len(counts)} tables and {sum(counts.values())} rows")
    except (OSError, sqlite3.Error, ValueError, KeyError, IndexError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"sqlite transfer: {error}\n")


if __name__ == "__main__":
    main()
