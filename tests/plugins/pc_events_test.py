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
cnt = lambda n: {"calculations": [{"alias": "n", "aggregates": [{"value": n, "count": n}]}]}
NROWS = len(fx("events-ok")["result"]["events"]["events"])  # rows the API returned, counted before we drop any

api = Api(fx("events-ok")["result"], cnt(NROWS))
got = E.read_window(api, SVC, T0, T1)
check("rows become dicts of the line's own fields plus ts, oldest first", [(e["m"], e["ts"]) for e in got], [("php-fatal", T0 + 1000), ("statement-failure", T0 + 2000), ("isolate-reset", T0 + 3000)])
check("  the fields of a line are kept (the key is m)", (got[0]["file"], got[0]["line"]), ("/app/wp-content/plugins/pc-known-bad/pc-known-bad.php", 25))
check("  a text line, a row outside the window, a bool time and a source with no m are dropped", len(got), 3)
b = api.bodies[0]
check("the request is a read: view events, the window in ms, one dataset", (b["view"], b["timeframe"], b["parameters"]["datasets"]), ("events", {"from": T0, "to": T1}, ["cloudflare-workers"]))
fl = {(f["key"], f["operation"], f["value"]) for f in b["parameters"]["filters"]}
check("  filters: our service, console lines, a line with an m field (a bare key, never source.m)", fl, {("$metadata.service", "eq", SVC), ("$metadata.type", "eq", "cf-worker"), ("m", "exists", "")})
check("  no filter or group names source.m", "source.m" in json.dumps(b), False)

check("  a bool time is dropped even when the window includes 1 (the earlier boot line is in, so 4)", len(E.read_window(Api(fx("events-ok")["result"], cnt(NROWS)), SVC, 0, T1)), 4)
check("  the count is read for the same window and the same filters as the rows", (api.bodies[1]["view"], api.bodies[1]["timeframe"], sorted((f["key"], f["operation"]) for f in api.bodies[1]["parameters"]["filters"])),
      ("calculations", {"from": T0, "to": T1}, sorted((f["key"], f["operation"]) for f in b["parameters"]["filters"])))
check("an empty window is an empty list, not an error", E.read_window(Api(fx("events-empty")["result"], cnt(0)), SVC, T0, T1), [])
raises_class("fewer rows than the count is a ReaderError (a short read; RV-1655 B1)", lambda: E.read_window(Api(fx("events-ok")["result"], cnt(900)), SVC, T0, T1), "short-read")
raises_class("a count that cannot be read is a ReaderError", lambda: E.read_window(Api(fx("events-ok")["result"], None), SVC, T0, T1), "count-failed")
raises_class("a reply that is not an object is a ReaderError, not a crash (N1)", lambda: E.read_window(Api([1, 2]), SVC, T0, T1), "unexpected-shape")
raises_class("a count reply of another shape is a ReaderError (N1)", lambda: E.read_window(Api(fx("events-empty")["result"], [1]), SVC, T0, T1), "unexpected-shape")
raises_class("a failed query is a ReaderError, never an empty window", lambda: E.read_window(Api(None), SVC, T0, T1), "query-failed")
raises_class("a reply of another shape is a ReaderError", lambda: E.read_window(Api({"calculations": []}), SVC, T0, T1), "unexpected-shape")
raises_class("a reply with events not a list is a ReaderError", lambda: E.read_window(Api({"events": {"events": "x"}}), SVC, T0, T1), "unexpected-shape")
full = {"events": {"events": [{"timestamp": T0 + i, "source": {"m": "boot"}} for i in range(E.ROW_LIMIT)]}}
raises_class("a reply that hit the row limit is a ReaderError (a truncated window is not a window)", lambda: E.read_window(Api(full), SVC, T0, T1), "row-limit")

logs = []
fn = E.live_events_fn(Api(None), SVC, logs.append)
raises_class("live_events_fn: a failed read raises, said by class name", lambda: fn(T0, T1), "query-failed")
check("  the class name is logged", logs, ["event reader: query-failed"])
check("ReaderError in pc_events is the class pc_run catches", E.ReaderError is P.ReaderError, True)
raises_class("seen_since: a failed count raises", lambda: E.live_events_fn(Api(None), SVC).seen_since(T0, T1), "count-failed")
_ap = Api(cnt(7))
_lv = E.live_events_fn(_ap, SVC)
check("RV9 M6: the live reader has seen_since AND count_before (a reader without count_before is refused by pc_run, never read marker-only)", (hasattr(_lv, "seen_since"), hasattr(_lv, "count_before")), (True, True))
check("RV9 M6: count_before counts OUR console lines (an m field) in exactly [t0, t1]", (_lv.count_before(T0, T1), _ap.bodies[0]["timeframe"], ("m", "exists") in [(f["key"], f["operation"]) for f in _ap.bodies[0]["parameters"]["filters"]]), (7, {"from": T0, "to": T1}, True))
check("seen_since: rows at or after the marker", E.live_events_fn(Api(cnt(4)), SVC).seen_since(T0, T1), True)
check("seen_since: none after the marker", E.live_events_fn(Api(cnt(0)), SVC).seen_since(T0, T1), False)
check("seen_since: the count is for our service only, from the marker to the end", [(f["value"], b["timeframe"]) for b in [(lambda a: (E.live_events_fn(a, SVC).seen_since(T0 + 5, T1), a.bodies[0])[1])(Api(cnt(1)))] for f in b["parameters"]["filters"]], [(SVC, {"from": T0 + 5, "to": T1})])

# the real Api over a local server: the token is in a header and nowhere else
seen = {}


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_POST(self):
        seen["path"], seen["auth"] = self.path, self.headers.get("Authorization")
        seen["body"] = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        res = cnt(NROWS) if '"calculations"' in seen["body"] else fx("events-ok")["result"]  # the rows, and the count of the same window
        out = json.dumps({"success": True, "result": res}).encode()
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
bases = []
orig_api = E.F.Api
E.F.Api = lambda base, tok: (bases.append(base), orig_api(base, tok))[1]
try:
    for extra in ({"PC_API_BASE": "https://evil.example.org", "PC_ALLOW_LOCAL": "0"}, {"PC_API_BASE": "http://127.0.0.1:1", "PC_ALLOW_LOCAL": "0"},
                  {"PC_API_BASE": "http://127.0.0.1:1@other.example", "PC_ALLOW_LOCAL": "1"}, {"PC_API_BASE": "http://other.example/127.0.0.1:1", "PC_ALLOW_LOCAL": "1"},
                  {"PC_API_BASE": "http://127.0.0.1.other.example:1", "PC_ALLOW_LOCAL": "1"}, {"PC_API_BASE": "http://127.0.0.1", "PC_ALLOW_LOCAL": "1"}, {"PC_API_BASE": "https://127.0.0.1:1", "PC_ALLOW_LOCAL": "1"}):
        E.from_env({**env, **extra})
    E.from_env(env)
finally:
    E.F.Api = orig_api
check("  a PC_API_BASE is ignored unless its HOST is 127.0.0.1 under PC_ALLOW_LOCAL (the token never goes elsewhere; a user part, a lookalike host and a prefix do not pass)",
      [x.startswith("https://api.cloudflare.com/client/v4/accounts/") for x in bases], [True] * 7 + [False])
srv.shutdown()
# a redirect is not followed, so the Authorization header never leaves for another host (RV-1655 N3)
hit = {}


class Dest(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_POST(self):
        hit["auth"] = self.headers.get("Authorization")
        self.send_response(200); self.end_headers(); self.wfile.write(b"{}")

    def do_GET(self):  # urllib turns a 302 on a POST into a GET and keeps the headers
        hit["auth"] = self.headers.get("Authorization")
        self.send_response(200); self.end_headers(); self.wfile.write(b"{}")


dest = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Dest)
threading.Thread(target=dest.serve_forever, daemon=True).start()


class Redir(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(302); self.send_header("Location", "http://127.0.0.1:%d/x" % dest.server_address[1]); self.end_headers()


red = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redir)
threading.Thread(target=red.serve_forever, daemon=True).start()
r = E.F.Api("http://127.0.0.1:%d" % red.server_address[1], TOKEN).query({"x": 1})
check("facts.Api: a redirect is an error answer, and the second host never sees the token", (r, hit.get("auth")), (None, None))
red.shutdown(); dest.shutdown()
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
        return {"code": 200, "loc": "", "body": ('<div id="wpbody-content"><tr data-slug="name-of-pz" data-plugin="pz/pz.php"><td><a href="plugins.php?action=%s&amp;plugin=pz&amp;_wpnonce=n">x</a></td></tr></div>' % act).encode()}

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


EMPTY = fx("events-empty")["result"]
check("run_plugin with a live reader that is alive and sees no evidence: works", window(E.live_events_fn(Api(cnt(3), EMPTY, cnt(0)), SVC)), ("works", None, True))
dead = E.live_events_fn(Api(None, EMPTY, cnt(0)), SVC)  # READER-LAG: the liveness read goes FIRST, then the window rows and their count
a_ = Api(cnt(3), EMPTY, cnt(0))
rowx, privx = RUN.run_plugin(Stub(), {"slug": "pz", "version": "1.0", "group": "top"}, E.live_events_fn(a_, SVC), "a", "ab96cafab127", 0)
check("the liveness count is read from the end marker, not from the window start", a_.bodies[0]["timeframe"]["from"], privx["tm"])
check("run_plugin with a reader whose liveness read fails: not classified, never works", window(dead), ("not classified", "not classified", False))
check("run_plugin with a reader that saw no row after the marker (the log is late): not classified", window(E.live_events_fn(Api(cnt(0), EMPTY, cnt(0)), SVC)), ("not classified", "not classified", False))
check("run_plugin with a file reader (no .seen_since): no line at or after the marker, not classified", window(lambda a, b: []), ("not classified", "not classified", False))
# RV-1655 B1: a window that holds a php-fatal and whose events read fails in any way, with a good liveness read, is NOT works
FATAL = {"events": {"events": [{"timestamp": 1, "source": {"m": "php-fatal", "file": "/app/x.php", "line": 3}}]}}
BIG = {"events": {"events": [{"timestamp": 1, "source": {"m": "php-fatal"}}] + [{"timestamp": 2, "source": {"m": "boot"}} for _ in range(E.ROW_LIMIT)]}}
for name, evreply, cntreply in (("the events read fails", None, cnt(1)), ("the row limit is hit", BIG, cnt(1001)), ("the reply is of another shape", {"calculations": []}, cnt(1)),
                                ("the rows read are fewer than the count", FATAL, cnt(900)), ("the count read fails", FATAL, None)):
    for lo in (0,):
        r = window(E.live_events_fn(Api(cnt(5), evreply, cntreply), SVC))
        check("a php-fatal window where %s and the liveness read is good: not classified, never works (B1)" % name, r[0] in ("not classified", "breaks") and r[0] != "works" and r[2] is False, True)
good = lambda a, b: [{"m": "php-fatal", "ts": a}]
good.seen_since = lambda tm, t1: True
check("  the control for the same stub: a good read of a php-fatal, with the log seen after the marker, is breaks", window(good)[:1], ("breaks",))

# RULING PC-CLOCK: find_marker returns the LOG time of the request whose path holds the token (the newest row of that request), None while no row has it
MK = {"events": {"events": [
    {"timestamp": T0 + 10, "source": {"m": "perf", "path": "/pc-start-abc123/"}}, {"timestamp": T0 + 12, "source": {"m": "req", "path": "/pc-start-abc123/"}},
    {"timestamp": T0 + 4, "source": {"m": "frame-open", "by": "REPLACE wp_options"}}, {"timestamp": T0 + 500, "source": {"m": "req", "path": "/wp-admin/plugins.php"}}]}}
check("find_marker: the log time of the marker request's own rows (path holds the token), not of any other row", E.find_marker(Api(MK, cnt(4)), SVC, "pc-start-abc123", T0, T1), T0 + 12)
check("  no row has the token yet: None (the poll waits, it never guesses)", E.find_marker(Api(MK, cnt(4)), SVC, "pc-end-zzz", T0, T1), None)
raises_class("  a failed read is a ReaderError, not None", lambda: E.find_marker(Api(None, cnt(1)), SVC, "pc-start-abc123", T0, T1), "query-failed")
check("  the live reader has find_marker (RULING PC-CLOCK)", hasattr(E.live_events_fn(Api(MK, cnt(4)), SVC), "find_marker"), True)
check("  and it finds the marker through the same read_window the window uses", E.live_events_fn(Api(MK, cnt(4)), SVC).find_marker("pc-start-abc123", T0, T1), T0 + 12)
for path in ("/pc-end-zzz-more/", "/prefix/pc-end-zzz/", "/?next=/pc-end-zzz/"):
    other = {"events": {"events": [{"timestamp": T0 + 12, "source": {"m": "req", "path": path}}]}}
    check("a different path cannot close the window: " + path,
          E.find_marker(Api(other, cnt(1)), SVC, "pc-end-zzz", T0, T1), None)
# the newest row of the request is the marker time: a find_marker that takes the OLDEST (min) must read RED here (a mutant, loaded from the real source)
src = open(os.path.join(HERE, "pc_events.py")).read()
assert src.count("return max(ts) if ts else None") == 1
mod = type(sys)("pc_events_min")
mod.__dict__["__file__"] = os.path.join(HERE, "pc_events.py")
exec(compile(src.replace("return max(ts) if ts else None", "return min(ts) if ts else None"), "pc_events_min", "exec"), mod.__dict__)
check("  mutant: find_marker takes the OLDEST row (min): goes RED on the same rows", mod.find_marker(Api(MK, cnt(4)), SVC, "pc-start-abc123", T0, T1) == T0 + 12, False)

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
