#!/usr/bin/env python3
"""A stand-in for a kind a site's /_sqlimport and /_ocversions, for sample-store-mysql-client-test.sh.

  fake-site.py <log-file>   prints the port, serves until killed, appends "METHOD path-and-query token-seen" per request.
"""
import http.server
import json
import sys

log = sys.argv[1]


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, o, code=200):
        b = json.dumps(o).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def note(self):
        n = int(self.headers.get("content-length") or 0)
        self.rfile.read(n)
        with open(log, "a") as f:
            f.write(f"{self.command} {self.path} token={'yes' if self.headers.get('x-spike-token') else 'no'}\n")

    def do_GET(self):
        self.note()
        if "counts=1" in self.path:
            self.reply({"ok": True, "tables": {"wp_a": {"rows": 1}}})
        elif "op=status" in self.path:
            self.reply({"ok": True, "complete": True})
        else:
            self.reply({"ok": False}, 404)

    def do_POST(self):
        self.note()
        if "/_ocversions" in self.path and "op=install" in self.path:
            self.reply({"ok": True, "versioned": True})
        else:
            # any other POST (a bulk load, replace=1) is what the kind a client path must NOT send
            self.reply({"ok": False, "error": "unexpected"}, 400)


s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
