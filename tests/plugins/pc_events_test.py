#!/usr/bin/env python3
"""Offline tests of the live event reader (#1649 item 4). No live call, no token.
    python3 -I tests/plugins/pc_events_test.py
The replies are FIXTURES in the shape deploy/doctor-lib/tests/doctor-test.py uses (measured live by an earlier sprint,
2026-11-15, doctor-lib/facts.py). They are not recordings of a pc1202 site: nothing here proves a live site answers so."""
import http.server, json, os, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pc_events as E  # noqa: E402
import pc_lib as P  # noqa: E402
import pc_run as RUN  # noqa: E402

FX = os.path.join(HERE, "pc-events-fixtures")
fails = 0


def check(name, got, want):
    global fails
    if got == want:
        print("  ok   " + name)
    else:
        print("  FAIL %s: got %r, want %r" % (name, got, want))
        fails += 1


def raises_class(name, fn, why):
    try:
        fn()
    except E.ReaderError as e:
        check(name, str(e), why)
        return
    check(name, "no error", why)


def fx(name):
    return json.load(open(os.path.join(FX, name + ".json")))


class Api:
    def __init__(self, *replies):
        self.replies, self.bodies = list(replies), []

    def query(self, body):
        self.bodies.append(body)
        r = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        return r


T0, T1 = 1763200000000, 1763200060000
SVC = "site-pc1202a"

api = Api(fx("events-ok")["result"])
got = E.read_window(api, SVC, T0, T1)
check("rows become dicts of the line's own fields plus ts, oldest first", [(e["m"], e["ts"]) for e in got], [("php-fatal", T0 + 1000), ("statement-failure", T0 + 2000), ("isolate-reset", T0 + 3000)])
check("  the fields of a line are kept (the key is m)", (got[0]["file"], got[0]["line"]), ("/app/wp-content/plugins/pc-known-bad/pc-known-bad.php", 25))
check("  a text line, a row outside the window, a bool time and a source with no m are dropped", len(got), 3)
b = api.bodies[0]
check("the request is a read: view events, the window in ms, one dataset", (b["view"], b["timeframe"], b["parameters"]["datasets"]), ("events", {"from": T0, "to": T1}, ["cloudflare-workers"]))
fl = {(f["key"], f["operation"], f["value"]) for f in b["parameters"]["filters"]}
check("  filters: our service, console lines, a line with an m field (a bare key, never source.m)", fl, {("$metadata.service", "eq", SVC), ("$metadata.type", "eq", "cf-worker"), ("m", "exists", "")})
check("  no filter or group names source.m", "source.m" in json.dumps(b), False)

check("  a bool time is dropped even when the window includes 1 (the earlier boot line is in, so 4)", len(E.read_window(Api(fx("events-ok")["result"]), SVC, 0, T1)), 4)
check("an empty window is an empty list, not an error", E.read_window(Api(fx("events-empty")["result"]), SVC, T0, T1), [])
raises_class("a failed query is a ReaderError, never an empty window", lambda: E.read_window(Api(None), SVC, T0, T1), "query-failed")
raises_class("a reply of another shape is a ReaderError", lambda: E.read_window(Api({"calculations": []}), SVC, T0, T1), "unexpected-shape")
raises_class("a reply with events not a list is a ReaderError", lambda: E.read_window(Api({"events": {"events": "x"}}), SVC, T0, T1), "unexpected-shape")
full = {"events": {"events": [{"timestamp": T0 + i, "source": {"m": "boot"}} for i in range(E.ROW_LIMIT)]}}
raises_class("a reply that hit the row limit is a ReaderError (a truncated window is not a window)", lambda: E.read_window(Api(full), SVC, T0, T1), "row-limit")

logs = []
fn = E.live_events_fn(Api(None), SVC, logs.append)
check("live_events_fn: a ReaderError is an empty window, said by class name", (fn(T0, T1), logs), ([], ["event reader: query-failed"]))
check("  and alive is False", fn.alive(T0, T1), False)
cnt = lambda n: {"calculations": [{"alias": "n", "aggregates": [{"value": n, "count": n}]}]}
check("alive: rows in the window", E.live_events_fn(Api(cnt(4)), SVC).alive(T0, T1), True)
check("alive: none in the window", E.live_events_fn(Api(cnt(0)), SVC).alive(T0, T1), False)
check("alive: the count is read from the calculations view for our service only", [f["value"] for f in (lambda a: (E.live_events_fn(a, SVC).alive(T0, T1), a.bodies[0]["parameters"]["filters"])[1])(Api(cnt(1)))], [SVC])

# the real Api over a local server: the token is in a header and nowhere else
seen = {}


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_POST(self):
        seen["path"], seen["auth"] = self.path, self.headers.get("Authorization")
        seen["body"] = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        out = json.dumps({"success": True, "result": fx("events-ok")["result"]}).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(out)


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
TOKEN = "tok-" + __import__("hashlib").sha256(b"pc1202-fake").hexdigest()[:20]  # built at run time: a fake, and no literal for a scanner to flag
env = {"PC_ACCOUNT_ID": "a" * 32, "PC_SERVICE": SVC, "PC_LOG_TOKEN": TOKEN, "PC_ALLOW_LOCAL": "1", "PC_API_BASE": "http://127.0.0.1:%d" % srv.server_address[1]}
f2 = E.from_env(env)
rows = f2(T0, T1)
check("from_env: reads through the real Api, 3 rows", len(rows), 3)
check("  the request path is the telemetry query of the account", seen["path"], "/accounts/%s/workers/observability/telemetry/query" % ("a" * 32))
check("  the token is in the Authorization header", seen["auth"], "Bearer " + TOKEN)
check("  and in no path or body", TOKEN in seen["path"] or TOKEN in seen["body"], False)
env2 = {**env, "PC_API_BASE": "https://evil.example.org", "PC_ALLOW_LOCAL": "0"}
bases = []
orig_api = E.F.Api
E.F.Api = lambda base, tok: (bases.append(base), orig_api(base, tok))[1]
try:
    E.from_env(env2)
    E.from_env({**env, "PC_API_BASE": "http://127.0.0.1:1", "PC_ALLOW_LOCAL": "0"})
finally:
    E.F.Api = orig_api
check("  a PC_API_BASE is ignored unless it is localhost under PC_ALLOW_LOCAL (the token never goes elsewhere)", [x.startswith("https://api.cloudflare.com/client/v4/accounts/") for x in bases], [True, True])
srv.shutdown()
for bad in ({**env, "PC_LOG_TOKEN": ""}, {**env, "PC_ACCOUNT_ID": "short"}, {**env, "PC_SERVICE": "a b"}, {k: v for k, v in env.items() if k != "PC_SERVICE"}):
    try:
        E.from_env(bad)
        check("from_env refuses a missing or malformed setting", "accepted", "refused")
    except ValueError as e:
        check("from_env refuses a missing or malformed setting (message holds no token)", TOKEN in str(e), False)


# the runner uses the reader's liveness: a dead reader makes a quiet `works` window `not classified`
class Stub:
    """Just enough of Site for run_plugin: one plugin that activates, answers every page, and deactivates."""
    def __init__(self):
        self.active, self.window = False, False

    def _plugins(self):
        act = "deactivate" if self.active else "activate"
        return {"code": 200, "loc": "", "body": ('<div id="wpbody-content"><tr data-slug="pz"><td><a href="plugins.php?action=%s&amp;plugin=pz&amp;_wpnonce=n">x</a></td></tr></div>' % act).encode()}

    def get(self, path):
        if path.startswith("/wp-admin/plugins.php"):
            if "action=activate" in path:
                self.active = True
            if "action=deactivate" in path:
                self.active = False
            return self._plugins()
        return {"code": 200, "loc": "", "body": b'<div id="wpbody-content">ok</div>'}

    def req(self, path, data=None, **k):
        return self.get(path)


def window(events_fn):
    row, priv = RUN.run_plugin(Stub(), {"slug": "pz", "version": "1.0", "group": "top"}, events_fn, "a", "ab96cafab127", 0)
    return row["verdict"], row["cause"], priv["alive"]


check("run_plugin with a live reader that is alive and sees no evidence: works", window(E.live_events_fn(Api(fx("events-empty")["result"], cnt(3)), SVC)), ("works", None, True))
dead = E.live_events_fn(Api(fx("events-empty")["result"], None), SVC)
check("run_plugin with a reader whose liveness read fails: not classified, never works", window(dead), ("not classified", "not classified", False))
check("run_plugin with a file reader (no .alive) keeps the old rule: no lines, not classified", window(lambda a, b: []), ("not classified", "not classified", False))

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
