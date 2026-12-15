#!/usr/bin/env python3
"""deploy/lib/cf-api.sh (cf_curl) against every case of deploy/lib/cf-retry-vectors.json (#2078).

A fake curl on PATH answers each case's answers in order: it writes the -D header file, the body to -o or stdout, the
-w http_code, and exits as curl would (28 on a timeout, 56 on a drop, 7 on no connection). cf_retry_sleep is redefined
to record the waits. Each case checks the requests sent, the waits, the code the caller sees, one stderr line per
retry with method, masked path, code and try, that the token is on curl stdin and never in argv or on stderr, and
that a body on stdin (-d @-) reaches every try. CF_API_SH points it at another copy (the mutation runs).

  python3 -I deploy/tests/cf-retry-shell-test.py
"""
import json
import os
import atexit
import shutil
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
import json, os, stat, sys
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
rec = {"argv": argv, "cfg": sys.stdin.read() if cfg == "-" else open(cfg).read() if cfg else "",
       "cfg_from_pipe": cfg == "-" and stat.S_ISFIFO(os.fstat(0).st_mode), "data": data}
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


ROOT_TMP = tempfile.mkdtemp(prefix="cfretry-run.")
atexit.register(shutil.rmtree, ROOT_TMP, True)


def mktmp():
    return tempfile.mkdtemp(prefix="cfretry.", dir=ROOT_TMP)


def run(answers, method, idem, extra="", stdin="", url=None, env_extra=None, raw=None, trace=False):
    d = mktmp()
    os.makedirs(os.path.join(d, "bin"))
    p = os.path.join(d, "bin", "curl")
    open(p, "w").write(FAKE)
    os.chmod(p, 0o755)
    json.dump(answers, open(os.path.join(d, "answers.json"), "w"))
    flag = "--cf-idempotent " if idem else ""
    call = raw or ('%s-s -m 5 -X %s %s -w "\\n%%{http_code}" "%s"' % (flag, method, extra, url or URL))
    script = ('set -euo pipefail; . "$1"; cf_retry_sleep() { echo "$1" >> "$CF_FAKE_DIR/sleeps"; }; '
              'rc=0; cf_curl %s > "$CF_FAKE_DIR/stdout" || rc=$?; echo "$rc" > "$CF_FAKE_DIR/rc"' % call)
    env = dict(os.environ, PATH=os.path.join(d, "bin") + ":" + os.environ["PATH"], CF_FAKE_DIR=d, CLOUDFLARE_API_TOKEN=TOKEN, TMPDIR=d)
    env.pop("CF_CURL_TOKEN", None)
    env.update(env_extra or {})
    try:
        pr = subprocess.run([os.environ.get("CF_TEST_BASH", "bash"), "-xc" if trace else "-c", script, "x", HELPER],
                            env=env, input=stdin, capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired:
        pr = subprocess.CompletedProcess([], 124, "", "TIMEOUT: cf_curl did not return in 30 s")
        open(os.path.join(d, "rc"), "w").write("timeout\n")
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
    check(c["name"] + ": the token arrives through a pipe on every try", all(TOKEN in k["cfg"] and k["cfg_from_pipe"] for k in calls), True)
    check(c["name"] + ": the token is never in argv", any(TOKEN in " ".join(k["argv"]) for k in calls), False)
    check(c["name"] + ": the temp dir is removed", left, [])

# #2420: use only fixture credentials, and report booleans so failures do not echo them.
pr, calls, _, _, rc, _ = run([{"status": 200}], "GET", False, trace=True)
check("xtrace: the request runs without printing the token", (rc, len(calls), TOKEN in pr.stderr), ("0", 1, False))
for bad in (TOKEN + "\n", TOKEN + '"', TOKEN + "\\", TOKEN + " "):
    pr, calls, _, _, rc, _ = run([{"status": 200}], "GET", False, env_extra={"CF_CURL_TOKEN": bad})
    check("malformed token: fail before curl with a fixed diagnostic",
          (rc, len(calls), "malformed Cloudflare API token" in pr.stderr, TOKEN in pr.stderr), ("2", 0, True, False))

# A body on stdin is read once and sent on every try.
pr, calls, sleeps, out, rc, left = run([{"status": 500, "body": ""}, {"status": 200, "body": "{}"}], "PUT", False, "--data-binary @-", "the-body")
check("stdin body: both tries send it", [k["data"] for k in calls], ["the-body", "the-body"])
# -o: the caller's file gets the last body; with -f a 4xx exits 22 as curl does.
d = mktmp()
pr, calls, sleeps, out, rc, left = run([{"status": 502, "body": "bad"}, {"status": 200, "body": "good"}], "GET", False, "-o %s/got" % d)
check("-o: the caller's file holds the last body", open(d + "/got").read(), "good")
pr, calls, sleeps, out, rc, left = run([{"status": 403, "body": "{}"}], "GET", False, "-f")
check("-f: a 403 exits 22, one try", (rc, len(calls)), ("22", 1))

# Fail closed (ernst rt1209 #1-#3): a form the parser cannot read, a second stdin body, another host, a caller's
# Authorization header or -K: exit 2, nothing sent, the reason on stderr.
U = URL
for label, raw in [
    ("clustered -sX POST", '-sX POST "%s"' % U),
    ("attached -XPOST", '-s -XPOST "%s"' % U),
    ("attached -d@-", '-s -X PUT -d@- "%s"' % U),
    ("-F file=@-", "-s -X POST -F 'file=@-' \"%s\"" % U),
    ("--data-binary @/dev/stdin", '-s -X PUT --data-binary @/dev/stdin "%s"' % U),
    ("two bodies on stdin", '-s -X PUT -d @- --data-binary @- "%s"' % U),
    ("a tenant site host", '-s "https://site-one.example.workers.dev/_dbping"'),
    ("an Authorization header", "-s -H 'Authorization: Bearer x' \"%s\"" % U),
    ("a caller -K", '-s -K /dev/null "%s"' % U),
    ("a host hidden behind #@", '-s "https://nonexistent.invalid#@api.cloudflare.com/client/v4/x"'),
    ("a second URL", '-s "%s" "https://nonexistent.invalid/second"' % U),
    ("a backslash in the URL", "-s 'https://nonexistent.invalid\\@api.cloudflare.com/client/v4/x'"),
]:
    pr, calls, sleeps, out, rc, left = run([{"status": 200, "body": "{}"}], "GET", False, raw=raw, stdin="b")
    check("refused, %s: exit 2 and nothing sent" % label, (rc, len(calls)), ("2", 0))
    check("refused, %s: says so" % label, "cf_curl: refused:" in pr.stderr, True)
# The knobs are digits only (ernst rt1209 #4): a word falls back to 4 tries; a $( ) in a knob never runs.
pr, calls, sleeps, out, rc, left = run([{"status": 503, "body": ""}], "GET", False, env_extra={"CF_RETRY_TRIES": "abc"})
check("CF_RETRY_TRIES=abc: the default 4 tries", len(calls), 4)
d0 = mktmp()
pr, calls, sleeps, out, rc, left = run([{"status": 503, "body": ""}], "GET", False,
                                       env_extra={"CF_RETRY_BASE_S": "x[$(touch %s/pwned)]" % d0, "CF_RETRY_AFTER_MAX_S": "a[$(touch %s/pwned)]" % d0})
check("a $( ) in CF_RETRY_BASE_S never runs", os.path.exists(d0 + "/pwned"), False)
check("a bad CF_RETRY_BASE_S falls back to 2 s", sleeps, [2, 4, 8])
pr, calls, sleeps, out, rc, left = run([{"status": 503, "body": ""}], "GET", False, env_extra={"CF_RETRY_TRIES": "99"})
check("CF_RETRY_TRIES is capped at 10", len(calls), 10)

print("cf-api.sh: %d failure(s)" % fails)
sys.exit(1 if fails else 0)
