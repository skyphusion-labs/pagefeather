#!/usr/bin/env python3
"""Tests of the offline preflight (#2546). Every seeded defect must turn ITS check red, and the clean plan must stay green.

    python3 -I tests/conformance/preflight-test.py

The four rc1212 defects (#2232), then the TM-MR1214 MUST 21 reds, then one green case. Each red case also proves the
instrument could say red: the same plan without the defect is green (the control). Runs with no network; the preflight
itself refuses a socket and scrubs the environment of its shells.

#5204: the preflight runs are independent (each has its own directory), so they run side by side, PF_TEST_JOBS at a time (default 4; PF_TEST_JOBS changes it,
but never above the CPU count). `@in_pool(...)` writes a case's files at once and judges its result at the end, in order, with its time. A run that dies or prints
nothing is a FAIL, and so is a number of checks other than EXPECTED_CHECKS: change that number with the cases."""
import contextlib, copy, io, json, re, os, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
SH = os.path.join(HERE, "preflight.sh")
EXAMPLE = os.path.join(HERE, "preflight", "plan.example.json")
fails = 0
ran = 0
EXPECTED_CHECKS = 201
T = tempfile.mkdtemp(prefix="pf-preflight-test-")


def ok(label, cond, extra=""):
    global fails, ran
    ran += 1
    print("  %s %s%s" % ("ok  " if cond else "FAIL", label, ("\n       " + extra) if (extra and not cond) else ""))
    if not cond:
        fails += 1


def base():
    return json.load(open(EXAMPLE))


ACCT, RES, ZONE = "32ce15b8" + "0" * 24, "2" * 32, "3" * 32   # fake ids; the account starts with a listed test account (the job refuses any other)


def lanes_obj():
    """A lanes.json in the broker's own schema (parallel.parse_lanes reads it): fake ids, lanes p and w on one account, the declared user l, a results account that is no lane."""
    return {"schema": 2, "tag": "cqtest",
            "accounts": {ACCT: {"token_shape": "account", "zone_id": ZONE}},
            "results": {"account": RES, "buckets": {"p": "cqtestp-results", "w": "cqtestw-results"}},
            "lanes": {"p": {"account": ACCT, "prefix": "cqtestp-", "max_boxes": 6, "parallel": 2, "zone": True},
                      "w": {"account": ACCT, "prefix": "cqtestw-", "max_boxes": 6, "parallel": 2, "zone": False}},
            "declared": {"l": {"account": ACCT, "prefix": "cqtestl-", "parallel": 1, "owner": "#2549"}}}


def lanes_text(mut=None):
    o = lanes_obj()
    if mut:
        mut(o)
    return json.dumps(o, indent=1, sort_keys=True) + "\n"


LEAD_FILES = {"lanes.json": lanes_text(), "lane-p/kinds.json": '{"k": "p"}\n', "lane-w/kinds.json": '{"k": "w"}\n'}   # plan.example.json lead_files


def tree_copy(name, edits):
    """A copy of the repo under test (tracked and new files, no .git) in the test's own temp dir, with edits {repo path: (old, new)} applied to the COPY.
    Returns the copy's preflight.sh. #2688 ernst N1: a red case never writes the tracked tree, so a kill mid-test cannot leave a changed broker.py behind."""
    import shutil
    repo = os.path.dirname(os.path.dirname(HERE))
    dst = os.path.join(T, "tree-" + name)
    r = subprocess.run(["git", "-C", repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], capture_output=True, check=True)
    for f in [x for x in r.stdout.decode().split("\0") if x]:
        src = os.path.join(repo, f)
        if os.path.isfile(src) and not os.path.islink(src):
            os.makedirs(os.path.dirname(os.path.join(dst, f)), exist_ok=True)
            shutil.copy2(src, os.path.join(dst, f))
    for rel, (old, new) in edits.items():
        p = os.path.join(dst, rel)
        body = open(p).read()
        assert body.count(old) == 1, (rel, old)
        open(p, "w").write(body.replace(old, new))
    return os.path.join(dst, "tests", "conformance", "preflight.sh")


def prepare(plan, name, only=None, files=None, sh=None):
    """Writes one case's files now (a plan changed afterwards does not change them). Returns (command, receipt path)."""
    d = os.path.join(T, name)
    os.makedirs(d)
    for fn, body in dict(LEAD_FILES, **(files or {})).items():
        os.makedirs(os.path.dirname(os.path.join(d, fn)), exist_ok=True)
        open(os.path.join(d, fn), "w").write(body)
    pp = os.path.join(d, "plan.json")
    json.dump(plan, open(pp, "w"))
    cmd = ["bash", sh or SH, "--plan", pp, "--receipt", os.path.join(d, "receipt.json")] + (["--only", only] if only else [])
    return cmd, os.path.join(d, "receipt.json")


def execute(cmd):
    """(exit code, output, seconds) of one preflight run."""
    t = time.monotonic()
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=900, env={"PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"})
    return r.returncode, r.stdout + r.stderr, time.monotonic() - t


def pool_size(asked, cpus):
    """How many preflight runs go at the same time: PF_TEST_JOBS or 4, and never more than the CPU count."""
    return max(1, min(int(asked or 4), cpus or 1))


POOL = ThreadPoolExecutor(max_workers=pool_size(os.environ.get("PF_TEST_JOBS"), os.cpu_count()))
QUEUE = []   # (section, name, future, check, receipt path)
SECTION = [""]


def section(title):
    SECTION[0] = title
    print(title)


def in_pool(plan, name, only=None, files=None, sh=None):
    """Decorator: run the preflight in the pool; the function judges (rc, out, receipt path) when drain() reaches it."""
    cmd, rcpt = prepare(plan, name, only, files, sh)
    fut = POOL.submit(execute, cmd)

    def keep(check):
        QUEUE.append((SECTION[0], name, fut, check, rcpt))
    return keep


def judge(name, fut, check, rcpt):
    """One case. The preflight ends 0 or 1 and prints: anything else is a FAIL, and so is a check that raises."""
    try:
        rc, out, secs = fut.result()
    except Exception as e:
        ok("%s: the preflight run ended" % name, False, repr(e)[:400])
        return
    print("  time %6.1f s  %s" % (secs, name))
    if rc not in (0, 1) or not out.strip():
        ok("%s: the preflight run exits 0 or 1 and prints" % name, False, "exit %s, output: %r" % (rc, out[-400:]))
        return
    try:
        check(rc, out, rcpt)
    except Exception as e:
        ok("%s: the check of the case ran" % name, False, repr(e)[:400])


def drain():
    title = None
    while QUEUE:
        sec, name, fut, check, rcpt = QUEUE.pop(0)
        if sec != title:
            title = sec
            print(title)
        judge(name, fut, check, rcpt)


def failed_names(out):
    return [l[5:].split(":")[0] for l in out.splitlines() if l.startswith("FAIL ")]


def red_on(label, plan, check, name, only="p-approach-a", files=None, sh=None):
    @in_pool(plan, name, only, files, sh)
    def judged(rc, out, _):
        f = failed_names(out)
        ok("%s: exit 1" % label, rc == 1, out[-400:])
        ok("%s: %s is named red" % (label, check), any(x.startswith(check) for x in f), "failed: %s" % f)


def skip_lines_match(real, fake, job):
    def skip_line(source):
        return re.search(r'\[ "\$\{POST_CHECK:-1\}" = 0 \]; then echo "site \$[^"\n]+?: ([^"\n]+)"', source)

    real_line, fake_line = skip_line(real), skip_line(fake)
    grep = re.search(r"grep -aq '([^']+)' \"\$O/import-update\.log\"", job)
    return bool(real_line and fake_line and grep
                and real_line[1] == fake_line[1] and grep[1] in real_line[1] and grep[1] in fake_line[1])


repo = os.path.dirname(os.path.dirname(HERE))
with open(os.path.join(repo, "deploy", "wfp", "site")) as f:
    real_site = f.read()
with open(os.path.join(HERE, "preflight", "fakes", "overlay", "deploy", "wfp", "site")) as f:
    fake_site = f.read()
with open(os.path.join(HERE, "box-job.sh")) as f:
    box_job = f.read()
ok("the real and fake POST_CHECK=0 skip lines match and contain the import arm's grep pattern",
   skip_lines_match(real_site, fake_site, box_job))
drifted_fake = fake_site.replace("SKIPPED (POST_CHECK=0)", "SKIPPED (post check disabled)")
ok("changing the fake skip line turns the drift guard red",
   drifted_fake != fake_site and not skip_lines_match(real_site, drifted_fake, box_job))
drifted_grep = box_job.replace("grep -aq 'the post-install check is SKIPPED'", "grep -aq 'the check was skipped'")
ok("changing the import arm grep pattern turns the drift guard red",
   drifted_grep != box_job and not skip_lines_match(real_site, fake_site, drifted_grep))


section("green control")
cmd, rcpt = prepare(base(), "green")
rc, out, secs = execute(cmd)
print("  time %6.1f s  green" % secs)
green_out = out
ok("the example plan passes (exit 0)", rc == 0, out[-1500:])
ok("every check is named ok", "PREFLIGHT PASSED" in out and "FAIL" not in out)
ok("no real network call: 0 real calls on every job", out.count("0 real calls") == 2)
ok("a receipt is written on a pass", os.path.exists(rcpt))
ok("the green run names broker-accepts-receipt as ok (the self-check ran)", "ok   broker-accepts-receipt" in green_out, green_out[-600:])
rc1 = json.load(open(rcpt)) if os.path.exists(rcpt) else {}
for k in ("jobs", "kinds", "lanes", "caps", "broker_path", "boxes", "broker_sha256", "lanes_file_sha256", "kinds_sha256"):
    ok("receipt carries %s" % k, k in rc1.get("receipt", {}))
r1 = rc1.get("receipt", {})
ok("receipt_format is 3", r1.get("receipt_format") == 3)
ok("receipt carries the host per job (p-approach-a on mr1214p-mysql-1) and no shared host", r1.get("hosts") == {"p-approach-a": "mr1214p-mysql-1.mysql.database.azure.com"} and r1.get("shared_hosts") == [], str(r1.get("hosts")))
ok("broker_sha256 names broker.py and parallel.py", {"broker.py", "parallel.py"} <= set(r1.get("broker_sha256", {})))
ok("kinds_sha256 has one hash per lane", sorted(r1.get("kinds_sha256", {})) == ["p", "w"])

section("rc1212 b05: a step() whose local a callee overwrites; and evidence lost")
text = open(os.path.join(HERE, "box-job.sh")).read()
head = "helper() { name=changed; }\nstep() { local name=$1; helper; echo \"$name\"; }\n"
b05 = text.replace("set -u\n", "set -u\n" + head, 1)
plan = base()
j = plan["jobs"][0]
j["script"] = "job.sh"
j.pop("inputs")
inputs = base()["jobs"][0]["inputs"]
hdr = "\n".join("%s='%s'" % kv for kv in sorted(inputs.items())) + "\n"
mk = lambda t: t.split("\n", 1)[0] + "\n" + hdr + t.split("\n", 1)[1]
red_on("b05 locals", plan, "locals-clobber", "b05a", files={"job.sh": mk(b05)})
lost = text.replace('cp "$R/report.json" "$O/report-$label.json" 2>/dev/null', ':', 1)
assert lost != text
red_on("b05 evidence lost", plan, "dry-run", "b05b", files={"job.sh": mk(lost)})
@in_pool(plan, "b05c", "p-approach-a", {"job.sh": mk(text)})
def judged(rc, out, _):
    ok("b05 control: the unmodified job text is green", rc == 0, out[-800:])
section("pagefeather#3555: a job with wc and latency runs the load tool's SETUP=1 prep in the dry run, and a prep that fails is red")
lat_inputs = dict(base()["jobs"][0]["inputs"], ARMS="wp wc wc-api latency")
lat_plan = base()
lat_plan["jobs"][0]["inputs"] = lat_inputs
@in_pool(lat_plan, "latprep-green", "p-approach-a")
def judged(rc, out, _):
    ok("pagefeather#3555: a wc and latency job is green in the dry run (the fake load tool makes the products, the readback finds them)", rc == 0, out[-800:])
lat_hdr = "\n".join("%s='%s'" % kv for kv in sorted(lat_inputs.items())) + "\n"
mk_lat = lambda t: t.split("\n", 1)[0] + "\n" + lat_hdr + t.split("\n", 1)[1]
lat_script_plan = base()
lat_script_plan["jobs"][0]["script"] = "job.sh"
lat_script_plan["jobs"][0].pop("inputs")
noprep = text.replace("SETUP=1 WOO=1 LEVELS=1 BUYERS=0", "SETUP=0 WOO=1 LEVELS=1 BUYERS=0", 1)
assert noprep != text
@in_pool(lat_script_plan, "latprep-control", "p-approach-a", {"job.sh": mk_lat(text)})
def judged(rc, out, _):
    ok("pagefeather#3555: control: the unmodified job text with a wc and latency input is green", rc == 0, out[-800:])
red_on("pagefeather#3555: the latency prep runs the load tool with SETUP=0 (no product is made, the readback finds none)", lat_script_plan, "dry-run", "noprep", files={"job.sh": mk_lat(noprep)})

section("mr1214 RC1: a job over the broker's MAX_JOB_BYTES is refused offline, not at the queue")
cap = int(re.search(r"^MAX_JOB_BYTES = (\d+)", open(os.path.join(HERE, "broker", "broker.py")).read(), re.M).group(1))
ok("the real box-job.sh job fits the broker cap (the RC1 defect: 96 KB against 65536)", len(mk(text).encode()) <= cap, "%d > %d" % (len(mk(text).encode()), cap))
big = mk(text) + "# " + "x" * (cap + 1 - len(mk(text).encode())) + "\n"
red_on("job over the broker cap", plan, "job-size", "jobcap", files={"job.sh": big})

section("mr1214 RC1: box.py refuses the broker's BOX_OUTPUTS for a job that names out.tgz")
bp = os.path.join(HERE, "broker", "broker.py")
bsrc = open(bp).read()
ok("the green run names box-outputs ok", "ok   box-outputs" in green_out, green_out[-600:])
red_on("broker outputs results.tgz?", base(), "box-outputs", "boxout",
       sh=tree_copy("boxout", {"tests/conformance/broker/broker.py": ('BOX_OUTPUTS = "out.tgz STOP.txt?"', 'BOX_OUTPUTS = "results.tgz?"')}))
ok("the tracked broker.py is untouched by the box-outputs red case (N1: the copy was changed)", open(bp).read() == bsrc)

section("mr1214 #2688 ernst sweep: the dry run gets exactly the broker's creds, so a job that refuses them goes red offline")
ok("the green run names creds-contract ok", "ok   creds-contract" in green_out, green_out[-600:])
jtext = open(os.path.join(HERE, "box-job.sh")).read()
allow = "      NAMESPACE|WFP_OUTBOUND|WFP_SITEMAP_TITLE|WFP_PROBE|WFP_STATE_BUCKET) ;;"
ok("box-job.sh allows the broker's box names", allow in jtext)
nonames = jtext.replace(allow + "", "", 1)
red_on("box-job.sh without the broker names on its creds allowlist (exit 19 on every box)", plan, "dry-run", "nonames", files={"job.sh": mk(nonames)})
fb = jtext[jtext.index("if [ -z \"${BROWSER_RUN_TOKEN:-}\" ]; then"):jtext.index("stack_env || { log")]
nofb = jtext.replace(fb, "", 1)
assert nofb != jtext
red_on("box-job.sh with no Browser Run fallback (set -u, no BROWSER_RUN_TOKEN from the broker)", plan, "dry-run", "nofallback", files={"job.sh": mk(nofb)})
pl = base(); pl["jobs"][0]["creds"] = {"BROWSER_RUN_TOKEN": "pfpreflight-browser-" + "b" * 20}
red_on("a fake key the broker never hands out", pl, "creds-contract", "extrakey")
red_on("broker.py without the box names in PUBLIC_KEYS", base(), "creds-contract", "nopub",
       sh=tree_copy("nopub", {"tests/conformance/broker/broker.py": (' + AZ_PUBLIC_KEYS + BOX_NAME_KEYS   #', ' + AZ_PUBLIC_KEYS   #')}))
pl = base(); pl["jobs"][0]["inputs"]["STATE_BUCKET_NAME"] = "cqtestp-b01-tfstate"
red_on("a job input that names another state bucket than the broker's", pl, "dry-run", "twonames")
pl = base(); pl["jobs"][0]["inputs"]["STATE_BUCKET_NAME"] = "cqtestp-b01-state"
@in_pool(pl, "samename", "p-approach-a")
def judged(rc, out, _):
    ok("the control: a job input equal to the broker's name is green", rc == 0, out[-800:])

section("mr1214 upgrade rows (#2547): ARMS=upgrade is a job the preflight runs, and refuses a bad input")
def upgrade_plan(**extra):
    pl = base(); jb = pl["jobs"][0]
    jb["inputs"] = {"SITE_KIND": "approach-a", "SITE_TAG": "cqtestp", "SITE_WP": "cqtestpb01a", "SITE_WC": "cqtestpb01b", "SITE_WCAPI": "cqtestpb01c", "SITE_STORE": "cqtestpb01d",
                    "MYSQL_PROVIDER": "azure", "ARMS": "upgrade"}   # no stack names: the broker's creds name the stack (box-job.sh broker_names)
    jb["inputs"].update(extra); jb["token_ttl_s"] = 14400; jb["token_life_reason"] = "upgrade row: one arm bound 3600 s plus 9000 s, one box"
    return pl
@in_pool(upgrade_plan(), "upg-green", "p-approach-a")
def judged(rc, out, _):
    ok("an ARMS=upgrade job is green and its budget is 3600 + 9000 s", rc == 0 and "12600 s (3.5 h)" in out, out[-700:])
    ok("the dry run shipped the upgrade evidence", "13 evidence file(s) shipped" in out or "evidence file(s) shipped" in out, out[-700:])
red_on("upgrade from a short sha", upgrade_plan(UPGRADE_FROM_SHA="d0b44f8e"), "dry-run", "upg-sha")
red_on("upgrade with a preloaded store", upgrade_plan(WP_STORE="preloaded"), "dry-run", "upg-store")
red_on("upgrade mixed with another arm", upgrade_plan(ARMS="upgrade wc"), "dry-run", "upg-mixed")

section("rc1212 b09: token budget over MUST 7's 24 h cap")
plan = base()
del plan["jobs"][0]["inputs"]["ARM_SECS"]            # the old default: three arms at 36000 s plus 9000 s = 32 h
plan["lanes"]["p"]["token_ttl_s"] = 86400
red_on("b09", plan, "token-budget", "b09")
plan = base(); plan["lanes"]["p"]["token_ttl_s"] = 90000
red_on("b09 token life above 24 h", plan, "token-budget", "b09b")
plan = base(); del plan["jobs"][0]["token_life_reason"]
red_on("MUST 14: more than 3 h with no stated reason", plan, "token-budget", "b09c")

section("rc1212 b10: a fixture object the bucket does not hold")
plan = base(); plan["fixtures"]["objects"] = ["wp-test-fixtures/sample-store/20261112-OTHER.sql.gz"]
red_on("b10", plan, "fixtures", "b10")
red_on("b10 (the dry run fetch 404s too)", plan, "dry-run", "b10b")

section("rc1212 MAX_BOXES: the cap counts the highest reserved number")
plan = base(); plan["jobs"][0]["box"] = "cqtestp-b14"
red_on("cap below the highest number", plan, "broker-caps", "cap", only=None)
def lanes_mut(f):
    return {"lanes.json": lanes_text(f)}
red_on("cap below boxes plus retries (lanes.json max_boxes 1)", base(), "broker-caps", "cap2", only=None, files=lanes_mut(lambda o: o["lanes"]["p"].update(max_boxes=1, parallel=1)))
red_on("parallel caps above the free Hyperdrive configs (lanes.json)", base(), "broker-caps", "cap3", only=None, files=lanes_mut(lambda o: o["lanes"]["p"].update(parallel=25)))
plan = base(); plan["broker"]["max_boxes"] = 8
@in_pool(plan, "cap4")
def judged(rc, out, _):
    ok("a cap in the plan is refused: the caps come from lanes.json (MUST 21)", rc == 1 and "plan" in failed_names(out), out[-500:])
plan = base(); plan["lanes"]["p"]["account"] = "32ce15b8"
@in_pool(plan, "acct8")
def judged(rc, out, _):
    ok("an account in the plan is refused: it comes from lanes.json (MUST 2)", rc == 1 and "plan" in failed_names(out), out[-500:])

section("mr1214 #2548: the box makes and removes the stack the broker named (box-stack), and never touches pf-purge-budget (MUST 4, 12)")
ok("green control: the box-stack check is ok on both example jobs (the bucket; and for the WfP kind the namespace, site map, outbound and probe; each created and removed)", "ok   box-stack p-approach-a" in green_out and "ok   box-stack w-b-dosql" in green_out, green_out[-800:])
def job_plan(i):
    pl = base()
    pl["jobs"][i]["script"] = "job.sh"
    inp = pl["jobs"][i].pop("inputs")
    h = "\n".join("%s='%s'" % kv for kv in sorted(inp.items())) + "\n"
    return pl, (lambda t: t.split("\n", 1)[0] + "\n" + h + t.split("\n", 1)[1]), pl["jobs"][i]["name"]
nodrop = text.replace('  box_stack_drop "$live" || { bsl=1; rc=21; }', "  :", 1)
nomake = text.replace('box_named() { [ -n "$(cred WFP_STATE_BUCKET)" ]; }', "box_named() { return 1; }", 1)
assert nodrop != text and nomake != text
for i in (0, 1):
    pl, mk2, jn = job_plan(i)
    red_on("%s: the box makes its stack and never removes it" % jn, pl, "box-stack", "bsd%d" % i, only=jn, files={"job.sh": mk2(nodrop)})
    red_on("%s: nothing makes the stack the broker named (the b02 and b05 defect: the dry run was green)" % jn, pl, "box-stack", "bsm%d" % i, only=jn, files={"job.sh": mk2(nomake)})
    @in_pool(pl, "bsc%d" % i, jn, {"job.sh": mk2(text)})
    def judged(rc, out, _, jn=jn):
        ok("%s: control, the unmodified job text is green" % jn, rc == 0 and "ok   box-stack %s" % jn in out, out[-600:])
FAKES = "tests/conformance/preflight/fakes/overlay/deploy/wfp/"
sh = tree_copy("pb1", {FAKES + "up.sh": ('echo "up: shared pieces only (SITES=none)"', 'echo "create worker pf-purge-budget" >> "$r/calls.log"\necho "up: shared pieces only (SITES=none)"')})
red_on("a box that CREATES pf-purge-budget", base(), "box-stack", "pb1", only="w-b-dosql", sh=sh)
sh = tree_copy("pb2", {FAKES + "down.sh": ('echo "down: every name above', 'echo "delete worker pf-purge-budget" >> "$r/calls.log"\necho "down: every name above')})
red_on("a box that REMOVES pf-purge-budget", base(), "box-stack", "pb2", only="w-b-dosql", sh=sh)

section("MUST 21 and the guard checks")
plan = base(); plan["jobs"][1]["inputs"]["NAMESPACE"] = "wp-wfp"
red_on("a default NAMESPACE (the live stack's name)", plan, "owned-names", "own1", only="w-b-dosql")
plan = base(); plan["jobs"][0]["inputs"]["STATE_BUCKET_NAME"] = "wp-on-cf-tfstate"
red_on("the live state bucket", plan, "owned-names", "own2")
plan = base(); plan["jobs"][0]["inputs"]["SITE_WP"] = "cqtestpb99a"
red_on("a site name of another box", plan, "owned-names", "own3")
plan = base(); plan["jobs"][0]["inputs"]["SITE_STORE"] = "cqtestpb99d"
red_on("a STORE site name of another box (pagefeather#3512)", plan, "owned-names", "own3s")
plan = base(); plan["jobs"][0]["creds"] = {"MYSQL_HOST": "pf-mysql-test.mysql.database.azure.com"}
red_on("pf-mysql-test as the database host", plan, "no-pf-mysql-test", "pm1")
plan = base(); plan["jobs"][0]["creds"] = {"NOTE": "pf%2Dmysql%2Dtest"}
red_on("pf-mysql-test, URL-encoded", plan, "no-pf-mysql-test", "pm2")
plan = base(); plan["jobs"][0]["creds"] = {"MYSQL_HOST": "rc1212-mysql2.mysql.database.azure.com"}
red_on("a host that is not the exact sprint host", plan, "no-pf-mysql-test", "pm3")
plan = base(); plan["jobs"][0]["inputs"]["WFP_ZONE_ID"] = "0123456789abcdef0123456789abcdef"
red_on("a zone variable on a kind that is not a zone kind", plan, "zone-vars", "zone")
@in_pool(base(), "prod", files=lanes_mut(lambda o: (o["accounts"].update({"fabcb25d" + "0" * 24: o["accounts"].pop(ACCT)}), [l.update(account="fabcb25d" + "0" * 24) for l in o["lanes"].values()], o["declared"]["l"].update(account="fabcb25d" + "0" * 24))))
def judged(rc, out, _):
    ok("a lane on production is refused (MUST 10)", rc == 1 and "plan" in failed_names(out), out[-600:])
@in_pool(base(), "pref", files=lanes_mut(lambda o: o["lanes"]["w"].update(prefix="cqtestp-x-")))
def judged(rc, out, _):
    ok("a prefix that does not match the grammar is refused (MUST 2)", rc == 1 and "plan" in failed_names(out), out[-600:])

section("no network, no credentials")
text2 = text.replace("set -u\n", "set -u\ncurl -q -s https://example.invalid/x >/dev/null\n", 1)
plan = base(); plan["jobs"][0]["script"] = "job.sh"; del plan["jobs"][0]["inputs"]
red_on("a call the fakes do not model", plan, "no-network", "net", files={"job.sh": mk(text2)})
text3 = text.replace("set -u\n", "set -u\nexport NODESOURCE_SRC_DIR=/nonexistent/pf-nodesource\n", 1)   # the fake setup script cannot write there: the node_install source-file check (c18) must stop the job
plan = base(); plan["jobs"][0]["script"] = "job.sh"; del plan["jobs"][0]["inputs"]
@in_pool(plan, "nsrc", "p-approach-a", {"job.sh": mk(text3)})
def judged(rc, out, _):
    ok("c18: a setup script that leaves no nodesource source file stops the dry run (exit 1); the green control above writes it under the job root", rc == 1 and "PREFLIGHT PASSED" not in out, out[-600:])
tokenenv = subprocess.run(["bash", SH, "--plan", os.path.join(T, "green", "plan.json"), "--only", "p-approach-a", "--receipt", os.path.join(T, "g2.json")],
                          capture_output=True, text=True, env={"PATH": "/usr/bin:/bin:/opt/homebrew/bin", "CLOUDFLARE_API_TOKEN": "REAL-LOOKING-TOKEN-0123456789", "GH_TOKEN": "x"})
ok("a token in the caller's environment never reaches the job (still green, 0 real calls)", tokenenv.returncode == 0 and "REAL-LOOKING" not in tokenenv.stdout, tokenenv.stdout[-500:])

section("the receipt")
d1 = rc1.get("digest")
plan = base(); plan["jobs"][0]["inputs"]["ARM_SECS"] = "12000"
@in_pool(plan, "rcpt2")
def judged(rc, out, rcpt2):
    d2 = json.load(open(rcpt2))["digest"] if rc == 0 and os.path.exists(rcpt2) else None
    ok("a changed job changes the digest", d1 and d2 and d1 != d2, "%s %s" % (d1, d2))
@in_pool(base(), "rcpt3")
def judged(rc, out, rcpt3):
    ok("the same plan gives the same digest", rc == 0 and json.load(open(rcpt3))["digest"] == d1)
plan = base(); plan["fixtures"]["objects"] = []
@in_pool(plan, "rcpt4")
def judged(rc, out, rcpt4):
    ok("a red run writes NO receipt", rc == 1 and not os.path.exists(rcpt4))
for label, files in (("kinds.json of lane P", {"lane-p/kinds.json": '{"k": "p", "changed": 1}\n'}), ("lanes.json", {"lanes.json": lanes_text(lambda o: o["lanes"]["p"].update(max_boxes=7))})):
    @in_pool(base(), "rcpt5-" + label.split()[0].replace(".", ""), files=files)
    def judged(rc, out, rcpt5, label=label):
        ok("a changed %s changes the digest (ernst #2559 finding 7)" % label, rc == 0 and json.load(open(rcpt5))["digest"] != d1, out[-300:])
plan = base(); del plan["lead_files"]
@in_pool(plan, "rcpt6")
def judged(rc, out, rcpt6):
    ok("no lead_files: the plan is red and NO receipt is written", rc == 1 and "plan" in failed_names(out) and not os.path.exists(rcpt6), out[-400:])
plan = base(); plan["lead_files"]["kinds"].pop("w")
@in_pool(plan, "rcpt7")
def judged(rc, out, rcpt7):
    ok("a lane with no kinds.json: lead-files is red", rc == 1 and "lead-files" in failed_names(out), out[-400:])

section("receipt format 2 against the broker's real reader (#2562, MUST 21)")
sys.path.insert(0, os.path.join(HERE, "broker"))
import parallel as par
import broker as brk   # the broker's own file readers: receipt_files() reads these same paths
ROUND = os.path.join(T, "green")


def broker_files(lanes_b, kinds_b, broker_files=None):
    """The dict the broker hands verify_receipt: its own readers (RECEIPT_FILE_PATHS, broker_source_files), the lanes.json bytes it parsed, this lane's kinds.json."""
    up = os.path.dirname(brk.HERE)
    out = {key: brk._rb(os.path.join(up, rel)) for key, rel in brk.RECEIPT_FILE_PATHS}
    out["broker_files"] = broker_files if broker_files is not None else brk.broker_source_files()
    out["lanes_file"], out["kinds_file"] = lanes_b, kinds_b
    return out


def refused(wrapper, lane, files):
    try:
        par.verify_receipt(wrapper, lanes, lane, files)
    except par.Refused as e:
        return str(e)
    return None


good = json.load(open(rcpt))
lanes, lanes_bytes = par.read_lanes(os.path.join(ROUND, "lanes.json"))
lb = lanes_bytes   # the broker hashes the CANONICAL bytes of the parsed lanes object (#2760), not the file bytes
kb = {l: open(os.path.join(ROUND, "lane-%s" % l, "kinds.json"), "rb").read() for l in ("p", "w")}
ok("the receipt keys are exactly the broker's RECEIPT_KEYS", set(good["receipt"]) == set(par.RECEIPT_KEYS) and good["receipt"]["receipt_format"] == par.RECEIPT_FORMAT)
for l in ("p", "w"):
    r = refused(good, l, broker_files(lb, kb[l]))
    ok("the broker's verify_receipt accepts the preflight's receipt for lane %s" % l, r is None, str(r))
ok("the receipt lanes are the lanes.json letters with the full account and prefix", good["receipt"]["lanes"] == {l: {"account": ACCT, "prefix": "cqtest%s-" % l, "retries": 1} for l in ("p", "w")}, str(good["receipt"]["lanes"]))
ok("caps.lanes.<letter> are the lanes.json caps", good["receipt"]["caps"] == {"lanes": {l: {"max_boxes": 6, "parallel": 2} for l in ("p", "w")}}, str(good["receipt"]["caps"]))
ok("the lanes file hash is the hash of the bytes the broker parsed", good["receipt"]["lanes_file_sha256"] == par._sha(lanes_bytes))


def reseal(r):
    return {"receipt": r, "digest": par.receipt_digest(r), "checks": 1, "failed": 0, "caps": r["caps"], "created_utc": "", "result": "pass"}


old1 = json.loads(json.dumps(good["receipt"]))   # the format the merged preflight (#2552) wrote: format 1 keys, plan lanes P and W, 8 hex accounts, the plan's caps
for k in ("broker_sha256", "lanes_file_sha256", "kinds_sha256"):
    del old1[k]
old1["receipt_format"] = 1
old1["lanes"] = {"P": {"account": "32ce15b8", "prefix": "cqtestp-", "token_ttl_s": 72000, "retries": 1}, "W": {"account": "32ce15b8", "prefix": "cqtestw-", "token_ttl_s": 72000, "retries": 1}}
old1["caps"] = {"max_boxes": 8, "counter": "lane", "lanes": {"P": {"max_boxes": 6, "parallel": 2}, "W": {"max_boxes": 6, "parallel": 2}}}
r = refused(reseal(old1), "p", broker_files(lb, kb["p"]))
ok("an old format 1 receipt (the interim lane and caps model) is refused by the broker", r is not None and "format" in r, str(r))
old2 = json.loads(json.dumps(good["receipt"]))   # format 2 keys but the interim lane model: plan lanes P and W, 8 hex accounts
old2["lanes"] = {"P": {"account": "32ce15b8", "prefix": "cqtestp-", "retries": 1}}
old2["lanes_sha256"] = par._sha(par.canonical(old2["lanes"]).encode())
r = refused(reseal(old2), "p", broker_files(lb, kb["p"]))
ok("format 2 keys with the interim plan lane model are refused", r is not None, str(r))
r = refused(good, "p", broker_files(lb, b'{"k": "changed"}\n'))
ok("a changed kinds.json after the receipt is refused", r is not None and "kinds.json" in r, str(r))
r = refused(good, "p", broker_files(lb + b" ", kb["p"]))
ok("a changed lanes.json after the receipt is refused", r is not None and "lanes.json" in r, str(r))
bf = dict(brk.broker_source_files()); bf["parallel.py"] = bf["parallel.py"] + b"#"
r = refused(good, "p", broker_files(lb, kb["p"], bf))
ok("a changed broker file after the receipt is refused", r is not None and "parallel.py" in r, str(r))

section("the preflight's own self-check goes red when the broker would refuse")
sys.path.insert(0, HERE)
import preflight as pf
for i, box in enumerate(("cqtestp-b1", "cqtestp-b001", "cqtestp-b01\n")):
    invalid = base()
    invalid["jobs"][0]["box"] = box
    red_on("malformed box %r" % box, invalid, "plan", "stem%d" % i)
plan, probs = pf.load_plan(os.path.join(ROUND, "plan.json"))
ok("the green plan loads in-process with no problem", not probs, str(probs))
texts = {j["name"]: pf.build_text(j, ROUND) for j in plan["jobs"]}
lead = pf.lead_files(plan, ROUND)
fb = pf.file_bytes(plan, lead)
w = pf.make_wrapper(plan, texts, lead, fb)
ok("broker_accepts is empty for the real receipt (control)", pf.broker_accepts(plan, w, lead, fb) == [], str(pf.broker_accepts(plan, w, lead, fb)))
w2 = json.loads(json.dumps(w)); w2["receipt"]["lanes"]["p"]["account"] = "32ce15b8"; w2["digest"] = par.receipt_digest(w2["receipt"])
bad = pf.broker_accepts(plan, w2, lead, fb)
ok("broker_accepts names the lane when the receipt carries an 8 hex account", len(bad) >= 1 and "lane p" in bad[0], str(bad))
w3 = json.loads(json.dumps(w)); w3["receipt"]["receipt_format"] = 1; w3["digest"] = par.receipt_digest(w3["receipt"])
ok("broker_accepts names a wrong format", any("format" in x for x in pf.broker_accepts(plan, w3, lead, fb)), str(pf.broker_accepts(plan, w3, lead, fb)))

section("ernst review of #2566 (findings 1, 2, 3, 7)")
# A malformed box now fails plan validation (#4221). Produce an old receipt
# in a disposable copy so only the broker self-check can stop the write.
broken = tree_copy("selfcheck", {"tests/conformance/preflight.py": (
    '"receipt_format": par.RECEIPT_FORMAT,', '"receipt_format": 1,')})
@in_pool(base(), "selfcheck", only=None, sh=broken)
def judged(rc, out, rcpt8):
    ok("an old receipt: the self-check alone is red, exit 1, NO receipt (main checks before writing)",
       rc == 1 and failed_names(out) == ["broker-accepts-receipt"] and "the broker would refuse the receipt for lane p" in out and not os.path.exists(rcpt8), "%s\n%s" % (failed_names(out), out[-700:]))
# finding 2 and CR #2659: the host is bound per JOB; the plan does not pick it freely (the broker's exact set, imported)
AZ = ".mysql.database.azure.com"
SIX = ["rc1212-mysql", "mr1214p-mysql-1", "mr1214p-mysql-2", "mr1214w-mysql-1", "mr1214w-mysql-2", "mr1214w-mysql-3"]
hostdir = os.path.join(T, "hostset"); os.makedirs(hostdir)
for fn, body in LEAD_FILES.items():
    os.makedirs(os.path.dirname(os.path.join(hostdir, fn)), exist_ok=True); open(os.path.join(hostdir, fn), "w").write(body)
def host_probs(pl):
    json.dump(pl, open(os.path.join(hostdir, "plan.json"), "w"))
    return pf.load_plan(os.path.join(hostdir, "plan.json"))[1]
def az_job(i, host, lane="p"):
    j = copy.deepcopy(base()["jobs"][0]); j.update(name="j%d" % i, lane=lane, box="cqtest%s-b%02d" % (lane, i)); j["inputs"]["MYSQL_PROVIDER"] = "azure"
    if host is not None:
        j["mysql_host"] = host
    return j
plan = base(); plan["jobs"] = [az_job(i, n + AZ, n[6]) for i, n in enumerate(SIX[1:], 1)]   # each of the five plan servers on its own lane's box
ok("GREEN: the five plan hosts, one per box, each on its own lane, load with no problem", host_probs(plan) == [], str(host_probs(plan)))
plan = base(); plan["jobs"] = [az_job(1, "mr1214w-mysql-1" + AZ, "p")]
ok("RED: a lane p box on a lane w server is refused in the plan (the lane is bound to its servers)", any("hosts:" in x for x in host_probs(plan)), str(host_probs(plan)))
plan = base(); plan["jobs"][0]["mysql_host"] = "rc1212-mysql" + AZ
ok("RED: rc1212-mysql on a plan lane box is refused (it is the latency lane l's, which no plan job runs)", any("hosts:" in x for x in host_probs(plan)), str(host_probs(plan)))
for label, h in (("a pattern lookalike (a suffix)", "mr1214p-mysql-1" + AZ + ".evil.com"), ("pf-mysql-test", "pf-mysql-test" + AZ), ("pf-mysql-test in upper case", "PF-MYSQL-TEST" + AZ),
                 ("a pf-mysql-* name that is not the live one", "pf-mysql-2" + AZ), ("a sprint host in upper case", "MR1214P-MYSQL-1" + AZ), ("a sprint host with a trailing dot", "mr1214p-mysql-1" + AZ + "."),
                 ("a sprint host with a trailing space", "mr1214p-mysql-1" + AZ + " "), ("a server the set does not hold", "mr1214p-mysql-3" + AZ), ("an empty host", "")):
    plan = base(); plan["jobs"][0]["mysql_host"] = h
    pr = host_probs(plan)
    ok("RED: %s is refused in the plan (parallel.check_hosts)" % label, any("hosts:" in x for x in pr), str(pr))
plan = base(); plan["jobs"][0]["mysql_host"] = "mr1214p-mysql-1" + AZ + ".evil.com"
@in_pool(plan, "host1")
def judged(rc, out, rcpt9):
    ok("a lookalike host: the run is red at the plan check, exit 1, NO receipt", rc == 1 and "plan" in failed_names(out) and "exact sprint hosts" in out and not os.path.exists(rcpt9), out[-500:])
plan = base(); plan["jobs"][0]["mysql_host"] = "pf-mysql-test" + AZ
@in_pool(plan, "host2")
def judged(rc, out, rcpt10):
    ok("pf-mysql-test as a job host: the run is red at the plan check, exit 1, NO receipt", rc == 1 and "plan" in failed_names(out) and "denied" in out and not os.path.exists(rcpt10), out[-500:])
plan = base(); del plan["jobs"][0]["mysql_host"]
pr = host_probs(plan)
ok("RED: an azure box with no host is refused", any("names no mysql_host" in x for x in pr) and any("no database host" in x for x in pr), str(pr))
plan = base(); plan["lanes"]["p"]["mysql_host"] = "mr1214p-mysql-1" + AZ
pr = host_probs(plan)
ok("RED: a lane mysql_host is refused (the host belongs to the job)", any("mysql_host" in x and "lane p" in x for x in pr), str(pr))
plan = base(); plan["jobs"] = [az_job(1, "mr1214p-mysql-1" + AZ), az_job(2, "mr1214p-mysql-1" + AZ)]
pr = host_probs(plan)
ok("RED: two boxes on one host are refused unless the plan marks it shareable", any("shareable" in x for x in pr), str(pr))
plan["shared_hosts"] = ["mr1214p-mysql-1" + AZ]
ok("GREEN: the same two boxes load when the plan marks the host in shared_hosts", host_probs(plan) == [], str(host_probs(plan)))
plan["shared_hosts"] = ["mr1214p-mysql-2" + AZ]
ok("RED: sharing another host does not share this one", any("shareable" in x for x in host_probs(plan)))
plan["shared_hosts"] = ["pf-mysql-test" + AZ]
ok("RED: pf-mysql-test cannot be marked shareable", any("shared_hosts" in x for x in host_probs(plan)))
plan = base(); plan["jobs"][1]["mysql_host"] = "mr1214w-mysql-1" + AZ
ok("RED: a host on a job that does not use Azure is refused", any("does not use MYSQL_PROVIDER=azure" in x for x in host_probs(plan)))
# finding 3: the resident Hyperdrive count is required and shrinks the room
plan = base(); del plan["broker"]["other_users_hyperdrive"]
@in_pool(plan, "hd0")
def judged(rc, out, _):
    ok("broker.other_users_hyperdrive is required (no silent 0)", rc == 1 and "plan" in failed_names(out) and "other_users_hyperdrive" in out, out[-500:])
plan = base(); plan["broker"]["other_users_hyperdrive"] = -1
@in_pool(plan, "hd0b")
def judged(rc, out, _):
    ok("a negative resident count is refused", rc == 1 and "plan" in failed_names(out), out[-500:])
HD = lambda o: (o["lanes"]["p"].update(max_boxes=12, parallel=11), o["lanes"]["w"].update(max_boxes=12, parallel=10))   # 11 + 10 + the declared user 1 = 22
red_on("parallel caps (22) above the room left by 4 resident configs (21): check_hyperdrive_room", base(), "broker-caps", "hd1", only=None, files={"lanes.json": lanes_text(HD)})
# control for the case above, in process: the same lanes are fine when the baseline holds no resident config, so it is the resident count that made it red
hd = os.path.join(T, "hdctl"); os.makedirs(os.path.join(hd, "lane-p")); os.makedirs(os.path.join(hd, "lane-w"))
for fn, body in dict(LEAD_FILES, **{"lanes.json": lanes_text(HD)}).items():
    open(os.path.join(hd, fn), "w").write(body)
hplan = base(); json.dump(hplan, open(os.path.join(hd, "plan.json"), "w"))
hp, hprobs = pf.load_plan(os.path.join(hd, "plan.json"))
LB = {"p": [("p-approach-a", "cqtestp-b01")], "w": [("w-b-dosql", "cqtestw-b01")]}
red = pf.check_caps(hp, LB)[0]
hp["broker"]["other_users_hyperdrive"] = 0
green = pf.check_caps(hp, LB)[0]
ok("the 22 parallel caps: red with 4 resident configs, green with 0 (the resident count decides)", not hprobs and len(red) >= 1 and "Hyperdrive" in red[0] and green == [], "%s %s %s" % (hprobs, red, green))
# finding 7: plan shapes that ended in a traceback
plan = base(); plan["lanes"]["p"] = "x"
@in_pool(plan, "shape1")
def judged(rc, out, _):
    ok("a lane that is a string is refused with a message, no traceback", rc == 1 and "plan" in failed_names(out) and "Traceback" not in out, out[-500:])
plan = base(); plan["broker"] = 5
@in_pool(plan, "shape2")
def judged(rc, out, _):
    ok("a broker that is a number is refused with a message, no traceback", rc == 1 and "plan" in failed_names(out) and "Traceback" not in out, out[-500:])

section("mr1214 azdb: an azure box gets the broker's real key set (the Azure triple) and makes its own databases and users")
# the control is the green plan above: the same job with the full triple runs to the end of finalize, makes 3 databases and drops 3
def az_red(label, creds, name, text):
    plan = base(); plan["jobs"][0]["creds"] = creds
    @in_pool(plan, name, "p-approach-a")
    def judged(rc, out, _):
        ok("%s: exit 1, dry-run is named red, and the reason is named" % label, rc == 1 and "dry-run p-approach-a" in out and any(x.startswith("dry-run") for x in failed_names(out)) and text in out, out[-700:])
for key in ("AZ_MYSQL_HOST", "AZ_MYSQL_ADMIN_USER", "AZ_MYSQL_ADMIN_PASSWORD"):
    az_red("a box the broker gave no %s" % key, {key: None}, "az-no-" + key.lower(), "%s is missing" % key)
az_red("a legacy lead-made database key is still in creds.env", {"MYSQL_USER_WP": "wpusr12345"}, "az-legacy", "derives this key")
az_red("an Azure host that names a pf-mysql server", {"AZ_MYSQL_HOST": "pf-mysql-2.mysql.database.azure.com"}, "az-pfmysql", "names a pf-mysql server")
az_red("an admin password under 40 characters", {"AZ_MYSQL_ADMIN_PASSWORD": "shortpassword0123456789"}, "az-shortpw", "AZ_MYSQL_ADMIN_PASSWORD is missing, shorter than 40")

plan = base(); plan["jobs"][0]["mysql_unreachable"] = True
@in_pool(plan, "az-firewall", "p-approach-a")
def judged(rc, out, rcpt_fw):
    ok("a server that admits no login from this box: dry-run is red, the reason is the named refusal (no firewall rule for this box on <host>), exit 24, NO receipt",
       rc == 1 and any(x.startswith("dry-run") for x in failed_names(out)) and "no firewall rule for this box on" in out and "exit 24" in out and not os.path.exists(rcpt_fw), out[-700:])
@in_pool(base(), "az-firewall-control", "p-approach-a")
def judged(rc, out, _):
    ok("the control: the same plan with the rule in place (the fake answers) is green", rc == 0, out[-500:])

# pf#5126: a setting that reaches the product and needs a permission the kind does not have. Two full runs; the rules are tested on check_grants directly.
line = "approach-a) ( mysql_env \"$t\"; export NAME=$s "
planted = "WP_VECTORIZE_SEARCH=1 AI=1 MYSQL_CA_CERTIFICATE_ID=01234567-89ab-cdef-0123-456789abcdef "
sh = tree_copy("grant-all", {"tests/conformance/box-job.sh": (line, line + planted)})
@in_pool(base(), "grant-all-run", "p-approach-a", sh=sh)
def judged(rc, out, rcpt_g):
    ok("a box that gets all three settings: token-grants is the one red check, it names each setting and each missing grant, no receipt",
       rc == 1 and failed_names(out) == ["token-grants p-approach-a"] and not os.path.exists(rcpt_g)
       and all(t in out for t in ("gets WP_VECTORIZE_SEARCH and", "has no Vectorize Write, no Workers AI Read (", "gets AI and", "has no Workers AI Read (",
                                  "gets MYSQL_CA_CERTIFICATE_ID and", "has no SSL and Certificates Read or SSL and Certificates Write (")), out[-1500:])
plan = base(); plan["jobs"][0]["inputs"]["AI"] = "1"
@in_pool(plan, "grant-unexported", "p-approach-a")
def judged(rc, out, _):
    ok("a header input that box-job.sh does not export never reaches the product and token-grants is not red",
       "ok   token-grants p-approach-a" in out and not any(n.startswith("token-grants") for n in failed_names(out)), out[-900:])

# pf#5126 direct
def grants(calls, job="p-approach-a", site_kind="approach-a"):
    """check_grants on a made settings.log. calls: one list of NAME=value per product call."""
    d = tempfile.mkdtemp(dir=T)
    with open(os.path.join(d, "settings.log"), "w") as f:
        f.write("".join("".join(x + "\n" for x in ["call deploy/deploy.sh"] + c) for c in calls))
    return pf.check_grants({"name": job}, {"SITE_KIND": site_kind}, {"root": d})

for label, setting, grant in (("WP_VECTORIZE_SEARCH", "WP_VECTORIZE_SEARCH=1", "Vectorize Write, no Workers AI Read ("),
                              ("AI", "AI=1", "Workers AI Read ("),
                              ("MYSQL_CA_CERTIFICATE_ID", "MYSQL_CA_CERTIFICATE_ID=x", "SSL and Certificates Read or SSL and Certificates Write (")):
    got = grants([[setting]])
    ok("%s alone is one problem and it names the grant" % label, len(got) == 1 and "gets %s and" % label in got[0] and grant in got[0], got)
ok("off and 0 are no problem", grants([["WP_VECTORIZE_SEARCH=off", "AI=0"]]) == [])
for first, later in (("AI=1", "AI=0"), ("WP_VECTORIZE_SEARCH=1", "WP_VECTORIZE_SEARCH=off")):
    for calls in ([[first], [later]], [[later], [first]], [[first], []]):
        got = grants(calls)
        ok("two calls %r: the value that is on is reported" % calls, len(got) == 1 and "gets %s and" % first.split("=")[0] in got[0], got)
# pf#5126: no kind holds a search grant, so the case that holds them adds the two to one kind for this call only
held = pf.round_kinds.PERMISSIONS["b-dosql"]
pf.round_kinds.PERMISSIONS["b-dosql"] = held + ["Vectorize Write", "Workers AI Read"]
ok("a kind that holds the grants is no problem", grants([["WP_VECTORIZE_SEARCH=1", "AI=1"]], "w-b-dosql", "b-dosql") == [])
pf.round_kinds.PERMISSIONS["b-dosql"] = held
ok("the same settings on the kind as it is are a problem", len(grants([["WP_VECTORIZE_SEARCH=1", "AI=1"]], "w-b-dosql", "b-dosql")) == 2)
ok("the CA id does not count on a b-dosql site", grants([["MYSQL_CA_CERTIFICATE_ID=x"]], "w-b-dosql", "b-dosql") == [])
ok("no product call is could not measure, not a pass", grants([]) == ["could not measure: the dry run recorded no product call"])
ok("no dry run (no result) is could not measure", pf.check_grants({"name": "p-approach-a"}, {}, None) == ["could not measure: the dry run recorded no product call"])
got = grants([["AI=1"]], "no-such-job")
ok("a setting that is on for an unknown job is a problem", len(got) == 1 and "no permission list is known for job no-such-job" in got[0], got)
ok("an unknown job with no setting is no problem", grants([[]], "no-such-job") == [])
# pf#5126 direct end

print("#5204: the runner itself (a run that dies or prints nothing, and a short count, are red)")
for label, script in (("prints nothing", "exit 0\n"), ("dies", "echo started\nkill -9 $$\n")):
    sh = os.path.join(T, "runner-%s.sh" % label.split()[0])
    open(sh, "w").write(script)
    drain()
    before, before_ran, printed = fails, ran, io.StringIO()
    with contextlib.redirect_stdout(printed):
        in_pool(base(), "runner-control-%s" % label.split()[0], sh=sh)(lambda rc, out, rcpt: None)
        drain()
    caught, fails = fails == before + 1 and "exits 0 or 1 and prints" in printed.getvalue(), before
    ran = before_ran  # the case inside the capture is not a check of this file
    ok("a run that %s is a FAIL" % label, caught, printed.getvalue()[-400:])


def count_problem(ran, expected):
    return None if ran == expected else "%d checks ran, %d expected" % (ran, expected)


ok("the pool is 4 runs by default and never above the CPU count",
   (pool_size(None, 16), pool_size(None, 2), pool_size("64", 8), pool_size("2", 8), pool_size("0", 8)) == (4, 2, 8, 2, 1))
ok("a count of checks that is short by one is a problem, the expected count is not",
   count_problem(EXPECTED_CHECKS - 1, EXPECTED_CHECKS) and count_problem(EXPECTED_CHECKS, EXPECTED_CHECKS) is None)
drain()

import shutil
shutil.rmtree(T, ignore_errors=True)
short = count_problem(ran, EXPECTED_CHECKS)
if short:
    ok("every case ran: " + short, False)
print("\n%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
