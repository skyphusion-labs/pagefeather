#!/usr/bin/env python3
"""A stand-in for the Cloudflare API and for one namespace site's operator gate, for sample-store-sources-test.sh.

  fake-registry.py <state dir>   prints the port, serves until killed.

Cloudflare API (Bearer cf-test-token, account acct1, KV map kv1 = 32 x "1", namespace wp-wfp):
  GET  /client/v4/accounts/acct1/storage/kv/namespaces/<kv>/values/<host>   the file <dir>/entry.<host>, else 404
  GET  /client/v4/accounts/acct1/workers/subdomain                           {"result": {"subdomain": "acme"}}
  PUT  /client/v4/accounts/acct1/workers/dispatch/namespaces/wp-wfp/scripts/<script>/secrets
       logs "put <script> <name>" to <dir>/put.log (never the value) and keeps the body in <dir>/put.body
The site (any other path): GET /_sqlimport?info=1 and GET /_dbcounts answer 200 only when x-spike-token equals the
file <dir>/current (the token the site accepts), else 403 "forbidden". Each is logged to <dir>/probe.log as
"<path> <ok|bad>". The scenario is read from <dir>/scenario on every request:
  ok            a PUT of SPIKE_TOKEN takes effect at once
  slow          the PUT takes effect after three more probes (a version that is not live yet)
  never         the PUT answers 200 and never takes effect
  put-refused   the PUT answers 403
"""
import http.server
import json
import os
import re
import sys

D = sys.argv[1]


HOST_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$")
FIXED = {"current", "pending", "pending_n", "scenario", "put.log", "put.body", "probe.log"}


def safe_name(name):
    """A state file is one of the fixed names, or entry.<host> with a host of letters, digits, hyphens and dots (no
    empty label, so no ".." and no slash). Anything else never becomes a path."""
    if name in FIXED:
        return name
    if name.startswith("entry.") and len(name) < 270 and HOST_RE.match(name[6:]):
        return name
    raise ValueError("bad state name")


def rd(name, default=""):
    try:
        return open(os.path.join(D, safe_name(name))).read()
    except (OSError, ValueError):
        return default


def wr(name, text):
    with open(os.path.join(D, safe_name(name)), "w") as f:
        f.write(text)


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json"):
        b = body if isinstance(body, bytes) else (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def authed(self):
        return self.headers.get("authorization") == "Bearer cf-test-token"

    def do_GET(self):
        p = self.path
        if p.startswith("/client/v4/"):
            if not self.authed():
                return self.send(403, {"success": False, "errors": [{"code": 10000, "message": "auth"}]})
            if p.endswith("/workers/subdomain"):
                return self.send(200, {"success": True, "result": {"subdomain": "acme"}})
            if "/storage/kv/namespaces/" + "1" * 32 + "/values/" in p:
                host = p.rsplit("/", 1)[1]
                e = rd("entry." + host, None)
                if e is None:
                    return self.send(404, {"success": False, "errors": [{"code": 10009, "message": "key not found"}]})
                return self.send(200, e)
            return self.send(404, {"success": False})
        if p.startswith("/_sqlimport?info=1") or p.startswith("/_dbcounts"):
            ok = self.headers.get("x-spike-token") == rd("current") and rd("current") != ""
            with open(os.path.join(D, "probe.log"), "a") as f:
                f.write("%s %s\n" % (p, "ok" if ok else "bad"))
            if rd("scenario") == "slow" and rd("pending"):
                n = int(rd("pending_n", "3")) - 1
                wr("pending_n", str(n))
                if n <= 0:
                    wr("current", rd("pending"))
                    wr("pending", "")
            if ok:
                return self.send(200, {"ok": True, "prefix": "wp_"})
            return self.send(403, "forbidden", "text/plain")
        return self.send(404, "not found", "text/plain")

    def do_PUT(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n)
        p = self.path
        if not self.authed():
            return self.send(403, {"success": False, "errors": [{"code": 10000, "message": "auth"}]})
        prefix = "/client/v4/accounts/acct1/workers/dispatch/namespaces/wp-wfp/scripts/"
        if p.startswith(prefix) and p.endswith("/secrets"):
            script = p[len(prefix):-len("/secrets")]
            try:
                body = json.loads(raw)
            except ValueError:
                return self.send(400, {"success": False})
            with open(os.path.join(D, "put.log"), "a") as f:
                f.write("put %s %s %s\n" % (script, body.get("name"), body.get("type")))
            wr("put.body", body.get("text", ""))
            sc = rd("scenario") or "ok"
            if sc == "put-refused":
                return self.send(403, {"success": False, "errors": [{"code": 10000, "message": "no"}]})
            if body.get("name") == "SPIKE_TOKEN":
                if sc == "ok":
                    wr("current", body.get("text", ""))
                elif sc == "slow":
                    wr("pending", body.get("text", ""))
                    wr("pending_n", "3")
            return self.send(200, {"success": True, "result": {"name": body.get("name"), "type": "secret_text"}})
        return self.send(404, {"success": False})


s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
