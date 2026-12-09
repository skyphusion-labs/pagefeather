#!/usr/bin/env python3
"""deploy/lib/cf-api.sh (cf_curl) against every case of deploy/lib/cf-retry-vectors.json (#2078).

A fake curl on PATH answers each case's answers in order: it writes the -D header file, the body to -o or stdout, the
-w http_code, and exits as curl would (28 on a timeout, 56 on a drop, 7 on no connection). cf_retry_sleep is redefined
to record the waits. Each case checks the requests sent, the waits, the code the caller sees, one stderr line per
retry with method, masked path, code and try, that the token is in the -K file and never in argv or on stderr, and
that a body on stdin (-d @-) reaches every try. CF_API_SH points it at another copy (the mutation runs).

  python3 -I deploy/tests/cf-retry-shell-test.py
"""
import json
import os
import subprocess
import sys
import tempfile

for _k in ("CF_RETRY_TRIES", "CF_RETRY_BASE_S", "CF_RETRY_AFTER_MAX_S"):
    os.environ.pop(_k, None)  # the vectors are the defaults
HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "..", "lib")
HELPER = os.environ.get("CF_API_SH") or os.path.join(LIB, "cf-api.sh")
VEC = json.load(open(os.path.join(LIB, "cf-retry-vectors.json")))
TOKEN = "tok-SECRET-2078"
URL = "https://api.cloudflare.com/client/v4/accounts/0123abcd/workers/scripts/wp-one?x=1"
fails = 0

FAKE = r'''#!/usr/bin/env python3
import json, os, sys
d = os.environ["CF_FAKE_DIR"]
answers = json.load(open(os.path.join(d, "answers.json")))
n = len(open(os.path.join(d, "calls")).read().splitlines()) if os.path.exists(os.path.join(d, "calls")) else 0
a = answers[min(n, len(answers) - 1)]
argv = sys.argv[1:]
hdr = out = wfmt = cfg = None; fail = False; data = None; i = 0
while i < len(argv):
    x = argv[i]
    if x in ("-D", "-o", "-w", "-K", "-X", "-d", "--data-binary", "-H", "-m"):
        v = argv[i + 1]; i += 2
        if x == "-D": hdr = v
        elif x == "-o": out = v
        elif x == "-w": wfmt = v
        elif x == "-K": cfg = v
        elif x in ("-d", "--data-binary"): data = open(v[1:]).read() if v.startswith("@") else v
        continue
    if x.startswith("-") and not x.startswith("--") and "f" in x[1:]: fail = True
    i += 1
rec = {"argv": argv, "cfg": open(cfg).read() if cfg else "", "cfg_mode": oct(os.stat(cfg).st_mode & 0o777) if cfg else "", "data": data}
open(os.path.join(d, "calls"), "a").write(json.dumps(rec) + "\n")
if "error" in a:
    if wfmt: sys.stdout.write(wfmt.replace("\\n", "\n").replace("%{http_code}", "000"))
    sys.exit({"timeout": 28, "drop": 56, "connect": 7}[a["error"]])
h = "HTTP/2 %d \r\n" % a["status"]
if a.get("retry_after"): h += "retry-after: %s\r\n" % a["retry_after"]
open(hdr, "w").write(h + "\r\n")
body = a.get("body", "")
if fail and a["status"] >= 400:
    body = ""
if out: open(out, "w").write(body)
else: sys.stdout.write(body)
if wfmt: sys.stdout.write(wfmt.replace("\\n", "\n").replace("%{http_code}", str(a["status"])))
sys.exit(22 if fail and a["status"] >= 400 else 0)
'''


def check(name, got, want):
    global fails
    if got == want:
        print("ok   " + name)
    else:
        fails += 1
        print("FAIL %s: got %r, want %r" % (name, got, want))


def run(answers, method, idem, extra="", stdin=""):
    d = tempfile.mkdtemp(prefix="cfretry.")
    os.makedirs(os.path.join(d, "bin"))
    p = os.path.join(d, "bin", "curl")
    open(p, "w").write(FAKE)
    os.chmod(p, 0o755)
    json.dump(answers, open(os.path.join(d, "answers.json"), "w"))
    flag = "--cf-idempotent " if idem else ""
    script = ('set -euo pipefail; . "$1"; cf_retry_sleep() { echo "$1" >> "$CF_FAKE_DIR/sleeps"; }; '
              'rc=0; cf_curl %s-s -m 5 -X %s %s -w "\\n%%{http_code}" "%s" > "$CF_FAKE_DIR/stdout" || rc=$?; echo "$rc" > "$CF_FAKE_DIR/rc"'
              % (flag, method, extra, URL))
    env = dict(os.environ, PATH=os.path.join(d, "bin") + ":" + os.environ["PATH"], CF_FAKE_DIR=d, CLOUDFLARE_API_TOKEN=TOKEN, TMPDIR=d)
    pr = subprocess.run([os.environ.get("CF_TEST_BASH", "bash"), "-c", script, "x", HELPER], env=env, input=stdin, capture_output=True, text=True)
    rd = lambda f: open(os.path.join(d, f)).read() if os.path.exists(os.path.join(d, f)) else ""
    calls = [json.loads(x) for x in rd("calls").splitlines()]
    sleeps = [int(x) for x in rd("sleeps").split()]
    left = [f for f in os.listdir(d) if f.startswith("pf-cfapi.")]
    return pr, calls, sleeps, rd("stdout"), rd("rc").strip(), left


for c in VEC["cases"]:
    pr, calls, sleeps, out, rc, left = run(c["answers"], c["method"], c.get("idempotent", False))
    ex = c["expect"]
    check(c["name"] + ": requests sent", len(calls), ex["tries"])
    check(c["name"] + ": waits", sleeps, ex["sleeps"])
    last = out.rsplit("\n", 1)[-1]
    if "error" in ex:
        check(c["name"] + ": the caller sees curl's exit", rc, str({"timeout": 28, "drop": 56, "connect": 7}[ex["error"]]))
    else:
        check(c["name"] + ": the caller sees the last code", last, str(ex["status"]))
        check(c["name"] + ": stdout is the last try's only", out.count("\n"), 1)
    lines = [m for m in pr.stderr.splitlines() if "retrying in" in m]
    check(c["name"] + ": one stderr line per retry", len(lines), len(ex["sleeps"]))
    for i, m in enumerate(lines, 1):
        a = c["answers"][i - 1]
        label = {"connect": "no connection", "timeout": "a timeout", "drop": "a dropped connection"}.get(a.get("error"), "HTTP %s" % a.get("status"))
        ok = m.startswith("cf api: %s /accounts/<acct>/workers/scripts/wp-one answered %s" % (c["method"], label)) and ("try %d of 4" % i) in m
        check(c["name"] + ": retry line %d names method, path, code and try" % i, ok, True)
    check(c["name"] + ": stderr never holds the token, the account id or the query", any(s in pr.stderr for s in (TOKEN, "0123abcd", "x=1")), False)
    check(c["name"] + ": the token is in a mode-600 -K file on every try", all(TOKEN in k["cfg"] and k["cfg_mode"] == "0o600" for k in calls), True)
    check(c["name"] + ": the token is never in argv", any(TOKEN in " ".join(k["argv"]) for k in calls), False)
    check(c["name"] + ": the temp dir is removed", left, [])

# A body on stdin is read once and sent on every try.
pr, calls, sleeps, out, rc, left = run([{"status": 500, "body": ""}, {"status": 200, "body": "{}"}], "PUT", False, "--data-binary @-", "the-body")
check("stdin body: both tries send it", [k["data"] for k in calls], ["the-body", "the-body"])
# -o: the caller's file gets the last body; with -f a 4xx exits 22 as curl does.
d = tempfile.mkdtemp(prefix="cfretry.")
pr, calls, sleeps, out, rc, left = run([{"status": 502, "body": "bad"}, {"status": 200, "body": "good"}], "GET", False, "-o %s/got" % d)
check("-o: the caller's file holds the last body", open(d + "/got").read(), "good")
pr, calls, sleeps, out, rc, left = run([{"status": 403, "body": "{}"}], "GET", False, "-f")
check("-f: a 403 exits 22, one try", (rc, len(calls)), ("22", 1))

print("cf-api.sh: %d failure(s)" % fails)
sys.exit(1 if fails else 0)
