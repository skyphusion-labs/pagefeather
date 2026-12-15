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

WRANGLER = Path(__file__).resolve().parents[1] / "wr"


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
    return [row for row in rows if not any(internal(name) for name in row[1:3])]


def internal(name):
    return (name.startswith(("sqlite_", "_cf_", "__miniflare_", "_pagefeather_", "_wp_undo"))
            or name in ("_wp_frame", "_wp_frame_r2", "_wp_plugin_hold"))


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
    if action == sqlite3.SQLITE_PRAGMA and (first.lower(), (second or "").lower()) not in {
        ("foreign_keys", "off"), ("defer_foreign_keys", "on"), ("defer_foreign_keys", "true"),
    }:
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def read_ndjson(source, connection):
    rows = 0
    done = False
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
            connection.execute(sql, args)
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
            for (name,) in con.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall():
                if internal(name) and not name.startswith("sqlite_"):
                    con.execute("DROP TABLE " + quoted(name))
        temporary.chmod(0o600)
        os.link(temporary, destination)


def rows_per_table(con, tables):
    return {name: con.execute(f"SELECT COUNT(*) FROM {quoted(name)}").fetchone()[0] for name in tables}


def statements(con, schema):
    tables = [(name, ddl) for kind, name, _, ddl in schema if kind == "table"]
    for _, ddl in tables:
        if re.match(r"CREATE\s+VIRTUAL\s+TABLE", ddl, re.I):
            raise ValueError("virtual tables are unsupported in SQLite transfers")
        yield ddl
    for name, _ in tables:
        cols = [quoted(col[1]) for col in con.execute(f"PRAGMA table_xinfo({quoted(name)})") if not col[6]]
        expressions = [
            f"CASE typeof({col}) WHEN 'text' THEN 'CAST(X''' || hex({col}) || ''' AS TEXT)' ELSE quote({col}) END"
            for col in cols
        ]
        insert = f"INSERT INTO {quoted(name)} ({','.join(cols)}) VALUES"
        for row in con.execute(f"SELECT {','.join(expressions)} FROM {quoted(name)}"):
            yield insert + "(" + ",".join(row) + ")"
    if con.execute("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").fetchone():
        for name, _ in tables:
            for (seq,) in con.execute("SELECT seq FROM sqlite_sequence WHERE name=?", (name,)):
                yield f"DELETE FROM sqlite_sequence WHERE name=CAST(X'{name.encode().hex()}' AS TEXT)"
                yield f"INSERT INTO sqlite_sequence VALUES(CAST(X'{name.encode().hex()}' AS TEXT),{int(seq)})"
    for kind, _, _, ddl in schema:
        if kind != "table":
            yield ddl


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


def load_d1(con, schema, counts, config, database, check_only=False):
    def select(sql):
        result = json.loads(d1(config, database, "execute", "--json", "--command", sql))
        if not result or any(row.get("success") is not True for row in result):
            raise ValueError("D1 query did not succeed")
        return [row for group in result for row in group["results"]]

    if select(EMPTY_QUERY) != [{"n": 0}]:
        raise ValueError("D1 import needs an empty destination database")
    if check_only:
        return
    with tempfile.TemporaryDirectory() as directory:
        script = Path(directory, "load.sql")
        with script.open("w", encoding="utf-8") as out:
            for stmt in statements(con, schema):
                out.write(stmt + ";\n")
        d1(config, database, "execute", "--yes", "--file", script)
    remote = {}
    names = list(counts)
    for start in range(0, len(names), 20):
        remote.update((row["name"], row["n"]) for row in select(db_query(names[start:start + 20])))
    if remote != counts:
        raise ValueError("D1 per-table row count read-back differs")


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def load_bunny(con, schema, counts, endpoint, credential, check_only=False):
    url = parse.urlsplit(endpoint)
    loopback = (os.environ.get("BUNNY_SQL_TEST_LOOPBACK_HTTP") == "1"
                and url.hostname == "127.0.0.1" and url.scheme == "http")
    bunny = (url.scheme in ("https", "libsql") and url.port is None
             and re.fullmatch(r"[a-z0-9-]+\.lite\.bunnydb\.net", url.hostname or ""))
    if not ((bunny or loopback) and not (url.username or url.password or url.query or url.fragment)
            and url.path in ("", "/", "/v2/pipeline")):
        raise ValueError("expected the Bunny Database endpoint")
    endpoint = f"{'http' if loopback else 'https'}://{url.netloc}/v2/pipeline"
    state = credential.stat(follow_symlinks=False)
    if credential.is_symlink() or not credential.is_file() or state.st_uid != os.getuid() or state.st_mode & 0o077:
        raise ValueError("Bunny token file must be private and owned by the operator")
    token = credential.read_text().strip()
    if not re.fullmatch(r"[!-~]+", token):
        raise ValueError("Bunny token file is empty or malformed")
    client = request.build_opener(NoRedirect(), *([request.ProxyHandler({})] if loopback else []))
    baton = None

    def pipeline(sql=(), close=False):
        nonlocal baton
        calls = [{"type": "execute", "stmt": {"sql": stmt}} for stmt in sql]
        if close:
            calls.append({"type": "close"})
        payload = json.dumps({"baton": baton, "requests": calls}).encode()
        with client.open(request.Request(endpoint, data=payload, headers={
            "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        }), timeout=30) as response:
            result = json.load(response)
        baton = result.get("baton")
        replies = result["results"]
        if len(replies) != len(calls) or any(reply["type"] != "ok" for reply in replies):
            raise ValueError("Bunny rejected the SQLite import")
        return [reply["response"]["result"]["rows"] for reply in replies if reply["response"]["type"] == "execute"]

    if check_only:
        if pipeline((EMPTY_QUERY,), close=True)[0][0][0]["value"] != "0":
            raise ValueError("Bunny import needs an empty destination database")
        return
    try:
        results = pipeline(("BEGIN IMMEDIATE", EMPTY_QUERY))
        if not baton or results[1][0][0]["value"] != "0":
            raise ValueError("Bunny import needs an empty destination database")
        group, size = [], 0
        for statement in statements(con, schema):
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
    finally:
        if baton:
            pipeline(("ROLLBACK",), close=True)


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
    args = parser.parse_args()
    try:
        if args.command == "materialize":
            materialize(args.source, args.destination, args.format)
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
