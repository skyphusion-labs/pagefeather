#!/usr/bin/env python3
"""tests/ci/cli_matrix_test.py (#3459): tests/live/cli_matrix.py against a stub pagefeather and a stub Cloudflare API.

Offline. No account, no credential. Every check runs a good case and a planted defect; the defect must go red.
The driver is called in process so the test can freeze its own account hashes (the real hashes are in the driver).
The stub CLI takes its mode from the third word of argv: `site status <mode>`."""
import base64
import contextlib
import hashlib
import http.server
import io
import json
import os
import runpy
import subprocess
import sys
from time import sleep
import tempfile
import threading
from pathlib import Path
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
LIVE = os.path.abspath(os.path.join(HERE, "..", "live"))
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
ID_P = "c" * 32
SECRET = "sekrit-token-value-0123456789"
SECRET_B64 = base64.b64encode(SECRET.encode()).decode()
ERRTEXT = "UNIQUE-ERROR-TEXT-xyzzy"

STUB_PF = r'''
import base64, json, os, sys
args = sys.argv[1:]
if "--source" in args:
    source = args[args.index("--source") + 1]
    runtime = os.path.join(source, "runtime")
    if args[:3] in (["wfp", "site", "add"], ["wfp", "site", "update"]) or args[:2] in (["bunny", "add"], ["azion", "setup"], ["azion", "build"], ["edge", "setup"],
                    ["azion", "add"], ["site", "add"], ["azion", "update"], ["bunny", "update"], ["site", "update"]):
        assert os.path.isfile(os.path.join(runtime, "node_modules", "prepared"))
        assert os.path.isfile(os.path.join(runtime, "vendor", "php_8_3.mjs")) == (args[0] == "bunny" or "bunny" in args)
    with open(os.path.join(source, "ignored-build"), "w") as f:
        f.write("case output")
log = os.environ.get("STUB_LOG")
if log:
    with open(log, "a") as f:
        f.write(" ".join(args) + "\n")
directory = None
if args[:2] == ["bunny", "add"] and len(args) > 4:
    directory = args[4]
elif args[:2] == ["site", "add"] and "bunny" in args and "--state" in args:
    directory = args[args.index("--state") + 1]
fresh = {"ls1220-owned", "ls1220-u4", "ls1220-b1", "ls1220-b2", "ls1220-b3", "ls1220-b4", "ls1220-s1",
         "ls1220-seqa", "ls1220-seqb", "ls1220-bnprep"}
if directory and os.path.basename(directory) in fresh:
    os.makedirs(directory, exist_ok=True)
    with open(os.path.join(directory, "run.json"), "x") as ledger:
        import hashlib
        json.dump({"name": "pf-edge-" + hashlib.sha256(directory.encode()).hexdigest()[:16]}, ledger)
mode = args[2] if len(args) > 2 else "ok"
if os.environ.get("STUB_RC2") and "wasmer" in args and "sqlite" in args:
    print(json.dumps({"schema": 1, "ok": False, "code": 2, "command": "stub", "site": None, "result": None,
                      "error": {"kind": "refused", "message": "wasmer does not support --db sqlite"}})); sys.exit(2)
def env(code, ok_, err=None, result=None):
    return {"schema": 1, "ok": ok_, "code": code, "command": "stub", "site": None, "result": result, "error": err}
def out(o):
    print(json.dumps(o))
err = {"kind": "boom", "message": "UNIQUE-ERROR-TEXT-xyzzy"}
# 0.8.0 refuses two Cloudflare credential sources: the variable and --cloudflare-token-file (site-command.mjs cloudflareEnv).
if "--cloudflare-token-file" in args and os.environ.get("CLOUDFLARE_API_TOKEN") and (args[0] == "azion" or "azion" in args):
    out(env(2, False, {"kind": "refused", "message": "Use one credential source."}))
    sys.exit(2)
if os.environ.get("STUB_CONFIRM_RC") and args[:2] == ["site", "remove"]:
    rc = int(os.environ["STUB_CONFIRM_RC"])
    out(env(rc, rc == 0, None if rc == 0 else err)); sys.exit(rc)
if os.environ.get("STUB_CONFIRM_RC") and args[:2] == ["site", "status"]:
    status = os.environ.get("STUB_CONFIRM_STATUS")
    if status == "failed":
        out(env(2, False, err)); sys.exit(2)
    o = env(0, True)
    o["site"] = None if status == "missing" else "ls1220-other" if status == "different" else args[2]
    out(o); sys.exit(0)
if mode == "ls1220-kill1" and args[1] == "add":
    os.kill(os.getppid(), 9)
    import time; time.sleep(5)
if mode == "slow":
    import time
    print("partial stub output", flush=True)
    time.sleep(5)
if directory and directory.endswith("/ls1220-nokey"):
    out(env(1, False, err)); sys.exit(1)
if mode == "rc2":
    out(env(2, False, err)); sys.exit(2)
if mode == "codemismatch":
    out(env(1, False, err)); sys.exit(2)
if mode == "okrc2":
    out(env(2, True)); sys.exit(2)
if mode == "extra":
    o = env(0, True); o["extra"] = 1; out(o); sys.exit(0)
if mode.startswith(("made", "ls1220-made")):
    o = env(0, True); o["made"] = "worker" if "bad" in mode else ["worker"]; out(o); sys.exit(0)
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
    out(env(0, True, None, {"leak": s, "b64": b})); sys.exit(0)
if mode == "echo-config":
    out(env(0, True, None, {"setting": os.environ.get("OBJECT_CACHE_L2"), "token": os.environ.get("SECRET_X")})); sys.exit(0)
if mode == "echox":
    out(env(0, True, None, {"leak": os.environ.get("SECRET_X", "")})); sys.exit(0)
if mode == "hex":
    out(env(0, True, None, {"id": "a" * 32 + " and " + os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")})); sys.exit(0)
if mode == "echoerr":
    s = os.environ["PF_SECRET"]
    out(env(2, False, {"kind": "k", "message": "bad " + s + " UNIQUE-ERROR-TEXT-xyzzy"})); sys.exit(2)
if mode == "cap-short":
    out(env(0, True, None, {"value": "Q7"})); sys.exit(0)
if mode == "cap":
    out(env(0, True, None, {"info": {"site": "ls1220-cap1"}})); sys.exit(0)
if mode == "noleak":
    sys.exit(3 if "LEAK_PARENT" in os.environ else 0)
if mode == "env-paths":
    keys = ("HOME", "TMPDIR", "XDG_CACHE_HOME", "npm_config_cache")
    paths = {k: os.environ.get(k) for k in keys}
    out(env(0, True, None, {"paths": paths, "modes": {k: os.stat(v).st_mode & 0o777 for k, v in paths.items() if v}}))
    sys.exit(0)
if mode == "cwd":
    out(env(0, True, None, {"cwd": os.getcwd()})); sys.exit(0)
if mode == "exit1":
    value = os.environ["PF_SECRET"]
    print("state: present")
    print("health failed", value)
    print("diagnostic", base64.b64encode(value.encode()).decode(), file=sys.stderr)
    sys.exit(1)
if mode == "exit0":
    print("live state matches and more text that goes on and on"); sys.exit(0)
out(env(0, True)); sys.exit(0)
'''


class CfHandler(http.server.BaseHTTPRequestHandler):
    hits = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
        CfHandler.hits.append((self.path, tok))
        table = {"tokgood": [ID_A], "tokwrong": [ID_B], "tokmulti": [ID_A, ID_B], "tokdeny": [ID_DENY], "tokprod": [ID_P]}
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

# Keep the owner alive for the script. Its finalizer also covers an early exit.
scratch = tempfile.TemporaryDirectory(prefix="cli-matrix-test-")
tmp = scratch.name
stub_py = os.path.join(tmp, "stub_pf.py")
with open(stub_py, "w") as f:
    f.write(STUB_PF)
STUB_LOG = os.path.join(tmp, "stub.log")
os.environ["STUB_LOG"] = STUB_LOG
NPX = "%s %s" % (sys.executable, stub_py)


def mkenv(name, text):
    p = os.path.join(tmp, name)
    with open(p, "w") as f:
        f.write(text)
    return p


cred = mkenv("cred.env", "PF_SECRET=%s\nCLOUDFLARE_API_TOKEN=tokgood\n" % SECRET)
cred_wrong = mkenv("cred-wrong.env", "CLOUDFLARE_API_TOKEN=tokwrong\n")
cred_multi = mkenv("cred-multi.env", "CLOUDFLARE_API_TOKEN=tokmulti\n")
cred_deny = mkenv("cred-deny.env", "CLOUDFLARE_API_TOKEN=tokdeny\n")

cred_prod = mkenv("cred-prod.env", "CLOUDFLARE_API_TOKEN=tokprod\n")
cm.ALLOWED_HASHES = {"A": sha(ID_A), "B": sha(ID_B), "prod": sha(ID_P)}
cm.DENY_HASHES = {"denied": sha(ID_DENY)}

n = [0]


def case(cid, mode, **kw):
    """A read-only case: pagefeather site status <mode>."""
    c = {"id": cid, "edge": "e", "plan": "p", "family": "site", "verb": "site status",
         "argv": ["pagefeather", "site", "status", mode], "expect_exit": 0, "env_pass": ["STUB_LOG"],
         "account": "A", "env_files": [cred]}
    c.update(kw)
    return c


def wcase(cid, argv, site, **kw):
    """A write case. The claim `writes` is only a claim; the driver reads argv."""
    c = {"id": cid, "edge": "e", "plan": "p", "family": "site", "verb": " ".join(argv[:2]), "argv": ["pagefeather"] + argv,
         "site": site, "writes": True, "account": "A", "env_files": [cred], "env_pass": ["STUB_LOG"], "expect_exit": 0}
    c.update(kw)
    return c


STUB_PACK = "import os, sys\nopen(os.path.join(sys.argv[-1], 'pagefeather-0.8.0.tgz'), 'wb').write(b'stub tarball bytes')\n"
pack_py = os.path.join(tmp, "stub_pack.py")
with open(pack_py, "w") as f:
    f.write(STUB_PACK)
PACK = "%s %s" % (sys.executable, pack_py)
TARBALL = hashlib.sha256(b"stub tarball bytes").hexdigest()
# #3740, #4723: test the actual published tuple before installing any offline overrides.
release = ("0.8.0", "71214cd8cd38ab8c24c8dd063e4f852d181bf49a",
           "5d7a09095fea49673a10c4d0ad19d30129c6c28dc9ccd057066638aaa9c5639c")
ok("published grammar, tag commit and registry bytes agree",
   (cm.GRAMMAR_VERSION, cm.PINNED_SOURCE_SHA, cm.PINNED_TARBALL_SHA256) == release)
example = json.loads((Path(LIVE) / "cases/example.json").read_text())
ok("published example carries both release pins",
   (example.get("source_sha"), example["tarball_shasum"]) == release[1:])
ok("the published pins are accepted together", cm.validate_header({
    "source_sha": release[1], "tarball_shasum": release[2]})["source_sha"] == release[1])
cm.PINNED_TARBALL_SHA256 = TARBALL
STUB_GH = r'''
import json, sys
n = sys.argv[sys.argv.index("view") + 1]
tbl = {"3485": {"state": "OPEN", "title": "x", "labels": [{"name": "CR"}]},
       "3486": {"state": "CLOSED", "title": "x", "labels": [{"name": "CR"}]},
       "3487": {"state": "OPEN", "title": "plain", "labels": []},
       "3488": {"state": "OPEN", "title": "CR: change the zone", "labels": []}}
if n not in tbl:
    sys.exit(1)
print(json.dumps(tbl[n]))
'''
gh_py = os.path.join(tmp, "stub_gh.py")
with open(gh_py, "w") as f:
    f.write(STUB_GH)
GH = "%s %s" % (sys.executable, gh_py)
SCR = os.path.realpath(os.path.join(tmp, "scratch"))
os.makedirs(SCR, mode=0o700)


def drive(cases, accounts=None, extra=None, vantage="test-vantage", out=None, header=None):
    n[0] += 1
    if out is None:
        d = os.path.join(tmp, "run%d" % n[0])
        os.makedirs(d)
        out = os.path.join(d, "out.jsonl")
    cf = out + ".cases%d.json" % n[0]
    hdr = accounts if accounts is not None else {"A": ID_A, "B": ID_B}
    with open(cf, "w") as f:
        doc = {"accounts": hdr, "cases": cases, "scratch_root": SCR, "tarball_shasum": TARBALL, "wasmer_owner": "own"}
        doc.update(header or {})
        doc = {k: v for k, v in doc.items() if v is not None}
        json.dump(doc, f)
    argv = ["run", "--cases", cf, "--out", out, "--vantage", vantage, "--npx-cmd", NPX, "--cf-api", CF,
            "--pack-cmd", PACK, "--gh-cmd", GH] + (extra or [])
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        rc = cm.main(argv)
    return rc, last_rows(out), out, buf.getvalue()


def raw_rows(out):
    if not os.path.exists(out):
        return []
    with open(out) as f:
        return [json.loads(x) for x in f if x.strip()]


def last_rows(out):
    return {r["id"]: r for r in raw_rows(out)}


def stub_calls():
    return open(STUB_LOG).read() if os.path.exists(STUB_LOG) else ""


def reset_log():
    if os.path.exists(STUB_LOG):
        os.unlink(STUB_LOG)


def refused_file(cases, why=None, **kw):
    """The whole file is refused (rc 2), no row, and the stub CLI was never started."""
    reset_log()
    rc, r, out, msg = drive(cases, **kw)
    good = rc == 2 and r == {} and stub_calls() == ""
    return good and (why is None or why in msg)


def refused_row(cases, cid, **kw):
    """One case is refused at run time: its row fails with kind refused, and the stub never saw its command."""
    reset_log()
    rc, r, out, msg = drive(cases, **kw)
    if cid not in r:
        print("    no row for %s; driver said: %s" % (cid, msg.strip()[:200]))
        return False
    return r[cid]["status"] == "fail" and r[cid]["error_kind"] == "refused"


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
ok("--json is appended", "site status ok --json" in stub_calls())
rc, r, _, _ = drive([case("g1", "ok"), case("g2", "rc2", expect_exit=2)])
ok("driver exits 0 when every case passes", rc == 0)

real_child = cm.run_child


def command_cleanup_failure(cmd, *args, **kwargs):
    if "ok" in cmd:
        return None, "", "", 600, "timeout_cleanup_failed"
    return real_child(cmd, *args, **kwargs)


with patch.object(cm, "run_child", command_cleanup_failure):
    rc, rows, _, _ = drive([case("timeout", "ok"), case("later", "ok")])
ok("failed cleanup of a normal command stops the matrix (#4634)",
   rc == 1 and rows["timeout"]["status"] == "fail"
   and rows["timeout"]["envelope_reason"] == "timeout_cleanup_failed"
   and "later" not in rows)

print("secrets")
reset_log()
rc, r, out, _ = drive([case("s-echo", "echo"), case("s-echoerr", "echoerr", expect_exit=2)])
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
planted = mkenv("planted.txt", "text " + SECRET + " text\n")
planted64 = mkenv("planted64.txt", "text " + SECRET_B64 + " text\n")
plantedhex = mkenv("plantedhex.txt", "id " + ID_A + " end\n")
clean = mkenv("clean.txt", "nothing here, and a 64-hex sha is not an id: " + "ab" * 32 + "\n")
buf = io.StringIO()
with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
    a = cm.main(["scan", "--in", planted, "--needles-from", cred])
    b = cm.main(["scan", "--in", planted64, "--needles-from", cred])
    h = cm.main(["scan", "--in", plantedhex, "--needles-from", cred])
    c = cm.main(["scan", "--in", clean, "--needles-from", cred])
ok("scan exits 1 on the value", a == 1)
ok("scan exits 1 on the base64", b == 1)
ok("scan exits 1 on a 32-hex string", h == 1)
ok("scan exits 0 on a clean file", c == 0)
ok("scan never prints the value", SECRET not in buf.getvalue())

print("read-back, not_run, capture")
reset_log()
rc, r, out, _ = drive([
    case("b-pass", "ok", readback=["pagefeather", "site", "status", "exit0"]),
    case("b-fail", "ok", readback=["pagefeather", "site", "status", "exit1"]),
    case("b-refused", "ok", readback=["pagefeather", "site", "status", "${MISSING_READBACK_SITE}"]),
    case("b-none", "ok"),
    case("n-skip", "ok", not_run="needs a paid plan", argv=["pagefeather", "site", "status", "NOT-RUN-MARKER"]),
])
ok("read-back exit 0 is pass", r["b-pass"]["readback"] == "pass" and r["b-pass"]["status"] == "pass")
ok("read-back note is kept", r["b-pass"]["readback_note"].startswith("live state matches"))
ok("read-back exit 1 fails the case", r["b-fail"]["readback"] == "fail" and r["b-fail"]["status"] == "fail")
ok("no read-back is none", r["b-none"]["readback"] == "none")
ok("not_run is recorded as not_run", r["n-skip"]["status"] == "not_run" and r["n-skip"]["readback"] == "not_run")
ok("not_run never calls the stub", "NOT-RUN-MARKER" not in stub_calls())
logs = Path(out + ".logs")
expected_sha = subprocess.check_output(["git", "-C", LIVE, "rev-parse", "HEAD"], text=True).strip()[:12]
ok("every row identifies the driver checkout", all(row.get("driver_sha") == expected_sha for row in raw_rows(out)))
ok("read-back exits are separate from the primary exit", r["b-pass"].get("readback_exit") == 0
   and r["b-fail"].get("readback_exit") == 1 and r["b-fail"]["exit"] == 0 and r["b-fail"].get("readback_error") is None)
ok("no read-back has no exit or log", r["b-none"].get("readback_exit") is None and not (logs / "b-none.readback.out").exists())
ok("read-back refusal has a driver error and no child exit", r["b-refused"].get("readback_exit") is None
   and "unknown variable" in (r["b-refused"].get("readback_error") or "") and r["b-refused"]["status"] == "fail")
for suffix, expected in [("out", "state: present\nhealth failed [REDACTED]\n"), ("err", "diagnostic [REDACTED]\n")]:
    path = logs / ("b-fail.readback." + suffix)
    ok("failed read-back keeps scrubbed " + suffix, path.is_file() and path.read_text() == expected
       and (path.stat().st_mode & 0o777) == 0o600)
    ok("successful read-back keeps " + suffix, (logs / ("b-pass.readback." + suffix)).is_file())
ok("read-back logs pass the scanner", cm.main(["scan", "--in", out, str(logs), "--needles-from", cred]) == 0)
ok("a read-back cannot overwrite another case log", refused_file([
    case("b.readback", "ok"), case("b", "ok", readback=["pagefeather", "site", "status", "exit0"])], "log"))
real_child = cm.run_child


def timed_child(cmd, *args):
    if "slow-read" in cmd:
        return None, "partial " + SECRET, "diagnostic " + SECRET_B64, 1, "timeout"
    return real_child(cmd, *args)


with patch.object(cm, "run_child", timed_child):
    _, timed, output, _ = drive([case("slow", "ok", readback=["pagefeather", "site", "status", "slow-read"])])
slow = timed["slow"]
ok("timeout is distinct from a CLI failure", slow.get("readback_error") == "timeout"
   and slow.get("readback_exit") is None and slow["status"] == "fail")
partial = Path(output + ".logs/slow.readback.out")
ok("timeout keeps scrubbed partial streams", partial.is_file() and partial.read_text() == "partial [REDACTED]"
   and partial.with_suffix(".err").read_text() == "diagnostic [REDACTED]")
ok("a read-back that is not read-only refuses the file", refused_file([
    case("v-rb", "ok", readback=["pagefeather", "site", "remove", "x", "--keep-data"])], "read-back"))
reset_log()
rc, r, out, _ = drive([
    case("c1", "cap", capture={"CAPSITE": "result.info.site"}),
    case("c2", "ok", argv=["pagefeather", "site", "status", "${CAPSITE}"]),
    case("c3", "ok", argv=["pagefeather", "site", "status", "${NO_SUCH_NAME}"]),
])
ok("capture then ${VAR} expands", "site status ls1220-cap1 --json" in stub_calls() and r["c2"]["status"] == "pass")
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
hexrow = os.path.join(tmp, "hexrow.jsonl")
row = dict(r["r-one"])
row["command"] = "pagefeather site status " + ID_A
with open(hexrow, "w") as f:
    f.write(json.dumps(row) + "\n")
md3 = os.path.join(tmp, "m3.md")
buf = io.StringIO()
with contextlib.redirect_stderr(buf):
    hrc = cm.main(["render", "--in", hexrow, "--out", md3])
ok("render refuses a 32-hex string and writes no file", hrc == 2 and not os.path.exists(md3))
longhex = os.path.join(tmp, "longhex.jsonl")
row["command"] = "pagefeather x " + "ab" * 32
with open(longhex, "w") as f:
    f.write(json.dumps(row) + "\n")
with contextlib.redirect_stderr(buf):
    ok("render refuses a 64-hex run too", cm.main(["render", "--in", longhex, "--out", md3]) == 2)

print("N1 accounts")
reset_log()
CfHandler.hits.clear()
rc, r, _, _ = drive([case("a-ok", "ok")])
ok("expected account passes, the API was asked", r["a-ok"]["status"] == "pass" and CfHandler.hits == [("/accounts", "tokgood")])
for nm, cf_ in (("a-wrong", cred_wrong), ("a-multi", cred_multi)):
    reset_log()
    rc, r, _, _ = drive([case(nm, "ok", env_files=[cf_])])
    ok("%s: the group is refused, the stub never ran" % nm, r[nm]["status"] == "fail" and stub_calls() == "" and rc == 1)
reset_log()
rc, r, _, _ = drive([case("a-notoken", "ok", env_files=[])])
ok("a group with no token refuses", r["a-notoken"]["status"] == "fail" and stub_calls() == "")
reset_log()
CfHandler.hits.clear()
rc, r, _, _ = drive([case("g-1", "ok"), case("g-2", "ok")])
ok("the API is asked once per group", len(CfHandler.hits) == 1 and r["g-2"]["status"] == "pass")
ok("a deny-listed id refuses the file", refused_file([case("d-1", "ok", account="D", env_files=[cred_deny])],
                                                      "deny list", accounts={"D": ID_DENY}))
ok("an id not on the allowlist refuses the file", refused_file([case("u-1", "ok", account="U")], "allowlist",
                                                              accounts={"U": "e" * 32}))
ok("a valid id under the wrong label refuses the file before spawn", refused_file(
    [case("wrong-label", "ok")], "label", accounts={"A": ID_B}))
rc, label_rows, _, _ = drive([case("label-row", "ok")])
ok("rows record the account label without the id", label_rows["label-row"].get("account") == "A"
   and ID_A not in json.dumps(label_rows["label-row"]))
ok("a case naming an unknown account refuses the file", refused_file([case("u-2", "ok", account="NOPE")]))
ok("an id with a trailing newline is not an id", refused_file([case("u-3", "ok", account="U")], accounts={"U": ID_A + "\n"}))
bad_api = io.StringIO()
with contextlib.redirect_stdout(bad_api), contextlib.redirect_stderr(bad_api):
    rcb = cm.main(["run", "--cases", os.path.join(tmp, "run1", "out.jsonl.cases1.json"), "--out", os.path.join(tmp, "x.jsonl"),
                   "--vantage", "v", "--cf-api", "http://evil.example/client/v4"])
ok("--cf-api refuses a non-loopback http host", rcb == 2)

print("M3: no guard is opt in")
ok("site add of a real name, no account, no writes claim: refused", refused_file([
    {"id": "p4b", "argv": ["pagefeather", "site", "add", "realsite"], "env_files": [cred]}], "needs an account"))
ok("worker remove ggc, no account: refused", refused_file([
    {"id": "p3", "argv": ["pagefeather", "worker", "remove", "ggc", "--keep-data"], "env_files": [cred]}]))
ok("site --edge cloudflare-wfp remove ggc, no account: refused", refused_file([
    {"id": "p4", "argv": ["pagefeather", "site", "--edge", "cloudflare-wfp", "remove", "ggc", "--keep-data"], "env_files": [cred]}]))
ok("a read on a Cloudflare edge with no account: refused", refused_file([
    {"id": "na-list", "argv": ["pagefeather", "site", "list"]}], "needs an account"))
ok("a write on a run-dir edge with no account: refused", refused_file([
    wcase("na-b", ["bunny", "add", SCR + "/d/ls1220-a"], "ls1220-a", account=None, env_files=[])]))
reset_log()
rc, r, _, _ = drive([{"id": "na-ok", "argv": ["pagefeather", "bunny", "status", SCR + "/d/x"], "env_pass": ["STUB_LOG"]}])
ok("a non-Cloudflare read with no account and no Cloudflare variable runs", r["na-ok"]["status"] == "pass" and "bunny status" in stub_calls())
reset_log()
rc, r, _, _ = drive([{"id": "na-env", "argv": ["pagefeather", "bunny", "status", SCR + "/d/x"], "env_files": [cred], "env_pass": ["STUB_LOG"]}])
ok("no account and a Cloudflare variable in the env: refused, not run",
   r["na-env"]["error_kind"] == "refused" and stub_calls() == "")
ok("env_pass of a CLOUDFLARE_ name with no account refuses the file", refused_file([
    {"id": "na-pass", "argv": ["pagefeather", "bunny", "status", SCR + "/d/x"], "env_pass": ["CLOUDFLARE_API_TOKEN"]}]))
ok("--cloudflare-token-file outside env_files refuses the file", refused_file([
    case("tf-1", "ok", argv=["pagefeather", "site", "status", "x", "--cloudflare-token-file", "/etc/some-other-token"])]))
reset_log()
rc, r, _, _ = drive([case("tf-2", "ok", argv=["pagefeather", "site", "status", "x", "--cloudflare-token-file", cred])])
ok("--cloudflare-token-file naming a case env_file is allowed", r["tf-2"]["status"] == "pass")
ok("--profile is refused outright", refused_file([
    case("pr-1", "ok", argv=["pagefeather", "site", "status", "x", "--profile", "me"])]))
ok("an unknown command refuses the file", refused_file([case("k-1", "ok", argv=["pagefeather", "frob", "x"])]))
ok("an unknown site verb refuses the file", refused_file([case("k-2", "ok", argv=["pagefeather", "site", "frob", "x"])]))
ok("an unknown flag refuses the file", refused_file([case("k-3", "ok", argv=["pagefeather", "site", "status", "x", "--wat"])]))
ok("a destructive flag on a read refuses the file", refused_file([
    case("k-4", "ok", argv=["pagefeather", "site", "status", "ls1220-a", "--delete-data"])]))
ok("--json in argv refuses the file", refused_file([case("k-5", "ok", argv=["pagefeather", "site", "status", "x", "--json"])]))
ok("db delete is not a verb: refused", refused_file([
    wcase("k-6", ["db", "delete", "planetscale", "--name", "ls1220-a"], "ls1220-a")]))

print("N2 writes and the delete spellings of 0.8.0")
reset_log()
rc, r, out, _ = drive([wcase("w-ok", ["site", "add", "ls1220-abc1"], "ls1220-abc1")])
raw = raw_rows(out)
ok("an add runs and passes", r["w-ok"]["status"] == "pass" and "site add ls1220-abc1" in stub_calls())
ok("the row records the kind add", r["w-ok"]["kind"] == "add")
ok("the intent row (started) is written before the final row", [x["status"] for x in raw] == ["started", "pass"])
for nm, sitename in (("w-bad1", "prod-site"), ("w-bad2", "ls1220-"), ("w-bad3", "LS1220-abc"), ("w-bad4", "ls1220-" + "a" * 17),
                     ("w-bad5", "ls1220-abc\n")):
    ok("write with site %r refuses the file" % sitename, refused_file([wcase(nm, ["site", "add", sitename], sitename)]))
ok("a write whose target is not its site refuses the file", refused_file([
    wcase("w-t", ["site", "add", "other"], "ls1220-abc1")]))
ok("a duplicate id refuses the file", refused_file([case("w-dup", "ok"), case("w-dup", "ok")]))
ok("N2 red case: remove ggc with the site name only in --report", refused_file([
    wcase("p2-add", ["site", "add", "ls1220-a"], "ls1220-a"),
    wcase("p2-del", ["site", "remove", "ggc", "--delete-data", "--confirm", "ggc", "--report", "ls1220-a.report"], "ls1220-a")]))
ok("prefix: remove ls1220-ab with ls1220-a added refuses the file", refused_file([
    wcase("p10-add", ["site", "add", "ls1220-a"], "ls1220-a"),
    wcase("p10-del", ["site", "remove", "ls1220-ab", "--delete-data", "--confirm", "ls1220-ab"], "ls1220-a")]))
ok("prefix: a case for ls1220-ab is refused at run time when only ls1220-a was added", refused_row([
    wcase("p10b-add", ["site", "add", "ls1220-a"], "ls1220-a"),
    wcase("p10b-del", ["site", "remove", "ls1220-ab", "--delete-data", "--confirm", "ls1220-ab"], "ls1220-ab")], "p10b-del")
   and "site remove" not in stub_calls())
ok("--confirm that is not the site refuses the file", refused_file([
    wcase("p-cf", ["site", "remove", "ls1220-a", "--delete-data", "--confirm", "ggc"], "ls1220-a")]))
ok("a target from a capture is refused for a write", refused_file([
    wcase("p13-add", ["site", "add", "ls1220-a"], "ls1220-a", capture={"T": "result.target"}),
    wcase("p13-del", ["site", "remove", "${T}", "--delete-data", "--confirm", "${T}", "--report", "ls1220-a.r"], "ls1220-a")]))
SPELLINGS = [
    ["worker", "remove", "T", "--keep-data"],
    ["site", "--edge", "cloudflare-wfp", "remove", "T", "--keep-data"],
    ["site", "--json", "remove", "T", "--keep-data"],
    ["bunny", "remove", SCR + "/d/T", "--keep-data"],
    ["azion", "remove", SCR + "/d/T", "--keep-data"],
    ["fastedge", "remove", SCR + "/d/T"],
    ["wasmer", "remove", SCR + "/d/T", "--discard-database", "--confirm", "own/T"],
    ["wasmer", "remove", SCR + "/d/T", "--keep-data", "--discard-uploads", "--confirm", "own/T"],
    ["bunny-jobs", "stop", "--ledger", SCR + "/d/T/run.json"],
    ["site", "jobs", "stop", "T", "--edge", "bunny", "--state", SCR + "/d/T"],
    ["site", "update", "T"],
    ["site", "rollback", "T", "--version", "v1", "--keep-data"],
    ["site", "hostname", "T", "add", "--edge", "cloudflare-wfp"],
    ["site", "hostname", "T", "status", "--edge", "cloudflare-wfp"],
    ["wfp", "site", "remove", "T", "--keep-data"],
    ["edge", "teardown", "--edge", "azion", "--yes", "--state", SCR + "/d/T"],
]
def spelling_target(word, scratch, target):
    # Replace only the synthetic target. A real macOS temp path contains /T/.
    if word == "T":
        return target
    if word == "own/T":
        return "own/" + target
    prefix = scratch + "/d/T"
    if word == prefix or word.startswith(prefix + "/"):
        return scratch + "/d/" + target + word[len(prefix):]
    return word


mac_scratch = "/private/var/folders/example/T/cli-matrix-test/scratch"
ok("delete spelling preserves the macOS temp parent", spelling_target(mac_scratch + "/d/T/run.json", mac_scratch, "ggc")
   == mac_scratch + "/d/ggc/run.json")
ok("delete spelling replaces only the target", spelling_target("T", mac_scratch, "ggc") == "ggc"
   and spelling_target("own/T", mac_scratch, "ggc") == "own/ggc")
for sp in SPELLINGS:
    label = " ".join(sp)
    ggc = [spelling_target(w, SCR, "ggc") for w in sp]
    ok("0.8.0 delete spelling, wrong target: refuses the file: %s" % label, refused_file([
        wcase("sp", [w for w in ggc], "ls1220-a", json=("--json" not in sp))]))
    real = [spelling_target(w, SCR, "ls1220-a") for w in sp]
    real = [w if w != "--confirm" else w for w in real]
    ok("0.8.0 delete spelling, site not added: refused before spawn: %s" % label,
       refused_row([wcase("sp", real, "ls1220-a", json=("--json" not in sp),
                          **({"upstash_id": "pf-edge-0123456789abcdef-wp-cron"} if "jobs" in " ".join(sp) else {}))], "sp") and stub_calls() == "")
ok("site hostname status with --read-only is a read", cm.classify(["site", "hostname", "x", "status", "--read-only",
                                                                  "--edge", "cloudflare-wfp"]).kind == "read")
ok("site jobs check is a read", cm.classify(["site", "jobs", "check", "x", "--edge", "bunny"]).kind == "read")
ok("edge teardown without --yes is a read", cm.classify(["edge", "teardown", "--edge", "azion", "--state", SCR + "/d/x"]).kind == "read")
ok("site hostname status WITHOUT --read-only is a delete-class write", cm.classify(
    ["site", "hostname", "x", "status", "--edge", "cloudflare-wfp"]).kind == "delete")
ok("site restore is an add", cm.classify(["site", "restore", "x", "--from", "/b", "--keep-source"]).kind == "add")
ok("--preflight makes any command a read", cm.classify(["site", "remove", "x", "--keep-data", "--preflight"]).kind == "read")
reset_log()
rc, r, _, _ = drive([wcase("x-del", ["site", "remove", "ls1220-del1", "--delete-data", "--confirm", "ls1220-del1"], "ls1220-del1")])
ok("a delete of a site not added is refused", r["x-del"]["status"] == "fail" and "refused" in r["x-del"]["error_message"] and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([
    wcase("y-add", ["site", "add", "ls1220-del2"], "ls1220-del2"),
    wcase("y-del", ["site", "remove", "ls1220-del2", "--delete-data", "--confirm", "ls1220-del2"], "ls1220-del2")])
ok("a delete of a site added earlier in the run runs", r["y-del"]["status"] == "pass" and "site remove ls1220-del2" in stub_calls())
reset_log()
rc, r, _, _ = drive([
    wcase("z-del", ["site", "remove", "ls1220-del3", "--delete-data", "--confirm", "ls1220-del3"], "ls1220-del3"),
    wcase("z-add", ["site", "add", "ls1220-del3"], "ls1220-del3")])
ok("a delete BEFORE the add is refused", r["z-del"]["status"] == "fail" and "refused" in r["z-del"]["error_message"])
reset_log()
rc, r, _, _ = drive([wcase("v-yes", ["edge", "teardown", "--edge", "azion", "--yes", "--state", SCR + "/s/ls1220-del5"], "ls1220-del5")])
ok("edge teardown --yes is a delete and is refused when not added", r["v-yes"]["status"] == "fail" and stub_calls() == "")
run_o = cm.Run("python3 x", cm.Scrubber(), set(), "0.8.0", {"A": ID_A})
dcase = {"id": "d", "site": "ls1220-a", "account": None}
dargv = ["pagefeather", "site", "remove", "ls1220-a", "--keep-data"]
try:
    run_o.execute_delete(dcase, dargv, True, {}, None, 5)
    refused_direct = False
except cm.CaseRefused:
    refused_direct = True
ok("execute_delete refuses a case with no account by itself", refused_direct)
run_o.added.add("ls1220-a")
try:
    run_o.execute_delete(dict(dcase, account="A"), dargv, True, {"CLOUDFLARE_ACCOUNT_ID": ID_A, "CLOUDFLARE_API_TOKEN": "t"}, None, 5)
    refused_direct = False
except cm.CaseRefused:
    refused_direct = True
ok("execute_delete refuses a group that was never checked", refused_direct)
try:
    run_o.execute(dargv, True, {}, None, 5)
    refused_direct = False
except cm.CaseRefused:
    refused_direct = True
ok("execute refuses a delete-class command", refused_direct)

print("#3518 safe settings and short credentials")
os.environ["OBJECT_CACHE_L2"] = "on"
os.environ["SECRET_X"] = "Q7"
reset_log()
rc, rows, out, _ = drive([case("safe-setting", "echo-config", env_pass=["STUB_LOG", "OBJECT_CACHE_L2", "SECRET_X"])])
log = open(out + ".logs/safe-setting.out").read()
record = open(out).read()
ok("a safe setting leaves the command and JSON intact", "--json" in rows["safe-setting"]["command"] and
   rows["safe-setting"]["status"] == "pass" and '"setting": "on"' in log)
ok("a short credential is scrubbed from the log and record", "Q7" not in log + record and "[REDACTED]" in log)
safe_scrub = cm.Scrubber()
cm.scrub_pass_value("OBJECT_CACHE_L2", "unexpected", safe_scrub)
cm.scrub_pass_value("OTHER_SETTING", "on", safe_scrub)
ok("unlisted settings and values remain secret", safe_scrub("unexpected on") == "[REDACTED] [REDACTED]")
file_scrub = cm.Scrubber()
safe_file = mkenv("safe-named-credential.env", "OBJECT_CACHE_L2=on\n")
cm.preload_needles([{"env_files": [safe_file]}], file_scrub)
ok("credential files always scrub even safe-looking settings", file_scrub("on") == "[REDACTED]")
os.environ.pop("OBJECT_CACHE_L2")
os.environ.pop("SECRET_X")

print("M4 secrets from env_pass and hex ids")
os.environ["SECRET_X"] = "envpass-secret-ZZZZ9999"
reset_log()
rc, r, out, _ = drive([case("leak-arg", "ok", argv=["pagefeather", "site", "status", "${SECRET_X}"],
                            env_pass=["STUB_LOG", "SECRET_X"])])
ok("${VAR} that holds a secret is refused, not run", r["leak-arg"]["error_kind"] == "refused" and stub_calls() == "")
reset_log()
rc, r, out, _ = drive([case("leak-env", "echox", env_pass=["STUB_LOG", "SECRET_X"])])
mdx = os.path.join(tmp, "x.md")
cm.main(["render", "--in", out, "--out", mdx])
blob = open(out).read() + open(mdx).read() + open(out + ".logs/leak-env.out").read()
ok("an env_pass value is a needle: absent from row, log and render", "ZZZZ9999" not in blob and r["leak-env"]["status"] == "pass")
reset_log()
rc, r, out, _ = drive([case("hex-1", "hex", argv=["pagefeather", "site", "status", "hex", "--domain", "${CLOUDFLARE_ACCOUNT_ID}"])])
mdh = os.path.join(tmp, "h.md")
hrc = cm.main(["render", "--in", out, "--out", mdh])
blob = open(out).read() + open(out + ".logs/hex-1.out").read() + (open(mdh).read() if os.path.exists(mdh) else "")
ok("a 32-hex id is cut to 8 characters in the row, the log and the render", ID_A not in blob and "aaaaaaaa" in blob and hrc == 0)
ok("the child still got the full id", ("--domain " + ID_A) in stub_calls())

print("#3484 log and render paths")
logroot = os.path.join(tmp, "log-root")
os.mkdir(logroot, 0o700)
target = os.path.join(tmp, "owned-target")
with open(target, "w") as f:
    f.write("original")
os.symlink(target, os.path.join(logroot, "case.out"))
try:
    cm.write_log(logroot, "case", "out", "changed")
    log_refused = False
except OSError:
    log_refused = True
ok("a linked log is refused and its target stays intact", log_refused and open(target).read() == "original")
linked_dir = os.path.join(tmp, "linked-logs")
os.symlink(logroot, linked_dir)
try:
    cm.write_log(linked_dir, "other", "out", "changed")
    dir_refused = False
except OSError:
    dir_refused = True
ok("a linked log directory is refused", dir_refused and not os.path.exists(os.path.join(logroot, "other.out")))
os.chmod(logroot, 0o755)
try:
    cm.write_log(logroot, "other", "out", "changed")
    mode_refused = False
except OSError:
    mode_refused = True
ok("a public log directory is refused", mode_refused)
with open(target, "w") as f:
    f.write("original")
render_gitroot = os.path.join(tmp, "render-git")
os.makedirs(os.path.join(render_gitroot, ".git"))
os.makedirs(os.path.join(render_gitroot, "s"))
render_link = os.path.join(tmp, "render-link.md")
os.symlink(target, render_link)
render_input = mkenv("render-input.jsonl", json.dumps({"id": "a", "status": "pass"}) + "\n")
rc = cm.main(["render", "--in", render_input, "--out", render_link])
ok("render refuses a linked output", rc == 2 and open(target).read() == "original")
git_render = os.path.join(render_gitroot, "s", "output.jsonl")
rc = cm.main(["render", "--in", render_input, "--out", git_render])
ok("render in a work tree only writes Markdown", rc == 2 and not os.path.exists(git_render))
rc = cm.main(["render", "--in", render_input, "--out", os.path.join(render_gitroot, "s", "output.md")])
ok("render permits a Markdown report in a work tree", rc == 0)

print("M5 the run record")
reset_log()
rc, r, out, _ = drive([wcase("rec-1", ["site", "add", "ls1220-r1"], "ls1220-r1")])
before = open(out).read()
rc2, _, _, msg2 = drive([case("again", "ok")], out=out)
ok("a second run on an existing --out is refused and keeps the first rows", rc2 == 2 and open(out).read() == before)
wrap = os.path.join(tmp, "wrap.py")
with open(wrap, "w") as f:
    f.write("import sys\nsys.path.insert(0, %r)\nimport cli_matrix as cm\ncm.ALLOWED_HASHES = {'A': %r}\ncm.DENY_HASHES = {}\n"
            "cm.PINNED_TARBALL_SHA256 = %r\nsys.exit(cm.main(sys.argv[1:]))\n" % (LIVE, sha(ID_A), TARBALL))
kdir = os.path.join(tmp, "kill")
os.makedirs(kdir)
kcases = os.path.join(kdir, "cases.json")
with open(kcases, "w") as f:
    json.dump({"accounts": {"A": ID_A}, "scratch_root": SCR, "tarball_shasum": TARBALL,
               "cases": [wcase("kill-add", ["site", "add", "ls1220-kill1"], "ls1220-kill1")]}, f)
kout = os.path.join(kdir, "out.jsonl")
p = subprocess.run([sys.executable, "-I", wrap, "run", "--cases", kcases, "--out", kout, "--vantage", "v", "--npx-cmd", NPX,
                    "--cf-api", CF, "--pack-cmd", PACK], capture_output=True, timeout=60)
kr = raw_rows(kout)
ok("a driver killed during an add leaves the intent row", p.returncode == -9 and len(kr) == 1 and kr[0]["status"] == "started"
   and kr[0]["site"] == "ls1220-kill1" and kr[0]["kind"] == "add")
reset_log()
rc, r, _, _ = drive([wcase("rd", ["site", "remove", "ls1220-kill1", "--delete-data", "--confirm", "ls1220-kill1"], "ls1220-kill1")],
                    extra=["--record", kout])
ok("a started add in --record lets a delete of that site run", r["rd"]["status"] == "pass")
forged = mkenv("forged.jsonl", json.dumps({"status": "pass", "site": "ls1220-z", "version": cm.GRAMMAR_VERSION, "tarball": TARBALL, "verb": "site add", "kind": "read"}) + "\n"
               + json.dumps({"status": "pass", "site": "ls1220-y", "version": cm.GRAMMAR_VERSION, "tarball": TARBALL, "verb": "site status"}) + "\n")
reset_log()
rc, r, _, _ = drive([wcase("rec-del", ["site", "remove", "ls1220-z", "--delete-data", "--confirm", "ls1220-z"], "ls1220-z")],
                    extra=["--record", forged])
ok("a record row that is not an add does not permit a delete", r["rec-del"]["status"] == "fail" and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([wcase("rec-del2", ["site", "remove", "ls1220-y", "--delete-data", "--confirm", "ls1220-y"], "ls1220-y")],
                    extra=["--record", forged])
ok("a record row with no kind does not permit a delete", r["rec-del2"]["status"] == "fail" and stub_calls() == "")
failedadd = mkenv("failedadd.jsonl", json.dumps({"status": "fail", "site": "ls1220-f", "version": cm.GRAMMAR_VERSION, "tarball": TARBALL, "kind": "add"}) + "\n")
reset_log()
rc, r, _, _ = drive([wcase("rec-del3", ["site", "remove", "ls1220-f", "--delete-data", "--confirm", "ls1220-f"], "ls1220-f")],
                    extra=["--record", failedadd])
ok("a FAILED add in --record still permits the delete of its leftovers", r["rec-del3"]["status"] == "pass")
rend = os.path.join(tmp, "k.md")
ok("render shows a started row", cm.main(["render", "--in", kout, "--out", rend]) == 0 and "started" in open(rend).read())

print("cell rules: shared helpers")
OUTSIDE = os.path.join(tmp, "outside")
os.makedirs(OUTSIDE, exist_ok=True)
PS = {"A": ID_A, "prod": ID_P}
DD = SCR + "/d/"


def pcase(cid, argv, site, **kw):
    kw.setdefault("account", "prod")
    kw.setdefault("env_files", [cred_prod])
    return wcase(cid, argv, site, **kw)


def rcase(cid, argv, **kw):
    """A read case on a chosen argv."""
    kw.setdefault("account", "A")
    return case(cid, "x", argv=["pagefeather"] + argv, **kw)


def row_refused(cases, cid, why, **kw):
    """One case is refused at run time with a message that holds `why`, and the stub CLI never started."""
    reset_log()
    rc, r, out, msg = drive(cases, **kw)
    return cid in r and r[cid]["status"] == "fail" and r[cid]["error_kind"] == "refused" \
        and why in (r[cid]["error_message"] or "") and stub_calls() == ""


print("N3 edge setup and edge teardown --yes on the prod account")
ok("edge setup on prod is refused", refused_file([pcase("n3-a", [
    "edge", "setup", "--edge", "cloudflare-wfp", "--zone-name", "example.com", "--state", DD + "ls1220-a"], "ls1220-a")],
    "N3", accounts=PS))
ok("edge teardown --yes on prod is refused (the ernst probe)", refused_file([pcase("n3-b", [
    "edge", "teardown", "--edge", "cloudflare-wfp", "--zone-name", "example.com", "--yes", "--state", DD + "ls1220-a"],
    "ls1220-a")], "N3", accounts=PS))
ok("wfp setup on prod is refused", refused_file([pcase("n3-c", [
    "wfp", "setup", "--zone-name", "example.com", "--state", DD + "ls1220-a"], "ls1220-a")], "N3", accounts=PS))
ok("bunny setup on prod is refused", refused_file([pcase("n3-d", [
    "bunny", "setup", DD + "ls1220-a", "--kind", "sqlite"], "ls1220-a")], "N3", accounts=PS))
ok("prod is read from the hash, not from the label", cm.is_prod({"notprod": ID_P}, "notprod"))
ok("a prod id under another label is refused before any case", refused_file([pcase("n3-e", [
    "edge", "setup", "--edge", "cloudflare-wfp", "--zone-name", "example.com", "--state", DD + "ls1220-a"], "ls1220-a",
    account="notprod")], "label", accounts={"notprod": ID_P}))
reset_log()
rc, r, _, _ = drive([
    rcase("n3-dry", ["edge", "teardown", "--edge", "cloudflare-wfp", "--zone-name", "example.com", "--state", DD + "ls1220-a"],
          account="prod", env_files=[cred_prod]),
    rcase("n3-pre", ["edge", "setup", "--edge", "cloudflare-wfp", "--zone-name", "example.com", "--preflight"],
          account="prod", env_files=[cred_prod]),
    rcase("n3-help", ["edge", "teardown", "--help"], account="prod", env_files=[cred_prod])], accounts=PS,
    header={"cr_zone": {"zone": "example.com", "issue": 3485, "zone_id_sha256": sha("zone-id-for-n3")}})
ok("a dry run, --preflight and --help run on prod", all(r[i]["status"] == "pass" for i in ("n3-dry", "n3-pre", "n3-help")))
reset_log()
rc, r, _, _ = drive([wcase("n3-ok", ["edge", "setup", "--edge", "cloudflare-wfp", "--zone-name", "example.com",
                                      "--state", DD + "ls1220-a"], "ls1220-a")], accounts=PS)
ok("edge setup on a test account still runs", r["n3-ok"]["status"] == "pass")

print("N4 WfP writes on prod need the cr_zone and the zone id")
ZID = "zone-id-value-for-test-0123456789"
cred_prodz = mkenv("cred-prodz.env", "CLOUDFLARE_API_TOKEN=tokprod\nWFP_SAAS_ZONE_ID=%s\n" % ZID)
cred_prodz2 = mkenv("cred-prodz2.env", "CLOUDFLARE_API_TOKEN=tokprod\nWFP_SAAS_ZONE_ID=another-zone-id-value-9876543210\n")
CZ = {"zone": "example.com", "issue": 3485, "zone_id_sha256": sha(ZID)}
PEH = {"STUB_LOG": sha(STUB_LOG)}
w_add = ["site", "add", "ls1220-w1", "--edge", "cloudflare-wfp"]
ok("a WfP write on prod with no cr_zone is refused", refused_file([pcase("n4-a", w_add, "ls1220-w1", env_files=[cred_prodz])], "N4", accounts=PS))
ok("wfp site add on prod with no cr_zone is refused", refused_file(
    [pcase("n4-d", ["wfp", "site", "add", "ls1220-w1"], "ls1220-w1", env_files=[cred_prodz])], "N4", accounts=PS))
ok("a WfP write on prod whose environment has no WFP_SAAS_ZONE_ID is refused before the child", row_refused(
    [pcase("n4-b", w_add, "ls1220-w1")], "n4-b", "N4", accounts=PS, header={"cr_zone": CZ}))
ok("a WfP write on prod whose zone id is another zone is refused before the child", row_refused(
    [pcase("n4-c", w_add, "ls1220-w1", env_files=[cred_prodz2])], "n4-c", "N4", accounts=PS, header={"cr_zone": CZ}))
ok("--zone-name on a site verb is refused (the 0.8.0 site verbs have no such flag)", refused_file(
    [pcase("n4-z", w_add + ["--zone-name", "example.com"], "ls1220-w1", env_files=[cred_prodz])], "--zone-name", accounts=PS,
    header={"cr_zone": CZ}))
ok("a cr_zone with an issue that is a string is refused", refused_file(
    [pcase("n4-e", w_add, "ls1220-w1", env_files=[cred_prodz])], "cr_zone", accounts=PS,
    header={"cr_zone": dict(CZ, issue="3485")}))
ok("a cr_zone with no zone_id_sha256 is refused", refused_file(
    [pcase("n4-f", w_add, "ls1220-w1", env_files=[cred_prodz])], "cr_zone", accounts=PS,
    header={"cr_zone": {"zone": "example.com", "issue": 3485}}))
reset_log()
rc, r, _, _ = drive([
    pcase("n4-ok", w_add, "ls1220-w1", env_files=[cred_prodz]),
    pcase("n4-ok2", ["wfp", "site", "add", "ls1220-w2"], "ls1220-w2", env_files=[cred_prodz]),
    rcase("n4-read", ["site", "status", "ls1220-w1", "--edge", "cloudflare-wfp"], account="prod", env_files=[cred_prod])],
    accounts=PS, header={"cr_zone": CZ, "prod_env_sha256": PEH})
ok("with the cr_zone and the matching zone id a WfP write on prod runs", r["n4-ok"]["status"] == "pass" and r["n4-ok2"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([wcase("n4-test", w_add, "ls1220-w1"), rcase("n4-read2", ["site", "status", "ls1220-w1", "--edge", "cloudflare-wfp"],
                                                                account="prod", env_files=[cred_prod])], accounts=PS)
ok("a WfP write on a test account and a WfP read on prod need no cr_zone",
   r["n4-test"]["status"] == "pass" and r["n4-read2"]["status"] == "pass")

print("N5 Bunny add and Azure fixture flags")
psfile = mkenv("ps.env", "PSCALE_TEST_X=planetscale-test-value-123\n")
ps_lab = {"path": psfile, "label": "planetscale-test"}
b1 = DD + "ls1220-b1"
ok("bunny add with no --kind is refused", refused_file([wcase("n5-a", ["bunny", "add", b1], "ls1220-b1")], "N5"))
ok("bunny add --kind mysql with no --mysql-config is refused", refused_file(
    [wcase("n5-b", ["bunny", "add", "--kind", "mysql", b1], "ls1220-b1")], "N5"))
ok("a --mysql-config that is not an env_file is refused", refused_file(
    [wcase("n5-c", ["bunny", "add", "--kind", "mysql", b1, "--mysql-config", psfile], "ls1220-b1")], "N5"))
ok("a --mysql-config env_file with no planetscale-test label is refused", refused_file(
    [wcase("n5-d", ["bunny", "add", "--kind", "mysql", b1, "--mysql-config", psfile], "ls1220-b1", env_files=[cred, psfile])], "N5"))
ok("site add --edge bunny with no sqlite and no mysql flags is refused", refused_file(
    [wcase("n5-e", ["site", "add", "ls1220-b1", "--edge", "bunny", "--state", b1], "ls1220-b1")], "N5"))
ok("site add --edge bunny with an unlabelled --attach is refused", refused_file(
    [wcase("n5-f", ["site", "add", "ls1220-b1", "--edge", "bunny", "--state", b1, "--db", "mysql", "--attach", psfile], "ls1220-b1",
           env_files=[cred, psfile])], "N5"))
ok("an Azure fixture flag is refused", refused_file(
    [rcase("n5-g", ["bunny", "check", b1, "--azure-firewall-id", "x"])], "Azure"))
reset_log()
rc, r, _, _ = drive([
    wcase("n5-ok1", ["bunny", "add", "--kind", "sqlite", b1], "ls1220-b1"),
    wcase("n5-ok2", ["bunny", "add", "--kind", "mysql", DD + "ls1220-b2", "--mysql-config", psfile], "ls1220-b2",
          env_files=[cred, ps_lab]),
    wcase("n5-ok3", ["site", "add", "ls1220-b3", "--edge", "bunny", "--state", DD + "ls1220-b3", "--db", "sqlite"], "ls1220-b3"),
    wcase("n5-ok4", ["site", "add", "ls1220-b4", "--edge", "bunny", "--state", DD + "ls1220-b4", "--db", "mysql", "--attach", psfile],
          "ls1220-b4", env_files=[cred, ps_lab])])
ok("sqlite and a planetscale-test config run", all(r[i]["status"] == "pass" for i in ("n5-ok1", "n5-ok2", "n5-ok3", "n5-ok4")))

print("N6 the source checkout and the tarball")
SRC = os.path.join(SCR, "src")
os.makedirs(SRC)


def git(*a):
    r_ = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"] + list(a), cwd=SRC, capture_output=True,
                        env={"PATH": os.environ.get("PATH", ""), "HOME": tmp})
    assert r_.returncode == 0, a
    return r_.stdout.decode().strip()


git("init", "-q")
# Simulate the generated dependencies missing from a clean clone (#4158).
runtime = Path(SRC, "runtime")
runtime.mkdir()
(runtime / "prepare.sh").write_text("""set -eu
test -f node_modules/prepared
test -z "${CLOUDFLARE_API_TOKEN-}${PF_SECRET-}${PF_ENGINE_BASE_URL-}"
mkdir vendor
echo loader > vendor/php_8_3.js
test ! -f node_modules/fail-after-loader
""")
tools = Path(tmp, "matrix-bin")
tools.mkdir()
npm = tools / "npm"
npm.write_text("""#!/bin/sh
set -eu
test "$1" = ci
case " $* " in *" --ignore-scripts "*) ;; *) exit 1 ;; esac
test -z "${CLOUDFLARE_API_TOKEN-}${PF_SECRET-}${NPM_TOKEN-}${STUB_LOG-}"
test -d "$HOME" && test -d "$TMPDIR" && test -d "$npm_config_cache" || exit 1
mkdir node_modules
touch node_modules/prepared
""")
npm.chmod(0o700)
with open(os.path.join(SRC, "f.txt"), "w") as f:
    f.write("x\n")
Path(SRC, ".gitignore").write_text("runtime/node_modules/\nruntime/vendor/\n")
git("add", ".")
git("commit", "-q", "-m", "x")
SRCSHA = git("rev-parse", "HEAD")
cm.PINNED_SOURCE_SHA = SRCSHA
src_case = lambda cid, d, src=SRC: wcase(cid, ["bunny", "add", "--kind", "sqlite", DD + d, "--source", src], d)
ok("--source with no source_sha in the header is refused", refused_file([src_case("n6-a", "ls1220-s1")], "N6"))
with patch.dict(os.environ, PATH=str(tools) + os.pathsep + os.environ["PATH"],
                PF_ENGINE_BASE_URL="ignored", NPM_TOKEN="ignored"):
    reset_log()
    rc, r, _, _ = drive([src_case("n6-ok", "ls1220-s1")], header={"source_sha": SRCSHA})
    ok("a clean checkout at the pinned sha runs", r["n6-ok"]["status"] == "pass")
    # Share the pinned source, never the run directory or ledger from n6-ok (#3726).
    rc, r, _, _ = drive([src_case("seq-a", "ls1220-seqa"), src_case("seq-b", "ls1220-seqb")], header={"source_sha": SRCSHA})
    ok("source writes stay in each case checkout", rc == 0 and set(r) == {"seq-a", "seq-b"}
       and all(x["status"] == "pass" and x.get("bunny_name") for x in r.values())
       and r["seq-a"]["bunny_name"] != r["seq-b"]["bunny_name"]
       and not os.path.exists(os.path.join(SRC, "ignored-build")))
    real_child = cm.run_child
    for command in (["npm", "ci"], ["bash", "prepare.sh"]):
        def failed_cleanup(cmd, *args, **kwargs):
            if cmd[:2] == command:
                return None, "", "", 600, "timeout_cleanup_failed"
            return real_child(cmd, *args, **kwargs)

        reset_log()
        with patch.object(cm, "run_child", failed_cleanup):
            rc, rows, _, _ = drive([src_case("timeout", "ls1220-timeout"), case("later", "ok")],
                                   header={"source_sha": SRCSHA})
        ok("failed cleanup in %s stops the matrix (#4634)" % command[0],
           rc == 1 and rows["timeout"]["status"] == "fail" and rows["timeout"].get("stop_run")
           and rows["timeout"].get("envelope_reason") == "timeout_cleanup_failed"
           and "later" not in rows and not stub_calls())

    az = wcase("az-prep", ["azion", "setup", DD + "ls1220-azprep", "--source", SRC,
                           "--wordpress-archive", SCR + "/wp.zip"], "ls1220-azprep")
    rc, rows, _, _ = drive([az], header={"source_sha": SRCSHA})
    ok("Azion setup receives the runtime dependencies without a Bunny loader", rc == 0 and rows["az-prep"]["status"] == "pass")
    build = wcase("az-build", ["azion", "build", DD + "ls1220-azbuild", "--source", SRC,
                               "--wordpress-archive", SCR + "/wp.zip", "--out", SCR + "/site.mjs"], "ls1220-azbuild")
    rc, rows, _, _ = drive([build], header={"source_sha": SRCSHA})
    ok("Azion build receives the same runtime dependencies", rc == 0 and rows["az-build"]["status"] == "pass")
    azprep = Path(DD + "ls1220-azprep")
    azprep.mkdir(mode=0o700, parents=True, exist_ok=True)
    (azprep / "site.json").write_text(json.dumps(dict(name="pf-azion-prep", account_id=ID_A,
                                                    backend="sqlite", workers_subdomain="example")))
    for cid, command in (("az-wfp", ["wfp", "site", "add", "ls1220-azprep", "--edge", "azion", "--state", DD + "ls1220-azprep"]),
                         ("az-add", ["azion", "add", DD + "ls1220-azprep"]),
                         ("az-site", ["site", "add", "ls1220-azprep", "--edge", "azion", "--state", DD + "ls1220-azprep"])):
        add = wcase(cid, command + ["--source", SRC], "ls1220-azprep")
        rc, rows, _, _ = drive([add], header={"source_sha": SRCSHA})
        ok(cid + " receives dependencies for the ops worker in a fresh clone", rc == 0 and rows[cid]["status"] == "pass")
    for edge, name in (("azion", "ls1220-azprep"), ("bunny", "ls1220-bnprep")):
        initial = (src_case("initial", name) if edge == "bunny" else
                   wcase("initial", [edge, "add", DD + name, "--source", SRC], name))
        update = wcase("renew", [edge, "update", DD + name, "--source", SRC], name)
        if edge == "azion":
            reset_log()
            with patch.object(cm, "prepare_runtime", side_effect=[cm.CaseRefused("refused: preparation failed"), None]):
                _, rejected, _, _ = drive([initial, update], header={"source_sha": SRCSHA})
            ok("a refused preparation gives no authority to update (#4168)",
               "preparation failed" in rejected["initial"]["error_message"]
               and "earlier case" in (rejected["renew"].get("error_message") or "") and not stub_calls())
        aliases = [wcase(cid, prefix + ["update", name, "--edge", edge, "--state", DD + name,
                                          "--source", SRC], name)
                   for cid, prefix in (("short", ["site"]), ("long", ["wfp", "site"]))]
        rc, rows, _, _ = drive([initial, update, *aliases], header={"source_sha": SRCSHA})
        for cid in ("short", "long"):
            ok(edge + " " + cid + " site update prepares a private clone",
               rows.get(cid, {}).get("status") == "pass" and not (Path(SRC) / "ignored-build").exists())
        ok(edge + " source add records the site before update", rows["initial"]["status"] == "pass")
        ok(edge + " update rebuilds dependencies in a fresh clone after a matching add",
           rc == 0 and rows["renew"]["status"] == "pass" and not os.path.exists(os.path.join(SRC, "ignored-build")))
        with patch.object(cm, "prepare_runtime") as prepare:
            ok(edge + " update without a matching add is refused before preparing runtime",
               row_refused([update], "renew", "earlier case", header={"source_sha": SRCSHA}) and not prepare.called)
    real_prepare = cm.prepare_runtime

    def dirty_checkout(parsed, checkout, temp):
        real_prepare(parsed, checkout, temp)
        Path(checkout, "f.txt").write_text("changed")

    with patch.object(cm, "prepare_runtime", dirty_checkout):
        ok("preparation cannot change tracked source (#4171)", row_refused(
            [src_case("dirty-prep", "ls1220-dirty")], "dirty-prep", "changed during preparation",
            header={"source_sha": SRCSHA}))

    def move_checkout(parsed, checkout, temp):
        real_prepare(parsed, checkout, temp)
        git("-C", checkout, "commit", "--allow-empty", "-qm", "changed HEAD")

    with patch.object(cm, "prepare_runtime", move_checkout):
        ok("preparation cannot move a clean private HEAD (#4171)", row_refused(
            [src_case("moved-prep", "ls1220-moved")], "moved-prep", "changed during preparation",
            header={"source_sha": SRCSHA}))

    # Change only the original checkout, after the private clone is ready.
    late_file = Path(SRC, "late-untracked")
    original_case = cm.run_case

    def dirty_original(parsed, checkout, temp):
        real_prepare(parsed, checkout, temp)
        late_file.touch()

    def clean_between_cases(*args, **kwargs):
        try:
            return original_case(*args, **kwargs)
        finally:
            late_file.unlink(missing_ok=True)

    name = "ls1220-azprep"
    late_add = wcase("late-add", ["azion", "add", DD + name, "--source", SRC], name)
    late_update = wcase("late-update", ["azion", "update", DD + name, "--source", SRC], name)
    _, added, add_record, _ = drive([late_add], header={"source_sha": SRCSHA})
    ok("the control add for late update passed", added["late-add"]["status"] == "pass")
    with patch.object(cm, "prepare_runtime", dirty_original), patch.object(cm, "run_case", clean_between_cases):
        reset_log()
        _, rejected, intent_log, _ = drive([late_add, late_update], header={"source_sha": SRCSHA})
        ok("add rechecks the original source after preparation (#4171)",
           "clean checkout" in (rejected["late-add"].get("error_message") or "") and not stub_calls())
        ok("a late refusal leaves no add intent or update authority (#4171)",
           "earlier case" in (rejected["late-update"].get("error_message") or "")
           and all(row["status"] != "started" for row in raw_rows(intent_log)) and not stub_calls())
        reset_log()
        _, rejected, _, _ = drive([late_update], header={"source_sha": SRCSHA}, extra=["--record", add_record])
        ok("update rechecks the original source after preparation (#4171)",
           "clean checkout" in (rejected["late-update"].get("error_message") or "") and not stub_calls())

    # A late patch can fail after the loader already exists (#4167).
    npm.write_text(npm.read_text() + "touch node_modules/fail-after-loader\n")
    ok("a partial loader refuses Bunny before CLI launch", row_refused(
        [src_case("partial", "ls1220-partial")], "partial", "preparing the pinned Bunny loader failed",
        header={"source_sha": SRCSHA}))
    npm.write_text("#!/bin/sh\nexit 0\n")
    ok("a failed loader step refuses Bunny before CLI launch", row_refused(
        [src_case("loader", "ls1220-loader")], "loader", "loader", header={"source_sha": SRCSHA}))
    npm.write_text("#!/bin/sh\nexit 3\n")
    status = rcase("az-status", ["azion", "status", DD + "ls1220-azprep", "--source", SRC])
    rc, rows, _, _ = drive([status], header={"source_sha": SRCSHA})
    ok("Azion reads run without npm ci", rc == 0 and rows["az-status"]["status"] == "pass")
    ok("a failed install refuses the case before CLI launch", row_refused(
        [az], "az-prep", "npm ci", header={"source_sha": SRCSHA}))
    ok("preparation leaves neither checkout nor ignored dependencies behind",
       not list(Path(SCR).glob("cli-matrix-source-*")) and not (runtime / "node_modules").exists()
       and not (runtime / "vendor").exists())
dirty = os.path.join(SRC, "dirty.txt")
with open(dirty, "w") as f:
    f.write("y\n")
ok("a dirty checkout is refused before the case", row_refused([src_case("n6-b", "ls1220-s2")], "n6-b", "clean", header={"source_sha": SRCSHA}))
os.unlink(dirty)
ok("a checkout at another sha is refused", "pinned" in cm.source_problem(SRC, "0" * 40))
os.makedirs(os.path.join(SRC, "sub"), exist_ok=True)
ok("a subdirectory of a checkout is refused", row_refused(
    [src_case("n6-d", "ls1220-s4", src=os.path.join(SRC, "sub"))], "n6-d", "top level", header={"source_sha": SRCSHA}))
ok("a source_sha that is not 40 hex is refused", refused_file([src_case("n6-e", "ls1220-s5")], "source_sha", header={"source_sha": "abc"}))
exclude = os.path.join(SRC, ".git", "info", "exclude")
with open(exclude, "a") as f:
    f.write("\nignored.txt\n")
ignored = os.path.join(SRC, "ignored.txt")
with open(ignored, "w") as f:
    f.write("fixture\n")
ok("an ignored source file is refused", row_refused(
    [src_case("n6-ignored", "ls1220-s6")], "n6-ignored", "clean", header={"source_sha": SRCSHA}))
os.unlink(ignored)
cm.PINNED_SOURCE_SHA = "0" * 40
ok("a header cannot choose the source pin", refused_file(
    [src_case("n6-pin", "ls1220-s7")], "source_sha", header={"source_sha": SRCSHA}))
cm.PINNED_SOURCE_SHA = SRCSHA
cm.PINNED_TARBALL_SHA256 = "0" * 64
reset_log()
rc, r, _, msg = drive([case("tb-pin", "ok")])
ok("a matching pack and header cannot choose the tarball pin", rc == 2 and not r and "tarball" in msg)
cm.PINNED_TARBALL_SHA256 = TARBALL
reset_log()
rc, r, _, _ = drive([case("tb-1", "ok")])
ok("the row records the tarball sha256", r["tb-1"]["tarball"] == TARBALL)
reset_log()
rc, r, _, msg = drive([case("tb-2", "ok")], header={"tarball_shasum": "0" * 64})
ok("a tarball that does not match refuses the run before any case", rc == 2 and r == {} and stub_calls() == "" and "tarball" in msg)
reset_log()
rc, r, _, msg = drive([case("tb-3", "ok")], header={"tarball_shasum": None})
ok("no tarball_shasum in the header refuses the run", rc == 2 and r == {} and stub_calls() == "" and "tarball_shasum" in msg)
reset_log()
rc, r, _, msg = drive([case("tb-4", "ok")], extra=["--pack-cmd", "false"])
ok("a pack that fails refuses the run", rc == 2 and r == {} and stub_calls() == "")
reset_log()
rc, r, _, _ = drive([{"id": "tb-5", "argv": ["pagefeather", "site", "status", "x"], "not_run": "no account"}], header={"tarball_shasum": None})
ok("a file of only not-run cases needs no tarball", rc == 0 and r["tb-5"]["status"] == "not_run")

def published_archive_cases():
    # Exercise the default command construction with no registry or provider calls.
    cf = mkenv("published.json", json.dumps({
        "scratch_root": SCR, "tarball_shasum": TARBALL,
        "cases": [{"id": "help", "argv": ["pagefeather", "site", "status", "--edge", "bunny", "--help"],
                   "json": False}]}))
    for label, payload in (("valid", b"stub tarball bytes"), ("changed", b"different bytes")):
        launched = []

        def child(cmd, env, cwd, timeout):
            if cmd[:2] == ["npm", "pack"]:
                ok("pack requests the exact published version", cmd[2] == "pagefeather@0.8.0")
                (Path(cwd) / "archive.tgz").write_bytes(payload)
            else:
                archive = Path(env["HOME"]) / "pagefeather.tgz"
                launched.append(archive)
                ok("npx uses only the checked local archive",
                   cmd == ["npx", "--offline", "--yes", "--package=file:" + str(archive), "--",
                           "pagefeather", "site", "status", "--edge", "bunny", "--help"]
                   and archive.read_bytes() == payload)
            return 0, "", "", 0, None

        out = cf + "." + label
        with patch.object(cm, "run_child", child), contextlib.redirect_stderr(io.StringIO()):
            rc = cm.main(["run", "--cases", cf, "--out", out, "--vantage", "offline"])
        if label == "valid":
            ok("one launch and temporary archive removed", rc == 0 and len(launched) == 1 and not launched[0].exists())
        else:
            ok("wrong pack bytes prevent execution and output", rc == 2 and not launched and not Path(out).exists())


published_archive_cases()


# #3755: candidate mode must run the bytes it verified, never the default npm release.
def candidate_cases():
    import tarfile
    readme = (Path(LIVE) / "README.md").read_text()
    ok("candidate source matches the documented build", f"`source_sha` must be `{cm.CANDIDATE_SOURCE}`" in readme)
    ok("candidate digest matches the documented build", f"`tarball_shasum` must be `{cm.CANDIDATE_SHA256}`" in readme)

    # Check the executable recipe as well as the prose. The first checksum
    # verifies the published input, the second verifies the local build (#3778).
    section = readme.partition("## Replay a reviewed pull request build")[2].partition("\n## ")[0]
    block = section.partition("```sh\n")[2].partition("\n```")[0]
    lines = [line.strip() for line in block.splitlines()]
    fetch = "git fetch origin refs/pull/3802/head"
    ok("recipe fetches the reviewed PR head before checking the runtime",
       fetch in lines and lines.index(fetch) < next((i for i, line in enumerate(lines) if line.startswith("git diff ")), -1))
    ok("recipe pins the candidate revision",
       [line for line in lines if line.startswith("rev=")] == [f"rev={cm.CANDIDATE_SOURCE}"])
    ok("recipe checks the published archive then the candidate archive",
       [line for line in lines if "shasum -a 256 -c" in line] == [
           f"echo '{digest}  pagefeather-{cm.CANDIDATE_VERSION}.tgz' | shasum -a 256 -c -"
           for digest in ("0140f727b340a12a1d75c04660b4a563a145e73a5d8bd47445fab7b253289678", cm.CANDIDATE_SHA256)
       ])

    def make_archive(label, name="pagefeather", version=cm.CANDIDATE_VERSION, extra=None):
        path = os.path.join(tmp, label + ".tgz")
        manifest = json.dumps({"name": name, "version": version})
        entry = """console.log(JSON.stringify({schema:1,ok:true,code:0,command:'site status',
              site:'x',result:{candidate:true},error:null}));"""
        with tarfile.open(path, "w:gz") as tar:
            for member, payload in [("package/package.json", manifest), ("package/bin/pagefeather.mjs", entry)]:
                info = tarfile.TarInfo(member)
                data = payload.encode()
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            if extra:
                tar.addfile(extra)
        return path, hashlib.sha256(Path(path).read_bytes()).hexdigest()

    def refuses(label, fn, message, error=cm.FileRefused):
        try:
            fn()
        except error as exc:
            ok(label, message in str(exc))
        else:
            ok(label, False)

    archive, digest = make_archive("candidate")
    changed, changed_digest = make_archive("changed", extra=tarfile.TarInfo("package/NOTICE"))
    ok("alternate candidate has a different digest", digest != changed_digest)
    # The alternate archive is usable when pinned. Only its digest rules it out below.
    with tempfile.TemporaryDirectory(dir=tmp) as private, patch.object(cm, "CANDIDATE_SHA256", changed_digest):
        ok("alternate candidate stages with its own digest", bool(cm.stage_candidate(changed, private)))

    directory = tarfile.TarInfo("package/assets")
    directory.type = tarfile.DIRTYPE
    for label, extra in [
        ("prefix", tarfile.TarInfo("other/file")), ("directory", directory),
        ("empty segment", tarfile.TarInfo("package//file")), ("dot", tarfile.TarInfo("package/./file")),
        ("parent", tarfile.TarInfo("package/bin/../file")),
    ]:
        path, pin = make_archive(label, extra=extra)
        with tempfile.TemporaryDirectory(dir=tmp) as private, patch.object(cm, "CANDIDATE_SHA256", pin):
            refuses("candidate rejects " + label, lambda: cm.stage_candidate(path, private), "unexpected candidate archive member")
    for label, fields in [("name", {"name": "other"}), ("version", {"version": "0.0.0"})]:
        path, pin = make_archive(label, **fields)
        with tempfile.TemporaryDirectory(dir=tmp) as private, patch.object(cm, "CANDIDATE_SHA256", pin):
            refuses("candidate rejects manifest " + label, lambda: cm.stage_candidate(path, private), "does not match the CLI grammar")
    with tempfile.TemporaryDirectory(dir=tmp) as private, patch.object(cm, "CANDIDATE_SHA256", digest):
        link = Path(private) / "link"
        link.symlink_to(archive)
        refuses("candidate rejects symlink to pinned bytes", lambda: cm.stage_candidate(link, private), "regular archive")
        manifest = Path(private) / "package/package.json"
        manifest.parent.mkdir()
        manifest.write_text("preserve")
        refuses("candidate requires exclusive creation", lambda: cm.stage_candidate(archive, private), "", FileExistsError)
        ok("existing manifest unchanged", manifest.read_text() == "preserve")

    source = "a" * 40
    with patch.object(cm, "CANDIDATE_SHA256", digest), patch.object(cm, "CANDIDATE_SOURCE", source), \
            patch.object(cm, "check_group") as checked:
        header = dict(scratch_root=SCR, source_sha=source, tarball_shasum=digest)
        for field in header:
            missing = header.copy()
            del missing[field]
            refuses("candidate needs " + field, lambda: cm.validate_header(missing, candidate=True), "candidate needs")
        refuses("candidate record needs the exact source", lambda: cm.check_build(
            dict(candidate_sha=SRCSHA, tarball=digest), True), "does not match the reviewed candidate")
        for label, record in [("source", dict(candidate_sha=source, tarball=TARBALL)), ("digest", dict(tarball=digest))]:
            refuses("published record refuses candidate " + label, lambda: cm.check_build(record, False), "cannot mix")

        def attempt(label, file=archive, extra=(), **replace):
            doc = dict(accounts={"A": ID_A}, cases=[case("fresh", "x")], scratch_root=SCR,
                       source_sha=source, tarball_shasum=digest)
            doc.update(replace)
            cf = mkenv("candidate-" + label + ".json", json.dumps(doc))
            out = cf + ".jsonl"
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                rc = cm.main(["run", "--cases", cf, "--out", out, "--vantage", "offline",
                              "--candidate-tarball", file, *extra])
            if label == "changed":
                ok("different archive refused for digest mismatch", "does not match the reviewed digest" in errors.getvalue())
            return rc, out

        rc, path = attempt("ok")
        row = last_rows(path).get("fresh", {})
        ok("candidate ran and recorded both pins", rc == 0 and checked.called and row.get("candidate_sha") == source
           and row.get("version") == "0.7.1" and row.get("tarball") == digest and row.get("status") == "pass")
        output = json.loads((Path(path + ".logs") / "fresh.out").read_text())
        ok("verified entry point emitted its marker", output["result"].get("candidate") is True)
        rc, _ = attempt("history", extra=["--record", path])
        ok("candidate accepts its own record", rc == 0)
        md = os.path.join(tmp, "candidate.md")
        ok("candidate renders with source", cm.main(["render", "--in", path, "--out", md]) == 0
           and source[:12] in Path(md).read_text() and digest[:12] in Path(md).read_text())
        published = dict(row, tarball=TARBALL)
        del published["candidate_sha"]
        release = mkenv("release.jsonl", json.dumps(published) + "\n")
        mixed = mkenv("mixed.jsonl", Path(release).read_text() + Path(path).read_text())
        other = mkenv("other.jsonl", json.dumps(dict(row, tarball=TARBALL)) + "\n")
        with contextlib.redirect_stderr(io.StringIO()):
            rc = cm.main(["render", "--in", mixed, "--out", md + ".mix"])
        ok("mixed builds refused before dropping a duplicate id", rc == 2)
        for label, kwargs in [
            ("source", dict(source_sha=SRCSHA)), ("digest", dict(tarball_shasum=TARBALL)),
            ("missing", dict(source_sha=None)), ("changed", dict(file=changed)),
            ("version", dict(extra=["--version", "0.8.0"])), ("override", dict(extra=["--npx-cmd", NPX])), ("api", dict(extra=["--cf-api", CF])),
            ("record", dict(extra=["--record", release])), ("artifact", dict(extra=["--record", other])),
            ("pack", dict(extra=["--pack-cmd", PACK])), ("gh", dict(extra=["--gh-cmd", GH])),
        ]:
            checked.reset_mock()
            rc, out = attempt(label, **kwargs)
            ok("candidate refuses " + label + " before credentials", rc == 2 and not checked.called and not os.path.exists(out))


candidate_cases()


print("N8 every path is under the scratch_root")
bad_paths = [
    ("--state", ["site", "add", "ls1220-p1", "--state", OUTSIDE + "/ls1220-p1"]),
    ("--token-file", ["site", "add", "ls1220-p1", "--token-file", OUTSIDE + "/t"]),
    ("--admin-file", ["site", "add", "ls1220-p1", "--admin-file", OUTSIDE + "/a"]),
    ("--retry-file", ["site", "add", "ls1220-p1", "--retry-file", OUTSIDE + "/r"]),
    ("--report", ["site", "add", "ls1220-p1", "--report", OUTSIDE + "/r"]),
    ("--out", ["site", "backup", "ls1220-p1", "--out", OUTSIDE + "/o"]),
    ("--ledger", ["bunny-jobs", "stop", "--ledger", OUTSIDE + "/ls1220-p1/run.json"]),
    ("a run directory", ["bunny", "add", "--kind", "sqlite", OUTSIDE + "/ls1220-p1"]),
    ("a .. path", ["site", "add", "ls1220-p1", "--state", DD + "../../outside/ls1220-p1"]),
    ("a relative path", ["site", "add", "ls1220-p1", "--state", "ls1220-p1"]),
    ("a variable", ["site", "add", "ls1220-p1", "--state", "${HOME}/ls1220-p1"]),
]
os.symlink(OUTSIDE, os.path.join(SCR, "link"))
bad_paths.append(("a symlink that leaves", ["site", "add", "ls1220-p1", "--state", SCR + "/link/ls1220-p1"]))
for name, av in bad_paths:
    ok("N8 refuses %s" % name, refused_file([wcase("n8-x", av, "ls1220-p1")], "N8"))
ok("N8 refuses a case cwd outside", refused_file([wcase("n8-cwd", ["site", "add", "ls1220-p1"], "ls1220-p1", cwd=OUTSIDE)], "N8"))
ok("N8 refuses a path when the header has no scratch_root", refused_file(
    [wcase("n8-none", ["site", "add", "ls1220-p1", "--state", DD + "ls1220-p1"], "ls1220-p1")], "scratch_root", header={"scratch_root": None}))
gitroot = os.path.join(tmp, "gitroot")
os.makedirs(os.path.join(gitroot, ".git"))
os.makedirs(os.path.join(gitroot, "s"))
ok("a scratch_root inside a git work tree is refused", refused_file([case("n8-git", "ok")], "git work tree",
                                                                    header={"scratch_root": os.path.join(gitroot, "s")}))
private_bad = os.path.join(tmp, "public-scratch")
os.mkdir(private_bad, 0o755)
os.chmod(private_bad, 0o755)
ok("N8 refuses a group-readable scratch root", refused_file([case("n8-mode", "ok")], "permissions",
                                                         header={"scratch_root": private_bad}))
git_out = os.path.join(gitroot, "s", "out.jsonl")
reset_log()
rc, rows, _, msg = drive([case("n8-out", "ok")], out=git_out)
ok("N8 refuses output in a git work tree before spawning", rc == 2 and not rows and not os.path.exists(git_out)
   and "git work tree" in msg and not stub_calls())
reset_log()
rc, rows, out, _ = drive([case("n8-env", "env-paths")])
paths = json.loads(open(out + ".logs/n8-env.out").read())["result"]
ok("N8 child home and caches are private under scratch", rc == 0 and all(
    paths["paths"][k].startswith(SCR + os.sep) and paths["modes"][k] == 0o700
    for k in ("HOME", "TMPDIR", "XDG_CACHE_HOME", "npm_config_cache")))
run_g = cm.Run("python3 x", cm.Scrubber(), set(), "0.8.0", {"A": ID_A}, {"scratch_root": SCR})
try:
    run_g.execute(["pagefeather", "site", "add", "ls1220-p1", "--state", SCR + "/link/ls1220-p1"], True, {}, None, 5,
                  case={"id": "g"})
    guarded = False
except cm.CaseRefused:
    guarded = True
ok("the spawn guard checks the path again (a link that appears after the file was read)", guarded)
reset_log()
rc, r, out, _ = drive([case("cwd-1", "cwd")])
ok("a case with no cwd runs in the scratch_root", SCR in open(out + ".logs/cwd-1.out").read())

print("N10 Upstash and QStash")
upcred = mkenv("up.env", "UPSTASH_MGMT_X=upstash-mgmt-value-123\n")
up_lab = {"path": upcred, "label": "upstash-management"}
reset_log()
rc, r, _, msg = drive([case("up-1", "ok", env_files=[cred, up_lab])])
ok("an upstash-management credential refuses the file for a crew vantage", rc == 2 and r == {} and stub_calls() == "" and "lead" in msg)
reset_log()
rc, r, _, _ = drive([case("up-1", "ok", env_files=[cred, up_lab])], vantage="lead")
ok("the same file runs with --vantage lead", r["up-1"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([case("up-1", "ok", env_files=[cred, up_lab]), case("up-2", "ok")], extra=["--only", "up-2"])
ok("a crew run that does not select the lead-only case runs", r["up-2"]["status"] == "pass" and "up-1" not in r)
os.makedirs(SCR + "/creds", exist_ok=True)
qs = SCR + "/creds/qs.env"
with open(qs, "w") as f:
    f.write("QSTASH_TOKEN_X=qstash-token-value-123\n")
BN = {"ls1220-u1": "pf-edge-0123456789abcdef", "ls1220-u2": "pf-edge-0123456789abcdef", "ls1220-u4": "pf-edge-fedcba9876543210"}
os.makedirs(DD + "ls1220-u1")
with open(DD + "ls1220-u1/run.json", "w") as f:
    json.dump({"name": "pf-edge-0123456789abcdef"}, f)
os.makedirs(DD + "ls1220-u2")
UD, UD2 = DD + "ls1220-u1", DD + "ls1220-u2"


def up_pair(upid, d="ls1220-u1"):
    dd = DD + d
    kw = {"upstash_id": upid} if upid is not None else {}
    return [wcase("u-add", ["bunny", "add", "--kind", "sqlite", dd], d),
            wcase("u-del", ["bunny", "remove", dd, "--delete-data", "--confirm", BN[d], "--qstash-token-file", qs], d,
                  env_files=[cred, qs], **kw)]


ok("an Upstash delete with no upstash_id is refused", refused_file(up_pair(None), "N10"))
ok("a --qstash-token-file that is not an env_file is refused", refused_file(
    [wcase("u-nf", ["bunny", "remove", UD, "--delete-data", "--confirm", "pf-edge-0123456789abcdef", "--qstash-token-file", qs], "ls1220-u1",
           upstash_id="pf-edge-0123456789abcdef-wp-cron")], "env_files"))
ok("a delete of the family upstash with no upstash_id is refused", refused_file(
    [wcase("u-fam", ["site", "remove", "ls1220-u3", "--delete-data", "--confirm", "ls1220-u3"], "ls1220-u3", family="upstash")], "N10"))
reset_log()
ok("an id that is not a schedule id of the site is refused", refused_file(up_pair("sch_999"), "N10"))
ok("a schedule id of the old site form is refused", refused_file(up_pair("ls1220-u1-wp-cron"), "N10"))
os.makedirs(DD + "ls1220-u4")
rc, r, _, _ = drive(up_pair("pf-edge-0123456789abcdef-wp-cron", "ls1220-u4"))
ok("a ledger that has another name is refused before the child", r["u-add"]["status"] == "pass" and r["u-del"]["status"] == "fail"
   and r["u-del"]["error_kind"] == "refused" and "ledger" in r["u-del"]["error_message"] and "remove" not in stub_calls())
reset_log()
rc, r, _, _ = drive(up_pair("pf-edge-0123456789abcdef-wp-cron", "ls1220-u2"))
ok("a missing run ledger is refused", r["u-del"]["status"] == "fail" and r["u-del"]["error_kind"] == "refused" and "remove" not in stub_calls())
reset_log()
rc, r, _, _ = drive(up_pair("pf-edge-0123456789abcdef-wp-cron"), header={"bunny_names": {"ls1220-u1": BN["ls1220-u1"]}})
ok("an id that the ledger names runs", r["u-del"]["status"] == "pass" and "remove" in stub_calls())



print("ernst M1 to M4 and #3507")
ok("M1: a runnable case and no scratch_root is refused", refused_file([case("m1", "ok")], "scratch_root", header={"scratch_root": None}))
reset_log()
rc, r, _, _ = drive([{"id": "m1-nr", "argv": ["pagefeather", "site", "status", "x"], "not_run": "no account"}], header={"scratch_root": None})
ok("M1: a file of only not-run cases needs no scratch_root", rc == 0 and r["m1-nr"]["status"] == "not_run")
HP = {"cr_zone": CZ, "prod_env_sha256": PEH}
ok("M2: a prod site write with no --edge is refused", refused_file(
    [pcase("m2-a", ["site", "add", "ls1220-m2"], "ls1220-m2", env_files=[cred_prodz])], "--edge", accounts=PS, header=HP))
ok("M2: a prod site remove with no --edge is refused", refused_file(
    [pcase("m2-b", ["site", "remove", "ls1220-m2", "--keep-data"], "ls1220-m2", env_files=[cred_prodz])], "--edge", accounts=PS, header=HP))
reset_log()
rc, r, _, _ = drive([
    pcase("m2-ok", ["site", "add", "ls1220-m2", "--edge", "cloudflare"], "ls1220-m2", env_files=[cred_prod]),
    rcase("m2-read", ["site", "status", "ls1220-m2"], account="prod", env_files=[cred_prod])], accounts=PS, header=HP)
ok("M2: an explicit --edge cloudflare runs on prod, and a read needs no --edge", r["m2-ok"]["status"] == "pass" and r["m2-read"]["status"] == "pass")
for nm in ("WFP_KV_ID", "WFP_NAMESPACE", "WP_HOSTNAME", "WFP_OTHER"):
    f_ = mkenv("prod-%s.env" % nm, "CLOUDFLARE_API_TOKEN=tokprod\n%s=value-of-%s\n" % (nm, nm))
    ok("M2: %s in the environment of an explicit --edge cloudflare prod write is refused" % nm, row_refused(
        [pcase("m2-env", ["site", "add", "ls1220-m2", "--edge", "cloudflare"], "ls1220-m2", env_files=[f_])], "m2-env", nm,
        accounts=PS, header=HP))
    f2 = mkenv("prodz-%s.env" % nm, "CLOUDFLARE_API_TOKEN=tokprod\nWFP_SAAS_ZONE_ID=%s\n%s=value-of-%s\n" % (ZID, nm, nm))
    ok("M3: %s in the environment of a prod WfP write is refused" % nm, row_refused(
        [pcase("m3-env", w_add, "ls1220-w1", env_files=[f2])], "m3-env", nm, accounts=PS, header=HP))
    ok("M3: %s with a hash that is not the header hash is refused" % nm, row_refused(
        [pcase("m3-env", w_add, "ls1220-w1", env_files=[f2])], "m3-env", nm, accounts=PS,
        header=dict(HP, prod_env_sha256=dict(PEH, **{nm: sha("another")}))))
    reset_log()
    rc, r, _, _ = drive([pcase("m3-ok", w_add, "ls1220-w1", env_files=[f2])], accounts=PS,
                        header=dict(HP, prod_env_sha256=dict(PEH, **{nm: sha("value-of-" + nm)})))
    ok("M3: %s that hashes to the header value runs" % nm, r["m3-ok"]["status"] == "pass")
host = lambda dom: ["site", "hostname", "ls1220-w1", "add", "--edge", "cloudflare-wfp"] + (["--domain", dom] if dom else [])
for why, dom in (("another zone", "a.evil.com"), ("the apex", "example.com"), ("a suffix that is no subdomain", "notexample.com"),
                 ("the zone inside another name", "a.example.com.evil.com"), ("a variable", "${X}.example.com"), ("no --domain", None)):
    ok("M3: site hostname add with %s is refused" % why, refused_file(
        [pcase("m3-h", host(dom), "ls1220-w1", env_files=[cred_prodz])], "N4", accounts=PS, header=HP))
reset_log()
rc, r, _, _ = drive([pcase("m3-add", w_add, "ls1220-w1", env_files=[cred_prodz]),
                     pcase("m3-host", host("shop.example.com"), "ls1220-w1", env_files=[cred_prodz])], accounts=PS, header=HP)
ok("M3: site hostname add --domain of a subdomain of the zone runs", r["m3-host"]["status"] == "pass")
ok("M3: the row records the CR issue", r["m3-add"]["cr_issue"] == "skyphusion-labs/pagefeather#3485")
for why, iss in (("a closed issue", 3486), ("an issue with no CR label or title", 3487), ("an issue that does not exist", 9999)):
    reset_log()
    rc, r, _, msg = drive([pcase("m3-cr", w_add, "ls1220-w1", env_files=[cred_prodz])], accounts=PS,
                          header=dict(HP, cr_zone=dict(CZ, issue=iss)))
    ok("M3: cr_zone naming %s refuses the run" % why, rc == 2 and r == {} and stub_calls() == "" and "cr_zone" in msg)
reset_log()
rc, r, _, _ = drive([pcase("m3-cr2", w_add, "ls1220-w1", env_files=[cred_prodz])], accounts=PS, header=dict(HP, cr_zone=dict(CZ, issue=3488)))
ok("M3: an issue titled CR is accepted", r["m3-cr2"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([wcase("m3-t", w_add, "ls1220-w1")], accounts=PS, header=dict(HP, cr_zone=dict(CZ, issue=9999)))
ok("M3: the CR issue is read only when a prod write needs it", r["m3-t"]["status"] == "pass")

psdel = mkenv("psdel.env", "DELETE_DATABASE=ls1220-u1\nPSCALE_ORG=org-x\n")
psdel2 = mkenv("psdel2.env", "DELETE_DATABASE=db-not-made\nPSCALE_ORG=org-x\n")
psdel3 = mkenv("psdel3.env", "PSCALE_DELETE_CONFIRM=yes\nPSCALE_ORG=org-x\n")
psorg = mkenv("psorg.env", "PSCALE_ORG=org-x\n")


def ps_run(envf, header, cid="m4-del"):
    reset_log()
    rc_, r_, _, _ = drive([wcase("m4-add", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"], "ls1220-u1"),
                           wcase(cid, ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1", "--state", UD],
                                 "ls1220-u1", env_files=[cred, envf])], header=header)
    return r_[cid]


def ps_refused(envf, header, why="N10"):
    row = ps_run(envf, header)
    return row["status"] == "fail" and row["error_kind"] == "refused" and why in row["error_message"] and "remove" not in stub_calls()


ok("M4: DELETE_DATABASE and PSCALE_ORG with no header hash are refused", ps_refused(psdel, {}))
ok("M4: a PSCALE_ORG that does not hash to the header is refused", ps_refused(psdel, {"planetscale_org_sha256": sha("another")}))
ok("M4: a database that the run record does not show is refused", ps_refused(psdel2, {"planetscale_org_sha256": sha("org-x")}, "created"))
ok("M4: another PlanetScale confirmation variable is refused", ps_refused(psdel3, {"planetscale_org_sha256": sha("org-x")}, "PSCALE_DELETE_CONFIRM"))
ok("M4: PSCALE_ORG alone with no header hash is refused", ps_refused(psorg, {}))
reset_log()
rc, r, _, _ = drive([wcase("m4-add", ["site", "add", "ls1220-u1"], "ls1220-u1"),
                     wcase("m4-nodb", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1", "--state", UD], "ls1220-u1",
                           env_files=[cred, psdel])], header={"planetscale_org_sha256": sha("org-x")})
ok("M4: a site added with no PlanetScale create makes no database to delete", r["m4-nodb"]["status"] == "fail"
   and "created" in r["m4-nodb"]["error_message"] and "remove" not in stub_calls())
reset_log()
rc, r, _, _ = drive([wcase("m4-c", ["db", "create", "planetscale", "--name", "ls1220-u1"], "ls1220-u1"),
                     wcase("m4-add", ["site", "add", "ls1220-u1"], "ls1220-u1"),
                     wcase("m4-del", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1", "--state", UD], "ls1220-u1",
                           env_files=[cred, psdel])], header={"planetscale_org_sha256": sha("org-x")})
ok("M4: a database made by this run's db create planetscale --name is the row database", r["m4-c"]["database"] == "ls1220-u1" and r["m4-del"]["status"] == "pass")
ok("M4: the row has no database for another command", r["m4-add"]["database"] is None)
ok("M4: a database of this run and the right org hash run", ps_run(psdel, {"planetscale_org_sha256": sha("org-x")})["status"] == "pass")
ok("M4: a planetscale_org_sha256 that is not a sha256 is refused", refused_file([case("m4-h", "ok")], "planetscale_org_sha256",
                                                                               header={"planetscale_org_sha256": "abc"}))


# #3508: a different site's database must never authorize this site's delete.
other_ps = mkenv("other-ps.env", "DELETE_DATABASE=ls1220-u2\nPSCALE_ORG=org-x\n")
reset_log()
rc, r, _, _ = drive([wcase("m4-other-db", ["db", "create", "planetscale", "--name", "ls1220-u2"], "ls1220-u2"),
                     wcase("m4-own-site", ["site", "add", "ls1220-u1"], "ls1220-u1"),
                     wcase("m4-wrong-db", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1"],
                           "ls1220-u1", env_files=[cred, other_ps])],
                    header={"planetscale_org_sha256": sha("org-x")})
ok("#3508: another site's recorded database cannot authorize this delete",
   r["m4-wrong-db"]["status"] == "fail" and r["m4-wrong-db"]["error_kind"] == "refused"
   and "remove" not in stub_calls())

# An unrelated run ledger is never needed for the name check.
reset_log()
rc, r, _, _ = drive([wcase("m4-direct-add", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"], "ls1220-u1"),
                     wcase("m4-direct-del", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1"],
                           "ls1220-u1", env_files=[cred, psdel])],
                    header={"planetscale_org_sha256": sha("org-x")})
ok("#3508: the derived site name works without a run ledger", r["m4-direct-del"]["status"] == "pass")
bad_record = mkenv("bad-db-record.jsonl", json.dumps({"kind": cm.ADD, "status": "pass", "site": "ls1220-u1",
                                                     "database": "ls1220-u2"}) + "\n")
ok("#3508: a mismatched recorded site and database cannot authorize deletion", not cm.record_databases(bad_record))

# A read-back after a successful delete must not inherit the delete confirmation.
reset_log()
rc, r, _, _ = drive([wcase("m4-rb-add", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"], "ls1220-u1"),
                     wcase("m4-rb-del", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1"],
                           "ls1220-u1", env_files=[cred, psdel], readback=["pagefeather", "site", "list"])],
                    header={"planetscale_org_sha256": sha("org-x")})
ok("#3723: an honest delete and its list read-back pass",
   r["m4-rb-del"]["status"] == "pass" and r["m4-rb-del"]["readback"] == "pass")
reset_log()
rc, r, _, _ = drive([wcase("m4-up-add", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"], "ls1220-u1"),
                     wcase("m4-up", ["site", "update", "ls1220-u1"], "ls1220-u1", env_files=[cred, psdel])],
                    header={"planetscale_org_sha256": sha("org-x")})
ok("#3723: delete confirmation on an update is refused before spawn",
   r["m4-up"]["status"] == "fail" and r["m4-up"]["error_kind"] == "refused" and "update" not in stub_calls())

# #3739: exercise each confirmation binding independently.
psenv = {"DELETE_DATABASE": "ls1220-u1", "PSCALE_ORG": "org-x"}
psheader = {"planetscale_org_sha256": sha("org-x")}
pairs = {("ls1220-u1", "ls1220-u1")}
wasmer_remove = cm.classify(["wasmer", "remove", "ls1220-u1", "--keep-data", "--confirm", "own/ls1220-u1"])
ok("#3739: a Wasmer remove cannot receive a PlanetScale confirmation",
   "DELETE_DATABASE" in (cm.ps_problem(wasmer_remove, psenv, psheader, pairs, "ls1220-u1") or ""))
site_remove = cm.classify(["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1"])
ok("#3739: a matching site removal accepts confirmation", cm.ps_problem(site_remove, psenv, psheader, pairs, "ls1220-u1") is None)
site_remove.target = "ls1220-u2"
ok("#3739: an argv target different from the case site is refused",
   "DELETE_DATABASE" in (cm.ps_problem(site_remove, psenv, psheader, pairs, "ls1220-u1") or ""))
site_remove.target = "other"
ok("#3739: an invalid site cannot authorize confirmation even with a matching record",
   "DELETE_DATABASE" in (cm.ps_problem(site_remove, dict(psenv, DELETE_DATABASE="other"), psheader, {("other", "other")}, "other") or ""))

# Bypass only N2 for the create to prove the independent database binding.
from unittest.mock import patch
check_write = cm.check_write
def check_other_writes(case, *args, **kwargs):
    if case["id"] != "m4-mismatch-db":
        return check_write(case, *args, **kwargs)

reset_log()
with patch.object(cm, "check_write", side_effect=check_other_writes):
    rc, r, _, _ = drive([wcase("m4-mismatch-db", ["db", "create", "planetscale", "--name", "ls1220-u2"], "ls1220-u1"),
                     wcase("m4-mismatch-site", ["site", "add", "ls1220-u2"], "ls1220-u2"),
                     wcase("m4-mismatch-del", ["site", "remove", "ls1220-u2", "--delete-data", "--confirm", "ls1220-u2"],
                               "ls1220-u2", env_files=[cred, other_ps])], header=psheader)
ok("#3739: a database created under a different case site cannot authorize removal",
   r["m4-mismatch-del"]["status"] == "fail" and r["m4-mismatch-del"]["error_kind"] == "refused" and "remove" not in stub_calls())
# A probe add that exits 0 is recorded after the child, through a separate path.
reset_log()
with patch.object(cm, "check_write", side_effect=check_other_writes):
    rc, r, _, _ = drive([wcase("m4-mismatch-db", ["db", "create", "planetscale", "--name", "ls1220-u2"], "ls1220-u1",
                               refusal_probe=True, expect_exit=2),
                         wcase("m4-mismatch-site", ["site", "add", "ls1220-u2"], "ls1220-u2"),
                         wcase("m4-mismatch-del", ["site", "remove", "ls1220-u2", "--delete-data", "--confirm", "ls1220-u2"],
                               "ls1220-u2", env_files=[cred, other_ps])], header=psheader)
ok("#3739: a probe add cannot pair a database with a different site either",
   r["m4-mismatch-db"]["exit"] == 0 and r["m4-mismatch-del"]["status"] == "fail"
   and r["m4-mismatch-del"]["error_kind"] == "refused" and "remove" not in stub_calls())
for key in ("ps_db_name", "Ps_Db_Name"):
    ok("refuse database overrides regardless of case: " + key,
       "PS_DB_NAME" in (cm.ps_problem(cm.classify(["site", "add", "ls1220-u1"]), {key: ""}, psheader, pairs, "ls1220-u1") or ""))

ps_override = mkenv("ps-override.env", "PS_DB_NAME=ls1220-u2\n")
reset_log()
rc, r, _, _ = drive([wcase("m4-override", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"],
                           "ls1220-u1", env_files=[cred, ps_override])])
ok("#3739: a case cannot override the derived PlanetScale database name",
   r["m4-override"]["status"] == "fail" and r["m4-override"]["error_kind"] == "refused" and "add" not in stub_calls())

# #3752: the same override can arrive through each supported environment input.
with patch.dict(os.environ, {"PS_DB_NAME": "ls1220-u2"}):
    reset_log()
    rc, r, _, _ = drive([wcase("ps-pass", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"],
                               "ls1220-u1", env_pass=["STUB_LOG", "PS_DB_NAME"])])
    ok("#3752: env_pass cannot override the derived database name",
       r["ps-pass"]["error_kind"] == "refused" and "PS_DB_NAME" in r["ps-pass"]["error_message"] and "add" not in stub_calls())
bare_ps = mkenv("ps-bare-name.env", "ls1220-u2\n")
reset_log()
rc, r, _, _ = drive([wcase("ps-bare", ["site", "add", "ls1220-u1", "--db", "mysql", "--create", "planetscale"],
                           "ls1220-u1", env_files=[cred, {"path": bare_ps, "env_name": "PS_DB_NAME"}])])
ok("#3752: a bare env_name cannot override the derived database name",
   r["ps-bare"]["error_kind"] == "refused" and "PS_DB_NAME" in r["ps-bare"]["error_message"] and "add" not in stub_calls())
bunny_remove = cm.classify(["bunny", "remove", "ls1220-u1", "--keep-data", "--confirm", "ls1220-u1"])
ok("#3752: a Bunny remove cannot receive a PlanetScale confirmation",
   "DELETE_DATABASE" in (cm.ps_problem(bunny_remove, psenv, psheader, pairs, "ls1220-u1") or ""))

print("ernst M5, the CR repo, upstash names, overrides")
ok("M5: --cust-zone on prod that does not hash to the cr_zone is refused", refused_file(
    [pcase("m5-a", w_add + ["--cust-zone", "another-zone"], "ls1220-w1", env_files=[cred_prodz])], "cust-zone", accounts=PS, header=HP))
ok("M5: --cust-zone on prod with no cr_zone is refused", refused_file(
    [pcase("m5-b", ["site", "add", "ls1220-w1", "--edge", "cloudflare", "--cust-zone", ZID], "ls1220-w1")], "cust-zone", accounts=PS))
ok("M5: a --cust-zone variable on prod is refused", refused_file(
    [pcase("m5-c", w_add + ["--cust-zone", "${ZONE}"], "ls1220-w1", env_files=[cred_prodz])], "cust-zone", accounts=PS, header=HP))
ok("M5: --cust-zone on a prod READ that does not hash is refused", refused_file(
    [rcase("m5-r", ["site", "status", "ls1220-w1", "--edge", "cloudflare-wfp", "--cust-zone", "x"], account="prod", env_files=[cred_prod])],
    "cust-zone", accounts=PS, header=HP))
reset_log()
rc, r, _, _ = drive([pcase("m5-ok", w_add + ["--cust-zone", ZID], "ls1220-w1", env_files=[cred_prodz])], accounts=PS, header=HP)
ok("M5: --cust-zone that hashes to the cr_zone runs", r["m5-ok"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([wcase("m5-t", ["site", "add", "ls1220-w1", "--cust-zone", "anything"], "ls1220-w1")])
ok("M5: --cust-zone on a test account is not checked", r["m5-t"]["status"] == "pass")
ok("the CR repo outside skyphusion-labs is refused", refused_file(
    [pcase("c-r", w_add, "ls1220-w1", env_files=[cred_prodz])], "cr_zone", accounts=PS, header=dict(HP, cr_zone=dict(CZ, repo="someone/else"))))
reset_log()
rc, r, _, _ = drive([pcase("c-r2", w_add, "ls1220-w1", env_files=[cred_prodz])], accounts=PS,
                    header=dict(HP, cr_zone=dict(CZ, repo="skyphusion-labs/other")))
ok("a CR repo in skyphusion-labs is read and recorded", r["c-r2"]["status"] == "pass" and r["c-r2"]["cr_issue"] == "skyphusion-labs/other#3485")
ok("the row marks every test-only override", r["c-r2"]["overrides"] == ["npx-cmd", "pack-cmd", "gh-cmd", "cf-api"])
prov = mkenv("provenance.jsonl", json.dumps(r["c-r2"]) + "\n")
provmd = os.path.join(tmp, "provenance.md")
prc = cm.main(["render", "--in", prov, "--out", provmd])
ok("render shows all test overrides", prc == 0 and all(
    n in open(provmd).read() for n in ("npx-cmd", "pack-cmd", "gh-cmd", "cf-api")))
ok("a loopback API with a trailing newline is refused", not cm.cf_api_ok("http://127.0.0.1:1234\n"))

tfv = mkenv("tfv.env", "TF_VAR_upstash_api_key=management-key-456\n")
bare = mkenv("bare.env", "management-key-789\n")
redis = mkenv("redis.env", "UPSTASH_REDIS_REST_URL=https://x.example.invalid\nUPSTASH_REDIS_REST_TOKEN=redis-rest-token-123\n")
for v_ in ("test-vantage", "lead"):
    reset_log()
    rc, r, _, msg = drive([case("u-tf", "ok", env_files=[cred, tfv])], vantage=v_)
    ok("a TF_VAR_upstash_ name with no label is refused (vantage %s)" % v_, rc == 2 and r == {} and stub_calls() == "")
    reset_log()
    rc, r, _, msg = drive([case("u-bare", "ok", env_files=[cred, {"path": bare, "env_name": "UPSTASH_TOKEN_Z"}])], vantage=v_)
    ok("a bare token under an upstash env_name with no label is refused (vantage %s)" % v_, rc == 2 and r == {} and stub_calls() == "")
os.environ["UPSTASH_API_KEY"] = "mgmt-from-parent-env-123"
reset_log()
rc, r, _, msg = drive([case("u-pass", "ok", env_pass=["STUB_LOG", "UPSTASH_API_KEY"])])
ok("UPSTASH_API_KEY in env_pass is refused for a member", rc == 2 and r == {} and stub_calls() == "" and "lead" in msg)
reset_log()
rc, r, _, msg = drive([case("u-pass", "ok", env_pass=["STUB_LOG", "UPSTASH_API_KEY"])], vantage="lead")
ok("UPSTASH_API_KEY in env_pass runs for the lead", r["u-pass"]["status"] == "pass")
del os.environ["UPSTASH_API_KEY"]
reset_log()
rc, r, _, _ = drive([case("u-redis", "ok", env_files=[cred, redis])])
ok("the two Redis REST names run for a member with no label", r["u-redis"]["status"] == "pass")

print("#3507 QStash deletes")
ok("bunny-jobs stop with no upstash_id is refused", refused_file(
    [wcase("q-a", ["bunny-jobs", "stop", "--ledger", UD + "/run.json"], "ls1220-u1")], "N10"))
ok("site jobs stop with no upstash_id is refused", refused_file(
    [wcase("q-b", ["site", "jobs", "stop", "ls1220-u1", "--edge", "bunny", "--state", UD], "ls1220-u1")], "N10"))
ok("a bunny-jobs stop id that is no schedule id is refused", refused_file(
    [wcase("q-c", ["bunny-jobs", "stop", "--ledger", UD + "/run.json"], "ls1220-u1", upstash_id="ls1220-u1-wp-cron")], "N10"))
reset_log()
rc, r, _, _ = drive([up_pair(None)[0],
                     wcase("q-stop", ["bunny-jobs", "stop", "--ledger", UD + "/run.json"], "ls1220-u1", upstash_id="pf-edge-0123456789abcdef-snapshot"),
                     wcase("q-stop2", ["site", "jobs", "stop", "ls1220-u1", "--edge", "bunny", "--state", UD], "ls1220-u1",
                           upstash_id="pf-edge-0123456789abcdef-wp-cron")],
                    header={"bunny_names": {"ls1220-u1": BN["ls1220-u1"]}})
ok("bunny-jobs stop and site jobs stop with a ledger id run", r["q-stop"]["status"] == "pass" and r["q-stop2"]["status"] == "pass")
qsenv = mkenv("qsenv.env", "QSTASH_TOKEN=qstash-token-from-env-123\n")
reset_log()
rc, r, _, _ = drive([wcase("q-add", ["site", "add", "ls1220-u1"], "ls1220-u1"),
                     wcase("q-env", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1", "--state", UD], "ls1220-u1",
                           env_files=[cred, qsenv])])
ok("QSTASH_TOKEN in the environment of a delete with no upstash_id is refused before the child",
   r["q-env"]["status"] == "fail" and r["q-env"]["error_kind"] == "refused" and "upstash_id" in r["q-env"]["error_message"]
   and "remove" not in stub_calls())
reset_log()
rc, r, _, _ = drive([wcase("q-add", ["site", "add", "ls1220-u1"], "ls1220-u1"),
                     wcase("q-env2", ["site", "remove", "ls1220-u1", "--delete-data", "--confirm", "ls1220-u1", "--state", UD], "ls1220-u1",
                           env_files=[cred, qsenv], upstash_id="pf-edge-0123456789abcdef-wp-cron")])
ok("the same delete with a ledger id runs", r["q-env2"]["status"] == "pass")
for action in ("start", "stop"):
    for form, words in (("ledger", ["bunny-jobs", action, "--ledger", UD + "/run.json"]),
                        ("state", ["site", "jobs", action, "ls1220-u1", "--edge", "bunny", "--state", UD])):
        label = "QStash " + action + " via " + form
        schedule = wcase("q-job", words, "ls1220-u1", env_files=[cred, qsenv])
        reset_log()
        ok(label + " needs an id even for family site", refused_file([schedule], "N10") and not stub_calls())
        ok(label + " refuses a region as id", refused_file([dict(schedule, upstash_id="us-east-1")], "N10"))
        reset_log()
        rc, rows, _, _ = drive([up_pair(None)[0], dict(schedule, family="upstash", upstash_id=BN["ls1220-u1"] + "-wp-cron")],
                                header={"bunny_names": {"ls1220-u1": BN["ls1220-u1"]}})
        ok(label + " uses the installer name with the child token", rc == 0 and rows["q-job"]["status"] == "pass"
           and action in stub_calls())
for key in ("Upstash_Email", "tf_var_UPSTASH_api_key"):
    ok("mixed-case management names require the lead in env_pass " + key,
       cm.management_problem([{"id": "mixed", "env_pass": [key]}], "test-vantage") is not None)

upun = mkenv("upun.env", "UPSTASH_API_KEY=management-key-123\n")
for v_ in ("test-vantage", "lead"):
    reset_log()
    rc, r, _, msg = drive([case("q-un", "ok", env_files=[cred, upun])], vantage=v_)
    ok("an unlabelled file with an UPSTASH_ name is refused (vantage %s)" % v_, rc == 2 and r == {} and stub_calls() == "" and "label" in msg)

print("wasmer owner and confirm (#3495)")
WD = DD + "ls1220-wa"
W_ADD = ["wasmer", "add", WD, "--owner", "own", "--name", "ls1220-wa", "--admin-email", "a@example.invalid", "--managed-mysql"]
w_rm = lambda confirm, keep="--keep-data", d="ls1220-wa": ["wasmer", "remove", DD + d, "--confirm", confirm, keep]
reset_log()
rc, r, _, _ = drive([
    wcase("w-add", W_ADD, "ls1220-wa"),
    wcase("w-keep", w_rm("own/ls1220-wa"), "ls1220-wa"),
    wcase("w-add2", ["wasmer", "add", DD + "ls1220-wb", "--owner", "own", "--name", "ls1220-wb", "--admin-email", "a@example.invalid",
                     "--managed-mysql"], "ls1220-wb"),
    wcase("w-del", w_rm("own/ls1220-wb", "--delete-data", "ls1220-wb"), "ls1220-wb")])
ok("wasmer add then remove with --confirm owner/site runs, for --keep-data and --delete-data",
   all(r[i]["status"] == "pass" for i in ("w-add", "w-keep", "w-add2", "w-del")))
for why, cf in (("a wrong owner", "other/ls1220-wa"), ("a site that is a prefix", "own/ls1220-wab"), ("another site", "own/ggc"),
                ("the site alone", "ls1220-wa"), ("a variable", "${OWN}/ls1220-wa")):
    ok("wasmer remove with %s in --confirm is refused" % why, refused_file([wcase("w-bad", w_rm(cf), "ls1220-wa")]))
ok("--confirm owner/site on a non-wasmer edge is refused", refused_file(
    [wcase("w-bun", ["bunny", "remove", WD, "--keep-data", "--confirm", "own/ls1220-wa"], "ls1220-wa")]))
ok("wasmer remove with no --confirm is refused", refused_file(
    [wcase("w-nc", ["wasmer", "remove", WD, "--keep-data"], "ls1220-wa")]))
ok("wasmer add with another --owner is refused", refused_file(
    [wcase("w-o", [w if w != "own" else "other" for w in W_ADD], "ls1220-wa")]))
ok("wasmer add with no --owner is refused", refused_file(
    [wcase("w-no", [w for i, w in enumerate(W_ADD) if i not in (3, 4)], "ls1220-wa")]))
ok("--owner on another edge is refused", refused_file(
    [wcase("w-ob", ["bunny", "add", "--kind", "sqlite", WD, "--owner", "own"], "ls1220-wa")]))
ok("wasmer add with neither --managed-mysql nor a labelled --mysql-config is refused", refused_file(
    [wcase("w-m", [w for w in W_ADD if w != "--managed-mysql"], "ls1220-wa")], "N5"))
ok("wasmer add with a labelled --mysql-config and a --mysql-ca runs", drive([wcase("w-ext", [w for w in W_ADD if w != "--managed-mysql"] + [
    "--mysql-config", psfile, "--mysql-ca", SCR + "/ca.pem"], "ls1220-wa", env_files=[cred, ps_lab])])[1]["w-ext"]["status"] == "pass")
ok("a wasmer write with no wasmer_owner in the header is refused", refused_file(
    [wcase("w-h", W_ADD, "ls1220-wa")], "wasmer_owner", header={"wasmer_owner": None}))
ok("a wasmer_owner with bad characters is refused", refused_file([wcase("w-h2", W_ADD, "ls1220-wa")], "wasmer_owner", header={"wasmer_owner": "Own/x"}))

print("the read-only class is tied to the 0.8.0 tables (#3496)")
reset_log()
rc, r, _, msg = drive([case("v-1", "ok")], extra=["--version", "0.7.2"])
ok("run --version 0.7.2 is refused before any case", rc == 2 and r == {} and stub_calls() == "" and "0.8.0" in msg)
for label, av in (("azion remove --preflight", ["azion", "remove", DD + "ls1220-a", "--preflight"]),
                  ("bunny-jobs stop --preflight", ["bunny-jobs", "stop", "--ledger", DD + "ls1220-a/run.json", "--preflight"]),
                  ("site remove --edge bunny --preflight", ["site", "remove", "ls1220-a", "--edge", "bunny", "--keep-data", "--preflight"]),
                  ("wasmer remove --preflight", ["wasmer", "remove", WD, "--keep-data", "--preflight"]),
                  ("edge setup --edge azion --preflight", ["edge", "setup", "--edge", "azion", "--preflight"]),
                  ("onboard --preflight", ["onboard", "planetscale", "--preflight"]),
                  ("db create external --preflight", ["db", "create", "external", "--name", "x", "--preflight"]),
                  ("site status --dry-run", ["site", "status", "x", "--dry-run"]),
                  ("db create planetscale --check", ["db", "create", "planetscale", "--name", "x", "--check"]),
                  ("onboard external --check", ["onboard", "external", "--check"])):
    try:
        cm.classify(av)
        refused = False
    except cm.ParseError:
        refused = True
    ok("%s is refused as a read" % label, refused)
ok("site add --preflight on cloudflare stays a read", cm.classify(["site", "add", "x", "--preflight"]).kind == "read")
ok("wfp site add --preflight stays a read", cm.classify(["wfp", "site", "add", "x", "--preflight"]).kind == "read")
ok("edge setup --edge cloudflare-wfp --preflight stays a read", cm.classify(["edge", "setup", "--edge", "cloudflare-wfp", "--preflight"]).kind == "read")
ok("db create planetscale --preflight stays a read", cm.classify(["db", "create", "planetscale", "--name", "x", "--preflight"]).kind == "read")
ok("onboard azure --check stays a read", cm.classify(["onboard", "azure", "--check"]).kind == "read")
ok("db create x --dry-run stays a read", cm.classify(["db", "create", "x", "--name", "y", "--dry-run"]).kind == "read")
mix1 = mkenv("mix1.jsonl", json.dumps({"id": "a", "status": "pass", "version": "0.7.1"}) + "\n")
mix2 = mkenv("mix2.jsonl", json.dumps({"id": "b", "status": "pass", "version": "0.8.0"}) + "\n")
mixmd = os.path.join(tmp, "mix.md")
ok("render refuses rows of two CLI versions", cm.main(["render", "--in", mix1, mix2, "--out", mixmd]) == 2 and not os.path.exists(mixmd))
ok("historical version remains readable", cm.main(["render", "--in", mix1, "--out", mixmd]) == 0
   and "pagefeather@0.7.1" in Path(mixmd).read_text())
old = {"id": "same", "version": "0.7.1", "tarball": TARBALL, "kind": "add", "site": "ls1220-old"}
mixed = mkenv("versions.jsonl", "".join(json.dumps(r) + "\n" for r in (old, dict(old, version="0.8.0"))))
ok("duplicate IDs cannot hide mixed versions", cm.main(["render", "--in", mixed, "--out", mixmd]) == 2)
for label, record in (("version", old), ("digest", dict(old, version="0.8.0", tarball="0" * 64))):
    stale = mkenv("stale-" + label, json.dumps(record) + "\n")
    reset_log()
    rc, rows, _, msg = drive([case("stale", "ok")], extra=["--record", stale])
    ok("refuses stale ownership " + label, rc == 2 and not rows and not stub_calls() and "record" in msg)
rc, rows, _, msg = drive([case("prior", "ok")], extra=["--version", "0.7.1"])
ok("published runs refuse the previous grammar", rc == 2 and not rows and "0.8.0" in msg)

print("0.8.0: the made list of an add, and the manage command (#4723)")
reset_log()
rc, r, _, _ = drive([
    wcase("m-site", ["site", "add", "ls1220-made1"], "ls1220-made1"),
    wcase("m-worker", ["worker", "add", "ls1220-made2", "--kind", "wp"], "ls1220-made2"),
    wcase("m-bad", ["site", "add", "ls1220-madebad"], "ls1220-madebad"),
    wcase("m-wfp", ["site", "add", "ls1220-made3", "--edge", "cloudflare-wfp"], "ls1220-made3"),
    case("m-read", "made"),
])
ok("a site add may answer made", r["m-site"]["envelope_ok"] and r["m-site"]["status"] == "pass")
ok("a worker add may answer made", r["m-worker"]["envelope_ok"] and r["m-worker"]["status"] == "pass")
ok("made that is not a list of strings fails", r["m-bad"]["envelope_ok"] is False
   and r["m-bad"]["envelope_reason"] == "made is not a list of strings")
ok("made on a cloudflare-wfp add fails", r["m-wfp"]["envelope_ok"] is False and "extra made" in r["m-wfp"]["envelope_reason"])
ok("made on a read fails", r["m-read"]["envelope_ok"] is False and "extra made" in r["m-read"]["envelope_reason"])
for label, av in (("manage install", ["manage", "install", "--provider", "local"]),
                  ("manage status", ["manage", "status"]), ("manage --help", ["manage", "--help"])):
    try:
        cm.classify(av)
        said = ""
    except cm.ParseError as e:
        said = str(e)
    ok("%s is refused" % label, "not in the table" in said or "flag --provider" in said)

print("azion verbs and flags (#3523)")
AZ = DD + "ls1220-az"
os.makedirs(os.path.join(SCR, "creds"), exist_ok=True)
aztok = os.path.join(SCR, "creds", "az.token")
cftok = os.path.join(SCR, "creds", "cf.token")
for f_, v_ in ((aztok, "azion-token-value-0123456789\n"), (cftok, "tokgood\n")):
    with open(f_, "w") as fh_:
        fh_.write(v_)
AZE = {"path": aztok, "env_name": "AZION_TOKEN", "label": "azion"}
CFE = {"path": cftok, "env_name": "CLOUDFLARE_API_TOKEN"}
az_files = [CFE, AZE]
az = lambda verb, *rest, d=AZ: ["azion", verb, d] + list(rest)
azc = lambda cid, argv, site="ls1220-az", **kw: wcase(cid, argv, site, **dict({"env_files": az_files}, **kw))
CFT = ["--cloudflare-token-file", cftok]
AZT = ["--azion-token-file", aztok]
az_spec = Path(AZ) / "site.json"
az_spec.parent.mkdir(parents=True)
az_name = "pf-azion-abc123"
az_data = json.dumps(dict(name=az_name, account_id=ID_A, backend="sqlite", workers_subdomain="example"))
az_spec.write_text(az_data)
az_delete = azc("az-rm-del", az("remove", "--delete-data", "--confirm", az_name, *(AZT + CFT)))
reset_log()
rc, r, az_record, _ = drive([
    azc("az-setup", az("setup", "--wordpress-archive", SCR + "/wp.zip", "--site-url", "https://x.example.invalid")),
    azc("az-build", az("build", "--wordpress-archive", SCR + "/wp.zip", "--out", SCR + "/next.mjs")),
    azc("az-add", az("add", *(AZT + CFT))),
    case("az-status", "ok", argv=["pagefeather", "azion", "status", AZ], env_files=az_files),
    case("az-check", "ok", argv=["pagefeather", "azion", "check", AZ, "--archive-dir", SCR + "/arch", "--backup-max-age-hours", "24"],
         env_files=az_files),
    azc("az-update", az("update", *(AZT + CFT + ["--bundle", SCR + "/next.mjs"]))),
    azc("az-rollback", az("rollback", *AZT)),
    azc("az-backup", az("backup", "--out", SCR + "/snap.db")),
    azc("az-remove", az("remove", "--keep-data", *(AZT + CFT))),
    az_delete,
    azc("az-restore", az("restore", "--wordpress-archive", SCR + "/wp.zip", "--snapshot", SCR + "/snap.db",
                        "--login-file", SCR + "/seed.json", d=DD + "ls1220-az2"), "ls1220-az2")])
ok("every 0.8.0 azion verb with its flags runs", len(r) == 11 and all(r[i]["status"] == "pass" for i in r if i.startswith("az-")))
ok("Azion delete sends the confirmed provider name", "--confirm " + az_name in stub_calls())
for confirmation in ([], ["--confirm", "ls1220-az"], ["--confirm", "pf-azion-x"]):
    ok("Azion rejects missing or malformed confirmation at file load",
       refused_file([azc("az-bad", az("remove", "--delete-data", *confirmation, *(AZT + CFT)))], "--confirm"))
az_history = ["--record", az_record]
ok("Azion accepts a matching add record", drive([az_delete], extra=az_history)[0] == 0)
az_site = azc("az-site", ["site", "remove", "ls1220-az", "--edge", "azion", "--state", AZ,
                         "--delete-data", "--confirm", az_name] + AZT + CFT)
ok("the site spelling uses the recorded Azion directory", drive([az_site], extra=az_history)[0] == 0)
ok("setup alone cannot authorize Azion deletion", refused_row(
    [azc("setup-only", az("setup", "--wordpress-archive", SCR + "/wp.zip")), az_delete], "az-rm-del")
   and "remove" not in stub_calls())
other_az = Path(SCR) / "other-az" / "ls1220-az"
other_az.mkdir(parents=True)
(other_az / "site.json").write_text(az_data)
for label, command in [
        ("different directory", az("remove", "--delete-data", "--confirm", az_name, *(AZT + CFT), d=str(other_az))),
        ("other name", az("remove", "--delete-data", "--confirm", "pf-azion-other", *(AZT + CFT)))]:
    ok("Azion refuses " + label, refused_row([azc("az-other", command)], "az-other", extra=az_history) and not stub_calls())
for label, data in [("missing", None), ("malformed", "{"), ("not an object", "[]"),
                    ("another account", az_data.replace(ID_A, ID_B)), ("invalid name", az_data.replace(az_name, "other")),
                    ("changed same name", az_data + " "), ("symlink", None)]:
    az_spec.unlink(missing_ok=True)
    if label == "symlink":
        az_spec.symlink_to(other_az / "site.json")
    elif data is not None:
        az_spec.write_text(data)
    ok("Azion refuses " + label + " site.json before CLI launch",
       refused_row([az_delete], "az-rm-del", extra=az_history) and not stub_calls())
az_spec.unlink()
az_spec.write_text(az_data)
cl = lambda av: cm.classify(av[0:]).kind
ok("azion setup, restore, build and add are adds", all(cl(["azion", v, AZ]) == "add" for v in ("setup", "restore", "build", "add")))
ok("azion update, rollback, backup and remove are delete-class", all(cl(["azion", v, AZ]) == "delete" for v in (
    "update", "rollback", "backup", "remove")))
ok("azion status and check are reads", all(cl(["azion", v, AZ]) == "read" for v in ("status", "check")))
ok("azion --delete-data on a read verb is refused", refused_file([
    case("az-r1", "ok", argv=["pagefeather", "azion", "status", AZ, "--delete-data"], env_files=az_files)]))
ok("an unknown azion verb is refused", refused_file([azc("az-v", az("teardown"))]))
ok("an azion flag on another edge is refused", refused_file([
    wcase("az-b", ["bunny", "add", "--kind", "sqlite", DD + "ls1220-az", "--bundle", SCR + "/b.mjs"], "ls1220-az")]))
ok("an azion flag on a cloudflare site verb is refused", refused_file([
    wcase("az-c", ["site", "update", "ls1220-az", "--azion-token-file", aztok], "ls1220-az", env_files=az_files)]))
ok("--azion-token-file that is not an env_files entry is refused", refused_file([
    wcase("az-t", az("rollback", "--azion-token-file", SCR + "/creds/other.token"), "ls1220-az", env_files=az_files)], "M1, M2"))
reset_log()
rc, r, _, _ = drive([azc("az-one", az("add", *(AZT + CFT))), azc("az-one2", ["site", "update", "ls1220-az", "--edge", "azion"] + AZT + CFT)])
ok("#3532: an azion child gets one Cloudflare credential source (the stub refuses two)", r["az-one"]["status"] == "pass" and r["az-one2"]["status"] == "pass")
rc, r, _, _ = drive([case("az-env", "ok", argv=["pagefeather", "site", "status", "ok", "--edge", "azion"], env_files=az_files)])
ok("#3532: the account check still used the entry (the case ran after the group check)", r["az-env"]["status"] == "pass")
rc, r, _, _ = drive([wcase("cf-two", ["site", "add", "ls1220-cf", "--cloudflare-token-file", cftok], "ls1220-cf", env_files=[CFE])])
ok("#3532: a non-azion edge still gets the variable (the stub does not refuse it)", r["cf-two"]["status"] == "pass")
print("azion token binding, creds location and the SQLite and URL rules (#3523, #3526, ernst M1 M2)")
other = os.path.join(SCR, "creds", "other.token")
with open(other, "w") as f_:
    f_.write("tokgood\n")
ok("M1: --cloudflare-token-file that is not the CLOUDFLARE_API_TOKEN entry is refused", refused_file([
    azc("az-m1", az("remove", "--keep-data", *(AZT + ["--cloudflare-token-file", other])), env_files=az_files + [
        {"path": other, "env_name": "OTHER_TOKEN"}])], "M1"))
ok("M1: a second entry carrying CLOUDFLARE_API_TOKEN (bare) is refused", refused_file([
    azc("az-m1b", az("remove", "--keep-data", *(AZT + CFT)), env_files=az_files + [
        {"path": other, "env_name": "CLOUDFLARE_API_TOKEN"}])], "exactly one"))
ok("M1: a second entry carrying CLOUDFLARE_API_TOKEN (NAME=VALUE file) is refused", refused_file([
    azc("az-m1c", az("remove", "--keep-data", *(AZT + CFT)), env_files=az_files + [cred])], "exactly one"))
ok("M1: CLOUDFLARE_API_TOKEN in env_pass as well as the entry is refused", refused_file([
    azc("az-m1d", az("remove", "--keep-data", *(AZT + CFT)), env_pass=["STUB_LOG", "CLOUDFLARE_API_TOKEN"])], "exactly one"))
cfenv = os.path.join(SCR, "creds", "cf.env")
with open(cfenv, "w") as f_:
    f_.write("CLOUDFLARE_API_TOKEN=tokgood\n")
ok("M1: --cloudflare-token-file naming a NAME=VALUE file (not a bare-token entry) is refused", refused_file([
    azc("az-m1e", az("remove", "--keep-data", *(AZT + ["--cloudflare-token-file", cfenv])), env_files=[cfenv, AZE])], "M1, M2"))
ok("M2: --azion-token-file bound to the CLOUDFLARE_API_TOKEN entry is refused", refused_file([
    azc("az-m2", az("rollback", "--azion-token-file", cftok))], "M1, M2"))
ok("#3531: the Cloudflare entry labelled azion, used for --azion-token-file, is refused", refused_file([
    azc("az-31a", az("rollback", "--azion-token-file", cftok), env_files=[{"path": cftok, "env_name": "CLOUDFLARE_API_TOKEN", "label": "azion"}])]))
ok("#3531: the Cloudflare entry that carries the azion label is refused for --cloudflare-token-file", refused_file([
    azc("az-31d", az("remove", "--keep-data", *(["--azion-token-file", other] + CFT)), env_files=[
        {"path": cftok, "env_name": "CLOUDFLARE_API_TOKEN", "label": "azion"}, {"path": other, "env_name": "AZION_TOKEN", "label": "azion"}])], "M1, M2"))
ok("#3531: an azion entry with no env_name is refused", refused_file([
    azc("az-31b", az("rollback", *AZT), env_files=[CFE, {"path": aztok, "label": "azion"}])], "M1, M2"))
ok("#3531: the Cloudflare entry written with no env_name (a NAME=VALUE file) is refused", refused_file([
    azc("az-31c", az("remove", "--keep-data", *(AZT + ["--cloudflare-token-file", cfenv])), env_files=[{"path": cfenv}, AZE])], "M1, M2"))
for why, u in (("a backslash in the host", "https://evil.example\\.x.workers.dev/w.zip"), ("a space", "https://a.workers.dev/a b"),
               ("a query", "https://a.workers.dev/w.zip?x=1"), ("a fragment", "https://a.workers.dev/w.zip#x"),
               ("a control character", "https://a.workers.dev/w\x01.zip"), ("an upper-case host", "https://A.workers.dev/w.zip")):
    ok("#3531: --woocommerce-url with %s is refused" % why, refused_file([azc("az-31u", az("setup", "--wordpress-archive", SCR + "/wp.zip", "--woocommerce-archive", SCR + "/w.zip", "--woocommerce-url", u))]))
for why, u in (("file:", "file:///etc/hosts"), ("http", "http://a.workers.dev"), ("userinfo", "https://u:p@a.workers.dev/"), ("a port", "https://a.workers.dev:8443/"),
               ("a backslash", "https://a.workers.dev\\@evil.example/"), ("a query", "https://a.workers.dev/?x")):
    ok("#3531: --site-url with %s is refused" % why, refused_file([azc("az-31s", az("setup", "--wordpress-archive", SCR + "/wp.zip", "--site-url", u))]))
ok("#3531: --site-url https on a plain host runs", drive([azc("az-31s2", az("setup", "--wordpress-archive", SCR + "/wp.zip", "--site-url", "https://shop.example.invalid"))])[1]["az-31s2"]["status"] == "pass")
# A second filename, a second label or a different carrier must not mix providers.
# K6 uses the same file on a case-insensitive volume. Else stage the same synthetic value under both names.
upper = os.path.join(SCR, "creds", "CF.TOKEN")
if os.path.exists(upper) and os.path.samefile(cftok, upper):
    case_label = "K6 on a case-insensitive volume: refuse two spellings of the same token file"
else:
    case_label = "case-sensitive volume: refuse a copied token under an alternate spelling"
    with open(upper, "x") as fh_:
        fh_.write("tokgood\n")
ok("#3730 " + case_label, refused_file([
    azc("az-k6", az("rollback", "--azion-token-file", upper),
        env_files=[CFE, dict(AZE, path=upper)])], "must use separate credentials"))
missing_az = os.path.join(SCR, "creds", "later.token")
ok("#3730: reject missing Azion credentials before any case runs", refused_file([
    azc("az-valid", az("setup", "--wordpress-archive", SCR + "/wp.zip")),
    azc("az-later", az("rollback", "--azion-token-file", missing_az),
        env_files=[CFE, dict(AZE, path=missing_az)])], "cannot verify separate"))
hard_link = os.path.join(SCR, "creds", "az-hard.token")
os.link(cftok, hard_link)
for label, path, carrier in (("two azion labels", cftok, dict(CFE, label="azion")),
                             ("hard link", hard_link, CFE),
                             ("copied token", other, CFE),
                             ("assignment file", other, cfenv)):
    ok("#3582: refuse shared token via " + label, refused_file([
        azc("az-shared", az("rollback", "--azion-token-file", path),
            env_files=[carrier, dict(AZE, path=path)])], "#3582"))
with patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "tokgood"}):
    ok("#3582: refuse a shared token from env_pass", refused_file([
        azc("az-pass", az("rollback", "--azion-token-file", other),
            env_files=[dict(AZE, path=other)], env_pass=["STUB_LOG", "CLOUDFLARE_API_TOKEN"])], "#3582"))
ok("#3536: one file listed as the Cloudflare entry and as the azion entry is refused before a child starts", refused_file([
    azc("az-36a", az("rollback", "--azion-token-file", cftok), env_files=[CFE, {"path": cftok, "env_name": "AZION_TOKEN", "label": "azion"}])], "#3536"))
ok("#3536: the same with a lower-case env_name on the Cloudflare entry is refused", refused_file([
    azc("az-36b", az("rollback", "--azion-token-file", cftok), env_files=[{"path": cftok, "env_name": "cloudflare_api_token"}, {"path": cftok, "env_name": "AZION_TOKEN", "label": "azion"}])], "#3536"))
ok("M2: --azion-token-file bound to an entry without the azion label is refused", refused_file([
    azc("az-m2b", az("rollback", *AZT), env_files=[CFE, {"path": aztok, "env_name": "AZION_TOKEN"}])], "M1, M2"))
ok("M2: the same file for both flags is refused", refused_file([
    azc("az-m2c", az("remove", "--keep-data", "--azion-token-file", cftok, *CFT), env_files=[{"path": cftok, "env_name": "CLOUDFLARE_API_TOKEN", "label": "azion"}])]))
link = os.path.join(SCR, "creds", "link.token")
os.symlink(cftok, link)
ok("#3536: a symlink to the Cloudflare file as the azion entry, with no token flag, is refused", refused_file([
    azc("az-36c", az("status"), env_files=[CFE, {"path": link, "env_name": "AZION_TOKEN", "label": "azion"}])], "#3536"))
ok("#3536: a NAME=VALUE file that carries the name, also labelled azion, is refused", refused_file([
    azc("az-36d", az("status"), env_files=[{"path": cfenv, "label": "azion", "env_name": "AZION_TOKEN"}, {"path": cfenv}])], "#3536"))
ok("M2: two names for one file (a symlink) are refused", refused_file([
    azc("az-m2d", az("remove", "--keep-data", "--azion-token-file", link, *CFT), env_files=[
        CFE, {"path": link, "env_name": "AZION_TOKEN", "label": "azion"}])], "#3536"))
ok("a secret file outside <scratch_root>/creds is refused", refused_file([
    azc("az-c1", az("rollback", "--azion-token-file", SCR + "/az2.token"), env_files=[CFE, {"path": SCR + "/az2.token", "env_name": "AZION_TOKEN", "label": "azion"}])], "creds"))
for flag, val in (("--db", "mysql"), ("--attach", SCR + "/x.json"), ("--hyperdrive", "abc"), ("--create", "planetscale")):
    ok("#3526: %s on azion is refused" % flag, refused_file([azc("az-db", ["site", "add", "ls1220-az", "--edge", "azion", flag, val])], "SQLite"))
ok("#3526: --db sqlite on azion stays allowed", drive([azc("az-sq", ["site", "add", "ls1220-az", "--edge", "azion", "--db", "sqlite"])])[1]["az-sq"]["status"] == "pass")
for why, u in (("http", "http://a.workers.dev"), ("another host", "https://shop.example.invalid"), ("a suffix trick", "https://evilworkers.dev"),
               ("the bare suffix", "https://workers.dev"), ("userinfo", "https://u:p@a.workers.dev"), ("a port", "https://a.workers.dev:8443"),
               ("a variable", "${U}")):
    ok("#3526: --woocommerce-url with %s is refused" % why, refused_file([azc("az-u", az("setup", "--wordpress-archive", SCR + "/wp.zip", "--woocommerce-archive", SCR + "/w.zip", "--woocommerce-url", u))]))
for u in ("https://shop.ls1220-az.workers.dev", "https://x.map.azionedge.net"):
    ok("#3526: --woocommerce-url %s runs" % u, drive([azc("az-u2", az("setup", "--wordpress-archive", SCR + "/wp.zip", "--woocommerce-archive", SCR + "/w.zip", "--woocommerce-url", u))])[1]["az-u2"]["status"] == "pass")
for flag in ("--wordpress-archive", "--woocommerce-archive"):
    for av in (["bunny", "add", "--kind", "sqlite", DD + "ls1220-az", flag, SCR + "/a.zip"], ["wasmer", "setup", DD + "ls1220-az", flag, SCR + "/a.zip"],
               ["site", "add", "ls1220-az", flag, SCR + "/a.zip"]):
        ok("%s on %s is refused" % (flag, av[0] + " " + av[1]), refused_file([wcase("az-x", av, "ls1220-az")]))
ok("an azion path flag outside scratch_root is refused", refused_file([azc("az-p", az("build", "--wordpress-archive", "/etc/wp.zip",
                                                                                "--out", SCR + "/n.mjs"))], "scratch_root"))
ok("an azion path flag with a variable is refused", refused_file([azc("az-p2", az("add", "--bundle", "${X}/b.mjs", *(AZT + CFT)))]))
ok("--mysql-config on azion is refused (SQLite only)", refused_file([azc("az-m", az("setup", "--wordpress-archive", SCR + "/wp.zip",
                                                                                  "--mysql-config", SCR + "/m.json"))], "N5"))
ok("an azion write with no account is refused", refused_file([azc("az-na", az("setup", "--wordpress-archive", SCR + "/wp.zip"),
                                                                account=None)]))
ok("azion setup with the run directory outside scratch_root is refused", refused_file([
    azc("az-d", ["azion", "setup", "/tmp/ls1220-az", "--wordpress-archive", SCR + "/wp.zip"])], "scratch_root"))
ok("azion remove on a site that was never added is refused at run time", refused_row([
    azc("az-add0", az("setup", "--wordpress-archive", SCR + "/wp.zip")),
    azc("az-rm0", az("remove", "--keep-data", *(AZT + CFT), d=DD + "ls1220-azz"), "ls1220-azz")], "az-rm0"))
ok("azion rollback on a site that was never added is refused at run time", refused_row([
    azc("az-add1", az("setup", "--wordpress-archive", SCR + "/wp.zip")),
    azc("az-rb0", az("rollback", *AZT, d=DD + "ls1220-azz"), "ls1220-azz")], "az-rb0"))
ok("azion write whose run directory is not its site is refused", refused_file([
    azc("az-s", az("setup", "--wordpress-archive", SCR + "/wp.zip", d=DD + "ggc"))]))
reset_log()
rc, r, out, _ = drive([azc("az-sec", az("rollback", *AZT)), azc("az-sec0", az("setup", "--wordpress-archive", SCR + "/wp.zip"))])
ok("the Azion token file is a needle: scan of a file holding it exits 1", cm.main(["scan", "--in", mkenv("azplanted.txt", "x azion-token-value-0123456789 y\n"),
                                                                                  "--needles-from", aztok]) == 1)

print("bunny, wasmer and fastedge with no Cloudflare account (#3584)")
CRD = SCR + "/creds"
os.makedirs(CRD, exist_ok=True)
bkey = CRD + "/bunny.key"
with open(bkey, "w") as f:
    f.write("bunny-key-value-123456\n")
qtok = CRD + "/qstash.tok"
with open(qtok, "w") as f:
    f.write("qstash-token-value-654321\n")
BE = {"path": bkey, "env_name": "BUNNY_KEY"}
QE = {"path": qtok, "env_name": "QSTASH_TOKEN_Y"}
BDIR, MDIR = DD + "ls1220-bn", DD + "ls1220-bm"
for d_, nm in ((BDIR, "pf-edge-aaaaaaaaaaaaaaaa"), (MDIR, "pf-edge-bbbbbbbbbbbbbbbb")):
    os.makedirs(d_, exist_ok=True)
    with open(d_ + "/run.json", "w") as f:
        json.dump({"name": nm}, f)
BNH = {"bunny_names": {"ls1220-bn": "pf-edge-aaaaaaaaaaaaaaaa"}}


def bc(cid, argv, site, **kw):
    """An account-free case: no account, and only the bunny key file in env_files."""
    kw.setdefault("env_files", [BE])
    kw.setdefault("account", None)
    return wcase(cid, argv, site, **kw)


BKEY = ["--bunny-key-file", bkey]
B_ADD = ["bunny", "add", "--kind", "sqlite", BDIR, "--assets", SCR + "/assets"] + BKEY
S_ADD = ["site", "add", "ls1220-bn", "--edge", "bunny", "--db", "sqlite", "--state", BDIR, "--assets", SCR + "/assets"] + BKEY
S_ST = ["site", "--edge", "bunny", "--state", BDIR]
h0 = len(CfHandler.hits)
reset_log()
rc, r, bn_record, _ = drive([
    bc("bn-add", B_ADD, "ls1220-bn"),
    bc("bn-chk", ["bunny", "check", BDIR, "--verify-admin"] + BKEY, "ls1220-bn"),
    bc("bn-upd", ["bunny", "update", BDIR, "--assets", SCR + "/assets", "--public-assets", SCR + "/pub"] + BKEY, "ls1220-bn"),
    bc("bn-rb", ["bunny", "rollback", BDIR] + BKEY, "ls1220-bn"),
    bc("bn-bk", ["bunny", "backup", BDIR, "--archive-dir", SCR + "/arch"] + BKEY, "ls1220-bn"),
    bc("bn-bk2", ["bunny", "backup", BDIR, "--out", SCR + "/b.tar", "--quiesce-script", SCR + "/q.sh"] + BKEY, "ls1220-bn"),
    bc("bn-rm", ["bunny", "remove", BDIR, "--delete-data", "--confirm", "pf-edge-aaaaaaaaaaaaaaaa"] + BKEY, "ls1220-bn"),
    bc("bn-rmk", ["bunny", "remove", BDIR, "--keep-data"] + BKEY, "ls1220-bn"),
    bc("bn-s-add", S_ADD, "ls1220-bn"),
    bc("bn-s-chk", ["site", "check", "ls1220-bn", "--edge", "bunny", "--state", BDIR] + BKEY, "ls1220-bn"),
    bc("bn-s-rm", ["site", "remove", "ls1220-bn", "--edge", "bunny", "--state", BDIR, "--delete-data", "--confirm",
                   "pf-edge-aaaaaaaaaaaaaaaa"] + BKEY, "ls1220-bn"),
    bc("bn-j-chk", ["site", "jobs", "check", "ls1220-bn", "--edge", "bunny", "--state", BDIR, "--region", "us-east-1"], "ls1220-bn"),
    bc("bn-j-stop", ["site", "jobs", "stop", "ls1220-bn", "--edge", "bunny", "--state", BDIR, "--qstash-token-file", qtok], "ls1220-bn",
       env_files=[BE, QE], upstash_id="pf-edge-aaaaaaaaaaaaaaaa-wp-cron"),
    bc("bn-bj", ["bunny-jobs", "check", "--ledger", BDIR + "/run.json", "--snapshot"], "ls1220-bn"),
], header=BNH)
ok("bunny add, check, update, rollback, backup, remove and jobs run with no account and no GET /accounts",
   rc == 0 and all(r[k]["status"] == "pass" for k in ("bn-add", "bn-chk", "bn-upd", "bn-rb", "bn-bk", "bn-bk2", "bn-rm", "bn-rmk", "bn-s-add",
                   "bn-s-chk", "bn-s-rm", "bn-j-chk", "bn-j-stop", "bn-bj")) and len(CfHandler.hits) == h0)
ok("the bunny verbs update, rollback and backup are delete-class and check is a read", [cm.classify(["bunny", v, BDIR]).kind for v in
   ("update", "rollback", "backup", "check")] == ["delete", "delete", "delete", "read"])
ok("an account-free write by the parsed argv is allowed for bunny, wasmer, fastedge and no other edge", [cm.account_free(cm.classify(a)) for a in (
    ["bunny", "add", "--kind", "sqlite", BDIR], ["wasmer", "remove", BDIR, "--keep-data", "--confirm", "own/x"], ["fastedge", "remove", BDIR],
    ["site", "add", "ls1220-bn", "--edge", "bunny"], ["site", "add", "ls1220-bn"], ["site", "add", "x", "--edge", "cloudflare-wfp"],
    ["azion", "setup", BDIR], ["site", "add", "x", "--edge", "bunny", "--cloudflare-token-file", "/x"], ["onboard", "planetscale", "--edge", "bunny"],
    ["db", "create", "planetscale", "--edge", "bunny"], ["auth", "cloudflare", "status"], ["wfp", "site", "add", "x", "--edge", "bunny"])] ==
   [True, True, True, True, False, False, False, False, False, False, False, False])
for why, av, kw in (
        ("site add on cloudflare", ["site", "add", "ls1220-nc"], {}),
        ("site add on cloudflare-wfp", ["site", "add", "ls1220-nc", "--edge", "cloudflare-wfp"], {}),
        ("azion setup", ["azion", "setup", DD + "ls1220-nc", "--wordpress-archive", SCR + "/wp.zip"], {}),
        ("onboard planetscale", ["onboard", "planetscale", "--name", "ls1220-nc"], {}),
        ("db create", ["db", "create", "planetscale", "--name", "ls1220-nc", "--edge", "bunny"], {}),
        ("bunny with --cloudflare-token-file", ["site", "add", "ls1220-nc", "--edge", "bunny", "--db", "sqlite", "--state", DD + "ls1220-nc",
                                                "--cloudflare-token-file", cred], {"env_files": [cred]}),
        ("a bunny claim on a cloudflare write", ["site", "add", "ls1220-nc"], {"edge": "bunny", "family": "bunny"}),
        ("wfp site add with --edge bunny", ["wfp", "site", "add", "ls1220-nc", "--edge", "bunny"], {})):
    ok("a write with no account is refused: %s" % why, refused_file([bc("nc", av, "ls1220-nc", **kw)]))
ok("auth cloudflare status with no account is refused", refused_file([bc("nc-auth", ["auth", "cloudflare", "status"], "ls1220-nc")]))
ok("a Cloudflare variable in an account-free case is refused before the child", refused_row(
    [bc("nc-env", B_ADD, "ls1220-bn", env_files=[BE, cred])], "nc-env") and "bunny" not in stub_calls())
ok("an account-free child never gets a Cloudflare variable (child_view)", cm.Run.child_view(cm.classify(B_ADD), {
    "CLOUDFLARE_API_TOKEN": "x", "CLOUDFLARE_ACCOUNT_ID": "y", "K": "z"}) == {"K": "z"} and "CLOUDFLARE_API_TOKEN" in cm.Run.child_view(
    cm.classify(["site", "add", "ls1220-bn"]), {"CLOUDFLARE_API_TOKEN": "x"}))
reset_log()
rc, r, _, _ = drive([
    wcase("wm-add", W_ADD, "ls1220-wa", account=None, env_files=[]),
    wcase("wm-rm", w_rm("own/ls1220-wa", "--delete-data"), "ls1220-wa", account=None, env_files=[]),
    wcase("fe-add", ["fastedge", "add", DD + "ls1220-fe"], "ls1220-fe", account=None, env_files=[]),
    wcase("fe-rm", ["fastedge", "remove", DD + "ls1220-fe"], "ls1220-fe", account=None, env_files=[])])
ok("wasmer and fastedge writes run with no account", all(r[k]["status"] == "pass" for k in ("wm-add", "wm-rm", "fe-add", "fe-rm")))
ok("a wasmer write on the cloudflare-wfp edge with no account is still refused", refused_file([wcase(
    "wm-x", ["site", "add", "ls1220-wa", "--edge", "cloudflare-wfp"], "ls1220-wa", account=None, env_files=[])]))

print("bunny flags (#3584)")
for why, av, kw in (
        ("--assets on cloudflare", ["site", "add", "ls1220-bf", "--assets", SCR + "/assets"], {"account": "A"}),
        ("--assets on wasmer", ["wasmer", "setup", DD + "ls1220-bf", "--assets", SCR + "/assets"], {}),
        ("--bunny-key-file on azion", ["azion", "check", DD + "ls1220-bf"] + BKEY, {}),
        ("--public on wasmer", ["wasmer", "add", DD + "ls1220-bf", "--public"], {}),
        ("--verify-admin on cloudflare", ["site", "check", "ls1220-bf", "--verify-admin"], {"account": "A"}),
        ("--assets outside scratch_root", ["bunny", "add", "--kind", "sqlite", BDIR, "--assets", "/etc"] + BKEY, {}),
        ("--assets with a variable", ["bunny", "add", "--kind", "sqlite", BDIR, "--assets", "${X}/a"] + BKEY, {}),
        ("--terraform-upstash outside scratch_root", B_ADD + ["--terraform-upstash", "/tmp/tf"], {}),
        ("--restore-bundle outside scratch_root", B_ADD + ["--restore-bundle", "/tmp/r.tgz"], {}),
        ("--quiesce-script outside scratch_root", ["bunny", "backup", BDIR, "--out", SCR + "/b", "--quiesce-script", "/tmp/q.sh"] + BKEY, {}),
        ("--bunny-key-file outside creds", ["bunny", "check", BDIR, "--bunny-key-file", SCR + "/other.key"],
         {"env_files": [{"path": SCR + "/other.key", "env_name": "BUNNY_KEY"}]}),
        ("--bunny-key-file that is no env_files entry", ["bunny", "check", BDIR, "--bunny-key-file", CRD + "/nope.key"], {}),
        ("--alert-url-file outside creds", ["bunny", "check", BDIR, "--alert-url-file", SCR + "/a.url"] + BKEY, {}),
        ("--qstash-token-file outside creds", ["bunny", "check", BDIR, "--qstash-token-file", SCR + "/q"] + BKEY, {}),
        ("a bad --hostname", B_ADD + ["--hostname", "a b;c"], {}),
        ("a bad --smtp-plugin-relay", B_ADD + ["--smtp-plugin-relay", "x y"], {}),
        ("a bad --mail-allowed-to", B_ADD + ["--mail-allowed-to", "nope"], {}),
        ("a site write with no --state", ["site", "add", "ls1220-bn", "--edge", "bunny", "--db", "sqlite"] + BKEY, {}),
        ("a site write whose --state is not named like the site", ["site", "add", "ls1220-bn", "--edge", "bunny", "--db", "sqlite", "--state", MDIR] + BKEY, {}),
        ("bunny-jobs stop with a ledger that is not run.json", ["bunny-jobs", "stop", "--ledger", BDIR + "/x.json"], {"upstash_id": "pf-edge-aaaaaaaaaaaaaaaa-wp-cron"}),
        ("--snapshot with a value on bunny", ["bunny", "add", "--kind", "sqlite", BDIR, "--snapshot=/x"] + BKEY, {}),
        ("a bunny --mysql-config that is no labelled file", ["bunny", "add", "--kind", "mysql", BDIR, "--mysql-config", SCR + "/m.json",
                                                             "--mysql-ca", SCR + "/ca.pem", "--assets", SCR + "/assets"] + BKEY, {})):
    ok("bunny: %s is refused" % why, refused_file([bc("bf", av, "ls1220-bn", **kw)]))
ok("--snapshot is a switch on bunny and a path on azion", cm.classify(["bunny", "add", "--kind", "sqlite", BDIR, "--snapshot"]).flags["--snapshot"] == [True]
   and cm.classify(["site", "add", "ls1220-bn", "--edge", "bunny", "--snapshot", "--db", "sqlite"]).flags["--snapshot"] == [True]
   and cm.classify(["azion", "add", BDIR, "--snapshot", SCR + "/s"]).flags["--snapshot"] == [SCR + "/s"])
ok("--snapshot as a switch on azion or wasmer is refused", refused_file([azc("bf-az", ["azion", "add", DD + "ls1220-az", "--snapshot"])]) and refused_file(
    [wcase("bf-w", ["wasmer", "add", DD + "ls1220-bf", "--snapshot"], "ls1220-bf", account=None, env_files=[])]))

print("Bunny state follows the add directory (#3511)")
other_dir = SCR + "/other/ls1220-bn"
os.makedirs(other_dir)
with open(other_dir + "/run.json", "w") as f:
    json.dump({"name": BNH["bunny_names"]["ls1220-bn"]}, f)
for verb in ("stop", "remove"):
    words = ["site", "jobs", "stop"] if verb == "stop" else ["site", "remove"]
    tail = [] if verb == "stop" else ["--keep-data"] + BKEY
    options = {"upstash_id": "pf-edge-aaaaaaaaaaaaaaaa-wp-cron"} if verb == "stop" else {}
    for equal in (True, False):
        for directory in (BDIR, MDIR, other_dir):
            state = ["--state=" + directory] if equal else ["--state", directory]
            reset_log()
            code, rows, _, _ = drive([
                bc("state-add", S_ADD, "ls1220-bn"),
                bc("state-target", words + ["ls1220-bn", "--edge", "bunny"] + state + tail, "ls1220-bn", **options),
            ], header=BNH)
            if directory == BDIR:
                passed = code == 0 and rows["state-target"]["status"] == "pass" and verb in stub_calls()
            else:
                passed = code != 0 and verb not in stub_calls()
            ok("Bunny state %s equals=%s %s" % (verb, equal, {BDIR: "own", MDIR: "foreign", other_dir: "same basename"}[directory]), passed)

print("bunny run names (#3584)")
ok("a bunny remove --confirm that is the site name is refused", refused_file([bc(
    "bnm1", ["bunny", "remove", BDIR, "--delete-data", "--confirm", "ls1220-bn"] + BKEY, "ls1220-bn")]))
ok("a bunny remove --confirm that is not pf-edge-<16 hex> is refused", refused_file([bc(
    "bnm2", ["bunny", "remove", BDIR, "--delete-data", "--confirm", "pf-edge-xyz"] + BKEY, "ls1220-bn")]))
ok("bunny_names: a --confirm that is another pf-edge name is refused", refused_file([bc(
    "bnm3", ["bunny", "remove", BDIR, "--delete-data", "--confirm", "pf-edge-bbbbbbbbbbbbbbbb"] + BKEY, "ls1220-bn")], header=BNH))
reset_log()
rc, r, _, _ = drive([bc("bnm4", ["bunny", "remove", BDIR, "--delete-data", "--confirm", "pf-edge-cccccccccccccccc"] + BKEY, "ls1220-bn")],
                    extra=["--record", bn_record])
ok("a --confirm that is not the name in the run ledger is refused before the child", r["bnm4"]["status"] == "fail"
   and r["bnm4"]["error_kind"] == "refused" and "ledger" in r["bnm4"]["error_message"] and "remove" not in stub_calls())
reset_log()
rc, r, _, _ = drive([bc("bnm5-add", ["bunny", "add", "--kind", "sqlite", MDIR, "--assets", SCR + "/assets"] + BKEY, "ls1220-bm"),
                     bc("bnm5", ["bunny", "check", MDIR] + BKEY, "ls1220-bm")], header={"bunny_names": {"ls1220-bm": "pf-edge-dddddddddddddddd"}})
ok("a bunny read on a ledger that bunny_names contradicts still runs (a read changes nothing)", r["bnm5-add"]["status"] == "fail"
   and r["bnm5"]["status"] == "pass")
reset_log()
rc, r, _, _ = drive([bc("bnm6-add", ["bunny", "add", "--kind", "sqlite", MDIR, "--assets", SCR + "/assets"] + BKEY, "ls1220-bm"),
                     bc("bnm6", ["bunny", "update", MDIR, "--assets", SCR + "/assets"] + BKEY, "ls1220-bm")],
                    header={"bunny_names": {"ls1220-bm": "pf-edge-dddddddddddddddd"}})
ok("a bunny write on a run whose ledger name is not bunny_names is refused before the child", r["bnm6"]["status"] == "fail"
   and r["bnm6"]["error_kind"] == "refused" and "bunny_names" in r["bnm6-add"]["error_message"] and "update" not in stub_calls())
ok("bunny_names with an upstash_id of another name is refused", refused_file([bc(
    "bnm7", ["site", "jobs", "stop", "ls1220-bn", "--edge", "bunny", "--state", BDIR, "--qstash-token-file", qtok], "ls1220-bn",
    env_files=[BE, QE], upstash_id="pf-edge-bbbbbbbbbbbbbbbb-wp-cron")], header=BNH))
for why, bn in (("a bad name", {"ls1220-bn": "ls1220-bn"}), ("a bad site", {"ggc": "pf-edge-aaaaaaaaaaaaaaaa"}),
                ("two sites on one name", {"ls1220-bn": "pf-edge-aaaaaaaaaaaaaaaa", "ls1220-bm": "pf-edge-aaaaaaaaaaaaaaaa"}),
                ("a list", ["pf-edge-aaaaaaaaaaaaaaaa"])):
    ok("bunny_names with %s refuses the file" % why, refused_file([bc("bnh", B_ADD, "ls1220-bn")], "bunny_names", header={"bunny_names": bn}))

print("Bunny ledger ownership (#3598)")
missing = DD + "ls1220-nokey"
negative = bc("bad-key", ["bunny", "add", "--kind", "sqlite", missing] + BKEY, "ls1220-nokey", expect_exit=1,
              readback=["pagefeather", "bunny", "check", missing] + BKEY)
keep = bc("no-owner", ["bunny", "remove", missing, "--keep-data"] + BKEY, "ls1220-nokey")
reset_log()
# The ledger also blocks removal. Observe note_add directly to distinguish the two guards (#3712).
with patch.object(cm.Run, "note_add", autospec=True, side_effect=cm.Run.note_add) as noted:
    _, rows, negative_record, _ = drive([negative, keep])
ok("an unconfirmed Bunny add never calls note_add", not noted.called)
ok("the pending Bunny add reached started",
   any(row["status"] == "started" and row.get("bunny_pending") for row in raw_rows(negative_record)))
refusal = rows["no-owner"]
ok("the following Bunny write is refused for lack of an earlier add",
   refusal["error_kind"] == "refused" and "no earlier case of this run added" in refusal["error_message"])
result = rows["bad-key"]
ok("expected Bunny failure without a ledger keeps its envelope and readback",
   result["status"] == "pass" and result["error_kind"] == "boom" and result["envelope_ok"]
   and result["readback"] == "pass" and "bunny_name" not in result)
ok("missing Bunny ledger gives no authority", rows["no-owner"]["status"] == "fail"
   and not cm.load_record(negative_record) and "remove" not in stub_calls())
os.makedirs(missing, exist_ok=True)
with open(missing + "/run.json", "w") as f:
    json.dump({"name": "pf-edge-aaaaaaaaaaaaaaaa"}, f)
reset_log()
rc, rows, _, _ = drive([keep], extra=["--record", negative_record])
ok("later ledger cannot gain authority from a negative add", rc != 0 and not stub_calls())

owned_dir = DD + "ls1220-owned"
owned_add = bc("owner-add", ["bunny", "add", "--kind", "sqlite", owned_dir] + BKEY, "ls1220-owned")
owned_keep = bc("owner-keep", ["bunny", "remove", owned_dir, "--keep-data"] + BKEY, "ls1220-owned")
with patch.object(cm.Run, "note_add", autospec=True, side_effect=cm.Run.note_add) as noted:
    rc, rows, owned_record, _ = drive([owned_add, owned_keep])
ok("a confirmed Bunny add calls note_add once", noted.call_count == 1 and noted.call_args.args[1]["site"] == "ls1220-owned")
ok("Bunny ledger created by add is recorded and permits keep-data",
   rc == 0 and rows["owner-add"].get("bunny_name") == "pf-edge-" + hashlib.sha256(owned_dir.encode()).hexdigest()[:16])
rc, rows, _, _ = drive([owned_keep], extra=["--record", owned_record])
ok("Bunny ledger recorded by the earlier run permits recovery", rc == 0)
reset_log()
rc, rows, _, _ = drive([owned_add, owned_keep])
ok("Bunny ledger present before add cannot authorize itself", rc != 0 and not stub_calls())
with open(owned_dir + "/run.json", "w") as f:
    json.dump({"name": "pf-edge-aaaaaaaaaaaaaaaa"}, f)
reset_log()
rc, rows, _, _ = drive([owned_keep], extra=["--record", owned_record])
ok("Bunny ledger replacement blocks keep-data", rc != 0 and not stub_calls())
os.unlink(owned_dir + "/run.json")
reset_log()
rc, rows, _, _ = drive([owned_keep], extra=["--record", owned_record])
ok("Bunny ledger missing blocks keep-data", rc != 0 and not stub_calls())
for link in ("file", "directory"):
    if link == "file":
        os.symlink(BDIR + "/run.json", owned_dir + "/run.json")
    else:
        os.rmdir(owned_dir)
        os.symlink(BDIR, owned_dir)
    reset_log()
    rc, rows, _, _ = drive([owned_add, owned_keep], header={"bunny_names": {"ls1220-owned": "pf-edge-aaaaaaaaaaaaaaaa"}})
    ok("Bunny ledger rejects symlink " + link, rc != 0 and not stub_calls())
    os.unlink(owned_dir + "/run.json" if link == "file" else owned_dir)

print("--zone-name only where 0.8.0 takes it (#3587)")
CZ3 = {"zone": "example.com", "issue": 3485, "zone_id_sha256": sha("zone-id-for-3587")}
ZN = ["--zone-name", "example.com"]
reset_log()
rc, r, _, _ = drive([
    rcase("z-pre-s", ["preflight", "wfp", "setup"] + ZN, account="prod", env_files=[cred_prod]),
    rcase("z-pre-t", ["preflight", "wfp", "teardown"] + ZN, account="prod", env_files=[cred_prod]),
    rcase("z-dry", ["edge", "teardown", "--edge", "cloudflare-wfp"] + ZN, account="prod", env_files=[cred_prod]),
    rcase("z-edge-pre", ["edge", "setup", "--edge", "cloudflare-wfp"] + ZN + ["--preflight"], account="prod", env_files=[cred_prod])],
    accounts=PS, header={"cr_zone": CZ3})
ok("--zone-name on the three WfP reads runs on prod when it equals cr_zone.zone", all(r[k]["status"] == "pass" for k in (
    "z-pre-s", "z-pre-t", "z-dry", "z-edge-pre")))
reset_log()
rc, r, _, _ = drive([rcase("z-np", ["preflight", "wfp", "setup", "--zone-name", "any.example.net"], env_files=[cred])])
ok("--zone-name on a non-prod account is not pinned", r["z-np"]["status"] == "pass")
for why, av in (("another zone", ["preflight", "wfp", "setup", "--zone-name", "other.example.net"]),
                ("a variable", ["preflight", "wfp", "setup", "--zone-name", "${Z}"]),
                ("a suffix of the zone", ["preflight", "wfp", "setup", "--zone-name", "x.example.com"]),
                ("an edge teardown dry run", ["edge", "teardown", "--edge", "cloudflare-wfp", "--zone-name", "other.example.net"])):
    ok("--zone-name on prod with %s is refused" % why, refused_file([rcase("z-bad", av, account="prod", env_files=[cred_prod])],
                                                                    "cr_zone.zone", accounts=PS, header={"cr_zone": CZ3}))
ok("--zone-name on prod with no cr_zone is refused", refused_file(
    [rcase("z-nocz", ["preflight", "wfp", "setup"] + ZN, account="prod", env_files=[cred_prod])], "cr_zone.zone", accounts=PS))
for why, av in (("site status", ["site", "status", "ls1220-z", "--edge", "cloudflare-wfp"] + ZN),
                ("site list", ["site", "list"] + ZN),
                ("preflight with no wfp", ["preflight"] + ZN),
                ("preflight wfp site", ["preflight", "wfp", "site"] + ZN),
                ("edge setup on azion", ["edge", "setup", "--edge", "azion", "--state", DD + "ls1220-z"] + ZN),
                ("db create", ["db", "create", "planetscale", "--name", "ls1220-z"] + ZN)):
    ok("--zone-name on %s is refused" % why, refused_file([rcase("z-site", av, env_files=[cred])], "--zone-name"))

print("account-free edges refuse Cloudflare words (#3599)")
ok("site hostname on bunny with no account is refused", refused_file([bc(
    "cf-h", ["site", "hostname", "ls1220-bn", "add", "--edge", "bunny", "--state", BDIR, "--domain", "x.example.com", "--mode", "managed"], "ls1220-bn")], "hostname"))
ok("site hostname on bunny with an account is refused too", refused_file([bc(
    "cf-h2", ["site", "hostname", "ls1220-bn", "add", "--edge", "bunny", "--state", BDIR], "ls1220-bn", account="A", env_files=[cred])], "hostname"))
for f, v in (("--hyperdrive", "h"), ("--cust-zone", "z"), ("--placement", "smart"), ("--dcv-delegation", None), ("--domain", "x.example.com"),
             ("--mode", "managed"), ("--zone-name", "example.com")):
    for av0 in (["site", "add", "ls1220-bn", "--edge", "bunny", "--db", "sqlite", "--state", BDIR] + BKEY,
                ["wasmer", "add", DD + "ls1220-wa", "--owner", "own", "--name", "ls1220-wa", "--admin-email", "a@example.invalid", "--managed-mysql"],
                ["fastedge", "add", DD + "ls1220-fe"]):
        ok("%s on %s %s with no account is refused" % (f, av0[0], av0[1]), refused_file([bc(
            "cf-f", av0 + [f] + ([v] if v else []), "ls1220-bn" if av0[0] == "site" else ("ls1220-wa" if av0[0] == "wasmer" else "ls1220-fe"),
            env_files=[BE] if av0[0] == "site" else [])], "--zone-name" if f == "--zone-name" else "Cloudflare-only"))
for nm in ("CF_API_TOKEN", "cloudflare_api_token", "Cf_Account", "CLOUDFLARE_API_KEY", "cloudflareToken"):
    ok("an env_files name %s on an account-free case is refused before the child" % nm, refused_row(
        [bc("cf-n", B_ADD, "ls1220-bn", env_files=[BE, {"path": qtok, "env_name": nm}])], "cf-n") and "bunny" not in stub_calls())
    ok("%s is stripped from an account-free child view" % nm, cm.Run.child_view(cm.classify(B_ADD), {nm: "x", "K": "z"}) == {"K": "z"})
ok("an env_pass name cf_token on an account-free case is refused at the file", refused_file([bc(
    "cf-p", B_ADD, "ls1220-bn", env_pass=["STUB_LOG", "cf_token"])], "Cloudflare variable"))
ok("a name that only contains cf (CFG_X) is not a Cloudflare name", not cm.is_cf_name("CFG_X") and not cm.is_cf_name("MY_CF_TOKEN")
   and cm.is_cf_name("CF_X") and cm.is_cf_name("cloudflare"))

print("published environment auth and standalone SQLite expectations (#3740)")
example_cases = [dict(c, account="A", env_files=[cred], env_pass=["STUB_LOG"]) for c in example["cases"][:3]]
example_cases[2]["env_pass"].append("STUB_CONFIRM_RC")
with patch.dict(os.environ, STUB_CONFIRM_RC="2"):
    rc, rows, out, msg = drive(example_cases)
    ok("verified environment status succeeds and SQLite keep refuses with read-back",
       rc == 0 and rows["example-auth-status"]["exit"] == 0 and rows["example-sqlite-keep"]["exit"] == 2
       and rows["example-sqlite-keep"]["readback"] == "pass")
    md = out + ".md"
    ok("published report names the package version", cm.main(["render", "--in", out, "--out", md]) == 0
       and "pagefeather@0.8.0" in Path(md).read_text())
with patch.dict(os.environ, STUB_CONFIRM_RC="0"):
    rc, rows, _, _ = drive(example_cases)
    ok("unexpected SQLite removal success fails the case", rc == 1 and not rows["example-sqlite-keep"]["exit_ok"])

print("wrong confirm refusal (#3519)")
probe_site = "ls1220-probe"
probe_add = wcase("probe-add", ["site", "add", probe_site, "--edge", "cloudflare", "--db", "sqlite"], probe_site)
probe_remove = wcase("probe-remove", ["site", "remove", probe_site, "--edge", "cloudflare", "--delete-data",
                                    "--confirm", cm.WRONG_CONFIRM], probe_site,
                     refusal_probe=True, expect_exit=2, env_pass=["STUB_LOG", "STUB_CONFIRM_RC"])
ok("wrong confirmation expecting success is refused at file read",
   refused_file([dict(probe_remove, expect_exit=0)], "--confirm"))
for code in ("2", "0", "1"):
    os.environ["STUB_CONFIRM_RC"] = code
    reset_log()
    rc, rows, _, _ = drive([probe_add, probe_remove, case("after-probe", "ok")])
    row = rows.get("probe-remove", {})
    ok("wrong confirm exit %s has mandatory readback" % code, row.get("readback") == "pass")
    ok("wrong confirm exit %s stops on unexpected result" % code,
       (rc == 0 and "after-probe" in rows) if code == "2" else (rc == 1 and "after-probe" not in rows))
os.environ["STUB_CONFIRM_RC"] = "2"
probe_status = dict(probe_remove, env_pass=["STUB_LOG", "STUB_CONFIRM_RC", "STUB_CONFIRM_STATUS"])
for status in ("missing", "different", "failed"):
    os.environ["STUB_CONFIRM_STATUS"] = status
    reset_log()
    rc, rows, _, _ = drive([probe_add, probe_status, case("after-probe", "ok")])
    ok("readback %s fails and stops the run" % status,
       rc == 1 and rows.get("probe-remove", {}).get("readback") == "fail" and "after-probe" not in rows)
os.environ.pop("STUB_CONFIRM_STATUS")
os.environ.pop("STUB_CONFIRM_RC")

print("wasmer verbs and flags (#3606)")
LK = SCR + "/lk/"
os.makedirs(LK, exist_ok=True)
os.makedirs(DD + "ls1220-wb", exist_ok=True)
for lnk in ("ls1220-wv",):
    if not os.path.lexists(LK + lnk):
        os.symlink(DD + "ls1220-wb", LK + lnk)
os.environ["STUB_RC2"] = "1"
WV, WC, WSQ = DD + "ls1220-wv", DD + "ls1220-wc", DD + "ls1220-ws"
CAND, BUNDLE = SCR + "/cand", SCR + "/b.zip"
W3_ADD = ["wasmer", "add", WV, "--owner", "own", "--name", "ls1220-wv", "--admin-email", "a@example.invalid", "--managed-mysql"]
S3_ADD = lambda site, d, db: ["site", "add", site, "--edge", "wasmer"] + db + ["--state", d, "--owner", "own", "--name", site,
                                                                          "--admin-email", "a@example.invalid"]
S3 = ["--edge", "wasmer", "--state", WV]
PROBE = {"refusal_probe": True, "expect_exit": 2}
w3 = lambda cid, argv, site="ls1220-wv", **kw: wcase(cid, argv, site, **kw)
sent = lambda row: row.get("error_kind") != "refused" and row.get("exit") is not None
reset_log()
rc, r, _, _ = drive([
    w3("v-add", W3_ADD),
    w3("v-add-c", S3_ADD("ls1220-wc", WC, ["--db", "mysql", "--create", "wasmer"]), "ls1220-wc"),
    w3("v-upd", ["wasmer", "update", WV, CAND]),
    w3("v-upd-s", ["site", "update", "ls1220-wv", CAND] + S3),
    w3("v-rb", ["wasmer", "rollback", WV]),
    w3("v-rb-s", ["site", "rollback", "ls1220-wv"] + S3),
    w3("v-bk", ["wasmer", "backup", WV, "--out", SCR + "/o.zip"]),
    w3("v-bk-u", ["wasmer", "backup", WV, "--out", SCR + "/o.zip", "--uploads-dir", SCR + "/up"]),
    w3("v-bk-v", ["wasmer", "backup", WV, "--out", SCR + "/o.zip", "--wasmer-volume"]),
    w3("v-bk-s", ["site", "backup", "ls1220-wv", "--out", SCR + "/o.zip"] + S3),
    w3("v-rs", ["wasmer", "restore", WV, BUNDLE, "--uploads-out", SCR + "/uo", "--from-origin", "https://example.invalid/x"]),
    w3("v-rs-s", ["site", "restore", "ls1220-wv", "--from", BUNDLE] + S3),
    w3("v-res", ["wasmer", "resume", WV, "--stage-only"]),
    w3("v-ru", ["wasmer", "restore-uploads", WV, SCR + "/up", "--verify-only"]),
    w3("v-chk", ["wasmer", "check", WV, "--diagnose"]),
    w3("v-chk-s", ["site", "check", "ls1220-wv", "--diagnose"] + S3),
    w3("p-bare", ["wasmer", "remove", WV], **PROBE),
    w3("p-noc", ["wasmer", "remove", WV, "--keep-data"], **PROBE),
    w3("p-nocd", ["site", "remove", "ls1220-wv", "--keep-data"] + S3, **PROBE),
    w3("p-wrong", ["wasmer", "remove", WV, "--keep-data", "--confirm", "own/ls1220-wrong-confirm"], **PROBE),
    w3("p-wrong-s", ["site", "remove", "ls1220-wv", "--keep-data", "--confirm", "own/ls1220-wrong-confirm"] + S3, **PROBE),
    w3("p-sql", S3_ADD("ls1220-ws", WSQ, ["--db", "sqlite"]), "ls1220-ws", **PROBE),
])
ok("wasmer add --db mysql --create wasmer and the verbs update, rollback, backup, restore, resume, restore-uploads and check --diagnose run",
   all(r[k]["status"] == "pass" for k in ("v-add", "v-add-c", "v-upd", "v-upd-s", "v-rb", "v-rb-s", "v-bk", "v-bk-u", "v-bk-v",
                                                    "v-bk-s", "v-rs", "v-rs-s", "v-res", "v-ru", "v-chk", "v-chk-s")))
ok("a refusal probe (bare remove, no --confirm, a wrong --confirm, --db sqlite) reaches the CLI",
   all(sent(r[k]) for k in ("p-bare", "p-noc", "p-nocd", "p-wrong", "p-wrong-s", "p-sql")))
calls = stub_calls()
ok("the child saw the --diagnose, --stage-only and --wasmer-volume words", all(w in calls for w in ("--diagnose", "--stage-only", "--wasmer-volume")))
ok("the Wasmer verbs are delete-class, check is a read", [cm.classify(["wasmer", v, WV]).kind for v in (
    "update", "rollback", "backup", "restore", "resume", "restore-uploads", "remove", "check")] ==
   ["delete"] * 7 + ["read"] and cm.classify(["site", "update", "s", CAND, "--edge", "wasmer"]).kind == "delete" and cm.classify(
    ["site", "restore", "s", "--edge", "wasmer", "--from", BUNDLE]).kind == "delete" and cm.classify(
    ["site", "restore", "s", "--edge", "bunny"]).kind == "add")
for why, av, kw in (
        ("--confirm on update", ["wasmer", "update", WV, CAND, "--confirm", "own/ls1220-wv"], {}),
        ("--confirm on rollback", ["wasmer", "rollback", WV, "--confirm", "own/ls1220-wv"], {}),
        ("--confirm on site rollback", ["site", "rollback", "ls1220-wv", "--confirm", "own/ls1220-wv"] + S3, {}),
        ("--confirm on backup", ["wasmer", "backup", WV, "--out", SCR + "/o.zip", "--confirm", "own/ls1220-wv"], {}),
        ("--confirm on restore", ["wasmer", "restore", WV, BUNDLE, "--confirm", "own/ls1220-wv"], {}),
        ("--confirm on check", ["wasmer", "check", WV, "--confirm", "own/ls1220-wv"], {}),
        ("--confirm on site update", ["site", "update", "ls1220-wv", CAND, "--confirm", "own/ls1220-wv"] + S3, {}),
        ("--diagnose on update", ["wasmer", "update", WV, CAND, "--diagnose"], {}),
        ("--stage-only on check", ["wasmer", "check", WV, "--stage-only"], {}),
        ("--wasmer-volume on restore", ["wasmer", "restore", WV, BUNDLE, "--wasmer-volume"], {}),
        ("--verify-only on resume", ["wasmer", "resume", WV, "--verify-only"], {}),
        ("--uploads-dir on update", ["wasmer", "update", WV, CAND, "--uploads-dir", SCR + "/up"], {}),
        ("--from on the wasmer restore verb", ["wasmer", "restore", WV, BUNDLE, "--from", BUNDLE], {}),
        ("site resume", ["site", "resume", "ls1220-wv"] + S3, {}),
        ("site restore-uploads", ["site", "restore-uploads", "ls1220-wv"] + S3, {}),
        ("site update with no candidate", ["site", "update", "ls1220-wv"] + S3, {}),
        ("a fourth word on wasmer rollback", ["wasmer", "rollback", WV, CAND], {}),
        ("--diagnose on bunny", ["bunny", "check", DD + "ls1220-bn", "--diagnose"], {}),
        ("--wasmer-volume on site backup of cloudflare", ["site", "backup", "ls1220-wv", "--edge", "cloudflare", "--wasmer-volume"], {}),
        ("--create wasmer on bunny", ["site", "add", "ls1220-wv", "--edge", "bunny", "--db", "mysql", "--create", "wasmer"], {}),
        ("--create wasmer with no --db mysql", S3_ADD("ls1220-wc", WC, ["--create", "wasmer"]), {}),
        ("--db sqlite with no probe", S3_ADD("ls1220-ws", WSQ, ["--db", "sqlite"]), {}),
        ("--db sqlite with a probe that expects exit 0", S3_ADD("ls1220-ws", WSQ, ["--db", "sqlite"]), {"refusal_probe": True}),
        ("a bare remove with no probe", ["wasmer", "remove", WV], {}),
        ("a wrong --confirm with no probe", ["wasmer", "remove", WV, "--keep-data", "--confirm", "own/ls1220-wrong-confirm"], {}),
        ("a probe wrong --confirm that is a site name in the N2 grammar", ["wasmer", "remove", WV, "--keep-data", "--confirm",
                                                                         "own/ls1220-other"], dict(PROBE)),
        ("a probe wrong --confirm that is another run app (M5)", ["site", "remove", "ls1220-wv", "--edge", "wasmer", "--state",
                                                                 DD + "ls1220-wb", "--keep-data", "--confirm", "own/ls1220-wb"], dict(PROBE)),
        ("a probe remove with --delete-data", ["wasmer", "remove", WV, "--delete-data", "--confirm", "own/ls1220-wrong-confirm"], dict(PROBE)),
        ("a probe remove with --delete-data and no --confirm", ["wasmer", "remove", WV, "--delete-data"], dict(PROBE)),
        ("a probe remove with --discard-database", ["wasmer", "remove", WV, "--discard-database", "--confirm",
                                                     "own/ls1220-wrong-confirm"], dict(PROBE)),
        ("a probe remove with --discard-uploads", ["wasmer", "remove", WV, "--keep-data", "--discard-uploads", "--confirm",
                                                    "own/ls1220-wrong-confirm"], dict(PROBE)),
        ("a probe remove with --yes", ["wasmer", "remove", WV, "--keep-data", "--yes", "--confirm", "own/ls1220-wrong-confirm"], dict(PROBE)),
        ("a probe remove with a symlinked run directory (M5b)", ["wasmer", "remove", LK + "ls1220-wv", "--keep-data", "--confirm",
                                                                "own/ls1220-wrong-confirm"], dict(PROBE)),
        ("a probe with expect_exit 2.0", ["wasmer", "remove", WV], {"refusal_probe": True, "expect_exit": 2.0}),
        ("a probe with expect_exit true", ["wasmer", "remove", WV], {"refusal_probe": True, "expect_exit": True}),
        ("update with another site's run directory (#3614)", ["site", "update", "ls1220-wv", CAND, "--edge", "wasmer", "--state",
                                                             DD + "ls1220-wb"], {}),
        ("rollback with a symlinked run directory (#3614)", ["wasmer", "rollback", LK + "ls1220-wv"], {}),
        ("a remove with another site's run directory (#3614)", ["site", "remove", "ls1220-wv", "--edge", "wasmer", "--state",
                                                               DD + "ls1220-wb", "--keep-data", "--confirm", "own/ls1220-wv"], {}),
        ("--from-origin 127.0.0.1", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://127.0.0.1/x"], {}),
        ("--from-origin [::1]", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://[::1]/x"], {}),
        ("--from-origin localhost", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://localhost/x"], {}),
        ("--from-origin a .localhost name", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://a.localhost/x"], {}),
        ("--from-origin 169.254.169.254", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://169.254.169.254/x"], {}),
        ("--from-origin a decimal address", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://2130706433/x"], {}),
        ("--from-origin a hex address", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://0x7f.0.0.1/x"], {}),
        ("a probe with expect_exit 0 and no --confirm", ["wasmer", "remove", WV, "--keep-data"], {"refusal_probe": True}),
        ("a probe --confirm of another owner", ["wasmer", "remove", WV, "--keep-data", "--confirm", "other/ls1220-x"], dict(PROBE)),
        ("a probe --confirm of an app that is not ls1220-", ["wasmer", "remove", WV, "--keep-data", "--confirm", "own/ggc"], dict(PROBE)),
        ("a probe --confirm that is a variable", ["wasmer", "remove", WV, "--keep-data", "--confirm", "own/ls1220-${X}"], dict(PROBE)),
        ("a candidate outside the scratch_root", ["wasmer", "update", WV, "/etc"], {}),
        ("a site update candidate outside the scratch_root", ["site", "update", "ls1220-wv", "/etc"] + S3, {}),
        ("a restore bundle outside the scratch_root", ["site", "restore", "ls1220-wv", "--from", "/etc/hosts"] + S3, {}),
        ("--uploads-dir outside the scratch_root", ["wasmer", "backup", WV, "--out", SCR + "/o.zip", "--uploads-dir", "/etc"], {}),
        ("--uploads-out outside the scratch_root", ["wasmer", "restore", WV, BUNDLE, "--uploads-out", "/etc"], {}),
        ("--from-origin over http", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "http://example.invalid/x"], {}),
        ("--from-origin with credentials", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://u:p@example.invalid/x"], {}),
        ("--from-origin with a query", ["wasmer", "restore", WV, BUNDLE, "--from-origin", "https://example.invalid/x?a=b"], {})):
    ok("wasmer: %s is refused" % why, refused_file([w3("v-bad", av, **kw)], {"--db sqlite with no probe": "refusal_probe",
       "--db sqlite with a probe that expects exit 0": "refusal_probe", "--create wasmer on bunny": "needs the wasmer edge"}.get(why) or (
           "run directory" if "run directory" in why else "refusal probe remove takes" if why.startswith("a probe remove with --") else
           "is not its owner/site" if "N2 grammar" in why or "another run app" in why else "needs --confirm" if why.startswith(
               "a probe with expect_exit") else "DNS name" if why.startswith("--from-origin") and any(
               w in why for w in ("127", "::1", "localhost", ".localhost", "169", "decimal", "hex")) else None)))
SQ_ADD = lambda: w3("q-add", S3_ADD("ls1220-wq", DD + "ls1220-wq", ["--db", "sqlite"]), "ls1220-wq", env_pass=["STUB_LOG", "STUB_RC2"], **PROBE)
ok("after a probe add that exits 2 the site is not added: a remove is refused at the spawn (S2)", refused_row([SQ_ADD(), w3(
    "q-rm", ["site", "remove", "ls1220-wq", "--edge", "wasmer", "--state", DD + "ls1220-wq", "--delete-data", "--confirm",
             "own/ls1220-wq"], "ls1220-wq")], "q-rm"))
ok("after a probe add that exits 2 an update is refused at the spawn (S2u)", refused_row([SQ_ADD(), w3(
    "q-up", ["wasmer", "update", DD + "ls1220-wq", CAND], "ls1220-wq")], "q-up"))
reset_log()
rc, r, _, _ = drive([w3("q0-add", S3_ADD("ls1220-wq", DD + "ls1220-wq", ["--db", "sqlite"]), "ls1220-wq", **PROBE), w3(
    "q0-rm", ["site", "remove", "ls1220-wq", "--edge", "wasmer", "--state", DD + "ls1220-wq", "--delete-data", "--confirm",
              "own/ls1220-wq"], "ls1220-wq")])
ok("a probe add that exits 0 (something may exist) still allows the cleanup remove", r["q0-rm"]["status"] == "pass" and r["q0-add"]["exit"] == 0)
ok("a probe add that exits 2 is sent and its row is green", drive([SQ_ADD()])[1]["q-add"]["status"] == "pass")
ok("a Wasmer delete-class case must use the run directory its add used (#3614)", refused_row([w3(
    "r-add", ["wasmer", "add", DD + "x1/ls1220-wr", "--owner", "own", "--name", "ls1220-wr", "--admin-email", "a@example.invalid",
              "--managed-mysql"], "ls1220-wr"), w3("r-rb", ["wasmer", "rollback", DD + "x2/ls1220-wr"], "ls1220-wr")], "r-rb"))
ok("the same delete-class case on the run directory of its add runs", drive([w3(
    "r-add", ["wasmer", "add", DD + "x1/ls1220-wr", "--owner", "own", "--name", "ls1220-wr", "--admin-email", "a@example.invalid",
              "--managed-mysql"], "ls1220-wr"), w3("r-rb", ["wasmer", "rollback", DD + "x1/ls1220-wr"], "ls1220-wr")])[1]["r-rb"]["status"] == "pass")
ok("a wasmer update of a site this run did not add is refused at the spawn", refused_row(
    [w3("v-na", ["wasmer", "update", DD + "ls1220-wz", CAND], "ls1220-wz")], "v-na"))
ok("a wasmer remove with its owner/app and --keep-data still needs --confirm with no probe", refused_file(
    [w3("v-nc", ["site", "remove", "ls1220-wv", "--keep-data"] + S3)]))


from unittest.mock import patch
real_popen = subprocess.Popen
owned = []
def interrupt_popen(*args, **kwargs):
    child = real_popen(*args, **kwargs)
    owned.append(child)
    communicate = child.communicate
    def interrupt_once(*a, **kw):
        child.communicate = communicate
        raise KeyboardInterrupt()
    child.communicate = interrupt_once
    return child
try:
    with patch.object(cm.subprocess, "Popen", interrupt_popen):
        cm.run_child([sys.executable, "-c", "import time; time.sleep(30)"], {}, SCR, 5)
    interrupted = False
except KeyboardInterrupt:
    interrupted = True
ok("cancellation reaps the owned child", interrupted and owned and owned[0].poll() is not None)

def unreaped_timeout_control():
    from unittest.mock import Mock
    child = Mock(pid=12345)
    child.communicate.side_effect = subprocess.TimeoutExpired("owned fixture", 1)
    child.wait.side_effect = subprocess.TimeoutExpired("owned fixture", 1)
    child.poll.return_value = None
    with patch.object(cm.os, "killpg", side_effect=ProcessLookupError):
        try:
            _, _, stopped = cm.stop_child_group(child, grace=0)
            return not stopped
        except subprocess.TimeoutExpired:
            return False

ok("an unreaped owned child reports cleanup failure", unreaped_timeout_control())

print("owned timeout process group")
ready = os.path.join(tmp, "timeout-ready")
late = os.path.join(tmp, "timeout-late")
grandchild = ("import os,signal,time,pathlib; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
              "pathlib.Path(%r).write_text(str(os.getpid())); time.sleep(1.4); pathlib.Path(%r).write_text('late')") % (ready, late)
parent = ("import subprocess,sys,time,os; "
          "subprocess.Popen([sys.executable, '-c', %r], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); "
          "print('partial out', flush=True); print('partial err', file=sys.stderr, flush=True); "
          "time.sleep(10)") % grandchild
rc, so, se, _, error = cm.run_child([sys.executable, "-c", parent], {}, SCR, 0.6)
sleep(1)
ok("timeout stops the owned grandchild before it can write", os.path.exists(ready) and not os.path.exists(late))
ok("timeout preserves partial output and the timeout result", rc is None and error == "timeout" and
   "partial out" in so and "partial err" in se)
pid = open(ready).read() if os.path.exists(ready) else ""
state = subprocess.run(["ps", "-o", "stat=", "-p", pid], capture_output=True, text=True).stdout.strip() if pid else "missing"
ok("the owned grandchild is gone or no longer runnable", bool(pid) and (not state or state.startswith("Z")))
_, timed, _, _ = drive([case("timeout-row", "slow", timeout_s=1)])
ok("timeout row records the stopped process group", timed["timeout-row"]["envelope_reason"] == "timeout"
   and timed["timeout-row"].get("timeout_tree_stopped") is True)
print("#3483 scrub and scan")
url = "mysql://user:p%40ss@example.invalid/db"
sc = cm.Scrubber()
sc.add_value(url)
ok("URL components and escaped forms are scrubbed", all(
    "p%40ss" not in sc("p%40ss") and "[REDACTED]" in sc(v)
    for v in (url, "p@ss", "example.invalid", "p%40ss", "mysql%3A%2F%2Fuser%3Ap%2540ss%40example.invalid%2Fdb",
              url.replace("/", "\\/"))))
reset_log()
rc, rows, out, _ = drive([case("short-cap", "cap-short", capture={"CAP": {"path": "result.value", "secret": True}})])
ok("a short secret capture fails without logging its value", rows["short-cap"]["status"] == "fail" and
   "CAP" in (rows["short-cap"]["error_message"] or "") and "Q7" not in open(out + ".logs/short-cap.out").read())
config_file = mkenv("config.env", "EDGE=bunny\nUNKNOWN=Q7\n")
cs = cm.Scrubber()
cm.preload_needles([{"env_files": [{"path": config_file, "config": True}]}], cs)
ok("explicit safe config is visible and unknown values stay secret", cs("bunny Q7") == "bunny [REDACTED]")
cs = cm.Scrubber()
cm.preload_needles([{"env_files": [config_file]}], cs)
ok("credential files do not inherit the config exemption", cs("bunny") == "[REDACTED]")
rc, rows, out, _ = drive([case("missing-cap", "cap", capture={"CAP": {"path": "result.missing", "secret": True}})])
ok("an unresolved secret capture suppresses both logs", rows["missing-cap"]["status"] == "fail" and
   open(out + ".logs/missing-cap.out").read() == "[REDACTED]" and
   open(out + ".logs/missing-cap.err").read() == "[REDACTED]")
reset_log()
rc, rows, out, _ = drive([case("public-cap", "cap", capture={"CAP": "result.info.site"}),
                         case("use-cap", "ok", argv=["pagefeather", "site", "status", "${CAP}"])])
ok("public captures remain visible", "ls1220-cap1" in rows["use-cap"]["command"])
scan_cases = mkenv("scan-cases.json", json.dumps({"cases": [{"env_files": [cred]}]}))
scan_data = mkenv("scan-data.txt", SECRET)
buf = io.StringIO()
with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
    scan_rc = cm.main(["scan", "--in", scan_data, "--cases", scan_cases])
ok("scan reads cases env files without printing values", scan_rc == 1 and SECRET not in buf.getvalue())
empty_needle = mkenv("empty-needle", "# empty\n")
with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
    empty_rc = cm.main(["scan", "--in", scan_data, "--needles-from", cred, empty_needle])
ok("each needles file must yield a needle", empty_rc == 2)

print("env and logs")
os.environ["LEAK_PARENT"] = "parent-secret-zzz"
reset_log()
rc, r, out, _ = drive([case("e-1", "ok")])
ok("row has the fields", all(k in r["e-1"] for k in (
    "id", "edge", "plan", "family", "verb", "command", "expect_exit", "exit", "exit_ok", "envelope_ok", "envelope_reason",
    "error_kind", "error_message", "readback", "readback_note", "vantage", "version", "started_utc", "duration_s", "status", "kind")))
ok("vantage and version are recorded", r["e-1"]["vantage"] == "test-vantage" and r["e-1"]["version"] == "0.8.0")
ok("out and err logs exist", os.path.exists(out + ".logs/e-1.out") and os.path.exists(out + ".logs/e-1.err"))
rc, r2, _, _ = drive([case("e-2", "noleak", json=False)])
ok("the parent env is not passed to the child", r2["e-2"]["exit"] == 0)
rc, r2, _, _ = drive([case("e-3", "noleak", json=False, env_pass=["STUB_LOG", "LEAK_PARENT"])])
ok("env_pass copies a named parent variable", r2["e-3"]["exit"] == 3 and r2["e-3"]["status"] == "fail")

wasmer_prepare_tests = runpy.run_path(os.path.join(HERE, "wasmer_prepare_test.py"))["run_tests"]
ok("Wasmer prepare-only controls", wasmer_prepare_tests())
wasmer_identity_tests = runpy.run_path(os.path.join(HERE, "wasmer_run_identity_test.py"))["run_tests"]
ok("Wasmer run identity controls", wasmer_identity_tests())

scratch.cleanup()
ok("matrix scratch directory removed", not os.path.lexists(tmp))

print("%s" % ("FAILED %d" % fails if fails else "all ok"))
sys.exit(1 if fails else 0)
