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
import atexit, base64, faulthandler, hashlib, http.server, json, os, shlex, shutil, signal, subprocess, sys, tempfile, threading, time, urllib.parse
# Whole-run watchdog (psa1206, #1807): if ANY step of this test hangs, dump every thread's stack and exit non-zero, so a hang reads as a red
# check with a stack in the log, never a stuck CI job. The budget is far above a healthy run (the mutation phase runs about 40 copies).
faulthandler.dump_traceback_later(int(os.environ.get("BOX_TEST_WATCHDOG_S", "5400")), exit=True)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
fails = 0
LAST = ["(start)", time.time()]
# ci-box parts (#2691). `BOX_PART=k python3 -I tools/box/tests/box-test.py` runs ONE part of the suite on its own CI job; no BOX_PART runs everything.
# The plan is explicit and committed: PART_PLAN says which job suites each part runs (the core checks run in every part), SHARDS (below the mutant
# table) says which mutants each part runs. A gate in the suite proves the plan is a partition of the phases and of the mutant table, so a phase or a
# mutant in no part, or in two, is a red check in EVERY part. Only the main run reads BOX_PART: a mutation copy (BOX_NO_MUTANTS) ignores it, and
# tests/ci/cibox-run.sh drops a caller's value before it sets its own from its validated argument.
PHASES = ("s2", "np1209:A", "np1209:B", "cf1209", "mr1214", "prebox")
PART_PLAN = {"1": ("s2", "np1209:A", "prebox"), "2": ("np1209:B", "cf1209"), "3": ("mr1214",)}
PART = None if os.environ.get("BOX_NO_MUTANTS") else os.environ.get("BOX_PART")
# A mutation suite runs in GitHub CI only (#5050): tests/ci/cibox-run.sh passes --mutants. Without it the real checks run and every mutant is left out,
# here and in the np1209, cf1209 and s2 behaviour suites, which get the flag from this file.
MUT_ON = "--mutants" in sys.argv[1:] and not os.environ.get("BOX_NO_MUTANTS")
MUT_ARGS = ["--mutants"] if MUT_ON else []
# The second hop of the flag: with --mutants, each inner suite must say that it ran more than 0 mutants and left none out. A dropped MUT_ARGS exits 0.
MUTANTS_RAN = {"s2": r"\(ran (\d+) mutants", "np1209": r"(?m)^NP DENOMINATOR: (\d+) of \d+ mutants run", "cf1209": r"(?m)^mutants: ran (\d+) of \d+ in the list"}
def inner_mutant_errs(suite, out):
    import re
    errs = [l.strip() for l in out.splitlines() if l.strip().startswith(("mutants: left out", "NP DENOMINATOR: left out"))]
    if not any(int(n) > 0 for n in re.findall(MUTANTS_RAN[suite], out)): errs.append("no line says that more than 0 mutants ran")
    return errs
if PART is not None and PART not in PART_PLAN:
    print("FAIL BOX_PART %r is not one of %s" % (PART, sorted(PART_PLAN))); sys.exit(1)
def runs(phase): return PART is None or phase in PART_PLAN[PART]
NP_SHARDS_HERE = [None] if PART is None else [ph.split(":")[1] for ph in PART_PLAN[PART] if ph.startswith("np1209:")]  # the np1209 mutant shards this part runs (None: all, in one run)
def phase_errs(plan, phases):
    """Failures of a part plan: every phase is in exactly one part and no part names an unknown phase."""
    errs = ["phase %s is in %d parts" % (ph, len([k for k, v in plan.items() if ph in v])) for ph in phases if len([k for k, v in plan.items() if ph in v]) != 1]
    return errs + ["part %s names the unknown phase %s" % (k, ph) for k, v in plan.items() for ph in v if ph not in phases]
RAN = []  # the phases this run really ran, by name (appended in the branch that runs the suite); asserted equal to the plan after the job suites
def ran_errs(ran, expect):
    """Failures of the phases a run did: it ran exactly the phases of its plan, each once, by name (not a count)."""
    return (["phase %s is in the plan but did not run" % ph for ph in expect if ph not in ran] + ["phase %s ran but is not in the plan" % ph for ph in sorted(set(ran)) if ph not in expect]
            + ["phase %s ran %d times" % (ph, ran.count(ph)) for ph in sorted(set(ran)) if ran.count(ph) > 1])
def runs_literal_errs(src, phases):
    """Failures of the phase gates in this file's code (read as Python tokens, so spacing and comments do not matter): every gate is the name, a bracket, one quoted literal and a bracket,
    and names a phase of PHASES; every use of the gate name that is not its definition is such a gate (an alias, a variable or a call of another form is red); every phase but the np1209
    shards (gated by NP_SHARDS_HERE) has a gate."""
    import io, tokenize, ast
    try:
        toks = [t for t in tokenize.generate_tokens(io.StringIO(src).readline) if t.type not in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT, tokenize.INDENT, tokenize.DEDENT)]
    except (tokenize.TokenError, SyntaxError, IndentationError) as e_:
        return ["the file cannot be tokenized (%s), so its phase gates cannot be checked" % e_]
    uses, lits = 0, []
    for n, t in enumerate(toks):
        if t.type != tokenize.NAME or t.string != "runs" or (n and toks[n - 1].string == "def"):
            continue
        uses += 1
        if n + 3 < len(toks) and toks[n + 1].string == "(" and toks[n + 2].type == tokenize.STRING and toks[n + 3].string == ")":
            try: v = ast.literal_eval(toks[n + 2].string)
            except (ValueError, SyntaxError): continue
            if isinstance(v, str): lits.append(v)
    return (["a phase gate names %r, which is not a phase of PHASES (it would run in no part)" % l for l in sorted(set(lits)) if l not in phases]
            + (["the file uses the gate name %d times but %d are a bracketed quoted phase name (an alias, a variable or another form is not checked)" % (uses, len(lits))] if uses != len(lits) else [])
            + ["phase %s has no phase gate" % ph for ph in phases if not ph.startswith("np1209:") and ph not in lits])
def np_keys_of(src):
    """The shard keys of NP_SHARDS in np1209-test.py's text, by an exact parse of the literal; None when the block cannot be read (the caller fails closed)."""
    import ast
    try:
        i = src.index("NP_SHARDS = {") + len("NP_SHARDS = ")
        d = ast.literal_eval(src[i:src.index("\ndef np_partition_errs", i)].strip())
        return sorted(d) if isinstance(d, dict) and all(isinstance(k, str) for k in d) else None
    except (ValueError, SyntaxError, TypeError):
        return None
def partition_errs(names, shards):
    """Failures of the mutant shards: every mutant of the table is in exactly one shard and no shard names a mutant that is not in the table."""
    allv = [n for v in shards.values() for n in v]
    return (["mutant %s is in no shard" % n for n in names if n not in allv] + ["mutant %s is in %d shards" % (n, allv.count(n)) for n in sorted(set(allv)) if allv.count(n) > 1]
            + ["shard names %s, which is not in the table" % n for n in sorted(set(allv)) if n not in names])
_tick = [time.time()]
def tick(name):  # the seconds since the last tick, flushed: the log shows which phase takes the time (stdout is block-buffered, the heartbeat is not)
    now = time.time(); print("PHASE-TIME %s: %d s" % (name, now - _tick[0]), flush=True); _tick[0] = now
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
TEMPS = []
# Keep this run and its children apart from other tests that share TMPDIR.
if not os.environ.get("BOX_NO_MUTANTS"):
    suite_tmp = tempfile.TemporaryDirectory(prefix="box-test-")
    atexit.register(suite_tmp.cleanup)
    os.environ["TMPDIR"] = tempfile.tempdir = suite_tmp.name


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
class KeptInstance:   # #4982: an instance with no firewall group takes all inbound
    def __init__(self, status): self.status, self.sent = status, []
    def call(self, method, path):
        self.sent.append((method, path))
        if method == "DELETE": return 500, {}
        if path.startswith("/instances"): return self.status, ({"instances": [{"id": "i3"}]} if self.status == 200 else {})
        return 200, {"firewall_groups": [{"id": "f3"}]}
for status, word in ((200, "still listed"), (503, "that cannot be read")):
    k = KeptInstance(status)
    d3 = box.destroy(k, "i3", "f3", settle_s=0)
    check("#4982: an instance %s keeps its firewall group" % word,
          (("DELETE", "/firewalls/f3") in k.sent, d3["instance_left"], d3["firewall_delete"], d3["ok"]), (False, True, None, False))
class ListAnswer:   # #4982: what the instance list says after the DELETE of i3
    def __init__(self, body): self.body, self.sent = body, []
    def call(self, method, path):
        self.sent.append((method, path))
        if method == "DELETE": return 204, {}
        return 200, (self.body if path.startswith("/instances") else {"firewall_groups": []})
class NoCreds:
    def head(self, key): return 404
RD = tempfile.mkdtemp(); TEMPS.append(RD)
k = ListAnswer({"instances": [{"id": "i2", "label": "pfbox-two"}]})
d4 = box.destroy_run(k, NoCreds(), {"instance": "i1", "firewall": "f1"}, RD, "box/two")
check("#4982: another instance with the label of the run keeps the firewall group",
      (("DELETE", "/firewalls/f1") in k.sent, d4["instance_left"], d4["ok"]), (False, True, False))
for body, word in (({"instances": None}, "with no instances list"), ({"instances": [], "meta": {"links": {"next": "n"}}}, "with a next page")):
    k = ListAnswer(body)
    d5 = box.destroy(k, "i3", "f3", settle_s=0)
    check("#4982: a 200 list %s is not read, so the group stays" % word,
          (("DELETE", "/firewalls/f3") in k.sent, d5["instance_left"], d5["ok"]), (False, True, False))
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
# 5b. a refused create (#4058): the fixed reason word, one retry behind the label read, the cleanup of each case and the private copy of the text.
sys.path.insert(0, HERE)
import create_cases
create_cases.run(box, check)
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
acct = "a" * 32
open(cf, "a").write("CLOUDFLARE_ACCOUNT_ID=" + acct + "\n")
vals_endpoint, _ = box.creds_values(cf, endpoint=f"https://{acct}.r2.cloudflarestorage.com")
check("#1665 only the matching R2 account id is exempt by default",
      (acct in vals_endpoint, "tok-zq7-fixture-alpha" in vals_endpoint), (False, True))
vals_other, _ = box.creds_values(cf, endpoint="https://" + "b" * 32 + ".r2.cloudflarestorage.com")
check("#1665 an unrelated value in the account field is still checked", acct in vals_other, True)
try:
    box.build_userdata("echo tok-zq7-fixture-alpha\n", puts={}, get=None, secrets=vals_endpoint)
    guarded = False
except box.SecretInUserData:
    guarded = True
check("#1665 a real token value is still refused in the job", guarded, True)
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
  *put/*) n="${url##*put/}"
    if [[ $n == out/* ]]; then kind=output; else kind=$n; fi
    if [[ " ${STUB_PUT_403_ONCE:-} " == *" $kind "* ]] && [ ! -e "$STUB_R/denied-$kind" ]; then
      : > "$STUB_R/denied-$kind"; echo "403 $n" >> "$STUB_LOG"; printf 403; exit 22
    fi
    if [ "${STUB_PUT_404_ALWAYS:-}" = "$kind" ]; then echo "404 $n" >> "$STUB_LOG"; printf 404; exit 22; fi
    if [ "${STUB_PUT_403_ALWAYS:-}" = "$kind" ]; then echo "403 $n" >> "$STUB_LOG"; printf 403; exit 22; fi
    echo "PUT $n" >> "$STUB_LOG"; exit 0;;
  *get/creds2*) echo "GET creds2 -> $(basename "$outf")" >> "$STUB_LOG"; case "${STUB_CREDS2:-present}" in missing) exit 22;; flaky) n=$(cat "$STUB_R/c2n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$STUB_R/c2n"; [ $n -le 3 ] && exit 22; printf 'PS_REMOVE_TOKEN_ID=idv\\nPS_REMOVE_TOKEN=tokv\\n' > "$outf";; extra) printf 'PS_REMOVE_TOKEN_ID=idv\\nPS_REMOVE_TOKEN=tokv\\nOTHER_KEY=x\\n' > "$outf";; badvalue) printf 'PS_REMOVE_TOKEN_ID=idv\\nPS_REMOVE_TOKEN=$(touch /tmp/pwned)\\n' > "$outf";; badkey) printf 'OTHER_KEY=badvalue-zq7\\n' > "$outf";; *) printf 'PS_REMOVE_TOKEN_ID=idv\\nPS_REMOVE_TOKEN=tokv\\n' > "$outf";; esac; exit 0;;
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
def sub_fail(o, e):
    """#2630: a sub-suite that exits non-zero prints EVERY line that starts with FAIL (a long run pushes the failing line out of the last 40
    lines, which hid the failing check of mr1214-test.py in the #2604 merge group), then its last 40 lines and the end of stderr."""
    lines = (o or "").splitlines()
    fl = [l for l in lines if l.startswith("FAIL")]
    print("%d FAIL line(s) of the sub-suite:" % len(fl)); print("\n".join(fl[:60]))
    print("last 40 lines:"); print("\n".join(lines[-40:])); print((e or "")[-2000:])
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
    e = {"PATH": STUBS + ":/usr/bin:/bin", "STUB_LOG": R + "/log", "STUB_HOME": R + "/home", "STUB_ROOT": R + "/root", "STUB_R": R}; e.update(TMPDIR=R + "/tmp")
    e.update(env or {})
    rc, _o, _e = run_bounded([BASH, f], env=e, limit=limit)
    log = open(R + "/log").read().splitlines() if os.path.exists(R + "/log") else []
    return log, rc, R
PUTS = {m: "http://stub/put/" + m for m in box.MARKERS}; PUTS["box.log"] = "http://stub/put/box.log"; PUTS["out/summary.txt"] = "http://stub/put/out/summary.txt"
GETU = "http://stub/get/creds"
FAST = dict(build_timeout_s=1, creds_polls=2, creds_poll_s=0.05, put_retry_s=0)
JOB_OK = "echo K > /root/job-saw-creds; cat /root/creds.env > /dev/null && echo result > /root/out/summary.txt\n"
def late_ud(build="true\n", job=JOB_OK, outputs=("summary.txt",), tune=FAST, secrets=()):
    return box.build_userdata(job.replace("/root", "$STUB_ROOT"), PUTS, GETU, secrets, late=True, untrusted=build, prep="echo prep\n", outputs=outputs, tune=tune)
def idx(log, pat): return next((i for i, l in enumerate(log) if pat in l), None)
gets = lambda log: [l for l in log if l.startswith("GET creds ->")]
lg, rc, R = run_ud(late_ud(), env={"STUB_PUT_403_ONCE": "started output"})
check("R2: a first 403 retries the started marker before the build and retries the output",
      (rc, lg.count("403 started"), lg.count("403 out/summary.txt"), "PUT out/summary.txt" in lg,
       idx(lg, "PUT started") is not None and idx(lg, "PUT started") < (idx(lg, "runuser build") or 0)),
      (0, 1, 1, True, True))
lg, rc, R = run_ud(late_ud(), env={"STUB_PUT_403_ALWAYS": "started"})
check("R2: a persistent 403 on started stops after six attempts before any build or creds read",
      (rc, lg.count("403 started"), "runuser build" in lg, gets(lg)), (1, 6, False, []))
lg, rc, R = run_ud(late_ud(), env={"STUB_PUT_404_ALWAYS": "started"})
check("#2133: a 404 on a marker is not retried", (rc, lg.count("404 started"), gets(lg)), (1, 1, []))
lg, rc, R = run_ud(late_ud(), env={"STUB_PUT_403_ALWAYS": "build-done"})
check("#2133: a failed build-done marker blocks the credentials GET",
      (rc, lg.count("403 build-done"), gets(lg), "PUT FAILED" in lg), (1, 6, [], True))
lg, rc, R = run_ud(late_ud(), env={"STUB_PUT_403_ALWAYS": "done"})
check("#2133: a failed done marker reports a failed run",
      (rc, lg.count("403 done"), "PUT FAILED" in lg), (1, 6, True))
lg, rc, R = run_ud(late_ud(), env={"STUB_PUT_403_ALWAYS": "output"})
check("R2: a persistent output 403 ends FAILED even when the job passed",
      (rc, lg.count("403 out/summary.txt"), "PUT FAILED" in lg, "PUT done" in lg), (1, 6, True, False))

lg, rc, R = run_ud(late_ud())
for name, max_time in (("done", 15), ("out/summary.txt", 300), ("box.log", 300)):
    args = next((line.split() for line in lg if line.startswith("ARGV ") and line.endswith("/put/" + name)), [])
    limit = args[args.index("--max-time") + 1] if "--max-time" in args else None
    check("#2133: %s gets its upload deadline" % name, limit, str(max_time))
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
    class CredsHeads:
        def __init__(self):
            self.statuses = {"one": iter([403, 404]), "two": iter([200, 503])}
            self.deleted = []

        def head(self, key):
            return next(self.statuses[key])

        def delete(self, key):
            self.deleted.append(key)
            return 204

    heads = CredsHeads()
    d = box.destroy(a2, "i7", "f7", settle_s=0, st=heads, creds_key="one", creds2_key="two")
    check("#2064: an unreadable initial HEAD is distinct from present or absent",
          (d.get("creds_before"), d.get("creds_found"), d.get("creds_after"), d.get("creds_left")),
          ({"state": "unreadable", "status": 403}, None, {"state": "absent", "status": 404}, False))
    check("#2064: a failed read-back is unreadable and destroy fails closed",
          (d.get("creds2_before"), d.get("creds2_after"), d.get("creds2_left"), d["ok"], heads.deleted),
          ({"state": "present", "status": 200}, {"state": "unreadable", "status": 503}, None, False, ["one", "two"]))
    heads = CredsHeads()
    d = box.destroy(a2, "i7", "f7", settle_s=0, st=heads, creds2_key="two")
    check("#2296: an unreadable final HEAD alone makes destroy fail",
          (d["creds2_before"], d["creds2_after"], d["creds2_left"], d["ok"], heads.deleted),
          ({"state": "present", "status": 200}, {"state": "unreadable", "status": 503}, None, False, ["two"]))
    unreadable = box.destroy(a2, "i7", "f7", settle_s=0, st=CredsHeads(), creds_key="one")
    check("#2064: an unreadable initial HEAD keeps destroy failed even after a clean read-back", unreadable["ok"], False)
    s2.shutdown()
finally:
    fs2.terminate(); fs2.wait()

# 10. main: create passes the late flag through (ernst: `main` was never called), refuses a reused run name, records ids.
class MV(http.server.BaseHTTPRequestHandler):
    posted = {}
    create_calls = []
    results = set()
    result_ops = []
    result_write_blocked = False
    result_delete_blocked = False
    result_final_head_blocked = False
    def log_message(self, *a): pass
    def j(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        p = self.path.split("?")[0]; n = int(self.headers.get("content-length") or 0); b = json.loads(self.rfile.read(n) or b"{}")
        MV.create_calls.append(p)
        if p == "/v2/firewalls": self.j(201, {"firewall_group": {"id": "fw1"}})
        elif p.endswith("/rules"): self.j(201, {})
        elif p == "/v2/instances": MV.posted = b; self.j(202, {"instance": {"id": "i1"}})
    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/v2/plans": self.j(200, {"plans": [{"id": "vhf-3c-8gb", "locations": ["lax"], "hourly_cost": 0.066}]})
        elif p.endswith("/rules"): self.j(200, {"firewall_rules": [{"id": 1}]})
        elif p == "/v2/instances/i1": self.j(200, {"instance": {"id": "i1", "v6_main_ip": ""}})
        else: self.j(404, {})
    def result_op(self, code):
        path = self.path.split("?")[0]
        MV.result_ops.append((self.command, path))
        self.send_response(code); self.end_headers()
    def do_PUT(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        if MV.result_write_blocked:
            self.result_op(403); return
        MV.results.add(self.path.split("?")[0])
        self.result_op(200)
    def do_HEAD(self):
        if MV.result_final_head_blocked and MV.result_ops[-1][0] == "DELETE":
            self.result_op(503)
            return
        self.result_op(200 if self.path.split("?")[0] in MV.results else 404)
    def do_DELETE(self):
        if MV.result_delete_blocked:
            self.result_op(403)
            return
        MV.results.discard(self.path.split("?")[0])
        self.result_op(204)
mvs = http.server.HTTPServer(("127.0.0.1", 0), MV); threading.Thread(target=mvs.serve_forever, daemon=True).start()
_Vultr = box.Vultr; box.Vultr = lambda key: _Vultr(key, base="http://127.0.0.1:%d/v2" % mvs.server_port)
MD = tempfile.mkdtemp(); TEMPS.append(MD)
for n, body in (("job.sh", "echo job\n"), ("build.sh", "echo build\n")): open(os.path.join(MD, n), "w").write(body)
os.environ.update(BOX_R2_ENDPOINT="http://127.0.0.1:%d" % mvs.server_port, BOX_R2_BUCKET="bkt", BOX_R2_KEY_ID="kid", BOX_R2_SECRET="fixture-r2-secret", VULTR_API_KEY="fixture-vultr-secret",
                  BOX_STATE_DIR=MD + "/state", BOX_OUTPUTS="summary.txt")
os.environ.pop("BOX_CREDS_FILE", None)
import io, contextlib
_real_rm = box.run_markers; box.run_markers = lambda *a, **k: []  # no R2 here: the markers check has its own cases (main #1668)
_real_kae = box.key_active_error; box.key_active_error = lambda *a, **k: None  # the mock's HEAD counts result_ops from the canary PUT on: the keyprobe wait has its own cases (10e)
MV.result_write_blocked = True
os.environ["BOX_STATE_DIR"] = MD + "/state-r2-denied"
err = io.StringIO()
with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
    rc = box.main(["box.py", "create", "run-r2-denied", MD + "/job.sh"])
check("R2: a 403 on the canary refuses create before allocating a firewall or instance",
      (rc, "HTTP 403" in err.getvalue(), MV.create_calls, os.path.exists(MD + "/state-r2-denied/ids.json")), (3, True, [], False))
MV.result_write_blocked = False
MV.result_ops.clear()
for mode, detail, remains in (("delete", "DELETE HTTP 403", True), ("final_head", "final HEAD HTTP 503", False)):
    flag = "result_" + mode + "_blocked"
    setattr(MV, flag, True)
    run = "run-r2-" + mode.replace("_", "-")
    err = io.StringIO()
    with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
        rc = box.main(["box.py", "create", run, MD + "/job.sh"])
    probe_path = MV.result_ops[0][1]
    message = err.getvalue()
    check("#2133: a failed R2 probe %s names the key and allocates no box" % mode,
          (rc, detail in message, probe_path.removeprefix("/bkt/") in message,
           "Nothing was created" in message, MV.create_calls, probe_path in MV.results),
          (3, True, True, False, [], remains))
    setattr(MV, flag, False)
    MV.results.clear()
    MV.result_ops.clear()
MV.posted = {}
os.environ["BOX_STATE_DIR"] = MD + "/state"
with contextlib.redirect_stdout(io.StringIO()):
    rc1 = box.main(["box.py", "create", "run-main", MD + "/job.sh", "--creds-late", "--untrusted", MD + "/build.sh"])
ud_posted = base64.b64decode(MV.posted.get("user_data", "")).decode()
check("R2: create writes, checks and removes one canary", ([m for m, _ in MV.result_ops], len({p for _, p in MV.result_ops}), MV.results),
      (["PUT", "HEAD", "DELETE", "HEAD"], 1, set()))
check("#2133: the create probe uses only its private canary key",
      all(path.rsplit("/", 1)[-1].startswith(".write-check-") for _, path in MV.result_ops), True)
check("main: create --creds-late builds the LATE user-data (the pfjob wall, the build timeout, the required output)", (rc1, "useradd -m" in ud_posted, "timeout -k 30 7200" in ud_posted, "REQ=( 'summary.txt' )" in ud_posted), (0, True, True, True))
check("#1898: the region and plan sent to Vultr also reach the job environment",
      "export BOX_REGION='%s' BOX_PLAN='%s'" % (MV.posted["region"], MV.posted["plan"]) in ud_posted, True)
# A missing started marker must stop the create and hand its saved IDs to teardown.
from unittest.mock import patch
with patch.object(box, "time", wraps=time) as clock, \
     patch.object(box, "destroy", return_value={"ok": True}) as teardown, \
     patch.dict(os.environ, {"BOX_STARTED_WAIT_S": "6", "BOX_STATE_DIR": MD + "/start-timeout"}), \
     contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    elapsed = 0
    clock.monotonic.side_effect = lambda: elapsed

    def advance(seconds):
        global elapsed
        elapsed += seconds

    clock.sleep.side_effect = advance
    MV.result_ops.clear()
    rc = box.main(["box.py", "create", "run-start-timeout", MD + "/job.sh"])
check("#2134: a startup timeout exits nonzero and tears down the allocated box and firewall",
      (rc, elapsed, teardown.call_args.args[1:3] if teardown.called else (),
       os.path.isfile(MD + "/start-timeout/destroyed")), (1, 6, ("i1", "fw1"), True))
check("#2134: the startup wait polls for the marker until the deadline",
      sum(method == "HEAD" and path.endswith("/started") for method, path in MV.result_ops), 2)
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
    os.environ.update(BOX_STATE_DIR=MD + "/stN%d" % n)
    if outputs is None:
        os.environ.pop("BOX_OUTPUTS", None)
    else:
        os.environ["BOX_OUTPUTS"] = outputs
    MV.posted = {}
    with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
        rc_ = box.main(["box.py", "create", "run-n13-%d" % n, MD + "/" + jobfile])
    return rc_, bool(MV.posted)
check("#1665 conformance create works without BOX_OUTPUTS", create_with(None, "job-out.sh", 100), (0, True))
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
os.environ.pop("BOX_OUTPUTS", None)
try:
    with contextlib.redirect_stdout(io.StringIO()):
        rc_default = box.main(["box.py", "fetch", "run-opt", MD + "/fetched-default"])
finally:
    box._env_s3 = _env_s3
check("#1665 fetch without BOX_OUTPUTS retrieves conformance results by default",
      (rc_default, fst.keys, os.path.exists(MD + "/fetched-default/out_out.tgz")), (0, ["box.log", "out.tgz", "STOP.txt"], True))
fst.keys = []
box._env_s3 = lambda: fst
os.environ.update(BOX_STATE_DIR=MD + "/state4", BOX_OUTPUTS="out.tgz?? ../x")
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    rc7 = box.main(["box.py", "fetch", "run-opt", MD + "/fetched7"])
box._env_s3 = _env_s3
check("N13 fetch: a BOX_OUTPUTS token that is not a plain name is refused (exit 2), nothing fetched", (rc7, fst.keys, os.path.exists(MD + "/fetched7")), (2, [], False))
# 10d. creds2 through main (#1972, TM-FR1208-BOX items 3, 7, 14, 20): create --creds2 records its own key, derives the url life from the
# limits (never 6 days), refuses a life past the 12 h cap, needs --creds-late, and checks BOX_CREDS2_FILE values against the user-data and the job.
def create2(n, extra=(), env=None, job="job.sh"):
    os.environ.update(BOX_STATE_DIR=MD + "/c2s%d" % n, BOX_OUTPUTS="summary.txt")
    for _k in ("BOX_JOB_TIMEOUT_S", "BOX_BUILD_TIMEOUT_S", "BOX_CREDS2_FILE", "BOX_CREDS_FILE", "BOX_PUBLIC_KEYS"): os.environ.pop(_k, None)
    os.environ.update(env or {})
    MV.posted = {}
    err = io.StringIO()
    with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
        try: rc_ = box.main(["box.py", "create", "run-c2-%d" % n, MD + "/" + job] + list(extra))
        except box.SecretInUserData: rc_ = "secret"
    return rc_, err.getvalue(), (base64.b64decode(MV.posted.get("user_data", "")).decode() if MV.posted else "")
import re as _re2
def url_expiry(ud, needle):
    m_ = _re2.search(r"https?://[^' \"]*%s[^' \"]*" % _re2.escape(needle), ud)
    return urllib.parse.parse_qs(urllib.parse.urlsplit(m_.group(0)).query).get("X-Amz-Expires", ["?"])[0] if m_ else "no url"
LATE2 = ["--creds-late", "--untrusted", MD + "/build.sh", "--creds2"]
rc_, err_, ud_ = create2(1, LATE2)
ids_ = json.load(open(MD + "/c2s1/ids.json"))
check("creds2 main: create --creds2 exits 0 and ids.json records its own key and the wait window (TM 14)", (rc_, ids_.get("creds2_name", "").startswith("creds2-"), ids_["creds2_name"] != ids_["creds_name"], ids_.get("creds2_wait_s")), (0, True, True, 240 * 15 + 60))
check("creds2 main: the user-data holds the creds2 GET and both marker PUT urls", (ids_["creds2_name"] in ud_, "/wants-creds2?" in ud_, "/creds2-read?" in ud_), (True, True, True))
check("creds2 main: the creds2 GET url life is the DERIVED 23400 s (7200 + 3600 + 10800 + 1800: the job limit covers the creds2 wait), not 6 days (TM 7)", (url_expiry(ud_, ids_["creds2_name"]), box.creds2_life(box.DEFAULT_TUNE)), ("23400", 23400))
check("creds2 main: the two creds2 marker PUT urls have that life too", (url_expiry(ud_, "/wants-creds2?"), url_expiry(ud_, "/creds2-read?")), ("23400", "23400"))
check("creds2 main: the job runs under a limit (TM 7)", "timeout -k 30 10800" in ud_, True)
_dl = _re2.search(r"echo (\d{10}) > /root/creds2\.d/deadline", ud_)
check("creds2 main: the box gets an absolute deadline epoch: the url life less a minute from now (TM 8)", bool(_dl) and 23300 < int(_dl.group(1)) - time.time() <= 23400 - 60 + 5, True)
rc_, err_, ud_ = create2(2, ["--creds-late", "--untrusted", MD + "/build.sh", "--creds2"], env={"BOX_JOB_TIMEOUT_S": "3600"})
check("creds2 main: BOX_JOB_TIMEOUT_S sets the job limit and the url life follows (16200)", (rc_, "timeout -k 30 3600" in ud_, url_expiry(ud_, json.load(open(MD + "/c2s2/ids.json"))["creds2_name"])), (0, True, "16200"))
rc_, err_, ud_ = create2(9, LATE2, env={"BOX_BUILD_TIMEOUT_S": "9000"})
check("#1897: the build limit reaches user-data and extends the creds2 URL life",
      (rc_, "timeout -k 30 9000 runuser" in ud_, url_expiry(ud_, "/wants-creds2?"),
       url_expiry(ud_, json.load(open(MD + "/c2s9/ids.json"))["creds_name"])), (0, True, "25200", "14400"))
rc_, err_, ud_ = create2(10, LATE2, env={"BOX_BUILD_TIMEOUT_S": "59"})
check("#1897: a build limit below 60 seconds stops create", (rc_, MV.posted), (2, {}))
rc_, err_, ud_ = create2(11, LATE2, env={"BOX_BUILD_TIMEOUT_S": "21601"})
check("#1897: a build limit above six hours stops create", (rc_, MV.posted), (2, {}))
rc_, err_, ud_ = create2(3, LATE2, env={"BOX_JOB_TIMEOUT_S": "40000"})
check("creds2 main: a url life past the 12 h cap is REFUSED (exit 2), nothing created (TM 7)", (rc_, MV.posted, "12" in err_), (2, {}, True))
rc_, err_, ud_ = create2(4, ["--creds2"])
check("creds2 main: --creds2 without --creds-late is refused (exit 2), nothing created", (rc_, MV.posted), (2, {}))
rc_, err_, ud_ = create2(5, LATE2)
check("creds2 main: with no BOX_CREDS2_FILE it prints the note (TM 20)", "BOX_CREDS2_FILE" in err_, True)
rc_, err_, ud_ = create2(6, ["--creds-late", "--untrusted", MD + "/build.sh"])
check("creds2 main: a run without --creds2 has no creds2 key, no creds2 url, no job limit and no need-creds2", (rc_, "creds2_name" in json.load(open(MD + "/c2s6/ids.json")), "need-creds2" in ud_ or "creds2.d/get.cfg" in ud_, "timeout -k 30 10800" in ud_), (0, False, False, False))
c2f = MD + "/creds2.env"; open(c2f, "w").write("PS_REMOVE_TOKEN_ID=idfixture-zq7\nPS_REMOVE_TOKEN=tokfixture-creds2-zq7\n"); os.chmod(c2f, 0o600)  # gitleaks:allow (a planted fake)
open(MD + "/job-c2.sh", "w").write("echo tokfixture-creds2-zq7\n")
rc_, err_, ud_ = create2(7, LATE2, env={"BOX_CREDS2_FILE": c2f}, job="job-c2.sh")
check("creds2 main: a BOX_CREDS2_FILE value in the job script is REFUSED (SecretInUserData), nothing created (TM issue)", (rc_, MV.posted), ("secret", {}))
rc_, err_, ud_ = create2(8, LATE2, env={"BOX_CREDS2_FILE": c2f})
check("creds2 main: with a clean job the same BOX_CREDS2_FILE lets the create through, and no note about it", (rc_, "no BOX_CREDS2_FILE" in err_), (0, False))

# 10e. a fresh R2 key (box w7b): create waits, bounded, for HEAD <key>/keyprobe to read 404 before the reuse check, and refuses naming the key when it never does.
class SeqSt:
    def __init__(self, codes): self.codes, self.keys = list(codes), []
    def head(self, k): self.keys.append(k); return self.codes.pop(0) if len(self.codes) > 1 else self.codes[0]
class Clk:
    def __init__(self): self.t = 0.0; self.slept = []
    def now(self): return self.t
    def sleep(self, s): self.slept.append(s); self.t += s
_clk = Clk(); _sq = SeqSt([401, 401, 404])
check("fresh key: HEAD reads 401, 401, then 404: key_active_error waits (5 s polls) and returns None", (_real_kae(_sq, "box/r", 120, 5, _clk.sleep, _clk.now), _sq.keys, _clk.slept), (None, ["box/r/keyprobe"] * 3, [5, 5]))
_clk = Clk(); _sq = SeqSt([401])
check("fresh key RED: a key that never reads 404 returns the last status after about 120 s, never longer", (_real_kae(_sq, "box/r", 120, 5, _clk.sleep, _clk.now), 115 <= sum(_clk.slept) <= 120), (401, True))
_clk = Clk(); _sq = SeqSt([404])
check("fresh key control: a key that reads 404 at once waits for nothing", (_real_kae(_sq, "box/r", 120, 5, _clk.sleep, _clk.now), _clk.slept), (None, []))
box.key_active_error = lambda st, key, *a, **k: 401
os.environ.update(BOX_STATE_DIR=MD + "/state-fresh-key", BOX_OUTPUTS="summary.txt")
_n_created = len(MV.create_calls); _err = io.StringIO()
with contextlib.redirect_stderr(_err), contextlib.redirect_stdout(io.StringIO()):
    _rc = box.main(["box.py", "create", "run-fresh-key", MD + "/job.sh"])
box.key_active_error = lambda *a, **k: None
check("fresh key: create refuses (exit 3) naming the R2 key as not active and the last status, and creates nothing (not a 'used before' refusal)",
      (_rc, "R2 key is not active" in _err.getvalue(), "401" in _err.getvalue(), "used before" in _err.getvalue(), len(MV.create_calls) - _n_created, os.path.exists(MD + "/state-fresh-key/ids.json")), (3, True, True, False, 0, False))

os.environ.pop("BOX_OUTPUTS", None)  # the mutant copies inherit this environment: a leftover bad BOX_OUTPUTS made every copy refuse its create (and the control read RED)
box.key_active_error = _real_kae
box.run_markers = _real_rm  # N18: put main's function back (the cases above need the stub until here)
mvs.shutdown(); box.Vultr = _Vultr

tick("core checks to the s2 job scripts")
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
if not os.environ.get("BOX_NO_MUTANTS") and runs("s2"):
    s2t = os.path.join(HERE, "..", "..", "..", "tests", "plugins", "pc1202-s2", "s2-test.sh")
    RAN.append("s2")
    check("s2 job scripts: the static test exists", os.path.isfile(s2t), True)
    _rc, _so, _se = run_bounded(["bash", s2t], limit=int(os.environ.get("BOX_S2T_LIMIT_S", "900")))  # bounded, own process group (psa1206, #1807)
    class pr: returncode = 1 if _rc == "timeout" else _rc; stdout = _so; stderr = _se
    check("s2 job scripts: every rule holds and every planted violation is caught", (pr.returncode, "0 failing check(s)" in pr.stdout), (0, True))
if not os.environ.get("BOX_NO_MUTANTS") and runs("s2"):
    s2b = os.path.join(HERE, "..", "..", "..", "tests", "plugins", "pc1202-s2", "s2-behaviour-test.sh")
    check("s2 behaviour test: exists", os.path.isfile(s2b), True)
    # bounded and in its own process group (psa1206, #1807): this call had no limit, and the suite it runs shims tar and unzip and runs 20+
    # mutant copies, so a child that outlives it would hold the pipes and stall the step. A timeout here is a failed check.
    # The default is 3600 s. Measured in CI: on main aa6beb05 (run 47685065880) the suite took 2100 s (19:23:29 to 19:58:29); with the #1827 mutants it
    # ran 2345 s and the old 2400 s limit killed it (run 47700412372, printed "got [(1, False)]", no FAIL or STAYED line). Each mutant runs the whole suite
    # on a copy, so every new mutant added about 80 s; since #1847 each mutant targets the group of checks that covers its guard (s2-behaviour-test.sh, about 300 s for 185 mutants on 6 cores). The step has timeout-minutes 100 and the box-test watchdog is 5400 s, so 3600 s still fits.
    _rc, _so, _se = run_bounded(["bash", s2b] + MUT_ARGS, limit=int(os.environ.get("BOX_S2B_LIMIT_S", "3600")))
    class pr: returncode = 1 if _rc == "timeout" else _rc; stdout = _so; stderr = _se
    print("".join("S2 MUTANTS: %s\n" % l.strip() for l in _so.splitlines() if "(ran " in l or l.strip().startswith("mutants:")), end="", flush=True)  # the log says how many ran
    if MUT_ON: check("s2 behaviour test: it ran its mutants", inner_mutant_errs("s2", _so), [])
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
_h = _src[_src.index("def s2_reason"):_src.index('if not os.environ.get("BOX_NO_MUTANTS") and runs("s2"):\n    s2t')]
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
# 12. creds2 (#1972, TM-FR1208-BOX). Part 1: the user-data on stubs (the need-creds2 step on the box). Part 2: release2 and destroy against the fake S3.
# Limit, stated (as for the late tests above): stubs prove the shell logic and the ORDER, not cloud-init, R2 or a real curl.
PUTS2 = dict(PUTS); PUTS2["wants-creds2"] = "http://stub/put/wants-creds2"; PUTS2["creds2-read"] = "http://stub/put/creds2-read"
GET2U = "http://stub/get/creds2"
FAST2 = dict(FAST, job_timeout_s=5, creds2_polls=3, creds2_poll_s=0.05)
def late_ud2(job, tune=FAST2, secrets=(), deadline=None, build="true\n", outputs=("summary.txt",)):
    c2 = dict(get=GET2U, puts={"wants-creds2": PUTS2["wants-creds2"], "creds2-read": PUTS2["creds2-read"]}, deadline=int(time.time()) + 3600 if deadline is None else deadline)
    return box.build_userdata(job.replace("/root", "$STUB_ROOT"), PUTS2, GETU, secrets, late=True, untrusted=build, prep="echo prep\n", outputs=outputs, tune=tune, creds2=c2)
gets2 = lambda log: [l for l in log if l.startswith("GET creds2")]
N2 = "$STUB_ROOT/need-creds2"
J2_OK = "echo r1 > /root/out/summary.txt; /root/need-creds2 || exit 7; cp /root/creds2.env /root/saw2; echo ok >> /root/out/summary.txt\n"
lg, rc, R = run_ud(late_ud2(J2_OK))
check("creds2 happy: ends done", ("PUT done" in lg, "PUT FAILED" in lg, rc), (True, False, 0))
retry_lg, retry_rc, _ = run_ud(late_ud2(J2_OK), env={"STUB_PUT_403_ONCE": "wants-creds2 creds2-read"})
check("R2: the second creds markers retry a first 403",
      (retry_rc, retry_lg.count("403 wants-creds2"), retry_lg.count("403 creds2-read"), "PUT done" in retry_lg), (0, 1, 1, True))
check("creds2 happy: the order is build-done, creds-read, wants-creds2, GET creds2, creds2-read, done (TM 3)",
      [idx(lg, p) for p in ("PUT build-done", "PUT creds-read", "PUT wants-creds2", "GET creds2", "PUT creds2-read", "PUT done")] == sorted(idx(lg, p) or 9999 for p in ("PUT build-done", "PUT creds-read", "PUT wants-creds2", "GET creds2", "PUT creds2-read", "PUT done")), True)
check("creds2 happy: exactly one creds2 GET, through a part file, and the job read creds2.env", (gets2(lg), os.path.exists(R + "/root/saw2")), (["GET creds2 -> creds2.env.part"], True))  # gitleaks:allow (a planted fake)
check("creds2 happy: creds2.env, its part file and the url files are gone at the end (TM 17)", [os.path.exists(R + "/root/" + p) for p in ("creds2.env", "creds2.env.part", "creds2.d")], [False, False, False])  # gitleaks:allow (a planted fake)
check("creds2 happy: the first creds GET is still creds1 only, before build-done is acted on (the creds1 order is unchanged)", gets(lg), ["GET creds -> creds.env.part"])
# a second call refuses (TM 3)
# the first call finds no creds2 (the url files stay); a second call, which would succeed, must still be refused
lg, rc, R = run_ud(late_ud2("echo r1 > /root/out/summary.txt; /root/need-creds2; /root/need-creds2 && echo second-ok > /root/second-ok; true\n"), env={"STUB_CREDS2": "flaky"})
check("creds2 once: after a call that found nothing, a second need-creds2 call refuses: no second poll, no second marker", (os.path.exists(R + "/root/second-ok"), len(gets2(lg)), lg.count("PUT wants-creds2"), lg.count("PUT creds2-read")), (False, 3, 1, 0))
lg, rc, R = run_ud(late_ud2("echo r1 > /root/out/summary.txt; /root/need-creds2 || exit 7; /root/need-creds2 && echo second-ok > /root/second-ok; true\n"))
check("creds2 once: after a good call a second call refuses too, with no second GET and no second marker", (os.path.exists(R + "/root/second-ok"), gets2(lg), lg.count("PUT wants-creds2"), lg.count("PUT creds2-read")), (False, ["GET creds2 -> creds2.env.part"], 1, 1))  # gitleaks:allow (a planted fake)
# the key names are a fixed list, checked before the file is placed (TM 4)
lg, rc, R = run_ud(late_ud2(J2_OK), env={"STUB_CREDS2": "badkey"})
check("creds2 keys: a creds2 file with a key outside the list is refused: no creds2.env, no creds2-read marker, FAILED", (os.path.exists(R + "/root/creds2.env"), "PUT creds2-read" in lg, "PUT FAILED" in lg, "PUT done" in lg), (False, False, True, False))
check("creds2 keys: the refusal does not echo the file (the log names a line, not a value)", "badvalue-zq7" in (open(R + "/root/box.log").read() if os.path.exists(R + "/root/box.log") else ""), False)
for mode_, what_ in (("extra", "a creds2 file with the right two keys PLUS one more"), ("badvalue", "a creds2 value with a shell character")):
    lg, rc, R = run_ud(late_ud2(J2_OK), env={"STUB_CREDS2": mode_})
    check("creds2 keys: %s is refused: no creds2.env, no creds2-read, FAILED" % what_, (os.path.exists(R + "/root/creds2.env"), "PUT creds2-read" in lg, "PUT FAILED" in lg), (False, False, True))
lg, rc, R = run_ud(late_ud2(J2_OK), env={"STUB_CREDS2": "missing"})
check("creds2 never arrives: the job stops, FAILED, no creds2-read marker", (os.path.exists(R + "/root/saw2"), "PUT creds2-read" in lg, "PUT FAILED" in lg), (False, False, True))
# the job limit (TM 7): a job past its limit ends FAILED with no creds2 poll
lg, rc, R = run_ud(late_ud2("sleep 30; /root/need-creds2\n", tune=dict(FAST2, job_timeout_s=1)), limit=25)
check("creds2 job limit: a job past its limit is stopped, FAILED, with no wants-creds2 and no creds2 GET", ("PUT FAILED" in lg, "PUT done" in lg, "PUT wants-creds2" in lg, gets2(lg)), (True, False, False, []))
# the deadline (TM 8): past it, need-creds2 fails at once, no marker, no poll
lg, rc, R = run_ud(late_ud2(J2_OK, deadline=int(time.time()) - 10))
check("creds2 deadline: past the url's deadline need-creds2 fails at once: no wants-creds2, no GET, FAILED", ("PUT wants-creds2" in lg, gets2(lg), "PUT FAILED" in lg, "PUT done" in lg), (False, [], True, False))
# finish removes every creds2 file on every exit path (TM 17): the job fails AFTER creds2-read
lg, rc, R = run_ud(late_ud2("/root/need-creds2 || exit 7; cp /root/creds2.env /root/saw2; exit 5\n"))
check("creds2 finish: a job that fails after creds2-read leaves no creds2.env, part file or url file", (os.path.exists(R + "/root/saw2"), "PUT FAILED" in lg, [os.path.exists(R + "/root/" + p) for p in ("creds2.env", "creds2.env.part", "creds2.d", "creds.env")]), (True, True, [False, False, False, False]))  # gitleaks:allow (a planted fake)
# no url reaches the job's environment or an argv (TM 3); the url files are 0600
lg, rc, R = run_ud(late_ud2("env > /root/job.env; echo r > /root/out/summary.txt; /root/need-creds2 || exit 7\n"))
_env = open(R + "/root/job.env").read() if os.path.exists(R + "/root/job.env") else "no env file"
check("creds2 urls: no creds2 url in the job's environment", ("stub/get/creds2" in _env, "put/wants-creds2" in _env, "put/creds2-read" in _env, "job.env" in _env or len(_env) > 10), (False, False, False, True))
check("creds2 urls: no creds2 url in any curl argv, and each goes through curl -K on a 0600 file", (any(u in l for l in lg if l.startswith("ARGV") for u in ("stub/get/creds2", "put/wants-creds2", "put/creds2-read")), lg.count("CFGMODE -rw-------") >= 4), (False, True))
# the wall sweep still runs with creds2 in the user-data, and no creds2 url or file sits outside /root (TM 6)
_ud = late_ud2(J2_OK)
check("creds2 wall: the pfjob sweep and the three wall checks are still in the user-data, before the build", all(p in _ud for p in ("runuser -u pfjob -- grep -rIl X-Amz-Signature", "pfjob reads the user-data", "pfjob reaches the metadata service")) and _ud.index("pfjob can read a copy of a signed url") < _ud.index("runuser -u pfjob -- bash /home/pfjob/build.sh"), True)
lg, rc, R = run_ud(_ud)
_out = subprocess.run(["grep", "-rIl", "-e", "stub/get/creds2", "-e", "put/wants-creds2", "-e", "put/creds2-read", R, "--exclude-dir=root", "--exclude=ud.sh"], capture_output=True, text=True).stdout
check("creds2 wall: no file outside /root holds a creds2 url after a full run", _out.strip(), "")
lg, rc, R = run_ud(_ud, env={"STUB_SWEEP": "hit"})
check("creds2 wall: the sweep as pfjob still stops a box that leaks a signed url (FAILED, the build never runs)", ("runuser build" in lg, "PUT FAILED" in lg), (False, True))
# a creds2 value in the user-data or job is refused (SecretInUserData)
try:
    late_ud2("echo tokfixture-creds2-zq7\n", secrets=["tokfixture-creds2-zq7"]); got = "built"
except box.SecretInUserData: got = "refused"
check("creds2 secret: a creds2 value in the job script is refused", got, "refused")
# creds2 requires late
try:
    box.build_userdata("true\n", PUTS2, GETU, [], creds2=dict(get=GET2U, puts={}, deadline=1)); got = "built"
except ValueError: got = "refused"
check("creds2 late: build_userdata refuses creds2 without a late run (the order assumes build-done)", got, "refused")
# the keys of a creds file (TM 14), pure functions
check("keys: creds2_keys_error accepts exactly the creds2 list", box.keys_error("PS_REMOVE_TOKEN_ID=a\nPS_REMOVE_TOKEN=b\n", box.CREDS2_KEYS), None)
check("keys: a key outside the list is named by LINE number", "line 2" in (box.keys_error("PS_REMOVE_TOKEN_ID=a\nCLOUDFLARE_API_TOKEN=secretvalue-zq7\n", box.CREDS2_KEYS) or ""), True)
check("keys: the refusal does not hold the value", "secretvalue-zq7" in (box.keys_error("PS_REMOVE_TOKEN_ID=a\nCLOUDFLARE_API_TOKEN=secretvalue-zq7\n", box.CREDS2_KEYS) or ""), False)
check("keys: a bare line that is not KEY=value is refused without echo", ("bare-secret-zq7" in (box.keys_error("bare-secret-zq7\n", box.CREDS2_KEYS) or ""), box.keys_error("bare-secret-zq7\n", box.CREDS2_KEYS) is None), (False, False))
check("keys: a missing key and a repeated key are refused", (box.keys_error("PS_REMOVE_TOKEN_ID=a\n", box.CREDS2_KEYS) is None, box.keys_error("PS_REMOVE_TOKEN_ID=a\nPS_REMOVE_TOKEN_ID=a\nPS_REMOVE_TOKEN=b\n", box.CREDS2_KEYS) is None), (False, False))

# review fix: `release` must catch a creds2 key written with spaces around = (ernst follow-up), through the pure function and through release()
check("keys: holds_keys finds a creds2 key with spaces around =, and with export", (box.holds_keys("A=1\nPS_REMOVE_TOKEN = x\n", box.CREDS2_KEYS), box.holds_keys("export PS_REMOVE_TOKEN_ID  =x\n", box.CREDS2_KEYS), box.holds_keys("PS_REMOVE_TOKENX=1\nOK = 1\n", box.CREDS2_KEYS)), (2, 1, None))
# review fix (ernst TM 4, BLOCKER): the remove token lives only INSIDE remove_and_read. The function is run from job.sh's own text under bash with stub site and pscale.
def job_fn(text):
    i = text.index("remove_and_read() ")
    j = min(k for k in (text.find("\n}\n", i), text.find("\n)\n", i)) if k != -1) + 3
    return text[i:j]
def remove_env_run(fn_text):
    """Run the function text in a bash with creds1 exported, a creds2 file and stub site and pscale. Returns (rc, what the stub site saw, the shell's env after)."""
    D = tempfile.mkdtemp(); TEMPS.append(D); os.makedirs(D + "/deploy/wfp"); os.makedirs(D + "/bin")
    open(D + "/creds2.env", "w").write("PS_REMOVE_TOKEN_ID=idrm-zq7\nPS_REMOVE_TOKEN=tokrm-zq7\n")  # gitleaks:allow (a planted fake)
    for n_, body in (("deploy/wfp/site", 'echo "SAW $PLANETSCALE_SERVICE_TOKEN $DELETE_DATABASE" >> %s/saw.txt' % D), ("bin/pscale", 'echo not_found; exit 2')):
        open(D + "/" + n_, "w").write("#!/bin/bash\n" + body + "\n"); os.chmod(D + "/" + n_, 0o755)
    open(D + "/h.sh", "w").write("set -euo pipefail\ncd %s; pg_guard_wfp() { echo guard >> %s/guard.txt; }\nPATH=%s/bin:$PATH; RT=%s; SITE=s1; PSCALE_ORG=o1; DELETE_DATABASE=s1\nexport PLANETSCALE_SERVICE_TOKEN_ID=idcr-zq7 PLANETSCALE_SERVICE_TOKEN=tokcr-zq7\n%s\nrc=0; remove_and_read > out.txt 2>&1 || rc=$?\necho \"rc $rc\" > rc.txt\nenv > after.env\n" % (D, D, D, D, fn_text))  # gitleaks:allow (planted fakes)
    subprocess.run([BASH, D + "/h.sh"], capture_output=True, timeout=60)
    rd = lambda n_: open(D + "/" + n_).read() if os.path.exists(D + "/" + n_) else ""
    # pg_guard_wfp above is a stand-in for tests/prod-guard.sh (the job calls it in the remove subshell, #2067; prod-guard-test.sh tests the real one). Without it the function exits 1 on command-not-found before the site is called.
    remove_env_run.guard_calls = len(rd("guard.txt").split())
    return rd("rc.txt").strip(), rd("saw.txt"), rd("after.env")
_fn = job_fn(_job_text) if "_job_text" in globals() else job_fn(open(os.path.join(HERE, "..", "jobs", "fr1208-proof", "job.sh")).read())
_rc, _saw, _after = remove_env_run(_fn)
check("creds2 scope: the remove runs with the remove token (positive control: the stub site saw it) and the database constant", (_rc, _saw.strip()), ("rc 0", "SAW tokrm-zq7 s1"))
check("creds2 scope: the remove calls the harness guard once, inside the subshell, before the write (#2067)", remove_env_run.guard_calls, 1)
check("creds2 scope: after the remove the shell's environment holds NO remove token and NO creds2 name (TM 4)", ("tokrm-zq7" in _after, "idrm-zq7" in _after, "PS_REMOVE_TOKEN" in _after), (False, False, False))
check("creds2 scope: the create token is still the shell's own after the remove (the subshell did not rewrite it)", ("PLANETSCALE_SERVICE_TOKEN=tokcr-zq7" in _after), True)
_brace = _fn.replace("remove_and_read() (", "remove_and_read() {", 1).rstrip()
_brace = (_brace[:-1] + "}" if _brace.endswith(")") else _brace) + "\n"
_rc, _saw, _after = remove_env_run(_brace)
check("creds2 scope: a brace body (the old shape) leaves the token in the shell, so this test can go red", ("tokrm-zq7" in _after, "PLANETSCALE_SERVICE_TOKEN=tokrm-zq7" in _after), (True, True))

# fr1982: finalize must not end early (the findings.txt loop, grep | sort | sed under set -euo pipefail, ended the trap with rc 1 and shipped nothing). The REAL finalize text runs under the job's own shell options with the real scan.py and redact.py.
def job_finalize(text):
    i = text.index("finalize() {\n"); j = text.index("\n}\n", i) + 3
    return text[i:j]
_fin_job = _job_text if "_job_text" in globals() else open(os.path.join(HERE, "..", "jobs", "fr1208-proof", "job.sh")).read()
_fin = job_finalize(_fin_job)
# #2034/#2035: finalize reads pfjob's work dir through pfjob_file, so the harness carries the REAL helper line and a HOMEJ of its own
_pfjob_file = next(l_ for l_ in _fin_job.splitlines() if l_.startswith("pfjob_file() {"))
def finalize_run(fin_text, steps, token=True, diag=None, members=None, command_shim="", stop_lines=None):
    """Runs fin_text as the EXIT trap of a job under set -euo pipefail whose last act is exit 22. steps: {file name: text}. diag: None, "plain" (a root
    diag file and a pfjob dev-a.log) or "linked" (pfjob's diag is a link to a directory root must not read). members: a list the out.tgz member names go into.
    Returns (rc, listing of /root/out, findings.txt from out.tgz or '')."""
    D = os.path.realpath(tempfile.mkdtemp()); TEMPS.append(D)   # realpath: macOS /var is a link, and pfjob_file refuses any link on the path
    for d_ in ("pf/tests", "out", "stage", "pfjob"): os.makedirs(D + "/" + d_)
    if diag:
        os.makedirs(D + "/diag"); open(D + "/diag/mem.log", "w").write("00:00:01 avail 900\n")
        if diag == "plain":
            os.makedirs(D + "/pfjob/diag"); open(D + "/pfjob/diag/dev-a.log", "w").write("dev line\n")
        else:
            os.makedirs(D + "/elsewhere"); open(D + "/elsewhere/dev-a.log", "w").write("not pfjob's to give\n"); open(D + "/elsewhere/mem.log", "w").write("forged\n")
            os.symlink(D + "/elsewhere", D + "/pfjob/diag")
    shutil.copytree(os.path.join(HERE, "..", "..", "..", "tests", "conformance"), D + "/pf/tests/conformance", ignore=shutil.ignore_patterns("__pycache__"))
    open(D + "/creds.env", "w").write(("CLOUDFLARE_API_TOKEN=cfzq7fakevalue-zq7\n" if token else "A=1\n"))  # gitleaks:allow (a planted fake)
    open(D + "/creds2.env", "w").write("")
    h = ("set -euo pipefail\nRT=%s; OUT=$RT/out; O=$RT/stage; PFD=$RT/pf; RAW=$RT/job.raw; HOMEJ=$RT/pfjob; FAILED_STEP=''\n%s: > $RAW; : > $RT/vals.extra\nlog() { echo \"$*\"; }\n%s\n%s\ntrap finalize EXIT\n" % (D, ('export CLOUDFLARE_API_TOKEN=cfzq7fakevalue-zq7; ' if token else ''), _pfjob_file, fin_text))  # gitleaks:allow (a planted fake)
    h += command_shim + "\n"
    for n_, t_ in steps.items(): h += "printf '%%s\\n' %s > $O/%s\n" % (shlex.quote(t_), n_)
    h += "FAILED_STEP='2 b'; exit 22\n"
    open(D + "/h.sh", "w").write(h)
    p = subprocess.run([BASH, D + "/h.sh"], capture_output=True, timeout=120)
    out_l = sorted(os.listdir(D + "/out")); fnd = ""
    if "out.tgz" in out_l:
        import tarfile
        with tarfile.open(D + "/out/out.tgz") as tf_:
            for m_ in tf_.getmembers():
                if m_.name.endswith("findings.txt"): fnd = tf_.extractfile(m_).read().decode("utf-8", "replace")
                if members is not None and m_.isfile(): members.append((m_.name.lstrip("./"), tf_.extractfile(m_).read().decode("utf-8", "replace")))
    if stop_lines is not None and "STOP.txt" in out_l:
        with open(D + "/out/STOP.txt") as stop:
            stop_lines.extend(stop.read().splitlines())
    return p.returncode, out_l, fnd
_steps = {"step-01-a.log": "up.sh: bogustool: command not found", "step-02-b.log": "ok line, nothing missing here"}
_rc, _ls, _fnd = finalize_run(_fin, _steps)
check("finalize: after a failing step whose LAST step file has no 'command not found' line, the job rc is 22 and out.tgz is in /root/out", (_rc, "out.tgz" in _ls, "STOP.txt" in _ls), (22, True, True))
check("finalize: findings.txt names the tool the first step file lacked (positive control for the findings loop)", "needs bogustool" in _fnd, True)
_rc, _ls, _ = finalize_run(_fin, _steps, token=False)
check("finalize: a stage that fails (gather has no CLOUDFLARE_API_TOKEN) leaves STOP.txt and no out.tgz in /root/out, rc 22 or more", (_rc >= 22, _ls), (True, ["STOP.txt"]))
# #2034/#2035 F1: root's memwatch record and pfjob's ONE fixed file ship in diag/; a pfjob diag that is a link ships neither its files nor a forged memwatch record
_stops = []
_rc, _ls, _ = finalize_run(_fin, _steps, stop_lines=_stops,
    command_shim='mv() { if [ "$1" = "$RT/out.tgz.tmp" ]; then return 1; fi; command mv "$@"; }')
check("#1986: a failed final move keeps the failing step and ships no archive",
      (_rc, "out.tgz" in _ls, any("at step 2 b" in line for line in _stops),
       "STOPPED: the final move of out.tgz failed" in _stops), (22, False, True, True))
_members = []
_rc, _ls, _ = finalize_run(_fin, _steps, members=_members,
    command_shim='cp() { if [ "$1" = "$RAW" ]; then return 1; fi; command cp "$@"; }')
check("#1986: the archive names a job log that could not be copied",
      (_rc, "out.tgz" in _ls, "job.log" in dict(_members), "missing job.log" in dict(_members).get("STOP.txt", "")),
      (22, True, False, True))
_stops = []
_rc, _ls, _ = finalize_run(_fin, _steps, stop_lines=_stops,
    command_shim='mv() { if [ "${1##*/}" = job.log ]; then return 1; fi; command mv "$@"; }')
check("#1986: the output names an extracted file that could not be moved",
      (_rc, "out.tgz" in _ls, "job.log" in _ls, "STOPPED: could not move job.log into the output" in _stops),
      (22, True, False, True))
_m = []; _rc, _ls, _ = finalize_run(_fin, _steps, diag="plain", members=_m); _md = dict(_m)
check("finalize diag: the root memwatch record and pfjob's dev-a.log (as pfjob-dev-a.log) ship in out.tgz, rc 22", (_rc, "out.tgz" in _ls, _md.get("diag/mem.log"), _md.get("diag/pfjob-dev-a.log"), "diag/end.txt" in _md), (22, True, "00:00:01 avail 900\n", "dev line\n", True))
_m = []; _rc, _ls, _ = finalize_run(_fin, _steps, diag="linked", members=_m); _md = dict(_m)
check("finalize diag: a pfjob diag that is a LINK is not read, and root's memwatch record is not replaced (F1)", (_rc, "out.tgz" in _ls, "diag/pfjob-dev-a.log" in _md, _md.get("diag/mem.log"), [n_ for n_, v_ in _m if "not pfjob" in v_ or "forged" in v_]), (22, True, False, "00:00:01 avail 900\n", []))

# Part 2: release2 and destroy against the fake S3.
T3 = tempfile.mkdtemp(); TEMPS.append(T3); pf3 = os.path.join(T3, "port")
fs3 = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "..", "..", "..", "deploy", "wfp", "tests", "fake-s3.py"), pf3])
try:
    for _ in range(50):
        if os.path.exists(pf3) and open(pf3).read().strip(): break
        time.sleep(0.1)
    st3 = box.S3("http://127.0.0.1:%s" % open(pf3).read().strip(), "bkt", "kid", "sec")
    SD = tempfile.mkdtemp(); TEMPS.append(SD)
    class FakeApi:
        def __init__(self, status=200, inst=None): self.status, self.inst = status, inst if inst is not None else {"id": "iX", "status": "active", "power_status": "running"}
        def call(self, method, path): return self.status, ({"instance": self.inst} if self.status == 200 else {})
    GOOD = {"build-done": 1, "creds-read": 1, "wants-creds2": 1}
    ALLM = ("build-done", "creds-read", "wants-creds2", "creds2-read", "FAILED", "done")
    def m2(run, **m):
        for k in ALLM: st3.delete("%s/%s" % (run, k))
        for k, v in dict(GOOD, **m).items():
            if v: st3.put("%s/%s" % (run, k), b"t")
    C2 = b"PS_REMOVE_TOKEN_ID=idfixture\nPS_REMOVE_TOKEN=tokfixture\n"
    def rel2(run, data=C2, api=None, **kw):
        kw.setdefault("wait_s", 0.3); kw.setdefault("poll_s", 0.05); kw.setdefault("creds_name", "creds2-ab.env")  # gitleaks:allow (a planted fake)
        return box.release2(st3, run, data, api or FakeApi(), "iX", SD, **kw)
    def box_reads2(run, delay=0.2, then="creds2-read"):
        def go():
            time.sleep(delay)
            import urllib.request
            urllib.request.urlopen(st3.presign("GET", run + "/creds2-ab.env", 60)).read()
            urllib.request.urlopen(urllib.request.Request(st3.presign("PUT", run + "/" + then, 60), data=b"t", method="PUT"))
        threading.Thread(target=go, daemon=True).start()
    # the gate (TM 10): each of the six reads alone turns release2 away, and NOTHING is put
    for what, flip in (("build-done absent", {"build-done": 0}), ("creds-read absent (creds1 was never read)", {"creds-read": 0}), ("wants-creds2 absent (the box has not asked)", {"wants-creds2": 0}),
                       ("creds2-read present (one shot: a second release2)", {"creds2-read": 1}), ("FAILED present", {"FAILED": 1}), ("done present", {"done": 1})):
        m2("rg", **flip); r = rel2("rg")
        check("release2 gate: REFUSES with %s, puts nothing" % what, (r["ok"], r["put"], "refused" in r, st3.head("rg/creds2-ab.env")), (False, None, True, 404))
    # an unreadable marker (the S3 does not answer) is not a 404: fail closed
    class DownSt(box.S3):
        def head(self, k): return 0
    r = box.release2(DownSt(st3.ep, "bkt", "kid", "sec"), "rg", C2, FakeApi(), "iX", SD, wait_s=0.2, poll_s=0.05, creds_name="creds2-ab.env")  # gitleaks:allow (a planted fake)
    check("release2 gate: a marker that cannot be read (no answer) refuses, puts nothing", (r["ok"], r["put"], st3.head("rg/creds2-ab.env")), (False, None, 404))
    # the instance is read from the Vultr API (TM 11)
    for what, api in (("the API does not answer", FakeApi(status=500)), ("the instance is gone (404)", FakeApi(status=404)), ("the instance is stopped", FakeApi(inst={"id": "iX", "status": "active", "power_status": "stopped"})),
                      ("the instance is pending", FakeApi(inst={"id": "iX", "status": "pending", "power_status": "running"})), ("another id comes back", FakeApi(inst={"id": "other", "status": "active", "power_status": "running"}))):
        m2("ri"); r = rel2("ri", api=api)
        check("release2 instance: REFUSES when %s, puts nothing" % what, (r["ok"], r["put"], "refused" in r, st3.head("ri/creds2-ab.env")), (False, None, True, 404))
    # destroy leaves a flag; release and release2 refuse when it is there (TM 11)
    open(os.path.join(SD, "destroyed"), "w").write("t")
    m2("rd"); r = rel2("rd")
    check("release2 destroyed: refuses when destroy has run (the destroyed flag), puts nothing", (r["ok"], r["put"], "refused" in r, st3.head("rd/creds2-ab.env")), (False, None, True, 404))
    m2("rd", **{"creds-read": 0}); st3.delete("rd/creds-read")
    r = box.release(st3, "rd", b"CLOUDFLARE_API_TOKEN=x\n", wait_s=0.2, poll_s=0.05, late=True, state_dir=SD)
    check("release destroyed: release refuses too when the flag is there", (r["ok"], r["put"], "refused" in r), (False, None, True))
    os.remove(os.path.join(SD, "destroyed"))
    # the happy path: the box reads the object, writes creds2-read; the delete and the 404 read-back follow. Only the creds2 key is written (TM 14).
    m2("rh"); seen = {}
    def watch():
        time.sleep(0.1); seen["c2"] = st3.head("rh/creds2-ab.env"); seen["c1"] = st3.head("rh/creds-ab.env"); seen["c1plain"] = st3.head("rh/creds.env")
    threading.Thread(target=watch, daemon=True).start(); box_reads2("rh")
    r = rel2("rh", wait_s=5)
    check("release2: with every gate open it puts, the box reads, and ok comes only with the read AND the 404 after", (r["ok"], r["put"], r["read"], r["head_after"], st3.head("rh/creds2-ab.env")), (True, 200, True, 404, 404))
    check("release2: it puts at the creds2 key ONLY, never at a creds1 key (TM 14)", (seen.get("c2"), seen.get("c1"), seen.get("c1plain")), (200, 404, 404))
    # object left in place: fails (the guard can go red)
    m2("rl"); box_reads2("rl")
    r = rel2("rl", wait_s=5, _skip_delete_for_test=True)
    check("release2: the creds2 object LEFT IN PLACE fails the release", (r["ok"], r["head_after"]), (False, 200))
    st3.delete("rl/creds2-ab.env")
    # no read marker in time: deleted anyway, reported unread
    m2("rn"); r = rel2("rn")
    check("release2: no creds2-read in time: the object is deleted anyway and ok is False", (r["read"], r["head_after"], r["ok"]), (False, 404, False))
    # the wait loop stops on a terminal marker and deletes at once (TM 12)
    for term in ("FAILED", "done"):
        m2("rw"); threading.Thread(target=lambda t=term: (time.sleep(0.25), st3.put("rw/" + t, b"t")), daemon=True).start()
        _t0 = time.time(); r = rel2("rw", wait_s=20, poll_s=0.05); _dt = time.time() - _t0
        check("release2 wait: %s written after the put STOPS the wait and deletes the object (not a 20 s wait)" % term, (r["ok"], r["read"], r.get("stopped"), _dt < 8, st3.head("rw/creds2-ab.env")), (False, False, term, True, 404))
    # Ctrl-C while waiting: the delete is in a finally (TM 13)
    class Boom2(box.S3):  # Ctrl-C only AFTER the put, while the object is in R2
        putdone = False
        def put(self, key, data):
            r_ = super().put(key, data); self.putdone = True; return r_
        def head(self, key):
            if key.endswith("creds2-read") and self.putdone: raise KeyboardInterrupt
            return super().head(key)
    b2 = Boom2(st3.ep, "bkt", "kid", "sec"); m2("rb")
    try:
        box.release2(b2, "rb", C2, FakeApi(), "iX", SD, wait_s=5, poll_s=0.05, creds_name="creds2-ab.env"); got = "returned"  # gitleaks:allow (a planted fake)
    except KeyboardInterrupt: got = "interrupted"
    check("release2: Ctrl-C while waiting is raised AND the creds2 object reads 404 (TM 13)", (got, st3.head("rb/creds2-ab.env")), ("interrupted", 404))
    # the file's key names (TM 14): release2 takes only the creds2 list; release takes none of it
    m2("rk"); r = rel2("rk", data=b"PS_REMOVE_TOKEN_ID=a\nCLOUDFLARE_API_TOKEN=secretvalue-zq7\n")
    check("release2 keys: a file with a key outside the creds2 list is refused, nothing put, no value in the reason", (r["ok"], r["put"], "refused" in r, "secretvalue-zq7" in str(r)), (False, None, True, False))
    m2("rk"); r = rel2("rk", data=b"PS_REMOVE_TOKEN_ID=a\n")
    check("release2 keys: a file that lacks a creds2 key is refused too", (r["ok"], r["put"]), (False, None))
    st3.delete("rk/creds-read"); st3.put("rk/build-done", b"t")
    r = box.release(st3, "rk", b"CLOUDFLARE_API_TOKEN=x\nPS_REMOVE_TOKEN=secretvalue-zq7\n", wait_s=0.2, poll_s=0.05, late=True, creds_name="creds-ab.env")
    check("release keys: a creds1 file that holds a creds2 key is refused (the delete token cannot go to the box for the whole run), nothing put", (r["ok"], r["put"], "refused" in r, "secretvalue-zq7" in str(r), st3.head("rk/creds-ab.env")), (False, None, True, False, 404))
    r = box.release(st3, "rk", b"CLOUDFLARE_API_TOKEN=x\nPS_REMOVE_TOKEN = secretvalue-zq7\n", wait_s=0.2, poll_s=0.05, late=True, creds_name="creds-ab.env")
    check("release keys: a creds2 key written with spaces around = is refused too, nothing put, no value in the reason (ernst follow-up)", (r["ok"], r["put"], "refused" in r, "secretvalue-zq7" in str(r), st3.head("rk/creds-ab.env")), (False, None, True, False, 404))
    # destroy reads the creds2 object, deletes it, fails unless 404 (TM 16)
    st3.put("rx/creds2-zz.env", b"K=v")
    state3 = {"instances": {"i7": "x"}, "firewalls": {"f7"}}
    class V3(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def j(self, code, obj):
            b = json.dumps(obj).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
        def do_DELETE(self):
            p = self.path.split("?")[0]
            if p.startswith("/v2/instances/"): state3["instances"].pop(p.rsplit("/", 1)[1], None)
            else: state3["firewalls"].discard(p.rsplit("/", 1)[1])
            self.send_response(204); self.end_headers()
        def do_GET(self):
            p = self.path.split("?")[0]
            if p == "/v2/instances": self.j(200, {"instances": [{"id": k} for k in state3["instances"]]})
            elif p == "/v2/firewalls": self.j(200, {"firewall_groups": [{"id": f} for f in state3["firewalls"]]})
            else: self.j(404, {})
    s3 = http.server.HTTPServer(("127.0.0.1", 0), V3); threading.Thread(target=s3.serve_forever, daemon=True).start()
    a3 = box.Vultr("k", base="http://127.0.0.1:%d/v2" % s3.server_port)
    d = box.destroy(a3, "i7", "f7", settle_s=0, st=st3, creds_key="rx/creds-none.env", creds2_key="rx/creds2-zz.env")
    check("creds2 destroy: finds the creds2 object, deletes it, reads 404, and is ok (TM 16)", (d["creds2_found"], d["creds2_left"], d["ok"], st3.head("rx/creds2-zz.env")), (True, False, True, 404))
    class NoDel(box.S3):
        def delete(self, key): return 204 if key.endswith("creds2-zz.env") else super().delete(key)
    st3.put("rx/creds2-zz.env", b"K=v"); state3["instances"]["i7"] = "x"; state3["firewalls"].add("f7")
    d = box.destroy(a3, "i7", "f7", settle_s=0, st=NoDel(st3.ep, "bkt", "kid", "sec"), creds_key="rx/creds-none.env", creds2_key="rx/creds2-zz.env")
    check("creds2 destroy: a creds2 object that stays FAILS the destroy", (d["creds2_left"], d["ok"]), (True, False))
    st3.delete("rx/creds2-zz.env")
    d = box.destroy(a3, "i7", "f7", settle_s=0, st=st3, creds_key="rx/creds-none.env", creds2_key="rx/creds2-zz.env")
    check("creds2 destroy: no creds2 object: not found and ok", (d["creds2_found"], d["ok"]), (False, True))
    # main: destroy writes the flag first (even if the delete then fails), release2 and release refuse after it
    _Vultr2 = box.Vultr; box.Vultr = lambda key: _Vultr2(key, base="http://127.0.0.1:%d/v2" % s3.server_port)
    _env_s3b = box._env_s3; box._env_s3 = lambda: st3
    os.environ.update(BOX_R2_ENDPOINT="x", BOX_R2_BUCKET="bkt", BOX_R2_KEY_ID="k", BOX_R2_SECRET="s", VULTR_API_KEY="fixture-vultr-secret", BOX_STATE_DIR=SD + "/mainrun")
    os.makedirs(SD + "/mainrun", exist_ok=True)
    json.dump({"instance": "i8", "firewall": "f8", "late": True, "creds_name": "creds-mm.env", "creds2_name": "creds2-mm.env", "creds2_wait_s": 1260}, open(SD + "/mainrun/ids.json", "w"))
    c2file = SD + "/c2.env"; open(c2file, "wb").write(C2)
    st3.put("box/mainrun/creds2-mm.env", b"K=v")
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        rcd = box.main(["box.py", "destroy", "mainrun"])
    check("creds2 main: destroy reads the creds2 object of ids.json, deletes it and reads 404 (TM 16)", (rcd, st3.head("box/mainrun/creds2-mm.env")), (0, 404))
    check("creds2 main: destroy writes the destroyed flag", os.path.exists(SD + "/mainrun/destroyed"), True)
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        rc_r2 = box.main(["box.py", "release2", "mainrun", c2file])
    check("creds2 main: release2 after destroy refuses (exit 1), nothing put", (rc_r2, st3.head("box/mainrun/creds2-mm.env")), (1, 404))
    box.Vultr = _Vultr2; box._env_s3 = _env_s3b
    s3.shutdown()
finally:
    fs3.terminate(); fs3.wait()

# 12b. the run-3 job scripts (tools/box/jobs/fr1208-proof): static rules from TM-FR1208-BOX and the lead's rulings, each run against a planted violation that must be caught.
JD = os.path.join(HERE, "..", "jobs", "fr1208-proof")
def proof_rules(job, prep, untrusted):
    """The rule names the three scripts break (an empty list is clean)."""
    bad = []
    if not re.search(r"^DELETE_DATABASE=__SITE__$", job, re.M): bad.append("DELETE_DATABASE is not a constant of the job text (TM 5)")
    if re.search(r"planetscale\.json|_build/", "\n".join(l for l in job.splitlines() if not l.lstrip().startswith("#"))): bad.append("the job reads recorded state on the box (TM 5)")
    if re.search(r"set -x|set -[a-z]*x", job + prep + untrusted): bad.append("set -x")
    order = ["onboarding", "stage-b", "up", "stage-a", "site-add", "doctor-1", "wait-180", "doctor-2", "wp-checks", "need-creds2", "site-remove", "second-remove", "down", "readbacks"]
    pos = [job.find("\nstep %s " % n) for n in order]
    if -1 in pos or pos != sorted(pos): bad.append("the steps are not all there in the ruled order (second remove BEFORE down.sh, #1939)")
    if "env BUILD=0 SITES=none ./deploy/wfp/up.sh" not in job or "env BUILD=0 KIND=a WOO_ACTIVE=1 ONBOARD_ENV=onboard.env ./deploy/wfp/site add" not in job: bad.append("up.sh and site add are not run as ruled, with BUILD=0 (TM 1)")
    if "\nremove_and_read() (" not in job: bad.append("remove_and_read is not a subshell body: the remove token would stay in the job shell (TM 4)")
    if len(re.findall(r'\. "\$RT/creds2\.env"', job)) != 1: bad.append("the creds2 file is sourced outside the one remove subshell (TM 4)")
    if re.search(r"export PS_REMOVE|PS_REMOVE_TOKEN[^\n]*>>? *\"?\$RT/(vals|creds)\.env", job.replace("export PLANETSCALE_SERVICE_TOKEN_ID=$PS_REMOVE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_REMOVE_TOKEN", "")): bad.append("a creds2 value is exported or written to the job env")
    if re.search(r"\bdate\b(?! -u)", re.sub(r"#[^\n]*|echo \"[^\"]*\"", "", job)): bad.append("a local-time date call (UTC or epoch seconds only)")
    if "delete_databases" in job.replace("NO organization delete_databases", ""): bad.append("the job asks for organization delete access")
    inst = re.findall(r"apt-get install -yq ([^>\n]*)", prep)
    if inst != ["git curl zip unzip lsof python3 gnupg ", "nodejs ", "terraform "] and [i.strip() for i in inst] != ["git curl zip unzip lsof python3 gnupg", "nodejs", "terraform"]: bad.append("prep installs something the docs do not name")
    if re.search(r"(?:^|[;&|(`]|\bdo\b|\bthen\b)\s*curl (?!-q )", "\n".join(l for l in (job + "\n" + prep + "\n" + untrusted).splitlines() if not l.lstrip().startswith("#")), re.M): bad.append("a curl without -q first (deploy/tests/curl-q-test.sh)")
    wp = job[job.find("<<'PY'"):job.find("\nPY\n", job.find("<<'PY'"))] if "<<'PY'" in job else ""
    n_req = 0
    for m_ in re.finditer(r"urllib\.request\.Request\(", wp):
        i_, depth = m_.end(), 1
        while i_ < len(wp) and depth: depth += {"(": 1, ")": -1}.get(wp[i_], 0); i_ += 1
        n_req += 1
        if '"User-Agent": UA' not in wp[m_.start():i_]: bad.append("a urllib Request in wpcheck.py has no User-Agent (Cloudflare answers 403 error 1010 to Python's default)")
    if n_req < 2 or not re.search(r'^UA = "pf-fr1208-proof/1"(?:\s+#.*)?$', wp, re.M): bad.append("wpcheck.py has no single UA constant or fewer than two requests")
    if re.search(r"\.open\((?!urllib\.request\.Request\()|urlopen\(", wp): bad.append("wpcheck.py opens a url without a Request that carries the User-Agent")
    if "git clone" not in untrusted or "build_dosql" not in untrusted or "build_a" not in untrusted: bad.append("untrusted does not clone and build both")
    if "tfr shared init" not in "\n".join(l for l in prep.splitlines() if not l.lstrip().startswith("#")): bad.append("prep does not fetch the Terraform providers (TM 2)")
    return bad
import re
_job, _prep, _unt = (open(os.path.join(JD, n)).read() for n in ("job.sh", "prep.sh", "untrusted.sh"))
check("proof scripts: every rule holds for the three scripts", proof_rules(_job, _prep, _unt), [])
for n in ("job.sh", "prep.sh", "untrusted.sh"):
    check("proof scripts: %s parses (bash -n)" % n, subprocess.run([BASH, "-n", os.path.join(JD, n)], capture_output=True).returncode, 0)
for what, args in (("DELETE_DATABASE read from state", (_job.replace("DELETE_DATABASE=__SITE__", "DELETE_DATABASE=$(sed -n 1p _build/planetscale.json)"), _prep, _unt)),
                   ("down.sh before the second remove", (_job.replace("\nstep second-remove second_remove\n", "\n").replace("\nstep down ./deploy/wfp/down.sh\n", "\nstep down ./deploy/wfp/down.sh\nstep second-remove second_remove\n"), _prep, _unt)),
                   ("up.sh without BUILD=0", (_job.replace("env BUILD=0 SITES=none", "env SITES=none"), _prep, _unt)),
                   ("remove_and_read as a brace body", (_job.replace("\nremove_and_read() (", "\nremove_and_read() {"), _prep, _unt)),
                   ("a bare curl in prep", (_job, _prep.replace("curl -q -fsSL", "curl -fsSL", 1), _unt)),
                   ("creds2 sourced twice", (_job + '\n. "$RT/creds2.env"\n', _prep, _unt)),
                   ("a local date call", (_job + "\nT=$(date +%s)\n", _prep, _unt)),
                   ("set -x", (_job.replace("set -euo pipefail", "set -euxo pipefail", 1), _prep, _unt)),
                   ("org delete access", (_job + "\n# add-access delete_databases\n", _prep, _unt)),
                   ("an extra prep install", (_job, _prep.replace("terraform > /dev/null", "terraform jq php-cli > /dev/null"), _unt)),
                   ("no provider fetch in prep", (_job, _prep.replace("tfr shared init", "true").replace("tfr site init", "true"), _unt)),
                   ("the POST without a User-Agent", (_job.replace('headers={"User-Agent": UA, "content-type"', 'headers={"content-type"'), _prep, _unt)),
                   ("a GET without a User-Agent", (_job.replace('headers={"User-Agent": UA}', 'headers={}'), _prep, _unt)),
                   ("a bare urlopen", (_job.replace("op.open(urllib.request.Request(url,", "urllib.request.urlopen(urllib.request.Request(url,"), _prep, _unt)),
                   ("no clone in untrusted", (_job, _prep, _unt.replace("git clone", "true")))):
    check("proof scripts: planted violation caught: %s" % what, proof_rules(*args) != [], True)

SUBCORE = bool(os.environ.get("BOX_NO_MUTANTS")) and os.environ.get("BOX_SUBSUITE") == "core"  # ernst S2: BOX_SUBSUITE narrows a MUTANT COPY only; the main and nightly run ignores it
# 12c. the np1209 npx job (tools/box/jobs/np1209-npx, #2051): its own test file (the real scripts on stubs, then its own mutation phase, which it skips inside
# a mutant copy of this file because BOX_NO_MUTANTS is set there). Run in its own session so a stub it leaves behind cannot hold the CI job.
tick("s2 and the checks up to the proof scripts")
if SUBCORE:
    print("SKIP np1209 npx job: a core-suite mutant copy does not run it (its mutants run it by itself)")
elif not NP_SHARDS_HERE:
    print("SKIP np1209 npx job: part %s of the suite does not run it (PART_PLAN)" % PART)
else:
    RAN.extend(["np1209:" + _sh for _sh in NP_SHARDS_HERE] if PART is not None else [ph for ph in PHASES if ph.startswith("np1209:")])
    for _sh in NP_SHARDS_HERE:  # a full run: one run of all its mutants; a part: its own share of them (NP_SHARDS in np1209-test.py, proved a partition there)
        _env = {k: v for k, v in os.environ.items() if k != "NP_SHARD"}
        if _sh: _env["NP_SHARD"] = _sh
        _rc, _o, _e = run_bounded([sys.executable, "-I", os.path.join(HERE, "np1209-test.py")] + MUT_ARGS, env=_env, limit=3000)
        if _rc != 0: sub_fail(_o, _e)
        print("".join(l + "\n" for l in _o.splitlines() if l.startswith("NP DENOMINATOR")), end="", flush=True)  # the log says how many np1209 mutants this run killed-or-checked
        if MUT_ON: check("np1209 npx job%s: it ran its mutants" % (" (mutant shard %s)" % _sh if _sh else ""), inner_mutant_errs("np1209", _o), [])
        check("np1209 npx job%s: tools/box/tests/np1209-test.py passes (exit 0)" % (" (mutant shard %s)" % _sh if _sh else ""), _rc, 0)

# 12d. the cf1209 stock-arms job (tools/box/jobs/cf1209-stock, #2070): its own test file, the same way.
tick("np1209")
if SUBCORE:
    print("SKIP cf1209 stock job: a core-suite mutant copy does not run it (its mutants run it by itself)")
elif not runs("cf1209"):
    print("SKIP cf1209 stock job: part %s of the suite does not run it (PART_PLAN)" % PART)
else:
    RAN.append("cf1209")
    _rc, _o, _e = run_bounded([sys.executable, "-I", os.path.join(HERE, "cf1209-test.py")] + MUT_ARGS, env=dict(os.environ), limit=3000)
    if _rc != 0: sub_fail(_o, _e)
    print("".join("CF1209 %s\n" % l for l in _o.splitlines() if l.startswith("mutants:")), end="", flush=True)
    check("cf1209 stock job: tools/box/tests/cf1209-test.py passes (exit 0)", _rc, 0)
    if MUT_ON: check("cf1209 stock job: it ran its mutants", inner_mutant_errs("cf1209", _o), [])

# 12e. the mr1214 latency attribution job (tools/box/jobs/mr1214-latency, #2549): its own test file, the same way.
# A mutation copy (BOX_NO_MUTANTS) holds tools/box and a few test inputs only: mr1214-test.py runs the REAL deploy/wfp/lib.sh, which the copy does not carry, and it tests no
# line of box.py, so a mutant of box.py cannot change its result. The main run (no BOX_NO_MUTANTS) runs it; the copy says so and skips it.
tick("cf1209")
if os.environ.get("BOX_NO_MUTANTS"):
    print("SKIP mr1214 latency job: a mutation copy has no deploy/wfp (the main run covers it)")
elif not runs("mr1214"):
    print("SKIP mr1214 latency job: part %s of the suite does not run it (PART_PLAN)" % PART)
else:
    RAN.append("mr1214")
    _rc, _o, _e = run_bounded([sys.executable, "-I", os.path.join(HERE, "mr1214-test.py")], env=dict(os.environ), limit=3000)
    if _rc != 0: sub_fail(_o, _e)
    check("mr1214 latency job: tools/box/tests/mr1214-test.py passes (exit 0)", _rc, 0)

# 12f. the fail-fast tools (#2571): the pre-box check (prebox.py), the create gate and the status progress line (box.py), the chain (chain.py). Needs nothing outside tools/box,
# so it runs in a mutation copy too: the P-, PB- and CH- mutants below are caught by it.
tick("mr1214")
if SUBCORE:
    print("SKIP fail-fast tools: a core-suite mutant copy does not run it (its mutants run it by itself)")
elif not runs("prebox"):
    print("SKIP fail-fast tools: part %s of the suite does not run it (PART_PLAN)" % PART)
else:
    RAN.append("prebox")
    _rc, _o, _e = run_bounded([sys.executable, "-I", os.path.join(HERE, "prebox-test.py")], env=dict(os.environ), limit=900)
    if _rc != 0: sub_fail(_o, _e)
    check("fail-fast tools: tools/box/tests/prebox-test.py passes (exit 0)", _rc, 0)

tick("prebox")
if not os.environ.get("BOX_NO_MUTANTS"):  # a mutation copy runs no job suite; the main run asserts, by name, that it ran exactly the phases of its part (a full run: all of PHASES)
    check("parts: this run ran exactly the phases of its plan, by name (%s)" % (PART or "all"), ran_errs(RAN, PART_PLAN[PART] if PART is not None else list(PHASES)), [])
# 11. MUTATION: each mutant is one real removal in a COPY of tools/box. Each is proved LOADED (the edit text occurred once, the file hash
# changed, and a marker line in the copy differs) and must turn box-test.py RED (a non-zero exit with a FAIL line, or a crash after a passing check; a timeout is NOT a kill, and an exit with no reason is not one either). A control run of the
# unmutated copy must pass. Skipped inside a mutant run (BOX_NO_MUTANTS), so there is no recursion. Runs in parallel.
MUTANTS = (
    ("M-r2-retry", "a 403 on a marker or output is not retried", '[ "$code" = 403 ] && [ "$attempt" -lt 6 ] || return 1', 'return 1'),
    ("M-r2-start-gate", "the job starts after the started marker upload failed", 'mkdir -p /root/out; mark started || finish 1', 'mkdir -p /root/out; mark started'),
    ("M-r2-probe", "create skips the R2 results key write check", 'probe_error = results_probe_error(st, key)', 'probe_error = None'),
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
     '    finally:\n        if not _skip_delete_for_test:\n            out["delete"] = st.delete(k)\n        out["head_after"] = st.head(k)\n    out["ok"] = out["read"] and out["head_after"] == 404\n    return out\n\n\ndef release2(',
     '    except ZeroDivisionError:\n        pass\n    if not _skip_delete_for_test:\n        out["delete"] = st.delete(k)\n    out["head_after"] = st.head(k)\n    out["ok"] = out["read"] and out["head_after"] == 404\n    return out\n\n\ndef release2('),
    ("M-destroy-creds", "destroy does not delete the creds object", 'if before != 404:', 'if before != 404 and label != "creds":'),
    ("M-required", "a missing or empty required output is not checked", "[ -s \"/root/out/$f\" ] ||", "true ||"),
    ("M-jrc", "the job script's own rc is not named in the log (#1852)", 'echo "job script rc $jrc, final rc $rc"', 'echo "job rc $rc"'),
    ("M-optional", "an optional output (name?) is treated as required", 'return [n for n in names if not n.endswith("?")], ', 'return names, '),
    ("M-opt-names", "an optional output gets no PUT url", 'for n in outs + opt_outs]', 'for n in outs]'),
    ("M-opt-fetch", "fetch skips the optional outputs", 'for x in sum(split_outputs(outputs), [])]', 'for x in split_outputs(outputs)[0]]'),
    ("M-opt-refuse", "out.tgz? is accepted", 'if "out.tgz" in opt_outs:', 'if False:'),
    ("M-names", "BOX_OUTPUTS tokens are not checked as plain names", 'if not OUT_NAME.fullmatch(t) or ".." in t or t.rstrip("?") == ".":', 'if False:'),
    ("M-dot", "BOX_OUTPUTS accepts . and .?", ' or t.rstrip("?") == ".":', ':'),
    ("M-need-out", "a job that names out.tgz may leave it out of BOX_OUTPUTS", 'if job_text is not None and "out.tgz" in job_text and "out.tgz" not in split_outputs(spec)[0]:', 'if False:'),
    ("M-fetch-names", "fetch does not check the BOX_OUTPUTS names", 'why = outputs_error(outputs)\n', 'why = None\n'),
    ("M-create-names", "create does not check the BOX_OUTPUTS names", 'why = outputs_error(outputs, job)\n', 'why = None\n'),
    ("M-ids", "create reuses a run name", 'if os.path.exists(os.path.join(d, "ids.json")):', 'if False:'),
    ("M-expiry", "the GET url lives 6 days",
     'tune.get("build_timeout_s", DEFAULT_TUNE["build_timeout_s"]) + 3600 + 1800', "6 * 86400 - 60"),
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
    # creds2 (#1972, TM-FR1208-BOX): one removal per new gate
    ("C2-g-builddone", "release2 does not read build-done", '{"build-done": 200, "creds-read": 200,', '{"creds-read": 200,'),
    ("C2-g-credsread", "release2 does not read creds-read", '"creds-read": 200, "wants-creds2": 200', '"wants-creds2": 200'),
    ("C2-g-wants", "release2 does not read wants-creds2", '"wants-creds2": 200, "creds2-read": 404', '"creds2-read": 404'),
    ("C2-g-oneshot", "release2 does not read creds2-read first (not one shot)", '"creds2-read": 404, "FAILED": 404', '"FAILED": 404'),
    ("C2-g-failed", "release2 does not read FAILED", '"FAILED": 404, "done": 404}', '"done": 404}'),
    ("C2-g-done", "release2 does not read done", ', "done": 404}', '}'),
    ("C2-instance", "release2 does not read the instance", 'if code != 200 or i.get("id") != instance_id or i.get("status") != "active" or i.get("power_status") != "running":', 'if False:'),
    ("C2-running", "release2 does not need the instance running", ' or i.get("power_status") != "running"', ''),
    ("C2-active", "release2 does not need the instance active", ' or i.get("status") != "active"', ''),
    ("C2-flag2", "release2 ignores the destroyed flag", 'if os.path.exists(os.path.join(state_dir, "destroyed")):\n        return refuse(', 'if False:\n        return refuse('),
    ("C2-flag1", "release ignores the destroyed flag", 'if state_dir and os.path.exists(os.path.join(state_dir, "destroyed")):', 'if False:'),
    ("C2-flag-write", "destroy does not write the destroyed flag", 'with open(os.path.join(directory, "destroyed"), "w")', 'with open(os.path.join(directory, "missing-flag"), "w")'),
    ("C2-terminal", "the release2 wait does not stop on FAILED or done", 'if st.head("%s/%s" % (run, m)) != 404:', 'if False:'),
    ("C2-finally", "release2 deletes only on a normal return",
     '    finally:\n        if not _skip_delete_for_test:\n            out["delete"] = st.delete(k)\n        out["head_after"] = st.head(k)\n    out["ok"] = out["read"] and out["head_after"] == 404\n    return out\n\n\n# A refused instance create (#4058).',
     '    except ZeroDivisionError:\n        pass\n    if not _skip_delete_for_test:\n        out["delete"] = st.delete(k)\n    out["head_after"] = st.head(k)\n    out["ok"] = out["read"] and out["head_after"] == 404\n    return out\n\n\n# A refused instance create (#4058).'),
    ("C2-ok-read", "release2 passes without the read marker", 'out["ok"] = out["read"] and out["head_after"] == 404\n    return out\n\n\n# A refused instance create (#4058).', 'out["ok"] = out["head_after"] == 404\n    return out\n\n\n# A refused instance create (#4058).'),
    ("C2-key", "release2 puts at the creds1 key", 'st.put(k, creds_bytes)\n        end = time.time() + wait_s\n        while out["put"]', 'st.put("%s/creds.env" % run, creds_bytes)\n        end = time.time() + wait_s\n        while out["put"]'),
    ("C2-rel-keys", "release takes a file with a creds2 key", 'ln = holds_keys(creds_bytes.decode("utf-8", "replace"), CREDS2_KEYS)', 'ln = None'),
    ("C2-rel2-keys", "release2 takes a file with any key", 'why = keys_error(creds_bytes.decode("utf-8", "replace"), CREDS2_KEYS)', 'why = None'),
    ("C2-keys-outside", "keys_error accepts a key outside the list", 'if m.group(1) not in allowed:', 'if False:'),
    ("C2-keys-missing", "keys_error accepts a missing key", '    for k in allowed:\n        if k not in seen:', '    for k in ():\n        if k not in seen:'),
    ("C2-destroy-del", "destroy does not delete the creds2 object", 'if before != 404:', 'if before != 404 and label != "creds2":'),
    ("C2-destroy-left", "destroy passes with a creds2 object left", 'before in states and after == 404', 'before in states and (after == 404 or label == "creds2")'),
    ("M-destroy-unreadable", "destroy passes after an unreadable initial HEAD", "and before in states and after == 404", "and after == 404"),
    ("C2-destroy-main", "main destroy does not pass the creds2 key", 'creds2_key=("%s/%s" % (key, ids["creds2_name"])) if ids.get("creds2_name") else None)', 'creds2_key=None)'),
    ("C2-once", "need-creds2 can be called twice", '[ ! -e "$D/used" ] || fail "a second call is refused"\n', ''),
    ("C2-deadline", "need-creds2 ignores the deadline", '[ "$(date +%s)" -lt "$DL" ] || fail "past the deadline of the creds2 url; nothing was asked"\n', ''),
    ("C2-names", "need-creds2 does not check key names", 'case " __KEYS__ " in', 'case " $k " in'),
    ("C2-chars", "need-creds2 does not check value characters", '[[ $v =~ ^[A-Za-z0-9_.:@+/=-]*$ ]] || { rm -f /root/creds2.env.part; fail', 'true || { rm -f /root/creds2.env.part; fail'),
    ("C2-part", "creds2 written in place", '-K "$D/get.cfg" -o /root/creds2.env.part', '-K "$D/get.cfg" -o /root/creds2.env'),
    ("C2-want-marker", "need-creds2 writes no wants-creds2", 'put_request 15 60 -K "$D/want.cfg" || fail', 'true || fail'),
    ("C2-read-marker", "need-creds2 writes no creds2-read", 'put_request 15 60 -K "$D/read.cfg" || {', 'true || {'),
    ("C2-job-limit", "the job has no time limit", '("timeout -k 30 %d bash /root/job.sh" % t["job_timeout_s"]) if creds2 else ', ''),
    ("C2-finish-file", "finish keeps creds2.env", ' /root/creds2.env /root/creds2.env.part; rm -rf', '; rm -rf'),
    ("C2-finish-dir", "finish keeps the url files", '; rm -rf /root/creds2.d\',', '\','),
    ("C2-env", "a creds2 url is exported to the job", 'out = ["mkdir -p %s; chmod 700 %s" % (d, d)]', 'out = ["export C2URL=%s" % _sh(c2["get"]), "mkdir -p %s; chmod 700 %s" % (d, d)]'),
    ("C2-cfg-mode", "the url files are not 0600", '": > %s/%s.cfg; chmod 600 %s/%s.cfg"', '": > %s/%s.cfg; chmod 644 %s/%s.cfg"'),
    ("C2-life", "the creds2 GET url lives 6 days", 'creds2_name), life)', 'creds2_name), exp)'),
    ("C2-life-puts", "the creds2 marker urls live 6 days", '(key, m), life) for m in CREDS2_MARKERS}', '(key, m), exp) for m in CREDS2_MARKERS}'),
    ("C2-cap", "no 12 h cap", 'if creds2 and life > MAX_URL_LIFE_S:', 'if False:'),
    ("D-final-head", "destroy accepts a final HEAD 503", 'before in states and after == 404', 'before in states and after in (404, 503)'),
    ("B-build-tune", "BOX_BUILD_TIMEOUT_S is ignored", 'tune["build_timeout_s"] = int(bt)', 'pass'),
    ("R2-retry-404", "retry a non-403 upload failure", '[ "$code" = 403 ] && [ "$attempt" -lt 6 ]', '[ "$attempt" -lt 6 ]'),
    ("R2-build-marker", "continue without build-done", 'mark build-done || finish 1', 'mark build-done'),
    ("R2-done-marker", "ignore a failed done marker", 'mark done || rc=1', 'mark done'),
    ("R2-probe-cleanup", "omit the probe key when cleanup is uncertain",
     'return "%s. Probe object %r may still exist" % (status, probe)', 'return status'),
    ("R2-probe-marker", "write the canary to a real marker", '"%s/.write-check-%s" % (key, _secrets.token_hex(8))', '"%s/started" % key'),
    ("C2-env-tune", "BOX_JOB_TIMEOUT_S is ignored", 'tune["job_timeout_s"] = int(jt)', 'pass'),
    ("C2-deadline-val", "the deadline is not set", 'deadline=int(time.time()) + life - 60)', 'deadline=0)'),
    ("C2-late-main", "create takes --creds2 without --creds-late", '        if creds2 and not late:\n            print(', '        if False:\n            print('),
    ("C2-late-ud", "build_userdata takes creds2 without late", '    if creds2 and not late:\n        raise ValueError', '    if False:\n        raise ValueError'),
    ("C2-secrets", "BOX_CREDS2_FILE values are not checked", '+ creds_vals + creds2_vals', '+ creds_vals'),
    ("C2-rel-spaced", "release misses a creds2 key written with spaces around =", '(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=', '(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)='),
    ("J-pfjob-link", "root reads a pfjob file through a linked directory (#2035 F1)", 'pfjob_file() { [ -f "$1" ] && [ "$(readlink -f -- "$1")" = "$1" ]; }', 'pfjob_file() { [ -f "$1" ]; }'),
    ("J-fin-bare", "finalize runs under the job's set -e and pipefail again (the bare findings pipeline ends the trap)", "  set +e; set +o pipefail   # finalize must NEVER", "  : # finalize must NEVER"),
    ("J-fin-mv", "the final mv of out.tgz is unchecked", 'if ! mv "$RT/out.tgz.tmp" "$OUT/out.tgz"; then', 'if false; then'),
    ("J-fin-stop", "the final move overwrites the step name",
     "the final move of out.tgz failed\\n' >>", "the final move of out.tgz failed\\n' >"),
    ("J-ua-post", "the wpcheck login POST goes out without a User-Agent (Python's default: Cloudflare 1010)", 'headers={"User-Agent": UA, "content-type"', 'headers={"content-type"'),
    ("J-ua-get", "the wpcheck GET goes out without a User-Agent", 'headers={"User-Agent": UA}', 'headers={}'),
    ("J-brace", "the remove token stays exported in the job shell (remove_and_read as a brace body)", _fn, _brace),
    # fail fast (#2571): P- edits box.py, PB- edits prebox.py, CH- edits chain.py; prebox-test.py (step 12f, run inside each copy) must go red
    ("P-gate", "create does not call the pre-box gate", "why_prebox = prebox_error(job, prep, run, d)", "why_prebox = None"),
    ("P-age", "a stale pre-box marker passes", "    if age > PREBOX_MAX_AGE_S:", "    if False:"),
    ("P-sha", "a marker for another PF_SHA passes", '    if m.get("sha") != sha:', "    if False:"),
    ("P-run", "a marker for another run passes", '    if m.get("run") != run:', "    if False:"),
    ("P-configs", "a marker for other CONFIGS passes", '    if m.get("configs") != configs:', "    if False:"),
    ("P-bypass-log", "--no-prebox is not logged", '            with open(os.path.join(d, "prebox-bypass.log"), "a") as fh:\n                fh.write(line + "\\n")', "            pass"),
    ("P-bypass-reason", "--no-prebox takes no reason", '            if not reason.strip() or reason.startswith("--"):', "            if False:"),
    ("P-status-404", "status reads a missing progress object as unreadable, not none", '    if code == 404:\n        return "progress none', '    if False:\n        return "progress none'),
    ("P-status-json", "status crashes on a progress object that is not JSON", '    except ValueError:\n        return "progress unreadable (not JSON)"', '    except ZeroDivisionError:\n        return "progress unreadable (not JSON)"'),
    ("P-status-clean", "status prints control characters from the box", '"".join(ch if 32 <= ord(ch) < 127 else "?" for ch in str(v))[:n]', "str(v)[:n]"),
    ("P-names", "create asks for no progress.json put url", '["box.log", "progress.json"]', '["box.log"]'),
    ("P-ud-cfg", "the user-data makes no progress.cfg", '"printf \'url = \\"%%s\\"\\\\nupload-file = \\"/root/progress.json\\"\\\\n\' %s >> /root/progress.cfg" % _sh(puts["progress.json"])] if "progress.json" in puts else []', '"true"] if False else []'),
    ("P-ud-mode", "progress.cfg is not 0600", '": > /root/progress.cfg; chmod 600 /root/progress.cfg"', '": > /root/progress.cfg; chmod 644 /root/progress.cfg"'),
    ('P-wait-notdone', 'wait takes any HEAD but 404 for done (a 403 reads as done)', '        if done == 200:\n', '        if done != 404:\n'),
    ('P-wait-notfailed', 'wait takes any HEAD but 404 for FAILED', '        if failed == 200:\n', '        if failed != 404:\n'),
    ('P-wait-order', 'wait reads done before FAILED (a box with both is done)', '        if failed == 200:\n', '        if failed == 200 and done != 200:\n'),
    ('P-wait-failed-rc', 'wait exits 0 on FAILED', 'return 1, "wait %s: FAILED"', 'return 0, "wait %s: FAILED"'),
    ('P-wait-timeout-rc', 'wait exits 0 on timeout', 'return 3, "wait %s: timeout', 'return 0, "wait %s: timeout'),
    ('P-wait-overrun', 'wait sleeps past its limit', '        if clock() + interval_s > deadline:', '        if clock() > deadline:'),
    ('P-wait-interval', 'wait accepts an interval of 0', '        if vals["--interval"] < 1:', '        if False:'),
    ("PB-ca", "prebox accepts a 32 hex CA id", '        if not CA_UUID.fullmatch(env["HD_CA_CERT_ID"]):', "        if False:"),
    ("PB-wfp", "prebox token-check never asks for --wfp", 'wfp = ["--wfp"] if any(c.startswith("wa-") for c in configs) else []', "wfp = []"),
    ("PB-caid", "prebox token-check never reads the CA id", '(["--ca-id", ca] if ca else [])', "[]"),
    ("PB-rm-marker", "prebox leaves an older marker after a failed run", "        os.remove(marker)  # a failed run must leave NO marker, an older pass included", "        pass  # a failed run must leave NO marker, an older pass included"),
    ("PB-token-del", "prebox passes when the token delete is not confirmed", '            if rc != 0:\n                failure = (failure + "; " if failure else "") + "token-delete:', '            if False:\n                failure = (failure + "; " if failure else "") + "token-delete:'),
    ("PB-verify-del", "prebox leaves a config after a failed verify", '                drc, _ = run_cmd(latc + ["hyperdrive-delete", hid, "--made-file", made], env, "hyperdrive-delete")  # always: a verify that failed must not leave the config', '                drc = 0  # always: a verify that failed must not leave the config'),
    ("PB-inv", "prebox ignores owned names left on the account", '                if rc != 0:\n                    run_cmd(latc + ["inventory"]', '                if False:\n                    run_cmd(latc + ["inventory"]'),
    ("CH-fetch-file", "the chain does not read the fetched out.tgz", "        if not (os.path.isfile(f) and os.path.getsize(f) > 0):", "        if False:"),
    ("CH-groups", "the chain accepts any token groups", '        elif set(m.get("groups") or []) != WANT_GROUPS or len(m.get("groups") or []) != 6:', "        elif False:"),
    ("CH-account", "the chain accepts a token on another account", '        elif m.get("account") != base_account():', "        elif False:"),
    ("CH-life", "the chain accepts any token life", "            if left is None or left > MAX_LIFE_S:", "            if left is None:"),
    ("CH-policy-del", "a token that failed the policy is not deleted", '        rc, out = d.run(os.environ.get("PREBOX_DEL_CMD", "false").split() + [tid], dict(os.environ))\n        return "%s; token %s %s"', '        rc, out = 1, ""\n        return "%s; token %s %s"'),
    ("CH-build-failed", "the chain does not stop on a FAILED build", '            if m.get(s):\n                raise Stop(step, "%s reads %s" % (run, s))', '            if False:\n                raise Stop(step, "%s reads %s" % (run, s))'),
    ("CH-ip", "the chain accepts an unassigned IP", 'or ip == "0.0.0.0":', "or False:"),
    ("CH-old-cap", "the chain waits only 4 h for the old box", '"old_cap_s": 18000', '"old_cap_s": 14400'),
    ("P-key-wait", "create does not wait for a fresh R2 key to be active", "        not_active = key_active_error(st, key, wait_s=int(key_wait))", "        not_active = None"),
    ("PB-limit-create", "prebox creates the Hyperdrive config with no connection limit", '"--ca-id", ca, "--origin-connection-limit", HD_ORIGIN_LIMIT, "--made-file"', '"--ca-id", ca, "--made-file"'),
    ("PB-limit-verify", "prebox verifies the Hyperdrive config with no connection limit", 'db, "--origin-connection-limit", HD_ORIGIN_LIMIT]', 'db]'),
    # a refused instance create (#4058)
    ('CR-retry-blind', 'a refused create is retried without the label read',
        'if again and found == []:', 'if again:'),
    ('CR-retry-5xx', 'a 503 is retried',
        'RETRY_STATUSES = (400, 429)', 'RETRY_STATUSES = (400, 429, 503)'),
    ('CR-not-ours', 'an instance this call did not make is deleted',
        'if x.get("firewall_group_id") == fwid and x.get("id")]', 'if x.get("id")]'),
    ('CR-keep-fw', 'a box that stays loses its firewall',
        'fw_gone = not left and (definite or bool(ours)) and delete_quietly(api, "/firewalls/" + fwid)', 'fw_gone = delete_quietly(api, "/firewalls/" + fwid)'),
    ('CR-list-code', 'a list read that did not answer 200 reads as no instance',
        'items = body.get("instances") if code == 200 else None', 'items = body.get("instances", [])'),
    ('CR-pages', 'the next page of the list is ignored',
        'if not found and ((body.get("meta") or {}).get("links") or {}).get("next"):', 'if False:'),
    ('CR-exact', 'a label that only contains the label counts',
        'if x.get("label") == label]', 'if label in x.get("label", "")]'),
    ('CR-known-values', 'the known secrets stay in the cleaned text',
        'text = text.replace(form, "[redacted]")', 'text = text'),
    ('CR-long-run', 'a long token stays in the cleaned text',
        '(r"[A-Za-z0-9+/=_-]{16,}", "[redacted]")', '(r"[A-Za-z0-9+/=_-]{64,}", "[redacted]")'),
    ('CR-unknown-clean', 'an unclear answer and an empty list read as clean',
     '        if not definite:\n            return head + "unknown:', '        if False:\n            return head + "unknown:'),
    ('CR-one-read', 'the list is read one time after an unclear answer',
     '        if found == [] and not definite_refusal(st):', '        if False:'),
    ('CR-408', 'a 408 counts as a definite refusal',
     'and status != 408', ''),
    ('CR-unread-fw', 'an unreadable list after an unclear answer loses the firewall',
     '        gone = definite and delete_quietly(', '        gone = delete_quietly('),
    ('CR-absent-fw', 'the firewall goes while the box of this call can still appear',
     '(definite or bool(ours)) and ', ''),
    ('CR-ip-before', 'an address after a dot word stays in the cleaned text',
     '(?<![A-Za-z0-9])(?<!\\d\\.)(?:', '(?<![\\w.])(?:'),
    ('CR-ip-after', 'an address before a full stop stays in the cleaned text',
     '(?![A-Za-z0-9]|\\.\\d)', '(?![\\w.])'),
    ('CR-read-cap', 'the whole error body is read',
        'text = e.read(ERR_READ_BYTES)', 'text = e.read()'),
    ('CR-keep-words', 'a copy is kept for a word that says enough',
        'if word not in KEEP_TEXT_WORDS:', 'if False:'),
)
# Each mutant runs only the sub-suite that kills it (#2633). The route of each mutant is an EXPLICIT entry of ROUTES below, measured (the cheapest
# sub-suite that kills it: prebox, then core, then full), never a name prefix: a prefix rule once sent P-key-wait to prebox-test.py, which does not kill it.
#   prebox: prebox-test.py alone;  core: this file without the job suites (12c, 12d, 12f; 12e and the s2 suites never run in a copy);
#   full:   this file in a copy, job suites included.  A mutant with no entry runs FULL (the safe fallback) and is named in the log.
# The control of each sub-suite in use is an UNMUTATED copy run the same way. A mutant its sub-suite does not kill is STAYED GREEN, a red check;
# a timeout is NOT a kill.
ROUTES = {
    "prebox": (
        "P-gate", "P-age", "P-sha", "P-run", "P-configs", "P-bypass-log", "P-bypass-reason", "P-status-404", "P-status-json", "P-status-clean", "P-names",
        "P-ud-cfg", "P-ud-mode", "PB-ca", "PB-wfp", "PB-caid", "PB-rm-marker", "PB-token-del", "PB-verify-del", "PB-inv", "CH-fetch-file", "CH-groups",
        "CH-account", "CH-life", "CH-policy-del", "CH-build-failed", "CH-ip", "CH-old-cap", "PB-limit-create", "PB-limit-verify",
        "P-wait-notdone", "P-wait-notfailed", "P-wait-order", "P-wait-failed-rc", "P-wait-timeout-rc", "P-wait-overrun", "P-wait-interval",
    ),
    "core": (
        "CR-retry-blind", "CR-retry-5xx", "CR-not-ours", "CR-keep-fw", "CR-list-code", "CR-pages", "CR-exact", "CR-known-values", "CR-long-run", "CR-read-cap", "CR-keep-words", "CR-unknown-clean", "CR-one-read", "CR-408", "CR-unread-fw", "CR-absent-fw", "CR-ip-before", "CR-ip-after",
        "M-r2-retry", "M-r2-start-gate", "M-r2-probe", "M-gate", "M-late-flag", "M-kill", "M-meta", "M-userdata-read", "M-root-read", "M-release-gate",
        "M-finally", "M-destroy-creds", "M-required", "M-jrc", "M-optional", "M-opt-names", "M-opt-fetch", "M-opt-refuse", "M-names", "M-dot", "M-need-out",
        "M-fetch-names", "M-create-names", "M-ids", "M-expiry", "M-partfile", "M7-readback", "M7-cron", "M7-at", "M7-unit", "M7-linger", "M7-ruid", "M7-euid",
        "M7-lock", "M7-deny", "M7-argv", "M7-cfg-rm", "M8-meta", "M8-ud", "M8-sweep-ctl", "M8-sweep", "C2-g-builddone", "C2-g-credsread", "C2-g-wants",
        "C2-g-oneshot", "C2-g-failed", "C2-g-done", "C2-instance", "C2-running", "C2-active", "C2-flag2", "C2-flag1", "C2-flag-write", "C2-terminal",
        "C2-finally", "C2-ok-read", "C2-key", "C2-rel-keys", "C2-rel2-keys", "C2-keys-outside", "C2-keys-missing", "C2-destroy-del", "C2-destroy-left",
        "M-destroy-unreadable", "C2-destroy-main", "C2-once", "C2-deadline", "C2-names", "C2-chars", "C2-part", "C2-want-marker", "C2-read-marker",
        "C2-job-limit", "C2-finish-file", "C2-finish-dir", "C2-env", "C2-cfg-mode", "C2-life", "C2-life-puts", "C2-cap", "D-final-head", "B-build-tune",
        "R2-retry-404", "R2-build-marker", "R2-done-marker", "R2-probe-cleanup", "R2-probe-marker", "C2-env-tune", "C2-deadline-val", "C2-late-main",
        "C2-late-ud", "C2-secrets", "C2-rel-spaced", "J-pfjob-link", "J-fin-bare", "J-fin-mv", "J-fin-stop", "J-ua-post", "J-ua-get", "J-brace", "P-key-wait",
        "M-timeout",
    ),
    "full": (),
}
# The pin (ernst TM-CT1216-6): how many mutants run and the sha256 of their sorted names, one line per name. A change to the table (a mutant added,
# dropped or renamed) must change this line in the SAME PR, so a dropped mutant is a red check and the edit is the reviewed act (same pattern as
# NIGHTLY_SHA256 in tests/ci/ci_split.py). The expected count is also derived from the table itself (len of todo), never typed twice.
MUTANT_PIN = (157, "5af6bf1679be4d201c498f9988b492f04fe8e7e789b28a5304211cf86736de2e")
# The shards (#2691): which mutants each ci-box part runs. EXPLICIT lists, so a part is a plain read of this table and never a computed split. Part 1 (it carries the s2
# suites, np1209 shard A and prebox) runs 4 core-routed mutants, part 2 (np1209 shard B and cf1209) runs the 37 prebox-routed mutants, part 3 (mr1214) runs the other 116
# core-routed ones. The core-routed mutants are 2678 of the 2774 mutant seconds (median of 5 runs, 2026-12-16); the 4 of part 1 are about 120 of them. The gate below proves the lists are
# a partition of the table: a mutant in no shard, in two, or a name that is not in the table is a red check in every part, and a part run asserts it ran exactly its list.
SHARDS = {
    "1": (
        "M7-argv", "M7-cfg-rm", "M8-meta", "M8-ud"
    ),
    "2": (
        "P-gate", "P-age", "P-sha", "P-run", "P-configs", "P-bypass-log", "P-bypass-reason", "P-status-404", "P-status-json", "P-status-clean", "P-names",
        "P-ud-cfg", "P-ud-mode", "PB-ca", "PB-wfp", "PB-caid", "PB-rm-marker", "PB-token-del", "PB-verify-del", "PB-inv", "CH-fetch-file", "CH-groups",
        "CH-account", "CH-life", "CH-policy-del", "CH-build-failed", "CH-ip", "CH-old-cap", "PB-limit-create", "PB-limit-verify",
        "P-wait-notdone", "P-wait-notfailed", "P-wait-order", "P-wait-failed-rc", "P-wait-timeout-rc", "P-wait-overrun", "P-wait-interval"
    ),
    "3": (
        "CR-retry-blind", "CR-retry-5xx", "CR-not-ours", "CR-keep-fw", "CR-list-code", "CR-pages", "CR-exact", "CR-known-values", "CR-long-run", "CR-read-cap", "CR-keep-words", "CR-unknown-clean", "CR-one-read", "CR-408", "CR-unread-fw", "CR-absent-fw", "CR-ip-before", "CR-ip-after",
        "M8-sweep-ctl", "M8-sweep", "M-r2-probe",
        "M-r2-retry", "M-r2-start-gate", "M-gate", "M-late-flag", "M-kill", "M-meta", "M-userdata-read", "M-root-read", "M-release-gate", "M-finally",
        "M-destroy-creds", "M-required", "M-jrc", "M-optional", "M-opt-names", "M-opt-fetch", "M-opt-refuse", "M-names", "M-dot", "M-need-out",
        "M-fetch-names", "M-create-names", "M-ids", "M-expiry", "M-partfile", "M7-readback", "M7-cron", "M7-at", "M7-unit", "M7-linger", "M7-ruid", "M7-euid",
        "M7-lock", "M7-deny", "C2-g-builddone", "C2-g-credsread", "C2-g-wants", "C2-g-oneshot", "C2-g-failed", "C2-g-done", "C2-instance", "C2-running",
        "C2-active", "C2-flag2", "C2-flag1", "C2-flag-write", "C2-terminal", "C2-finally", "C2-ok-read", "C2-key", "C2-rel-keys", "C2-rel2-keys",
        "C2-keys-outside", "C2-keys-missing", "C2-destroy-del", "C2-destroy-left", "M-destroy-unreadable", "C2-destroy-main", "C2-once", "C2-deadline",
        "C2-names", "C2-chars", "C2-part", "C2-want-marker", "C2-read-marker", "C2-job-limit", "C2-finish-file", "C2-finish-dir", "C2-env", "C2-cfg-mode",
        "C2-life", "C2-life-puts", "C2-cap", "D-final-head", "B-build-tune", "R2-retry-404", "R2-build-marker", "R2-done-marker", "R2-probe-cleanup",
        "R2-probe-marker", "C2-env-tune", "C2-deadline-val", "C2-late-main", "C2-late-ud", "C2-secrets", "C2-rel-spaced", "J-pfjob-link", "J-fin-bare",
        "J-fin-mv", "J-fin-stop", "J-ua-post", "J-ua-get", "J-brace", "P-key-wait", "M-timeout"
    ),
}
def sub_of(name): return sub_of_in(name, ROUTES)
def sub_of_in(name, routes):
    hits = [k for k, v in routes.items() if name in v]
    return hits[0] if len(hits) == 1 else "full"  # no entry, or two entries: the full suite
def verdict_of(rc, out, err):
    """(verdict, reason) of one mutant copy. A timeout is NOT a kill. An exit 0 is GREEN (the mutant STAYED GREEN). A non-zero exit is a kill only with a reason:
    a line that starts with `FAIL ` (a check named itself), or a traceback AFTER the suite had passed at least one check (a crash in the code under test; an
    import crash of box.py runs no check and has no reason, so it is NOREASON and fails). ernst S3."""
    if rc == "timeout": return "TIMEOUT", "timed out"
    if rc == 0: return "GREEN", ""
    fl = [l for l in out.splitlines() if l.startswith("FAIL ")]
    if fl: return "RED", fl[0][:200]
    n_pass = len([l for l in out.splitlines() if l.startswith("PASS ")])
    if "Traceback (most recent call last)" in err and n_pass > 0:
        return "RED", "crash after %d passing checks: %s" % (n_pass, (err.strip().splitlines() or [""])[-1][:160])
    return "NOREASON", "exit %s with no FAIL line and no crash after a passing check; stderr end: %s" % (rc, (err.strip().splitlines() or [""])[-1][:160])
def table_digest(names): return hashlib.sha256("\n".join(sorted(names)).encode()).hexdigest()
def pin_errs(names, pin):
    """Failures of the mutant table against the pin: a count or a digest that differs."""
    errs = []
    if len(names) != pin[0]: errs.append("%d mutants in the table, the pin says %d" % (len(names), pin[0]))
    if table_digest(names) != pin[1]: errs.append("the sha256 of the mutant names is %s, the pin says %s" % (table_digest(names), pin[1]))
    return errs
def denominator_errs(n_table, n_run, n_verdicts, n_killed):
    """Failures of a mutation run: every mutant of the table ran, has one verdict and was killed."""
    return [m for ok, m in ((n_run == n_table, "%d of %d mutants ran" % (n_run, n_table)), (n_verdicts == n_table, "%d verdicts for %d mutants" % (n_verdicts, n_table)),
                            (n_killed == n_table, "%d of %d killed" % (n_killed, n_table))) if not ok]
if not os.environ.get("BOX_NO_MUTANTS"):
    import concurrent.futures
    SRC_BOX = os.path.join(HERE, "..")
    def run_copy(name, edit, sub=None):
        sub = sub or sub_of(name)
        root = tempfile.mkdtemp(); TEMPS.append(root)
        shutil.copytree(SRC_BOX, root + "/tools/box", ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(os.path.join(HERE, "..", "..", "..", "tests", "conformance"), root + "/tests/conformance", ignore=shutil.ignore_patterns("__pycache__"))  # the real finalize test runs scan.py and redact.py
        os.makedirs(root + "/tests/load"); shutil.copy(os.path.join(HERE, "..", "..", "..", "tests", "load", "attrib.py"), root + "/tests/load/attrib.py")  # mr1214-test.py (step 12e) loads it
        os.makedirs(root + "/deploy/wfp/tests"); shutil.copy(os.path.join(HERE, "..", "..", "..", "deploy", "wfp", "tests", "fake-s3.py"), root + "/deploy/wfp/tests/fake-s3.py")
        bp = root + ("/tools/box/jobs/fr1208-proof/job.sh" if name.startswith("J-") else "/tools/box/prebox.py" if name.startswith("PB-") else "/tools/box/chain.py" if name.startswith("CH-") else "/tools/box/box.py"); src = open(bp).read(); loaded = None
        if edit:
            a, b = edit
            if src.count(a) != 1: return name, "NOT LOADED (edit text occurs %d times)" % src.count(a), None
            new = src.replace(a, b)
            if bp.endswith(".sh"):
                if subprocess.run([BASH, "-n", "-c", new]).returncode != 0: return name, "NOT LOADED (the mutant does not parse)", None
            else:
                try: compile(new, bp, "exec")
                except SyntaxError as e_: return name, "NOT LOADED (the mutant does not compile: %s)" % e_, None
            open(bp, "w").write(new)
            loaded = (hashlib.sha256(src.encode()).hexdigest()[:8], hashlib.sha256(new.encode()).hexdigest()[:8], a not in new)
        _t0 = time.time()
        # A killed mutant cannot run cleanup. Its children use scratch owned by this copy.
        scratch = os.path.join(root, "tmp")
        os.mkdir(scratch)
        if sub == "prebox": argv, env_ = [sys.executable, "-I", root + "/tools/box/tests/prebox-test.py"], dict(os.environ, BOX_NO_MUTANTS="1", TMPDIR=scratch)
        elif sub == "full": argv, env_ = [sys.executable, "-I", root + "/tools/box/tests/box-test.py"], dict(os.environ, BOX_NO_MUTANTS="1", TMPDIR=scratch)
        else: argv, env_ = [sys.executable, "-I", root + "/tools/box/tests/box-test.py"], dict(os.environ, BOX_NO_MUTANTS="1", BOX_SUBSUITE="core", TMPDIR=scratch)
        rc_, out_, _err = run_bounded(argv, env=env_, limit=900)
        passes = len([l for l in out_.splitlines() if l.startswith("PASS")])
        verdict, why = verdict_of(rc_, out_, _err)  # a timeout is NOT a kill; a non-zero exit with no reason is NOREASON, not a kill (ernst S3)
        return name, verdict, (loaded, [why] if why else [], int(time.time() - _t0), passes, sub)
    todo = [(n, (a, b)) for n, _d, a, b in MUTANTS if b is not None]
    # M-timeout needs two edits (the wrapper and its argument): done as one edit on the two adjacent lines
    todo = [(n, e) for n, e in todo if n != "M-timeout"] + [("M-timeout", ('"timeout -k 30 %d runuser -u pfjob -- bash /home/pfjob/build.sh; BRC=$?" % t["build_timeout_s"],', '"runuser -u pfjob -- bash /home/pfjob/build.sh; BRC=$?",'))]
    # the pin and its planted reds (the checks can fail): a table with one mutant removed and the pin unchanged, a name changed, a run that skipped one
    _names = [n for n, _e in todo]
    check("mutant pin: the table of this tree matches MUTANT_PIN (a change to the table changes the pin in the same PR)", pin_errs(_names, MUTANT_PIN), [])
    check("mutant pin: PLANTED one mutant removed, pin unchanged, is red", len(pin_errs(_names[1:], MUTANT_PIN)) == 2, True)
    check("mutant pin: PLANTED one mutant renamed, pin unchanged, is red", len(pin_errs(_names[:-1] + ["X-renamed"], MUTANT_PIN)) == 1, True)
    check("mutant pin: PLANTED one mutant added, pin unchanged, is red", len(pin_errs(_names + ["X-new"], MUTANT_PIN)) == 2, True)
    # #2691: the parts. The plan is a partition of the phases and of the table, proved here in EVERY part (and in the full run), with each defect planted.
    check("parts: every phase is in exactly one part (PART_PLAN)", phase_errs(PART_PLAN, PHASES), [])
    check("parts: PLANTED a phase in no part is red", phase_errs({"1": ("np1209",), "2": ("s2", "cf1209", "mr1214")}, PHASES) != [], True)
    check("parts: PLANTED a phase in two parts is red", phase_errs({"1": ("np1209", "s2"), "2": ("s2", "cf1209", "mr1214", "prebox")}, PHASES) != [], True)
    check("parts: PLANTED an unknown phase is red", phase_errs({"1": PHASES + ("x",)}, PHASES) != [], True)
    check("parts: the shards and the part plan name the same parts", sorted(SHARDS) == sorted(PART_PLAN), True)
    _np_src = open(os.path.join(HERE, "np1209-test.py")).read()
    _np_keys = np_keys_of(_np_src)
    check("parts: the NP_SHARDS block of np1209-test.py is read by an exact parse (a block that cannot be parsed is red, never an empty list)", _np_keys is not None, True)
    _np_keys = _np_keys or []
    _np_phases = sorted(ph.split(":")[1] for ph in PHASES if ph.startswith("np1209:"))
    check("parts: the np1209 mutant shards of np1209-test.py are exactly the np1209 phases of PART_PLAN (a shard no part runs would leave its mutants unrun)", (_np_keys, _np_keys == _np_phases), (_np_phases, True))
    check("parts: PLANTED an np1209 shard that no part runs is red", sorted(_np_keys + ["C"]) == _np_phases, False)
    _np_c1 = _np_src.replace('NP_SHARDS = {\n', 'NP_SHARDS = {\n    "C_1": ("N-rs-all",),\n', 1)
    check("parts: PLANTED an np1209 shard key C_1 (a character the old regex missed) is read and is red", (np_keys_of(_np_c1), np_keys_of(_np_c1) == _np_phases), (sorted(_np_keys + ["C_1"]), False))
    check("parts: PLANTED an np1209 shard key with a hyphen and one with single quotes are read and are red", (np_keys_of(_np_src.replace('NP_SHARDS = {\n', 'NP_SHARDS = {\n    "C-1": (), \'D\': (),\n', 1)) or []) == sorted(_np_keys + ["C-1", "D"]), True)
    check("parts: PLANTED an NP_SHARDS block that cannot be parsed is red (fail closed)", np_keys_of(_np_src.replace('NP_SHARDS = {\n', 'NP_SHARDS = {\n    **X,\n', 1)), None)
    check("parts: PLANTED a missing NP_SHARDS block is red (fail closed)", np_keys_of("x = 1\n"), None)
    _me = open(os.path.abspath(__file__)).read()
    check("parts: every phase gate in this file names a phase of PHASES, and every phase has a gate", runs_literal_errs(_me, PHASES), [])
    _rc = "ru" + "ns("  # the gate call, built so that this file's own text holds no gate call in a plant
    check("parts: PLANTED a gate that names a phase no part has (mr1214x) is red", len(runs_literal_errs(_me.replace(_rc + '"mr1214")', _rc + '"mr1214x")', 1), PHASES)) == 2, True)
    check("parts: PLANTED a phase with no gate (prebox) is red", runs_literal_errs(_me.replace(_rc + '"prebox")', 'True', 1), PHASES), ["phase prebox has no phase gate"])
    check("parts: PLANTED a new single-quoted gate for a phase no part has is red", runs_literal_errs(_me + "\nif " + _rc + "'newsuite'): pass\n", PHASES), ["a phase gate names 'newsuite', which is not a phase of PHASES (it would run in no part)"])
    check("parts: PLANTED a gate with a variable (not a literal) is red", len(runs_literal_errs(_me + "\nif " + _rc + "_x): pass\n", PHASES)), 1)
    _rn = "ru" + "ns"
    check("parts: PLANTED a gate with a space before the bracket and a phase no part has is red", runs_literal_errs(_me + "\nif " + _rn + " ('newsuite'): pass\n", PHASES), ["a phase gate names 'newsuite', which is not a phase of PHASES (it would run in no part)"])
    check("parts: PLANTED an alias of the gate called with a literal is red", len(runs_literal_errs(_me + "\n_g = " + _rn + "\nif _g('newsuite'): pass\n", PHASES)), 1)
    check("parts: PLANTED a gate with a space and a double-quoted real phase stays green (spacing alone is not a defect)", runs_literal_errs(_me.replace(_rc + '"prebox")', _rn + ' ("prebox")', 1), PHASES), [])
    _k0 = sorted(k for k, v in PART_PLAN.items() if v)[0]  # the first part that has a phase, and its first phase, derived from the plan (a plan that moves a phase cannot make the plant a no-op)
    _ph_other = [ph for ph in PHASES if ph not in PART_PLAN[_k0]][0]
    check("parts: PLANTED a part that ran one phase less than its plan is red", ran_errs(list(PART_PLAN[_k0][1:]), PART_PLAN[_k0]), ["phase %s is in the plan but did not run" % PART_PLAN[_k0][0]])
    check("parts: PLANTED a part that ran a phase of another part is red", ran_errs(list(PART_PLAN[_k0]) + [_ph_other], PART_PLAN[_k0]), ["phase %s ran but is not in the plan" % _ph_other])
    check("parts: PLANTED a part that ran a phase twice is red", ran_errs(list(PART_PLAN[_k0]) + [PART_PLAN[_k0][0]], PART_PLAN[_k0]), ["phase %s ran 2 times" % PART_PLAN[_k0][0]])
    check("parts: PLANTED a full run that left one phase out is red", ran_errs(list(PHASES[1:]), list(PHASES)), ["phase %s is in the plan but did not run" % PHASES[0]])
    check("shards: every mutant of the table is in exactly one shard (the union is the table, no overlap)", partition_errs(_names, SHARDS), [])
    check("shards: PLANTED a mutant in no shard is red", partition_errs(_names, {k: tuple(n for n in v if n != _names[0]) for k, v in SHARDS.items()}) != [], True)
    check("shards: PLANTED a mutant in two shards is red", partition_errs(_names, dict(SHARDS, **{"1": (_names[0],)})) != [], True)
    check("shards: PLANTED a name that is not in the table is red", partition_errs(_names, dict(SHARDS, **{"1": ("X-ghost",)})) != [], True)
    check("mutant denominator: PLANTED a run that skipped one mutant is red", denominator_errs(10, 9, 9, 9) != [], True)
    check("mutant denominator: PLANTED a run with a missing verdict is red", denominator_errs(10, 10, 9, 10) != [], True)
    check("mutant denominator: PLANTED a run with one mutant not killed is red", denominator_errs(10, 10, 10, 9) != [], True)
    check("mutant denominator: a complete run is green", denominator_errs(10, 10, 10, 10), [])
    for _s, _ok, _lost in (("s2", "  (ran 3 mutants, at most 4 at a time)", "  mutants: left out 3 (--mutants runs them)"),
                           ("np1209", "NP DENOMINATOR: 3 of 6 mutants run (shard A)", "NP DENOMINATOR: left out 6 (--mutants runs them)"),
                           ("cf1209", "mutants: ran 3 of 3 in the list", "mutants: left out 3 (--mutants runs them)")):
        check("inner mutants %s: a run line is green" % _s, inner_mutant_errs(_s, _ok + "\n"), [])
        check("inner mutants %s: PLANTED a left-out line is red" % _s, inner_mutant_errs(_s, _lost + "\n") != [], True)
        check("inner mutants %s: PLANTED no line at all is red" % _s, inner_mutant_errs(_s, "PASS a\n") != [], True)
        check("inner mutants %s: PLANTED a run of 0 mutants is red" % _s, inner_mutant_errs(_s, _ok.replace("3", "0") + "\n") != [], True)
    # ernst S3, S4: the verdict rule and the routing fallback, each with a planted input that must be red
    check("verdict: PLANTED a timeout is TIMEOUT, not a kill", verdict_of("timeout", "FAIL x: got [1], want [2]\n", "")[0], "TIMEOUT")
    check("verdict: an exit 0 is GREEN (the mutant stayed green)", verdict_of(0, "PASS a\n", "")[0], "GREEN")
    check("verdict: a FAIL line is a kill with its reason", verdict_of(1, "PASS a\nFAIL b: got [1], want [2]\n", ""), ("RED", "FAIL b: got [1], want [2]"))
    check("verdict: PLANTED an import crash (exit 1, no check ran, a traceback) is NOT a kill", verdict_of(1, "", "Traceback (most recent call last):\n  File x\nImportError: boom\n")[0], "NOREASON")
    check("verdict: PLANTED an exit 1 with no output at all is NOT a kill", verdict_of(1, "", "")[0], "NOREASON")
    check("verdict: a crash after a passing check is a kill with its reason", verdict_of(1, "PASS a\n", "Traceback (most recent call last):\nValueError: z\n")[0], "RED")
    check("verdict: the FAILS summary line of a green run is not a FAIL line", verdict_of(1, "PASS a\nFAILS: 0\n", "")[0], "NOREASON")
    _rt = {"prebox": ("A",), "core": ("B",), "full": ()}
    check("routes: a mutant with an entry runs its suite, with no entry runs FULL, with two entries runs FULL", (sub_of_in("A", _rt), sub_of_in("B", _rt), sub_of_in("NEW", _rt), sub_of_in("A", {"prebox": ("A",), "core": ("A",)})), ("prebox", "core", "full", "full"))
    check("mutant routes: no mutant is routed twice and no route names a mutant that is not in the table", (sorted(n for v in ROUTES.values() for n in v) == sorted(set(n for v in ROUTES.values() for n in v)), [n for v in ROUTES.values() for n in v if n not in _names]), (True, []))
    if PART is not None: todo = [t for t in todo if t[0] in SHARDS[PART]]  # this part's shard; the gate above proved the shards are a partition of the table
    _full = [n for n in _names if sub_of(n) == "full" and n not in ROUTES["full"]]
    print("MUTANT ROUTES: %s; %d with no route (run FULL as the fallback)%s" % (", ".join("%s %d" % (k, len([n for n in _names if sub_of(n) == k])) for k in ROUTES), len(_full), ": " + ", ".join(_full) if _full else ""), flush=True)
    if MUT_ON:
        _subs = sorted({sub_of(n) for n, _e in todo} | ({"core"} if todo else set()))  # the controls this part's mutants need (a full run: every sub-suite and core)
        with concurrent.futures.ThreadPoolExecutor(max(4, os.cpu_count() or 4)) as ex:
            ctls = {sub_: ex.submit(run_copy, "control-" + sub_, None, sub_) for sub_ in _subs}
            res = list(ex.map(lambda t: run_copy(*t), todo)); ctl = {k: v.result() for k, v in ctls.items()}
        for sub_, (cname, cres, cinfo) in sorted(ctl.items()):
            check("mutation: the control of the %s sub-suite (an unmutated copy) is GREEN" % sub_, cres, "GREEN")
            check("mutation: the %s sub-suite selects at least one check (%d PASS lines in the control)" % (sub_, cinfo[3]), cinfo[3] > 0, True)
        for n, verdict, info in res:
            d_ = next(x for x in MUTANTS if x[0] == n)[1]
            print("MUTANT %-16s %-52s %s %s" % (n, d_, "RED" if verdict == "RED" else "STAYED GREEN" if verdict == "GREEN" else verdict, "" if info is None or info[0] is None else "[%s] loaded %s->%s; first red: %s (%d s)" % (info[4], info[0][0], info[0][1], info[1][:1], info[2])))
            check("mutation: %s (%s) goes RED" % (n, d_), verdict, "RED")
        # TM-CT1216-6: the denominator. Every listed mutant ran and has a verdict; the log says how many were killed; a run with fewer than expected FAILS.
        n_killed = len([1 for _n, v, _i in res if v == "RED"])
        print("MUTANT DENOMINATOR: %d of %d mutants run, %d killed (the table has %d, the pin says %d, %d distinct verdicts; part %s)" % (len(res), len(todo), n_killed, len(_names), MUTANT_PIN[0], len({n_ for n_, _v, _i in res}), PART or "all"), flush=True)
        check("mutation: every mutant of the table ran, has one verdict and was killed", denominator_errs(len(todo), len(res), len({n_ for n_, _v, _i in res}), n_killed), [])
        # #2691: a part runs exactly its shard (a full run, all of the table), by name: not fewer, not a different one.
        check("mutation: this part ran exactly its shard of the table (%d mutants)" % len(todo), sorted(n_ for n_, _v, _i in res), sorted(SHARDS[PART]) if PART is not None else sorted(_names))
        tick("mutants")
    else:
        print("MUTANT DENOMINATOR: left out %d (CI passes --mutants)" % len(todo), flush=True)

for _d in TEMPS: shutil.rmtree(_d, ignore_errors=True)
if not os.environ.get("BOX_NO_MUTANTS"):
    check("cleanup: the suite and its children leave no temp entries",
          sorted(os.listdir(suite_tmp.name)), [])
else:
    check("cleanup: every temp dir this test made is gone", [d for d in TEMPS if os.path.exists(d)], [])
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
