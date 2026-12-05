#!/usr/bin/env python3
"""A stand-in for GET /accounts (psi1205, #1745): python3 fake-accounts-list.py <port-file> <accounts.json>
Serves the JSON list in <accounts.json> as the Cloudflare reply (read on each request, so a test can change it), and
appends one line per request to <accounts.json>.hits. Binds 127.0.0.1 on a free port and writes it to <port-file>."""
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.dont_write_bytecode = True
PORT_FILE, DATA = sys.argv[1], sys.argv[2]


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        with open(DATA + ".hits", "a") as f:
            f.write(self.path + "\n")
        if self.path.split("?")[0] != "/accounts":
            body, code = {"success": False, "errors": [{"code": 7003, "message": "no route"}]}, 404
        else:
            with open(DATA) as f:
                lst = json.load(f)
            body, code = {"success": True, "result": lst, "result_info": {"total_count": len(lst)}, "errors": []}, 200
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *a):
        pass


srv = HTTPServer(("127.0.0.1", 0), H)
with open(PORT_FILE, "w") as f:
    f.write(str(srv.server_port))
srv.serve_forever()
