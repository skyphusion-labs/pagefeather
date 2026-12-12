"""Minimal loopback implementation of the SQL pipeline used by the Deno smoke test."""
import base64
from hashlib import blake2b
from http.server import BaseHTTPRequestHandler, HTTPServer
from hmac import compare_digest
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys


def decode(value):
    kind = value["type"]
    if kind == "null":
        return None
    if kind == "blob":
        return base64.b64decode(value["base64"] + "===")
    if kind == "integer":
        return int(value["value"])
    return value["value"]


def encode(value):
    if value is None:
        return {"type": "null"}
    if isinstance(value, bytes):
        return {"type": "blob", "base64": base64.b64encode(value).decode().rstrip("=")}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    return {"type": "text", "value": value}


def authorize(action, *_args):
    if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH):
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def handler_for(path, token, profile=None):
    sessions = {}
    profile_key = secrets.token_bytes(32)
    authorization = b"Bearer " + token.encode("ascii")

    def record(requests):
        # Only the synthetic smoke fixture uses this. Retain option names to
        # identify prefetch candidates. Omit option values and session tokens.
        entries = []
        for item in requests:
            if item["type"] == "close":
                entries.append({"shape": "CLOSE"})
                continue
            stmt = item["stmt"]
            sql = stmt["sql"]
            shape = re.sub(r"'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b", "?", sql)
            shape = " ".join(shape.split())
            identity = blake2b(
                json.dumps([sql, stmt.get("args", [])]).encode(), key=profile_key, digest_size=12
            ).hexdigest()
            entry = {"shape": shape, "identity": identity}
            if shape.lower().startswith("select `option_value` from `wp_options` where `option_name` = ?"):
                args = stmt.get("args", [])
                literal = re.search(r"`option_name`\s*=\s*'([A-Za-z_][A-Za-z0-9_-]{0,79})'", sql, re.I)
                name = literal[1] if literal else args[0].get("value", "") if args and args[0].get("type") == "text" else ""
                if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]{0,79}", name):
                    entry["option_name"] = name
            if "_wp_sqlite_mysql_information_schema_" in shape.lower():
                args = stmt.get("args", [])
                if len(args) == 2 and args[1].get("type") == "text":
                    name = args[1].get("value", "")
                    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,79}", name):
                        entry["schema_table"] = name
            entries.append(entry)
        with profile.open("a", encoding="utf-8") as out:
            print(json.dumps(entries), file=out)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.headers.get_all("Host") != [f"127.0.0.1:{self.server.server_port}"]:
                self.send_error(421)
                return
            if self.path != "/v2/pipeline":
                self.send_error(404)
                return
            credentials = self.headers.get_all("Authorization", [])
            if len(credentials) != 1 or not compare_digest(credentials[0].encode(), authorization):
                self.send_error(401)
                return
            if self.headers.get_content_type() != "application/json":
                self.send_error(415)
                return
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 32 * 1024 * 1024:
                self.send_error(413)
                return
            body = json.loads(self.rfile.read(length))
            baton = body.get("baton")
            connection = sessions.pop(baton, None)
            if baton and connection is None:
                self.send_error(400, "Unknown SQL session")
                return
            if connection is None:
                connection = sqlite3.connect(path, isolation_level=None)
                connection.set_authorizer(authorize)

            results = []
            for item in body["requests"]:
                kind = item["type"]
                response = {"type": kind}
                try:
                    if kind == "close":
                        connection.close()
                        connection = None
                    elif kind == "execute" and connection is not None:
                        stmt = item["stmt"]
                        # The authenticated smoke-test client supplies the statement.
                        cursor = connection.execute(stmt["sql"], [decode(arg) for arg in stmt.get("args", [])])
                        rows = cursor.fetchall()
                        response["result"] = {
                            "cols": [{"name": column[0]} for column in cursor.description or ()],
                            "rows": [[encode(value) for value in row] for row in rows],
                            "affected_row_count": max(0, cursor.rowcount),
                            "last_insert_rowid": (
                                str(cursor.lastrowid)
                                if cursor.rowcount > 0 and stmt["sql"].lstrip().upper().startswith(("INSERT", "REPLACE"))
                                else None
                            ),
                        }
                    else:
                        raise sqlite3.OperationalError("Unsupported pipeline operation")
                    results.append({"type": "ok", "response": response})
                except (sqlite3.Error, ValueError) as error:
                    results.append({"type": "error", "error": {"message": str(error)}})

            baton = None
            if connection is not None:
                baton = secrets.token_hex(16)
                sessions[baton] = connection
            if profile is not None:
                record(body["requests"])
            payload = json.dumps({"baton": baton, "base_url": None, "results": results}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    return Handler


if __name__ == "__main__":
    token = os.environ.get("PAGEFEATHER_DENO_SQL_TOKEN", "")
    if not re.fullmatch("[a-f0-9]{64}", token):
        raise SystemExit("A local SQL fixture token is required")
    profile = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    with HTTPServer(("127.0.0.1", 0), handler_for(sys.argv[1], token, profile)) as server:
        print(server.server_port, flush=True)
        server.serve_forever()
