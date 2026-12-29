#!/usr/bin/env python3
"""break_lib.login() and a lost GET of wp-login.php (#4980). The GET sets the WordPress test cookie, and without it
WordPress answers the POST with 200 and an error page. A GET that got no HTTP answer is sent again one time. An HTTP
status other than 200 fails at once. The POST is never sent again. Against a stand-in server.
Run: python3 -I runtime/tests/break-lib-login-test.py"""
import contextlib, http.server, io, os, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
PLAN = {}   # method -> answers in order: "drop" closes the connection with no answer, a number is the status; then the good one
SEEN = {"GET": 0, "POST": 0}

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def answer(self, good, body, extra=()):
        SEEN[self.command] += 1
        steps = PLAN.get(self.command)
        step = steps.pop(0) if steps else good
        if step == "drop":
            self.close_connection = True
            return
        self.send_response(step)
        for k, v in extra:
            self.send_header(k, v)
        self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def do_GET(self):
        if "rest-nonce" in self.path:
            self.send_response(200); self.send_header("content-length", "10"); self.end_headers(); self.wfile.write(b"abcdef0123")
            return
        self.answer(200, b"form", [("set-cookie", "wordpress_test_cookie=1; Path=/")])

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0); self.rfile.read(n)
        # as WordPress: no test cookie, no login
        self.answer(302 if "wordpress_test_cookie" in (self.headers.get("cookie") or "") else 200, b"")

srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
for k in ("SPIKE_TOKEN", "TURNSTILE_TEST_TOKEN"):
    os.environ.pop(k, None)
os.environ.update(B="http://127.0.0.1:%d" % srv.server_port, ADMIN_PASSWORD="x", no_proxy="*")
sys.path.insert(0, HERE)
import break_lib

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok or not detail else "  " + detail)); fails += 0 if ok else 1

def run(**plan):
    PLAN.clear(); PLAN.update(plan); SEEN.update(GET=0, POST=0)
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        try:
            break_lib.login(); failed = ""
        except AssertionError as e:
            failed = str(e)
    return failed, err.getvalue(), (SEEN["GET"], SEEN["POST"])

failed, out, seen = run(GET=["drop"])
check("a lost first GET: the login works", failed == "", failed)
check("  the GET went twice and the POST once", seen == (2, 1), str(seen))
check("  the lost GET is printed with its code and error", "GET /wp-login.php" in out and "EXC" in out and "RemoteDisconnected" in out, repr(out))
failed, out, seen = run(GET=[500])
check("a 500 GET fails and the text names the GET and its code", "GET /wp-login.php" in failed and "500" in failed, failed)
check("  nothing is sent again and no POST goes", seen == (1, 0), str(seen))
failed, out, seen = run(GET=["drop", "drop"])
check("two lost GETs fail and the text names the GET, code and error", all(w in failed for w in ("GET /wp-login.php", "EXC", "RemoteDisconnected")), failed)
check("  two GETs and no POST", seen == (2, 0), str(seen))
failed, out, seen = run(POST=["drop"])
check("a lost POST fails", "EXC" in failed, failed)
check("  the POST went once", seen == (1, 1), str(seen))
srv.shutdown()
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
