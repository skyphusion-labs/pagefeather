#!/usr/bin/env python3
"""Tests of the offline preflight (#2546). Every seeded defect must turn ITS check red, and the clean plan must stay green.

    python3 -I tests/conformance/preflight-test.py

The four rc1212 defects (#2232), then the TM-MR1214 MUST 21 reds, then one green case. Each red case also proves the
instrument could say red: the same plan without the defect is green (the control). Runs with no network; the preflight
itself refuses a socket and scrubs the environment of its shells."""
import copy, json, os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SH = os.path.join(HERE, "preflight.sh")
EXAMPLE = os.path.join(HERE, "preflight", "plan.example.json")
fails = 0
T = tempfile.mkdtemp(prefix="pf-preflight-test-")


def ok(label, cond, extra=""):
    global fails
    print("  %s %s%s" % ("ok  " if cond else "FAIL", label, ("\n       " + extra) if (extra and not cond) else ""))
    if not cond:
        fails += 1


def base():
    return json.load(open(EXAMPLE))


LEAD_FILES = {"lanes.json": '{"schema": 1, "lanes": "a stand-in for the lead file"}\n', "lane-p/kinds.json": '{"k": "p"}\n', "lane-w/kinds.json": '{"k": "w"}\n'}   # plan.example.json lead_files


def run(plan, name, only=None, files=None):
    d = os.path.join(T, name)
    os.makedirs(d)
    for fn, body in dict(LEAD_FILES, **(files or {})).items():
        os.makedirs(os.path.dirname(os.path.join(d, fn)), exist_ok=True)
        open(os.path.join(d, fn), "w").write(body)
    pp = os.path.join(d, "plan.json")
    json.dump(plan, open(pp, "w"))
    cmd = ["bash", SH, "--plan", pp, "--receipt", os.path.join(d, "receipt.json")] + (["--only", only] if only else [])
    r = subprocess.run(cmd, capture_output=True, text=True, env={"PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"})
    return r.returncode, r.stdout + r.stderr, os.path.join(d, "receipt.json")


def failed_names(out):
    return [l[5:].split(":")[0] for l in out.splitlines() if l.startswith("FAIL ")]


def red_on(label, plan, check, name, only="p-approach-a", files=None):
    rc, out, _ = run(plan, name, only, files)
    f = failed_names(out)
    ok("%s: exit 1" % label, rc == 1, out[-400:])
    ok("%s: %s is named red" % (label, check), any(x.startswith(check) for x in f), "failed: %s" % f)


print("green control")
rc, out, rcpt = run(base(), "green")
ok("the example plan passes (exit 0)", rc == 0, out[-1500:])
ok("every check is named ok", "PREFLIGHT PASSED" in out and "FAIL" not in out)
ok("no real network call: 0 real calls on every job", out.count("0 real calls") == 2)
ok("a receipt is written on a pass", os.path.exists(rcpt))
rc1 = json.load(open(rcpt)) if os.path.exists(rcpt) else {}
for k in ("jobs", "kinds", "lanes", "caps", "broker_path", "boxes", "broker_sha256", "lanes_file_sha256", "kinds_sha256"):
    ok("receipt carries %s" % k, k in rc1.get("receipt", {}))
r1 = rc1.get("receipt", {})
ok("receipt_format is 2", r1.get("receipt_format") == 2)
ok("broker_sha256 names broker.py and parallel.py", {"broker.py", "parallel.py"} <= set(r1.get("broker_sha256", {})))
ok("kinds_sha256 has one hash per lane", sorted(r1.get("kinds_sha256", {})) == ["P", "W"])

print("rc1212 b05: a step() whose local a callee overwrites; and evidence lost")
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
rc, out, _ = run(plan, "b05c", "p-approach-a", {"job.sh": mk(text)})
ok("b05 control: the unmodified job text is green", rc == 0, out[-800:])

print("rc1212 b09: token budget over MUST 7's 24 h cap")
plan = base()
del plan["jobs"][0]["inputs"]["ARM_SECS"]            # the old default: three arms at 36000 s plus 7200 s = 32 h
plan["lanes"]["P"]["token_ttl_s"] = 86400
red_on("b09", plan, "token-budget", "b09")
plan = base(); plan["lanes"]["P"]["token_ttl_s"] = 90000
red_on("b09 token life above 24 h", plan, "token-budget", "b09b")
plan = base(); del plan["jobs"][0]["token_life_reason"]
red_on("MUST 14: more than 3 h with no stated reason", plan, "token-budget", "b09c")

print("rc1212 b10: a fixture object the bucket does not hold")
plan = base(); plan["fixtures"]["objects"] = ["wp-test-fixtures/sample-store/20261112-OTHER.sql.gz"]
red_on("b10", plan, "fixtures", "b10")
red_on("b10 (the dry run fetch 404s too)", plan, "dry-run", "b10b")

print("rc1212 MAX_BOXES: the cap counts the highest reserved number")
plan = base(); plan["jobs"][0]["box"] = "mr1214p-b14"
red_on("cap below the highest number", plan, "broker-caps", "cap", only=None)
plan = base(); plan["broker"]["lanes"]["P"]["max_boxes"] = 1
red_on("cap below boxes plus retries", plan, "broker-caps", "cap2", only=None)
plan = base(); plan["broker"]["lanes"]["P"]["parallel"] = 30
red_on("parallel caps above the free Hyperdrive configs", plan, "broker-caps", "cap3", only=None)

print("MUST 21 and the guard checks")
plan = base(); del plan["jobs"][1]["inputs"]["NAMESPACE"]; plan["jobs"][1]["inputs"]["NAMESPACE"] = "wp-wfp"
red_on("a default NAMESPACE (the live stack's name)", plan, "owned-names", "own1", only="w-b-dosql")
plan = base(); plan["jobs"][0]["inputs"]["STATE_BUCKET_NAME"] = "wp-on-cf-tfstate"
red_on("the live state bucket", plan, "owned-names", "own2")
plan = base(); plan["jobs"][0]["inputs"]["SITE_WP"] = "mr1214pb99a"
red_on("a site name of another box", plan, "owned-names", "own3")
plan = base(); plan["jobs"][0]["creds"] = {"MYSQL_HOST": "pf-mysql-test.mysql.database.azure.com"}
red_on("pf-mysql-test as the database host", plan, "no-pf-mysql-test", "pm1")
plan = base(); plan["jobs"][0]["creds"] = {"NOTE": "pf%2Dmysql%2Dtest"}
red_on("pf-mysql-test, URL-encoded", plan, "no-pf-mysql-test", "pm2")
plan = base(); plan["jobs"][0]["creds"] = {"MYSQL_HOST": "rc1212-mysql2.mysql.database.azure.com"}
red_on("a host that is not the exact sprint host", plan, "no-pf-mysql-test", "pm3")
plan = base(); plan["jobs"][0]["inputs"]["WFP_ZONE_ID"] = "0123456789abcdef0123456789abcdef"
red_on("a zone variable on a kind that is not a zone kind", plan, "zone-vars", "zone")
plan = base(); plan["lanes"]["W"]["account"] = "fabcb25d"
rc, out, _ = run(plan, "prod")
ok("a lane on production is refused (MUST 10)", rc == 1 and "plan" in failed_names(out), out[-600:])
plan = base(); plan["lanes"]["W"]["prefix"] = "mr1214p-x-"
rc, out, _ = run(plan, "pref")
ok("a prefix that does not match the grammar is refused (MUST 2)", rc == 1 and "plan" in failed_names(out), out[-600:])

print("no network, no credentials")
text2 = text.replace("set -u\n", "set -u\ncurl -q -s https://example.invalid/x >/dev/null\n", 1)
plan = base(); plan["jobs"][0]["script"] = "job.sh"; del plan["jobs"][0]["inputs"]
red_on("a call the fakes do not model", plan, "no-network", "net", files={"job.sh": mk(text2)})
tokenenv = subprocess.run(["bash", SH, "--plan", os.path.join(T, "green", "plan.json"), "--only", "p-approach-a", "--receipt", os.path.join(T, "g2.json")],
                          capture_output=True, text=True, env={"PATH": "/usr/bin:/bin:/opt/homebrew/bin", "CLOUDFLARE_API_TOKEN": "REAL-LOOKING-TOKEN-0123456789", "GH_TOKEN": "x"})
ok("a token in the caller's environment never reaches the job (still green, 0 real calls)", tokenenv.returncode == 0 and "REAL-LOOKING" not in tokenenv.stdout, tokenenv.stdout[-500:])

print("the receipt")
d1 = rc1.get("digest")
plan = base(); plan["jobs"][0]["inputs"]["ARM_SECS"] = "12000"
rc, out, rcpt2 = run(plan, "rcpt2")
d2 = json.load(open(rcpt2))["digest"] if rc == 0 and os.path.exists(rcpt2) else None
ok("a changed job changes the digest", d1 and d2 and d1 != d2, "%s %s" % (d1, d2))
rc, out, rcpt3 = run(base(), "rcpt3")
ok("the same plan gives the same digest", rc == 0 and json.load(open(rcpt3))["digest"] == d1)
plan = base(); plan["fixtures"]["objects"] = []
rc, out, rcpt4 = run(plan, "rcpt4")
ok("a red run writes NO receipt", rc == 1 and not os.path.exists(rcpt4))
for label, files in (("kinds.json of lane P", {"lane-p/kinds.json": '{"k": "p", "changed": 1}\n'}), ("lanes.json", {"lanes.json": '{"schema": 1, "lanes": "changed"}\n'})):
    rc, out, rcpt5 = run(base(), "rcpt5-" + label.split()[0].replace(".", ""), files=files)
    ok("a changed %s changes the digest (ernst #2559 finding 7)" % label, rc == 0 and json.load(open(rcpt5))["digest"] != d1, out[-300:])
plan = base(); del plan["lead_files"]
rc, out, rcpt6 = run(plan, "rcpt6")
ok("no lead_files: lead-files is red and NO receipt is written", rc == 1 and "lead-files" in failed_names(out) and not os.path.exists(rcpt6), out[-400:])
plan = base(); plan["lead_files"]["kinds"].pop("W")
rc, out, rcpt7 = run(plan, "rcpt7")
ok("a lane with no kinds.json: lead-files is red", rc == 1 and "lead-files" in failed_names(out), out[-400:])

import shutil
shutil.rmtree(T, ignore_errors=True)
print("\n%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
