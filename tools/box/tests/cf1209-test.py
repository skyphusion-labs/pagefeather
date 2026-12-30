#!/usr/bin/env python3
"""Tests of the cf1209 stock-arms box job (tools/box/jobs/cf1209-stock, #2070). No network, no Docker, no Vultr, no Cloudflare.
  python3 -I tools/box/tests/cf1209-test.py          (box-test.py runs it, so CI does)
The REAL job.sh text runs under bash on stubs (apt-get, docker, systemctl, node, curl, git, timeout, a fake vps-run.sh) with /root
mapped to a temp dir. The REAL redact.py, scan.py and runner.py of tests/conformance run on the fake reports. The stubs prove the order,
the guards and the shell logic; they do not prove apt, Docker, wp-env, Playwright or cloud-init: the first real run is the proof.
A mutation phase edits job.sh once per guard (each edit proved loaded) and each must turn this suite RED.
The mutation phase runs only with --mutants (CI passes it through box-test.py); BOX_NO_MUTANTS (box-test.py's own mutation copies) turns it off."""
import json, os, re, shutil, subprocess, sys, tarfile, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
JOB = os.path.join(HERE, "..", "jobs", "cf1209-stock", "job.sh")
CONF = os.path.join(REPO, "tests", "conformance")
GOOD = "0123456789abcdef0123456789abcdef01234567"
TEMPS = []
QUIET = False
fails = 0


def check(name, got, want):
    global fails
    if got == want:
        if not QUIET: print("PASS " + name)
    else:
        if not QUIET: print("FAIL %s: got [%s], want [%s]" % (name, got, want))
        fails += 1


def find_bash():
    for c in ("/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash", shutil.which("bash") or ""):
        if c and os.path.exists(c):
            v = subprocess.run([c, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout.strip()
            if v.isdigit() and int(v) >= 4: return c
    return None


BASH = find_bash()
if BASH is None: print("FAIL a bash 4+ is available"); sys.exit(1)

STUBS = {
    "apt-get": 'echo "apt-get $*" >> "$STUB_LOG"; exit 0',
    "systemctl": 'echo "systemctl $*" >> "$STUB_LOG"; exit 0',
    "docker": 'case "$1" in info) exit 0;; ps) echo "wp-x-mysql-1"; echo "wp-x-cli-1";; logs) echo "log of $4";; --version) echo "Docker version 27.0.0, build stub";; compose) echo "Docker Compose version v2.0.0";; esac; exit 0',
    "runuser": 'echo "runuser $*" >> "$STUB_LOG"; shift 3; RUN_AS=pf exec "$@"',
    "useradd": 'echo "useradd $*" >> "$STUB_LOG"; : > "$BOX_ROOT/.pf-made"', "usermod": 'echo "usermod $*" >> "$STUB_LOG"', "chown": 'exit 0',
    "id": '[ -e "$BOX_ROOT/.pf-made" ] || exit 1; case "$1" in -u) echo 1234;; -g) echo 1235;; *) echo "uid=1234(pf) gid=1235(pf) groups=1235(pf),998(docker)";; esac',
    "node": 'echo "v$(cat "$BOX_ROOT/node-major").0.0"',
    "npm": 'echo 10.0.0', "pnpm": 'echo 9.0.0', "corepack": 'exit 0', "composer": 'exit 0', "php": 'echo "PHP 8.3.0 (stub)"',
    "free": 'echo "              total"; echo "Mem:          16000        1        2"', "nproc": 'echo 8',
    "sha256sum": 'exec shasum -a 256 "$@"',
    "timeout": '''while [[ $1 == -* ]]; do [ "$1" = -k ] && shift; shift; done
limit=$1; shift; echo "timeout $limit $*" >> "$STUB_LOG"
case "$*" in *"${FAKE_TIMEOUT:-@@none@@}"*) exit 124;; esac
exec "$@"''',
    "curl": '''u=""; for a in "$@"; do case $a in http*) u=$a;; esac; done; echo "curl $u" >> "$STUB_LOG"
case $u in
  *raw.githubusercontent.com/WordPress/*/.nvmrc) echo 20;;
  *raw.githubusercontent.com/woocommerce/*/.nvmrc) echo v24;;
  *deb.nodesource.com/setup_*) n=${u##*setup_}; n=${n%%.*}; echo "echo $n > \\"$BOX_ROOT/node-major\\"; echo nodesource-$n >> \\"$STUB_LOG\\"";;
  *) echo "unexpected url $u" >&2; exit 22;;
esac''',
    "git": '''if [ "$1" = -C ]; then d=$2; shift 2; else d=.; fi
case "$1" in
  clone) shift; [ "$1" = -q ] && shift; echo "git clone $1" >> "$STUB_LOG"; mkdir -p "$2" && cp -R "$FAKE_REPO/." "$2/";;
  checkout) echo "$3" > "$d/.head";;
  rev-parse) echo "${FAKE_HEAD:-$(cat "$d/.head" 2>/dev/null)}";;
  *) exit 1;;
esac''',
}
FAKE_VPS = r'''#!/bin/bash
act=$1 suite=$2 work=$3 run=${4:-}
k=${suite//-/_}; k=${k^^}
echo "vps-run $act $suite FPM=[${PHP_FPM_UID-unset}/${PHP_FPM_GID-unset}] RUN_AS=[${RUN_AS-root}] HOME=[$HOME] PF_TIER=[${PF_TIER-unset}] PF_BROWSER=[${PF_BROWSER-unset}] PF_SPECS=[${PF_SPECS-unset}] node=$(node --version)" >> "$STUB_LOG"
case $act in
  install)
    eval "f=\${FAKE_INSTALL_FAIL_$k:-}"; [ -z "$f" ] || { echo "install failed"; exit 3; }
    mkdir -p "$work" "$HOME/.cache/ms-playwright/chromium-1/chrome-linux"
    printf '#!/bin/bash\necho "Chromium 150.0.0.0 stub"\n' > "$HOME/.cache/ms-playwright/chromium-1/chrome-linux/chrome"; chmod +x "$HOME/.cache/ms-playwright/chromium-1/chrome-linux/chrome"
    echo "installed $suite" ;;
  baseline)
    mkdir -p "$run"; [ -z "${FAKE_WAIT:-}" ] || sleep 1
    case $suite in wp) e=118 ;; wc) e=225 ;; wc-api) e=207 ;; esac
    u=0; [ "$suite" = wc ] && u=5; [ "$suite" = wc-api ] && u=3
    eval "t=\${FAKE_TOTAL_$k:-}"; [ -z "$t" ] || { e=$t; u=0; }
    export E=$e U=$u
    python3 -I - "$run/report.json" <<'PY'
import json, os, sys
e, u = int(os.environ["E"]), int(os.environ["U"])
tests = [{"projectName": "chromium", "status": "expected", "results": [{"status": "passed"}]} for _ in range(e)]
tests += [{"projectName": "chromium", "status": "unexpected", "results": [{"status": "failed", "error": {"message": "Authorization: Basic cGxhbnRlZDpjYW5hcnk="}}]} for _ in range(u)]
specs = [{"title": "t%d" % i, "file": "a.spec.ts", "tests": [t]} for i, t in enumerate(tests)]
json.dump({"config": {"version": "1.2.3"}, "stats": {"expected": e, "unexpected": u, "skipped": 0, "flaky": 0, "duration": 1}, "suites": [{"title": "a.spec.ts", "specs": specs}]}, open(sys.argv[1], "w"))
PY
    echo "run log of $suite: Authorization: Basic cGxhbnRlZDpjYW5hcnk="
    eval "r=\${FAKE_RC_$k:-}"; [ -n "$r" ] && exit "$r"
    [ "$u" = 0 ] || exit 1; exit 0 ;;
esac
'''


def build(tmp, scan_ok=True):
    bindir, root, repo = (os.path.join(tmp, d) for d in ("bin", "root", "fake-repo"))
    for d in (bindir, root, os.path.join(repo, "tests", "conformance")): os.makedirs(d)
    for n, body in STUBS.items():
        p = os.path.join(bindir, n); open(p, "w").write("#!/bin/bash\n" + body + "\n"); os.chmod(p, 0o755)
    os.symlink(BASH, os.path.join(bindir, "bash"))
    cd = os.path.join(repo, "tests", "conformance")
    for n in ("redact.py", "runner.py", "pins.env"): shutil.copy(os.path.join(CONF, n), cd)
    if scan_ok: shutil.copy(os.path.join(CONF, "scan.py"), cd)
    else: open(os.path.join(cd, "scan.py"), "w").write("import sys\nsys.exit(3)\n")
    shutil.copytree(os.path.join(CONF, "exclude"), os.path.join(cd, "exclude"))
    open(os.path.join(cd, "vps-run.sh"), "w").write(FAKE_VPS)
    open(os.path.join(root, "node-major"), "w").write("18")
    return bindir, root, repo


def run_job(text, sha=GOOD, env=None, scan_ok=True):
    tmp = tempfile.mkdtemp(prefix="cf1209-test-"); TEMPS.append(tmp)
    bindir, root, repo = build(tmp, scan_ok)
    job = os.path.join(tmp, "job.sh")
    open(job, "w").write(text.replace("\nPF_SHA=__PF_SHA__\n", "\nPF_SHA=" + sha + "\n", 1))
    e = dict(os.environ, PATH=bindir + ":" + os.environ["PATH"], BOX_ROOT=root, STUB_LOG=os.path.join(tmp, "calls.log"), FAKE_REPO=repo, BOX_PFHOME=os.path.join(tmp, "pfhome"), BOX_SUDOERS=os.path.join(tmp, "sudoers-pf"), PF_TIER="WfP", PF_BROWSER="browser-run")
    e.update(env or {})
    p = subprocess.run([BASH, job], env=e, capture_output=True, text=True, timeout=600)
    calls = open(os.path.join(tmp, "calls.log")).read() if os.path.exists(os.path.join(tmp, "calls.log")) else ""
    p.pfhome, p.sudoers = e["BOX_PFHOME"], e["BOX_SUDOERS"]
    return p.returncode, root, calls, p


def tgz(root):
    p = os.path.join(root, "out", "out.tgz")
    if not os.path.exists(p): return None
    d = tempfile.mkdtemp(prefix="cf1209-x-"); TEMPS.append(d)
    with tarfile.open(p) as t: t.extractall(d)
    return d


def rd(d, n):
    p = os.path.join(d, n)
    return open(p, errors="replace").read() if os.path.exists(p) else None


def suite(text, label):
    """Returns the number of failures of one pass over every scenario, for the job text given."""
    global fails
    before = fails
    # 1. happy path: failing tests are a RESULT (wc has 5, wc-api 3), exit 0
    rc, root, calls, p = run_job(text, env={"FAKE_WAIT": "1"})   # the arms wait 1 s, so the container-log collector has run (and must be cleaned up)
    check(label + "happy path: exit 0 (failing tests are a result)", rc, 0)
    check(label + "happy path: out.tgz is shipped, STOP.txt is not", (os.path.exists(os.path.join(root, "out", "out.tgz")), os.path.exists(os.path.join(root, "out", "STOP.txt"))), (True, False))
    x = tgz(root)
    if x is None: check(label + "happy path: out.tgz readable", False, True); return fails - before
    names = sorted(os.listdir(x))
    for n in ("conditions.txt", "exclude-and-pins.txt", "job.log", "times.txt", "report-wp.json", "report-wc.json", "report-wc-api.json", "results-wp.json", "results-wc.json", "results-wc-api.json", "run-wp.log", "run-wc.log", "run-wc-api.log", "install-wp.log", "install-wc.log", "finalize.log"):
        check(label + "out.tgz holds " + n, n in names, True)
    allt = "\n".join(rd(x, n) or "" for n in names)
    check(label + "the planted Authorization value is NOT in out.tgz (redacted)", "cGxhbnRlZDpjYW5hcnk" in allt, False)
    check(label + "redact marker is present (the value was masked, not just absent)", "Basic ***" in allt, True)
    cond = rd(x, "conditions.txt") or ""
    check(label + "conditions: the pagefeather sha", "pagefeather_sha_requested=%s head=%s" % (GOOD, GOOD) in cond, True)
    pins = open(os.path.join(CONF, "pins.env")).read()
    for k in ("WP_DEVELOP_SHA", "WC_SHA"): check(label + "conditions: pin " + k, re.search(r"^%s=(\S+)" % k, pins, re.M).group(0) in cond, True)
    sums = rd(x, "exclude-and-pins.txt") or ""
    check(label + "exclude-and-pins.txt lists the four exclude lists and pins.env, in the #1558 order", [l.split()[-1].replace("pf/tests/conformance/", "") for l in sums.splitlines()], ["exclude/gb.txt", "exclude/wc-api.txt", "exclude/wc.txt", "exclude/wp.txt", "pins.env"])
    check(label + "exclude-and-pins.txt hashes are the real ones", all(l.split()[0] == subprocess.run(["shasum", "-a", "256", os.path.join(CONF, l.split()[-1].replace("pf/tests/conformance/", ""))], capture_output=True, text=True).stdout.split()[0] for l in sums.splitlines()), True)
    check(label + "conditions: Chromium version per arm", cond.count("Chromium 150.0.0.0 stub") >= 3, True)
    check(label + "conditions: totals MATCH for all three arms", cond.count("MATCH") - cond.count("MISMATCH") * 2, 3)
    check(label + "conditions: playwright version, docker version, node per arm", ("playwright 1.2.3" in cond, "Docker version 27.0.0" in cond, "arm wp: node v24" in cond and "the .nvmrc of the pin says 20" in cond, "arm wc: node v24" in cond, "arm wc-api: node v24" in cond), (True,) * 5)
    tm = rd(x, "times.txt") or ""
    order = [l.split()[0] for l in tm.splitlines() if l.startswith(("arm-", "install-"))]
    check(label + "times.txt: arms in order wp, wc, wc-api, one install each for wp and wc", order, ["install-wp", "arm-wp", "install-wc", "arm-wc", "arm-wc-api"])
    check(label + "times.txt: every arm has a start and an end UTC", all(re.search(r"start \d{4}-\d\d-\d\dT[\d:]+Z end \d{4}-\d\d-\d\dT[\d:]+Z rc \d", l) for l in tm.splitlines() if l.startswith("arm-")), True)
    check(label + "the summarize ran: wc has 230 rows", len(json.loads(rd(x, "results-wc.json"))), 230)
    bl = {l.split()[2]: l for l in calls.splitlines() if l.startswith("vps-run baseline")}
    check(label + "PF_TIER per arm as #1558 ran it: unset for wp and wc, Hyperdrive for wc-api (the box env had PF_TIER=WfP); PF_BROWSER and PF_SPECS unset", ("PF_TIER=[unset]" in bl["wp"], "PF_TIER=[unset]" in bl["wc"], "PF_TIER=[Hyperdrive]" in bl["wc-api"], all("PF_BROWSER=[unset] PF_SPECS=[unset]" in v for v in bl.values())), (True, True, True, True))
    check(label + "the wp arm gets PHP_FPM_UID/GID of pf (1234/1235); the other arms do not", ("FPM=[1234/1235]" in bl["wp"], "FPM=[unset/unset]" in bl["wc"], "FPM=[unset/unset]" in bl["wc-api"]), (True, True, True))
    check(label + "conditions record id pf", "uid=1234(pf)" in cond, True)
    check(label + "a clean run keeps no docker logs", [n for n in names if n.startswith(("docker-wp-", "docker-wc-"))], [])
    check(label + "the vps-run calls, in order (wc-api has no second install)", [" ".join(l.split()[1:3]) for l in calls.splitlines() if l.startswith("vps-run")], ["install wp", "baseline wp", "install wc", "baseline wc", "baseline wc-api"])
    check(label + "Node 24 for every arm (box-job.sh does the same; wp's .nvmrc says 20 and its ESM Playwright config fails there), installed once", ([l.split()[-1] for l in calls.splitlines() if l.startswith("vps-run")], [l for l in calls.splitlines() if l.startswith("nodesource")]), (["node=v24.0.0"] * 5, ["nodesource-24"]))
    check(label + "every timeout has a positive limit, and each vps-run call runs under one", sum(1 for l in calls.splitlines() if re.match(r"timeout [1-9]\d* .*vps-run\.sh", l)), 5)
    check(label + "the suites run as pf: clone, install and baseline all go through runuser, with pf's HOME", [l.split()[1:3] for l in calls.splitlines() if l.startswith("vps-run") and ("RUN_AS=[pf] HOME=[%s]" % p.pfhome) not in l], [])
    check(label + "the user pf is made and put in the docker group; sudoers is NOPASSWD", (sum(1 for l in calls.splitlines() if l.startswith("useradd") and " pf" in l), "usermod -aG docker pf" in calls, open(p.sudoers).read().strip() if os.path.exists(p.sudoers) else None), (1, True, "pf ALL=(ALL) NOPASSWD:ALL"))
    shim = rd(os.path.join(p.pfhome, "bin"), "corepack") or ""
    check(label + "the corepack shim sends enable to pf's bin", ("--install-directory %s/bin" % p.pfhome) in shim, True)
    check(label + "git clone and checkout run under runuser", sum(1 for l in calls.splitlines() if l.startswith("runuser -u pf -- env") and (" git clone" in l or " checkout " in l)), 2)
    check(label + "docker is installed and started before the clone", calls.index("docker.io") < calls.index("systemctl enable --now docker") < calls.index("git clone"), True)
    check(label + "no credential is read: no creds file, no API", ("creds" in calls, "api.cloudflare" in calls), (False, False))
    # ARMS: a subset runs only those arms; a bad or empty list is refused (exit 9) before the first apt call
    rc, root, calls, p = run_job(text, env={"ARMS": "wp"})
    x = tgz(root)
    check(label + "ARMS=wp: exit 0, only the wp arm runs, the others are reported not run", (rc, [" ".join(l.split()[1:3]) for l in calls.splitlines() if l.startswith("vps-run")], "arm wc: not run" in (rd(x, "conditions.txt") or "") if x else None), (0, ["install wp", "baseline wp"], True))
    rc, root, calls, p = run_job(text, env={"ARMS": "wc-api"})
    check(label + "ARMS=wc-api: its own install of the shared wc checkout, then its baseline", (rc, [" ".join(l.split()[1:3]) for l in calls.splitlines() if l.startswith("vps-run")]), (0, ["install wc-api", "baseline wc-api"]))
    for bad in ("wp bogus", "", "gb"):
        rc, root, calls, p = run_job(text, env={"ARMS": bad})
        check(label + "ARMS %r is refused: exit 9, no apt" % bad, (rc, "apt-get" in calls), (9, False))
    # 2. a bad pin ends the job before the first apt call
    for bad in ("__PF_SHA__", GOOD.upper(), GOOD[:39], GOOD + "0", "main"):
        rc, root, calls, p = run_job(text, sha=bad)
        check(label + "PF_SHA %r is refused: exit 9, STOP.txt only, no apt" % bad, (rc, os.listdir(os.path.join(root, "out")), "apt-get" in calls), (9, ["STOP.txt"], False))
    # 3. a failed step fails the job but the results of the other arms still ship
    rc, root, calls, p = run_job(text, env={"FAKE_RC_WC": "3"})
    check(label + "a baseline that exits 3 (a STOP) fails the job: exit 22", rc, 22)
    x = tgz(root)
    check(label + "a failed wp arm keeps the mysql and cli container logs", (lambda r: sorted(n for n in os.listdir(tgz(r)) if n.startswith("docker-wp-")))(run_job(text, env={"FAKE_RC_WP": "3", "FAKE_WAIT": "1"})[1]), ["docker-wp-wp-x-cli-1.log", "docker-wp-wp-x-mysql-1.log"])
    check(label + "...and the other arms still ship", x is not None and "report-wp.json" in os.listdir(x) and "report-wc-api.json" in os.listdir(x), True)
    check(label + "...and conditions says why", "baseline exit 3" in ((rd(x, "conditions.txt") or "") if x else ""), True)
    rc, root, calls, p = run_job(text, env={"FAKE_TOTAL_WP": "21"})
    check(label + "a wrong test total is not measured: exit 22, MISMATCH", (rc, "MISMATCH" in (rd(tgz(root), "conditions.txt") or "")), (22, True))
    rc, root, calls, p = run_job(text, env={"FAKE_TIMEOUT": "baseline wc "})
    check(label + "a baseline past its limit (124) fails the job: exit 22", rc, 22)
    rc, root, calls, p = run_job(text, env={"FAKE_INSTALL_FAIL_WC": "1"})
    check(label + "a failed wc install fails the job and wc-api does not retry it", (rc, sum(1 for l in calls.splitlines() if l.startswith("vps-run install wc"))), (22, 1))
    rc, root, calls, p = run_job(text, env={"FAKE_HEAD": "f" * 40})
    check(label + "a HEAD that is not the pin: exit 12, no suite run", (rc, "vps-run" in calls), (12, False))
    # 3b. #3133: the job's totals cannot drift from the totals the round uses (box-job.sh expected_total, kind a = Hyperdrive = stock; classify.py)
    m = re.search(r"^expected_total\(\) \{.*\}$", text, re.M)
    mb = re.search(r"^expected_total\(\) \{.*\n(?P<body>  case .*)\n\}$", open(os.path.join(CONF, "box-job.sh")).read(), re.M)
    def tot(defn, arm, *kind): return subprocess.run([BASH, "-c", defn + "\nexpected_total \"$@\"", "x", arm, *kind], capture_output=True, text=True).stdout.strip()
    check(label + "expected_total is found in job.sh and box-job.sh", (m is not None, mb is not None), (True, True))
    if m and mb:
        bj = "expected_total() {\n%s\n}" % mb.group("body")
        for arm in ("wp", "wc", "wc-api"):
            check(label + "job.sh expected_total(%s) equals box-job.sh for the stock kind a" % arm, tot(m.group(0), arm), tot(bj, arm, "a"))
            check(label + "job.sh expected_total(%s) equals classify.py for kind a" % arm, tot(m.group(0), arm), subprocess.run([sys.executable, "-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import classify; print(classify.expected_total(sys.argv[2], 'a'))", os.path.join(CONF, "round"), arm], capture_output=True, text=True).stdout.strip())
    # 4. a scan that fails ships NOTHING but STOP.txt
    rc, root, calls, p = run_job(text, scan_ok=False)
    check(label + "a failed scan: exit 20 or more, /root/out holds only STOP.txt", (rc >= 20, os.listdir(os.path.join(root, "out"))), (True, ["STOP.txt"]))
    return fails - before


text = open(JOB).read()
check("job.sh passes bash -n", subprocess.run([BASH, "-n", JOB]).returncode, 0)
check("job.sh has no --creds, creds file, token or API use", [w for w in ("creds.env", "--creds", "CLOUDFLARE_API", "api.cloudflare.com", "BROWSER_RUN_TOKEN") if w in re.sub(r"(?m)^\s*#.*$", "", text)], [])
check("the placeholder line is present exactly once", text.count("\nPF_SHA=__PF_SHA__\n"), 1)
code = re.sub(r"(?m)^\s*#.*$", "", text)
check("every step call names a positive limit (a number, or a variable the arm table sets)", [m for m in re.findall(r"\bstep (\"?[\w$-]+\"?) (\S+)", code) if m[0] not in ("without", "$name") and not re.fullmatch(r"[1-9][0-9]*|\"\$(ilim|rlim)\"", m[1])], [])
check("every run_arm call gives two positive limits", re.findall(r"(?m)\|\| run_arm (\S+) (\S+) (\S+)$", code), [("wp", "5400", "5400"), ("wc", "7200", "10800"), ("wc-api", "7200", "5400")])
suite(text, "")

MUT = "--mutants" in sys.argv[1:] and os.environ.get("BOX_NO_MUTANTS") is None
MUTANTS = (
    ("M-sha", "the 40-hex pin check", 'if ! [[ $PF_SHA =~ ^[0-9a-f]{40}$ ]]; then', 'if false; then'),
    ("M-drift", "the wp total equals the round's", 'wp) echo 118 ;;', 'wp) echo 22 ;;'),
    ("M-total", "the expected-total check", '  total_ok "$suite" "$O/report-$suite.json" || jobfail', '  true || jobfail'),
    ("M-rc", "the baseline exit status check", '[ "$rx" = 0 ] || [ "$rx" = 1 ] || jobfail', 'true || jobfail'),
    ("M-tier", "PF_TIER is cleared", 'env -u PF_TIER -u PF_SPECS', 'env -u PF_SPECS'),
    ("M-redact", "the redact step", 'python3 -I "$C/redact.py" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"', 'true'),
    ("M-scan", "the pre-ship scan with its control (with redact removed too, the planted value must ship and be seen)", 'python3 -I "$C/scan.py" check "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed (the control or a finding)"', 'true'),
    ("M-user", "the suites run as root (no runuser)", 'PFRUN=(runuser -u pf -- env', 'PFRUN=(env'),
    ("M-tierapi", "wc-api gets PF_TIER=Hyperdrive", 'armenv+=(PF_TIER=Hyperdrive)', 'true'),
    ("M-fpm", "the wp arm gets pf's uid and gid", 'armenv+=("PHP_FPM_UID=$(id -u pf)" "PHP_FPM_GID=$(id -g pf)")', 'true'),
    ("M-dlogs", "the container logs are kept on a failed arm", 'rm -f "$O"/docker-"$suite"-*.log', 'true'),
    ("M-node", "Node 24 for every arm", 'NODE_MAJOR=24', 'NODE_MAJOR=20'),
    ("M-arms", "ARMS selects the wc arm", '! want_arm wc || run_arm wc 7200 10800', 'run_arm wc 7200 10800'),
    ("M-armsval", "ARMS names are checked", 'case $a in wp | wc | wc-api) ;;', 'case $a in *) ;;'),
    ("M-head", "the HEAD equals the pin check", '[ "$("${PFRUN[@]}" git -C "$PFD" rev-parse HEAD 2> /dev/null)" = "$PF_SHA" ]', 'true'),
)
if MUT:
    print("--- mutation phase: each edit must turn the suite red")
    for name, what, old, new in MUTANTS:
        n = text.count(old)
        if n != 1: check("%s: the edit text occurs once in job.sh (loaded)" % name, n, 1); continue
        m = text.replace(old, new)
        if name == "M-scan": m = m.replace('python3 -I "$C/redact.py" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"', 'true')
        if m == text: check("%s: the edit changed the file" % name, False, True); continue
        saved, QUIET = fails, True
        red = suite(m, name + ": ")
        fails, QUIET = saved, False   # a mutant is MEANT to fail; only whether it did counts
        check("%s (%s) turns the suite red" % (name, what), red > 0, True)
    print("mutants: ran %d of %d in the list" % (len(MUTANTS), len(MUTANTS)))
else:
    print("mutants: left out %d (--mutants runs them)" % len(MUTANTS))

for t in TEMPS: shutil.rmtree(t, ignore_errors=True)
print("\ncf1209-test: %s" % ("FAILED (%d)" % fails if fails else "ok"))
sys.exit(1 if fails else 0)
