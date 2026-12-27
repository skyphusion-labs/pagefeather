#!/usr/bin/env python3
"""Tests of the latency arm in the round code (#2996, epic #2998; ernst TM-LT1218). Every MUST of the lane has a test named for it (`MUST n:`).
Run: python3 -I tests/conformance/round/latency_test.py"""
import base64
import contextlib
import copy
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402
import collect as CO  # noqa: E402
import cstate as CS  # noqa: E402
import repeat_read as RR  # noqa: E402
import failures as FL  # noqa: E402
import fakes as FK  # noqa: E402
import kinds as K  # noqa: E402
import latency as L  # noqa: E402
import plan as P  # noqa: E402
import results as R  # noqa: E402
import rfakes as F  # noqa: E402
from kinds import Refused  # noqa: E402

LR = L.LR
CONF = os.path.dirname(HERE)
BOX_JOB = open(os.path.join(CONF, "box-job.sh")).read()
TAG, SHA = "cq7k2m", "a" * 40
LAT = LR.LATENCY_DIR


def cells_file(over=None, skip=(), extra=""):
    """A latency.txt as the arm writes it: six cells, each (p50, p95, requests, 4xx, 5xx, timeouts)."""
    lines = []
    for r, c in L.cells():
        if (r, c) in skip:
            continue
        v = (over or {}).get((r, c), (112, 240, 3021, 0, 0, 0))
        lines.append("cell %s %d %s" % (r, c, " ".join(str(x) for x in v)))
    return ("\n".join(lines) + "\n" + extra).encode()


def plan_of():
    return P.make_plan(TAG, SHA, "round")["plan"]


def job(plan, name):
    return next(j for j in plan["jobs"] if j["name"] == name)


class Refuses(unittest.TestCase):
    def refuses(self, code, fn, *a):
        with self.assertRaises(Refused) as c:
            fn(*a)
        self.assertEqual(c.exception.code, code)


class PlanMusts(Refuses):
    def test_must_1_a_job_input_that_is_not_one_the_planner_writes_is_refused(self):
        for key in ("B", "SITES", "LEVELS", "SECONDS", "LOAD_MODE", "PLAIN", "LATENCY_ROUTES", "BUYERS", "ERRLOG", "ADMIN_PASSWORD"):
            p = plan_of()
            job(p, "w-b-dosql")["inputs"][key] = "x"
            self.refuses("INPUT_UNKNOWN", P.validate_plan, p)

    def test_must_1_the_untouched_plan_validates_and_holds_only_planner_keys(self):
        p = plan_of()
        self.assertTrue(P.validate_plan(p))
        self.assertTrue(all(set(j["inputs"]) <= K.INPUT_KEYS for j in p["jobs"]))

    def test_must_6_a_dispatcher_cannot_set_the_profile_through_the_plan(self):
        for key, val in (("LEVELS", "1000"), ("SECONDS", "3600"), ("MAX_REQUESTS", "9"), ("LOAD_MODE", "nocache")):
            p = plan_of()
            job(p, "p-approach-a")["inputs"][key] = val
            self.refuses("INPUT_UNKNOWN", P.validate_plan, p)

    def test_must_9_the_arm_is_on_the_four_fixed_jobs_and_no_other(self):
        carry = sorted(k.name for k in K.FIXED if "latency" in k.arms.split())
        self.assertEqual(carry, ["p-approach-a", "p-paid-dosql", "w-b-dosql", "w-kind-a"])
        self.assertEqual(carry, sorted(LR.TIERS))   # the four tiers of the row form
        for name in ("p-upgrade-a", "p-upgrade-paid-dosql", "w-site-import", "w-upgrade-kind-a", "w-upgrade-b-dosql"):
            self.assertNotIn("latency", K.BY_NAME[name].arms.split())

    def test_must_9_a_plan_that_gives_the_arm_to_an_upgrade_or_import_job_is_refused(self):
        for name in ("p-upgrade-a", "w-site-import", "w-upgrade-b-dosql"):
            p = P.make_plan(TAG, SHA, "round")["plan"]
            job(p, name)["inputs"]["ARMS"] += " latency"
            self.refuses("ARMS_BAD", P.validate_plan, p)

    def test_must_9_no_new_kind_token_permission_host_or_cap(self):
        snap_kinds = ["p-approach-a", "p-paid-dosql", "p-upgrade-a", "p-upgrade-paid-dosql", "w-kind-a", "w-b-dosql", "w-site-import", "w-upgrade-kind-a", "w-upgrade-b-dosql"]
        snap_perms = {"approach-a-az": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Hyperdrive Write", "Account: SSL and Certificates Write", "Account Settings Read", "Vectorize Write", "Browser Run Write"],
                      "approach-a-az-upg": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Hyperdrive Write", "Account: SSL and Certificates Write", "Account Settings Read", "Vectorize Write"],
                      "b-dosql": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Vectorize Write", "Workers AI Read", "Account Settings Read", "Browser Run Write"],
                      "b-dosql-upg": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Vectorize Write", "Workers AI Read", "Account Settings Read"],
                      "kind-a-az": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Vectorize Write", "Workers AI Read", "Account Settings Read", "Hyperdrive Write", "Account: SSL and Certificates Write", "Browser Run Write"],
                      "kind-a-az-imp": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Vectorize Write", "Workers AI Read", "Account Settings Read", "Hyperdrive Write", "Account: SSL and Certificates Write"],
                      "kind-a-az-upg": ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Vectorize Write", "Workers AI Read", "Account Settings Read", "Hyperdrive Write", "Account: SSL and Certificates Write"],
                      "paid-dosql": ["Workers Scripts Write", "Workers R2 Storage Write", "Account Settings Read", "Browser Run Write"],
                      "paid-dosql-upg": ["Workers Scripts Write", "Workers R2 Storage Write", "Account Settings Read"]}
        snap_hosts = {"mr1214p-mysql-1.mysql.database.azure.com", "mr1214p-mysql-2.mysql.database.azure.com", "mr1214w-mysql-1.mysql.database.azure.com",
                      "mr1214w-mysql-2.mysql.database.azure.com", "mr1214w-mysql-3.mysql.database.azure.com"}
        self.assertEqual(list(K.KIND_NAMES), snap_kinds)
        self.assertEqual(K.PERMISSIONS, snap_perms)
        self.assertEqual(set(K.AZURE_HOSTS), snap_hosts)
        self.assertEqual((K.LANE_BOX_CAP, K.GLOBAL_BOX_CAP), ({"p": 8, "w": 8}, 16))

    def test_must_9_l_latency_is_still_not_a_kind(self):   # plan_test.py keeps refusing it too
        self.refuses("KIND_UNKNOWN", P.parse_kinds, "l-latency")
        p = plan_of()
        job(p, "w-kind-a")["name"] = "l-latency"
        self.refuses("JOB_UNKNOWN", P.validate_plan, p)

    def test_must_9_the_seeded_azure_host_reds_still_go_red_with_the_arm_in_arms(self):   # MUST 10: no host, rule or credential is added
        p = plan_of()
        self.assertIn("latency", job(p, "w-kind-a")["inputs"]["ARMS"].split())
        job(p, "w-kind-a")["mysql_host"] = "pf-mysql-test.mysql.database.azure.com"
        self.refuses("HOST_DENIED", P.validate_plan, p)

    def test_must_24_an_arm_with_no_bound_is_refused_by_budget_life_for_and_validate_plan(self):
        for arms in ("wp bogus", "bogus", "wp LATENCY", "wp latency2", "wp latency;x"):
            self.refuses("ARMS_BAD", K.budget, {"ARMS": arms, "ARM_SECS": "1800"})
            self.refuses("ARMS_BAD", K.life_for, {"ARMS": arms, "ARM_SECS": "1800"}, "round")
            p = plan_of()
            job(p, "w-kind-a")["inputs"]["ARMS"] = arms
            self.refuses("ARMS_BAD", P.validate_plan, p)

    def test_must_24_every_named_arm_is_a_suite_arm_or_has_a_bound(self):
        self.assertEqual(K.budget({"ARMS": "wp latency", "ARM_SECS": "1800"}), 1800 + K.REPEAT_ARM_S + 900 + K.INSTALL_S)
        for k in K.FIXED:
            for a in k.arms.split():
                self.assertTrue(a in K.SUITE_ARMS or a in K.ARM_BOUND_S, (k.name, a))

    def test_must_23_one_bound_in_three_places_and_the_24_h_cap_holds(self):
        bound = K.ARM_BOUND_S["latency"]
        xtra = re.search(r"latency\) XTRA=\$\(\(XTRA \+ ([0-9]+)\)\)", BOX_JOB)
        tmo = re.search(r"tmo -k ([0-9]+) ([0-9]+) env -i PATH=\"\$PATH\" python3 -I \"\$C/latency_arm\.py\"", BOX_JOB)
        pre = re.search(r"\(([0-9]+) if \"latency\" in arms else 0\)", open(os.path.join(CONF, "preflight.py")).read())
        self.assertEqual(bound, 900)
        self.assertEqual((int(xtra.group(1)), int(tmo.group(2)), int(pre.group(1))), (bound, bound, bound))
        self.assertLess(L.LOAD_SECONDS, bound)                           # 360 s of load inside 900 s
        self.assertLess(len(L.cells()) * L.STEP_TIMEOUT_S, bound)        # six steps at their own limit still end inside the bound
        for mode in K.MODES:
            for j in P.make_plan(TAG, SHA, mode)["plan"]["jobs"]:
                self.assertLessEqual(j["token_ttl_s"], K.TOKEN_CAP_S)
                self.assertEqual(j["token_ttl_s"], K.budget(j["inputs"]) + K.MARGIN_S)

    def test_must_23_the_parity_test_goes_red_when_one_of_the_three_changes_alone(self):
        for old, new in (("latency) XTRA=$((XTRA + 900))", "latency) XTRA=$((XTRA + 600))"), ("tmo -k 30 900 env -i", "tmo -k 30 600 env -i")):
            self.assertIn(old, BOX_JOB)
            text = BOX_JOB.replace(old, new)
            x = int(re.search(r"latency\) XTRA=\$\(\(XTRA \+ ([0-9]+)\)\)", text).group(1))
            t = int(re.search(r"tmo -k ([0-9]+) ([0-9]+) env -i", text).group(2))
            self.assertNotEqual((x, t), (K.ARM_BOUND_S["latency"],) * 2)

    def test_must_7_the_round_worst_case_is_the_one_number_in_kinds(self):
        jobs = [k for k in K.FIXED if "latency" in k.arms.split()]
        worst = len(jobs) * len(L.ROUTES) * len(L.CLIENTS) * L.REQ_CEILING
        self.assertEqual(worst, K.LATENCY_ROUND_REQ_MAX)
        self.assertEqual(L.REQ_CEILING, LR.REQ_CEILING)
        self.assertEqual(dict(L.FIXED_ENV)["MAX_REQUESTS"], str(LR.REQ_CEILING))   # the arm hands load.py the same ceiling the row form allows

    def test_must_6_the_profile_is_constants_in_code(self):
        self.assertEqual((L.ROUTES, L.CLIENTS, L.STEP_S), (("browse", "cached", "uncached"), (1, 100), 60))
        self.assertLessEqual(L.STEP_S, LR.STEP_MAX_S)
        self.assertEqual(set(L.ROUTE_MODE), set(L.ROUTES))


def done_ctx(files, arms=("wp", "wc", "wc-api", "latency"), **kw):
    d = {"scan": "release", "status": "done", "kind": "approach-a", "arm_secs": 1800, "arms": list(arms),
         "files": dict({"conditions.txt": F.conditions(F.PASSING), "job.log": b"finalize start (job rc 0)\n"}, **files)}
    d.update(kw)
    return d


class Verdict(unittest.TestCase):
    def test_must_22_a_clean_suite_box_whose_latency_arm_failed_still_ends_done(self):
        for body in (b"state ARM_FAILED\n", b"state ARM_TIMEOUT\n", b"garbage\n", None):
            files = {} if body is None else {"latency.txt": body}
            r = C.classify_end(done_ctx(files))
            self.assertEqual((r["end"], r["code"], r["rc"]), ("done", "DONE", 0))
            self.assertEqual(r["arms"]["wp"]["total"], 118)
            self.assertNotEqual(r["latency"]["code"], "MEASURED")

    def test_must_22_the_suite_verdict_is_the_same_with_and_without_the_arm(self):
        for extra in ({}, {"STOP.txt": b"STOPPED: x; job exit code 22"}):
            a = C.classify_end(done_ctx(dict(extra, **{"latency.txt": cells_file()}), status="FAILED" if extra else "done"))
            b = C.classify_end(done_ctx(extra, arms=("wp", "wc", "wc-api"), status="FAILED" if extra else "done"))
            a.pop("latency")
            self.assertEqual(a, b)
        self.assertNotIn("latency", C.classify_end(done_ctx({}, arms=("wp",))))

    def test_must_22_the_arm_never_calls_jobfail_and_the_verdict_loop_skips_it(self):
        m = re.search(r"^latency_arm_run\(\) \{.*?^\}", BOX_JOB, re.M | re.S)
        self.assertIsNotNone(m)
        self.assertNotIn("jobfail", re.sub(r"#.*", "", m.group(0)))
        self.assertNotIn("jobfail.txt", m.group(0))
        self.assertIn("serial|cache|import|upgrade|latency) ;;", BOX_JOB)

    def test_must_22_a_deadline_box_and_a_held_scan_read_nothing_from_the_box(self):
        files = {"latency.txt": cells_file()}
        d = C.classify_end(dict(done_ctx(files), deadline=True))
        h = C.classify_end(dict(done_ctx(files), scan="hold"))
        self.assertEqual((d["end"], d["latency"]["code"], {x["s"] for x in d["latency"]["cells"]}), ("deadline", "DEADLINE", {"DEADLINE"}))
        self.assertEqual((h["end"], h["latency"]["code"], {x["s"] for x in h["latency"]["cells"]}), ("defect", "SCAN_HOLD", {"SCAN_HOLD"}))
        self.assertTrue(all(x["v"] == [] for x in d["latency"]["cells"] + h["latency"]["cells"]))

    def test_must_22_the_codes_are_the_closed_list(self):
        self.assertEqual(set(LR.CODES), {"ARM_NOT_RUN", "ARM_TIMEOUT", "ARM_FAILED", "LOW_SAMPLE", "PARSE", "SCAN_HOLD", "DEADLINE"})
        for end in ({"code": "OPS_ERROR"}, {"code": "START_KILLED"}, {"code": "REVOKE_NOT_PROVEN"}, {"code": "DEADLINE"}, {"code": "SCAN_HIT"}, None):
            got = L.box_cells(end)
            self.assertTrue(all(c["state"] in LR.CODES and c["v"] == [] for c in got.values()), end)

    def test_a_stored_verdict_that_lies_is_not_ok(self):
        v = L.verdict(L.read_box(cells_file()))
        self.assertTrue(L.verdict_ok(v))
        for mut in (lambda x: x.update(code="ARM_FAILED"), lambda x: x["cells"][0].update(v=[1, 2]), lambda x: x["cells"][0].update(s="NOPE"), lambda x: x["cells"].pop(),
                    lambda x: x["cells"][0].update(v=[5, 1, 100, 0, 0, 0]), lambda x: x["cells"][2].update(r="browse"), lambda x: x.update(extra=1)):
            w = copy.deepcopy(v)
            mut(w)
            self.assertFalse(L.verdict_ok(w))

    def test_the_collect_state_takes_an_end_with_or_without_the_verdict(self):
        st, ops, rec = F.build()
        cs = CS.empty(F.RUN, "2026-12-18")
        stem = F.TAG + "p-b01"
        cs["boxes"][stem] = CS.box_entry()
        e = C.classify_end(done_ctx({"latency.txt": cells_file()}))
        if "failures" in e:   # the state keeps the counts of the failing-test verdict, never the names (#3215, ernst F1)
            e["failures"] = FL.counts(e["failures"])
            e["repeats"] = RR.counts(e["repeats"])   # #4732: the same split for the repeat rows
        cs["boxes"][stem]["end"] = e
        CS.validate(cs)
        e2 = dict(e)
        e2.pop("latency")
        cs["boxes"][stem]["end"] = e2
        CS.validate(cs)
        e3 = copy.deepcopy(e)
        e3["latency"]["cells"][0]["v"] = [1, 2, 3, 4, 5, 6]
        cs["boxes"][stem]["end"] = e3
        with self.assertRaises(Refused):
            CS.validate(cs)


class BoxFile(unittest.TestCase):
    def cell(self, line):
        got = L.read_box(("cell browse 1 " + line + "\n").encode() + cells_file(skip={("browse", 1)}))
        return got[("browse", 1)]

    def test_must_18_the_box_gives_six_integers_per_cell_and_they_are_read_back(self):
        got = L.read_box(cells_file({("browse", 1): (112, 240, 3021, 5, 6, 7)}))
        self.assertEqual(got[("browse", 1)], {"state": "MEASURED", "v": [112, 240, 3021, 5, 6, 7]})
        self.assertTrue(all(c["state"] == "MEASURED" for c in got.values()))

    def test_must_19_each_bad_number_is_a_not_measured_cell_with_PARSE_and_never_clamped(self):
        for bad in ("-1 5 100 0 0 0", "1.5 5 100 0 0 0", "1e3 5 100 0 0 0", "007 5 100 0 0 0", "12345678 99999999 100 0 0 0", "+5 6 100 0 0 0", "0x1 5 100 0 0 0",
                    "50 20 100 0 0 0", "10 20 100 60 60 0", "10 20 100 101 0 0", "10 20 30001 0 0 0", "10 20 0 0 0 0", "120001 120001 100 0 0 0", "10 120001 100 0 0 0",
                    "10 20 100 0 0", "10 20 100 0 0 0 0"):
            try:
                c = self.cell(bad)
            except Exception:
                self.fail(bad)
            if len(bad.split()) == 6:
                self.assertEqual((c["state"], c["v"]), ("PARSE", []), bad)
        # the two wrong-field-count lines are not a cell line at all: the whole file is refused
        for bad in ("10 20 100 0 0", "10 20 100 0 0 0 0"):
            got = L.read_box(("cell browse 1 " + bad + "\n").encode() + cells_file(skip={("browse", 1)}))
            self.assertEqual({c["state"] for c in got.values()}, {"PARSE"}, bad)

    def test_must_19_an_arabic_indic_digit_or_any_non_ascii_byte_refuses_the_file(self):
        data = cells_file().replace(b"3021", "\u0663\u0660\u0662\u0661".encode())
        self.assertEqual({c["state"] for c in L.read_box(data).values()}, {"PARSE"})

    def test_must_19_the_ceiling_the_floor_and_the_edges(self):
        self.assertEqual(self.cell("10 20 30000 0 0 0")["state"], "MEASURED")
        self.assertEqual(self.cell("10 20 30001 0 0 0")["state"], "PARSE")
        self.assertEqual(self.cell("0 0 20 0 0 0")["state"], "MEASURED")
        self.assertEqual(self.cell("10 20 19 0 0 0")["state"], "LOW_SAMPLE")
        self.assertEqual(self.cell("10 20 120 0 0 100")["state"], "MEASURED")
        self.assertEqual(self.cell("10 20 120 0 0 100")["v"], [10, 20, 120, 0, 0, 100])
        self.assertEqual(self.cell("10 20 119 0 0 100")["state"], "LOW_SAMPLE")
        self.assertEqual(self.cell("10 20 40 0 0 21")["state"], "LOW_SAMPLE")   # requests minus timeouts is 19

    def test_must_20_a_cell_named_twice_is_not_measured_and_last_wins_is_not_the_rule(self):
        data = cells_file() + b"cell browse 1 1 2 300 0 0 0\n"
        got = L.read_box(data)
        self.assertEqual(got[("browse", 1)], {"state": "PARSE", "v": []})
        self.assertEqual(got[("browse", 100)]["state"], "MEASURED")
        triple = L.read_box(cells_file() + b"cell browse 1 1 2 300 0 0 0\ncell browse 1 1 2 301 0 0 0\n")
        self.assertEqual(triple[("browse", 1)]["state"], "PARSE")

    def test_must_20_a_line_for_a_cell_that_was_not_asked_refuses_the_whole_file(self):
        for extra in ("cell browse 50 1 2 300 0 0 0\n", "cell sneaky 1 1 2 300 0 0 0\n", "cell browse 1 1 2 300 0 0 0 9\n", "state ARM_FAILED\nstate ARM_FAILED\n", "state ARM_NOT_RUN\n", "x\n", "\n"):
            got = L.read_box(cells_file() + extra.encode())
            self.assertEqual({c["state"] for c in got.values()}, {"PARSE"}, extra)

    def test_must_20_the_file_is_4_kib_at_most_and_ends_in_a_newline_and_has_no_cr_or_tab(self):
        for data in (cells_file() + b"#" * 4096, cells_file().rstrip(b"\n"), cells_file().replace(b"\n", b"\r\n"), cells_file().replace(b" 112 ", b"\t112\t")):
            self.assertEqual({c["state"] for c in L.read_box(data).values()}, {"PARSE"})
        big = C.classify_end(done_ctx({"latency.big": b"1", "latency.txt": cells_file()}))
        self.assertEqual(big["latency"]["code"], "PARSE")
        self.assertEqual(L.MAX_FILE, 4096)

    def test_must_29_a_missing_file_five_of_six_cells_and_a_state_word_each_say_why_and_copy_no_old_number(self):
        none = L.read_box(None)
        self.assertEqual({c["state"] for c in none.values()}, {"ARM_NOT_RUN"})
        five = L.read_box(cells_file(skip={("uncached", 100)}))
        self.assertEqual(five[("uncached", 100)], {"state": "ARM_FAILED", "v": []})
        self.assertEqual(sum(c["state"] == "MEASURED" for c in five.values()), 5)
        to = L.read_box(cells_file(skip={("cached", 1), ("cached", 100), ("uncached", 1), ("uncached", 100)}, extra="state ARM_TIMEOUT\n"))
        self.assertEqual([to[k]["state"] for k in L.cells()], ["MEASURED", "MEASURED", "ARM_TIMEOUT", "ARM_TIMEOUT", "ARM_TIMEOUT", "ARM_TIMEOUT"])
        only_state = L.read_box(b"state ARM_TIMEOUT\n")
        self.assertEqual({c["state"] for c in only_state.values()}, {"ARM_TIMEOUT"})

    def test_must_29_every_cell_is_there_whatever_the_box_said(self):
        for data in (None, b"", b"state ARM_FAILED\n", cells_file(), cells_file(skip={("browse", 1)}), b"junk\n"):
            self.assertEqual(sorted(L.read_box(data)), sorted(L.cells()))


# ---- COLLECT end to end, through the real round code and the row form's writer ----------------------------------------------------
TIER_KINDS = ("p-approach-a", "p-paid-dosql", "w-kind-a", "w-b-dosql")


def closed_round(outputs, kinds=TIER_KINDS, mode="round"):
    """Runs the real COLLECT pass over a record with `kinds`, every box done (or what `outputs` says), and returns the artifact."""
    st, ops, rec = F.build(kinds=kinds, mode=mode)
    for e in rec["stems"]:
        if e["state"] == "released":
            ops.status[e["stem"]] = "done"
            ops.outputs[e["stem"]] = outputs(e["kind"])
    out = CO.run_collect(st, ops, F.NOW)
    return out, st


def good_with(latency_bytes, hold=False):
    o = F.good_output()
    if hold:
        o["decision"], o["hits"], o["patterns"], o["files"] = "hold", 3, {"token": 3}, {}
        return o
    if latency_bytes is not None:
        o["files"]["latency.txt"] = latency_bytes
    return o


class PageLines(unittest.TestCase):
    """#3318: the per page lines of latency.txt, `p4xx <label> <n>` and `drop <label> <status>`. The reader stays strict: a line of no shape refuses the whole file."""

    def read(self, extra, over=None):
        return L.read_all(cells_file(over=over, extra=extra))

    def test_3318_page_lines_are_read_and_reach_the_verdict(self):
        cells, paths = self.read("p4xx home 0\np4xx p1 7\ndrop page2 404\ndrop feed EXC\n", over={("browse", 1): (112, 240, 3021, 7, 0, 0)})
        self.assertEqual(paths, {"p4xx": {"home": 0, "p1": 7}, "drop": {"page2": "404", "feed": "EXC"}})
        self.assertEqual({c["state"] for c in cells.values()}, {"MEASURED"})
        v = L.box_verdict(files={L.FILE_NAME: cells_file(over={("browse", 1): (112, 240, 3021, 7, 0, 0)}, extra="p4xx p1 7\ndrop page2 404\n")})
        self.assertEqual(v["paths"], {"p4xx": {"p1": 7}, "drop": {"page2": "404"}})
        self.assertTrue(L.verdict_ok(v))

    def test_3318_a_file_with_no_page_lines_has_empty_paths(self):
        self.assertEqual(L.read_all(cells_file())[1], {"p4xx": {}, "drop": {}})
        self.assertEqual(L.box_verdict(files={L.FILE_NAME: cells_file()})["paths"], {"p4xx": {}, "drop": {}})

    def test_3318_a_bad_page_line_refuses_the_whole_file(self):
        for bad in ("p4xx nosuch 1\n", "p4xx /?p=1 1\n", "p4xx p1 01\n", "p4xx p1 -1\n", "p4xx p1\n", "drop p1 99\n", "drop p1 404 extra\n", "drop p1 600\n", "drop p1 4xx\n",
                    "p4xx p1 1\np4xx p1 1\n", "drop p1 404\ndrop p1 404\n", "p4xx p1 1 \n", "drop p1\ttab\n"):
            with self.subTest(bad=bad):
                cells, paths = self.read(bad)
                self.assertEqual({c["state"] for c in cells.values()}, {"PARSE"}, bad)
                self.assertEqual(paths, {"p4xx": {}, "drop": {}})

    def test_3318_4xx_named_by_page_cannot_exceed_the_4xx_of_the_cells(self):
        cells, _ = self.read("p4xx p1 1\n")   # the cells hold no 4xx
        self.assertEqual({c["state"] for c in cells.values()}, {"PARSE"})

    def test_3318_page_lines_count_toward_the_4_kib_limit(self):
        data = cells_file(extra="drop p1 404\n" * 400)
        self.assertGreater(len(data), L.MAX_FILE)
        self.assertEqual({c["state"] for c in L.read_all(data)[0].values()}, {"PARSE"})

    def test_3318_verdict_ok_checks_the_paths_it_stores(self):
        good = L.box_verdict(files={L.FILE_NAME: cells_file(over={("browse", 1): (112, 240, 3021, 7, 0, 0)}, extra="p4xx p1 7\n")})
        self.assertTrue(L.verdict_ok(good))
        for mutate in (lambda v: v["paths"]["p4xx"].update({"zz": 1}), lambda v: v["paths"]["p4xx"].update({"p1": 8}), lambda v: v["paths"]["drop"].update({"p1": "40"}),
                       lambda v: v["paths"].update({"extra": {}}), lambda v: v.update({"paths": []}), lambda v: v["paths"]["p4xx"].update({"p1": True})):
            v = copy.deepcopy(good)
            mutate(v)
            self.assertFalse(L.verdict_ok(v))
        old = copy.deepcopy(good)
        del old["paths"]
        self.assertTrue(L.verdict_ok(old))   # a state written before the paths existed has none

    def test_3318_a_scan_hold_or_a_deadline_reads_no_page_line(self):
        self.assertEqual(L.box_verdict(scan="hold", files={L.FILE_NAME: cells_file(extra="drop p1 404\n")})["paths"], {"p4xx": {}, "drop": {}})
        self.assertEqual(L.box_verdict(deadline=True, files={L.FILE_NAME: cells_file(extra="drop p1 404\n")})["paths"], {"p4xx": {}, "drop": {}})


class CollectEndToEnd(unittest.TestCase):
    def run_file(self, out):
        self.assertEqual((out["status"], out["closed"]), ("closed", True))
        R.validate_out(out)
        path, text = R.latency_file(out)
        run = LR.parse_text(text.encode("ascii"))
        return path, text, run

    def test_must_29_a_round_with_the_arm_writes_one_file_with_a_row_for_every_cell(self):
        out, _ = closed_round(lambda kind: good_with(cells_file() if kind == "p-approach-a" else None))
        path, text, run = self.run_file(out)
        self.assertEqual(path, LAT + "/%s.md" % TAG)
        self.assertEqual(run["tag"], TAG)
        self.assertEqual(len(run["cells"]), 4 * 6)
        got = {k: v for k, v in run["cells"].items()}
        self.assertTrue(all(got[("p-approach-a", r, c)]["state"] == "MEASURED" for r, c in L.cells()))
        for tier in TIER_KINDS[1:]:
            self.assertTrue(all(got[(tier, r, c)]["state"] == "ARM_NOT_RUN" for r, c in L.cells()), tier)
        self.assertNotIn("3021", text.split("\n", 3)[3].split("p-paid-dosql")[1])   # no number crosses from one tier to another

    def test_must_29_a_deadline_box_and_a_held_scan_give_rows_that_read_not_measured_and_no_old_number(self):
        out, _ = closed_round(lambda kind: good_with(cells_file(), hold=kind == "p-paid-dosql"))
        _, text, run = self.run_file(out)
        self.assertTrue(all(run["cells"][("p-paid-dosql", r, c)]["state"] == "SCAN_HOLD" for r, c in L.cells()))
        self.assertTrue(all(run["cells"][("w-kind-a", r, c)]["state"] == "MEASURED" for r, c in L.cells()))
        self.assertNotIn("p-paid-dosql | browse | 1 | 112", text)

    def test_must_29_a_round_whose_every_box_missed_the_arm_still_writes_the_file(self):
        out, _ = closed_round(lambda kind: good_with(None))
        _, text, run = self.run_file(out)
        self.assertEqual({c["state"] for c in run["cells"].values()}, {"ARM_NOT_RUN"})
        self.assertNotRegex(text, r"\| [0-9]+ \| [0-9]+ \| [0-9]+ \|")

    def test_must_29_the_deadline_gives_DEADLINE_for_every_cell(self):
        st, ops, rec = F.build(kinds=TIER_KINDS, mode="round")
        out = CO.run_collect(st, ops, rec["deadline"] + 1)
        self.assertTrue(out["closed"])
        _, _, run = self.run_file(out)
        self.assertEqual({c["state"] for c in run["cells"].values()}, {"DEADLINE"})

    def test_must_29_a_job_without_the_arm_has_no_latency_entry(self):
        out, _ = closed_round(lambda kind: good_with(cells_file()), kinds=("p-upgrade-a",))
        self.assertNotIn("latency", out)
        out, _ = closed_round(lambda kind: good_with(cells_file()), kinds=("p-paid-dosql",))
        self.assertEqual({c["tier"] for c in out["latency"]["cells"]}, {"p-paid-dosql"})
        self.assertEqual(len(out["latency"]["cells"]), 6)

    def test_must_17_the_run_file_is_made_through_render_file_and_the_artifact_checks_it(self):
        out, _ = closed_round(lambda kind: good_with(cells_file()))
        path, text, run = self.run_file(out)
        self.assertEqual(LR.render_file(run).decode(), text)
        self.assertLessEqual(len(text), 16384)

    def test_the_latency_arm_adds_no_suite_row_and_no_issue(self):
        out, _ = closed_round(lambda kind: good_with(b"state ARM_FAILED\n"), kinds=("p-paid-dosql",))
        self.assertEqual(out["issues"], [])
        self.assertEqual(len(out["rows"]), 1)
        self.assertIn("ARMS wp latency", out["rows"][0])
        self.assertIn("**118 expected", out["rows"][0])


class ArtifactChecks(unittest.TestCase):
    def out(self, mut=None):
        o, _ = closed_round(lambda kind: good_with(cells_file()), kinds=("p-paid-dosql", "w-b-dosql"))
        o = copy.deepcopy(o)
        if mut:
            mut(o)
        return o

    def test_must_17_one_row_too_many_a_row_twice_a_missing_cell_and_an_extra_key_are_refused(self):
        def add(o):
            o["latency"]["cells"].append(dict(o["latency"]["cells"][0]))
        def drop(o):
            o["latency"]["cells"].pop()
        def swap(o):
            o["latency"]["cells"][0], o["latency"]["cells"][1] = o["latency"]["cells"][1], o["latency"]["cells"][0]
        def key(o):
            o["latency"]["extra"] = 1
        def ckey(o):
            o["latency"]["cells"][0]["extra"] = 1
        def many(o):
            o["latency"]["cells"] = o["latency"]["cells"] * 3
        def num(o):
            o["latency"]["cells"][0]["v"][0] = -1
        def txt(o):
            o["latency"]["cells"][0]["state"] = "MEASURED "
        for m in (add, drop, key, ckey, many, num, txt):
            with self.assertRaises(ValueError, msg=m.__name__) as c:
                R.validate_out(self.out(m))
            self.assertEqual(str(c.exception), "OUT_LATENCY", m.__name__)
        R.validate_out(self.out())

    def test_must_17_no_other_new_key_in_the_artifact(self):
        o = self.out()
        o["extra"] = 1
        with self.assertRaises(ValueError):
            R.validate_out(o)
        o = self.out()
        o["closed"], o["status"] = False, "open"
        with self.assertRaises(ValueError):   # an open round has no latency file
            R.validate_out(o)

    def test_must_17_a_file_over_16_kib_cannot_be_built(self):
        run = {"tag": TAG, "date": "2026-12-18", "sha": SHA, "mode": "round", "step_s": 60, "cells": {}}
        with self.assertRaises(LR.RowError):
            LR.parse_text(b"# Latency run cq7k2m: date 2026-12-18, main " + SHA.encode() + b", mode round, 60 s per step\n" + b"x" * 17000)
        self.assertEqual(LR.MAX_BYTES, 16384)
        self.assertIsNotNone(run)


def pr_out(kinds=("p-paid-dosql", "w-b-dosql"), tag=TAG):
    o, _ = closed_round(lambda kind: good_with(cells_file()), kinds=kinds)
    return o


class Pr(unittest.TestCase):
    def files(self, out):
        path, text = R.latency_file(out)
        files = {path: text}
        if out.get("failures"):   # the artifact names failing-test sections, so its file is among the files (open_pr refuses otherwise, #3219)
            fp, ft = R.failures_file(out)
            files[fp] = ft
            sp, st = R.summary_file(out)   # #4176: and its failure-summary file
            files[sp] = st
        return files, path, text

    def test_must_13_allowed_paths_stays_an_exact_tuple(self):
        self.assertEqual(R.ALLOWED_PATHS, ("docs/results.md", "README.md"))
        self.assertIs(type(R.ALLOWED_PATHS), tuple)

    def test_must_13_the_pr_creates_one_latency_file_and_changes_the_other_two_as_before(self):
        out = pr_out()
        files, path, text = self.files(out)
        files.update({"docs/results.md": "R", "README.md": "M"})
        api = FK.FakeGitApi()
        n = R.open_pr(api, out, files)
        self.assertEqual(n, 4242)
        puts = {c[1].split("/contents/")[1]: c[2] for c in api.puts()}
        self.assertEqual(sorted(puts), sorted(["README.md", "docs/results.md", path, R.failures_file(out)[0], R.summary_file(out)[0]]))
        self.assertEqual(base64.b64decode(puts[path]["content"]).decode(), text)
        self.assertEqual(LR.parse_text(base64.b64decode(puts[path]["content"]))["tag"], TAG)
        self.assertIn("one new latency run file is created", [c for c in api.calls if c[1].endswith("/pulls")][0][2]["body"])

    def test_must_14_every_other_path_is_PATH_NOT_ALLOWED_before_any_api_call(self):
        out = pr_out()
        for p in (LAT + "/../../README.md", LAT + "/x/cq7k2m.md", ".github/workflows/cq7k2m.md", LAT + "/CQ7K2M.md",
                  LAT + "/cq7k2m.md\n", LAT + "/cq9z9z.md", LAT + "/cq7k2m.md/", LAT + "/cq7k2m.mdx",
                  LAT + "/cq7k2.md", "/" + LAT + "/cq7k2m.md", LAT + "//cq7k2m.md", LAT + "/cq7k2m.md ", LAT[:-8] + "/cq7k2m.md",
                  LAT + "/cq\u0667k2m.md"):
            api = FK.FakeGitApi()
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out, {p: "x"})
            self.assertEqual((str(c.exception), api.calls), ("PATH_NOT_ALLOWED", []), repr(p))

    def test_must_14_two_latency_files_in_one_pr_are_refused(self):
        out = pr_out()
        files, path, text = self.files(out)
        files[LAT + "/cq9z9z.md"] = text
        api = FK.FakeGitApi()
        with self.assertRaises(ValueError) as c:
            R.open_pr(api, out, files)
        self.assertEqual((str(c.exception), api.calls), ("PATH_NOT_ALLOWED", []))

    def test_must_14_the_tag_of_the_path_is_the_tag_of_the_artifact_not_a_box_value(self):
        out = pr_out()
        files, path, text = self.files(out)
        out2 = dict(out, tag="cq9z9z")
        api = FK.FakeGitApi()
        with self.assertRaises(ValueError) as c:
            R.open_pr(api, out2, files)
        self.assertEqual((str(c.exception), api.calls), ("PATH_NOT_ALLOWED", []))

    def test_must_15_a_file_that_exists_is_LATENCY_EXISTS_and_nothing_is_written(self):
        out = pr_out()
        files, path, text = self.files(out)
        api = FK.FakeGitApi(files=[path])
        with self.assertRaises(ValueError) as c:
            R.open_pr(api, out, files)
        self.assertEqual(str(c.exception), "LATENCY_EXISTS")
        self.assertEqual(api.writes(), [])

    def test_must_15_a_read_that_errors_is_not_absent(self):
        out = pr_out()
        files, path, text = self.files(out)
        for code in (500, 403, 401, 502, 301, 204):
            api = FK.FakeGitApi(status={("GET", "/contents/" + path): code})
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out, files)
            self.assertEqual(str(c.exception), "API_READ", code)
            self.assertEqual(api.writes(), [], code)

    def test_must_15_the_put_has_no_sha_and_the_job_never_deletes(self):
        out = pr_out()
        files, path, text = self.files(out)
        api = FK.FakeGitApi()
        R.open_pr(api, out, files)
        body = [c[2] for c in api.puts()][0]
        self.assertNotIn("sha", body)
        self.assertEqual([c for c in api.calls if c[0] in ("DELETE", "PATCH")], [])
        self.assertEqual([c[1] for c in api.calls if c[0] == "GET" and path in c[1]], ["/repos/%s/contents/%s?ref=main" % (R.REPO, path)])

    def test_must_16_a_symlink_at_docs_results_or_latency_is_refused(self):
        out = pr_out()
        files, path, text = self.files(out)
        for place in ("docs", "results", "latency"):
            api = FK.FakeGitApi(modes={"docs": "040000", "results": "040000", "latency": "040000", place: "120000"})
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out, files)
            self.assertEqual(str(c.exception), "LATENCY_TREE", place)
            self.assertEqual(api.writes(), [], place)
        for place in ("docs", "results", "latency"):   # a submodule or a file in the place of a tree is refused too
            for mode in ("160000", "100644", "100755"):
                api = FK.FakeGitApi(modes={"docs": "040000", "results": "040000", "latency": "040000", place: mode})
                with self.assertRaises(ValueError):
                    R.open_pr(api, out, files)

    def test_must_16_trees_that_are_real_or_absent_pass(self):
        out = pr_out()
        files, path, text = self.files(out)
        for modes in ({}, {"docs": "040000"}, {"docs": "040000", "results": "040000"}, {"docs": "040000", "results": "040000", "latency": "040000"}):
            api = FK.FakeGitApi(modes=modes)
            self.assertEqual(R.open_pr(api, out, files), 4242, modes)

    def test_must_16_a_tree_read_that_fails_refuses(self):
        out = pr_out()
        files, path, text = self.files(out)
        api = FK.FakeGitApi(status={("GET", "/git/trees/"): 500})
        with self.assertRaises(ValueError) as c:
            R.open_pr(api, out, files)
        self.assertEqual((str(c.exception), api.writes()), ("API_TREE", []))

    def test_must_17_a_file_that_is_not_the_one_the_cells_render_to_is_refused_before_any_call(self):
        out = pr_out()
        files, path, text = self.files(out)
        extra = text + "| w-b-dosql | uncached | 100 | 1 | 2 | 3 | 0 | 0 | 0 | MEASURED |\n"
        for bad in (extra, text.replace("112", "113", 1), text.replace("\n", "\r\n"), text + "\n", text[:-1], text + "x" * 17000):
            api = FK.FakeGitApi()
            with self.assertRaises(ValueError) as c:
                R.open_pr(api, out, {path: bad})
            self.assertIn(str(c.exception), ("LATENCY_BAD",), repr(bad[:20]))
            self.assertEqual(api.calls, [])

    def test_must_17_a_latency_file_with_no_latency_object_in_the_artifact_is_refused(self):
        out = pr_out()
        files, path, text = self.files(out)
        o2 = dict(out)
        del o2["latency"]
        api = FK.FakeGitApi()
        with self.assertRaises(ValueError):
            R.open_pr(api, o2, files)
        self.assertEqual(api.calls, [])


class MainFlow(unittest.TestCase):
    def test_the_pr_job_writes_the_latency_file_and_the_flag_says_there_is_work(self):
        import collect_main as M
        out = pr_out()
        out = dict(out, rows=[], issues=[])
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "in"))
            json.dump(out, open(os.path.join(d, "in", "out.json"), "w"))
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.assertEqual(M.flag(os.path.join(d, "in")), 0)
            self.assertIn("work=yes", buf.getvalue())
            self.assertIn("again=no", buf.getvalue())


class Source(unittest.TestCase):
    def test_must_27_latency_py_prints_no_box_byte_and_has_no_exec_or_subprocess(self):
        src = open(os.path.join(HERE, "latency.py")).read()
        for word in ("print(", "eval(", "exec(", "subprocess", "os.system", "__import__", "pickle"):
            self.assertNotIn(word, src)

    def test_must_27_no_refusal_text_holds_a_box_byte(self):
        evil = b"cell browse 1 ::add-mask::SECRET @x #1\n"
        got = L.read_box(evil)
        self.assertNotIn("SECRET", json.dumps(L.verdict(got)))
        r = C.classify_end(done_ctx({"latency.txt": evil + cells_file()}))
        self.assertNotIn("SECRET", json.dumps(r))
        self.assertNotIn("add-mask", json.dumps(r))


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("LATENCY ROUND TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 50 else 1)
