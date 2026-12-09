#!/usr/bin/env python3
"""Tests of the np1209 npx box job (tools/box/jobs/np1209-npx, #2051). No network, no Cloudflare, no PlanetScale, no Vultr.
  python3 -I tools/box/tests/np1209-test.py          (box-test.py runs it, so CI does)
The REAL job.sh, prep.sh and untrusted.sh text runs under bash on stubs (npx, npm, pscale, curl) with /root and /home/pfjob mapped to a temp dir, as
box-test.py does for the user-data. The stubs prove the order, the guards and the shell logic; they do not prove npm, npx, the Cloudflare API, PlanetScale or
cloud-init: the first real run is the proof. A mutation phase edits job.sh once per guard (each edit proved loaded) and each must turn this suite RED.
Set BOX_NO_MUTANTS to skip the mutation phase (box-test.py's own mutation copies do)."""
import hashlib, http.server, json, os, re, shutil, subprocess, sys, tarfile, tempfile, threading
HERE = os.path.dirname(os.path.abspath(__file__))
JD = os.path.join(HERE, "..", "jobs", "np1209-npx")
fails = 0
TEMPS = []
def check(name, got, want):
    global fails
    if got == want: print("PASS " + name)
    else: print("FAIL %s: got [%s], want [%s]" % (name, got, want)); fails += 1
def find_bash():
    for c in ("/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash", shutil.which("bash") or ""):
        if c and os.path.exists(c):
            v = subprocess.run([c, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout.strip()
            if v.isdigit() and int(v) >= 4: return c
    return None
BASH = find_bash()
check("a bash 4+ is available to run the job", BASH is not None, True)
if BASH is None: sys.exit(1)
read = lambda n: open(os.path.join(JD, n)).read()
JOB, PREP, UNT = read("job.sh"), read("prep.sh"), read("untrusted.sh")

SITE, ZONE = "np1209x", "t1209.example.net"
KV, HD, ACCT, ZID = "d" * 32, "a" * 32, "b" * 32, "c" * 32
# planted fakes (gitleaks:allow): the values the redaction and the creds2 scope tests look for
CF, PSC, PSCID, PSR, PSRID, ADMINPW = "cftoken-zq7-planted-aaaa", "pscreate-zq7-planted-bbbb", "pscid-zq7-planted-cccc", "psremove-zq7-planted-dddd", "psrid-zq7-planted-eeee", "adminpw-zq7-planted-ffff"
INTEGRITY = re.search(r"^EXPECT_INTEGRITY=(\S+)", JOB, re.M).group(1)

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body=b"ok", extra=()):
        self.send_response(code)
        for k, v in extra: self.send_header(k, v)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path.startswith("/wp-admin/"): self._send(200, b"<h1>Dashboard</h1>")
        else: self._send(200)
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0)); body = self.rfile.read(n).decode()
        self._send(302, b"", [("Location", "/wp-admin/")]) if ADMINPW in body else self._send(200)
SRV = http.server.HTTPServer(("127.0.0.1", 0), H); PORT = SRV.server_address[1]
threading.Thread(target=SRV.serve_forever, daemon=True).start()

STUB_NPX = r'''#!/bin/bash
echo "npx $* | PS=${PLANETSCALE_SERVICE_TOKEN:-} | CF=${CLOUDFLARE_API_TOKEN:+SET} PSC=${PS_CREATE_TOKEN:+SET} | C2=$(test -e "$STUB_RT/creds2.env" && echo yes || echo no) | CWD=$PWD" >> "$STUB_R/events.log"
[ "${1:-}" = --yes ] && shift; shift   # the spec
sub="$*"
case "$sub" in
  --version) mkdir -p "$HOME/.npm/_npx/abc/node_modules"
     case "${STUB_LOCK:-ok}" in
       ok) printf '{"packages":{"node_modules/pagefeather":{"integrity":"%s"}}}' "$STUB_INTEGRITY" > "$HOME/.npm/_npx/abc/node_modules/.package-lock.json";;
       badint) printf '{"packages":{"node_modules/pagefeather":{"integrity":"sha512-other"}}}' > "$HOME/.npm/_npx/abc/node_modules/.package-lock.json";;
       extra) printf '{"packages":{"node_modules/pagefeather":{"integrity":"%s"},"node_modules/evil":{}}}' "$STUB_INTEGRITY" > "$HOME/.npm/_npx/abc/node_modules/.package-lock.json";;
     esac
     echo "${STUB_NPX_VERSION:-0.4.1}"; exit 0;;
  --help) printf 'pagefeather %s\n\ncommands:\n  site      x\n  onboard   x\n  setup     x\n  teardown  x\n' "${STUB_NPX_VERSION:-0.4.1}"; exit 0;;
  "onboard planetscale"*) f=""; for a in "$@"; do [ "$p" = --out ] && f=$a; p=$a; done
     ( umask 177; printf 'HYPERDRIVE_ID=%s\nSQL_MODE=x\nPROVIDER=planetscale\nPS_ORG=org1\nPS_DATABASE=%s\nMADE_BY=onboard\n' "$STUB_HD" "${STUB_ONBOARD_DB:-$STUB_SITE}" > "$f" ); echo '{"hyperdrive_id":"x"}'; exit 0;;
  "setup "*) [ "${STUB_FAIL:-}" = setup ] && { echo "setup failed (stub)"; exit 1; }; echo "setup done. WFP_KV_ID=$STUB_KV"; exit 0;;
  "site add"*) [ -n "${STUB_DBSWAP:-}" ] && { c=$(cat onboard.env); printf '%s\n' "${c//PS_DATABASE=$STUB_SITE/PS_DATABASE=otherdb}" > onboard.env; }
     [ -n "${STUB_LEAK:-}" ] && echo "leak: $STUB_ADMINPW $CLOUDFLARE_API_TOKEN $PLANETSCALE_SERVICE_TOKEN" >&2
     echo "{\"installed\": true, \"admin\": {\"user\": \"admin\", \"password\": \"$STUB_ADMINPW\"}}"; echo "site check: ok" >&2; exit 0;;
  "site remove"*) echo "site remove ok"; exit 0;;
  "teardown "*) if [ "${STUB_TEARDOWN:-0}" = 3 ]; then echo "teardown is NOT complete: see left alone"; exit 3; fi
     : > "$STUB_R/torn"; echo "teardown done: every piece was deleted and read back gone."; exit 0;;
esac
echo "stub npx: unknown $sub"; exit 64'''
STUB_NPM = r'''#!/bin/bash
echo "npm $* | CF=${CLOUDFLARE_API_TOKEN:+SET} PSC=${PS_CREATE_TOKEN:+SET}${PLANETSCALE_SERVICE_TOKEN:+SET}" >> "$STUB_R/events.log"
case "$*" in
  "config get registry") echo "${STUB_REGISTRY:-https://registry.npmjs.org/}";;
  "ls -g"*) [ -n "${STUB_GLOBAL:-}" ] && echo /usr/lib/node_modules/pagefeather;;
  *dist.integrity*) echo "${STUB_INTEGRITY}";;
  *dist.attestations*) echo "https://registry.example/attestations";;
  *" version"*) echo "${STUB_NPM_VERSION:-0.4.1}";;
esac
exit 0'''
STUB_PSCALE = r'''#!/bin/bash
echo "pscale $* | PS=${PLANETSCALE_SERVICE_TOKEN:-}" >> "$STUB_R/events.log"
case "$1" in
  version) echo "pscale version 0.360.0";;
  org) echo "org1";;
  api) if [ -f "$STUB_R/dbdeleted" ]; then echo "404 Not Found: database does not exist" >&2; exit 1; fi; echo '{"cloudflare_billed": true}';;
  database) [ -n "${STUB_LEAK:-}" ] && echo "leak: $PLANETSCALE_SERVICE_TOKEN" >&2
     case "$2" in show) [ -n "${STUB_SHOW0:-}" ] && { echo "database $3 exists"; exit 0; }; echo "database $3 does not exist in organization org1"; exit 2;; delete) [ -n "${STUB_DBSTAY:-}" ] || : > "$STUB_R/dbdeleted";; esac;;
esac
exit 0'''
STUB_CURL = r'''#!/bin/bash
out=""; fmt=""; method=GET; url=""; a=("$@")
for ((i=0;i<$#;i++)); do case "${a[i]}" in -o) out=${a[i+1]};; -w) fmt=${a[i+1]};; -X) method=${a[i+1]};; esac; done
url="${a[$#-1]}"
echo "curl $method $url" >> "$STUB_R/events.log"; echo "$*" >> "$STUB_R/curl-argv.log"
torn=0; [ -f "$STUB_R/torn" ] && torn=1
body='{"success":true,"result":[]}'; code=200
case "$url" in
  */zones/$STUB_ZID) zn=$STUB_ZONE; [ "${STUB_PRE:-}" = zone ] && zn=other.example.net; body="{\"success\":true,\"result\":{\"name\":\"$zn\"}}";;
  */workers/dispatch/namespaces) if [ "${STUB_PRE:-}" = ns ] && [ $torn = 0 ]; then body='{"success":true,"result":[{"namespace_name":"other-sprint"}]}'; fi
     [ "${STUB_PRE:-}" = nsread ] && { code=500; body='{"success":false,"errors":[{"code":1}]}'; }
     [ -n "${STUB_NSLEFT:-}" ] && [ $torn = 1 ] && body='{"success":true,"result":[{"namespace_name":"wp-wfp"}]}';;
  */custom_hostnames/fallback_origin) if [ "${STUB_PRE:-}" = fo ] && [ $torn = 0 ]; then body='{"success":true,"result":{"origin":"fallback.other.example"}}'
     elif [ "${STUB_PRE:-}" = fo500 ]; then code=500; body='{"success":false}'
     else code=404; body='{"success":false,"errors":[{"code":1551}]}'; fi;;
  */dns_records*) if [ "${STUB_PRE:-}" = dns ] && [ $torn = 0 ]; then body='{"success":true,"result":[{"type":"AAAA","content":"100::","name":"x.example"}]}'; fi
     [ "${STUB_PRE:-}" = dnsread ] && { code=500; body='{"success":false}'; };;
  */hyperdrive/configs/*) if [ "$method" = DELETE ]; then : > "$STUB_R/hddeleted"; body='{"success":true,"result":null}'
     elif [ -f "$STUB_R/hddeleted" ] && [ -z "${STUB_HDSTAY:-}" ]; then code=404; body='{"success":false}'
     else body="{\"success\":true,\"result\":{\"name\":\"${STUB_HDNAME:-$STUB_SITE}\"}}"; fi;;
  */r2/buckets) body='{"success":true,"result":{"buckets":[]}}';;
esac
[ -n "$out" ] && printf '%s' "$body" > "$out"
[ "$fmt" = '%{http_code}' ] && printf '%s' "$code"
exit 0'''
STUB_NEED2 = '''#!/bin/bash
echo "need-creds2" >> "$STUB_R/events.log"
printf 'PS_REMOVE_TOKEN_ID=%s\\nPS_REMOVE_TOKEN=%s\\n' "$STUB_PSRID" "$STUB_PSR" > "$STUB_RT/creds2.env"; chmod 600 "$STUB_RT/creds2.env"
[ -n "${STUB_C2EXTRA:-}" ] && echo "EXTRA=1" >> "$STUB_RT/creds2.env"
echo "creds2 read"'''

def mkstub(d, name, body):
    p = os.path.join(d, name); open(p, "w").write(body if body.startswith("#!") else "#!/bin/bash\n" + body); os.chmod(p, 0o755)

def render(text, site=SITE, zone=ZONE):
    return text.replace("__SITE__", site).replace("__ZONE__", zone)

def run_job(text, env=None, creds=None, prework=None, site=SITE, limit=120):
    """Run job text under bash with /root and /home/pfjob mapped into a temp dir. Returns a dict: rc, log (events), out dir, root dir, step logs."""
    R = tempfile.mkdtemp(); TEMPS.append(R)
    for d in ("root/out", "home", "bin", "stubs"): os.makedirs(os.path.join(R, d))
    t = render(text, site=site)
    one = lambda a, b: (t.count(a) == 1) or sys.exit("harness: %r occurs %d times" % (a, t.count(a)))
    a = 'CHECKOUT_ROOTS="/root /home/pfjob /opt /srv /tmp"'; one(a, 0)
    t = t.replace(a, 'CHECKOUT_ROOTS="@@ROOTS@@"')
    a = "ORIGIN=https://$SITE.$ZONE"; one(a, 0)
    t = t.replace(a, "ORIGIN=http://127.0.0.1:%d" % PORT)
    t = re.sub(r"/root", R + "/root", t); t = t.replace("/home/pfjob/work", R + "/home").replace("@@ROOTS@@", "%s/root %s/home" % (R, R))
    st = os.path.join(R, "stubs")
    mkstub(st, "npx", STUB_NPX); mkstub(st, "npm", STUB_NPM); mkstub(st, "pscale", STUB_PSCALE); mkstub(st, "curl", STUB_CURL); mkstub(st, "sleep", "exit 0")
    mkstub(R + "/root", "need-creds2", STUB_NEED2)
    ck = creds if creds is not None else "CLOUDFLARE_API_TOKEN=%s\nCLOUDFLARE_ACCOUNT_ID=%s\nWFP_SAAS_ZONE_ID=%s\nPSCALE_ORG=org1\nPS_CREATE_TOKEN_ID=%s\nPS_CREATE_TOKEN=%s\n" % (CF, ACCT, ZID, PSCID, PSC)
    open(R + "/root/creds.env", "w").write(ck); os.chmod(R + "/root/creds.env", 0o600)
    open(R + "/root/findings-prep.txt", "w").write("FINDING from prep (stub)\n")
    for f in ("untrusted-version.txt", "untrusted-help.txt"): open(R + "/home/" + f, "w").write("0.4.1\n")
    if prework: prework(R)
    e = {"PATH": st + ":/usr/bin:/bin:/usr/sbin:/sbin", "STUB_R": R, "STUB_RT": R + "/root", "STUB_KV": KV, "STUB_HD": HD, "STUB_SITE": site, "STUB_ADMINPW": ADMINPW,
         "STUB_INTEGRITY": INTEGRITY, "STUB_ZID": ZID, "STUB_ZONE": ZONE, "STUB_PSR": PSR, "STUB_PSRID": PSRID, "TRIES": "1", "HOME": R + "/root"}
    e.update(env or {})
    f = os.path.join(R, "job.sh"); open(f, "w").write(t)
    p = subprocess.run([BASH, f], env=e, capture_output=True, text=True, timeout=limit)
    ev = open(R + "/events.log").read().splitlines() if os.path.exists(R + "/events.log") else []
    return {"rc": p.returncode, "ev": ev, "R": R, "out": R + "/root/out", "stderr": p.stderr}
def npx_subs(r): return [re.sub(r"^npx --yes \S+ ", "", l.split(" | ")[0]) for l in r["ev"] if l.startswith("npx ")]
def npx_words(r): return [" ".join(s.split()[:2]) if s.split()[:1] in (["site"], ["onboard"]) else s.split()[0] for s in npx_subs(r)]
def tar_text(r):
    p = r["out"] + "/out.tgz"
    if not os.path.exists(p): return None
    s = ""
    with tarfile.open(p) as t:
        for m in t.getmembers():
            if m.isfile(): s += t.extractfile(m).read().decode("utf-8", "replace") + "\n"
    return s
def read_out(r, n):
    p = os.path.join(r["out"], n); return open(p).read() if os.path.exists(p) else None
def idx(ev, pat): return next((i for i, l in enumerate(ev) if pat in l), None)

def suite(JOBT, label=""):
    """Every behavioural check against one job text. Returns the list of failing check names (the global `fails` is untouched)."""
    global fails
    before = fails; names = []
    def chk(name, got, want):
        n0 = fails; check(label + name, got, want)
        if fails != n0: names.append(name)
    # A. the happy path: the order, the redaction, the creds2 scope
    r = run_job(JOBT)
    chk("happy: the job ends 0", r["rc"], 0)
    chk("happy: every product step is npx, in the ruled order", npx_words(r), ["--version", "onboard planetscale", "setup", "site add", "site remove", "teardown"])
    chk("happy: every npx call names the pinned spec and nothing else", all(re.match(r"^npx (--yes )?pagefeather@0\.4\.1( |$)", l) for l in r["ev"] if l.startswith("npx ")), True)
    chk("happy: the pre-check reads the account before setup", (idx(r["ev"], "dispatch/namespaces") or 99) < (idx(r["ev"], " setup ") or 0), True)
    chk("happy: the pre-check reads the namespace, the fallback origin and the 100:: records", [bool(idx(r["ev"], x)) for x in ("workers/dispatch/namespaces", "custom_hostnames/fallback_origin", "content=100")], [True, True, True])
    chk("happy: every product step runs in the new work folder", all(l.endswith("np1209-work") for l in r["ev"] if l.startswith("npx ")), True)
    chk("happy: site add ran in np1209-work", any(l.startswith("npx --yes pagefeather@0.4.1 site add") and l.endswith("np1209-work") for l in r["ev"]), True)
    chk("happy: the database delete came after the site remove, the Hyperdrive delete and the creds2 fetch", (idx(r["ev"], "site remove") or 99) < (idx(r["ev"], "curl DELETE") or 99) < (idx(r["ev"], "need-creds2") or 99) < (idx(r["ev"], "pscale database delete") or 99) < (idx(r["ev"], " teardown ") or 99), True)
    chk("happy: the Hyperdrive config is read before it is deleted", (idx(r["ev"], "curl GET https://api.cloudflare.com/client/v4/accounts/%s/hyperdrive/configs/%s" % (ACCT, HD)) or 99) < (idx(r["ev"], "curl DELETE") or 99), True)
    npx_ev = [l for l in r["ev"] if l.startswith("npx ")]
    chk("creds2 timing: no creds2.env is on disk during any npx call (site remove, teardown included)", [l for l in npx_ev if "| C2=no |" not in l], [])
    chk("creds order: no npm call and no first npx call sees a Cloudflare or PlanetScale credential", [l for l in r["ev"] if l.startswith("npm ") and ("CF=SET" in l or "PSC=SET" in l)] + [l for l in npx_ev[:1] if "CF=SET" in l or "PSC=SET" in l or "| PS= |" not in l], [])
    chk("creds order: the instrument sees the token in a later npx call (positive control)", "CF=SET" in " ".join(npx_ev[1:]), True)
    chk("creds scope: the create token reaches onboard and no other npx call", [l.split(" | ")[0].split()[3] for l in npx_ev if "| PS= |" not in l], ["onboard"])
    argv = open(r["R"] + "/curl-argv.log").read() if os.path.exists(r["R"] + "/curl-argv.log") else ""
    chk("curl: the argv log has the calls (positive control) and never holds the Cloudflare token", (len(argv) > 200 and "api.cloudflare.com" in argv and "-K" in argv, CF in argv), (True, False))
    chk("happy: teardown ran with --yes", any(" teardown --zone-name %s --yes " % ZONE in l + " " for l in r["ev"]), True)
    chk("happy: out.tgz shipped and no STOP.txt", (os.path.exists(r["out"] + "/out.tgz"), os.path.exists(r["out"] + "/STOP.txt")), (True, False))
    tt = tar_text(r) or ""
    chk("happy: the tar holds the steps and the findings", ("steps.txt" in " ".join(os.listdir(r["out"])) or "rc 0" in tt, "FINDING no package command deletes" in tt), (True, True))
    chk("happy: no planted secret is in the shipped files (positive control below)", [v for v in (CF, PSC, PSCID, PSR, PSRID, ADMINPW) if v in tt], [])
    chk("happy: the shipped files are not empty (the absence above is not an empty read)", len(tt) > 500 and "np1209-work" in tt or "site add" in tt, True)
    chk("happy: the epoch UTC of the add is recorded", bool(re.search(r"site add finished at epoch \d{10} \(UTC\)", tt)), True)
    chk("happy: the http checks passed on the stub site", "ok   admin login answers 302" in tt and "ok   /wp-admin/ answers 200 and shows the Dashboard" in tt, True)
    ps = [l for l in r["ev"] if l.startswith("pscale ")]
    chk("creds2: the database delete ran with the REMOVE token (positive control)", ([l for l in ps if "database delete" in l] or [""])[0].endswith("PS=" + PSR), True)
    chk("creds2: no npx step ever held the remove token", [l for l in r["ev"] if l.startswith("npx ") and PSR in l], [])
    chk("creds2: the read-back after the delete holds the create token again (the subshell kept it)", [l for l in ps if l.startswith("pscale org list")][-1].endswith("PS=" + PSC), True)
    chk("creds2: the remove token reached no pscale call before the delete step", [l for l in ps if PSR in l and "database" not in l and not l.startswith("pscale api")], [])
    # a secret that a step PRINTS (stderr of site add, of the delete) is masked in every shipped file: a leak run, with its own positive control (the raw job.log holds it)
    r = run_job(JOBT, env={"STUB_LEAK": "1"})
    tt = tar_text(r) or ""
    chk("leak run: the job still ends 0", r["rc"], 0)
    chk("leak run: the redactor found and replaced occurrences (positive control for the masking below)", bool(re.search(r"redact: \d+ values, \d+ files, [1-9]\d* occurrences", tt)), True)
    chk("leak run: no planted secret is in the shipped files", [v for v in (CF, PSC, PSCID, PSR, PSRID, ADMINPW) if v in tt], [])
    chk("leak run: the shipped files show the mask where the leak was", tt.count("[REDACTED]") >= 3, True)
    # B. the account pre-check: STOP 19, no setup, no teardown
    for pre, what in (("ns", "a WfP namespace is already present"), ("fo", "a fallback origin is already set"), ("dns", "a 100:: DNS record is on the zone"), ("nsread", "the namespace list cannot be read"), ("zone", "the zone name is not the constant ZONE"), ("fo500", "the fallback origin cannot be read"), ("dnsread", "the 100:: list cannot be read")):
        r = run_job(JOBT, env={"STUB_PRE": pre})
        chk("precheck (%s): the job stops with exit 19" % what, r["rc"], 19)
        chk("precheck (%s): no setup, onboard, site or teardown ran" % what, [w for w in npx_words(r) if w != "--version"], [])
        chk("precheck (%s): no pscale call and no write to Cloudflare" % what, ([l for l in r["ev"] if l.startswith("pscale ")], [l for l in r["ev"] if l.startswith("curl ") and not l.startswith("curl GET")]), ([], []))
        stop = read_out(r, "STOP.txt") or ""
        chk("precheck (%s): STOP.txt says so, with no value" % what, ("pre-check failed" in stop, "STOP:" in stop, CF in stop), (True, True, False))
    # C. the site name
    for bad in ("demo", "psa1206x", "x-np1209", "np1209" + "y" * 40, "NP1209x"):
        r = run_job(JOBT, site=bad)
        chk("site name %r is refused before any call" % bad[:12], (r["rc"], r["ev"]), (9, []))
    # D. the new empty folder and the no-checkout rule
    r = run_job(JOBT, prework=lambda R: (os.makedirs(R + "/root/np1209-work"), open(R + "/root/np1209-work/leftover.txt", "w").write("x")))
    chk("a work folder that is not empty fails the job at the first step", (r["rc"], npx_subs(r)), (22, []))
    def checkout(R_):
        os.makedirs(R_ + "/home/some/pagefeather/deploy/provision"); open(R_ + "/home/some/pagefeather/deploy/provision/cli.mjs", "w").write("x")
    r = run_job(JOBT, prework=checkout)
    chk("a checkout of the repository on the box fails the job before any npx call", (r["rc"], npx_subs(r)), (22, []))
    def gitdir(R_): os.makedirs(R_ + "/root/elsewhere/.git")
    r = run_job(JOBT, prework=gitdir)
    chk("a .git folder on the box fails the job before any npx call", (r["rc"], npx_subs(r)), (22, []))
    def cachedir(R_): os.makedirs(R_ + "/root/.npm/_npx/abc/node_modules/pagefeather/deploy/provision"); open(R_ + "/root/.npm/_npx/abc/node_modules/pagefeather/deploy/provision/cli.mjs", "w").write("x")
    r = run_job(JOBT, prework=cachedir)
    chk("an npx cache that exists before the run fails the job at resolve, before any npx call", (r["rc"], npx_subs(r), "2 resolve" in (read_out(r, "STOP.txt") or "")), (22, [], True))
    for what, pw, env in (("a node_modules in the home", lambda R_: os.makedirs(R_ + "/root/node_modules"), {}), ("a package.json in the home", lambda R_: open(R_ + "/root/package.json", "w").write("{}"), {}),
                          ("an .npmrc in the home", lambda R_: open(R_ + "/root/.npmrc", "w").write("x=1\n"), {}), ("a registry override in the npm config", None, {"STUB_REGISTRY": "https://evil.example/"}),
                          ("an npm_config_ variable", None, {"npm_config_registry": "https://evil.example/"}), ("a global install of pagefeather", None, {"STUB_GLOBAL": "1"})):
        r = run_job(JOBT, env=env, prework=pw)
        chk("%s fails the job at resolve, before any npx call" % what, (r["rc"], npx_subs(r)), (22, []))
    for what, lk in (("an npx install whose lockfile integrity is not the pin", "badint"), ("an npx install with another package in the lockfile", "extra"), ("an npx install with no hidden lockfile", "none")):
        r = run_job(JOBT, env={"STUB_LOCK": lk})
        chk("%s stops the job after the first npx call" % what, (r["rc"], npx_subs(r)), (22, ["--version"]))
    # E. the version pin
    r = run_job(JOBT, env={"STUB_INTEGRITY": "sha512-other"})
    chk("an integrity that is not the pinned one stops the job before any npx call", (r["rc"], npx_subs(r)), (22, []))
    r = run_job(JOBT, env={"STUB_NPM_VERSION": "0.4.2"})
    chk("a version npm resolves that is not 0.4.1 stops the job", (r["rc"], npx_subs(r)), (22, []))
    r = run_job(JOBT, env={"STUB_NPX_VERSION": "0.4.2"})
    chk("a version the package prints that is not 0.4.1 stops the job before onboard", (r["rc"], [w for w in npx_words(r) if w != "--version"]), (22, []))
    # F. a failing step stops FAILED, later steps do not run, the results still ship
    r = run_job(JOBT, env={"STUB_FAIL": "setup"})
    chk("a failing step: the job ends 22", r["rc"], 22)
    chk("a failing step: nothing after it ran", [w for w in npx_words(r) if w not in ("--version", "onboard planetscale", "setup")], [])
    stop = read_out(r, "STOP.txt") or ""
    chk("a failing step: STOP.txt names the step and the laptop clean-up", ("setup" in stop, "remove them by name from the laptop" in stop), (True, True))
    chk("a failing step: out.tgz still ships", os.path.exists(r["out"] + "/out.tgz"), True)
    r = run_job(JOBT, env={"STUB_TEARDOWN": "3"})
    chk("teardown exit 3 is a FAIL (not a pass)", (r["rc"], "teardown" in (read_out(r, "STOP.txt") or "")), (22, True))
    chk("teardown exit 3: the readbacks did not run", [l for l in r["ev"] if "rb-" in l or "/r2/buckets" in l], [])
    # G. the deletes: names proven before each, the order of the creds2 fetch, and the read-backs
    r = run_job(JOBT, env={"STUB_HDNAME": "other-sprint-hd"})
    chk("a Hyperdrive config with another name is not deleted (no DELETE call, no creds2, no database delete)", (r["rc"], [l for l in r["ev"] if l.startswith("curl DELETE") or "need-creds2" in l or "database delete" in l]), (22, []))
    r = run_job(JOBT, env={"STUB_HDSTAY": "1"})
    chk("a Hyperdrive config still there after the DELETE fails the job before the database delete", (r["rc"], [l for l in r["ev"] if "database delete" in l]), (22, []))
    r = run_job(JOBT, env={"STUB_DBSWAP": "1"})
    chk("an onboard.env that names another database after the add: the database delete is refused", (r["rc"], [l for l in r["ev"] if "database delete" in l], [w for w in npx_words(r) if w == "teardown"]), (22, [], []))
    r = run_job(JOBT, env={"STUB_C2EXTRA": "1"})
    chk("a creds2.env with an extra key ends the job with 21 before the database delete and the teardown", (r["rc"], [l for l in r["ev"] if "database delete" in l], [w for w in npx_words(r) if w == "teardown"]), (21, [], []))
    r = run_job(JOBT, env={"STUB_SHOW0": "1"})
    chk("a database that pscale database show still shows fails the job before teardown", (r["rc"], [w for w in npx_words(r) if w == "teardown"]), (22, []))
    r = run_job(JOBT, env={"STUB_DBSTAY": "1"})
    chk("a database the create token still reads after the delete fails the job before teardown", (r["rc"], [w for w in npx_words(r) if w == "teardown"]), (22, []))
    r = run_job(JOBT, env={"STUB_NSLEFT": "1"})
    chk("a namespace left after the teardown fails the readbacks", (r["rc"], "readbacks" in (read_out(r, "STOP.txt") or "")), (22, True))
    r = run_job(JOBT, env={"STUB_ONBOARD_DB": "otherdb"})
    chk("an onboard.env that names another database stops the job before setup", (r["rc"], [w for w in npx_words(r) if w in ("setup", "site add")]), (22, []))
    # H. the creds list is a fixed allowlist
    r = run_job(JOBT, creds="CLOUDFLARE_API_TOKEN=%s\nCLOUDFLARE_ACCOUNT_ID=%s\n" % (CF, ACCT))
    chk("a creds file that lacks a key stops the job with 19 and no npx call", (r["rc"], npx_subs(r)), (19, []))
    r = run_job(JOBT, creds="CLOUDFLARE_API_TOKEN=%s\nCLOUDFLARE_ACCOUNT_ID=%s\nWFP_SAAS_ZONE_ID=%s\nPSCALE_ORG=org1\nPS_CREATE_TOKEN_ID=a\nPS_CREATE_TOKEN=b\nEXTRA=1\n" % (CF, ACCT, ZID))
    chk("a creds file with an extra key stops the job with 19", r["rc"], 19)
    return names

def static_rules(job, prep, unt):
    bad = []
    code = lambda t: re.sub(r'echo "[^"]*"', "echo", "\n".join(l for l in t.splitlines() if not l.lstrip().startswith("#")))
    j, p, u = code(job), code(prep), code(unt)
    if re.search(r"\bgit (clone|checkout|pull)\b|\bnpm (ci|install|i)\b|\bterraform\b|\./deploy/|deploy/wfp/(up|site|down)", "\n".join((j, p, u))): bad.append("a clone, an npm install, terraform or a repository script is used")
    if re.search(r"\bpip3? install|\bapt-get install[^\n]*\b(git|terraform|jq|zip|unzip|lsof)\b", p): bad.append("prep installs something the job must find missing")
    if [i.strip() for i in re.findall(r"apt-get install -yq ([^>\n]*)", p)] != ["nodejs"]: bad.append("prep installs more than Node")
    if "sha256sum" not in p or not re.search(r"^PSCALE_SHA256=[0-9a-f]{64}\b", p, re.M): bad.append("the pscale .deb is not checksummed")
    for n, t in (("job", j), ("untrusted", u)):
        for l in t.splitlines():
            if re.search(r"\bnpx\s+(?!--yes\s+\"\$SPEC\")", l): bad.append("%s: an npx line without the pinned spec: %s" % (n, l.strip()[:60]))
    if not re.search(r"^PKG_VERSION=0\.4\.1$", j, re.M) or not re.search(r"^PKG_VERSION=0\.4\.1$", u, re.M): bad.append("the package version is not the constant 0.4.1 in both files")
    if len(re.findall(r'\. "\$RT/creds2\.env"', j)) != 1 or "\nps_delete() (" not in j: bad.append("creds2 is not sourced exactly once, inside the ps_delete subshell")
    if re.search(r"set -x|set -[a-z]*x", job + prep + unt): bad.append("set -x")
    if re.search(r"\bdate\b(?! -u)", re.sub(r'echo "[^"]*"', "", j)): bad.append("a local-time date call")
    if re.search(r"(?:^|[;&|(`]|\bdo\b|\bthen\b)\s*curl (?!-q )", j + "\n" + p + "\n" + u, re.M): bad.append("a curl without -q first")
    if "delete_databases" in job.replace("NO organization delete_databases", ""): bad.append("organization delete access")
    wp = job[job.find("<<'PY'", job.find("wpcheck.py")):]; wp = wp[:wp.find("\nPY\n")]
    if len(re.findall(r"urllib\.request\.Request\(", wp)) < 2 or any('"User-Agent": UA' not in c for c in re.findall(r"urllib\.request\.Request\([^\n]*", wp)): bad.append("an http request without the User-Agent")
    if re.findall(r"^\s*DELETE_DATABASE=(\S+)", j, re.M) != ["$SITE"]: bad.append("DELETE_DATABASE is not assigned from the constant SITE alone")
    for l in (j + "\n" + p + "\n" + u).splitlines():
        if "curl " in l and "CLOUDFLARE_API_TOKEN" in re.sub(r"-K <\(printf [^)]*\)", "", l): bad.append("a Cloudflare token on a curl command line: " + l.strip()[:50])
    if not (0 < job.find("\nstep resolve ") < job.find('. "$RT/creds.env"')): bad.append("creds.env is sourced before step resolve")
    order = ["no-checkout", "resolve", "pscale", "onboard", "setup", "site-add", "wp-checks", "site-remove", "hyperdrive-delete", "need-creds2", "ps-delete", "ps-gone", "teardown", "readbacks"]
    pos = [job.find("\nstep %s " % n) for n in order]
    if -1 in pos or pos != sorted(pos): bad.append("the steps are not all there in the ruled order")
    if not (job.find("\npre_rc=0") > job.find("\nstep resolve") and job.find("\npre_rc=0") < job.find("\nstep setup ")): bad.append("the account pre-check is not between resolve and setup")
    if not re.search(r"^\[\[ \$SITE =~ \^np1209", job, re.M): bad.append("no np1209 prefix check on SITE")
    return bad

check("static: every rule holds for the three scripts", static_rules(JOB, PREP, UNT), [])
for what, args in (("a git clone in job", (JOB + "\ngit clone x\n", PREP, UNT)), ("npm ci in prep", (JOB, PREP + "\nnpm ci\n", UNT)), ("terraform in prep", (JOB, PREP.replace("nodejs >", "nodejs terraform >"), UNT)),
                   ("an extra prep install", (JOB, PREP.replace("install -yq nodejs", "install -yq nodejs jq"), UNT)), ("no pscale checksum", (JOB, PREP.replace("sha256sum", "true"), UNT)),
                   ("an npx line without the pin", (JOB + '\nnpx --yes pagefeather site list\n', PREP, UNT)), ("a repository script", (JOB + "\n./deploy/wfp/up.sh\n", PREP, UNT)),
                   ("a version other than 0.4.1 in untrusted", (JOB, PREP, UNT.replace("PKG_VERSION=0.4.1", "PKG_VERSION=0.4.2"))),
                   ("creds2 sourced twice", (JOB + '\n. "$RT/creds2.env"\n', PREP, UNT)), ("set -x", (JOB.replace("set -euo pipefail", "set -euxo pipefail", 1), PREP, UNT)),
                   ("a local date call", (JOB + "\nT=$(date +%s)\n", PREP, UNT)), ("a bare curl", (JOB.replace("curl -q -sS -o", "curl -sS -o", 1), PREP, UNT)),
                   ("org delete access", (JOB + "\n# delete_databases\n", PREP, UNT)), ("no User-Agent", (JOB.replace('headers={"User-Agent": UA}', 'headers={}'), PREP, UNT)),
                   ("steps out of order", (JOB.replace("\nstep teardown teardown_zone\n", "\n").replace("\nstep hyperdrive-delete hyperdrive_delete\n", "\nstep hyperdrive-delete hyperdrive_delete\nstep teardown teardown_zone\n"), PREP, UNT)),
                   ("DELETE_DATABASE read from onboard.env", (JOB.replace("  DELETE_DATABASE=$SITE\n", "  DELETE_DATABASE=$(sed -n 's/^PS_DATABASE=//p' onboard.env)\n"), PREP, UNT)),
                   ("a token on a curl argv", (JOB + '\ncurl -q -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" x\n', PREP, UNT)),
                   ("creds.env sourced before resolve", (JOB.replace('step resolve resolve\nset -a; . "$RT/creds.env"; set +a\n', 'set -a; . "$RT/creds.env"; set +a\nstep resolve resolve\n'), PREP, UNT)),
                   ("no site prefix check", (JOB.replace("^np1209", "^x1209"), PREP, UNT))):
    check("static: planted violation caught: %s" % what, static_rules(*args) != [], True)
for n in ("job.sh", "prep.sh", "untrusted.sh"): check("%s parses (bash -n)" % n, subprocess.run([BASH, "-n", os.path.join(JD, n)], capture_output=True).returncode, 0)

# untrusted.sh: the real text under bash, on a stub npx, in a temp HOME
def run_unt(text, env=None, prework=None):
    R = tempfile.mkdtemp(); TEMPS.append(R); os.makedirs(R + "/bin"); os.makedirs(R + "/home")
    mkstub(R + "/bin", "npx", STUB_NPX); mkstub(R + "/bin", "node", "exit 0")
    if prework: prework(R)
    f = R + "/u.sh"; open(f, "w").write(text)
    e = {"PATH": R + "/bin:/usr/bin:/bin", "HOME": R + "/home", "STUB_R": R}; e.update(env or {})
    p = subprocess.run([BASH, f], env=e, capture_output=True, text=True, timeout=60)
    return p.returncode, R, p.stdout
rc, R, so = run_unt(UNT)
check("untrusted: the real script passes on a 0.4.1 stub", rc, 0)
check("untrusted: it ran --version and --help in an empty folder, with the pinned spec", ([l.split(" | ")[0] for l in open(R + "/events.log")], os.listdir(R + "/home/empty")), (["npx --yes pagefeather@0.4.1 --version", "npx --yes pagefeather@0.4.1 --help"], []))
check("untrusted: the records are in work/", sorted(f for f in os.listdir(R + "/home/work") if f.endswith(".txt")), ["untrusted-help.txt", "untrusted-version.txt"])
rc, R, so = run_unt(UNT, env={"STUB_NPX_VERSION": "0.4.2"})
check("untrusted: any version but 0.4.1 is refused (exit 16)", rc, 16)
rc, R, so = run_unt(UNT, prework=lambda R: (os.makedirs(R + "/home/empty"), open(R + "/home/empty/package.json", "w").write("{}")))
check("untrusted: a folder that is not empty is refused (exit 14)", rc, 14)

# the suite on the real job, then the mutation phase
CHILD = os.environ.get("NP_ONE_MUTANT")   # a mutant child runs one mutant only (the parent runs them in parallel)
names = [] if CHILD else suite(JOB)
if not CHILD: check("the control run of the unmutated job is green", names, [])
# a positive control for the redaction: a planted value in a step output is masked in the shipped copy
r = run_job(JOB, prework=lambda R: None) if not CHILD else {"out": "/nonexistent"}
tt = tar_text(r) or "redact: 1 values check: 1 values" if CHILD else tar_text(r) or ""
check("redaction: the finalize log shows values were masked (positive control)", bool(re.search(r"redact: \d+ values", tt)) and bool(re.search(r"check: \d+ values", tt)), True)

MUT = (
    ("N-prefix", "the np1209 site-name prefix check is gone", [("[[ $SITE =~ ^np1209[a-z0-9-]{0,22}$ ]]", "[[ $SITE =~ ^[a-z0-9-]{3,30}$ ]]")]),
    ("N-pre-gate", "the pre-check verdict is ignored (setup runs on a shared account)", [('if [ "$pre_rc" != 0 ]; then', "if false; then")]),
    ("N-pre-ns", "a namespace already present does not stop the job", [('elif [ "$n" -gt 0 ]; then echo "STOP: $n WfP namespace', 'elif false; then echo "STOP: $n WfP namespace')]),
    ("N-pre-fo", "a fallback origin already set does not stop the job", [('set) echo "STOP: a fallback origin is already set on the zone: the shared pieces are not ours"; bad=1;;', 'set) echo "ok: x";;')]),
    ("N-pre-dns", "a 100:: record already there does not stop the job", [('elif [ "$n" -gt 0 ]; then echo "STOP: $n DNS record(s)', 'elif false; then echo "STOP: $n DNS record(s)')]),
    ("N-pre-unreadable", "a namespace list that cannot be read counts as clean", [('if [ "$code" != 200 ] || [ "$n" -lt 0 ]; then echo "STOP: the WfP namespace list', 'if false; then echo "STOP: the WfP namespace list')]),
    ("N-empty", "the empty work folder is not asserted", [('  [ -z "$(ls -A "$WORK")" ] || { echo "CHECK: the work folder is not empty"; return 1; }', "  true")]),
    ("N-checkout", "a checkout on the box is not detected", [('[ -z "$hit" ] || { echo "CHECK: a checkout of the repository is on this box (under $r)"; return 1; }', "true")]),
    ("N-integrity", "the pinned integrity is not compared", [('[ "$i" = "$EXPECT_INTEGRITY" ] || { echo "CHECK: the integrity npm serves is not the pinned one"; return 1; }', "true")]),
    ("N-npm-version", "the npm-resolved version is not compared", [('[ "$v" = "$PKG_VERSION" ] || { echo "CHECK: npm resolved version $v, not $PKG_VERSION"; return 1; }', "true")]),
    ("N-npx-version", "the version the package prints is not compared", [('[ "$v" = "$PKG_VERSION" ] || { echo "CHECK: the package prints version $v, not $PKG_VERSION"; return 1; }', "true")]),
    ("N-step-stop", "a failing step does not stop the job", [('if [ "$rc" != 0 ]; then FAILED_STEP="$STEPN $name"', 'if false; then FAILED_STEP="$STEPN $name"')]),
    ("N-td-rc", "teardown exit 3 is accepted", [('  [ "$rc" = 0 ] || return 1\n  grep -qx', '  [ "$rc" = 0 ] || [ "$rc" = 3 ] || return 1\n  grep -qx'), ("""grep -qx 'teardown done: every piece was deleted and read back gone\\.' "$RT/teardown.out" || { echo "CHECK: no teardown done line"; return 1; }""", "true")]),
    ("N-creds2-brace", "the remove token stays in the job shell (ps_delete as a brace body)", [("ps_delete() (", "ps_delete() {"), ("\n)\nstep ps-delete ps_delete", "\n}\nstep ps-delete ps_delete")]),
    ("N-creds2-main", "the remove token is exported in the job shell", [('step need-creds2 need_creds2\n', 'step need-creds2 need_creds2\nset -a; . "$RT/creds2.env"; set +a; export PLANETSCALE_SERVICE_TOKEN=$PS_REMOVE_TOKEN\n')]),
    ("N-redact", "finalize does not mask the values", [('[ -n "$stop" ] || { python3 -I "$RT/redact.py" redact "$vf" "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }', 'echo "redact: 0 values" > "$O/finalize.log"')]),
    ("N-pre-zone", "the zone-name compare is gone", [('if [ "$code" != 200 ] || [ "$zn" != "$ZONE" ]; then', 'if false; then')]),
    ("N-pre-fo-unreadable", "a fallback origin that cannot be read counts as clean", [('*) echo "STOP: the fallback origin could not be read (HTTP $code)"; bad=1;;', '*) echo "ok: x";;')]),
    ("N-pre-dns-unreadable", "a 100:: list that cannot be read counts as clean", [('if [ "$code" != 200 ] || [ "$n" -lt 0 ]; then echo "STOP: the 100:: DNS records could not be read', 'if false; then echo "STOP: the 100:: DNS records could not be read')]),
    ("N-creds-early", "creds.env is sourced before step resolve", [('step resolve resolve\nset -a; . "$RT/creds.env"; set +a\n', 'set -a; . "$RT/creds.env"; set +a\nstep resolve resolve\n')]),
    ("N-db-from-env", "DELETE_DATABASE is read from onboard.env, not the constant SITE", [('  DELETE_DATABASE=$SITE\n', '  DELETE_DATABASE=$(sed -n "s/^PS_DATABASE=//p" "$WORK/onboard.env")\n')]),
    ("N-ps-dbcheck", "the PS_DATABASE check in ps_delete is gone", [(r'''  grep -q "^PS_DATABASE=$DELETE_DATABASE\$" "$WORK/onboard.env" || { echo "CHECK: onboard.env does not name the database $DELETE_DATABASE"; exit 1; }''', '  true')]),
    ("N-creds2-keys", "the creds2.env key check is gone", [('ckmsg=$(creds_keys_ok "$RT/creds2.env" "PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN") || { log "CHECK: $ckmsg: STOP"; exit 21; }', 'true')]),
    ("N-creds2-rm", "rm -f creds2.env after ps-delete is gone", [('step ps-delete ps_delete\nrm -f "$RT/creds2.env"\n', 'step ps-delete ps_delete\n')]),
    ("N-creds2-early", "creds2 is fetched before site remove", [('step site-remove site_remove\n', 'need_creds2() { /root/need-creds2; }\nstep need-creds2 need_creds2\nstep site-remove site_remove\n')]),
    ("N-curl-get", "the Cloudflare token is on the curl argv (cfget)", [(r'''-w '%{http_code}' -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN")''', r'''-w '%{http_code}' -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"''')]),
    ("N-curl-del", "the Cloudflare token is on the curl argv (cfdel)", [(r'''-X DELETE -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN")''', r'''-X DELETE -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"''')]),
    ("N-hd-name", "the Hyperdrive name check is gone", [('  [ "$n" = "$SITE" ] || { echo "CHECK: the Hyperdrive config $HID is not named $SITE: nothing is deleted"; return 1; }', '  true')]),
    ("N-hd-404", "the Hyperdrive read-back after the delete is not required", [('[ "$c" = 404 ] || return 1', 'true')]),
    ("N-show-gone", "pscale database show may still show the database", [('[ "$rc" != 0 ] || { echo "CHECK: pscale database show still shows the database"; exit 1; }', 'true'), (r'''[ "$rc" = 2 ] && grep -qiE 'not.?found|does not exist' <<< "$out" || {''', 'true || {')]),
    ("N-ps-gone", "the create token read-back of the database is not required", [(r'''[ "$rc" != 0 ] && grep -qiE 'not.?found|does not exist|404' <<< "$out" || {''', 'true || {')]),
    ("N-readbacks-rc", "a left-over in the readbacks does not fail the step", [('  return "$left"', '  return 0')]),
    ("N-onboard-db", "the onboard.env database and organization check is gone", [(r'''grep -q "^PS_DATABASE=$SITE\$" "$WORK/onboard.env" && grep -q "^PS_ORG=$PSCALE_ORG\$" "$WORK/onboard.env" ||''', 'true ||')]),
    ("N-ps-env-global", "the create token is exported to every child again", [('export -n PS_CREATE_TOKEN_ID PS_CREATE_TOKEN   #', 'export PLANETSCALE_SERVICE_TOKEN_ID=$PS_CREATE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_CREATE_TOKEN   #')]),
    ("N-clean-dirs", "an npx cache, node_modules or .npmrc before the run is not refused", [('[ ! -e "$e" ] || { echo "CHECK: $e exists', 'true || { echo "CHECK: $e exists')]),
    ("N-clean-env", "an npm_config_ variable is not refused", [('[ -z "$g" ] || { echo "CHECK: an npm config variable', 'true || { echo "CHECK: an npm config variable')]),
    ("N-clean-registry", "a registry override is not refused", [('[ "$g" = https://registry.npmjs.org/ ] ||', 'true ||')]),
    ("N-clean-global", "a global install of pagefeather is not refused", [('case $g in *pagefeather*)', 'case $g in *zzznomatch*)')]),
    ("N-lock-int", "the integrity in the npx lockfile is not compared", [('p["node_modules/pagefeather"].get("integrity") == sys.argv[2]', 'True')]),
    ("N-lock-extra", "another package in the npx lockfile is accepted", [('set(p) == {"node_modules/pagefeather"} and ', '')]),
    ("N-lock-count", "a missing npx lockfile is accepted", [('[ "$n" = 1 ] || { echo "CHECK: expected one npx hidden lockfile', 'true || { echo "CHECK: expected one npx hidden lockfile')]),
    ("N-keys", "the creds key list is not enforced", [('case " $want " in *" $k "*) ;; *) echo "creds.env line $n has a key that is not in the fixed list"; return 1 ;; esac', ":")]),
)
if not os.environ.get("BOX_NO_MUTANTS"):
    import concurrent.futures
    def run_mut(m):
        name, desc, edits = m; t = JOB
        for a, b in edits:
            if t.count(a) != 1: return name, desc, "NOT LOADED (edit text occurs %d times)" % t.count(a), None
            t = t.replace(a, b)
        if subprocess.run([BASH, "-n", "-c", t]).returncode != 0: return name, desc, "NOT LOADED (the mutant does not parse)", None
        h = (hashlib.sha256(JOB.encode()).hexdigest()[:8], hashlib.sha256(t.encode()).hexdigest()[:8])
        import io, contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            global fails
            f0 = fails; got = suite(t, "[%s] " % name); fails = f0   # a mutant's failures are the expected result, not this run's
        return name, desc, "RED" if got else "STAYED GREEN", (h, got[:1])
    def fmt(name, desc, verdict, info): return "MUTANT %-18s %-70s %s %s" % (name, desc, verdict, "" if not info else "loaded %s->%s; first red: %s" % (info[0][0], info[0][1], info[1]))
    if CHILD:
        print("RESULT\t" + json.dumps(list(run_mut(MUT[int(CHILD)]))))
        for d in TEMPS: shutil.rmtree(d, ignore_errors=True)
        sys.exit(0)
    def child(i):
        p = subprocess.run([sys.executable, "-I", os.path.abspath(__file__)], env=dict(os.environ, NP_ONE_MUTANT=str(i)), capture_output=True, text=True, timeout=1500)
        for l in p.stdout.splitlines():
            if l.startswith("RESULT\t"): return json.loads(l[7:])
        return [MUT[i][0], MUT[i][1], "NOT LOADED (the child printed no result: %s)" % p.stderr[-200:], None]
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(6, os.cpu_count() or 2)) as ex: results = list(ex.map(child, range(len(MUT))))
    for name, desc, verdict, info in results:
        print(fmt(name, desc, verdict, info))
        check("mutation: %s (%s) goes RED" % (name, desc), verdict, "RED")
for d in TEMPS: shutil.rmtree(d, ignore_errors=True)
check("cleanup: every temp dir this test made is gone", [d for d in TEMPS if os.path.exists(d)], [])
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
