#!/usr/bin/env python3
"""Copy mixed media through the Bunny Storage HTTP API shape on loopback."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from urllib.parse import unquote, urlsplit

IMP = Path(__file__).resolve().parents[1]


class BunnyMediaTest(unittest.TestCase):
    def test_move_preserves_objects_types_and_font_bytes(self):
        objects = {
            "/source/uploads/fonts/face.woff2": (b"font-data", "font/woff2"),
            "/source/uploads/2026/a.pdf": (b"pdf sample", "application/pdf"),
            "/source/uploads/2026/empty.txt": (b"", "text/plain"),
            "/source/_snapshots/private.sql.gz": (b"private", "application/gzip"),
            "/target/uploads/fonts/face.woff2": (b"old-bytes", "font/woff2"),
        }
        wrote, read = [], []

        class Storage(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def send(self, code, body=b"", mime="application/json", headers=None):
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Content-Type", mime)
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

            def path_and_zone(self):
                path = unquote(urlsplit(self.path).path)
                zone = path.split("/")[1]
                expected = {"source": "source-key", "target": "target-key"}.get(zone)
                if self.headers.get("AccessKey") != expected or expected is None:
                    self.send(403)
                    return "", ""
                return path, zone

            def do_GET(self):
                path, zone = self.path_and_zone()
                if not zone:
                    return
                read.append(path)
                if path.endswith("/"):
                    listing = {}
                    for key, (body, _) in objects.items():
                        if not key.startswith(path):
                            continue
                        first, slash, _ = key[len(path):].partition("/")
                        listing[first] = {"ObjectName": first, "IsDirectory": bool(slash),
                                          "Length": 0 if slash else len(body)}
                    self.send(200, json.dumps(list(listing.values())).encode())
                elif path not in objects:
                    self.send(404)
                else:
                    body, mime = objects[path]
                    if self.headers.get("Range"):
                        if not body:
                            self.send(416)
                        else:
                            self.send(206, body[:1], mime, {"Content-Range": f"bytes 0-0/{len(body)}"})
                    else:
                        self.send(200, body, mime)

            def do_PUT(self):
                path, zone = self.path_and_zone()
                if zone != "target":
                    if zone:
                        self.send(403)
                    return
                objects[path] = (self.rfile.read(int(self.headers["Content-Length"])), self.headers["Content-Type"])
                wrote.append(path)
                self.send(201)

        with tempfile.TemporaryDirectory() as temp, HTTPServer(("127.0.0.1", 0), Storage) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                endpoint = f"http://127.0.0.1:{server.server_port}"
                source, target = Path(temp, "source.cred"), Path(temp, "target.cred")
                for path, key in ((source, "source-key"), (target, "target-key")):
                    path.write_text(f"BUNNY_STORAGE_ACCESS_KEY={key}\n")
                    path.chmod(0o600)
                env = dict(os.environ, SRC_MEDIA_PROTOCOL="bunny", DST_MEDIA_PROTOCOL="bunny",
                           SRC_R2_ENDPOINT=endpoint, DST_R2_ENDPOINT=endpoint,
                           SRC_CRED_FILE=str(source), DST_CRED_FILE=str(target),
                           BUNNY_MEDIA_TEST_LOOPBACK_HTTP="1", R2_RETRY_S="0", JOBS="1")
                result = subprocess.run([IMP / "media-move.sh", "source", "target"],
                                        env=env, capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(len(wrote), 3)
                for path in wrote:
                    self.assertEqual(objects[path], objects[path.replace("/target/", "/source/")])
                self.assertIn("media: 0 sent, 3 already there, 0 failed", result.stdout)
                self.assertFalse(any("_snapshots" in path for path in read))
                self.assertNotIn("source-key", result.stdout + result.stderr)
                self.assertNotIn("target-key", result.stdout + result.stderr)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
