#!/usr/bin/env python3
"""Tests of the round planner, build_kinds, check_kinds and render (#2761; ernst TM-CA1216 MUST 3, 5, 22, 26). No network, no credential.

    python3 -I tests/conformance/round/plan_test.py

Every red case has a control (the same call without the defect is green) and the refusal CODE is asserted, so a test cannot go green on the wrong refusal.
"""
import copy
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import build_kinds as BK  # noqa: E402
import check_kinds as CK  # noqa: E402
import kinds as K  # noqa: E402
import plan as P  # noqa: E402
import render as R  # noqa: E402
from kinds import Refused  # noqa: E402
import config as BC  # noqa: E402
import parallel as BP  # noqa: E402

FAILS = []
SHA = "a" * 40
TAG = "cq7k2m"


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def refuses(label, code, fn, *a, **k):
    try:
        fn(*a, **k)
    except Refused as e:
        check("%s (%s)" % (label, e.code), e.code == code)
        return e
    check("%s: NO REFUSAL" % label, False)


def mutated(plan, fn):
    p = copy.deepcopy(plan)
    fn(p)
    return p


def job(plan, name):
    return next(j for j in plan["jobs"] if j["name"] == name)


# ---- the fixed list --------------------------------------------------------------------------------------------------
check("the 9 kinds are a fixed list in code, in the lead's order", K.KIND_NAMES == ("p-approach-a", "p-paid-dosql", "p-upgrade-a", "p-upgrade-paid-dosql", "w-kind-a", "w-b-dosql",
                                                                                      "w-site-import", "w-upgrade-kind-a", "w-upgrade-b-dosql"))
check("every kind has permission names and a kind key in the broker grammar", all(k.kindkey in K.PERMISSIONS and K.KINDKEY_RE.fullmatch(k.kindkey) for k in K.FIXED))
tf = os.path.join(HERE, "../../../deploy/conformance-azure/variables.tf")
with open(tf) as f:
    servers = re.search(r'contains\(\s*(\[[^\]]*\])', f.read())
tf_servers = json.loads(servers.group(1)) if servers else []
check("Terraform, planner and broker authorize the same five sprint servers",
      len(tf_servers) == 5 and set(tf_servers) == set(K.AZURE_SERVERS)
      and set(BC.round_hosts()) == K.AZURE_HOSTS
      and {h for h, lane in BP.SPRINT_HOST_LANE.items() if lane in K.LANES} == K.AZURE_HOSTS)
caps = BC.lanes_obj(TAG, {"job_account": K.TEST_ACCOUNT, "results_account": "b" * 32,
                         "results_bucket": "fixture-results"})["lanes"]
check("broker and planner share caps of eight per lane, sixteen per round and three parallel",
      {lane: cfg["max_boxes"] for lane, cfg in caps.items()} == K.LANE_BOX_CAP == {"p": 8, "w": 8}
      and K.GLOBAL_BOX_CAP == 16 and all(cfg["parallel"] == 3 for cfg in caps.values()))
check("the host set is the five fixed servers, none of them pf-mysql*", len(K.AZURE_HOSTS) == 5 and not any(K.LIVE_HOST_MARK in h for h in K.AZURE_HOSTS))

# ---- the green plans -------------------------------------------------------------------------------------------------
for mode in K.MODES:
    r = P.make_plan(TAG, SHA, mode)
    plan = r["plan"]
    check("%s: 9 jobs, validate_plan green" % mode, len(plan["jobs"]) == 9 and P.validate_plan(plan))
    check("%s: every stem matches the owned grammar" % mode, all(K.STEM_RE.fullmatch(j["box"]) for j in plan["jobs"]))
    check("%s: PF_SHA is set on every job" % mode, all(j["inputs"]["PF_SHA"] == SHA for j in plan["jobs"]))
    check("%s: the azure hosts are exactly the five fixed servers" % mode, {j["mysql_host"] for j in plan["jobs"] if "mysql_host" in j} == K.AZURE_HOSTS)
    check("%s: life is budget plus the margin and at most 24 h" % mode, all(j["token_ttl_s"] == K.budget(j["inputs"]) + K.MARGIN_S <= K.TOKEN_CAP_S for j in plan["jobs"]))
    check("%s: every job has a life reason" % mode, all(j["token_life_reason"] for j in plan["jobs"]))
    check("%s: assign and kinds templates cover every job" % mode, set(r["assign"]) == set(K.KIND_NAMES) and sum(len(t) for t in r["kinds"].values()) == 9)
    check("%s: planned plus retries are inside the caps" % mode, K.check_caps({"p": 4, "w": 5}, {"p": 2, "w": 2}) == 13)
conf = {m: [j["inputs"]["ARM_SECS"] for j in P.make_plan(TAG, SHA, m)["plan"]["jobs"] if "ARM_SECS" in j["inputs"]] for m in K.MODES}
check("round: suite arms get 14400 s, canary: 9000 s (the measured longest arm times the margin, pagefeather#3320)", set(conf["round"]) == {"14400"} and set(conf["canary"]) == {"9000"} and K.ARM_SECS["canary"] == 9000)
# #3320: the canary cap comes from measured arm durations, and the budget arithmetic is pinned: life = suite arms x cap + the named arm bounds + installs + margin, inside the 24 h token cap,
# and the round deadline is the longest life plus START's slack, so it covers every arm plus the latency arm of every canary job.
import start as S  # noqa: E402
_longest = max(d for arms in K.MEASURED_ARM_S.values() for d in arms.values())
check("the longest measured suite arm is wc on w-kind-a, 6694 s (rc1212-b12)", _longest == 6694 and K.MEASURED_ARM_S["w-kind-a"]["wc"] == 6694)
check("the canary cap is at least %.2f x the longest measured arm and not above the round cap" % K.CANARY_MARGIN, K.ARM_SECS["canary"] >= K.CANARY_MARGIN * _longest and K.ARM_SECS["canary"] <= K.ARM_SECS["round"])
_cj = P.make_plan(TAG, SHA, "canary")["plan"]["jobs"]
for _j in _cj:
    _arms = _j["inputs"]["ARMS"].split()
    _suite = [x for x in _arms if x in K.SUITE_ARMS]
    if not _suite:
        continue
    _want = len(_suite) * (9000 + 6540) + sum(K.ARM_BOUND_S[x] for x in _arms if x in K.ARM_BOUND_S) + 9000 + 3600
    check("canary %s: token life %d s is suite arms x (9000 + 6540 of repeat runs, #4732) + named arm bounds + 9000 of installs and the last step + 3600 margin" % (_j["name"], _want), _j["token_ttl_s"] == _want and _want <= K.TOKEN_CAP_S)
    for _a in _suite:
        _m = K.MEASURED_ARM_S.get(_j["name"], {}).get(_a)
        if _m is not None:
            check("canary %s arm %s: the cap 9000 s covers the measured %d s with the margin" % (_j["name"], _a, _m), 9000 >= K.CANARY_MARGIN * _m)
_dl = max(j["token_ttl_s"] for j in _cj) + S.DEADLINE_SLACK_S
_need = max(len([x for x in j["inputs"]["ARMS"].split() if x in K.SUITE_ARMS]) * (9000 + 6540) + sum(K.ARM_BOUND_S[x] for x in j["inputs"]["ARMS"].split() if x in K.ARM_BOUND_S) + 9000 for j in _cj if "ARMS" in j["inputs"])
check("the canary round deadline (longest life %d s plus START's slack) is past the longest job's full work (%d s: every arm at its cap, latency, installs)" % (max(j["token_ttl_s"] for j in _cj), _need), _dl > _need and _dl - _need >= K.MARGIN_S)
check("control: the old 1800 s cap would sit below the measured wc arm of every kind that plans one", all(1800 < K.MEASURED_ARM_S[n]["wc"] for n in ("p-approach-a", "w-kind-a")))
a = P.make_plan(TAG, SHA, "canary")["plan"]
b = P.make_plan(TAG, SHA, "round")["plan"]
check("canary keeps every arm of every job (only the suite arms are cut)", [j["inputs"]["ARMS"] for j in a["jobs"]] == [j["inputs"]["ARMS"] for j in b["jobs"]])
check("canary life is shorter than round life for a suite job", job(a, "w-b-dosql")["token_ttl_s"] < job(b, "w-b-dosql")["token_ttl_s"])
old = P.make_plan("cq7k2m", SHA, "round")["plan"]
check("derived names keep the length the mr1214 names had (stem 11, site tag 7, SITE_WP 11)", all(len(j["box"]) == 11 and len(j["inputs"]["SITE_TAG"]) == 7 and len(j["inputs"]["SITE_WP"]) == 11 for j in old["jobs"]))
sub = P.make_plan(TAG, SHA, "round", ["w-upgrade-b-dosql", "p-approach-a"])
check("a subset keeps the fixed stems and hosts and the fixed order", [j["box"] for j in sub["plan"]["jobs"]] == ["cq7k2mp-b01", "cq7k2mw-b05"] and sub["meta"]["kinds"] == ["p-approach-a", "w-upgrade-b-dosql"])
check("a one-box lane gets at most one retry", sub["plan"]["lanes"]["p"]["retries"] == 1)
check("kinds 'all', '', None and a comma string parse", P.parse_kinds("all") == P.parse_kinds("") == P.parse_kinds(None) == list(K.KIND_NAMES) and P.parse_kinds("w-kind-a, p-approach-a") == ["p-approach-a", "w-kind-a"])

# ---- the red cases: inputs (MUST 5) ----------------------------------------------------------------------------------
for t in ("cq7k2", "cq7k2mm", "CQ7K2M", "cq7K2m", "mr1214", "cq7k2m\n", "cq7k2m-", "cq 7k2m", "cq7k2m;x", "", None, 5):
    refuses("bad tag %r" % (t,), "TAG_BAD", P.make_plan, t, SHA, "round")
for s in (SHA[:39], SHA + "0", SHA.upper(), SHA + "\n", "g" * 40, "x" * 40 + "SECRETVALUE", 7):
    e = refuses("bad sha %r" % (s if not isinstance(s, str) else s[:10]), "SHA_BAD", P.make_plan, TAG, s, "round")
    check("the sha refusal text holds no input value", e is not None and "SECRETVALUE" not in str(e))
for m in ("Round", "full", "", None, "round ", "canary\n"):
    refuses("bad mode %r" % (m,), "MODE_BAD", P.make_plan, TAG, SHA, m)
for ks in ("p-approach-a,evil", ["../x"], "p-approach-a;rm", "P-APPROACH-A", ["p-approach-a", 5], 5, "l-latency"):
    e = refuses("kind not in the fixed list %r" % (ks,), "KIND_UNKNOWN", P.make_plan, TAG, SHA, "round", ks)
refuses("a kind named twice", "KIND_DUPLICATE", P.make_plan, TAG, SHA, "round", "w-kind-a,w-kind-a")
e = refuses("the kind refusal never echoes the value", "KIND_UNKNOWN", P.make_plan, TAG, SHA, "round", "SECRETKIND")
check("the kind refusal text holds no input value", e is not None and "SECRETKIND" not in str(e))

# ---- the red cases: PF_SHA missing (#2763 failure class) -------------------------------------------------------------
for s in (None, ""):
    refuses("make_plan with sha %r" % (s,), "PF_SHA_MISSING", P.make_plan, TAG, s, "round")
good = P.make_plan(TAG, SHA, "round")["plan"]
check("control: the untouched plan validates", P.validate_plan(good))
refuses("a plan whose job has no PF_SHA", "PF_SHA_MISSING", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a")["inputs"].pop("PF_SHA")))
refuses("a plan whose job has an empty PF_SHA", "PF_SHA_MISSING", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a")["inputs"].update(PF_SHA="")))
refuses("a plan whose PF_SHA is short", "SHA_BAD", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a")["inputs"].update(PF_SHA="abc")))
refuses("a plan whose jobs carry two shas", "SHA_MIXED", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a")["inputs"].update(PF_SHA="b" * 40)))
refuses("render refuses a plan without PF_SHA", "PF_SHA_MISSING", R.render_jobs, mutated(good, lambda p: job(p, "p-approach-a")["inputs"].pop("PF_SHA")))

# ---- the red cases: the plan itself ----------------------------------------------------------------------------------
refuses("an unknown job", "JOB_UNKNOWN", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(name="l-latency")))
refuses("a job planned twice", "JOB_DUPLICATE", P.validate_plan, mutated(good, lambda p: p["jobs"].append(copy.deepcopy(job(p, "w-kind-a")))))
refuses("a stem that is not the fixed stem", "STEM_BAD", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(box="cq7k2mw-b09")))
refuses("a stem of another grammar", "STEM_BAD", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(box="mr1214w-b01")))
refuses("a round tag that is not cq....", "TAG_BAD", P.validate_plan, mutated(good, lambda p: p.update(round="mr1214")))
refuses("no jobs", "PLAN_SHAPE", P.validate_plan, mutated(good, lambda p: p.update(jobs=[])))

# ---- the red cases: token life (MUST 22) -----------------------------------------------------------------------------
refuses("life over 24 h", "LIFE_OVER_CAP", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(token_ttl_s=K.TOKEN_CAP_S + 1)))
refuses("life over 24 h by a long arm (ARM_SECS 36000 x 3 + repeat runs + 9000 + margin)", "LIFE_OVER_CAP", P.validate_plan,
        mutated(good, lambda p: (job(p, "w-kind-a")["inputs"].update(ARM_SECS="36000"), job(p, "w-kind-a").update(token_ttl_s=3 * (36000 + 6540) + 9000 + K.MARGIN_S))))
refuses("life_for refuses a budget whose life is over 24 h", "LIFE_OVER_CAP", K.life_for, {"ARMS": "wp wc wc-api", "ARM_SECS": "36000"}, "round")
refuses("life one second below the budget", "LIFE_BELOW_BUDGET", P.validate_plan,
        mutated(good, lambda p: job(p, "w-kind-a").update(token_ttl_s=K.budget(job(p, "w-kind-a")["inputs"]) - 1)))
refuses("life more than the margin above the budget", "LIFE_ABOVE_MARGIN", P.validate_plan,
        mutated(good, lambda p: job(p, "w-kind-a").update(token_ttl_s=K.budget(job(p, "w-kind-a")["inputs"]) + K.MARGIN_S + 1)))
refuses("life with no reason", "LIFE_NO_REASON", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(token_life_reason="")))
check("control: life exactly at budget and at budget plus margin are both green",
      all(P.validate_plan(mutated(good, lambda p, d=d: job(p, "w-b-dosql").update(token_ttl_s=K.budget(job(p, "w-b-dosql")["inputs"]) + d))) for d in (0, K.MARGIN_S)))

# ---- the red cases: hosts (MUST 14, 17, 30) --------------------------------------------------------------------------
refuses("an azure job with no host", "AZURE_NO_HOST", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").pop("mysql_host")))
for h in ("pf-mysql-test.mysql.database.azure.com", "PF-MYSQL-TEST.mysql.database.azure.com", "pf-mysql-test", "x-pf-mysql-2.mysql.database.azure.com"):
    refuses("the live host %r is refused" % h, "HOST_DENIED", P.validate_plan, mutated(good, lambda p, h=h: job(p, "w-kind-a").update(mysql_host=h)))
refuses("a host outside the fixed five", "HOST_NOT_FIXED", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(mysql_host="mr1214w-mysql-9.mysql.database.azure.com")))
refuses("a host with a trailing dot", "HOST_NOT_FIXED", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(mysql_host="mr1214w-mysql-1.mysql.database.azure.com.")))
refuses("a fixed host of the other lane", "HOST_WRONG_LANE", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a").update(mysql_host="mr1214p-mysql-1.mysql.database.azure.com")))
refuses("a host on a job that does not use azure", "HOST_ON_NON_AZURE", P.validate_plan, mutated(good, lambda p: job(p, "w-b-dosql").update(mysql_host="mr1214w-mysql-1.mysql.database.azure.com")))
refuses("a host that is fixed for another job (two jobs on one host)", "HOST_WRONG_LANE", P.validate_plan, mutated(good, lambda p: job(p, "w-site-import").update(mysql_host="mr1214w-mysql-1.mysql.database.azure.com")))

# ---- the red cases: box caps (MUST 26) -------------------------------------------------------------------------------
refuses("planned plus retries over the lane cap", "CAP_EXCEEDED", K.check_caps, {"p": 4, "w": 5}, {"p": 2, "w": 2}, {"p": 5, "w": 8})
refuses("planned plus retries over the round cap", "CAP_EXCEEDED", K.check_caps, {"p": 4, "w": 5}, {"p": 2, "w": 2}, None, 12)
refuses("more than one re-run per box", "CAP_RETRIES", K.check_caps, {"p": 1}, {"p": 2})
refuses("a lane that is not p or w", "CAP_BAD_LANE", K.check_caps, {"l": 1})
refuses("a plan whose retries are raised", "CAP_RETRIES", P.validate_plan, mutated(good, lambda p: p["lanes"]["p"].update(retries=5)))
refuses("a plan whose lane has no retries", "CAP_BAD_LANE", P.validate_plan, mutated(good, lambda p: p["lanes"]["p"].pop("retries")))
check("control: the shipped caps hold the full round with retries", K.check_caps({"p": 4, "w": 5}) <= K.GLOBAL_BOX_CAP and 5 + K.RETRIES_PER_LANE <= K.LANE_BOX_CAP["w"])

# ---- build_kinds (fail closed) ---------------------------------------------------------------------------------------
res = P.make_plan(TAG, SHA, "round")
names = sorted({n for t in res["kinds"].values() for k in t.values() for n in k["cf"]["permission_names"]})
groups = [{"id": ("%032x" % (i + 1)) if n != K.BROWSER_RUN_WRITE else K.BROWSER_RUN_WRITE_ID, "name": n, "scopes": []} for i, n in enumerate(names)]
built = {ln: BK.build(t, K.TEST_ACCOUNT, {"result": groups})[0] for ln, t in res["kinds"].items()}
check("build_kinds maps every permission name to its group id", all(g["id"] for ln in built for k in built[ln].values() for g in k["cf"]["policies"][0]["permission_groups"]))
check("the built policy is scoped to the one test account", all(list(k["cf"]["policies"][0]["resources"]) == ["com.cloudflare.api.account.%s" % K.TEST_ACCOUNT] for ln in built for k in built[ln].values()))
check("permission_names are gone from the built kinds", all("permission_names" not in k["cf"] for ln in built for k in built[ln].values()))
check("the allow list holds the names, sorted", BK.build(res["kinds"]["p"], K.TEST_ACCOUNT, groups)[1]["names"] == sorted(set(n for k in res["kinds"]["p"].values() for n in k["cf"]["permission_names"])))
missing = [g for g in groups if g["name"] != "Hyperdrive Write"]
refuses("a permission name the listing lacks", "PERMISSION_NOT_ONCE", BK.build, res["kinds"]["p"], K.TEST_ACCOUNT, missing)
refuses("a permission name the listing holds twice", "PERMISSION_NOT_ONCE", BK.build, res["kinds"]["p"], K.TEST_ACCOUNT, groups + [dict(groups[0], id="f" * 32)])
refuses("an account that is not the test account", "ACCOUNT_NOT_TEST", BK.build, res["kinds"]["p"], "b" * 32, groups)
refuses("no groups and no fake ids", "GROUPS_MISSING", BK.build, res["kinds"]["p"], K.TEST_ACCOUNT, None)
refuses("an empty template", "TEMPLATE_BAD", BK.build, {}, K.TEST_ACCOUNT, groups)
fk = {ln: BK.build(t, K.TEST_ACCOUNT, fake_ids=True)[0] for ln, t in res["kinds"].items()}
check("fake ids are sha256(name)[:32]", fk["p"]["paid-dosql"]["cf"]["policies"][0]["permission_groups"][0]["id"] == hashlib.sha256(b"Workers Scripts Write").hexdigest()[:32])

for label, tmpl, code in (
        ("a kind key that is not in the fixed list", dict(res["kinds"]["p"], evil=copy.deepcopy(res["kinds"]["p"]["paid-dosql"])), "KIND_KEY_UNKNOWN"),
        ("a template with one more permission name (API Tokens Write)", mutated(res["kinds"]["p"], lambda t: t["paid-dosql"]["cf"]["permission_names"].append("API Tokens Write")), "PERMISSIONS_NOT_FIXED"),
        ("a template with one name fewer", mutated(res["kinds"]["p"], lambda t: t["paid-dosql"]["cf"]["permission_names"].pop()), "PERMISSIONS_NOT_FIXED")):
    refuses(label, code, BK.build, tmpl, K.TEST_ACCOUNT, groups)
    refuses(label + " (fake ids too)", code, BK.build, tmpl, K.TEST_ACCOUNT, None, True)
for gid in (None, "xyz", "A" * 32, "a" * 31, "a" * 33, 12, "a" * 31 + "\n"):
    refuses("a group id that is not 32 lowercase hex %r" % (gid,), "GROUP_ID_BAD", BK.build, res["kinds"]["p"], K.TEST_ACCOUNT,
            [dict(g, id=gid) if g["name"] == "Workers Scripts Write" else g for g in groups])
check("the allow list is made from the code, not from the template", BK.build(res["kinds"]["p"], K.TEST_ACCOUNT, groups)[1]["names"] == sorted({n for k in res["kinds"]["p"] for n in K.PERMISSIONS[k]}))

# ---- bad ARM_SECS and ARMS are fixed refusals, never a raw ValueError that holds the value (MUST 25e) ----
for v in ("abc", "1e3", "-5", "99999999", "1799", "36001", "", " 1800", "1800\n", 1800, None):
    e = refuses("ARM_SECS %r" % (v,), "ARM_SECS_BAD", K.budget, {"ARMS": "wp", "ARM_SECS": v})
    check("the ARM_SECS refusal holds no input value", e is not None and "abc" not in str(e) and "99999999" not in str(e))
refuses("ARMS that is not a string", "ARMS_BAD", K.budget, {"ARMS": 5})
refuses("a plan whose ARM_SECS is not a number", "ARM_SECS_BAD", P.validate_plan, mutated(good, lambda p: job(p, "w-kind-a")["inputs"].update(ARM_SECS="abc")))
check("check_kinds reports a bad ARM_SECS as a problem, not an exception", "ARM_SECS_BAD" in [c for c, _, _ in CK.check(mutated(res["plan"], lambda p: job(p, "w-kind-a")["inputs"].update(ARM_SECS="abc")), res["assign"], built)])
check("safe() takes a name and nothing with a trailing newline", K.safe("w-kind-a") == "w-kind-a" and K.safe("w-kind-a\n") == "?" and K.safe("a b") == "?" and K.safe(None) == "?")

# ---- check_kinds -----------------------------------------------------------------------------------------------------
plan, assign = res["plan"], res["assign"]
check("control: check_kinds is clean on the real ids", CK.check(plan, assign, built) == [])
check("control: check_kinds is clean on the fake ids", CK.check(plan, assign, fk, K.fake_id(K.BROWSER_RUN_WRITE)) == [])


# ---- b-dosql is WordPress only (#2990; Conrad 2026-12-18; write loss #1572, #1022) ----------------------------------------------------------------------
# A b-dosql conf kind (p-paid-dosql, w-b-dosql) plans the wp arm and no WooCommerce arm. box-job.sh still ACCEPTS ARMS="wc wc-api" on b-dosql and paid-dosql:
# a dispatched box-job run of that form is how the #1572 fix is proven, so the planner stops asking for it and the box job keeps the capability.
for _mode in ("canary", "round"):
    _jobs = P.make_plan(TAG, SHA, _mode)["plan"]["jobs"]
    for _n in ("p-paid-dosql", "w-b-dosql"):
        _a = job({"jobs": _jobs}, _n)["inputs"]["ARMS"].split()
        check("%s plans only the wp suite arm (and the latency arm) in %s mode (no wc, no wc-api on b-dosql, #1572)" % (_n, _mode), _a == ["wp", "latency"] and not {"wc", "wc-api"} & set(_a))
        check("%s token life is one suite arm budget plus the latency bound plus margin in %s mode" % (_n, _mode),
              job({"jobs": _jobs}, _n)["token_ttl_s"] == K.ARM_SECS[_mode] + 6540 + K.ARM_BOUND_S["latency"] + K.INSTALL_S + K.MARGIN_S)
check("a b-dosql kind in the fixed table (conf row) carries no wc arm",
      all(not {"wc", "wc-api"} & set(k.arms.split()) for k in K.FIXED if k.row == "conf" and k.site_kind in ("b-dosql", "paid-dosql")))
check("control: the non-dosql conf kinds still plan wc and wc-api", all({"wc", "wc-api"} <= set(K.BY_NAME[n].arms.split()) for n in ("p-approach-a", "w-kind-a")))
check("box-job.sh still accepts wc and wc-api (the #1572 proof run is a dispatched box-job with ARMS=\"wc wc-api\" on b-dosql)",
      "wp|wc|wc-api|serial|cache|import|upgrade|latency) ;;" in open(os.path.join(HERE, "..", "box-job.sh")).read())


def codes(problems):
    return sorted({c for c, _, _ in problems})


def kmut(fn):
    k = copy.deepcopy(built)
    fn(k)
    return CK.check(plan, assign, k)


check("kind life_s not equal to the job token_ttl_s", "LIFE_KIND_NE_JOB" in codes(kmut(lambda k: k["w"]["b-dosql"]["cf"].update(life_s=k["w"]["b-dosql"]["cf"]["life_s"] + 60))))
check("kind life_s over 24 h", "LIFE_OVER_CAP" in codes(kmut(lambda k: k["w"]["b-dosql"]["cf"].update(life_s=K.TOKEN_CAP_S + 1))))
check("kind life_s below the budget", "LIFE_BELOW_BUDGET" in codes(kmut(lambda k: k["w"]["b-dosql"]["cf"].update(life_s=100))))
check("kind with no life_reason", "LIFE_NO_REASON" in codes(kmut(lambda k: k["w"]["b-dosql"]["cf"].update(life_reason=""))))
check("a suite job whose kind lost Browser Run Write", "NO_BROWSER_RUN_WRITE" in codes(kmut(lambda k: k["w"]["b-dosql"]["cf"]["policies"][0].update(
    permission_groups=[g for g in k["w"]["b-dosql"]["cf"]["policies"][0]["permission_groups"] if g["id"] != K.BROWSER_RUN_WRITE_ID]))))
check("an azure kind and a job with no mysql_host", "AZURE_NO_HOST" in codes(CK.check(mutated(plan, lambda p: job(p, "w-kind-a").pop("mysql_host")), assign, built)))
check("a host on a job whose kind is not azure", "HOST_ON_NON_AZURE" in codes(CK.check(mutated(plan, lambda p: job(p, "w-b-dosql").update(mysql_host="mr1214w-mysql-1.mysql.database.azure.com")), assign, built)))
check("a job assigned a kind of the other lane", "KIND_NOT_IN_LANE" in codes(CK.check(plan, dict(assign, **{"w-b-dosql": "paid-dosql"}), built)))
check("a kind no job uses", "KIND_UNUSED" in codes(kmut(lambda k: k["w"].update({"spare": copy.deepcopy(k["w"]["b-dosql"])}))))
check("a kind name outside the broker grammar", "KIND_NAME_GRAMMAR" in codes(kmut(lambda k: k["w"].update({"Bad_Name": copy.deepcopy(k["w"]["b-dosql"])}))))
check("a kind with no permission groups", "NO_PERMISSION_GROUPS" in codes(kmut(lambda k: k["w"]["b-dosql"]["cf"]["policies"][0].update(permission_groups=[]))))
check("an azure kind in a lane with no azure job", "AZURE_KIND_NO_JOB" in codes(CK.check(mutated(plan, lambda p: p["jobs"].__setitem__(slice(None), [j for j in p["jobs"] if "mysql_host" not in j or j["lane"] != "p"])),
                                                                                        {n: k for n, k in assign.items()}, built)))

# ---- render ----------------------------------------------------------------------------------------------------------
for mode in K.MODES:
    rp = P.make_plan(TAG, SHA, mode)["plan"]
    rendered = R.render_jobs(rp)
    check("%s: every plan job renders" % mode, set(rendered) == set(K.KIND_NAMES))
    check("%s: each text holds the PF_SHA header line and its SITE_TAG" % mode, all(("PF_SHA='%s'" % SHA) in t.splitlines() and ("SITE_TAG='%s'" % job(rp, n)["inputs"]["SITE_TAG"]) in t.splitlines() for n, (t, h) in rendered.items()))
    check("%s: each hash is the sha256 of its text" % mode, all(h == hashlib.sha256(t.encode()).hexdigest() and re.fullmatch(r"[0-9a-f]{64}", h) for t, h in rendered.values()))
    check("%s: the render is deterministic" % mode, {n: v[1] for n, v in R.render_jobs(rp).items()} == {n: v[1] for n, v in rendered.items()})
    bad_syntax = []
    with tempfile.TemporaryDirectory() as d:
        for n, (t, h) in rendered.items():
            f = os.path.join(d, n + ".sh")
            open(f, "w").write(t)
            if subprocess.run(["bash", "-n", f], capture_output=True).returncode:
                bad_syntax.append(n)
    check("%s: every text passes bash -n" % mode, not bad_syntax)
hashes = {n: v[1] for n, v in rendered.items()}
check("control: a receipt equal to the hashes is clean", R.check_receipt(rendered, hashes) == [])
check("a receipt hash that differs", codes(R.check_receipt(rendered, dict(hashes, **{"w-kind-a": "0" * 64}))) == ["RECEIPT_MISMATCH"])
check("a receipt that lacks a job", codes(R.check_receipt(rendered, {k: v for k, v in hashes.items() if k != "w-kind-a"})) == ["RECEIPT_MISMATCH"])
check("a receipt with a job the plan lacks", codes(R.check_receipt(rendered, dict(hashes, extra="1" * 64))) == ["RECEIPT_EXTRA"])
check("the canary and the round render different texts (ARM_SECS differs)", R.render_jobs(P.make_plan(TAG, SHA, "canary")["plan"])["w-b-dosql"][1] != R.render_jobs(P.make_plan(TAG, SHA, "round")["plan"])["w-b-dosql"][1])

# a render child that drops the PF_SHA line, and one that fails: both refused with a fixed code
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "preflight.py"), "w").write("def build_text(job, plan_dir):\n    return '#!/bin/bash\\nSITE_TAG=x\\n'\n")
    refuses("a rendered text without the PF_SHA line", "RENDER_NO_PF_SHA", R.render_jobs, good, d)
    open(os.path.join(d, "preflight.py"), "w").write("def build_text(job, plan_dir):\n    raise SystemExit(7)\n")
    e = refuses("a render child that fails", "RENDER_FAILED", R.render_jobs, good, d)
    open(os.path.join(d, "preflight.py"), "w").write("def build_text(job, plan_dir):\n    return ''\n")
    refuses("a job that renders no text", "RENDER_EMPTY", R.render_jobs, good, d)

# ---- spares and the rebuild compare (COLLECT contract; ernst #2766 note 3) ---------------------------------------------
import record as REC  # noqa: E402
rp = P.make_plan(TAG, SHA, "canary", None)
names = rp["meta"]["kinds"]
sp = P.spare_stems(TAG, names)
want_n = sum(min(max(0, K.LANE_BOX_CAP[ln] - len([n for n in names if K.BY_NAME[n].lane == ln])), len([n for n in names if K.BY_NAME[n].lane == ln])) for ln in K.LANES)
check("at most one spare per kind as the lane cap leaves room, same kind, number 10 + n", len(sp) == want_n and all(int(st[-2:]) >= 11 for st, _k in sp) and {k for _s, k in sp} <= set(names))
check("every stem of the plan and its spares fits the stem grammar and is unique", all(re.fullmatch(K.STEM_RE.pattern if hasattr(K, "STEM_RE") else r"^cq[a-z0-9]{4}[pw]-b[0-9]{2}$", st) for st, _k in P.all_stems(TAG, names)) and len({st for st, _k in P.all_stems(TAG, names)}) == len(P.all_stems(TAG, names)))
check("no lane goes over its cap with its spares", all(sum(1 for st, _k in P.all_stems(TAG, names) if st.startswith(TAG + ln)) <= K.LANE_BOX_CAP[ln] for ln in K.LANES))
stems = [{"stem": st, "kind": k, "state": "planned"} for st, k in P.all_stems(TAG, names)]
rec = {"sha": SHA, "mode": "canary", "kinds": names, "stems": stems}
check("a record whose stems are the rebuilt plan matches", P.plan_matches_record(rec)["meta"]["kinds"] == names)
for label, mut in (("a stem dropped", lambda r: r["stems"].pop()), ("a stem swapped to another kind", lambda r: r["stems"][0].update(kind=r["stems"][1]["kind"])),
                   ("a stem renamed", lambda r: r["stems"][0].update(stem=TAG + "p-b99")), ("another sha with the same stems", lambda r: r.update(sha="b" * 40) or r.update(mode="soak")),
                   ("no stems", lambda r: r.update(stems=[]))):
    r2 = copy.deepcopy(rec)
    mut(r2)
    try:
        P.plan_matches_record(r2)
        check(label + " is refused", False)
    except Refused as e:
        check(label + " is refused", e.code in ("PLAN_RECORD_MISMATCH", "MODE_BAD", "KIND_UNKNOWN"))

# ---- the command line (inputs through the environment, refusals as codes) --------------------------------------------
with tempfile.TemporaryDirectory() as d:
    rc = P.main(["--out", d], {"PLAN_TAG": TAG, "PLAN_SHA": SHA, "PLAN_MODE": "canary", "PLAN_KINDS": "w-b-dosql"})
    wrote = sorted(os.listdir(d))
    check("main writes plan, assign and the kinds template of the one lane", rc == 0 and wrote == ["assign.json", "kinds-w.template.json", "plan.json"])
    check("the written plan validates", P.validate_plan(json.load(open(os.path.join(d, "plan.json")))))
    check("main refuses a bad tag with rc 1 and writes nothing", P.main(["--out", os.path.join(d, "x")], {"PLAN_TAG": "bad", "PLAN_SHA": SHA, "PLAN_MODE": "round"}) == 1 and not os.path.exists(os.path.join(d, "x")))
    check("main refuses a missing PF_SHA with rc 1", P.main(["--out", os.path.join(d, "y")], {"PLAN_TAG": TAG, "PLAN_MODE": "round"}) == 1)

# #3376: the box knows a canary by the MODE input, never by ARM_SECS (the canary cap moved from 1800 to 9000 in #3320). Every planned job carries MODE = its plan mode, the box reads
# MODE and no ARM_SECS literal, and a moved canary cap leaves MODE canary (a box gate keyed on the cap would fail open the day the cap moves).
_src = open(os.path.join(HERE, "..", "box-job.sh")).read()
for _m in K.MODES:
    _p = P.make_plan(TAG, SHA, _m, list(K.KIND_NAMES))
    check("every %s job has MODE=%s" % (_m, _m), all(j["inputs"].get("MODE") == _m for j in _p["plan"]["jobs"]))
_cap = K.ARM_SECS["canary"]
try:
    K.ARM_SECS["canary"] = K.ARM_SECS["round"]   # the canary cap moved to the round value: the mode must not follow it
    _p = P.make_plan(TAG, SHA, "canary", list(K.KIND_NAMES))
    check("a canary whose cap equals the round cap is still MODE=canary", all(j["inputs"].get("MODE") == "canary" for j in _p["plan"]["jobs"]))
finally:
    K.ARM_SECS["canary"] = _cap
check("box-job.sh canary_mode reads MODE, not ARM_SECS", re.search(r'^canary_mode\(\) \{ \[ "\$MODE" = canary \]; \}$', _src, re.M) is not None and "CANARY_ARM_SECS" not in _src)
check("box-job.sh refuses a MODE that is not canary or round", "case $MODE in canary|round) ;; *)" in _src)
# The drift guard: the values the box accepts are exactly kinds.MODES, the box default is one of them, the key the box reads is a planner key, and the gate reads that key.
_acc = re.findall(r"^  case \$MODE in ([a-z|]+)\) ;; \*\)", _src, re.M)
check("box-job.sh tier_preflight accepts exactly kinds.MODES (one case line)", len(_acc) == 1 and set(_acc[0].split("|")) == set(K.MODES))
_dflt = re.findall(r"^MODE=\$\{MODE:-([a-z]+)\}", _src, re.M)
check("box-job.sh reads MODE once, and its default is a mode", len(_dflt) == 1 and _dflt[0] in K.MODES and "MODE" in K.INPUT_KEYS)
check("canary_gate starts with canary_mode, so a round never fails fast", re.search(r"^canary_gate\(\) \{[^\n]*\n  local d\n  canary_mode \|\| return 0$", _src, re.M) is not None)
_good = P.make_plan(TAG, SHA, "canary")["plan"]
refuses("a job without MODE", "MODE_BAD", P.validate_plan, mutated(_good, lambda p: p["jobs"][0]["inputs"].pop("MODE")))
refuses("a job whose MODE is not canary or round", "MODE_BAD", P.validate_plan, mutated(_good, lambda p: p["jobs"][0]["inputs"].update(MODE="soak")))
refuses("a plan whose jobs carry two modes", "MODE_MIXED", P.validate_plan, mutated(_good, lambda p: p["jobs"][-1]["inputs"].update(MODE="round")))
for _m in K.MODES:
    _rp = P.make_plan(TAG, SHA, _m)["plan"]
    check("%s: every rendered text holds MODE='%s'" % (_m, _m), all(("MODE='%s'" % _m) in t.splitlines() for t, _h in R.render_jobs(_rp).values()))
with tempfile.TemporaryDirectory() as d:
    open(os.path.join(d, "preflight.py"), "w").write("import json\ndef build_text(job, plan_dir):\n    return '#!/bin/bash\\nPF_SHA=\\'%s\\'\\n' % job['inputs']['PF_SHA']\n")
    refuses("a rendered text without the MODE line", "RENDER_NO_MODE", R.render_jobs, _good, d)

print("plan_test: %d failure(s)" % len(FAILS))
sys.exit(1 if FAILS else 0)
