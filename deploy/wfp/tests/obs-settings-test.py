#!/usr/bin/env python3
"""Test of deploy/wfp/obs_settings.py against a stand-in API: the dispatch path and the ordinary
Worker path ("-", #394), the redact PATCH, the read-back, and the refusal when it does not read back.
No account. Run: python3 -I deploy/wfp/tests/obs-settings-test.py"""
import http.server, json, os, subprocess, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
OBS = os.path.join(HERE, "..", "obs_settings.py")
state = {"paths": [], "settings": {}, "broken": False, "stale": 0, "old": {}, "exports": {}, "bodies": {}, "no_exports_read": False, "drop_always": False,
         "n": 0, "fail": None, "c10002": 0}
# #1859 review: fail one call, or every call from one on. fail = (index, "500" | "close", persist).
def failing(h):
    f = state["fail"]
    if not f:
        return False
    i, mode, persist = f
    n = state["n"]; state["n"] += 1
    if n < i or (n > i and not persist):
        return False
    if mode == "close":
        h.close_connection = True  # no answer at all: the client sees the connection drop
    else:
        h._send(500, {"success": False, "errors": [{"message": "stand-in 500"}]})
    return True
# #1859: the page cache config every pagefeather user Worker uploads (exports.Pages.cache on, default off).
PAGES = {"Pages": {"type": "worker", "cache": {"enabled": True}}, "default": {"type": "worker", "cache": {"enabled": False}}}
import re
def skey(path):
    """The script a settings, script, deployments or versions path is about: "<ns>/<name>", "-" for an ordinary Worker."""
    m = re.match(r"^/workers/dispatch/namespaces/([^/]+)/scripts/([^/]+)", path) or re.match(r"^/workers/scripts/([^/]+)", path)
    return "%s/%s" % m.groups() if m.lastindex == 2 else "-/%s" % m.group(1)

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        self._send_bytes(code, json.dumps(obj).encode())
    def _send_bytes(self, code, body):
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        if failing(self): return
        state["paths"].append(("GET", self.path))
        if self.path == "/workers/scripts/wp-error/settings":
            return self._send_bytes(403, state["get_error"])
        if not self.path.endswith("/settings"):
            # #1859: where the live exports are read. A namespace script answers them on its script GET; an ordinary
            # Worker on the version of its latest deployment. no_exports_read: the read fails.
            if state["no_exports_read"]:
                return self._send(500, {"success": False, "errors": [{"message": "stand-in: no read"}]})
            ex = state["exports"].get(skey(self.path), PAGES)
            if "/dispatch/namespaces/" in self.path:
                return self._send(200, {"success": True, "result": {"script": {"exports": ex}}})
            if self.path.endswith("/deployments") and state.get("deploys_body") is not None:
                return self._send(200, state["deploys_body"])
            if self.path.endswith("/deployments"):
                return self._send(200, {"success": True, "result": {"deployments": [{"versions": [{"version_id": "v1", "percentage": 100}]}]}})
            return self._send(200, {"success": True, "result": {"resources": {"script_runtime": {"exports": ex}}}})
        if state["stale"] > 0 and self.path in state["old"]:
            # #481: a good PATCH that still reads back the old value for a while.
            state["stale"] -= 1
            return self._send(200, {"success": True, "result": {"observability": state["old"][self.path]}})
        self._send(200, {"success": True, "result": {"observability": state["settings"].get(self.path)}})
    def do_PATCH(self):
        n = int(self.headers.get("content-length", 0)); body = self.rfile.read(n).decode()
        if failing(self): return
        state["paths"].append(("PATCH", self.path))
        if self.path == "/workers/scripts/wp-patch-error/settings":
            return self._send(200, {"success": False, "errors": [{"message": state["patch_error"]}]})
        sent = json.loads(body[body.index("{"):body.rindex("}") + 1])
        obs = sent["observability"]
        # #2078 (cf1209-a2): Cloudflare answered 10002 on the settings PATCH. c10002 = how many of the redacting PATCHes
        # answer it (-1: every one); the logs-OFF PATCH of the fallback is never refused, so the fallback can run.
        if state["c10002"] != 0 and obs.get("redact_query_string") is True:
            state["c10002"] -= 1 if state["c10002"] > 0 else 0
            return self._send(500, {"success": False, "errors": [{"code": 10002, "message": "Internal server error"}]})
        state["bodies"][skey(self.path)] = sent
        # #1859, measured 2026-12-08: a settings PATCH makes a new version, and it keeps exports ONLY when the
        # PATCH sends them. drop_always: the platform drops them even then (the read-back must catch it).
        state["exports"][skey(self.path)] = None if state["drop_always"] else sent.get("exports")
        if state["broken"]: obs = dict(obs, redact_query_string=False)
        if state.get("off_null") and obs.get("enabled") is False: obs = None  # measured live: an OFF PATCH reads back as no observability
        if obs is not None and state.get("sticky") and obs.get("enabled") is False: obs = dict(obs, logs={"enabled": True})  # the master switch off, a sub-switch kept on
        if state.get("broken_traces") and obs.get("enabled"): obs = dict(obs, traces={"enabled": False})
        if state.get("broken_logs") and obs.get("enabled"): obs = dict(obs, enabled=False)  # the platform did not turn the logs on
        state["old"][self.path] = state["settings"].get(self.path)
        state["settings"][self.path] = obs
        self._send(200, {"success": True, "result": {}})

srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
env = dict(os.environ, CF_RETRY_BASE_S="0", WFP_API="http://127.0.0.1:%d" % srv.server_port, CLOUDFLARE_API_TOKEN="test", OBS_READBACK_DELAYS="0,0.01,0.01,0.01")
fails = 0
def check(name, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + name); fails += 0 if ok else 1
def run(*args, token="test"):
    return subprocess.run([sys.executable, "-I", OBS, *args], env=dict(env, CLOUDFLARE_API_TOKEN=token), capture_output=True, text=True)

on = {"enabled": True, "head_sampling_rate": 1}
canary = "fixture-token-" + "z" * 27
r = run("redact", "-", "wp-error", token=canary + "\n")
check("invalid Authorization header fails without printing the token",
      r.returncode == 1 and canary not in r.stdout + r.stderr and "ValueError" in r.stderr)
state["get_error"] = (canary + " access denied " + "." * 150 + canary).encode()
r = run("redact", "-", "wp-error", token=canary)
check("HTTP error redacts both token copies before truncating the body",
      r.returncode == 1 and canary[:20] not in r.stdout + r.stderr
      and "access denied" in r.stderr and r.stderr.count("HTTP 403") == 1)
state["get_error"] = b"access denied"
r = run("redact", "-", "wp-error", token="")
check("an empty token leaves the HTTP error message intact",
      r.returncode == 1 and "access denied" in r.stderr and "[redacted]" not in r.stderr)
state["settings"]["/workers/scripts/wp-patch-error/settings"] = dict(on)
state["patch_error"] = "PATCH refused " + canary + "." * 210 + "past the limit"
r = run("redact", "-", "wp-patch-error", token=canary)
check("a failed PATCH prints a bounded message without the token",
      r.returncode == 1 and "PATCH refused" in r.stderr
      and canary not in r.stdout + r.stderr and "past the limit" not in r.stderr)
state["settings"]["/workers/scripts/wp-a-lean/settings"] = dict(on)
r = run("redact", "-", "wp-a-lean")
check('"-" redacts an ordinary Worker: exit 0', r.returncode == 0)
check('  it used /workers/scripts/<name>/settings', ("PATCH", "/workers/scripts/wp-a-lean/settings") in state["paths"])
check('  and it reads back redact_query_string true', state["settings"]["/workers/scripts/wp-a-lean/settings"].get("redact_query_string") is True)
state["settings"]["/workers/dispatch/namespaces/wp-wfp/scripts/site-x/settings"] = dict(on)
r = run("redact", "wp-wfp", "site-x")
check("a namespace keeps the dispatch path", r.returncode == 0 and ("PATCH", "/workers/dispatch/namespaces/wp-wfp/scripts/site-x/settings") in state["paths"])
state["broken"] = True; state["settings"]["/workers/scripts/wp-b/settings"] = dict(on)
r = run("redact", "-", "wp-b")
check("a redaction that does not read back fails (exit 1)", r.returncode == 1)
check("  it read back 4 times before it failed", r.stderr.count("read-back ") == 4 and "after 4 read-backs" in r.stderr)
state["broken"] = False
# #481: the read-back reads false once, then true: the retry passes it, and it logs each attempt.
state["settings"]["/workers/scripts/wp-e/settings"] = dict(on); state["stale"] = 1
r = run("redact", "-", "wp-e")
check("a read-back false once, then true: exit 0", r.returncode == 0)
check("  it logged read-back 1/4 false and 2/4 true", "read-back 1/4: redact_query_string=None" in r.stderr and "read-back 2/4: redact_query_string=True" in r.stderr)
state["settings"]["/workers/scripts/wp-f/settings"] = dict(on); state["stale"] = 1
r = run("redact-or-off", "-", "wp-f")
check("redact-or-off: false once, then true: exit 0 and the logs stay on", r.returncode == 0 and state["settings"]["/workers/scripts/wp-f/settings"].get("enabled") is True)
state["settings"]["/workers/scripts/wp-g/settings"] = dict(on); state["stale"] = 99
r = run("redact-or-off", "-", "wp-g")
check("redact-or-off: false on every read-back still fails closed: exit 2 (the off cannot read back either) and the hand line", r.returncode == 2 and "after 4 read-backs" in r.stderr and "turn it off by hand" in r.stderr)
state["stale"] = 0
state["broken"] = False
r = run("redact", "-", "wp-off")
check("observability off: nothing to redact, exit 0, no PATCH", r.returncode == 0 and ("PATCH", "/workers/scripts/wp-off/settings") not in state["paths"])
# redact-or-off (#394): a redaction that does not read back turns observability OFF.
state["broken"] = True; state["settings"]["/workers/scripts/wp-c/settings"] = dict(on)
r = run("redact-or-off", "-", "wp-c")
check("redact-or-off: a failed redaction exits 1", r.returncode == 1)
check("  and the script's observability reads back OFF", state["settings"]["/workers/scripts/wp-c/settings"].get("enabled") is False)
state["broken"] = False; state["settings"]["/workers/scripts/wp-d/settings"] = dict(on)
r = run("redact-or-off", "-", "wp-d")
check("redact-or-off: a good redaction exits 0 and leaves the logs on", r.returncode == 0 and state["settings"]["/workers/scripts/wp-d/settings"].get("enabled") is True)
# #2078 (cf1209-a2, site cf1209aa, 2026-12-09): ONE 10002 on the settings PATCH, then success: the call passes on try 2.
state["settings"]["/workers/scripts/wp-r1/settings"] = dict(on); state["c10002"] = 1; k = len(state["paths"])
r = run("redact-or-off", "-", "wp-r1")
check("#2078 one 10002 on the PATCH, then success: exit 0, logs on and redacted", r.returncode == 0 and state["settings"]["/workers/scripts/wp-r1/settings"].get("redact_query_string") is True and state["settings"]["/workers/scripts/wp-r1/settings"].get("enabled") is True)
check("  the PATCH was sent twice (try 1 refused, try 2 landed)", state["paths"][k:].count(("PATCH", "/workers/scripts/wp-r1/settings")) == 2)
# 10002 on EVERY try of the redacting PATCH: the tries run out and the redact-or-off fallback runs unchanged (logs OFF read back, exit 1).
state["settings"]["/workers/scripts/wp-r2/settings"] = dict(on); state["c10002"] = -1; k = len(state["paths"])
r = run("redact-or-off", "-", "wp-r2")
state["c10002"] = 0
check("#2078 10002 on every try: the fallback turns the logs OFF, read back (exit 1)", r.returncode == 1 and state["settings"]["/workers/scripts/wp-r2/settings"].get("enabled") is False and "now OFF (read back)" in r.stderr)
check("  the redacting PATCH was tried 4 times, then the one OFF PATCH", state["paths"][k:].count(("PATCH", "/workers/scripts/wp-r2/settings")) == 5)
# #1859: a settings PATCH drops exports unless it sends them, so every redaction must keep the Pages cache config.
r = run("redact", "-", "wp-a-lean")
check("#1859 redact keeps an ordinary Worker's exports (Pages cache on): exit 0", r.returncode == 0)
check("  its exports read back unchanged after the PATCH", state["exports"].get("-/wp-a-lean") == PAGES)
check("  the PATCH body carried them", state["bodies"].get("-/wp-a-lean", {}).get("exports") == PAGES)
r = run("redact", "wp-wfp", "site-x")
check("#1859 redact keeps a namespace script's exports: exit 0 and read back", r.returncode == 0 and state["exports"].get("wp-wfp/site-x") == PAGES)
state["settings"]["/workers/scripts/wp-disp/settings"] = dict(on); state["exports"]["-/wp-disp"] = None
r = run("redact", "-", "wp-disp")
check("#1859 a script with no exports (a dispatcher): exit 0, and the PATCH sends none", r.returncode == 0 and "exports" not in state["bodies"].get("-/wp-disp", {}))
state["settings"]["/workers/scripts/wp-h/settings"] = dict(on); state["no_exports_read"] = True; n = len(state["paths"])
r = run("redact", "-", "wp-h")
check("#1859 exports cannot be read: redact refuses (exit 1) with no PATCH", r.returncode == 1 and ("PATCH", "/workers/scripts/wp-h/settings") not in state["paths"][n:])
r = run("redact-or-off", "-", "wp-h")
check("  redact-or-off then still turns the logs OFF (privacy first)", r.returncode == 1 and state["settings"]["/workers/scripts/wp-h/settings"].get("enabled") is False)
state["no_exports_read"] = False
state["settings"]["/workers/scripts/wp-i/settings"] = dict(on); state["drop_always"] = True
r = run("redact", "-", "wp-i")
check("#1859 exports that do not read back after the PATCH: redact fails (exit 1)", r.returncode == 1 and "exports did not read back" in r.stderr)
state["drop_always"] = False
# #1859 review: every failure path ends redacted (rc 0), or with the logs read back OFF (rc 1), or loud (rc 2 and the
# "turn it off by hand" line). Never rc 0 with logs on and no redaction, never a traceback. Each call of a
# redact-or-off (settings GET, exports GET, PATCH, exports GET, settings GET, then the fallback's calls) fails in
# turn: once (a transient fault) and from then on (an outage), as an HTTP 500 and as a dropped connection.
for persist in (False, True):
    for mode in ("500", "close"):
        for i in range(9):
            name = "fx-%s-%s-%d" % (mode, "p" if persist else "t", i)
            sp = "/workers/dispatch/namespaces/wp-wfp/scripts/%s/settings" % name
            state["settings"][sp] = dict(on); state["n"] = 0; state["fail"] = (i, mode, persist)
            r = run("redact-or-off", "wp-wfp", name)
            state["fail"] = None
            fin = state["settings"].get(sp) or {}
            redacted = fin.get("enabled") is True and fin.get("redact_query_string") is True
            off = fin.get("enabled") is False
            good = "Traceback" not in r.stderr and (
                (r.returncode == 0 and redacted) or (r.returncode == 1 and off) or (r.returncode == 2 and "turn it off by hand" in r.stderr))
            check("#1859 fault at call %d (%s, %s): rc %d, final %s" % (i, mode, "outage" if persist else "once", r.returncode,
                  "redacted" if redacted else "OFF" if off else "ON UNREDACTED"), good and not (r.returncode == 0 and not redacted))
# A settings GET that fails (500) is not "logs are off": redact exits 1, no PATCH.
state["settings"]["/workers/scripts/wp-j/settings"] = dict(on); state["n"] = 0; state["fail"] = (0, "500", True); k = len(state["paths"])
r = run("redact", "-", "wp-j"); state["fail"] = None
check("#1859 an unreadable settings GET: redact exits 1 and does not say nothing to redact", r.returncode == 1 and "nothing to redact" not in r.stdout and ("PATCH", "/workers/scripts/wp-j/settings") not in state["paths"][k:])
# NIT: exports {} sent as none and read back as null is not a mismatch.
state["settings"]["/workers/scripts/wp-k/settings"] = dict(on); state["exports"]["-/wp-k"] = {}
r = run("redact", "-", "wp-k")
check("#1859 exports {} vs null after the PATCH: not a mismatch, exit 0", r.returncode == 0)
# NIT: a wrong answer shape is unreadable, not "no exports": no redaction PATCH.
state["settings"]["/workers/scripts/wp-l/settings"] = dict(on); state["exports"]["-/wp-l"] = "not-a-dict"; k = len(state["paths"])
r = run("redact", "-", "wp-l")
check("#1859 exports of the wrong shape: redact refuses (exit 1), no PATCH", r.returncode == 1 and ("PATCH", "/workers/scripts/wp-l/settings") not in state["paths"][k:])
# #1859 review: a 200 success whose result or deployments have the wrong type (an ordinary Worker) is unreadable,
# never a crash that exits 1 ("logs read back OFF") while the logs are on: rc 2 with the hand line, or logs OFF read back.
WRONG = [{"success": True, "result": "x"}, {"success": True, "result": {"deployments": "x"}}, {"success": True, "result": {"deployments": ["x"]}},
         {"success": True, "result": {"deployments": [{"versions": "x"}]}}, {"success": True, "result": {"deployments": [{"versions": ["x"]}]}},
         {"success": True, "result": ["x"]}]
for j, body in enumerate(WRONG):
    name = "wp-wt%d" % j; sp = "/workers/scripts/%s/settings" % name
    state["settings"][sp] = dict(on); state["deploys_body"] = body
    r = run("redact-or-off", "-", name)
    state["deploys_body"] = None
    fin = state["settings"].get(sp) or {}
    check("#1859 wrong-typed deployments answer %d: rc %d, final %s, traceback %s (want logs OFF read back at rc 1, or rc 2 with the hand line)" % (
          j, r.returncode, "OFF" if fin.get("enabled") is False else "ON", "Traceback" in r.stderr),
          "Traceback" not in r.stderr and ((r.returncode == 1 and fin.get("enabled") is False) or (r.returncode == 2 and "turn it off by hand" in r.stderr)))
# #1859 review: an unexpected crash (here a real one: no CLOUDFLARE_API_TOKEN, a KeyError before any call) exits 2
# with the hand line, never 1 ("logs read back OFF") and never a traceback.
state["settings"]["/workers/scripts/wp-crash/settings"] = dict(on)
r = subprocess.run([sys.executable, "-I", OBS, "redact-or-off", "-", "wp-crash"], env={k: v for k, v in env.items() if k != "CLOUDFLARE_API_TOKEN"}, capture_output=True, text=True)
check("#1859 a crash: rc %d, traceback %s (want rc 2, the hand line, no traceback)" % (r.returncode, "Traceback" in r.stderr),
      r.returncode == 2 and "turn it off by hand" in r.stderr and "Traceback" not in r.stderr)
# #1892: the window between the upload and the redaction. A deploy of a logs-on config UPLOADS a logs-off copy
# (prepare-deploy), then after-deploy turns the logs on, the redaction and the exports in ONE PATCH, read back.
import atexit, shutil, tempfile
cd = tempfile.mkdtemp(prefix="obs-1892-")
atexit.register(shutil.rmtree, cd, True)  # never leak a temp dir per run
def conf(name, text):
    p = os.path.join(cd, name)
    with open(p, "w") as f: f.write(text)
    return p
ON_T = 'name = "w1892"\nmain = "w.js"\n\n[observability]\nenabled = true\nhead_sampling_rate = 1\n[observability.logs]\nenabled = true\ninvocation_logs = false\n'
conf("on.toml", ON_T)
conf("env.toml", 'name = "base"\nmain = "w.js"\n[observability]\nenabled = true\n[env.lean]\nname = "wp-lean"\n[env.lean.observability]\nenabled = true\n[env.plain]\n[env.plain.observability]\nenabled = false\n')
conf("off.toml", 'name = "w1892off"\nmain = "w.js"\n\n[observability]\nenabled = false\n')
def prep(*args, creds=True, here=cd, extra=None):
    out = os.path.join(cd, "prep.out")
    e = dict(env if creds else {k: v for k, v in env.items() if k != "CLOUDFLARE_API_TOKEN"}, **(extra or {}))
    r = subprocess.run([sys.executable, "-I", OBS, "prepare-deploy", out, *args], env=e, capture_output=True, text=True, cwd=here)
    words = open(out, "rb").read().split(b"\0")[:-1] if r.returncode == 0 else []
    return r, [w.decode() for w in words][1:]  # the first word is the mode (DRY or REAL), see below
r, w = prep("--config", "on.toml", "--dispatch-namespace", "ns1")
tmp = w[0] if w else ""
check("#1892 prepare-deploy of a logs-on config: a temp config next to it, and the argv uses it", r.returncode == 0 and os.path.dirname(tmp) == cd and w[1:] == ["--config", tmp, "--dispatch-namespace", "ns1"])
j = json.load(open(tmp)) if tmp else {}
check("  the uploaded copy has the logs OFF and keeps the rest (name, main)", j.get("observability") == {"enabled": False} and j.get("name") == "w1892" and j.get("main") == "w.js")
check("  and no logs-on key survives anywhere in it", '"enabled": true' not in open(tmp).read() if tmp else False)
check("  the temp config is private (mode 600)", (os.stat(tmp).st_mode & 0o777) == 0o600 if tmp else False)
r, w = prep("--config=on.toml"); check("#1892 --config=X form is swapped", r.returncode == 0 and w[1:] == ["--config=%s" % w[0]])
r, w = prep("-c", "on.toml"); check("#1892 -c X form is swapped", r.returncode == 0 and w[1:] == ["-c", w[0]])
r, w = prep("--env", "lean", "--config", "env.toml"); j = json.load(open(w[0])) if w else {}
check("#1892 an --env deploy: the top level AND the env's own observability are OFF", j.get("observability") == {"enabled": False} and j["env"]["lean"]["observability"] == {"enabled": False} and j["env"]["lean"]["name"] == "wp-lean")
conf("tail.toml", 'name = "wp-tail-test"\ntail_consumers = [{service = "fixture-tail"}]\n')
r, w = prep("--config", "tail.toml")
check("#1951 a tail consumer warns even when Workers Logs are off", r.returncode == 0 and "tail_consumers" in r.stderr and "unredacted" in r.stderr)
conf("streaming-tail.toml", 'name = "wp-tail-test"\nstreaming_tail_consumers = [{service = "fixture-tail"}]\n[env.plain]\nname = "wp-plain"\n')
r, w = prep("--config", "streaming-tail.toml")
check("#2473 a streaming tail consumer warns even when Workers Logs are off", r.returncode == 0 and "WARNING: streaming_tail_consumers" in r.stderr and "unredacted" in r.stderr)
r, w = prep("--config", "streaming-tail.toml", "--env", "plain")
check("#2473 the top-level streaming tail does not warn for an env without one", r.returncode == 0 and "streaming_tail_consumers" not in r.stderr)
r, w = prep("--env", "plain", "--config", "env.toml"); check("#1892 an env whose own block is off: nothing is prepared", r.returncode == 0 and w[0] == "")
r, w = prep("--config", "off.toml"); check("#1892 a logs-off config is uploaded as it is", r.returncode == 0 and w == ["", "--config", "off.toml"])
r, w = prep("--dry-run", "--config", "on.toml"); check("#1892 --dry-run is passed through", r.returncode == 0 and w == ["", "--dry-run", "--config", "on.toml"])
r, w = prep("--config", "on.toml", creds=False)
check("#1892 logs on and no credentials: refused BEFORE any upload (exit != 0, says nothing was uploaded)", r.returncode != 0 and "nothing was uploaded" in r.stderr)
shutil_conf = conf("wrangler.toml", ON_T)
r, w = prep(); check("#1892 no --config: the wrangler.toml in the working directory is swapped in by --config", r.returncode == 0 and w[1:] == ["--config", w[0]])
os.remove(shutil_conf)

# #1892 review: a config or env selection this cannot prove is refused, before any upload.
os.makedirs(os.path.join(cd, "sub")); os.makedirs(os.path.join(cd, "jd"))
conf("jd/wrangler.toml", 'name = "x"\n'); conf("jd/wrangler.json", "{}")
for label, args, kw in [
    ("CLOUDFLARE_ENV with no --env", ("--config", "env.toml"), {"extra": {"CLOUDFLARE_ENV": "lean"}}),
    ("CLOUDFLARE_ENV that --env does not match", ("--config", "env.toml", "--env", "plain"), {"extra": {"CLOUDFLARE_ENV": "lean"}}),
    ("a config in a parent directory", (), {"here": os.path.join(cd, "sub")}),
    ("a positional script path", ("--config", "off.toml", "./w.js"), {}),
    ("--cwd", ("--cwd", cd), {"here": os.path.join(cd, "sub")}),
    ("a wrangler.json beside a wrangler.toml", (), {"here": os.path.join(cd, "jd")}),
    ("an unknown flag", ("--config", "on.toml", "--future-flag"), {}),
]:
    r, w = prep(*args, **kw)
    check("#1892 refused before any upload: %s (exit %d)" % (label, r.returncode), r.returncode != 0 and "nothing was uploaded" in r.stderr and w == [])
r, w = prep("--config", "env.toml", "--env", "lean", extra={"CLOUDFLARE_ENV": "lean"}); check("#1892 CLOUDFLARE_ENV equal to --env passes", r.returncode == 0 and w[0] != "")
r, w = prep("--config", "on.toml", "--secrets-file", "s.json", "--var", "A:1", "--containers-rollout", "immediate", "--minify"); check("#1892 known value and boolean flags pass, and their values are not read as positionals", r.returncode == 0 and w[0] != "")
# #1892 review 2: dry-run is decided on argv words; env files are read before the env is picked.
for label, args in [("--dry-run false", ("--config", "on.toml", "--dry-run", "false")), ("--dry-run=false", ("--config", "on.toml", "--dry-run=false")),
                    ("--message followed by the word --dry-run", ("--config", "on.toml", "--message", "--dry-run"))]:
    r, w = prep(*args); check("#1892 refused before any upload: %s (exit %d)" % (label, r.returncode), r.returncode != 0 and "nothing was uploaded" in r.stderr and w == [])
r, w = prep("--config", "on.toml", "--message", "ship --dry-run now"); check("#1892 a --message that only CONTAINS --dry-run is a real deploy: prepared", r.returncode == 0 and w[0] != "")
r, w = prep("--config", "on.toml", "--dry-run"); check("#1892 the exact word --dry-run: passed through, nothing prepared", r.returncode == 0 and w == ["", "--config", "on.toml", "--dry-run"])
out_mode = lambda: open(os.path.join(cd, "prep.out"), "rb").read().split(b"\0")[0].decode()
r, w = prep("--config", "on.toml", "--dry-run"); check("#1892 the mode word says DRY for the exact word --dry-run", out_mode() == "DRY")
r, w = prep("--config", "on.toml", "--message", "x --dry-run y"); check("#1892 and REAL for a value that merely contains it", out_mode() == "REAL")
for flag in ("--version", "-v"):
    r, w = prep("--config", "env.toml", "--env", "lean", flag)
    check("#1892 %s is NOT a dry run: refused before any upload" % flag, r.returncode != 0 and "nothing was uploaded" in r.stderr and w == [])
r, w = prep("--help"); check("#1892 --help: passed through, nothing prepared", r.returncode == 0 and w == ["", "--help"])
for fname, body, args, want_refuse in [
    (".env", "CLOUDFLARE_ENV=lean\n", ("--config", "env.toml"), True),
    (".env.local", "CLOUDFLARE_ENV=lean\n", ("--config", "env.toml"), True),
    ("custom.env", "CLOUDFLARE_ENV=lean\n", ("--config", "env.toml", "--env-file", "custom.env"), True),
    ("custom.env", "CLOUDFLARE_ENV=lean\n", ("--config", "env.toml", "--env-file", "custom.env/"), True),
    ("custom.env", "CLOUDFLARE_ENV=lean\n", ("--config", "env.toml", "--env-file", "custom.env/."), True),
    (".env", 'export CLOUDFLARE_ENV="lean" # c\n', ("--config", "env.toml", "--env", "plain"), False),
    (".env", "\ufeffCLOUDFLARE_ENV=lean\n", ("--config", "env.toml"), True),
    (".env", "A=1\u2028CLOUDFLARE_ENV=lean\n", ("--config", "env.toml"), True),
    (".env", "CLOUDFLARE_ENV=lean\n", ("--config", "env.toml", "--env", "lean"), False),
    (".env", "OTHER=1\n", ("--config", "env.toml"), False),
]:
    ep = conf(fname, body)
    r, w = prep(*args); os.remove(ep)
    check("#1892 env file %s %r with %s: %s" % (fname, body.strip(), " ".join(args[2:]) or "no --env", "refused" if want_refuse else "allowed"),
          (r.returncode != 0 and "nothing was uploaded" in r.stderr and w == []) if want_refuse else r.returncode == 0)
vault_env = {"DOTENV_KEY": "fixture-key"}
for name, flags in ((".env.vault", ()), (".env.local.vault", ()),
                    ("custom.env.vault", ("--env-file", "custom.env")),
                    ("custom.env.vault", ("--env-file", "custom.env.vault")),
                    ("v.env.vault", ("--env-file", "v.env/")),
                    ("v.env.vault", ("--env-file", "v.env.vault/"))):
    path = conf(name, "DOTENV_VAULT_DEVELOPMENT=fixture-ciphertext\n")
    r, w = prep("--config", "env.toml", *flags, extra=vault_env)
    check("#1952 encrypted env file %s requires --env" % name,
          r.returncode != 0 and "encrypted env file" in r.stderr and "fixture-key" not in r.stderr and w == [])
    r, w = prep("--config", "env.toml", "--env", "plain", *flags, extra=vault_env)
    check("#1952 encrypted env file %s is allowed with --env" % name, r.returncode == 0)
    os.remove(path)
# traces carry the URL too: a traces-only config is uploaded off and applied in the one PATCH
conf("tr.toml", 'name = "w1892tr"\nmain = "w.js"\n[observability.traces]\nenabled = true\n')
r, w = prep("--config", "tr.toml"); j = json.load(open(w[0])) if w and w[0] else {}
check("#1892 a traces-only config is prepared too: uploaded with the observability OFF", r.returncode == 0 and j.get("observability") == {"enabled": False})

def after(*args):
    return subprocess.run([sys.executable, "-I", OBS, "after-deploy", *args], env=env, capture_output=True, text=True, cwd=cd)
P = "/workers/scripts/w1892/settings"
state["settings"].pop(P, None); state["exports"]["-/w1892"] = PAGES; k = len(state["paths"])
r = after("--config", "on.toml")
sent = state["bodies"].get("-/w1892", {}).get("observability", {})
check("#1892 after-deploy from the logs-OFF state: exit 0", r.returncode == 0)
check("  ONE PATCH carries logs on, logs.enabled, redaction and the exports", [p for p in state["paths"][k:] if p[0] == "PATCH"] == [("PATCH", P)] and sent.get("enabled") is True and sent.get("redact_query_string") is True and sent.get("logs", {}).get("enabled") is True and state["bodies"]["-/w1892"].get("exports") == PAGES)
check("  and it reads back logs on, redacted", state["settings"][P].get("enabled") is True and state["settings"][P].get("redact_query_string") is True)
state["settings"].pop(P, None); state["broken"] = True
r = after("--config", "on.toml"); state["broken"] = False
check("#1892 a redaction that does not read back: exit 3 and the logs read back OFF", r.returncode == 3 and state["settings"][P].get("enabled") is False)
state["settings"].pop(P, None); state["drop_always"] = True
r = after("--config", "on.toml"); state["drop_always"] = False
check("#1892 exports that do not read back: exit 3 and the logs read back OFF", r.returncode == 3 and state["settings"][P].get("enabled") is False)
state["settings"].pop(P, None); state["broken_logs"] = True
r = after("--config", "on.toml"); state["broken_logs"] = False
check("#1892 logs that do not read back ON: exit 3 and the logs read back OFF", r.returncode == 3 and state["settings"][P].get("enabled") is False)
PT = "/workers/scripts/w1892tr/settings"
state["settings"].pop(PT, None); state["exports"]["-/w1892tr"] = PAGES
r = after("--config", "tr.toml")
check("#1892 a traces-only config sends logs.enabled FALSE and invocation_logs false (live: the master switch alone turned the logs on)", state["bodies"].get("-/w1892tr", {}).get("observability", {}).get("logs") == {"enabled": False, "invocation_logs": False})
check("#1892 traces: the one PATCH turns them on with the redaction, read back", r.returncode == 0 and state["settings"][PT].get("traces", {}).get("enabled") is True and state["settings"][PT].get("redact_query_string") is True)
state["settings"].pop(PT, None); state["broken_traces"] = True
r = after("--config", "tr.toml"); state["broken_traces"] = False
check("#1892 traces that do not read back on: exit 3 and the logs read back OFF", r.returncode == 3 and state["settings"][PT].get("enabled") is False)
# #1892 review 2: the off fallback sends an explicit OFF (master, logs AND traces) and the read-back checks the sub-keys.
state["settings"]["/workers/scripts/wp-offx/settings"] = {"enabled": True, "logs": {"enabled": True}, "traces": {"enabled": True}}; state["broken"] = True
r = run("redact-or-off", "-", "wp-offx"); state["broken"] = False
sent = state["bodies"].get("-/wp-offx", {}).get("observability", {})
check("#1892 the off fallback PATCH sends enabled, logs.enabled and traces.enabled all false", r.returncode == 1 and sent.get("enabled") is False and sent.get("logs", {}).get("enabled") is False and sent.get("traces", {}).get("enabled") is False)
state["settings"]["/workers/scripts/wp-offy/settings"] = {"enabled": True, "logs": {"enabled": True}}; state["broken"] = True; state["sticky"] = True
r = run("redact-or-off", "-", "wp-offy"); state["broken"] = False; state["sticky"] = False
check("#1892 an off whose master reads false but whose logs sub-switch reads true is NOT read back off: exit 2 and the hand line", r.returncode == 2 and "turn it off by hand" in r.stderr)
state["settings"]["/workers/scripts/wp-offz/settings"] = {"enabled": True, "logs": {"enabled": True}}; state["broken"] = True; state["off_null"] = True
r = run("redact-or-off", "-", "wp-offz"); state["broken"] = False; state["off_null"] = False
check("#1892 an OFF that reads back as NO observability (null, as the live API answers) is off: exit 1, not 2", r.returncode == 1 and state["settings"]["/workers/scripts/wp-offz/settings"] is None)
PO = "/workers/scripts/w1892off/settings"
state["settings"][PO] = dict(on); k = len(state["paths"])
r = after("--config", "off.toml")
check("#1892 a logs-off deploy that left logs ON and unredacted (the LIVE read, not the TOML): redacted, exit 0", r.returncode == 0 and state["settings"][PO].get("redact_query_string") is True and "NOT redacted" in r.stderr)
state["settings"][PO] = None; k = len(state["paths"])
r = after("--config", "off.toml")
check("#1892 a logs-off deploy that left them off: exit 0, no PATCH", r.returncode == 0 and not [p for p in state["paths"][k:] if p[0] == "PATCH"])
# The deploy wrapper (#394): the upload, then redact-or-off, in one script under set -e.
w = open(os.path.join(HERE, "..", "..", "..", "runtime", "deploy-a-lean.sh")).read()
check("deploy-a-lean.sh runs under set -euo pipefail", "set -euo pipefail" in w)
i_dep = w.find('../deploy/wr deploy --env a-paid-lean "$@"'); i_red = w.find("obs_settings.py redact-or-off - wp-a-lean")
check("  it deploys, then redact-or-off (in that order)", 0 <= i_dep < i_red)
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
