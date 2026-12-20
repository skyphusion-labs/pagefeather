#!/usr/bin/env python3
"""tests/ci/cli_matrix_test.py (#3459): tests/live/cli_matrix.py against a stub pagefeather and a stub Cloudflare API.

Offline. No account, no credential. Every check runs a good case and a planted defect; the defect must go red.
The driver is called in process so the test can freeze its own account hashes (the real hashes are in the driver)."""
import base64
import contextlib
import hashlib
import http.server
import io
import json
import os
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
LIVE = os.path.join(HERE, "..", "live")
sys.path.insert(0, LIVE)
import cli_matrix as cm  # noqa: E402

fails = 0
DASHES = ("\u2013", "\u2014")


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


ID_A = "a" * 32
ID_B = "b" * 32
ID_DENY = "d" * 32
SECRET = "sekrit-token-value-0123456789"
SECRET_B64 = base64.b64encode(SECRET.encode()).decode()
ERRTEXT = "UNIQUE-ERROR-TEXT-xyzzy"

STUB_PF = r'''
import base64, json, os, sys
args = sys.argv[1:]
log = os.environ.get("STUB_LOG")
if log:
    with open(log, "a") as f:
        f.write(" ".join(args) + "\n")
mode = args[1] if len(args) > 1 and args[0] == "stub" else "ok"
def env(code, ok_, err=None, result=None):
    return {"schema": 1, "ok": ok_, "code": code, "command": "stub", "site": None, "result": result, "error": err}
def out(o):
    print(json.dumps(o))
err = {"kind": "boom", "message": "UNIQUE-ERROR-TEXT-xyzzy"}
if mode == "ok":
    out(env(0, True)); sys.exit(0)
if mode == "rc2":
    out(env(2, False, err)); sys.exit(2)
if mode == "codemismatch":
    out(env(1, False, err)); sys.exit(2)
if mode == "okrc2":
    out(env(2, True)); sys.exit(2)
if mode == "extra":
    o = env(0, True); o["extra"] = 1; out(o); sys.exit(0)
if mode == "missing":
    o = env(0, True); del o["site"]; out(o); sys.exit(0)
if mode == "two":
    out(env(0, True)); out(env(0, True)); sys.exit(0)
if mode == "okerr":
    out(env(0, True, err)); sys.exit(0)
if mode == "echo":
    s = os.environ["PF_SECRET"]
    b = base64.b64encode(s.encode()).decode()
    sys.stderr.write("err " + s + " " + b + "\n")
    o = env(0, True, None, {"leak": s, "b64": b}); out(o); sys.exit(0)
if mode == "echoerr":
    s = os.environ["PF_SECRET"]
    out(env(2, False, {"kind": "k", "message": "bad " + s + " UNIQUE-ERROR-TEXT-xyzzy"})); sys.exit(2)
if mode == "cap":
    out(env(0, True, None, {"info": {"site": "ls1220-cap1"}})); sys.exit(0)
if mode == "noleak":
    sys.exit(3 if "LEAK_PARENT" in os.environ else 0)
if mode == "exit1":
    sys.exit(1)
if mode == "exit0":
    print("live state matches PF_SECRET-not-here and more text that goes on and on"); sys.exit(0)
sys.exit(9)
'''


class CfHandler(http.server.BaseHTTPRequestHandler):
    hits = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
        CfHandler.hits.append((self.path, tok))
        table = {"tokgood": [ID_A], "tokwrong": [ID_B], "tokmulti": [ID_A, ID_B], "tokdeny": [ID_DENY]}
        if self.path != "/accounts" or tok not in table:
            self.send_response(403)
            self.end_headers()
            return
        body = json.dumps({"success": True, "result": [{"id": i} for i in table[tok]]}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)


srv = http.server.HTTPServer(("127.0.0.1", 0), CfHandler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
CF = "http://127.0.0.1:%d" % srv.server_address[1]

tmp = tempfile.mkdtemp(prefix="cli-matrix-test-")
stub_py = os.path.join(tmp, "stub_pf.py")
with open(stub_py, "w") as f:
    f.write(STUB_PF)
STUB_LOG = os.path.join(tmp, "stub.log")
os.environ["STUB_LOG"] = STUB_LOG
NPX = "%s %s" % (sys.executable, stub_py)
cred = os.path.join(tmp, "cred.env")
with open(cred, "w") as f:
    f.write("PF_SECRET=%s\nCLOUDFLARE_API_TOKEN=tokgood\n" % SECRET)
cred_wrong = os.path.join(tmp, "cred-wrong.env")
with open(cred_wrong, "w") as f:
    f.write("CLOUDFLARE_API_TOKEN=tokwrong\n")
cred_multi = os.path.join(tmp, "cred-multi.env")
with open(cred_multi, "w") as f:
    f.write("CLOUDFLARE_API_TOKEN=tokmulti\n")
cred_deny = os.path.join(tmp, "cred-deny.env")
with open(cred_deny, "w") as f:
    f.write("CLOUDFLARE_API_TOKEN=tokdeny\n")

cm.ALLOWED_HASHES = {"acct-a": sha(ID_A), "acct-b": sha(ID_B)}
cm.DENY_HASHES = {"denied": sha(ID_DENY)}

n = [0]


def case(cid, mode, **kw):
    c = {"id": cid, "edge": "e", "plan": "p", "family": "site", "verb": "stub", "argv": ["pagefeather", "stub", mode],
         "expect_exit": 0, "env_pass": ["STUB_LOG"]}
    if kw.get("writes") and "account" not in kw:
        kw["account"] = "A"
        kw.setdefault("env_files", [cred])
    c.update(kw)
    return c


def drive(cases, accounts=None, extra=None, vantage="test-vantage"):
    n[0] += 1
    d = os.path.join(tmp, "run%d" % n[0])
    os.makedirs(d)
    cf = os.path.join(d, "cases.json")
    hdr = accounts if accounts is not None else {"A": ID_A, "B": ID_B}
    with open(cf, "w") as f:
        json.dump({"accounts": hdr, "cases": cases}, f)
    out = os.path.join(d, "out.jsonl")
    argv = ["run", "--cases", cf, "--out", out, "--vantage", vantage, "--npx-cmd", NPX, "--cf-api", CF] + (extra or [])
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        rc = cm.main(argv)
    rows = []
    if os.path.exists(out):
        with open(out) as f:
            rows = [json.loads(x) for x in f if x.strip()]
    return rc, {r["id"]: r for r in rows}, out, buf.getvalue()


def stub_calls():
    return open(STUB_LOG).read() if os.path.exists(STUB_LOG) else ""


def reset_log():
    if os.path.exists(STUB_LOG):
        os.unlink(STUB_LOG)


print("frozen hashes")
ok("allowed hashes are the three frozen values", sorted(cm.FROZEN_ALLOWED.values()) == sorted([
    "5cfe31e3e5e6ff1e5a312bbd3847345284821c5c3d2624b411e608c65f88fce8",
    "4f253fa0d5762336f46b8863a8a1f22d7acb3a4552f684150ef6c88c5dd732d8",
    "e95220a56f4320c1520f8bf0539d88efefac6112b1ae2992bb4765aae5e2ac98"]))
ok("deny hashes are the three frozen values", sorted(cm.FROZEN_DENY.values()) == sorted([
    "81b23e532dac0c09731c240cc48daa8a1f4653d5bf11cf4836d4a1775ed4508a",
    "331efbd5feb8a7e2065f9b06aaf6b2d3b69cee928e826fe0a7dbeabaaeff8f20",
    "1fc8f85017cc45455f7070c9c08e195d0cd1ad5d3b7983fe0083d7aae0238c86"]))

print("exit codes and the envelope")
rc, r, out, _ = drive([
    case("t-ok", "ok"),
    case("t-rc-match", "rc2", expect_exit=2),
    case("t-rc-list", "rc2", expect_exit=[1, 2]),
    case("t-rc-mismatch", "rc2", expect_exit=0),
    case("t-code", "codemismatch", expect_exit=2),
    case("t-okrc2", "okrc2", expect_exit=2),
    case("t-extra", "extra"),
    case("t-missing", "missing"),
    case("t-two", "two"),
    case("t-okerr", "okerr"),
    case("t-nojson", "ok", json=False),
])
ok("rc match passes", r["t-ok"]["status"] == "pass" and r["t-ok"]["exit_ok"] and r["t-ok"]["envelope_ok"])
ok("expected non-zero exit passes", r["t-rc-match"]["status"] == "pass" and r["t-rc-match"]["error_kind"] == "boom")
ok("expect_exit list passes", r["t-rc-list"]["status"] == "pass")
ok("rc mismatch fails", r["t-rc-mismatch"]["status"] == "fail" and not r["t-rc-mismatch"]["exit_ok"])
ok("code != exit fails the envelope", r["t-code"]["status"] == "fail" and r["t-code"]["envelope_ok"] is False)
ok("ok:true with rc 2 fails the envelope", r["t-okrc2"]["status"] == "fail" and r["t-okrc2"]["envelope_ok"] is False)
ok("extra key fails", r["t-extra"]["envelope_ok"] is False and r["t-extra"]["status"] == "fail")
ok("missing key fails", r["t-missing"]["envelope_ok"] is False and r["t-missing"]["status"] == "fail")
ok("two JSON objects fail", r["t-two"]["envelope_ok"] is False and r["t-two"]["status"] == "fail")
ok("ok with an error object fails", r["t-okerr"]["envelope_ok"] is False)
ok("json:false skips the envelope check", r["t-nojson"]["envelope_ok"] is None)
ok("driver exits 1 when a case fails", rc == 1)
ok("--json is appended", "stub ok --json" in stub_calls())
rc, r, _, _ = drive([case("g1", "ok"), case("g2", "rc2", expect_exit=2)])
ok("driver exits 0 when every case passes", rc == 0)

print("secrets")
reset_log()
rc, r, out, _ = drive([
    case("s-echo", "echo", env_files=[cred], account="A"),
    case("s-echoerr", "echoerr", env_files=[cred], expect_exit=2, account="A"),
])
blob = open(out).read()
logs = out + ".logs"
for fn in sorted(os.listdir(logs)):
    blob += open(os.path.join(logs, fn)).read()
ok("secret value absent from rows and logs", SECRET not in blob)
ok("secret base64 absent from rows and logs", SECRET_B64 not in blob)
ok("the echo reached the stub and the row passed", r["s-echo"]["status"] == "pass")
ok("the log holds a redaction mark", "[REDACTED]" in blob)
ok("logs dir is mode 700", (os.stat(logs).st_mode & 0o777) == 0o700)
ok("error_message is cut at 200 chars", len(r["s-echoerr"]["error_message"]) <= 200)
ok("scan finds nothing in the scrubbed run output", cm.main(["scan", "--in", out, logs, "--needles-from", cred]) == 0)
planted = os.path.join(tmp, "planted.txt")
with open(planted, "w") as f:
    f.write("text " + SECRET + " text\n")
planted64 = os.path.join(tmp, "planted64.txt")
with open(planted64, "w") as f:
    f.write("text " + SECRET_B64 + " text\n")
clean = os.path.join(tmp, "clean.txt")
with open(clean, "w") as f:
    f.write("nothing here\n")
buf = io.StringIO()
with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
    a = cm.main(["scan", "--in", planted, "--needles-from", cred])
    b = cm.main(["scan", "--in", planted64, "--needles-from", cred])
    c = cm.main(["scan", "--in", clean, "--needles-from", cred])
ok("scan exits 1 on the value", a == 1)
ok("scan exits 1 on the base64", b == 1)
ok("scan exits 0 on a clean file", c == 0)
ok("scan never prints the value", SECRET not in buf.getvalue())

print("read-back, not_run, capture")
reset_log()
rc, r, out, _ = drive([
    case("b-pass", "ok", readback=["pagefeather", "stub", "exit0"]),
    case("b-fail", "ok", readback=["pagefeather", "stub", "exit1"]),
    case("b-none", "ok"),
    case("n-skip", "ok", not_run="needs a paid plan", argv=["pagefeather", "stub", "ok", "NOT-RUN-MARKER"]),
])
ok("read-back exit 0 is pass", r["b-pass"]["readback"] == "pass" and r["b-pass"]["status"] == "pass")
ok("read-back note is kept", r["b-pass"]["readback_note"].startswith("live state matches"))
ok("read-back exit 1 fails the case", r["b-fail"]["readback"] == "fail" and r["b-fail"]["status"] == "fail")
ok("no read-back is none", r["b-none"]["readback"] == "none")
ok("not_run is recorded as not_run", r["n-skip"]["status"] == "not_run" and r["n-skip"]["readback"] == "not_run")
ok("not_run never calls the stub", "NOT-RUN-MARKER" not in stub_calls())
reset_log()
rc, r, out, _ = drive([
    case("c1", "cap", capture={"CAPSITE": "result.info.site"}),
    case("c2", "ok", argv=["pagefeather", "stub", "ok", "${CAPSITE}"]),
    case("c3", "ok", argv=["pagefeather", "stub", "ok", "${NO_SUCH_NAME}"]),
])
ok("capture then ${VAR} expands", "stub ok ls1220-cap1 --json" in stub_calls() and r["c2"]["status"] == "pass")
ok("an unknown ${NAME} fails the case without a run", r["c3"]["status"] == "fail" and "NO_SUCH_NAME" not in stub_calls())
rc, r, out, _ = drive([case("o1", "ok"), case("o2", "ok"), case("o3", "ok")], extra=["--only", "o1,o3"])
ok("--only runs just the named ids", sorted(r) == ["o1", "o3"])

print("render")
rc, r, outr, _ = drive([
    case("r-one", "rc2", expect_exit=2),
    case("r-two", "okerr"),
    case("r-nr", "ok", not_run="reason-text-here"),
])
md = os.path.join(tmp, "m.md")
rrc = cm.main(["render", "--in", outr, "--out", md])
text = open(md, encoding="utf-8").read()
ok("render exits 0", rrc == 0)
ok("render has every id", all(i in text for i in ("r-one", "r-two", "r-nr")))
ok("render has the not-run reason", "reason-text-here" in text)
ok("render has no U+2013 or U+2014", not any(d in text for d in DASHES))
ok("render has no error_message text", ERRTEXT not in text and "boom" not in text)
hostile = os.path.join(tmp, "hostile.jsonl")
row = dict(r["r-one"])
row["error_message"] = "x \u2014 " + ERRTEXT
row["readback_note"] = "note \u2013 " + ERRTEXT
row["command"] = "pagefeather a \u2014 b"
with open(hostile, "w") as f:
    f.write(json.dumps(row) + "\n")
md2 = os.path.join(tmp, "m2.md")
cm.main(["render", "--in", hostile, "--out", md2])
t2 = open(md2, encoding="utf-8").read()
ok("render drops notes and keeps no dash", ERRTEXT not in t2 and not any(d in t2 for d in DASHES))
ok("render takes two files", cm.main(["render", "--in", outr, hostile, "--out", md2]) == 0)

print("N1 accounts")
reset_log()
CfHandler.hits.clear()
rc, r, _, _ = drive([case("a-ok", "ok", account="A", env_files=[cred])])
ok("expected account passes, the API was asked", r["a-ok"]["status"] == "pass" and CfHandler.hits == [("/accounts", "tokgood")])
reset_log()
rc, r, _, _ = drive([case("a-wrong", "ok", account="A", env_files=[cred_wrong])])
ok("wrong account from /accounts refuses the group", r["a-wrong"]["status"] == "fail" and stub_calls() == "" and rc == 1)
reset_log()
rc, r, _, _ = drive([case("a-multi", "ok", account="A", env_files=[cred_multi])])
ok("more than one account refuses the group", r["a-multi"]["status"] == "fail" and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("a-notoken", "ok", account="A")])
ok("a group with no token refuses", r["a-notoken"]["status"] == "fail" and stub_calls() == "")
reset_log()
CfHandler.hits.clear()
rc, r, _, _ = drive([case("g-1", "ok", account="A", env_files=[cred]), case("g-2", "ok", account="A", env_files=[cred])])
ok("the API is asked once per group", len(CfHandler.hits) == 1 and r["g-2"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([case("d-1", "ok", account="D", env_files=[cred_deny])], accounts={"D": ID_DENY})
ok("a deny-listed id refuses the file", rc == 2 and r == {} and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("u-1", "ok")], accounts={"U": "c" * 32})
ok("an id not on the allowlist refuses the file", rc == 2 and r == {} and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("u-2", "ok", account="NOPE")])
ok("a case naming an unknown account refuses the file", rc == 2 and stub_calls() == "")
bad_api = io.StringIO()
with contextlib.redirect_stdout(bad_api), contextlib.redirect_stderr(bad_api):
    rcb = cm.main(["run", "--cases", os.path.join(tmp, "run1", "cases.json"), "--out", os.path.join(tmp, "x.jsonl"),
                   "--vantage", "v", "--cf-api", "http://evil.example/client/v4"])
ok("--cf-api refuses a non-loopback http host", rcb == 2)

print("N2 writes and deletes")
reset_log()
rc, r, _, _ = drive([case("w-ok", "ok", writes=True, site="ls1220-abc1", argv=["pagefeather", "site", "add", "ls1220-abc1"])])
ok("a write on an ls1220 site name runs", rc in (0, 1) and "w-ok" in r)
for nm, sitename in (("w-bad1", "prod-site"), ("w-bad2", "ls1220-"), ("w-bad3", "LS1220-abc"), ("w-bad4", "ls1220-" + "a" * 17)):
    reset_log()
    rc, r, _, _ = drive([case(nm, "ok", writes=True, site=sitename, argv=["pagefeather", "stub", "ok", sitename])])
    ok("write with site %r refuses the file" % sitename, rc == 2 and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("w-nosite", "ok", writes=True, argv=["pagefeather", "stub", "ok"])])
ok("a write with no site refuses the file", rc == 2 and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("w-notinargv", "ok", writes=True, site="ls1220-abc1", argv=["pagefeather", "stub", "ok", "other"])])
ok("a write whose argv lacks the site refuses the file", rc == 2 and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("w-noacct", "ok", writes=True, account=None, site="ls1220-abc1", argv=["pagefeather", "stub", "ok", "ls1220-abc1"])])
ok("a write with no account refuses the file", rc == 2 and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("w-dup", "ok"), case("w-dup", "ok")])
ok("a duplicate id refuses the file", rc == 2 and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("x-del", "ok", writes=True, site="ls1220-del1", verb="site remove",
                         argv=["pagefeather", "site", "remove", "ls1220-del1", "--yes"])])
ok("a delete of a site not added is refused", r["x-del"]["status"] == "fail" and "refused" in r["x-del"]["error_message"] and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([
    case("y-add", "ok", writes=True, site="ls1220-del2", verb="site add", argv=["pagefeather", "stub", "ok", "ls1220-del2"]),
    case("y-del", "ok", writes=True, site="ls1220-del2", verb="site remove", argv=["pagefeather", "stub", "ok", "ls1220-del2", "--yes"]),
])
ok("a delete of a site added earlier in the run runs", r["y-del"]["status"] == "pass" and "ls1220-del2 --yes" in stub_calls())
reset_log()
rc, r, _, _ = drive([
    case("z-del", "ok", writes=True, site="ls1220-del3", verb="site remove", argv=["pagefeather", "stub", "ok", "ls1220-del3", "--yes"]),
    case("z-add", "ok", writes=True, site="ls1220-del3", verb="site add", argv=["pagefeather", "stub", "ok", "ls1220-del3"]),
])
ok("a delete BEFORE the add is refused", r["z-del"]["status"] == "fail" and "refused" in r["z-del"]["error_message"])
reset_log()
rc, r, _, _ = drive([case("v-del", "ok", writes=True, site="ls1220-del4", verb="x",
                         argv=["pagefeather", "stub", "ok", "ls1220-del4", "--delete-data"])])
ok("--delete-data counts as a delete whatever the verb field says", r["v-del"]["status"] == "fail" and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("v-yes", "ok", writes=True, site="ls1220-del5", verb="x",
                         argv=["pagefeather", "edge", "teardown", "ls1220-del5"])])
ok("edge teardown counts as a delete", r["v-yes"]["status"] == "fail" and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([case("v-rb", "ok", readback=["pagefeather", "site", "remove", "x", "--yes"])])
ok("a read-back that deletes is refused", r["v-rb"]["status"] == "fail" and "site remove" not in stub_calls())
recd = os.path.join(tmp, "record.jsonl")
with open(recd, "w") as f:
    f.write(json.dumps({"id": "old", "verb": "site add", "site": "ls1220-old1", "status": "pass"}) + "\n")
reset_log()
rc, r, _, _ = drive([case("rec-del", "ok", writes=True, site="ls1220-old1", verb="site remove",
                         argv=["pagefeather", "stub", "ok", "ls1220-old1", "--yes"])], extra=["--record", recd])
ok("a delete of a site in --record runs", r["rec-del"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([case("rec-del2", "ok", writes=True, site="ls1220-old2", verb="site remove",
                         argv=["pagefeather", "stub", "ok", "ls1220-old2", "--yes"])], extra=["--record", recd])
ok("a delete of a site not in --record is refused", r["rec-del2"]["status"] == "fail" and stub_calls() == "")

print("env and logs")
os.environ["LEAK_PARENT"] = "parent-secret-zzz"
reset_log()
rc, r, out, _ = drive([case("e-1", "ok")])
rc, r2, _, _ = drive([case("e-2", "noleak", json=False)])
ok("the parent env is not passed to the child", r2["e-2"]["exit"] == 0)
rc, r2, _, _ = drive([case("e-3", "noleak", json=False, env_pass=["STUB_LOG", "LEAK_PARENT"])])
ok("env_pass copies a named parent variable", r2["e-3"]["exit"] == 3 and r2["e-3"]["status"] == "fail")
ok("row has the fields", all(k in r["e-1"] for k in (
    "id", "edge", "plan", "family", "verb", "command", "expect_exit", "exit", "exit_ok", "envelope_ok", "envelope_reason",
    "error_kind", "error_message", "readback", "readback_note", "vantage", "version", "started_utc", "duration_s", "status")))
ok("vantage and version are recorded", r["e-1"]["vantage"] == "test-vantage" and r["e-1"]["version"] == "0.7.1")
ok("out and err logs exist", os.path.exists(out + ".logs/e-1.out") and os.path.exists(out + ".logs/e-1.err"))

print("%s" % ("FAILED %d" % fails if fails else "all ok"))
sys.exit(1 if fails else 0)
