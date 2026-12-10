#!/usr/bin/env python3
"""A stand-in for the Vectorize v2 index API, for search-index-test.sh (#330).

  fake-vectorize.py <port-file> <state.json>

state.json: {"indexes": ["<name>", ...], "create_status": 200, "delete_sticks": false,
"deleted": ["<name>", ...], "delete_to_410": false, "get_status": {"<name>": <code>}, "bare_410": false,
"descs": {"<name>": "<description>"}, "vectors": {"<name>": <count>}, "hidden_get": ["<name>", ...], "marker_drop": false,
"bindings": {"<script>": [{...binding}]}, "bindings_status": 200}.
#1915: POST of a name that exists answers 409 "already exists" (as Vectorize does), and records the body's description
(not when marker_drop); GET /<name> answers {"result": {"name", "description"}}; hidden_get names answer 404 on GET
though they exist (the race: both adds read "gone", the second create meets 409); GET /<name>/info answers
{"result": {"vectorCount"}} (state "vectors", default 0); GET .../scripts/<script>/bindings answers the state's list.
A name in "deleted" answers 410 with error 3005 vectorize.index.deleted (how Vectorize v2 answers a
deleted index), or a bare 410 with no 3005 when bare_410; delete_to_410 moves a deleted index there.
GET /vectorize/v2/indexes/<n> answers 200 or 404; POST /vectorize/v2/indexes makes the index
named in the body (or answers create_status when it is not 200); DELETE removes it, unless
delete_sticks. Every write is appended to <state.json>.writes.
"""
import http.server, json, sys

port_file, state_file = sys.argv[1], sys.argv[2]


def load():
    return json.load(open(state_file))


def save(s):
    json.dump(s, open(state_file, "w"))


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body):
        b = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def name(self):
        p = self.path.split("?")[0]
        if p.endswith("/info"):
            p = p[: -len("/info")]
        return p.rsplit("/", 1)[1]

    def do_GET(self):
        s = load()
        path = self.path.split("?")[0]
        if path.endswith("/bindings"):
            script = path.rsplit("/", 2)[1]
            return self.send(s.get("bindings_status", 200), {"success": True, "result": s.get("bindings", {}).get(script, [])})
        n = self.name()
        if path.endswith("/info"):
            return self.send(200, {"success": True, "result": {"vectorCount": s.get("vectors", {}).get(n, 0)}})
        if n in s.get("hidden_get", []):
            return self.send(404, {"success": True})
        if n in s.get("get_fail_after", {}):
            # the Nth GET of the index and later ones answer 500 (state "get_fail_after": {"<name>": N}), kept in "gets"
            s.setdefault("gets", {})[n] = s.get("gets", {}).get(n, 0) + 1
            save(s)
            if s["gets"][n] > s["get_fail_after"][n]:
                return self.send(500, {"success": False})
        if n in s.get("get_status", {}):
            return self.send(s["get_status"][n], {"success": False, "errors": [{"code": 10000, "message": "Authentication error"}]})
        if n in s["indexes"]:
            return self.send(200, {"success": True, "result": {"name": n, "description": s.get("descs", {}).get(n, "")}})
        if n in s.get("deleted", []):
            if s.get("bare_410"):
                return self.send(410, {"success": False, "errors": []})
            return self.send(410, {"success": False, "errors": [{"code": 3005, "message": "vectorize.index.deleted"}]})
        return self.send(404, {"success": True})

    def log_write(self, extra=""):
        with open(state_file + ".writes", "a") as f:
            f.write("%s %s %s\n" % (self.command, self.path, extra))

    def do_POST(self):
        s = load()
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        self.log_write(json.dumps(body, sort_keys=True))
        if s.get("create_status", 200) != 200:
            return self.send(s["create_status"], {"success": False})
        if body["name"] in s["indexes"]:
            return self.send(409, {"success": False, "errors": [{"code": 1000, "message": "index already exists"}]})
        s["indexes"].append(body["name"])
        if not s.get("marker_drop"):
            s.setdefault("descs", {})[body["name"]] = body.get("description", "")
        save(s)
        return self.send(200, {"success": True, "result": {"name": body["name"]}})

    def do_DELETE(self):
        s = load()
        self.log_write()
        if not s.get("delete_sticks"):
            s["indexes"] = [i for i in s["indexes"] if i != self.name()]
            s.get("descs", {}).pop(self.name(), None)
            if s.get("delete_to_410"):
                s.setdefault("deleted", []).append(self.name())
            save(s)
        return self.send(200, {"success": True})


srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(port_file, "w").write(str(srv.server_port))
srv.serve_forever()
