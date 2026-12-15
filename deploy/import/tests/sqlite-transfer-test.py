#!/usr/bin/env python3
"""Test the portable SQLite file, a D1 command stand-in and Bunny's HTTP pipeline."""
from contextlib import closing
import gzip
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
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

    def test_bunny_pipeline_verifies_then_commits_and_refuses_a_populated_database(self):
        database = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
        self.addCleanup(database.close)
        commits = []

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
                    sql = call["stmt"]["sql"]
                    try:
                        cursor = database.execute(sql)
                        if sql == "COMMIT":
                            commits.append(sql)
                        rows = [[{"value": str(item)} for item in row] for row in cursor]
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
                    with self.assertRaisesRegex(ValueError, "empty destination"):
                        transfer.load_bunny(source, schema, counts, endpoint, token)
                self.assertEqual(len(commits), 1)
                self.assert_rows(database)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
