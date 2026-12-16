#!/usr/bin/env python3
"""Ernst's token-life condition, offline. Port of the lead kit check-kinds.py (every rule kept, the 24 h cap of MUST 22 added).

  check(plan, assign, kinds_by_lane, browser_run_id=BROWSER_RUN_WRITE_ID) -> list of (code, job or kind, text); empty means clean
  python3 -I check_kinds.py PLAN.json ASSIGN.json KINDS_P.json KINDS_W.json     (kinds.json as build_kinds writes it)

Per job: the assigned kind exists in the job's lane; life_s equals the job token_ttl_s; a life_reason; budget <= life_s <= budget + 3600 and life_s <= 24 h;
a job with a suite arm has Browser Run Write; an azure kind has a job that names a mysql_host and a non-azure kind has none. Per kind: the name fits the
broker grammar, some job uses it, it holds permission groups. An azure kind in a lane with no azure job is a problem.
Kit use of browser_run_id: kinds built with fake ids carry fake_id("Browser Run Write"); a test passes that id.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kinds as K  # noqa: E402


def check(plan, assign, kinds_by_lane, browser_run_id=K.BROWSER_RUN_WRITE_ID):
    bad = []
    used = {ln: set() for ln in K.LANES}
    azjob = {ln: False for ln in K.LANES}
    for j in plan.get("jobs", []):
        n, ln = j.get("name"), j.get("lane")
        if ln not in K.LANES:
            bad.append(("LANE_BAD", n, "the job lane is not p or w"))
            continue
        kn = assign.get(n)
        k = (kinds_by_lane.get(ln) or {}).get(kn)
        if k is None:
            bad.append(("KIND_NOT_IN_LANE", n, "the assigned kind is not in the lane kinds"))
            continue
        used[ln].add(kn)
        i = j.get("inputs", {})
        try:
            b = K.budget(i)
        except K.Refused as e:
            bad.append((e.code, n, e.text))
            continue
        cf = k.get("cf", {})
        ttl = j.get("token_ttl_s", (plan.get("lanes", {}).get(ln) or {}).get("token_ttl_s"))
        if cf.get("life_s") != ttl:
            bad.append(("LIFE_KIND_NE_JOB", n, "kind life_s is not the job token_ttl_s"))
        for code, text in K.life_problems(cf.get("life_s"), b, cf.get("life_reason")):
            bad.append((code, n, text))
        gids = {g.get("id") for pol in cf.get("policies", []) for g in pol.get("permission_groups", [])}
        if K.has_suite_arm(i) and browser_run_id not in gids:
            bad.append(("NO_BROWSER_RUN_WRITE", n, "a suite arm needs Browser Run Write (box-job.sh drives Browser Run with the box token)"))
        if k.get("azure") is True:
            azjob[ln] = True
            if not j.get("mysql_host"):
                bad.append(("AZURE_NO_HOST", n, "an azure kind and the job names no mysql_host"))
        elif j.get("mysql_host"):
            bad.append(("HOST_ON_NON_AZURE", n, "mysql_host on a job whose kind is not azure"))
    for ln in K.LANES:
        for kn, k in (kinds_by_lane.get(ln) or {}).items():
            if not K.KINDKEY_RE.fullmatch(kn):
                bad.append(("KIND_NAME_GRAMMAR", "?", "a kind name breaks the broker grammar"))
            if kn not in used[ln]:
                bad.append(("KIND_UNUSED", kn, "no job uses this kind"))
            if k.get("azure") is True and not azjob[ln]:
                bad.append(("AZURE_KIND_NO_JOB", kn, "an azure kind and the lane has no azure job"))
            pols = k.get("cf", {}).get("policies", [])
            if len(pols) < 1 or not pols[0].get("permission_groups"):
                bad.append(("NO_PERMISSION_GROUPS", kn, "the kind has no permission groups"))
    return bad


def main(argv):
    if len(argv) != 4:
        print(__doc__)
        return 2
    try:
        plan, assign, kp, kw = (json.load(open(p)) for p in argv)
    except (OSError, ValueError):
        print("REFUSED FILE_BAD: a file is unreadable or not JSON")
        return 1
    bad = check(plan, assign, {"p": kp, "w": kw})
    for code, subject, text in bad:
        print("FAIL %s [%s] %s" % (code, K.safe(subject), text))
    print("check-kinds: %d problem(s)" % len(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
