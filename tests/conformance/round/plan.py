#!/usr/bin/env python3
"""The round planner (#2761 item 1, epic #2758 item 4). Offline, no secret, no network.

  make_plan(tag, sha, mode, kinds=None)  ->  {"plan": plan.json, "assign": {job: kindkey}, "kinds": {lane: kinds.template}, "meta": {...}}
  validate_plan(plan)                    re-checks any plan dict (a plan read back from a file, a record or a runner step) and raises Refused

Meets ernst TM-CA1216 MUST 5 (every input is matched in code: tag by regex, sha by regex, mode by a closed set, each kind against the fixed 9),
MUST 22 (token life is the arm budget plus a margin, 24 h at most), MUST 26 (box caps in code) and the MUST 3 inputs (PF_SHA is always set, and a plan
without it is refused: failure class "PF_SHA missing" of #2763). The workflow passes the inputs through env: only; main() reads them from the environment:

  PLAN_TAG PLAN_SHA PLAN_MODE [PLAN_KINDS]  python3 -I plan.py --out DIR      writes plan.json, assign.json, kinds-p.template.json, kinds-w.template.json

Stdlib only; runs under `python3 -I`.
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kinds as K  # noqa: E402
from kinds import Refused  # noqa: E402
import sha as S  # noqa: E402


# ---- the inputs, matched in code (MUST 5) ----------------------------------------------------------------------------
def parse_tag(tag):
    if not isinstance(tag, str) or K.TAG_RE.fullmatch(tag) is None:
        raise Refused("TAG_BAD", "the round tag is not cq plus 4 lowercase letters or digits")
    return tag


def parse_mode(mode):
    if mode not in K.MODES:
        raise Refused("MODE_BAD", "the mode is not canary or round")
    return mode


def parse_sha(sha):
    """An absent PF_SHA is its own failure class; a present one must be 40 lowercase hex."""
    if sha is None or sha == "":
        raise Refused("PF_SHA_MISSING", "PF_SHA missing")
    if not S.is_sha(sha):
        raise Refused("SHA_BAD", "the sha is not 40 lowercase hex")
    return sha


def parse_kinds(kinds):
    """None, "", "all" or an empty list mean all 9. Else a comma or space separated string, or a list: each name must be one of the fixed 9, no repeat.
    The result is in the FIXED order, so a subset plans the same stems and hosts as the full round."""
    if kinds is None or kinds == "" or kinds == "all" or kinds == []:
        return list(K.KIND_NAMES)
    if isinstance(kinds, str):
        kinds = [x for x in re.split(r"[,\s]+", kinds) if x]
    if not isinstance(kinds, (list, tuple)) or not kinds:
        raise Refused("KIND_UNKNOWN", "the kinds input is not a list of kind names")
    seen = set()
    for x in kinds:
        if not isinstance(x, str) or x not in K.BY_NAME:
            raise Refused("KIND_UNKNOWN", "a kind is not one of the 9 fixed kinds")
        if x in seen:
            raise Refused("KIND_DUPLICATE", "a kind is named twice", x)
        seen.add(x)
    return [n for n in K.KIND_NAMES if n in seen]


# ---- the jobs --------------------------------------------------------------------------------------------------------
def stem_of(tag, lane, n):
    return "%s%s-b%02d" % (tag, lane, n)


def _job(k, tag, sha, mode):
    t = tag + k.lane
    b = "%sb%02d" % (t, k.n)
    i = {"SITE_KIND": k.site_kind, "SITE_TAG": t, "SITE_WP": b + "a", "SITE_WC": b + "b", "SITE_WCAPI": b + "c", "SITE_STORE": b + "d", "ARMS": k.arms}
    # NOT inputs: STATE_BUCKET_NAME, NAMESPACE, SITEMAP_TITLE, OUTBOUND_NAME. The broker names the stack (parallel.box_env, ernst TM-MR1214 MUST 4) and the box job refuses a job input that
    # differs from it (exit 19, found by the real preflight on 2026-12-16: the first planner wrote its own names and every job died at the tier preflight).
    if k.row == "conf":
        i["ARM_SECS"] = str(K.ARM_SECS[mode])
    if k.server:
        i["MYSQL_PROVIDER"] = "azure"
    i.update(dict(k.extra))
    i["PF_SHA"] = sha
    i["MODE"] = mode   # #3376: the box knows a canary by this key alone (its first defect ends the job), never by the ARM_SECS value
    life, reason = K.life_for(i, mode)
    j = {"name": k.name, "lane": k.lane, "box": stem_of(tag, k.lane, k.n), "token_ttl_s": life, "token_life_reason": reason, "inputs": i}
    if k.server:
        j["mysql_host"] = k.server + K.AZURE_DOMAIN
    return j


def _template(k, job):
    cf = {"permission_names": list(K.PERMISSIONS[k.kindkey]), "life_s": job["token_ttl_s"], "life_reason": job["token_life_reason"]}
    return {"cf": cf, "public": {}, "azure": k.server is not None, "doc": k.doc, "exclusive": False}


def make_plan(tag, sha, mode, kinds=None, other_users_hyperdrive=K.OTHER_USERS_HYPERDRIVE):
    """Plans the round. Raises Refused on any bad input; the plan it returns has passed validate_plan."""
    sha = parse_sha(sha)
    tag, mode, names = parse_tag(tag), parse_mode(mode), parse_kinds(kinds)
    jobs, templates, assign = [], {ln: {} for ln in K.LANES}, {}
    for n in names:
        k = K.BY_NAME[n]
        j = _job(k, tag, sha, mode)
        jobs.append(j)
        templates[k.lane][k.kindkey] = _template(k, j)
        assign[k.name] = k.kindkey
    lanes = {}
    for ln in K.LANES:
        mine = [j for j in jobs if j["lane"] == ln]
        if mine:
            lanes[ln] = {"token_ttl_s": max(j["token_ttl_s"] for j in mine), "retries": min(K.RETRIES_PER_LANE, len(mine) * K.RERUNS_PER_BOX)}
    plan = {"round": tag, "lanes": lanes, "broker": {"other_users_hyperdrive": other_users_hyperdrive},
            "lead_files": {"lanes_json": "lanes.json", "kinds": {ln: "lane-%s/kinds.json" % ln for ln in lanes}},
            "fixtures": {"objects": list(K.FIXTURE_OBJECTS)}, "forbidden_names": [], "jobs": jobs, "shared_hosts": []}
    validate_plan(plan)
    return {"plan": plan, "assign": assign, "kinds": {ln: t for ln, t in templates.items() if t},
            "meta": {"tag": tag, "sha": sha, "mode": mode, "kinds": names}}


# ---- the check any plan dict must pass -------------------------------------------------------------------------------
def validate_plan(plan):
    """Raises Refused with the FIRST problem. Fixed codes: PLAN_SHAPE, TAG_BAD, JOB_UNKNOWN, JOB_DUPLICATE, STEM_BAD, PF_SHA_MISSING, SHA_BAD, SHA_MIXED, MODE_BAD, MODE_MIXED,
    AZURE_NO_HOST, HOST_ON_NON_AZURE, HOST_DENIED, HOST_NOT_FIXED, HOST_WRONG_LANE, INPUT_UNKNOWN, ARMS_BAD, LIFE_*, CAP_*."""
    if not isinstance(plan, dict) or not isinstance(plan.get("jobs"), list) or not plan["jobs"] or not isinstance(plan.get("lanes"), dict):
        raise Refused("PLAN_SHAPE", "the plan has no jobs or no lanes")
    tag = parse_tag(plan.get("round"))
    seen, shas, modes, count = set(), set(), set(), {}
    for j in plan["jobs"]:
        if not isinstance(j, dict) or not isinstance(j.get("inputs"), dict):
            raise Refused("PLAN_SHAPE", "a job is not an object with inputs")
        name = j.get("name")
        k = K.BY_NAME.get(name) if isinstance(name, str) else None
        if k is None:
            raise Refused("JOB_UNKNOWN", "a job is not one of the 9 fixed kinds")
        if name in seen:
            raise Refused("JOB_DUPLICATE", "a job is planned twice", name)
        seen.add(name)
        if j.get("lane") != k.lane or j.get("box") != stem_of(tag, k.lane, k.n) or K.STEM_RE.fullmatch(j.get("box") or "") is None:
            raise Refused("STEM_BAD", "the box stem is not the fixed stem of this job", name)
        i = j["inputs"]
        if set(i) - K.INPUT_KEYS:   # MUST 1, 6: no dispatcher value, B, SITES, LEVELS, SECONDS or LOAD_MODE reaches a box job
            raise Refused("INPUT_UNKNOWN", "a job input is not one the planner writes", name)
        if K.LATENCY_ARM in str(i.get("ARMS", "")).split() and K.LATENCY_ARM not in k.arms.split():   # MUST 9: the arm is on the four jobs kinds.FIXED names, never the upgrade or import jobs
            raise Refused("ARMS_BAD", "the latency arm is on a job that kinds.FIXED does not give it", name)
        if "PF_SHA" not in i or i["PF_SHA"] in (None, ""):
            raise Refused("PF_SHA_MISSING", "PF_SHA missing", name)
        if not S.is_sha(i["PF_SHA"]):
            raise Refused("SHA_BAD", "PF_SHA is not 40 lowercase hex", name)
        shas.add(i["PF_SHA"])
        if i.get("MODE") not in K.MODES:   # #3376: the box knows a canary by MODE alone; a job without it would run as a round (box-job.sh default) and never fail fast
            raise Refused("MODE_BAD", "MODE is not canary or round", name)
        modes.add(i["MODE"])
        # the host (MUST 14, 17, 30): azure jobs name exactly one host of the fixed set; the deny of pf-mysql* wins first
        az = i.get("MYSQL_PROVIDER") == "azure"
        has = "mysql_host" in j
        host = j.get("mysql_host")
        if az and not has:
            raise Refused("AZURE_NO_HOST", "an azure job names no mysql_host", name)
        if has and not az:
            raise Refused("HOST_ON_NON_AZURE", "a job that does not use azure names a mysql_host", name)
        if has:
            if K.host_denied(host):
                raise Refused("HOST_DENIED", "the database host is denied (pf-mysql*)", name)
            if not K.host_ok(host):
                raise Refused("HOST_NOT_FIXED", "the database host is not one of the five fixed sprint hosts", name)
            if host != (k.server or "") + K.AZURE_DOMAIN:   # the host is fixed per job, so no two jobs can share one
                raise Refused("HOST_WRONG_LANE", "the database host is not the host fixed for this job", name)
        # token life (MUST 22)
        bad = K.life_problems(j.get("token_ttl_s"), K.budget(i), j.get("token_life_reason"))
        if bad:
            raise Refused(bad[0][0], bad[0][1], name)
        count[k.lane] = count.get(k.lane, 0) + 1
    if len(shas) != 1:
        raise Refused("SHA_MIXED", "the jobs do not all carry one PF_SHA")
    if len(modes) != 1:
        raise Refused("MODE_MIXED", "the jobs do not all carry one MODE")
    # caps (MUST 26): the plan's own retries are read back and held to the code constants
    retries = {}
    for ln, n in count.items():
        r = plan["lanes"].get(ln, {}).get("retries") if isinstance(plan["lanes"].get(ln), dict) else None
        if not isinstance(r, int) or isinstance(r, bool):
            raise Refused("CAP_BAD_LANE", "a lane has no whole-number retries")
        retries[ln] = r
    K.check_caps(count, retries)
    return True


def spare_stems(tag, names):
    """The stems COLLECT may use for its one automatic re-run of a kind (COLLECT contract, rollins #2762): same kind, number 10 + n, written into the record up front (the stem set is fixed
    after the write-ahead). Per lane, as many spares as the lane cap leaves after its planned boxes, never more than one per kind, in the fixed kind order. Returns [(stem, kind name)]."""
    out = []
    for ln in K.LANES:
        mine = [K.BY_NAME[n] for n in names if K.BY_NAME[n].lane == ln]
        room = max(0, K.LANE_BOX_CAP[ln] - len(mine))
        for k in mine[:min(room, len(mine))]:
            out.append((stem_of(tag, ln, 10 + k.n), k.name))
    return out


def all_stems(tag, names):
    """The primaries (job order) then the spares: the whole stem list of a record."""
    return [(stem_of(tag, K.BY_NAME[n].lane, K.BY_NAME[n].n), n) for n in names] + spare_stems(tag, names)


def plan_stems_bytes(stems):
    return json.dumps(stems, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def plan_matches_record(rec):
    """Owed by ernst #2766 note 3: a plan (or its stems) read back from R2 counts only after it is REBUILT from the inputs and compared. The record is verified by its MAC first (record.open_signed);
    this rebuilds the plan from the record's own sha, mode, kinds and the tag its stems carry, and requires the same stems in the same order with the same kinds. Raises Refused PLAN_RECORD_MISMATCH."""
    try:
        tag = rec["stems"][0]["stem"][:6]
        r = make_plan(tag, rec["sha"], rec["mode"], list(rec["kinds"]))
    except (KeyError, IndexError, TypeError):
        raise Refused("PLAN_RECORD_MISMATCH", "the record does not rebuild into a plan")
    want = all_stems(tag, r["meta"]["kinds"])
    got = [(e["stem"], e["kind"]) for e in rec["stems"]]
    if plan_stems_bytes(want) != plan_stems_bytes(got):
        raise Refused("PLAN_RECORD_MISMATCH", "the stems of the record are not the stems of the plan rebuilt from its inputs")
    return r


def write_files(result, out):
    os.makedirs(out, exist_ok=True)
    def w(p, o):
        with open(os.path.join(out, p), "w") as f:
            f.write(json.dumps(o, indent=2, sort_keys=True) + "\n")
    w("plan.json", result["plan"])
    w("assign.json", result["assign"])
    for ln, t in result["kinds"].items():
        w("kinds-%s.template.json" % ln, t)


def main(argv, env):
    out = argv[argv.index("--out") + 1] if "--out" in argv and argv.index("--out") + 1 < len(argv) else None
    if not out:
        print("REFUSED USAGE: --out DIR is required")
        return 2
    try:
        r = make_plan(env.get("PLAN_TAG"), env.get("PLAN_SHA"), env.get("PLAN_MODE"), env.get("PLAN_KINDS") or None)
        write_files(r, out)
    except Refused as e:
        print("REFUSED %s" % e)   # a fixed code and fixed text; never an input value
        return 1
    print("planned %d jobs, mode %s" % (len(r["plan"]["jobs"]), r["meta"]["mode"]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], os.environ))
