#!/usr/bin/env python3
"""Offline checks of the count-based import verify (issue #165). No real object.

  python3 deploy/import/tests/count-verify-test.py

count-check.py: a full match passes; a wrong count, a table missing on the
object, each fail (naming the table); a table only on the object is ignored.
dbmove.py counts: GETs /_dbcounts and prints the {"rows":...} form a stub serves.
Exit 0 only when all pass.
"""
import importlib.util, json, os, subprocess, sys, tempfile, threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
CHECK = os.path.join(ROOT, "deploy", "import", "count-check.py")
DBMOVE = os.path.join(ROOT, "runtime", "dbmove.py")
W = tempfile.mkdtemp()
fails = 0
def ok(label, cond):
    global fails
    print(("PASS " if cond else "FAIL ") + label)
    if not cond: fails += 1

def write(name, rows):
    p = os.path.join(W, name)
    json.dump({"rows": rows}, open(p, "w"))
    return p

def run_check(sent, do):
    return subprocess.run([sys.executable, "-I", CHECK, sent, do], capture_output=True, text=True)

sent = write("sent.json", {"wp_posts": 5, "wp_postmeta": 200, "wp_options": 50})

# match
r = run_check(sent, write("do_ok.json", {"wp_posts": 5, "wp_postmeta": 200, "wp_options": 50}))
ok("match: exit 0", r.returncode == 0)
ok("match: reports the total", "every table matches" in r.stdout and "255 rows" in r.stdout)
# extra object-only table ignored
r = run_check(sent, write("do_extra.json", {"wp_posts": 5, "wp_postmeta": 200, "wp_options": 50, "_wp_undo_x": 9}))
ok("extra object-only table is ignored", r.returncode == 0)
# wrong count
r = run_check(sent, write("do_wrong.json", {"wp_posts": 5, "wp_postmeta": 199, "wp_options": 50}))
ok("wrong count: exit 1, names the table", r.returncode == 1 and "wp_postmeta" in r.stderr)
# missing table
r = run_check(sent, write("do_missing.json", {"wp_posts": 5, "wp_options": 50}))
ok("missing table: exit 1, MISSING", r.returncode == 1 and "wp_postmeta" in r.stderr and "MISSING" in r.stderr)

# #4984: the three request-frame tables are not loaded from a dump, so no comparer asks for their rows.
frames = {"_wp_frame": 2, "_WP_FRAME_R2": 1, "_wp_plugin_hold": 1}
r = run_check(write("sent_old.json", dict({"wp_posts": 5}, **frames)), write("do_new.json", {"wp_posts": 5}))
ok("an old dump with rows in the three tables matches a site with none", r.returncode == 0)

spec = importlib.util.spec_from_file_location("snapshot", os.path.join(ROOT, "deploy", "wfp", "snapshot.py"))
snapshot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(snapshot)

def ins(table, n):
    return "".join(json.dumps({"sql": 'INSERT INTO "%s" ("a") VALUES (?)' % table, "params": [i]}) + "\n" for i in range(n)).encode()

ok("part_inserts leaves the three tables out", snapshot.part_inserts(ins("wp_posts", 2) + ins("_wp_frame", 3) + ins("_WP_FRAME_R2", 1)) == {"wp_posts": 2})
said = []
ok("the final comparison does not ask for them", snapshot.counts_after("o", "t", {"wp_posts": 2}, said.append, {"wp_posts": 2, "_wp_frame": 7}) == "same")

def resend(part, live):
    """One restore pass where the answer of part 1 is lost: (result, part numbers sent)."""
    sent = []
    def post(origin, token, i, body):
        sent.append(i)
        lost = i == 1 and sent.count(1) == 1
        return (502, b"", False) if lost else (200, b'{"ok": true}', True)
    snapshot._post_part, snapshot._dbcounts = post, lambda origin, token: live
    snapshot.ENV = dict(snapshot.ENV, DBIMPORT_RETRY_DELAYS="0")
    parts = [ins("wp_posts", 1), part]
    before = [{}, {"wp_posts": 1}]
    after = [{"wp_posts": 1}, {"wp_posts": 1 + snapshot.part_inserts(part).get("wp_posts", 0)}]
    return snapshot._restore_once("o", "t", parts, before, after, said.append), sent

mixed = ins("wp_posts", 2) + ins("_wp_frame", 3)
result, sent = resend(mixed, {"wp_posts": 3})
ok("a part with real and skipped rows that was applied is not sent again", result is None and sent == [0, 1])
result, sent = resend(mixed, {"wp_posts": 1})
ok("the same part that was not applied is sent again", result is None and sent == [0, 1, 1])
result, sent = resend(ins("_wp_frame", 3), {"wp_posts": 1})
ok("a part with only skipped rows is not sent again: the pass stops, and the restore starts over", result is not None and "why" in result and sent == [0, 1])

# dbmove.py counts against a stub /_dbcounts
class H(BaseHTTPRequestHandler):
    redirect_status = None
    redirected = []

    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/redirect-target":
            self.redirected.append(self.path)
        if self.path == "/_dbcounts" and self.redirect_status is not None:
            self.send_response(self.redirect_status)
            self.send_header("Location", "/redirect-target")
            self.end_headers()
            return
        if self.path == "/_dbcounts":
            b = json.dumps({"rows": {"wp_posts": 5, "wp_postmeta": 200}, "databaseBytes": 54538240}).encode()
            self.send_response(200); self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        else:
            self.send_response(404); self.end_headers()

srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
def run_counts():
    return subprocess.run([sys.executable, "-I", DBMOVE, "counts", "http://127.0.0.1:%d" % port],
                          capture_output=True, text=True, env=dict(os.environ, SPIKE_TOKEN="t"), timeout=10)

r = run_counts()
try:
    out = json.loads(r.stdout.strip())
except Exception:
    out = None
ok("dbmove counts: GETs /_dbcounts and prints the rows form",
   r.returncode == 0 and out is not None and out.get("rows") == {"wp_posts": 5, "wp_postmeta": 200} and out.get("databaseBytes") == 54538240)

for status in (301, 302, 303, 307, 308):
    H.redirect_status = status
    H.redirected.clear()
    r = run_counts()
    ok("dbmove counts stops at HTTP %d" % status,
       r.returncode != 0 and "HTTP Error %d" % status in r.stderr and not H.redirected)
srv.shutdown()
srv.server_close()

print("%d failing check(s)" % fails)
sys.exit(fails)
