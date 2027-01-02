#!/usr/bin/env python3
"""Test the portable SQLite file, a D1 command stand-in and Bunny's HTTP pipeline."""
from contextlib import closing
import base64
import gzip
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "sqlite-transfer.py"
spec = importlib.util.spec_from_file_location("sqlite_transfer", SCRIPT)
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)

FIXTURE = """
CREATE TABLE wp_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, raw BLOB);
INSERT INTO wp_posts VALUES (1, CAST(X'ceb10062' AS TEXT), X'00ff');
UPDATE sqlite_sequence SET seq=9 WHERE name='wp_posts';
CREATE TABLE wp_options (name TEXT, value TEXT);
CREATE TABLE wp_usermeta (id INTEGER, data TEXT);
CREATE TABLE _wp_sqlite_global_variables (name TEXT, value TEXT);
INSERT INTO _wp_sqlite_global_variables VALUES ('_wp_sqlite_driver_version', '3.0');
CREATE TABLE _cf_KV (k TEXT);
CREATE TABLE _pagefeather_cron_claim (id INTEGER);
"""


class TransferTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "source.sqlite"
        with closing(sqlite3.connect(self.source)) as con:
            con.executescript(FIXTURE)

    def assert_rows(self, database, restores=True):
        self.assertEqual(database.execute("SELECT id, hex(title), hex(raw) FROM wp_posts").fetchall(),
                         [(1, "CEB10062", "00FF")])
        if restores:
            self.assertEqual(database.execute("SELECT seq FROM sqlite_sequence WHERE name='wp_posts'").fetchone(), (9,))
            names = {name for (name,) in database.execute("SELECT name FROM sqlite_schema")}
            self.assertFalse({"_pagefeather_cron_claim", "_cf_KV"} & names)

    def test_bunny_snapshot_sql_can_become_the_same_portable_file(self):
        source = self.root / "snapshot.sql.gz"
        with gzip.open(source, "wt") as file:
            file.write("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n" + FIXTURE + "COMMIT;\n")
        dest = self.root / "staged.sqlite"
        transfer.materialize(source, dest, "sql")
        self.assertEqual(dest.stat().st_mode & 0o777, 0o600)
        with closing(sqlite3.connect(dest)) as con:
            self.assert_rows(con, restores=False)

    def test_do_ndjson_can_become_a_portable_sqlite_archive(self):
        directory = SCRIPT.parent
        exported = self.root / "from-do.jsonl"
        subprocess.run([sys.executable, "-I", directory / "dbmove-file.py", "from-sqlite",
                        self.source, exported], check=True, capture_output=True)
        sqlite_file = self.root / "output.sqlite"
        transfer.materialize(exported, sqlite_file, "ndjson")
        with closing(sqlite3.connect(sqlite_file)) as con:
            self.assert_rows(con, restores=False)
        corrupt = exported.read_text().splitlines()[:-1]
        exported.write_text("\n".join(corrupt))
        with self.assertRaisesRegex(ValueError, "no complete end record"):
            transfer.materialize(exported, self.root / "partial.sqlite", "ndjson")
        self.assertFalse((self.root / "partial.sqlite").exists())

    def test_reader_journal_and_site_watchers_are_not_portable_data(self):
        with closing(sqlite3.connect(self.source)) as con:
            con.executescript("""
                CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER);
                INSERT INTO _wp_replica_dirty VALUES (0, 0, NULL);
                CREATE TRIGGER _wp_replica_watch_0_INSERT AFTER INSERT ON wp_posts
                BEGIN UPDATE _wp_replica_dirty SET dirty = 1 WHERE slot = 0; END;
            """)
            names = {row[1] for row in transfer.inventory(con)}
            self.assertNotIn("_wp_replica_dirty", names)
            self.assertNotIn("_wp_replica_watch_0_INSERT", names)
            self.assertIn("wp_posts", names)
        export = self.root / "reader.jsonl"
        subprocess.run([sys.executable, "-I", SCRIPT.parent / "dbmove-file.py", "from-sqlite",
                        self.source, export], check=True, capture_output=True)
        self.assertNotIn("_wp_replica_", export.read_text())
        destination = self.root / "portable.sqlite"
        transfer.materialize(export, destination, "ndjson")
        with closing(sqlite3.connect(destination)) as con:
            self.assertEqual(con.execute("SELECT name FROM sqlite_schema WHERE name LIKE '_wp_replica_%'").fetchall(), [])
            self.assertEqual(con.execute("SELECT COUNT(*) FROM wp_posts").fetchone(), (1,))
        older = self.root / "older-reader.sql"
        older.write_text(FIXTURE + """
            CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER);
            CREATE TRIGGER _wp_replica_watch_0_INSERT AFTER INSERT ON wp_posts
            BEGIN UPDATE _wp_replica_dirty SET dirty = 1 WHERE slot = 0; END;
        """)
        portable = self.root / "older-portable.sqlite"
        transfer.materialize(older, portable, "sql")
        with closing(sqlite3.connect(portable)) as con:
            self.assertEqual(con.execute("SELECT name FROM sqlite_schema WHERE name LIKE '_wp_replica_%'").fetchall(), [])

    def test_an_older_export_with_a_large_integer_warns_and_loads(self):
        # pagefeather#5084.
        for value, warned in ((9007199254740992, True), (9007199254740991, False)):
            lines = [json.dumps(item) for item in (
                {"sql": "CREATE TABLE t (v)"}, {"sql": 'INSERT INTO "t" ("v") VALUES (?)', "params": [value]},
                {"end": True, "rows": 1})]
            said = io.StringIO()
            with closing(sqlite3.connect(":memory:")) as con, patch("sys.stderr", said):
                transfer.read_ndjson(lines, con)
                self.assertEqual(con.execute("SELECT v FROM t").fetchone(), (value,))
            self.assertEqual('table "t" holds a whole number' in said.getvalue(), warned, said.getvalue())

    def test_an_older_export_with_a_number_too_large_for_sqlite_names_the_table(self):
        # pagefeather#5155: 9223372036854775807 as an older Worker wrote it.
        lines = [json.dumps(item) for item in (
            {"sql": "CREATE TABLE t (v)"}, {"sql": 'INSERT INTO "t" ("v") VALUES (?)', "params": [9223372036854776000]},
            {"end": True, "rows": 1})]
        with closing(sqlite3.connect(":memory:")) as con, patch("sys.stderr", io.StringIO()):
            with self.assertRaisesRegex(ValueError, 'table "t": a whole number is too large for SQLite'):
                transfer.read_ndjson(lines, con)

    def test_the_statements_keep_the_sign_of_a_negative_zero(self):
        # pagefeather#5155.
        with closing(sqlite3.connect(":memory:")) as con:
            con.execute("CREATE TABLE t (a, b REAL, c TEXT)")
            con.execute("INSERT INTO t VALUES (-0.0, -0.0, '-0.0'), (0.0, 0.0, NULL), (0, 1.5, x'00')")
            insert = [s for s in transfer.statements(con, transfer.inventory(con)) if s.startswith("INSERT")]
            # An older SQLite keeps -0.0 in a REAL column as 0 (pagefeather#5084), so the column with no type is the test of the sign.
            real = con.execute("SELECT b FROM t ORDER BY rowid LIMIT 1").fetchone()[0]
        self.assertEqual([s.split("VALUES", 1)[1] for s in insert],
                         ["(-0.0,%r,'-0.0')" % real, "(0.0,0.0,NULL)", "(0,1.5,X'00')"])

    def test_a_text_that_is_not_utf8_keeps_its_bytes(self):
        # pagefeather#5156: from a dump with CAST(? AS TEXT), through the file, to the statements for D1 and Bunny.
        stored = ["C328", "41ED", "C300", "27C327", "EFBFBD", "41"]
        lines = [json.dumps({"sql": "CREATE TABLE t (id INTEGER, v TEXT)"})]
        for i, h in enumerate(stored):
            value = {"$b": base64.b64encode(bytes.fromhex(h)).decode()}
            lines.append(json.dumps({"sql": f'INSERT INTO "t" ("id", "v") VALUES ({i}, CAST(? AS TEXT))', "params": [value]}))
        lines.append(json.dumps({"end": True, "rows": len(stored), "ints": "exact"}))
        query = "SELECT id, typeof(v), hex(v) FROM t ORDER BY id"
        with closing(sqlite3.connect(":memory:")) as con, closing(sqlite3.connect(":memory:")) as loaded:
            transfer.read_ndjson(lines, con)
            for sql in transfer.statements(con, transfer.inventory(con)):
                loaded.execute(sql)
            self.assertEqual(loaded.execute(query).fetchall(), [(i, "text", h) for i, h in enumerate(stored)])
            self.assertIs(con.text_factory, str)

    def test_d1_export_with_a_literal_nul_preserves_text(self):
        source = self.root / "d1.sql"
        source.write_text(FIXTURE + "INSERT INTO wp_posts VALUES (2, 'a;'');\0b', X'01');")
        destination = self.root / "d1.sqlite"
        transfer.materialize(source, destination, "sql")
        with closing(sqlite3.connect(destination)) as con:
            self.assertEqual(con.execute("SELECT hex(title) FROM wp_posts WHERE id=2").fetchone(),
                             ("613B27293B0062",))

    def test_sql_import_cannot_attach_a_file(self):
        source = self.root / "bad.sql"
        source.write_text("ATTACH DATABASE '" + str(self.root / "escaped.sqlite") + "' AS escaped;")
        with self.assertRaises(sqlite3.DatabaseError):
            transfer.materialize(source, self.root / "partial.sqlite", "sql")
        self.assertFalse((self.root / "escaped.sqlite").exists())
        self.assertFalse((self.root / "partial.sqlite").exists())

    def test_d1_loads_and_checks_rows_and_refuses_a_populated_database(self):
        with closing(sqlite3.connect(":memory:")) as destination, closing(transfer.readonly(self.source)) as source:
            calls = []

            def run(_config, database, command, *flags):
                calls.append(command)
                self.assertEqual(database, "test-d1")
                if "--file" in flags:
                    destination.executescript(flags[-1].read_text())
                    return ""
                cursor = destination.execute(flags[-1])
                results = [dict(zip([col[0] for col in cursor.description], row)) for row in cursor]
                return json.dumps([{"success": True, "results": results}])

            schema = transfer.inventory(source)
            counts = transfer.rows_per_table(source, [row[1] for row in schema if row[0] == "table"])
            with patch.object(transfer, "d1", run):
                transfer.load_d1(source, schema, counts, "wrangler.toml", "test-d1")
                self.assert_rows(destination)
                with self.assertRaisesRegex(ValueError, "empty destination"):
                    transfer.load_d1(source, schema, counts, "wrangler.toml", "test-d1")
                self.assertEqual(len(calls), 4)

    def test_a_foreign_key_on_a_unique_index_loads_from_every_writer(self):
        # pagefeather#5135: the statements for D1 and Bunny, and dbmove-file.py from-sqlite.
        source = self.root / "fk.sqlite"
        with closing(sqlite3.connect(source)) as con, con:
            con.executescript(
                "CREATE TABLE wp_par (id INTEGER PRIMARY KEY, code TEXT NOT NULL);"
                "CREATE TABLE wp_chi (id INTEGER PRIMARY KEY, code TEXT NOT NULL REFERENCES wp_par (code));"
                "CREATE UNIQUE INDEX wp_par__code ON wp_par (code);"
                "CREATE INDEX wp_chi__code ON wp_chi (code);"
                "CREATE TRIGGER wp_chi__t AFTER INSERT ON wp_chi BEGIN SELECT 1; END;"
                "INSERT INTO wp_par VALUES (1,'a'),(2,'b');INSERT INTO wp_chi VALUES (1,'a'),(2,'a'),(3,'b');")

        def check(database):
            self.assertEqual(database.execute("SELECT COUNT(*) FROM wp_par").fetchone(), (2,))
            self.assertEqual(database.execute("SELECT COUNT(*) FROM wp_chi").fetchone(), (3,))
            self.assertEqual(database.execute(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL").fetchone(), (2,))
            self.assertEqual(database.execute("PRAGMA foreign_key_check").fetchall(), [])

        def after_rows(statements):
            last = max(i for i, s in enumerate(statements) if s.startswith("INSERT"))
            for kind in ("CREATE INDEX", "CREATE TRIGGER"):
                self.assertGreater(next(i for i, s in enumerate(statements) if s.startswith(kind)), last, kind)

        with closing(transfer.readonly(source)) as con, closing(sqlite3.connect(":memory:")) as loaded:
            loaded.execute("PRAGMA foreign_keys=ON")
            made = list(transfer.statements(con, transfer.inventory(con)))
            after_rows(made)
            for sql in made:
                loaded.execute(sql)
            check(loaded)
        dump = self.root / "fk.jsonl"
        subprocess.run([sys.executable, "-I", SCRIPT.with_name("dbmove-file.py"), "from-sqlite", source, dump],
                       check=True, capture_output=True)
        after_rows([json.loads(line).get("sql", "") for line in dump.read_text().splitlines()])
        with closing(sqlite3.connect(":memory:")) as loaded:
            loaded.execute("PRAGMA foreign_keys=ON")
            for line in dump.read_text().splitlines():
                item = json.loads(line)
                if "sql" in item:
                    loaded.execute(item["sql"], item.get("params", []))
            check(loaded)

    def make(self, sql):
        path = self.root / "made.sqlite"
        path.unlink(missing_ok=True)
        with closing(sqlite3.connect(path)) as con:
            con.executescript(sql)
        con = transfer.readonly(path)
        self.addCleanup(con.close)
        schema = transfer.inventory(con)
        return con, schema, transfer.rows_per_table(con, [row[1] for row in schema if row[0] == "table"])

    def bunny_load(self, source):
        """Runs the Bunny load into a new database with the keys on, and returns that database."""
        target = sqlite3.connect(":memory:", isolation_level=None)
        self.addCleanup(target.close)
        target.execute("PRAGMA foreign_keys=ON")

        class Pipeline:
            baton = "active"

            def __init__(self, *_args):
                pass

            def __call__(self, sql=(), close=False):
                results = []
                for statement in sql:
                    cursor = target.execute(statement)
                    results.append([[{"type": "text", "value": str(v)} for v in row] for row in cursor])
                return results

            def rollback(self):
                target.execute("ROLLBACK")

        with patch.object(transfer, "BunnyPipeline", Pipeline):
            transfer.load_bunny(*source, "endpoint", "token")
        return target

    def test_bunny_loads_parent_rows_beside_an_empty_child_with_a_key_that_cannot_be_checked(self):
        # pagefeather#5197: MySQL permits a key on a column with a plain index.
        source = self.make("CREATE TABLE par (code); CREATE INDEX par_code ON par (code);"
                           "CREATE TABLE chi (code REFERENCES par (code)); INSERT INTO par VALUES ('a');")
        target = self.bunny_load(source)
        self.assertFalse(target.in_transaction)
        self.assertEqual(target.execute("SELECT code FROM par").fetchall(), [("a",)])

    def test_bunny_loads_a_child_table_that_comes_before_its_parent(self):
        # pagefeather#5197.
        source = self.make("CREATE TABLE chi (id INTEGER PRIMARY KEY, par INTEGER REFERENCES par (id));"
                           "CREATE TABLE par (id INTEGER PRIMARY KEY);"
                           "INSERT INTO par VALUES (1); INSERT INTO chi VALUES (7, 1);")
        target = self.bunny_load(source)
        self.assertFalse(target.in_transaction)
        self.assertEqual(target.execute("SELECT id, par FROM chi").fetchall(), [(7, 1)])
        self.assertEqual(target.execute("PRAGMA foreign_keys").fetchone(), (1,))

    def d1_file(self, sql):
        """The SQL file that the D1 load of a made database sends."""
        source = self.make(sql)
        sent = []

        def d1(_config, _database, _command, *flags):
            if "--file" in flags:
                sent.append(flags[-1].read_text())
                return ""
            counted = flags[-1] != transfer.EMPTY_QUERY
            rows = [{"name": n, "n": c} for n, c in source[2].items()] if counted else [{"n": 0}]
            return json.dumps([{"success": True, "results": rows}])

        with patch.object(transfer, "d1", d1):
            transfer.load_d1(*source, "wrangler.toml", "test-d1")
        return sent[0]

    def filled(self, script):
        """The tables of the D1 file in the order of their rows."""
        order = []
        for line in script.splitlines():
            if line.startswith("INSERT INTO ") and (name := line.split('"')[1]) not in order:
                order.append(name)
        return order

    def assert_loads_alone(self, script):
        """Each statement commits on its own with the keys on, so no row comes before its parent."""
        with closing(sqlite3.connect(":memory:", isolation_level=None)) as target:
            target.execute("PRAGMA foreign_keys=ON")
            statement = ""
            for line in script.splitlines(True):
                statement += line
                if sqlite3.complete_statement(statement):
                    target.execute(statement)
                    statement = ""
            self.assertEqual(statement, "")
            self.assertEqual(target.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_the_d1_file_has_the_rows_of_a_parent_table_first(self):
        # pagefeather#5197: a child made first, three levels, another letter case, and a table with no key.
        script = self.d1_file("CREATE TABLE chi (id INTEGER PRIMARY KEY, p REFERENCES MID);"
                              "CREATE TABLE other (v); CREATE TABLE mid (id INTEGER PRIMARY KEY, p REFERENCES Top (id));"
                              "CREATE TABLE top (id INTEGER PRIMARY KEY);"
                              "INSERT INTO top VALUES (1); INSERT INTO mid VALUES (2, 1); INSERT INTO chi VALUES (3, 2);"
                              "INSERT INTO other VALUES ('x');")
        self.assertEqual(script.splitlines()[0], "PRAGMA defer_foreign_keys=on;")
        self.assertEqual(self.filled(script), ["other", "top", "mid", "chi"])
        self.assert_loads_alone(script)

    def test_the_d1_file_has_no_deferred_check_when_a_key_cannot_be_checked(self):
        # pagefeather#5197: D1 runs a small file as one transaction, and a deferred check then refuses a row of par.
        script = self.d1_file("CREATE TABLE chi (code REFERENCES par (code)); CREATE TABLE par (code);"
                              "CREATE INDEX par_code ON par (code); INSERT INTO par VALUES ('a');")
        with closing(sqlite3.connect(":memory:", isolation_level=None)) as target:
            target.execute("PRAGMA foreign_keys=ON")
            target.executescript("BEGIN;\n" + script + "COMMIT;")
            self.assertEqual(target.execute("SELECT code FROM par").fetchall(), [("a",)])

    def test_bunny_loads_parent_rows_first_when_a_key_cannot_be_checked(self):
        # pagefeather#5197: with no deferred check, the order alone lets the child table of a good key load.
        source = self.make("CREATE TABLE chi (p REFERENCES top); CREATE TABLE top (id INTEGER PRIMARY KEY);"
                           "CREATE TABLE par (code); CREATE INDEX par_code ON par (code);"
                           "CREATE TABLE odd (code REFERENCES par (code));"
                           "INSERT INTO top VALUES (1); INSERT INTO chi VALUES (1);")
        target = self.bunny_load(source)
        self.assertFalse(target.in_transaction)
        self.assertEqual(target.execute("SELECT p FROM chi").fetchall(), [(1,)])

    def test_the_d1_file_keeps_the_table_order_in_a_cycle(self):
        # pagefeather#5197: two tables that point to each other, a table below them, and a table that points to itself.
        script = self.d1_file("CREATE TABLE low (p REFERENCES a); CREATE TABLE a (id INTEGER PRIMARY KEY, p REFERENCES b);"
                              "CREATE TABLE b (id INTEGER PRIMARY KEY, p REFERENCES a);"
                              "CREATE TABLE self (id INTEGER PRIMARY KEY, p REFERENCES self);"
                              "INSERT INTO a VALUES (1, NULL); INSERT INTO b VALUES (1, 1); UPDATE a SET p = 1;"
                              "INSERT INTO low VALUES (1); INSERT INTO self VALUES (1, 2), (2, NULL);")
        self.assertEqual(script.splitlines()[0], "PRAGMA defer_foreign_keys=on;")
        # a and b keep their order; low is free after a.
        self.assertEqual(self.filled(script), ["a", "low", "b", "self"])

    def test_a_self_reference_in_the_right_order_loads_statement_by_statement(self):
        # pagefeather#5197.
        self.assert_loads_alone(self.d1_file("CREATE TABLE self (id INTEGER PRIMARY KEY, p REFERENCES self);"
                                             "INSERT INTO self VALUES (1, NULL), (2, 1);"))

    def test_a_row_with_no_parent_stops_the_load_before_any_request(self):
        # pagefeather#5197.
        keys = "CREATE TABLE par (id INTEGER PRIMARY KEY); CREATE TABLE chi (id INTEGER PRIMARY KEY, par REFERENCES par);"
        cases = [(keys + "INSERT INTO chi VALUES (7, 9);", "table chi, rowid 7: no such row in table par"),
                 ("CREATE TABLE par (id INTEGER PRIMARY KEY);"
                  "CREATE TABLE chi (k TEXT PRIMARY KEY, par REFERENCES par) WITHOUT ROWID;"
                  "INSERT INTO chi VALUES ('a', 9);", "table chi: no such row in table par"),
                 ("CREATE TABLE par (code); CREATE TABLE chi (code REFERENCES par (code));"
                  "INSERT INTO chi VALUES ('a');", "table chi: SQLite cannot check its foreign keys")]

        def no_request(*_args, **_kwargs):
            raise AssertionError("a request was sent")

        for sql, message in cases:
            source = self.make(sql)
            for check_only in (True, False):
                with patch.object(transfer, "d1", no_request):
                    with self.assertRaisesRegex(ValueError, message):
                        transfer.load_d1(*source, "wrangler.toml", "test-d1", check_only)
                with patch.object(transfer, "BunnyPipeline", lambda *_args: no_request):
                    with self.assertRaisesRegex(ValueError, message):
                        transfer.load_bunny(*source, "endpoint", "token", check_only)
        # A key that SQLite cannot check, on a table with no row, does not stop the load.
        con, _schema, counts = self.make("CREATE TABLE par (code); CREATE TABLE chi (code REFERENCES par (code));")
        transfer.check_parents(con, counts)

    def test_a_text_that_is_not_utf8_stops_the_bunny_load(self):
        # pagefeather#5222.
        cases = [("CREATE TABLE t (a, b TEXT); INSERT INTO t VALUES (X'ff', 'ok'), ('n' || char(0), CAST(X'736563E9' AS TEXT));",
                  "table t, column b, rowid 2"),
                 ("CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO t VALUES ('k', CAST(X'736563E9' AS TEXT));",
                  "table t, column v$"),
                 ("CREATE TABLE t (rowid, a BLOB, g TEXT AS (CAST(a AS TEXT))); INSERT INTO t VALUES (5, X'736563E9');",
                  "table t, column g, rowid 1")]

        def no_request(*_args, **_kwargs):
            raise AssertionError("a request was sent")

        for sql, message in cases:
            source = self.make(sql)
            for check_only in (True, False):
                with patch.object(transfer, "BunnyPipeline", lambda *_args: no_request):
                    with self.assertRaisesRegex(ValueError, message) as raised:
                        transfer.load_bunny(*source, "endpoint", "token", check_only)
                self.assertNotIn("sec", str(raised.exception))
                self.assertIs(source[0].text_factory, str)

    def refusal(self, sql):
        """The message with which the Bunny load of a made database stops before any request."""
        source = self.make(sql)

        def no_request(*_args, **_kwargs):
            raise AssertionError("a request was sent")

        with patch.object(transfer, "BunnyPipeline", lambda *_args: no_request):
            with self.assertRaises(ValueError) as raised:
                transfer.load_bunny(*source, "endpoint", "token", True)
        return str(raised.exception)

    def test_bad_places_in_two_tables_are_all_named(self):
        # pagefeather#5222 and pagefeather#5197.
        said = self.refusal("CREATE TABLE a (v TEXT); CREATE TABLE b (v TEXT);"
                            "INSERT INTO a VALUES (CAST(X'ff' AS TEXT)); INSERT INTO b VALUES (CAST(X'ff' AS TEXT));")
        for expected in ("not valid UTF-8, which a Bunny Database cannot return: 2.",
                         "table a, column v, rowid 1", "table b, column v, rowid 1"):
            self.assertIn(expected, said)
        said = self.refusal("CREATE TABLE par (id INTEGER PRIMARY KEY); CREATE TABLE a (p REFERENCES par);"
                            "CREATE TABLE b (p REFERENCES par); INSERT INTO a VALUES (8); INSERT INTO b VALUES (9);")
        for expected in ("does not exist: 2.", "table a, rowid 1", "table b, rowid 1"):
            self.assertIn(expected, said)

    def test_many_bad_places_name_twenty_and_count_all(self):
        # pagefeather#5222 and pagefeather#5197.
        numbers = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 23) "
        cases = ["CREATE TABLE a (v TEXT);" + numbers + "INSERT INTO a SELECT CAST(X'ff' AS TEXT) FROM n;",
                 "CREATE TABLE par (id INTEGER PRIMARY KEY); CREATE TABLE a (p REFERENCES par);"
                 + numbers + "INSERT INTO a SELECT i FROM n;"]
        for sql in cases:
            said = self.refusal(sql)
            self.assertIn(": 23. Repair them", said)
            self.assertIn("Only the first 20 are named.", said)
            self.assertEqual(said.count("table a, "), 20)
            self.assertNotIn("rowid 21", said)

    def test_a_rejected_statement_shows_the_reason_without_the_token_or_the_sql(self):
        # pagefeather#5197.
        token = self.root / "bunny.token"
        token.write_text("made-token")
        token.chmod(0o600)
        pipeline = transfer.BunnyPipeline("https://made.lite.bunnydb.net", token)
        cases = [("UNIQUE constraint failed: t.a", "statement: UNIQUE constraint failed: t.a$"),
                 ("bad made-token\nhere", r"statement: bad \(token\) here$"),
                 ('near "madevalue": syntax error', r"statement: near \(part of the statement left out\)$"),
                 ('unrecognized token: "\'madevalue"', r"token: \(part of the statement left out\)$"),
                 (None, "statement$")]
        for text, expected in cases:
            replies = [{"type": "ok", "response": {"type": "execute", "result": {"rows": []}}},
                       {"type": "error", "error": {"message": text}}, {"type": "error", "error": {"message": "later"}}]
            body = json.dumps({"baton": "b", "results": replies}).encode()
            with patch.object(pipeline.client, "open", lambda *_args, **_kwargs: io.BytesIO(body)):
                with self.assertRaisesRegex(ValueError, expected) as raised:
                    pipeline(("SELECT 1", "SELECT 2", "SELECT 3"))
            self.assertNotIn("made-token", str(raised.exception))
            self.assertNotIn("madevalue", str(raised.exception))

    def test_d1_statement_limit_applies_before_any_write(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("UPDATE wp_posts SET title = ?", ("a'b" * 20_000,))
        with closing(transfer.readonly(self.source)) as source:
            schema = transfer.inventory(source)
            long_row = next(sql for sql in transfer.d1_statements(source, schema)
                            if sql.startswith('INSERT INTO "wp_posts"'))
            self.assertGreater(len(long_row), 60_000)
            self.assertLess(len(long_row), 100_000)
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("UPDATE wp_posts SET title = ?", ("α" * 51_000,))
        with closing(transfer.readonly(self.source)) as source:
            schema = transfer.inventory(source)
            counts = transfer.rows_per_table(source, [row[1] for row in schema if row[0] == "table"])
            for check_only in (True, False):
                with patch.object(transfer, "d1", return_value='[{"success":true,"results":[{"n":0}]}]') as api:
                    with self.assertRaisesRegex(ValueError, "100,000-byte SQL limit"):
                        transfer.load_d1(source, schema, counts, "wrangler.toml", "test-d1", check_only)
                    self.assertEqual(api.call_count, 1)
                    self.assertIn("--command", api.call_args.args)

    def test_bunny_pipeline_imports_and_exports_and_refuses_a_populated_database(self):
        database = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
        self.addCleanup(database.close)
        commits = []
        # Only execute the SQL compiled from this local fixture. The loopback
        # request selects one of these strings and cannot supply arbitrary SQL.
        with closing(transfer.readonly(self.source)) as fixture:
            schema = transfer.inventory(fixture)
            tables = [row[1] for row in schema if row[0] == "table"]
            expected = ["BEGIN", "BEGIN IMMEDIATE", "PRAGMA defer_foreign_keys=ON", "COMMIT", "ROLLBACK", transfer.EMPTY_QUERY, transfer.db_query(tables),
                        "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid",
                        "SELECT name, seq FROM sqlite_sequence"]
            expected.extend(transfer.statements(fixture, schema))
            for table in tables:
                name = transfer.quoted(table)
                columns = ",".join(transfer.quoted(col[1]) for col in fixture.execute(f"PRAGMA table_xinfo({name})") if not col[6])
                selected = ",".join(f"typeof({c})='text',CASE WHEN typeof({c})='text' THEN CAST({c} AS BLOB) ELSE {c} END"
                                    for c in ['"rowid"'] + columns.split(","))
                expected += [f"SELECT COUNT(*) FROM {name}",
                             f'SELECT {selected} FROM {name}  ORDER BY "rowid" LIMIT 100',
                             f'SELECT {selected} FROM {name} WHERE ("rowid") > (?) ORDER BY "rowid" LIMIT 100']
        trusted = {statement: statement for statement in expected}

        def encode(item):
            if item is None:
                return {"type": "null"}
            if isinstance(item, int):
                return {"type": "integer", "value": str(item)}
            if isinstance(item, bytes):
                return {"type": "blob", "base64": base64.b64encode(item).decode("ascii")}
            return {"type": "text", "value": item}

        class Pipeline(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                if self.path != "/v2/pipeline" or self.headers.get("authorization") != "Bearer test-token":
                    self.send_error(403)
                    return
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                replies = []
                for call in payload["requests"]:
                    if call["type"] == "close":
                        replies.append({"type": "ok", "response": {"type": "close"}})
                        continue
                    sql = trusted.get(call["stmt"]["sql"])
                    if sql is None:
                        replies.append({"type": "error"})
                        continue
                    try:
                        cursor = database.execute(sql, [transfer.bunny_value(arg) for arg in call["stmt"].get("args", [])])
                        if sql == "COMMIT":
                            commits.append(sql)
                        rows = [[encode(item) for item in row] for row in cursor]
                        replies.append({"type": "ok", "response": {"type": "execute", "result": {"rows": rows}}})
                    except sqlite3.Error:
                        replies.append({"type": "error"})
                active = database.in_transaction
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"baton": "active" if active else None, "results": replies}).encode())

        token = self.root / "bunny.token"
        token.write_text("test-token")
        token.chmod(0o600)
        with HTTPServer(("127.0.0.1", 0), Pipeline) as server, closing(transfer.readonly(self.source)) as source:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                endpoint = f"http://127.0.0.1:{server.server_port}"
                schema = transfer.inventory(source)
                counts = transfer.rows_per_table(source, [row[1] for row in schema if row[0] == "table"])
                with patch.dict(os.environ, {"BUNNY_SQL_TEST_LOOPBACK_HTTP": "1"}):
                    transfer.load_bunny(source, schema, counts, endpoint, token)
                    # Run the operator entry point with a database URL and no snapshot or bucket.
                    content = self.root / "content.tar.gz"
                    font = b"font fixture bytes"
                    with tarfile.open(content, "w:gz") as archive:
                        info = tarfile.TarInfo("wp-content/uploads/fonts/test.woff2")
                        info.size = len(font)
                        archive.addfile(info, io.BytesIO(font))
                    bundle = self.root / "exported-bunny.tar.gz"
                    env = dict(os.environ, VARIANT="bunny-sqlite", WP_TABLE_PREFIX="wp_",
                               BUNNY_SQL_URL=endpoint, BUNNY_SQL_TOKEN_FILE=str(token),
                               BUNNY_SQLITE_SNAPSHOT="", BUNNY_SQLITE_SNAPSHOT_KEY="",
                               MEDIA_BUCKET="", R2_ENDPOINT="", R2_CRED_FILE="",
                               CONTENT=str(content), OUT=str(bundle))
                    result = subprocess.run([SCRIPT.parents[1] / "export.sh"], env=env,
                                            capture_output=True, text=True, timeout=20)
                    self.assertNotIn("test-token", result.stdout + result.stderr)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    portable = self.root / "unpacked"
                    subprocess.run([sys.executable, "-I", SCRIPT.with_name("transfer-bundle.py"),
                                    "unpack", bundle, portable], check=True, timeout=20)
                    with closing(sqlite3.connect(portable / "database.sqlite")) as exported:
                        self.assert_rows(exported)
                    with tarfile.open(portable / "wp-content.tar.gz") as archive:
                        self.assertEqual(archive.extractfile("wp-content/uploads/fonts/test.woff2").read(), font)
                    with self.assertRaisesRegex(ValueError, "empty destination"):
                        transfer.load_bunny(source, schema, counts, endpoint, token)
                self.assertEqual(len(commits), 1)
                self.assert_rows(database)
            finally:
                server.shutdown()
                thread.join()

    def test_the_copy_out_of_bunny_keeps_a_text_that_is_not_utf8(self):
        # pagefeather#5166: in a value and in a key that pages, beside an integer key, over three pages.
        schema = "CREATE TABLE t (k PRIMARY KEY, v TEXT, b BLOB, n) WITHOUT ROWID"
        source = sqlite3.connect(":memory:")
        self.addCleanup(source.close)
        source.execute(schema)
        for i in range(125):
            source.execute("INSERT INTO t VALUES (CAST(? AS TEXT), CAST(? AS TEXT), ?, ?)",
                           (b"k%03d\xc3" % i, b"v\xff\x00" if i % 2 else b"", b"\x00\xff" if i % 3 else b"", None))
            source.execute("INSERT INTO t VALUES (?, ?, ?, ?)", (i, "stored \ufffd", None, i / 3))

        def encode(item):
            if item is None:
                return {"type": "null"}
            if isinstance(item, int):
                return {"type": "integer", "value": str(item)}
            if isinstance(item, float):
                return {"type": "float", "value": item}
            if isinstance(item, bytes):
                return {"type": "blob", "base64": base64.b64encode(item).decode("ascii").rstrip("=")}
            return {"type": "text", "value": item}

        def pipeline(statements):
            results = []
            for statement in statements:
                sql, args = (statement, []) if isinstance(statement, str) else statement
                cursor = source.execute(sql, [transfer.bunny_value(arg) for arg in args])
                results.append([[encode(item) for item in row] for row in cursor])
            return results

        copy = sqlite3.connect(":memory:")
        self.addCleanup(copy.close)
        copy.execute(schema)
        transfer.copy_bunny_table(pipeline, copy, "t")
        stored = "SELECT typeof(k), hex(k), typeof(v), hex(v), typeof(b), hex(b), typeof(n), n FROM t ORDER BY k"
        self.assertEqual(copy.execute(stored).fetchall(), source.execute(stored).fetchall())


if __name__ == "__main__":
    unittest.main()
