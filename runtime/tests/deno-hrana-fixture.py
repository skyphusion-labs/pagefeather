"""Minimal loopback implementation of the SQL pipeline used by the Deno smoke test."""
import base64
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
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


def handler_for(path):
    sessions = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.path != "/v2/pipeline":
                self.send_error(404)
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
            payload = json.dumps({"baton": baton, "base_url": None, "results": results}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    return Handler


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), handler_for(sys.argv[1])) as server:
        print(server.server_port, flush=True)
        server.serve_forever()
