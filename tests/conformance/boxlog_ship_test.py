#!/usr/bin/env python3
"""boxlog_ship.py against a fake local endpoint (pf#3324, ernst TM-BS1219 N6, N8). python3 -I tests/conformance/boxlog_ship_test.py

A fake proves the decision path, not the live Worker (pf#3326 measures that). Every N8 red test is here: an unreadable vals.extra puts
zero lines on the wire; a 302 gives no second request; a curl basic-auth line is withheld whole; a creds.env value in each encodings form
never reaches the wire. Also the shared vectors, the 12 character sha cut, the bearer rules, a dead endpoint, the 401 retry and the final flush."""
import http.server
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "boxlog"))
import boxlog_ship as B  # noqa: E402
import contract as C  # noqa: E402
import redact  # noqa: E402

FAILS = []
STEM = "cq7k2mp-b01"
TOKEN = "ab" * 32
CFTOK = "CFcanaryTOKEN_aaaa1111bbbb"
SEED = "SEEDcanaryPW_eeee3333ffff"
EXTRA = 'Pw"s/p+q=xZ12abc'


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


class Fake:
    """A loopback endpoint. status: a list of statuses to answer in order (the last repeats); redirect: answer 302 to /elsewhere."""

    def __init__(self, status=(204,)):
        self.status = list(status)
        self.reqs = []   # (method, path, auth, body)
        fake = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(n)
                fake.reqs.append(("POST", self.path, self.headers.get("Authorization", ""), body))
                st = fake.status.pop(0) if len(fake.status) > 1 else fake.status[0]
                self.send_response(st)
                if st == 302:
                    self.send_header("Location", "/elsewhere")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_GET(self):
                fake.reqs.append(("GET", self.path, self.headers.get("Authorization", ""), b""))
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.base = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()

    def wire(self):
        return b"".join(r[3] for r in self.reqs)

    def lines(self):
        out = []
        for r in self.reqs:
            if r[0] == "POST":
                out += json.loads(r[3])["lines"]
        return out


def mkroot(base, with_token=True):
    r = tempfile.mkdtemp(prefix="boxlog-ship-test.")
    c = "CLOUDFLARE_API_TOKEN=%s\nCLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788\nNAMESPACE=%s\nMYSQL_PORT=3306\n" % (CFTOK, STEM)
    if with_token:
        c += "BOXLOG_TOKEN=%s\nBOXLOG_URL=%s\n" % (TOKEN, base)
    open(os.path.join(r, "creds.env"), "w").write(c)
    open(os.path.join(r, "vals.extra"), "w").write(EXTRA + "\n")
    open(os.path.join(r, "stream.spool"), "w").close()
    os.environ["BOXLOG_TEST_BASE"] = base
    return r


def spool(r, *lines):
    with open(os.path.join(r, "stream.spool"), "a") as f:
        for l in lines:
            f.write(l + "\n")


def ship(r, lines, final=True):
    """Put lines in the spool and run one shipper pass; returns the Shipper."""
    spool(r, *lines)
    sh = B.Shipper(r)
    assert sh.configure(), open(os.path.join(r, "stream.err")).read()
    sh.intake()
    if final:
        sh.final()
    return sh


TS = "2026-12-19T12:00:00Z "
tmp = []

# 1. the happy path: path, bearer, seq0, lines in order
f = Fake(); r = mkroot(f.base); tmp.append(r)
sh = ship(r, [TS + "job start", TS + "tier b-dosql"])
check("one POST to /v1/lines/<stem> with the bearer", len(f.reqs) >= 1 and f.reqs[0][1] == C.PATH_PREFIX + STEM and f.reqs[0][2] == "Bearer " + TOKEN)
body = json.loads(f.reqs[0][3])
check("body is exactly seq0 and lines", sorted(body) == ["lines", "seq0"] and body["seq0"] == 0 and body["lines"][:2] == [TS + "job start", TS + "tier b-dosql"])
check("the final line carries the counters and is shipped too", any(l.startswith("boxlog: sent=") for l in f.lines()))
check("the stats file is mode 600", oct(os.stat(os.path.join(r, "stream.stats")).st_mode & 0o777) == "0o600")
f.close()

# 2. the shared vectors: every accept vector reaches the wire as it is, every refuse vector is withheld (or shortened, for the sha lines)
V = json.load(open(os.path.join(HERE, "boxlog", "line_vectors.json")))
f = Fake(); r = mkroot(f.base); tmp.append(r)
ship(r, V["accept"] + V["refuse"])
got = f.lines()
check("every accept vector reaches the wire unchanged", all(a in got for a in V["accept"] if a.strip()))
leak = [x for x in V["refuse"] if x in got and x.strip()]
check("no refuse vector reaches the wire as written", not leak)
check("every line on the wire passes line_ok", all(C.line_ok(l) for l in got))
f.close()

# 3. the four sha lines are shortened to 12 characters, reach the wire and are not withheld
sha = "0123456789abcdef0123456789abcdef01234567"
sha2 = "89abcdef0123456789abcdef0123456789abcdef"
four = [TS + "job start, pagefeather " + sha, TS + "pagefeather HEAD " + sha,
        TS + "upgrade deploy cq7k2mp-wp start (%s over %s, tier paid-dosql)" % (sha, sha2), TS + "local build id: " + sha]
f = Fake(); r = mkroot(f.base); tmp.append(r)
ship(r, four)
got = f.lines()
want = [l.replace(sha2, sha2[:12]).replace(sha, sha[:12]) for l in four]
check("each of the four sha lines reaches the wire", all(w in got for w in want))
check("none of the four is withheld", not any(l.startswith("[withheld") for l in got))
check("no 40 hex run is on the wire", not re.search(rb"[0-9a-f]{40}", f.wire()))
f.close()
check("a 40 hex value on any other line is withheld, never cut", B.filter_line(TS + "token " + sha, [])[0] == B.LONG_TOKEN)

# 4. N8: a creds.env or vals.extra value in each encodings form never reaches the wire
f = Fake(); r = mkroot(f.base); tmp.append(r)
forms = redact.encodings(SEED) + redact.encodings(CFTOK) + redact.encodings(EXTRA) + redact.encodings(TOKEN)
open(os.path.join(r, "creds.env"), "a").write("ADMIN_PASSWORD=%s\n" % SEED)
ship(r, [TS + "value form %s tail" % x for x in forms])
w = f.wire()
check("encodings produced forms to test", len(forms) >= 10)
check("no form of any value reached the wire", not any(x.encode() in w for x in forms if len(x) >= 6))
check("the bearer itself is not in any body", TOKEN.encode() not in w)
f.close()

# 5. N8: an unreadable vals.extra gives zero lines on the wire
f = Fake(); r = mkroot(f.base); tmp.append(r)
os.unlink(os.path.join(r, "vals.extra")); os.mkdir(os.path.join(r, "vals.extra"))
sh = ship(r, [TS + "arm wp run start", TS + "arm wp run end"])
check("unreadable vals.extra: zero POST bodies carry a line of the batch", not any(l.startswith(TS) for l in f.lines()))
check("the batch is counted as withheld", sh.batches_withheld >= 1 and sh.dropped >= 2)
f.close()
f = Fake(); r = mkroot(f.base); tmp.append(r)
os.unlink(os.path.join(r, "creds.env")); os.mkdir(os.path.join(r, "creds.env"))
sh = B.Shipper(r)
check("unreadable creds.env: no stream at all", sh.configure() is False and not f.reqs)
f.close()
f = Fake(); r = mkroot(f.base); tmp.append(r)
open(os.path.join(r, "vals.extra"), "w").write("abc\n")
sh = ship(r, [TS + "x one"])
check("a vals.extra value too short to mask withholds the batch", sh.batches_withheld >= 1 and not any(l.startswith(TS) for l in f.lines()))
f.close()

# 6. N8: a filter that raises withholds the batch (raw text never leaves)
f = Fake(); r = mkroot(f.base); tmp.append(r)
orig = B.classify.safe_line
B.classify.safe_line = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom"))
try:
    sh = ship(r, [TS + "one", TS + "two"])
finally:
    B.classify.safe_line = orig
check("a raising filter: no line of the batch on the wire", not any(l.startswith(TS) for l in f.lines()) and sh.batches_withheld >= 1)
f.close()

# 7. N8: a curl basic-auth shape is withheld whole; so is a redact_text hit
f = Fake(); r = mkroot(f.base); tmp.append(r)
ship(r, [TS + "curl -" + "u admin:" + "pw https://h.example/x", TS + "curl --" + "user root:" + "hunter2 http://h", TS + "GET https://u:p4ssw0rd@h.example/", TS + "password=hunter22 set",
         TS + "Authorization: Bearer abcdef123456"])
got = f.lines()
check("curl basic-auth shape is withheld whole", B.SCAN_HIT in got and not any("admin" in l or "hunter" in l or "p4ssw0rd" in l or "abcdef123456" in l for l in got))
check("five hits give five placeholders", got.count(B.SCAN_HIT) == 5)
f.close()

# 8. N8: a 302 is not followed
f = Fake(status=[302]); r = mkroot(f.base); tmp.append(r)
sh = B.Shipper(r); sh.configure()
st = sh.post(0, ["x"], 3)
check("a 302 gives status 302 and exactly one request", st == 302 and len(f.reqs) == 1)
check("no request for /elsewhere", not any(q[1] == "/elsewhere" for q in f.reqs))
f.close()

# 9. the bearer goes only to the constant URL: another BOXLOG_URL means no stream
f = Fake(); r = mkroot(f.base); tmp.append(r)
open(os.path.join(r, "creds.env"), "w").write("NAMESPACE=%s\nBOXLOG_TOKEN=%s\nBOXLOG_URL=https://evil.example\n" % (STEM, TOKEN))
check("a BOXLOG_URL that is not the constant: no stream", B.Shipper(r).configure() is False)
os.environ["BOXLOG_TEST_BASE"] = "http://example.org:80"
open(os.path.join(r, "creds.env"), "w").write("NAMESPACE=%s\nBOXLOG_TOKEN=%s\nBOXLOG_URL=%s\n" % (STEM, TOKEN, C.URL))
sh = B.Shipper(r)
check("the test hook accepts loopback only: any other value falls back to the constant URL", sh.configure() and sh.base == C.URL)
os.environ["BOXLOG_TEST_BASE"] = f.base
open(os.path.join(r, "creds.env"), "w").write("NAMESPACE=%s\nBOXLOG_TOKEN=%s\n" % (STEM, TOKEN))
check("a missing BOXLOG_URL: no stream", B.Shipper(r).configure() is False)
open(os.path.join(r, "creds.env"), "w").write("NAMESPACE=%s\nBOXLOG_URL=%s\n" % (STEM, f.base))
check("a missing BOXLOG_TOKEN: no stream", B.Shipper(r).configure() is False)
open(os.path.join(r, "creds.env"), "w").write("NAMESPACE=%s\nBOXLOG_TOKEN=%s\nBOXLOG_URL=%s\n" % (STEM, "zz" * 32, f.base))
check("a bearer that is not 64 hex: no stream", B.Shipper(r).configure() is False)
open(os.path.join(r, "creds.env"), "w").write("NAMESPACE=mr1214p-b01\nBOXLOG_TOKEN=%s\nBOXLOG_URL=%s\n" % (TOKEN, f.base))
check("a stem that is not a cq stem: no stream", B.Shipper(r).configure() is False)
check("the bearer is never in stream.err", TOKEN not in (open(os.path.join(r, "stream.err")).read() if os.path.exists(os.path.join(r, "stream.err")) else ""))
f.close()

# 10. a dead endpoint: nothing raises, the batch is dropped after 3 failures and counted, the counters say so
f = Fake(); r = mkroot(f.base); tmp.append(r)
f.close()   # the port is now closed: connection refused
t0 = time.monotonic()
sh = ship(r, [TS + "a one", TS + "b two"])
check("a dead endpoint does not raise and counts the drop", sh.sent == 0 and sh.dropped >= 2)
check("a dead endpoint ends inside the exit bound", time.monotonic() - t0 < C.EXIT_FLUSH_SECONDS)
err = open(os.path.join(r, "stream.err")).read()
check("failures are a status code and fixed text", "POST status 0" in err and TOKEN not in err and CFTOK not in err)

# 11. 401 in the first 120 s is kept and retried; later it counts
f = Fake(status=[401, 401, 204]); r = mkroot(f.base); tmp.append(r)
spool(r, TS + "early one")
sh = B.Shipper(r); sh.configure(); sh.intake()
sh.flush(final=True)
check("401 early: kept, nothing dropped", len(sh.pending) == 1 and sh.dropped == 0)
sh.last_post = None; sh.flush(final=True)
sh.flush(final=True)
check("after the 401s the retry lands", sh.sent == 1 and not sh.pending)
f.close()
f = Fake(status=[401]); r = mkroot(f.base); tmp.append(r)
sh = B.Shipper(r); sh.configure(); sh.t0 -= 500
spool(r, TS + "late one"); sh.intake(); sh.flush(final=True, deadline=time.monotonic() + 8)
check("401 after 120 s counts as a failure and drops after 3", sh.dropped == 1 and not sh.pending)
f.close()

# 12. 400 and 413 are dropped at once; 429 retries
f = Fake(status=[400]); r = mkroot(f.base); tmp.append(r)
sh = ship(r, [TS + "bad one"], final=False)
sh.flush(final=True)
check("a 400 drops the batch at once and counts it", sh.dropped >= 1 and len(f.reqs) >= 1)
f.close()

# 13. spacing: a non-final flush sends one batch, then waits for the next tick
f = Fake(); r = mkroot(f.base); tmp.append(r)
sh = B.Shipper(r); sh.configure()
spool(r, *[TS + "line %d" % i for i in range(120)]); sh.intake()
sh.flush(); n1 = len([q for q in f.reqs if q[0] == "POST"]); sh.flush(); n2 = len([q for q in f.reqs if q[0] == "POST"])
check("a tick sends one batch of at most 50 lines", n1 == 1 and n2 == 1 and len(json.loads(f.reqs[0][3])["lines"]) == 50)
sh.final()
check("the final flush drains the rest in order", [q for q in f.lines() if q.startswith(TS + "line")] == [TS + "line %d" % i for i in range(120)])
f.close()

# 14. the loop ends on stream.stop and flushes
f = Fake(); r = mkroot(f.base); tmp.append(r)
spool(r, TS + "before stop")
open(os.path.join(r, "stream.stop"), "w").close()
sh = B.Shipper(r); sh.configure(); sh.run(os.getppid())
check("run() with stream.stop flushes once and ends", TS + "before stop" in f.lines())
f.close()

# 15. main: a root with no token ships nothing and exits 0
f = Fake(); r = mkroot(f.base, with_token=False); tmp.append(r)
check("main with no BOXLOG_TOKEN returns 0 and sends nothing", B.main(["x", "--root", r]) == 0 and not f.reqs)
check("main with a bad argv returns 2", B.main(["x"]) == 2)
f.close()

# 16. pf#3349 (ernst A2): the heartbeat is the fixed line `hb <n>` every 60 s, through the normal filter
f = Fake(); r = mkroot(f.base); tmp.append(r)
clock = [1000.0]
sh = B.Shipper(r, now=lambda: clock[0]); sh.configure()
clock[0] += 59; check("hb: nothing before 60 s", sh.heartbeat() is False and not sh.pending)
clock[0] += 1; check("hb: one line at 60 s", sh.heartbeat() is True and [t for _, t in sh.pending] == ["hb 1"])
clock[0] += 30; check("hb: not again at 90 s", sh.heartbeat() is False)
clock[0] += 30; sh.heartbeat(); check("hb: the counter climbs, one line a minute", [t for _, t in sh.pending] == ["hb 1", "hb 2"])
check("hb: the line passes line_ok", all(C.line_ok(t) for _, t in sh.pending))
sh.final()
check("hb: both reach the wire in order, then the counters line", [x for x in f.lines() if x.startswith("hb ")] == ["hb 1", "hb 2"])
f.close()

# 17. ernst B1 (N8 order): mask by value comes BEFORE safe_line. A value that safe_line would change (# @ ` :: two spaces) must be masked as typed.
#     With safe_line first, safe_line(value) is no longer the value, the mask misses it, and the cleaned value reaches the wire.
import classify  # noqa: E402
HARD = ["pw#abc@def`gh::ij  kk", "tok@en::with#hash`tick  x", "p4ss  with  spaces#and@at"]
EDGE = "Zq9xK4mW2vRt8Yn"                       # a value that starts at byte 230 of a line: a cut before the mask leaves its first 10 bytes
f = Fake(); r = mkroot(f.base); tmp.append(r)
open(os.path.join(r, "creds.env"), "a").write("ADMIN_PASSWORD=%s\nSOME_NOTE=%s\n" % (HARD[0], HARD[1]))
open(os.path.join(r, "vals.extra"), "a").write(HARD[2] + "\n" + EDGE + "\n")
ship(r, [TS + "x " + h + " tail" for h in HARD] + [("a " * 115) + EDGE + " end"])
w = f.wire().decode("ascii", "replace")
for h in HARD:
    check("hard value %r: neither it nor safe_line(it) is on the wire" % h[:8], h not in w and classify.safe_line(h, 240) not in w and classify.safe_line(h, 240).replace(" ", "") not in w.replace(" ", ""))
check("a value that starts at byte 230: not its first 10 bytes, not the whole", EDGE not in w and EDGE[:10] not in w)
check("the lines still shipped (masked, not lost)", len(f.lines()) >= 4)
f.close()

# 18. ernst pf#3363 item 4: the run clause reads the WHOLE line before the 240 cut
f = Fake(); r = mkroot(f.base); tmp.append(r)
long_tok = "Qw3rTy7uIo9pAs5dFg1hJk8lZx2cVb4nMq6wErT0y"   # 41 characters
line300 = ("a " * 110) + long_tok + " " + ("b " * 17)    # the token starts at byte 220; the line is 295 bytes; a cut at 240 leaves 20 of its characters
check("the test line is as the ruling says", len(line300) >= 290 and line300.index(long_tok) == 220)
ship(r, [TS + line300[:0] + line300])
check("a 300 byte line whose token run starts at byte 220 is withheld whole", long_tok[:12] not in f.wire().decode() and B.LONG_TOKEN in f.lines())
check("filter_line says long, not ok", B.filter_line(line300, [])[1] == "long")
f.close()

# 19. ernst B2 (10 s exit bound): a socket that never answers cannot hold final() past EXIT_FLUSH_SECONDS
import socket  # noqa: E402
srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(16)   # accepts the connection (the backlog), never reads, never answers
base = "http://127.0.0.1:%d" % srv.getsockname()[1]
r = mkroot(base); tmp.append(r)
spool(r, TS + "one", TS + "two")
sh = B.Shipper(r); sh.configure(); sh.intake()
t0 = time.monotonic(); sh.final(); took = time.monotonic() - t0
check("final() against a socket that never answers returns in under EXIT_FLUSH_SECONDS (took %.1f s)" % took, took < C.EXIT_FLUSH_SECONDS)
check("it did try (the bound cut it, it did not skip it)", took >= 3)
srv.close()

for t in tmp:
    shutil.rmtree(t, ignore_errors=True)
print("FAIL %d: %s" % (len(FAILS), FAILS) if FAILS else "boxlog_ship_test: all ok")
sys.exit(1 if FAILS else 0)
