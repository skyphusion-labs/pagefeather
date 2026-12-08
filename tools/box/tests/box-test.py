#!/usr/bin/env python3
"""Tests of tools/box (#1327): the throwaway Vultr box for heavy jobs, its one-shot creds handoff and its teardown.
No Vultr, no Cloudflare: a fake S3 (deploy/wfp/tests/fake-s3.py) and a fake Vultr API in this file.
  python3 -I tools/box/tests/box-test.py
Cases:
  presign: SigV4 query presigning reproduces botocore's signatures (virtual-host and path style, fixed key and time);
  userdata: a creds value, or its base64, in the user-data is REFUSED; the creds reach the box only by the presigned GET;
  handoff: release puts the creds, waits for the box's read marker, deletes them, and reads back 404. A HEAD that still
           finds the object (the delete was lost) FAILS the release (the guard can fail);
  destroy: deletes the instance, then the firewall, and reads both back gone; a firewall still listed FAILS;
  create: asks for no IPv6 address and reads back v6_main_ip; a box that has one FAILS and is destroyed.
"""
import base64, faulthandler, http.server, json, os, shutil, signal, subprocess, sys, tempfile, threading, time, urllib.parse
# Whole-run watchdog (psa1206, #1807): if ANY step of this test hangs, dump every thread's stack and exit non-zero, so a hang reads as a red
# check with a stack in the log, never a stuck CI job. The budget is far above a healthy run (the mutation phase runs about 40 copies).
faulthandler.dump_traceback_later(int(os.environ.get("BOX_TEST_WATCHDOG_S", "5400")), exit=True)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
fails = 0
LAST = ["(start)", time.time()]
def _heartbeat():  # a line every 5 minutes with the last check and the time since it: a stuck step shows WHERE in the CI log
    while True:
        time.sleep(300); print("HEARTBEAT last check: %s (%d s ago)" % (LAST[0], time.time() - LAST[1]), flush=True)
threading.Thread(target=_heartbeat, daemon=True).start()
def check(name, got, want):
    global fails
    LAST[0], LAST[1] = name, time.time()
    if got == want: print("PASS " + name)
    else:
        print("FAIL %s: got [%s], want [%s]" % (name, got, want)); fails += 1
        if os.environ.get("BOX_NO_MUTANTS"):  # a mutant copy (#1847): RED at the first failing check, the rest of the suite is not run
            sys.stdout.flush()
            for _d in TEMPS: shutil.rmtree(_d, ignore_errors=True)  # os._exit skips the cleanup at the end of the file
            if os.getsid(0) == os.getpid(): os.killpg(os.getpid(), signal.SIGKILL)  # run_bounded gave this run its own session: end its stub servers too, or they hold the output pipe until the limit (900 s)
            os._exit(1)

import presign, box  # noqa: E402
TEMPS = []  # every temp dir this test makes; none may outlive it (a creds fixture was left in TMPDIR, 2026-11-23)

# 1. presign: the expected signatures come from botocore 1.44.9, a separate SigV4 implementation, not from this code:
# generate_presigned_url("get_object", ...) with the same key id, secret and the signing time pinned to 2013-05-24T00:00:00Z.
# (AWS's own published example uses an AKIA-shaped key id, which this repo's CI secret scan rightly refuses in the tree.)
KID, SEC, NOW = "EXAMPLEKEYID0000", "example-secret-for-box-test", 1369353600
u = presign.presign("GET", "https://examplebucket.s3.amazonaws.com", None, "test.txt", KID, SEC, 86400, region="us-east-1", now=NOW)
q = urllib.parse.parse_qs(urllib.parse.urlsplit(u).query)
check("presign: virtual-host GET matches botocore", q.get("X-Amz-Signature", [""])[0], "ad1103de9f1f66f2e654bf39cf8beae0ab57814052f247e2cccc5ad15ae8c4c3")
check("presign: the credential scope", q.get("X-Amz-Credential", [""])[0], KID + "/20130524/us-east-1/s3/aws4_request")
check("presign: the secret key is never in the url", SEC in u, False)
u2 = presign.presign("GET", "https://acct.r2.cloudflarestorage.com", "bkt", "run/a b.txt", KID, SEC, 600, now=NOW)
check("presign: path style (R2), the key quoted", urllib.parse.urlsplit(u2).path, "/bkt/run/a%20b.txt")
check("presign: path-style GET with a space in the key matches botocore", urllib.parse.parse_qs(urllib.parse.urlsplit(u2).query).get("X-Amz-Signature", [""])[0],
      "77df09a1e6be24169aac5a95e53c8f6c71e647b177fc81f41158a744cd9e959e")

# 2. userdata: the creds never ride in the user-data.
creds = {"FIXTURE_A": "fixture-alpha-zq7", "FIXTURE_B": "fixture-bravo-zq7"}  # stand-in values: what matters is that they reach no user-data
ok_ud = box.build_userdata("echo hello\n", puts={"done": "https://r2/put?sig"}, get="https://r2/get?sig", secrets=creds.values())
check("userdata: a clean user-data builds", "creds.env" in ok_ud and "fixture-alpha" not in ok_ud, True)
for label, script in (("the plain value", "echo fixture-alpha-zq7\n"),
                      ("the base64 of a value", "echo %s\n" % base64.b64encode(b"fixture-bravo-zq7").decode())):
    try:
        box.build_userdata(script, puts={}, get="https://r2/get?sig", secrets=creds.values()); got = "built"
    except box.SecretInUserData as e:
        got = "refused" if "fixture-" not in str(e) else "refused-but-leaked-in-message"
    check("userdata: %s in the job script is refused (and the message does not echo it)" % label, got, "refused")

# 3. handoff against the fake S3.
T = tempfile.mkdtemp(); TEMPS.append(T); pf = os.path.join(T, "port")
fs = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "..", "..", "..", "deploy", "wfp", "tests", "fake-s3.py"), pf])
try:
    for _ in range(50):
        if os.path.exists(pf) and open(pf).read().strip(): break
        time.sleep(0.1)
    ep = "http://127.0.0.1:%s" % open(pf).read().strip()
    st = box.S3(ep, "bkt", "kid", "sec")
    def box_reads(run_id, delay=0.3):  # the box: GET the creds by the presigned url, then PUT its read marker
        def run():
            time.sleep(delay)
            import urllib.request
            urllib.request.urlopen(st.presign("GET", run_id + "/creds.env", 60)).read()
            urllib.request.urlopen(urllib.request.Request(st.presign("PUT", run_id + "/creds-read", 60), data=b"t", method="PUT"))
        threading.Thread(target=run, daemon=True).start()
    box_reads("r1")
    r = box.release(st, "r1", b"FIXTURE_A=fixture-alpha-zq7\n", wait_s=10, poll_s=0.1)
    check("handoff: release saw the read marker", r["read"], True)
    check("handoff: the creds object is gone (HEAD 404)", r["head_after"], 404)
    check("handoff: release reports ok", r["ok"], True)
    # The guard can fail: a delete that does not take (the object stays) must fail the release.
    box_reads("r1b")
    r2 = box.release(st, "r1b", b"FIXTURE_A=x\n", wait_s=10, poll_s=0.1, _skip_delete_for_test=True)
    check("handoff: the creds object LEFT IN PLACE fails the release", (r2["ok"], r2["head_after"]), (False, 200))
    time.sleep(0.6); st.delete("r1b/creds.env")  # after the box thread has read
    # No read marker in time: the creds are still deleted (never left waiting), and the release reports not read.
    r3 = box.release(st, "r2", b"FIXTURE_A=y\n", wait_s=0.5, poll_s=0.1)
    check("handoff: no read marker: deleted anyway, reported unread", (r3["read"], r3["head_after"], r3["ok"]), (False, 404, False))
    # 3b. a run name is never used twice (TM-BL1203 MUST 15, #1668): create reads the run's markers first and refuses on any.
    import io, contextlib
    BD = tempfile.mkdtemp(); TEMPS.append(BD)
    jobf = os.path.join(BD, "job.sh"); open(jobf, "w").write("#!/bin/bash\necho hi\n")
    envs = {"BOX_R2_ENDPOINT": ep, "BOX_R2_BUCKET": "bkt", "BOX_R2_KEY_ID": "kid", "BOX_R2_SECRET": "sec", "VULTR_API_KEY": "vk-zq7-fixture",  # gitleaks:allow (a planted fake)
            "BOX_STATE_DIR": os.path.join(BD, "state")}
    os.environ.update(envs)
    made = []
    real_create = box.create
    box.create = lambda api, label, ud, region, plan, **k: (made.append(label) or {"instance": "i", "firewall": "f"})
    def create_run(run):
        os.environ["BOX_STATE_DIR"] = os.path.join(BD, "state-" + run)  # one state dir per run: a shared one makes main refuse the second create on ids.json (M4), which is not what these cases test
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            rc = box.main(["box.py", "create", run, jobf])
        return rc, err.getvalue()
    rc, _ = create_run("bl1203fresh")
    check("run name: a fresh name creates (positive control: the check lets a clean name through)", (rc, made), (0, ["pfbox-bl1203fresh"]))
    box.PREFIX = "box/"; st.put("box/bl1203used/done", b"t")
    made.clear(); rc, msg = create_run("bl1203used")
    check("run name: a name with a `done` marker in R2 is REFUSED (exit 3), nothing created", (rc, made, "was used before" in msg), (3, [], True))
    real_rm = box.run_markers
    box.run_markers = lambda *a, **k: []
    made.clear(); rc, _ = create_run("bl1203used")
    box.run_markers = real_rm
    check("run name: MUTANT without the marker read creates on a used name (the test can go red)", (rc, made), (0, ["pfbox-bl1203used"]))
    os.environ["BOX_RUN_MUST_CONTAIN"] = "bl1203"
    made.clear(); rc, msg = create_run("pc1202x")
    check("run name: BOX_RUN_MUST_CONTAIN=bl1203 refuses pc1202x (exit 2), nothing created", (rc, made), (2, []))
    rc, _ = create_run("bl1203ok")
    check("run name: and lets bl1203ok through", (rc, made), (0, ["pfbox-bl1203ok"]))
    del os.environ["BOX_RUN_MUST_CONTAIN"]
    box.create = real_create
    # 3c. RV-1685 m7: a marker that cannot be READ (403, 500, no answer) counts as present; only a 404 is free. The mutant is box.py
    # itself with that one edit, loaded from its source (a mutant that did not load proves nothing: the edit must apply once).
    class HeadSt:
        def __init__(self, code): self.code = code
        def head(self, k): return self.code
    for code in (403, 500, 0, 200):
        check("run name: a marker that answers %d counts as present (fail closed): all %d markers listed" % (code, len(box.MARKERS)),
              len(box.run_markers(HeadSt(code), "box/x")), len(box.MARKERS))
    check("run name: positive control: every marker 404 gives an unused name", box.run_markers(HeadSt(404), "box/x"), [])
    src = open(os.path.join(HERE, "..", "box.py")).read()
    edit = 'st.head("%s/%s" % (key, m)) != 404]'
    check("run name: the mutant edit applies exactly once", src.count(edit), 1)
    mod = {"__name__": "box_mutant", "__file__": os.path.join(HERE, "..", "box.py")}
    exec(compile(src.replace(edit, 'st.head("%s/%s" % (key, m)) == 200]'), "box_mutant.py", "exec"), mod)
    check("run name: MUTANT an unreadable marker (403) counts as free: the used-name check no longer fails closed (the test can go red)",
          len(mod["run_markers"](HeadSt(403), "box/x")), 0)
finally:
    fs.terminate(); fs.wait()

# 4. destroy against a fake Vultr.
state = {"instances": {"i1": "pfbox-x"}, "firewalls": {"f1"}, "keep_fw": False}
class V(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def j(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    def do_DELETE(self):
        p = self.path.split("?")[0]
        if p.startswith("/v2/instances/"): state["instances"].pop(p.rsplit("/", 1)[1], None); self.send_response(204); self.end_headers()
        elif p.startswith("/v2/firewalls/"):
            if not state["keep_fw"]: state["firewalls"].discard(p.rsplit("/", 1)[1])
            self.send_response(204); self.end_headers()
    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/v2/instances": self.j(200, {"instances": [{"id": k, "label": v} for k, v in state["instances"].items()]})
        elif p == "/v2/firewalls": self.j(200, {"firewall_groups": [{"id": f} for f in state["firewalls"]]})
        else: self.j(404, {})
srv = http.server.HTTPServer(("127.0.0.1", 0), V); threading.Thread(target=srv.serve_forever, daemon=True).start()
api = box.Vultr("k", base="http://127.0.0.1:%d/v2" % srv.server_port)
d = box.destroy(api, "i1", "f1", settle_s=0)
check("destroy: instance and firewall read back gone", (d["instance_left"], d["firewall_left"], d["ok"]), (False, False, True))
state["instances"]["i2"] = "pfbox-y"; state["firewalls"].add("f2"); state["keep_fw"] = True
d2 = box.destroy(api, "i2", "f2", settle_s=0)
check("destroy: a firewall still listed FAILS", (d2["firewall_left"], d2["ok"]), (True, False))
srv.shutdown()

# 5. create: no inbound must hold on IPv6 too. It asks for no v6 address and reads back v6_main_ip; a box that has one is
# destroyed (instance and firewall) and create fails.
cs = {"v6": "", "posted": None, "instances": {}, "firewalls": set()}
class CV(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def j(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    def body(self):
        n = int(self.headers.get("content-length") or 0); return json.loads(self.rfile.read(n) or b"{}")
    def do_POST(self):
        p = self.path.split("?")[0]; b = self.body()
        if p == "/v2/firewalls": cs["firewalls"].add("fw9"); self.j(201, {"firewall_group": {"id": "fw9"}})
        elif p.endswith("/rules"): self.j(201, {})
        elif p == "/v2/instances": cs["posted"] = b; cs["instances"]["i9"] = b["label"]; self.j(202, {"instance": {"id": "i9"}})
    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/v2/plans": self.j(200, {"plans": [{"id": "vhf-3c-8gb", "locations": ["lax"], "hourly_cost": 0.066}]})
        elif p.endswith("/rules"): self.j(200, {"firewall_rules": [{"id": 1}]})
        elif p == "/v2/instances/i9": self.j(200, {"instance": {"id": "i9", "v6_main_ip": cs["v6"]}} if "i9" in cs["instances"] else {})
        elif p == "/v2/instances": self.j(200, {"instances": [{"id": k} for k in cs["instances"]]})
        elif p == "/v2/firewalls": self.j(200, {"firewall_groups": [{"id": f} for f in cs["firewalls"]]})
        else: self.j(404, {})
    def do_DELETE(self):
        p = self.path.split("?")[0]
        if p.startswith("/v2/instances/"): cs["instances"].pop(p.rsplit("/", 1)[1], None)
        if p.startswith("/v2/firewalls/"): cs["firewalls"].discard(p.rsplit("/", 1)[1])
        self.send_response(204); self.end_headers()
cv = http.server.HTTPServer(("127.0.0.1", 0), CV); threading.Thread(target=cv.serve_forever, daemon=True).start()
capi = box.Vultr("k", base="http://127.0.0.1:%d/v2" % cv.server_port)
r = box.create(capi, "pfbox-t", "#!/bin/bash\n", "lax", "vhf-3c-8gb", v6_wait_s=1, v6_poll_s=0)
check("create: the box is asked for no IPv6 address", cs["posted"].get("enable_ipv6"), False)
check("create: no v6_main_ip read back: the box is kept", (r["instance"], r["v6_main_ip"]), ("i9", ""))
cs.update(v6="2001:db8::1", instances={}, firewalls=set())
try:
    box.create(capi, "pfbox-t", "#!/bin/bash\n", "lax", "vhf-3c-8gb", v6_wait_s=1, v6_poll_s=0); got = "kept"
except SystemExit as e:
    got = "refused" if "IPv6" in str(e) else "refused: " + str(e)
check("create: a box with a v6_main_ip FAILS", got, "refused")
check("create: and that box and its firewall are destroyed", (sorted(cs["instances"]), sorted(cs["firewalls"])), ([], []))
cv.shutdown()
# 6. BOX_PUBLIC_KEYS (#1405): every creds value is checked unless its key is named as a public identifier. No name
# pattern decides it, so a secret under an unexpected name (DATABASE_URL with a password in it) is still checked.
_cfd = tempfile.mkdtemp(); TEMPS.append(_cfd); cf = os.path.join(_cfd, "creds.env")
open(cf, "w").write("export CLOUDFLARE_API_TOKEN=tok-zq7-fixture-alpha\nMYSQL_USER=pf1327e\nMYSQL_DATABASE='pf1327e_wp'\n"
                    "DATABASE_URL=mysql://u:pw-zq7-fixture@h/db\n")
vals, absent = box.creds_values(cf, public="MYSQL_USER MYSQL_DATABASE ACCOUNT_ID")
check("public keys: a listed key's value is exempt", ("pf1327e" in vals, "pf1327e_wp" in vals), (False, False))
check("public keys: an unlisted key is still checked, an odd name included", ("tok-zq7-fixture-alpha" in vals, "mysql://u:pw-zq7-fixture@h/db" in vals), (True, True))
check("public keys: a listed key absent from the file is reported", absent, ["ACCOUNT_ID"])
vals0, _ = box.creds_values(cf, public="")
check("public keys: unset or empty keeps every value checked", sorted(vals0), sorted(["tok-zq7-fixture-alpha", "pf1327e", "pf1327e_wp", "mysql://u:pw-zq7-fixture@h/db"]))
job_names_site = "SITE=pf1327e\necho $SITE\n"
try:
    box.build_userdata(job_names_site, puts={}, get="https://r2/get?sig", secrets=vals); got = "built"
except box.SecretInUserData:
    got = "refused"
check("public keys: a job that names the site (= MYSQL_USER) builds once MYSQL_USER is listed", got, "built")
try:
    box.build_userdata("echo " + "mysql://u:pw-zq7-fixture@h/db" + "\n", puts={}, get=None, secrets=vals); got = "built"
except box.SecretInUserData:
    got = "refused"
check("public keys: a DATABASE_URL in the job is still refused", got, "refused")

# 7. HOME (#1405): cloud-init runs user-data with no HOME; a set -u job that reads it must not stop.
ud = box.build_userdata("echo $HOME\n", puts={}, get=None, secrets=[])
lines = ud.split("\n")
hi = next((i for i, l in enumerate(lines) if l.strip() == "export HOME=/root"), None)
ji = next((i for i, l in enumerate(lines) if "base64 -d > /root/job.sh" in l), None)
check("HOME: the user-data exports HOME=/root before the job", hi is not None and ji is not None and hi < ji, True)
envrun = subprocess.run(["env", "-i", "PATH=/usr/bin:/bin", "bash", "-c", "set -u; " + lines[hi] + "; echo \"[$HOME]\""], capture_output=True, text=True)
check("HOME: under env -i and set -u, that line gives a HOME", envrun.stdout.strip(), "[/root]")
# 8. --creds-late, BEHAVIOUR (pc1202; ernst RV-CREDS-LATE M1, M2, M5, B1, B2, M3, M4, M6). The generated user-data is RUN under bash 4+
# with stub curl, runuser, useradd, iptables, pkill, pgrep and timeout; /root, /home/pfjob and /var/lib/cloud are moved under a temp dir.
# Limit, stated: a stub proves the shell logic, not cloud-init, the metadata service, a real useradd/iptables, or R2.
import functools, shutil
def find_bash():
    for c in ("/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash", shutil.which("bash") or ""):
        if c and os.path.exists(c):
            v = subprocess.run([c, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout.strip()
            if v.isdigit() and int(v) >= 4: return c
    return None
BASH = find_bash()
check("late: a bash 4+ is available to run the user-data (else every late check below is unreadable)", BASH is not None, True)
STUBS = tempfile.mkdtemp(); TEMPS.append(STUBS)
def stub(name, body):
    p = os.path.join(STUBS, name); open(p, "w").write("#!/bin/bash\n" + body); os.chmod(p, 0o755)
stub("curl", '''args=("$@"); url="${args[$#-1]}"; mode=GET; outf=""; up=""; cfg=""
echo "ARGV $*" >> "$STUB_LOG"
for ((i=0;i<$#;i++)); do case "${args[i]}" in -T) mode=PUT; up="${args[i+1]}";; -o) outf="${args[i+1]}";; -K) cfg="${args[i+1]}";; esac; done
if [ -n "$cfg" ]; then echo "CFGMODE $(ls -l "$cfg" | cut -c1-10)" >> "$STUB_LOG"; url=$(sed -n 's/^url = "\\(.*\\)"$/\\1/p' "$cfg"); fi
case "$url" in
  *169.254.169.254*) echo "meta-probe" >> "$STUB_LOG"
    if [ -n "${AS_PFJOB:-}" ]; then [ "${STUB_META:-closed}" = open ] && exit 0; exit 7; fi
    [ "${STUB_ROOT_META:-up}" = down ] && exit 7; exit 0;;
  *put/*) n="${url##*put/}"; echo "PUT $n" >> "$STUB_LOG"; exit 0;;
  *get/creds*) echo "GET creds -> $(basename "$outf")" >> "$STUB_LOG"; [ "${STUB_CREDS:-present}" = missing ] && exit 22; echo "K=v" > "$outf"; exit 0;;
esac
exit 22
''')
stub("useradd", 'echo "useradd" >> "$STUB_LOG"; mkdir -p "$STUB_HOME"')
stub("iptables", 'echo "iptables $*" >> "$STUB_LOG"')
stub("runuser", 'shift 2; [ "$1" = -- ] && shift; case "$*" in *build.sh*) echo "runuser build" >> "$STUB_LOG";; esac; case "$*" in "cat "*) { [ "${STUB_READ:-deny}" = ud ] && case "$*" in *user-data*) true;; *) false;; esac; } || { [ "${STUB_READ:-deny}" = root ] && case "$*" in *job.sh*) true;; *) false;; esac; } || exit 1;; esac; case "$1" in grep) [ "${STUB_SWEEP:-clean}" = hit ] && echo /var/lib/cloud/leaked-copy; exit ${STUB_SWEEP_RC:-1};; esac; AS_PFJOB=1 exec "$@"')
stub("pkill", '''echo "pkill $*" >> "$STUB_LOG"
case "${STUB_RESPAWN:-}" in cron) : > "$STUB_R/spool/crontabs/pfjob";; linger) : > "$STUB_R/linger/pfjob";; at|unit|proc|procU) : > "$STUB_R/.resp-$STUB_RESPAWN";; esac''')
stub("pgrep", '''[ -f "$STUB_R/.resp-proc" ] && [ "$1" = -u ] && exit 0; [ -f "$STUB_R/.resp-procU" ] && [ "$1" = -U ] && exit 0; exit 1''')
for _n in ("usermod", "passwd", "crontab", "atrm"): stub(_n, 'echo "%s $*" >> "$STUB_LOG"' % _n)
stub("atq", '[ -f "$STUB_R/.resp-at" ] && printf "7\\tThu Dec  3 10:00:00 2026 a pfjob\\n"; exit 0')
stub("loginctl", '''echo "loginctl $*" >> "$STUB_LOG"
case "$1" in list-users) [ -f "$STUB_R/.resp-unit" ] && echo "1001 pfjob"; exit 0;; disable-linger) rm -f "$STUB_R/linger/pfjob";; esac; exit 0''')
stub("timeout", '''[ "$1" = -k ] && shift 2; n=$1; shift
"$@" & p=$!; ( sleep "$n"; kill -9 $p 2>/dev/null; echo killed > "$STUB_HOME/.timeout" ) & w=$!
wait $p; rc=$?; kill $w 2>/dev/null; [ -f "$STUB_HOME/.timeout" ] && { rm -f "$STUB_HOME/.timeout"; exit 124; }; exit $rc''')
SEQ = ("sleep 0.05", "sleep 0.05")
def run_bounded(argv, env=None, limit=20, text=True):
    """Run argv in its OWN session and process group; return (rc, stdout, stderr). rc is "timeout" when it ran past `limit`.
    On a timeout, and after any run, the whole group is killed: a child the script left behind (an orphan holding the output pipes)
    can no longer keep this test, or the CI job, waiting. The reads after the kill are bounded too."""
    p = subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=text, start_new_session=True)
    out = err = ""
    try:
        out, err = p.communicate(timeout=limit); rc = p.returncode
    except subprocess.TimeoutExpired:
        rc = "timeout"
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    if rc == "timeout":
        try:
            out, err = p.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            p.stdout.close(); p.stderr.close()
        try: p.wait(timeout=10)
        except subprocess.TimeoutExpired: pass
    return rc, out, err
def run_ud(ud, env=None, limit=20, udtext="user-data stand-in X-Amz-Signature=stub\n"):
    """Run user-data on stubs. Returns (log lines, rc, root dir). Everything the box wrote is under the temp root."""
    R = tempfile.mkdtemp(); TEMPS.append(R)
    import re as _re
    MAP_ = {"/root": "/root", "/home/pfjob": "/home", "/var/lib/cloud": "/cloud", "/var/spool/cron": "/spool", "/var/lib/systemd/linger": "/linger", "/etc/cron.deny": "/etc/cron.deny", "/etc/at.deny": "/etc/at.deny", "/run/cloud-init": "/run", "/var/log": "/varlog", "/tmp": "/tmp"}
    ud = _re.sub("|".join(_re.escape(k) for k in sorted(MAP_, key=len, reverse=True)), lambda m_: R + MAP_[m_.group(0)], ud)  # ONE pass: R itself contains /tmp
    for d_ in ("root", "cloud/instance", "spool/crontabs", "linger", "etc", "run", "varlog", "tmp"): os.makedirs(R + "/" + d_)
    open(R + "/cloud/instance/user-data.txt", "w").write(udtext or "")
    if udtext is None: os.remove(R + "/cloud/instance/user-data.txt"); open(R + "/cloud/other.txt", "w").write("X-Amz-Signature=elsewhere\n")  # no user-data file, but a signed url elsewhere: only the read control can catch it
    f = os.path.join(R, "ud.sh"); open(f, "w").write(ud)
    e = {"PATH": STUBS + ":/usr/bin:/bin", "STUB_LOG": R + "/log", "STUB_HOME": R + "/home", "STUB_ROOT": R + "/root", "STUB_R": R}; e.update(env or {})
    rc, _o, _e = run_bounded([BASH, f], env=e, limit=limit)
    log = open(R + "/log").read().splitlines() if os.path.exists(R + "/log") else []
    return log, rc, R
PUTS = {m: "http://stub/put/" + m for m in box.MARKERS}; PUTS["box.log"] = "http://stub/put/box.log"; PUTS["out/summary.txt"] = "http://stub/put/out/summary.txt"
GETU = "http://stub/get/creds"
FAST = dict(build_timeout_s=1, creds_polls=2, creds_poll_s=0.05)
JOB_OK = "echo K > /root/job-saw-creds; cat /root/creds.env > /dev/null && echo result > /root/out/summary.txt\n"
def late_ud(build="true\n", job=JOB_OK, outputs=("summary.txt",), tune=FAST, secrets=()):
    return box.build_userdata(job.replace("/root", "$STUB_ROOT"), PUTS, GETU, secrets, late=True, untrusted=build, prep="echo prep\n", outputs=outputs, tune=tune)
def idx(log, pat): return next((i for i, l in enumerate(log) if pat in l), None)
gets = lambda log: [l for l in log if l.startswith("GET creds")]

lg, rc, R = run_ud(late_ud())
check("late happy: ends done", ("PUT done" in lg, "PUT FAILED" in lg, rc), (True, False, 0))
check("late happy: ZERO creds GETs before the build-done marker", (idx(lg, "PUT build-done") is not None) and all(i > idx(lg, "PUT build-done") for i, l in enumerate(lg) if l.startswith("GET creds")), True)
check("late happy: pfjob is killed BEFORE root writes build-done", idx(lg, "pkill -KILL -u pfjob") is not None and idx(lg, "pkill -KILL -u pfjob") < idx(lg, "PUT build-done"), True)
check("late happy: the build ran as pfjob, after the metadata block", idx(lg, "iptables") < idx(lg, "runuser build"), True)
check("late happy: the creds went through a part file (N1), then the job saw them", (gets(lg) == ["GET creds -> creds.env.part"], os.path.exists(R + "/root/job-saw-creds")), (True, True))
check("late happy: the creds file is gone at the end", os.path.exists(R + "/root/creds.env"), False)
check("late happy: the output was shipped", "PUT out/summary.txt" in lg, True)
lg, rc, R = run_ud(late_ud(build="exit 3\n"))
check("late FAILED build: no creds GET, no build-done, marker FAILED", (gets(lg), "PUT build-done" in lg, "PUT FAILED" in lg, "PUT done" in lg), ([], False, True, False))
lg, rc, R = run_ud(late_ud(build="sleep 30\n"), limit=15)
check("late SLOW build: stopped by the time limit, no creds GET, FAILED (not a hang)", (rc, gets(lg), "PUT build-done" in lg, "PUT FAILED" in lg), (1, [], False, True))
lg, rc, R = run_ud(late_ud(), env={"STUB_META": "open"})
check("late: metadata reachable from pfjob: the build never runs, no GET, FAILED", ("runuser build" in lg, gets(lg), "PUT FAILED" in lg), (False, [], True))
for rd, what in (("ud", "the user-data"), ("root", "/root")):
    lg, rc, R = run_ud(late_ud(), env={"STUB_READ": rd})
    check("late: pfjob can read %s: the build never runs, no GET, FAILED" % what, ("runuser build" in lg, gets(lg), "PUT FAILED" in lg), (False, [], True))
lg, rc, R = run_ud(late_ud(), env={"STUB_CREDS": "missing"})
check("late: build-done is marked, creds never arrive: the job does not run, FAILED", ("PUT build-done" in lg, os.path.exists(R + "/root/job-saw-creds"), "PUT FAILED" in lg), (True, False, True))
lg, rc, R = run_ud(late_ud(job="set -e; : > /root/out/summary.txt\n"))
check("M6 (late): a job that exits 0 with an EMPTY required output ends FAILED", ("PUT FAILED" in lg, "PUT done" in lg), (True, False))
lg, rc, R = run_ud(late_ud(job="true\n"))
check("M6 (late): a job that leaves the required output ABSENT ends FAILED", ("PUT FAILED" in lg, "PUT done" in lg), (True, False))
_bl = open(R + "/root/box.log").read() if os.path.exists(R + "/root/box.log") else ""
check("#1852: the log names the job script's own rc before the missing-output override (rc 0 becomes 1)", "job script rc 0, final rc 1" in _bl, True)
lg, rc, R = run_ud(late_ud(job="false\n"))
check("M6 (late): a job that exits 1 ends FAILED", ("PUT FAILED" in lg, "PUT done" in lg), (True, False))
# R3: out.tgz-style required output plus an OPTIONAL one (name?). A clean job that writes no STOP.txt ends done; one that writes it ships it.
check("R3: split_outputs reads a trailing ? as optional", (box.split_outputs("out.tgz STOP.txt?"), box.split_outputs("a b")), ((["out.tgz"], ["STOP.txt"]), (["a", "b"], [])))
PUTS_R3 = dict(PUTS); PUTS_R3["out/STOP.txt"] = "http://stub/put/out/STOP.txt"
ud_r3 = box.build_userdata("echo r > $STUB_ROOT/out/summary.txt\n", PUTS_R3, GETU, [], outputs=("summary.txt",), tune=FAST)
lg, rc, R = run_ud(ud_r3); check("R3: a clean job with no optional STOP.txt ends done (FAILED False)", ("PUT done" in lg, "PUT FAILED" in lg, "STOP.txt" in " ".join(lg)), (True, False, False))
ud_r3b = box.build_userdata("echo r > $STUB_ROOT/out/summary.txt; echo stop > $STUB_ROOT/out/STOP.txt\n", PUTS_R3, GETU, [], outputs=("summary.txt",), tune=FAST)
lg, rc, R = run_ud(ud_r3b); check("R3: an optional STOP.txt the job wrote is shipped", ("PUT done" in lg, any("out/STOP.txt" in l for l in lg)), (True, True))
ud_r3c = box.build_userdata("echo stop > $STUB_ROOT/out/STOP.txt\n", PUTS_R3, GETU, [], outputs=("summary.txt",), tune=FAST)
lg, rc, R = run_ud(ud_r3c); check("R3: STOP.txt alone does not stand in for the required output (FAILED)", ("PUT FAILED" in lg, "PUT done" in lg), (True, False))
ud_early = box.build_userdata("echo r > $STUB_ROOT/out/summary.txt\n", PUTS, GETU, [], outputs=("summary.txt",), tune=FAST)
lg, rc, R = run_ud(ud_early); check("early: a present required output ends done", ("PUT done" in lg, "PUT FAILED" in lg), (True, False))
lg, rc, R = run_ud(box.build_userdata("true\n", PUTS, GETU, [], outputs=("summary.txt",), tune=FAST))
check("M6 (early): an absent required output ends FAILED", ("PUT FAILED" in lg, "PUT done" in lg), (True, False))
try:
    late_ud(build="echo fixture-alpha-zq7\n", secrets=["fixture-alpha-zq7"]); got = "built"
except box.SecretInUserData: got = "refused"
check("late: a creds value in the untrusted script is refused (read in clear)", got, "refused")

# 8b. M7 (ernst RV2): after the untrusted phase root locks pfjob, drops its cron and at jobs, ends its user manager, and READS BACK zero
# of each; any survivor ends the box FAILED with no build-done and no creds poll. Each survivor is simulated by a stub pkill that
# brings it back (the shape of a cron entry that fires again after the kill).
lg, rc, R = run_ud(late_ud())
for pat, what in (("usermod -L", "locks the account"), ("crontab -r -u pfjob", "drops its crontab"), ("loginctl disable-linger pfjob", "ends lingering"),
                  ("loginctl terminate-user pfjob", "ends its user manager"), ("pkill -KILL -U pfjob", "kills by real uid too"),
                  ("iptables -I OUTPUT -m owner --uid-owner pfjob -j REJECT", "rejects all its traffic")):
    check("M7: root %s BEFORE build-done" % what, idx(lg, pat) is not None and idx(lg, pat) < idx(lg, "PUT build-done"), True)
check("M7: pfjob is named in cron.deny and at.deny before the build", (open(R + "/etc/cron.deny").read().split(), open(R + "/etc/at.deny").read().split()), (["pfjob"], ["pfjob"]))
for rs, msg in (("cron", "cron entry"), ("at", "at job"), ("unit", "systemd user manager"), ("linger", "lingering"), ("proc", "process (euid)"), ("procU", "process (ruid)")):
    lg, rc, R = run_ud(late_ud(), env={"STUB_RESPAWN": rs}, limit=40)
    boxlog = open(R + "/root/box.log").read()
    check("M7: a pfjob %s that comes back: FAILED, no build-done, no creds GET" % msg, (("pfjob has" in boxlog or "survives" in boxlog) and msg.split()[0] in boxlog, "PUT build-done" in lg, gets(lg), "PUT FAILED" in lg, "PUT done" in lg), (True, False, [], True, False))
# The harness bound (psa1206, #1807): a user-data that never ends, with a child that holds the output pipes, is a bounded FAILED check, not a hang.
_t0 = time.time()
lg, rc, R = run_ud("#!/bin/bash\nsleep 300 &\necho $! > /root/orphan.pid\nsleep 300\n", limit=2)
_opid = int(open(R + "/root/orphan.pid").read())
for _ in range(30):
    try: os.kill(_opid, 0); time.sleep(0.1)
    except ProcessLookupError: break
try: os.kill(_opid, 0); _orphan_alive = True
except ProcessLookupError: _orphan_alive = False
check("harness: a user-data that runs past its limit ends as a timeout in bounded time, and its orphan child is killed too", (rc, time.time() - _t0 < 25, _orphan_alive), ("timeout", True, False))
# the creds GET url: never in argv, in a 0600 config read with -K, gone before the job runs
JOB_CFG = "[ -e /root/get.cfg ] && echo present > /root/cfg-present; echo r > /root/out/summary.txt\n"
lg, rc, R = run_ud(late_ud(job=JOB_CFG))
check("M7: the creds GET url is in no curl argv", any(GETU in l for l in lg if l.startswith("ARGV")), False)
check("M7: the creds GET went through curl -K on a 0600 file", ("CFGMODE -rw-------" in lg, gets(lg)), (True, ["GET creds -> creds.env.part"]))
check("M7: the GET config is deleted after the fetch (before the job runs)", (os.path.exists(R + "/root/cfg-present"), os.path.exists(R + "/root/get.cfg")), (False, False))
# 8c. M8: each wall check has a POSITIVE control; a missing positive ends FAILED before the build
lg, rc, R = run_ud(late_ud(), env={"STUB_ROOT_META": "down"})
check("M8: root cannot reach the metadata service (the pfjob denial would be empty): FAILED, build never runs", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
lg, rc, R = run_ud(late_ud(), udtext="")
check("M8: root reads an EMPTY user-data: FAILED, build never runs", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
lg, rc, R = run_ud(late_ud(), udtext=None)
check("M8: root cannot read the user-data file at all (a signed url sits elsewhere): FAILED, build never runs", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
lg, rc, R = run_ud(late_ud(), udtext="no signed url in here\n")
check("M8: the sweep finds nothing as root (control): FAILED, build never runs", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
lg, rc, R = run_ud(late_ud(), env={"STUB_SWEEP": "hit"})
check("M8: the sweep as pfjob finds a copy of a signed url: FAILED, build never runs", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
lg, rc, R = run_ud(late_ud(), env={"STUB_SWEEP_RC": "127"})
check("M8: the sweep as pfjob did not run (status 127): FAILED, build never runs", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
lg, rc, R = run_ud(late_ud())
check("M8: control: with every positive true and every negative true the run reaches build-done", ("runuser build" in lg, "PUT build-done" in lg), (True, True))

# 9. release gate (B1), release interrupted (M3), destroy and the creds object (M3).
T2 = tempfile.mkdtemp(); TEMPS.append(T2); pf2 = os.path.join(T2, "port")
fs2 = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "..", "..", "..", "deploy", "wfp", "tests", "fake-s3.py"), pf2])
try:
    for _ in range(50):
        if os.path.exists(pf2) and open(pf2).read().strip(): break
        time.sleep(0.1)
    st2 = box.S3("http://127.0.0.1:%s" % open(pf2).read().strip(), "bkt", "kid", "sec")
    def markers(run, **m):
        for k in ("build-done", "FAILED", "done"): st2.delete("%s/%s" % (run, k))
        for k, v in m.items():
            if v: st2.put("%s/%s" % (run, k), b"t")
    for label, run, m, want in (("no build-done yet", "g1", {}, False), ("build-done and FAILED", "g2", {"build-done": 1, "FAILED": 1}, False),
                                ("build-done and done", "g3", {"build-done": 1, "done": 1}, False)):
        markers(run, **m); r = box.release(st2, run, b"K=v\n", wait_s=0.3, poll_s=0.05, late=True)
        check("B1: release of a late run REFUSES with %s, and puts nothing" % label, (r["ok"], r["put"], "refused" in r, st2.head(run + "/creds.env")), (False, None, True, 404))
    markers("g4", **{"build-done": 1})
    def reader():
        time.sleep(0.2); st2.put("g4/creds-read", b"t")
    threading.Thread(target=reader, daemon=True).start()
    r = box.release(st2, "g4", b"K=v\n", wait_s=5, poll_s=0.05, late=True, creds_name="creds-ab.env")
    check("B1: with build-done 200 and FAILED/done 404, release goes through (and the unique key is the one used)", (r["ok"], r["put"], st2.head("g4/creds-ab.env")), (True, 200, 404))
    class Boom(box.S3):  # Ctrl-C while waiting
        def head(self, key):
            if key.endswith("creds-read"): raise KeyboardInterrupt
            return super().head(key)
    boom = Boom(st2.ep, "bkt", "kid", "sec"); markers("g5", **{"build-done": 1})
    try:
        box.release(boom, "g5", b"K=v\n", wait_s=5, poll_s=0.05, late=True); got = "returned"
    except KeyboardInterrupt: got = "interrupted"
    check("M3: Ctrl-C in release: it is interrupted AND the creds object reads 404", (got, st2.head("g5/creds.env")), ("interrupted", 404))
    class Down(box.S3):  # the laptop loses the network: urlopen raises URLError
        def presign(self, method, key, e):
            return "http://127.0.0.1:1/x"
    down = Down(st2.ep, "bkt", "kid", "sec")
    r = box.release(down, "g6", b"K=v\n", wait_s=0.2, poll_s=0.05)
    check("M3: a network error in release is a result (not an exception), and ok is False", (r["ok"], r["put"]), (False, 0))
    st2.put("g7/creds-zz.env", b"K=v")
    state2 = {"instances": {"i7": "x"}, "firewalls": {"f7"}}
    class V2(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def j(self, code, obj):
            b = json.dumps(obj).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
        def do_DELETE(self):
            p = self.path.split("?")[0]
            if p.startswith("/v2/instances/"): state2["instances"].pop(p.rsplit("/", 1)[1], None)
            else: state2["firewalls"].discard(p.rsplit("/", 1)[1])
            self.send_response(204); self.end_headers()
        def do_GET(self):
            p = self.path.split("?")[0]
            if p == "/v2/instances": self.j(200, {"instances": [{"id": k} for k in state2["instances"]]})
            elif p == "/v2/firewalls": self.j(200, {"firewall_groups": [{"id": f} for f in state2["firewalls"]]})
            else: self.j(404, {})
    s2 = http.server.HTTPServer(("127.0.0.1", 0), V2); threading.Thread(target=s2.serve_forever, daemon=True).start()
    a2 = box.Vultr("k", base="http://127.0.0.1:%d/v2" % s2.server_port)
    d = box.destroy(a2, "i7", "f7", settle_s=0, st=st2, creds_key="g7/creds-zz.env")
    check("M3: destroy finds the creds object, deletes it, reads 404, and is ok", (d["creds_found"], d["creds_left"], d["ok"], st2.head("g7/creds-zz.env")), (True, False, True, 404))
    d = box.destroy(a2, "i7", "f7", settle_s=0, st=st2, creds_key="g7/creds-zz.env")
    check("M3: destroy with no creds object reports not found and is ok", (d["creds_found"], d["ok"]), (False, True))
    s2.shutdown()
finally:
    fs2.terminate(); fs2.wait()

# 10. main: create passes the late flag through (ernst: `main` was never called), refuses a reused run name, records ids.
class MV(http.server.BaseHTTPRequestHandler):
    posted = {}
    def log_message(self, *a): pass
    def j(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        p = self.path.split("?")[0]; n = int(self.headers.get("content-length") or 0); b = json.loads(self.rfile.read(n) or b"{}")
        if p == "/v2/firewalls": self.j(201, {"firewall_group": {"id": "fw1"}})
        elif p.endswith("/rules"): self.j(201, {})
        elif p == "/v2/instances": MV.posted = b; self.j(202, {"instance": {"id": "i1"}})
    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/v2/plans": self.j(200, {"plans": [{"id": "vhf-3c-8gb", "locations": ["lax"], "hourly_cost": 0.066}]})
        elif p.endswith("/rules"): self.j(200, {"firewall_rules": [{"id": 1}]})
        elif p == "/v2/instances/i1": self.j(200, {"instance": {"id": "i1", "v6_main_ip": ""}})
        else: self.j(404, {})
mvs = http.server.HTTPServer(("127.0.0.1", 0), MV); threading.Thread(target=mvs.serve_forever, daemon=True).start()
_Vultr = box.Vultr; box.Vultr = lambda key: _Vultr(key, base="http://127.0.0.1:%d/v2" % mvs.server_port)
MD = tempfile.mkdtemp(); TEMPS.append(MD)
for n, body in (("job.sh", "echo job\n"), ("build.sh", "echo build\n")): open(os.path.join(MD, n), "w").write(body)
os.environ.update(BOX_R2_ENDPOINT="https://acct.r2.cloudflarestorage.com", BOX_R2_BUCKET="bkt", BOX_R2_KEY_ID="kid", BOX_R2_SECRET="fixture-r2-secret", VULTR_API_KEY="fixture-vultr-secret",
                  BOX_STATE_DIR=MD + "/state", BOX_OUTPUTS="summary.txt")
os.environ.pop("BOX_CREDS_FILE", None)
import io, contextlib
_real_rm = box.run_markers; box.run_markers = lambda *a, **k: []  # no R2 here: the markers check has its own cases (main #1668)
with contextlib.redirect_stdout(io.StringIO()):
    rc1 = box.main(["box.py", "create", "run-main", MD + "/job.sh", "--creds-late", "--untrusted", MD + "/build.sh"])
ud_posted = base64.b64decode(MV.posted.get("user_data", "")).decode()
check("main: create --creds-late builds the LATE user-data (the pfjob wall, the build timeout, the required output)", (rc1, "useradd -m" in ud_posted, "timeout -k 30 7200" in ud_posted, "REQ=( 'summary.txt' )" in ud_posted), (0, True, True, True))
ids = json.load(open(MD + "/state/ids.json"))
check("main: ids.json records late and a unique creds name; the user-data's GET uses that key", (ids["late"], ids["creds_name"].startswith("creds-"), ids["creds_name"] in ud_posted), (True, True, True))
check("main: the GET url is short-lived (X-Amz-Expires 12600), not 6 days", "X-Amz-Expires=12600" in ud_posted and "X-Amz-Expires=518340" in ud_posted, True)
with contextlib.redirect_stderr(io.StringIO()):
    rc2 = box.main(["box.py", "create", "run-main", MD + "/job.sh", "--creds-late", "--untrusted", MD + "/build.sh"])
check("M4: a second create for the same run name is REFUSED and ids.json is unchanged", (rc2, json.load(open(MD + "/state/ids.json")) == ids), (2, True))
os.environ["BOX_STATE_DIR"] = MD + "/state3"
with contextlib.redirect_stderr(io.StringIO()):
    rc3 = box.main(["box.py", "create", "run-main2", MD + "/job.sh", "--creds-late"])
check("main: --creds-late without --untrusted is refused", rc3, 2)
# R3 (RV10 NITs): optional outputs through main(). create: the required name is in REQ, the optional one has a PUT url and is not in REQ; out.tgz? is refused; fetch asks for both.
os.environ.update(BOX_STATE_DIR=MD + "/state4", BOX_OUTPUTS="out.tgz STOP.txt?")
MV.posted = {}
with contextlib.redirect_stdout(io.StringIO()):
    rc4 = box.main(["box.py", "create", "run-opt", MD + "/job.sh"])
ud4 = base64.b64decode(MV.posted.get("user_data", "")).decode()
check("R3 main: create with BOX_OUTPUTS='out.tgz STOP.txt?': REQ holds out.tgz only, both have a PUT url", (rc4, "REQ=( 'out.tgz' )" in ud4, "/out/out.tgz?" in ud4, "/out/STOP.txt?" in ud4), (0, True, True, True))
os.environ.update(BOX_STATE_DIR=MD + "/state5", BOX_OUTPUTS="out.tgz? STOP.txt?")
MV.posted = {}
with contextlib.redirect_stderr(io.StringIO()):
    rc5 = box.main(["box.py", "create", "run-opt2", MD + "/job.sh"])
check("R3 main: out.tgz? is refused (exit 2), nothing created", (rc5, MV.posted), (2, {}))
# RV11 N13: out.tgz is REQUIRED when the job script names it, and every BOX_OUTPUTS token is a plain name with at most one trailing ?
open(MD + "/job-out.sh", "w").write("tar -czf /root/x.tgz .\nmv /root/x.tgz /root/out/out.tgz\n")
def create_with(outputs, jobfile, n):
    os.environ.update(BOX_STATE_DIR=MD + "/stN%d" % n, BOX_OUTPUTS=outputs)
    MV.posted = {}
    with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
        rc_ = box.main(["box.py", "create", "run-n13-%d" % n, MD + "/" + jobfile])
    return rc_, bool(MV.posted)
for i_, (spec, jobf, want_rc) in enumerate((("out.tgz?? STOP.txt?", "job.sh", 2), ("./out.tgz?", "job.sh", 2), ("out.tgz ../x", "job.sh", 2), ("out.tgz a/b", "job.sh", 2), ("out.tgz ?", "job.sh", 2), ("out.tgz ..", "job.sh", 2), ("out.tgz .", "job.sh", 2), ("out.tgz .?", "job.sh", 2),
                                           ("out.tgz STOP.txt??", "job-out.sh", 2), ("STOP.txt?", "job-out.sh", 2), ("summary.txt", "job-out.sh", 2), ("out.tgz?", "job-out.sh", 2), ("out.tgz STOP.txt?", "job-out.sh", 0), ("out.tgz", "job-out.sh", 0), ("summary.txt STOP.txt?", "job.sh", 0))):
    rc_, made = create_with(spec, jobf, i_)
    check("N13 create: BOX_OUTPUTS=%r with %s: exit %d%s" % (spec, jobf, want_rc, ", nothing created" if want_rc else ""), (rc_, made), (want_rc, want_rc == 0))
class FetchSt:
    def __init__(self): self.keys = []
    def get(self, k): self.keys.append(k.rsplit("/", 1)[-1]); return (404 if k.endswith("STOP.txt") else 200), b"x"
_env_s3 = box._env_s3; fst = FetchSt(); box._env_s3 = lambda: fst
os.environ.update(BOX_STATE_DIR=MD + "/state4", BOX_OUTPUTS="out.tgz STOP.txt?")
with contextlib.redirect_stdout(io.StringIO()):
    rc6 = box.main(["box.py", "fetch", "run-opt", MD + "/fetched"])
box._env_s3 = _env_s3
check("R3 main: fetch asks for box.log, out.tgz and the optional STOP.txt; a 404 on the optional one is not an error", (rc6, fst.keys, os.path.exists(MD + "/fetched/out_out.tgz"), os.path.exists(MD + "/fetched/out_STOP.txt")), (0, ["box.log", "out.tgz", "STOP.txt"], True, False))
fst.keys = []
box._env_s3 = lambda: fst
os.environ.update(BOX_STATE_DIR=MD + "/state4", BOX_OUTPUTS="out.tgz?? ../x")
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    rc7 = box.main(["box.py", "fetch", "run-opt", MD + "/fetched7"])
box._env_s3 = _env_s3
check("N13 fetch: a BOX_OUTPUTS token that is not a plain name is refused (exit 2), nothing fetched", (rc7, fst.keys, os.path.exists(MD + "/fetched7")), (2, [], False))
os.environ.pop("BOX_OUTPUTS", None)  # the mutant copies inherit this environment: a leftover bad BOX_OUTPUTS made every copy refuse its create (and the control read RED)
box.run_markers = _real_rm  # N18: put main's function back (the cases above need the stub until here)
mvs.shutdown(); box.Vultr = _Vultr

# 10b. the s2 job scripts (ernst B2): static rules, each run against a planted violation that must be caught (tests/plugins/pc1202-s2/s2-test.sh).
def s2_reason(rc, so, se, cap=12000):
    """Why a s2 suite exited non-zero, for the CI log (#1880, merge_group run 47971692711). The suite prints `ok` lines to stdout and every failing
    line to STDERR; the old filter took stdout first and cut at 12000 characters, so 106 `ok mutant ... (FAIL ...)` lines (they contain the word FAIL) filled the cap and
    the real failing line, which sits in stderr, never printed. Now: the exit status, then the lines that name a problem (`ok` lines excluded, stderr first), then the last 40 lines of the
    stdout and the last 40 of the stderr, so a non-zero exit always says something."""
    keys = ("FAIL", "STAYED", "NOT LOADED", "failing check", "no verdict", "did not load", "did not change", "syntax error", "unbound variable", "command not found")
    def bad(text):  # `ok mutant ... (FAIL ...)` lines and the node stack of a mutant that ran a stubbed module are not problems; first line of each kind only once
        seen, got = set(), []
        for l in text.splitlines():
            if any(k in l for k in keys) and not l.lstrip().startswith("ok ") and l[:300] not in seen: seen.add(l[:300]); got.append(l[:300])
        return got
    out = ["s2 suite exit status: %s" % rc]
    out += ["  stderr: " + l for l in bad(se)] + ["  stdout: " + l for l in bad(so)]
    out += ["  stderr tail: " + l[:300] for l in se.splitlines()[-40:]] + ["  stdout tail: " + l[:300] for l in so.splitlines()[-40:]]
    return "\n".join(out)[:cap]
if not os.environ.get("BOX_NO_MUTANTS"):
    s2t = os.path.join(HERE, "..", "..", "..", "tests", "plugins", "pc1202-s2", "s2-test.sh")
    check("s2 job scripts: the static test exists", os.path.isfile(s2t), True)
    _rc, _so, _se = run_bounded(["bash", s2t], limit=int(os.environ.get("BOX_S2T_LIMIT_S", "900")))  # bounded, own process group (psa1206, #1807)
    class pr: returncode = 1 if _rc == "timeout" else _rc; stdout = _so; stderr = _se
    check("s2 job scripts: every rule holds and every planted violation is caught", (pr.returncode, "0 failing check(s)" in pr.stdout), (0, True))
if not os.environ.get("BOX_NO_MUTANTS"):
    s2b = os.path.join(HERE, "..", "..", "..", "tests", "plugins", "pc1202-s2", "s2-behaviour-test.sh")
    check("s2 behaviour test: exists", os.path.isfile(s2b), True)
    # bounded and in its own process group (psa1206, #1807): this call had no limit, and the suite it runs shims tar and unzip and runs 20+
    # mutant copies, so a child that outlives it would hold the pipes and stall the step. A timeout here is a failed check.
    # The default is 3600 s. Measured in CI: on main aa6beb05 (run 47685065880) the suite took 2100 s (19:23:29 to 19:58:29); with the #1827 mutants it
    # ran 2345 s and the old 2400 s limit killed it (run 47700412372, printed "got [(1, False)]", no FAIL or STAYED line). Each mutant runs the whole suite
    # on a copy, so every new mutant added about 80 s; since #1847 each mutant targets the group of checks that covers its guard (s2-behaviour-test.sh, about 300 s for 185 mutants on 6 cores). The step has timeout-minutes 100 and the box-test watchdog is 5400 s, so 3600 s still fits.
    _rc, _so, _se = run_bounded(["bash", s2b], limit=int(os.environ.get("BOX_S2B_LIMIT_S", "3600")))
    class pr: returncode = 1 if _rc == "timeout" else _rc; stdout = _so; stderr = _se
    check("s2 behaviour test: every check passes and every mutant of the job scripts goes RED", (pr.returncode, "0 failing check(s)" in pr.stdout), (0, True))
    if pr.returncode != 0 or "0 failing check(s)" not in pr.stdout:  # pc1202s2c: CI showed only the summary; s2_reason prints why (#1880)
        print(s2_reason(_rc, pr.stdout, pr.stderr))
# 10c. s2_reason (#1880): a non-zero exit of a s2 suite always says why, even when 300 `ok mutant (FAIL ...)` lines come first and the failing line is in stderr.
_so = "".join("  ok   mutant M%d goes RED (FAIL some check: want 1 got 0)\n" % i for i in range(300))
_se = "  FAIL the-real-reason: a worker produced no verdict\n"
_r = s2_reason(1, _so, _se)
check("s2_reason: the failing line in stderr survives 300 ok lines that contain FAIL", ("the-real-reason" in _r, "exit status: 1" in _r), (True, True))
check("s2_reason: the old filter (stdout first, cut at 12000) lost it, so the test can go red", "the-real-reason" in "\n".join(l[:300] for l in (_so + _se).splitlines() if "FAIL" in l)[:12000], False)
_r = s2_reason(1, "  ok   fine\n", "")
check("s2_reason: an exit 1 with no failing line still prints the status and the tails", ("exit status: 1" in _r, "stdout tail:   ok   fine" in _r), (True, True))
# #1860: the filter has two guards, each with a mutant that must turn this section red: (a) `ok` lines are dropped from the problem lines, (b) stderr is listed first.
_src = open(os.path.join(HERE, "box-test.py")).read()
_h = _src[_src.index("def s2_reason"):_src.index('if not os.environ.get("BOX_NO_MUTANTS"):\n    s2t')]
def _load(edit=None):
    t = _h
    if edit:
        check("s2_reason mutant: the edit text occurs once (it LOADED)", t.count(edit[0]), 1); t = t.replace(edit[0], edit[1])
    ns = {"os": os}; exec(t, ns); return ns["s2_reason"]
_so2 = "".join("  ok   mutant M%d goes RED (FAIL some check: want 1 got 0)\n" % i for i in range(300)) + "".join("  note %d (FAIL carried on stdout)\n" % i for i in range(300))
def _guards(fn):
    r = fn(1, _so2, _se, cap=3000)
    return (not any(l.startswith(("  stdout:   ok", "  stderr:   ok")) for l in r.splitlines()), "the-real-reason" in r)
check("s2_reason: no `ok` line is a problem line, and the real reason survives a small cap", _guards(s2_reason), (True, True))
check("s2_reason mutant: the ok-line drop removed goes RED", _guards(_load(('and not l.lstrip().startswith("ok ")', "")))[0], False)
check("s2_reason mutant: stdout listed before stderr goes RED", _guards(_load(('["  stderr: " + l for l in bad(se)] + ["  stdout: " + l for l in bad(so)]', '["  stdout: " + l for l in bad(so)] + ["  stderr: " + l for l in bad(se)]')))[1], False)
_r = s2_reason("timeout", "", "")
check("s2_reason: a timeout names itself", "exit status: timeout" in _r, True)
# 11. MUTATION: each mutant is one real removal in a COPY of tools/box. Each is proved LOADED (the edit text occurred once, the file hash
# changed, and a marker line in the copy differs) and must turn box-test.py RED (non-zero exit, or a timeout). A control run of the
# unmutated copy must pass. Skipped inside a mutant run (BOX_NO_MUTANTS), so there is no recursion. Runs in parallel.
MUTANTS = (
    ("M-gate", "poll the creds even when the build failed", 'if [ "$BRC" = 0 ]; then', 'if true; then'),
    ("M-timeout", "no time limit on the build", '"timeout -k 30 %d runuser', '"runuser'),
    ("M-timeout-arg", "(arg of the removed wrapper)", '% t["build_timeout_s"],', None),
    ("M-late-flag", "create does not pass late to build_userdata", 'late=late, untrusted=untrusted', 'late=False, untrusted=untrusted'),
    ("M-kill", "pfjob is not killed before build-done", "pkill -KILL -u pfjob;", "true;"),
    ("M-meta", "the metadata check is skipped", "if runuser -u pfjob -- curl -s -m 5", "if false && runuser -u pfjob -- curl -s -m 5"),
    ("M-userdata-read", "the user-data read check is skipped", "if runuser -u pfjob -- cat /var/lib/cloud/instance/user-data.txt", "if false && runuser -u pfjob -- cat /var/lib/cloud/instance/user-data.txt"),
    ("M-root-read", "the /root read check is skipped", "if runuser -u pfjob -- cat /root/job.sh", "if false && runuser -u pfjob -- cat /root/job.sh"),
    ("M-release-gate", "release of a late run is not gated", "    if late:\n        got = ", "    if False:\n        got = "),
    ("M-finally", "release deletes only on a normal return",
     '    finally:\n        if not _skip_delete_for_test:\n            out["delete"] = st.delete(k)\n        out["head_after"] = st.head(k)',
     '    except ZeroDivisionError:\n        pass\n    if not _skip_delete_for_test:\n        out["delete"] = st.delete(k)\n    out["head_after"] = st.head(k)'),
    ("M-destroy-creds", "destroy does not delete the creds object", "            st.delete(creds_key)", "            pass"),
    ("M-required", "a missing or empty required output is not checked", "[ -s \"/root/out/$f\" ] ||", "true ||"),
    ("M-jrc", "the job script's own rc is not named in the log (#1852)", 'echo "job script rc $jrc, final rc $rc"', 'echo "job rc $rc"'),
    ("M-optional", "an optional output (name?) is treated as required", 'return [n for n in names if not n.endswith("?")], ', 'return names, '),
    ("M-opt-names", "an optional output gets no PUT url", 'for n in outs + opt_outs]', 'for n in outs]'),
    ("M-opt-fetch", "fetch skips the optional outputs", 'for x in sum(split_outputs(os.environ.get("BOX_OUTPUTS", "")), [])]', 'for x in split_outputs(os.environ.get("BOX_OUTPUTS", ""))[0]]'),
    ("M-opt-refuse", "out.tgz? is accepted", 'if "out.tgz" in opt_outs:', 'if False:'),
    ("M-names", "BOX_OUTPUTS tokens are not checked as plain names", 'if not OUT_NAME.fullmatch(t) or ".." in t or t.rstrip("?") == ".":', 'if False:'),
    ("M-dot", "BOX_OUTPUTS accepts . and .?", ' or t.rstrip("?") == ".":', ':'),
    ("M-need-out", "a job that names out.tgz may leave it out of BOX_OUTPUTS", 'if job_text is not None and "out.tgz" in job_text and "out.tgz" not in split_outputs(spec)[0]:', 'if False:'),
    ("M-fetch-names", "fetch does not check the BOX_OUTPUTS names", 'why = outputs_error(os.environ.get("BOX_OUTPUTS", ""))\n', 'why = None\n'),
    ("M-create-names", "create does not check the BOX_OUTPUTS names", 'why = outputs_error(os.environ.get("BOX_OUTPUTS", ""), job)\n', 'why = None\n'),
    ("M-ids", "create reuses a run name", 'if os.path.exists(os.path.join(d, "ids.json")):', 'if False:'),
    ("M-expiry", "the GET url lives 6 days", "7200 + 3600 + 1800", "6 * 86400 - 60"),
    ("M-partfile", "creds written in place (N1)", "-o /root/creds.env.part", "-o /root/creds.env"),
    ("M7-readback", "the reap read-back is not acted on", '"reap_check || BRC=1",', '"reap_check; true",'),
    ("M7-cron", "a cron entry is not counted", "'pfjob has a cron entry'; bad=1", "'pfjob has a cron entry'; bad=0"),
    ("M7-at", "an at job is not counted", "'pfjob has an at job'; bad=1", "'pfjob has an at job'; bad=0"),
    ("M7-unit", "a user manager is not counted", "'pfjob has a systemd user manager'; bad=1", "'pfjob has a systemd user manager'; bad=0"),
    ("M7-linger", "lingering is not counted", "'pfjob has lingering enabled'; bad=1", "'pfjob has lingering enabled'; bad=0"),
    ("M7-ruid", "a process by real uid is not counted", "'pfjob process (ruid) survives the kill'; bad=1", "'pfjob process (ruid) survives the kill'; bad=0"),
    ("M7-euid", "a process by effective uid is not counted", "'pfjob process (euid) survives the kill'; bad=1", "'pfjob process (euid) survives the kill'; bad=0"),
    ("M7-lock", "the account is not locked", "reap() { usermod -L -s /usr/sbin/nologin pfjob;", "reap() { true;"),
    ("M7-deny", "pfjob is not named in cron.deny", '"echo pfjob >> /etc/cron.deny; echo pfjob >> /etc/at.deny",', '"true",'),
    ("M7-argv", "the GET url is back in curl argv", "curl -fsS -K /root/get.cfg -o /root/creds.env.part 2>/dev/null", 'curl -fsS -o /root/creds.env.part "$GET_CREDS" 2>/dev/null'),
    ("M7-cfg-rm", "the GET config is kept", "        ind + 'rm -f /root/get.cfg',\n", ""),
    ("M8-meta", "no positive control: root reaches the metadata service", '"curl -s -m 5 -o /dev/null http://169.254.169.254/ || {', '"true || {'),
    ("M8-ud", "no positive control: root reads the user-data", '"[ -s /var/lib/cloud/instance/user-data.txt ] || {', '"true || {'),
    ("M8-sweep-ctl", "no positive control: the sweep finds a url as root", "[ -s /root/sweep.root ] || {", "true || {"),
    ("M8-sweep", "the pfjob sweep result is not read", '|| [ -s /root/sweep.pf ]; then', "|| false; then"),
)
if not os.environ.get("BOX_NO_MUTANTS"):
    import concurrent.futures, hashlib
    SRC_BOX = os.path.join(HERE, "..")
    def run_copy(name, edit):
        root = tempfile.mkdtemp(); TEMPS.append(root)
        shutil.copytree(SRC_BOX, root + "/tools/box", ignore=shutil.ignore_patterns("__pycache__"))
        os.makedirs(root + "/deploy/wfp/tests"); shutil.copy(os.path.join(HERE, "..", "..", "..", "deploy", "wfp", "tests", "fake-s3.py"), root + "/deploy/wfp/tests/fake-s3.py")
        bp = root + "/tools/box/box.py"; src = open(bp).read(); loaded = None
        if edit:
            a, b = edit
            if src.count(a) != 1: return name, "NOT LOADED (edit text occurs %d times)" % src.count(a), None
            new = src.replace(a, b)
            try: compile(new, bp, "exec")
            except SyntaxError as e_: return name, "NOT LOADED (the mutant does not compile: %s)" % e_, None
            open(bp, "w").write(new)
            loaded = (hashlib.sha256(src.encode()).hexdigest()[:8], hashlib.sha256(new.encode()).hexdigest()[:8], bp == root + "/tools/box/box.py" and a not in new)
        _t0 = time.time()
        rc_, out_, _err = run_bounded([sys.executable, "-I", root + "/tools/box/tests/box-test.py"], env=dict(os.environ, BOX_NO_MUTANTS="1"), limit=900)
        if rc_ == "timeout": red, fails_ = True, ["timeout"]
        else: red = rc_ != 0; fails_ = [l for l in out_.splitlines() if l.startswith("FAIL")]
        return name, ("RED" if red else "GREEN"), (loaded, fails_[:2], int(time.time() - _t0))
    todo = [(n, (a, b)) for n, _d, a, b in MUTANTS if b is not None]
    # M-timeout needs two edits (the wrapper and its argument): done as one edit on the two adjacent lines
    todo = [(n, e) for n, e in todo if n != "M-timeout"] + [("M-timeout", ('"timeout -k 30 %d runuser -u pfjob -- bash /home/pfjob/build.sh; BRC=$?" % t["build_timeout_s"],', '"runuser -u pfjob -- bash /home/pfjob/build.sh; BRC=$?",'))]
    with concurrent.futures.ThreadPoolExecutor(max(4, os.cpu_count() or 4)) as ex:
        ctl = ex.submit(run_copy, "control", None); res = list(ex.map(lambda t: run_copy(*t), todo)); cname, cres, _ = ctl.result()
    check("mutation: the control (an unmutated copy) is GREEN", cres, "GREEN")
    for n, verdict, info in res:
        d_ = next(x for x in MUTANTS if x[0] == n)[1]
        print("MUTANT %-16s %-52s %s %s" % (n, d_, "RED" if verdict == "RED" else "STAYED GREEN", "" if info is None or info[0] is None else "loaded %s->%s; first red: %s (%d s)" % (info[0][0], info[0][1], info[1][:1], info[2])))
        check("mutation: %s (%s) goes RED" % (n, d_), verdict, "RED")

for _d in TEMPS: shutil.rmtree(_d, ignore_errors=True)
check("cleanup: every temp dir this test made is gone", [d for d in TEMPS if os.path.exists(d)], [])
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
