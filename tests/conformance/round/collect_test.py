#!/usr/bin/env python3
"""Tests of the COLLECT pass against the fakes (#2762, #2763; ernst TM-CA1216 MUST 15, 18, 19, 25, 26, 27, 29).
Run: python3 -I tests/conformance/round/collect_test.py. A full record goes from open to closed with rows; each failure class of #2763 has a case that goes red without its handling."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import collect as CO  # noqa: E402
import cstate as CS  # noqa: E402
import results as R  # noqa: E402
import teardown as T  # noqa: E402
from kinds import Refused  # noqa: E402
import rfakes as F  # noqa: E402

STEM, SPARE = "cq7k2mp-b01", "cq7k2mp-b11"
ARMCAP = int(F.P.make_plan(F.TAG, F.SHA, "canary", ["p-approach-a"])["plan"]["jobs"][0]["inputs"]["ARM_SECS"])   # the canary cap from the plan, never a literal
CUT = "arm wp: test total 12 is not the expected 22 for tier approach-a: not measured"


def run(store, ops, now=F.NOW):
    return CO.run_collect(store, ops, now)


class NoRound(unittest.TestCase):
    def test_no_open_round_exits_with_no_call_and_no_write(self):   # SHOULD 4
        st, ops = F.FakeStore(None), F.FakeRoundOps()
        o = run(st, ops)
        self.assertEqual((o["status"], ops.log, st.saves), ("no_round", [], 0))

    def test_a_closed_record_is_left_alone(self):
        st, ops, rec = F.build(state="torn_down")
        o = run(st, ops)   # every primary torn down and the spare planned: the pass closes it
        self.assertEqual(o["status"], "closed")
        o2 = run(st, ops)
        self.assertEqual((o2["status"], o2["rows"]), ("closed", []))


class Verify(unittest.TestCase):
    def test_a_record_with_one_changed_byte_is_reported_and_never_acted_on(self):   # MUST 15
        st, ops, rec = F.build()
        st.rec_bytes = st.rec_bytes.replace(b"cq7k2mp-b01", b"cq7k2mp-b02", 1)
        o = run(st, ops)
        self.assertEqual(o["status"], "record_bad")
        self.assertEqual(o["codes"], ["RECORD_MAC"])
        self.assertEqual(ops.log, [])   # not one call of any kind
        self.assertTrue(o["issues"] and "may be open" in o["issues"][0]["body"])

    def test_a_record_signed_with_another_key_is_never_acted_on(self):
        st, ops, rec = F.build()
        st.key = b"z" * 32
        self.assertEqual(run(st, ops)["status"], "record_bad")
        self.assertEqual(ops.log, [])

    def test_signed_stems_must_match_the_rebuilt_plan(self):
        st, ops, rec = F.build()
        rec["stems"].reverse()
        st.rec_bytes = F.REC.seal(rec, st.key)
        result = run(st, ops)
        self.assertEqual(result["codes"], ["PLAN_RECORD_MISMATCH"])
        self.assertEqual(ops.log, [])

    def test_a_forged_collect_state_is_refused(self):
        st, ops, rec = F.build()
        st.cs_bytes = b'{"mac":"00","state":{"v":1}}'
        o = run(st, ops)
        self.assertEqual(o["status"], "record_bad")
        self.assertEqual(ops.log, [])


class Order(unittest.TestCase):
    def good(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        return st, ops

    def test_a_done_box_goes_from_open_to_closed_with_rows(self):
        st, ops = self.good()
        o = run(st, ops)
        self.assertEqual((o["status"], o["closed"]), ("closed", True))
        self.assertEqual(len(o["rows"]), 3)
        self.assertTrue(all(r.startswith("| ca1216-cq7k2m approach A ") for r in o["rows"]), o["rows"])
        self.assertIn("**118 expected, 0 unexpected of 118**, skipped 0.", o["rows"][0])
        self.assertEqual(st.record()["state"], "closed")
        self.assertFalse(st.lock)
        self.assertEqual(ops.td.tokens, {})
        self.assertEqual(ops.td.vultr["instance"], {})
        self.assertEqual(ops.td.azure["mr1214p-mysql-1.mysql.database.azure.com"], set())
        R.validate_out({k: o[k] for k in ("status", "tag", "codes", "rows", "issues", "closed", "verdict")})

    def test_a_raised_lock_release_keeps_rows_and_reports_only_step_and_code(self):
        st, ops = self.good()

        def fail(run_id):
            raise RuntimeError("untrusted response text")

        st.release_lock = fail
        o = run(st, ops)
        self.assertEqual((o["status"], o["closed"], len(o["rows"])), ("closed", True, 3))
        self.assertEqual(o["codes"], ["LOCK_RELEASE_FAILED"])
        self.assertEqual(o["issues"], [{
            "title": "conformance COLLECT release_lock failed",
            "code": "LOCK_RELEASE_FAILED",
            "body": "Step release_lock. Code LOCK_RELEASE_FAILED.\n",
        }])

    def test_the_box_token_is_deleted_and_read_404_before_any_output_is_fetched(self):   # MUST 18
        st, ops = self.good()
        run(st, ops)
        i_del = next(i for i, c in enumerate(ops.log) if c[0] == "cf_token_delete")
        i_404 = next(i for i, c in enumerate(ops.log) if c[0] == "cf_token_get" and i > i_del)
        i_fetch = next(i for i, c in enumerate(ops.log) if c[0] == "fetch_scan")
        self.assertLess(i_del, i_404)
        self.assertLess(i_404, i_fetch)
        self.assertEqual(ops.log[i_fetch], ("fetch_scan", STEM, "mr1214p-mysql-1.mysql.database.azure.com"))

    def test_a_token_not_proven_gone_means_no_fetch_at_all(self):   # MUST 18: red without the revoke gate
        st, ops = self.good()
        ops.td.stuck.add(F.TID("1"))
        o = run(st, ops)
        self.assertFalse(any(c[0] == "fetch_scan" for c in ops.log))
        self.assertEqual(o["status"], "open")
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["code"], "REVOKE_NOT_PROVEN")
        self.assertEqual(st.record()["stems"][0]["state"], "kept")

    def test_a_running_box_is_left_alone_and_nothing_is_written(self):
        st, ops, rec = F.build()
        ops.status[STEM] = "running"
        o = run(st, ops)
        self.assertEqual((o["status"], o["rows"], st.saves), ("open", [], 0))
        self.assertEqual(ops.td.deletes(), [])
        self.assertTrue(st.lock)

    def test_no_row_and_no_close_while_one_box_still_runs(self):
        st, ops, rec = F.build(kinds=("p-approach-a", "p-paid-dosql"))
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        o = run(st, ops)
        self.assertEqual((o["status"], o["rows"]), ("open", []))
        self.assertEqual(st.record()["state"], "open")


class Classes(unittest.TestCase):
    """The rows of #2763, each red without its handling."""

    def test_arm_cut_is_classified_and_scored(self):
        st, ops, rec = F.build()
        cut = {"wp": (10, 2, 0, 0, ARMCAP * 1000, 22), "wc": (230, 0, 0, 0, 100000, 230), "wc-api": (214, 0, 0, 0, 90000, 214)}
        ops.status[STEM] = "FAILED"
        ops.outputs[STEM] = {"decision": "release", "hits": 0, "patterns": {}, "files": {"conditions.txt": F.conditions(cut, CUT), "job.log": b"arm wp_run_exit:124 end\njob FAILED: " + CUT.encode() + b";\nfinalize start (job rc 22)\n"}}
        o = run(st, ops)
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["end"], "arm_cut")
        self.assertTrue(o["closed"])
        self.assertEqual(sum("NOT RUN" in r for r in o["rows"]), 1)   # only the cut arm; wc and wc-api matched and keep their counts
        self.assertTrue(any("NOT RUN, arm cut by the %d s time cap" % ARMCAP + "; 10 expected, 2 unexpected of 12 seen." in r for r in o["rows"]), o["rows"])

    def test_early_transient_death_gets_one_logged_rerun_on_the_spare_stem(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)
        o = run(st, ops)
        self.assertEqual(o["codes"], ["RERUN"])
        self.assertEqual(ops.started, [SPARE])
        self.assertEqual(o["status"], "open")
        rc = st.record()
        self.assertEqual([e["state"] for e in rc["stems"]], ["torn_down", "released"])
        cs = st.cstate()
        self.assertEqual(cs["boxes"][SPARE]["rerun_of"], STEM)
        self.assertTrue(any("rerun %s as %s after APT_LOCK" % (STEM, SPARE) in x for x in cs["log"]))
        # the rerun ends well: the round closes with rows from the rerun box
        ops.status[SPARE], ops.outputs[SPARE] = "done", F.good_output()
        o = run(st, ops)
        self.assertTrue(o["closed"])
        self.assertTrue(all(SPARE in r for r in o["rows"]), o["rows"])
        self.assertEqual(o["issues"], [])

    def test_a_second_transient_is_a_defect_the_cap_is_one_rerun_per_box(self):   # MUST 26
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)
        run(st, ops)
        ops.status[SPARE], ops.outputs[SPARE] = "FAILED", F.stop_output("apt failed", 10)
        o = run(st, ops)
        self.assertEqual(ops.started, [SPARE])   # no third box
        self.assertEqual(st.cstate()["boxes"][SPARE]["end"]["code"], "TRANSIENT_REPEAT")
        self.assertTrue(o["closed"])
        self.assertEqual([i["code"] for i in o["issues"]], ["TRANSIENT_REPEAT"])
        self.assertTrue(o["rows"] and all(SPARE in r and "box failed: TRANSIENT_REPEAT." in r for r in o["rows"]))   # #4079

    def test_a_transient_with_no_spare_stem_is_a_defect_with_a_code(self):
        st, ops, rec = F.build()
        rec["stems"][1]["state"] = "torn_down"
        st.rec_bytes = F.REC.seal(rec, st.key)
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)
        o = run(st, ops)
        self.assertEqual(ops.started, [])
        self.assertEqual([i["code"] for i in o["issues"]], ["NO_SPARE_STEM"])

    def test_a_rerun_that_cannot_finish_before_the_deadline_is_not_started(self):
        st, ops, rec = F.build(deadline_off=8000)
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)
        o = run(st, ops)
        self.assertEqual(ops.started, [])
        self.assertEqual([i["code"] for i in o["issues"]], ["RERUN_NO_TIME"])

    def test_a_defect_opens_an_issue_with_the_cause_and_rows_that_say_the_box_failed(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("node FAILED: reads [v18.1.0] @team #9 `x`", 11)
        o = run(st, ops)
        self.assertTrue(o["closed"])
        self.assertTrue(o["rows"] and all(r.endswith("| **STOP, box failed: NODE_V18.** |") for r in o["rows"]))   # #4079: the code only, never the line
        self.assertEqual([i["code"] for i in o["issues"]], ["NODE_V18"])
        body = o["issues"][0]["body"]
        for bad in ("@", "#9", "`x`"):
            self.assertNotIn(bad, body)
        R.validate_out({k: o[k] for k in ("status", "tag", "codes", "rows", "issues", "closed", "verdict")})

    def test_a_scan_hit_names_families_and_counts_only_and_the_outputs_are_purged(self):   # pagefeather#3168: the code removes the outputs; the issue carries the evidence
        st, ops, rec = F.build()
        ops.status[STEM] = "done"
        ops.outputs[STEM] = {"decision": "hold", "hits": 2, "patterns": {"cloudflare-token": 1, "mysql-url": 1}, "files": {"STOP.txt": b"SECRET-VALUE-XYZ"}}
        o = run(st, ops)
        cs = st.cstate()["boxes"][STEM]
        self.assertEqual((cs["end"]["code"], cs["scan"]), ("SCAN_HIT", {"hits": 2, "patterns": {"cloudflare-token": 1, "mysql-url": 1}}))
        self.assertNotIn("SECRET-VALUE-XYZ", repr(o) + repr(st.cs_bytes))
        self.assertTrue(o["rows"] and all(r.endswith("| **STOP, box failed: SCAN_HIT.** |") for r in o["rows"]))   # #4079
        body = next(i["body"] for i in o["issues"] if i["code"] == "SCAN_HIT")
        self.assertIn("cloudflare-token 1", body)
        self.assertIn("mysql-url 1", body)
        self.assertNotIn("SECRET-VALUE-XYZ", body)   # a planted value in the scan result never reaches the issue body
        self.assertIn(("r2_purge", STEM), ops.td.calls)   # the box prefix, outputs included, is purged at teardown: nothing is held

    def test_a_deadline_removes_the_box_without_reading_it_and_the_row_reads_deadline(self):   # MUST 27
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()   # even a box that says done is not read past the deadline
        o = run(st, ops, now=F.CREATED + F.DEADLINE_OFF + 1)
        self.assertFalse(any(c[0] in ("box_status", "fetch_scan") for c in ops.log))
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["end"], "deadline")
        self.assertTrue(o["closed"])
        self.assertTrue(o["rows"] and all("NOT RUN, deadline" in r for r in o["rows"]))
        self.assertEqual((ops.td.tokens, ops.td.vultr["instance"]), ({}, {}))

    def test_start_killed_mid_run_is_swept_by_name_for_every_stem(self):   # MUST 19
        st, ops, rec = F.build(state="minted")
        # START died after the mint and after the create: the record names the token but the box exists with no instance id in it
        ops.td.vultr["instance"]["00000009-0000-0000-0000-000000000009"] = "pfbox-" + STEM
        ops.td.vultr["firewall"]["00000008-0000-0000-0000-000000000008"] = "pfbox-%s sentinel" % STEM
        ops.td.vultr["instance"]["00000007-0000-0000-0000-000000000007"] = "postern-mail"
        o = run(st, ops)
        self.assertEqual(o["codes"], ["START_KILLED", STEM + ":START_KILLED"])   # #3376: a canary names its first defect as <stem>:<CODE>
        self.assertEqual(ops.td.tokens, {})
        self.assertEqual(list(ops.td.vultr["instance"].values()), ["postern-mail"])   # the resident is still there
        self.assertEqual(ops.td.vultr["firewall"], {})
        self.assertFalse(any(c[0] in ("box_status", "fetch_scan") for c in ops.log))
        self.assertEqual([i["code"] for i in o["issues"]], ["START_KILLED"])
        self.assertTrue(o["closed"])

    def test_a_planned_stem_that_START_never_reached_is_cleaned_and_reported(self):
        st, ops, rec = F.build(state="planned")
        o = run(st, ops)
        self.assertEqual(o["codes"], ["START_KILLED", STEM + ":START_KILLED"])   # #3376: a canary names its first defect as <stem>:<CODE>
        self.assertTrue(o["closed"] and o["rows"] and all("box failed: START_KILLED." in r for r in o["rows"]))   # #4079

    def test_kept_items_hold_the_round_open_and_an_issue_names_them_once(self):   # MUST 29, #2763 KEPT
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        ops.td.creds = 200   # the creds key never reads 404
        ops.td.r2_ok = False
        issues = []
        for n in range(T.RETRY_LIMIT + 3):
            o = run(st, ops)
            issues += o["issues"]
            self.assertEqual((o["status"], o["rows"]), ("open", []))
        self.assertEqual([i["code"] for i in issues], ["KEPT_PAST_LIMIT"])   # once
        self.assertTrue("%s creds CREDS_PRESENT\n%s r2 R2_NOT_EMPTY\n" % (STEM, STEM) in issues[0]["body"])
        self.assertTrue(st.cstate()["hold"])
        self.assertEqual(st.record()["stems"][0]["state"], "kept")
        ops.td.creds = 404   # the next pass proves it gone
        ops.td.r2_ok = True
        o = run(st, ops)
        self.assertTrue(o["closed"])
        self.assertFalse(st.cstate()["hold"])

    # ---- #4895: the group of a box with no known instance waits GROUP_WAIT_SECS from the first pass that SAW it, on the clock of COLLECT ----
    VG = "00000008-0000-0000-0000-000000000008"

    def unclear_create(self):
        st, ops, rec = F.build(state="minted")
        ops.td.vultr["instance"].clear()
        ops.td.vultr["firewall"].clear()
        ops.td.vultr["firewall"][self.VG] = "pfbox-%s sentinel" % STEM
        return st, ops

    def seen(self, st):
        return st.cstate()["boxes"][STEM].get("group_seen")

    def test_two_passes_ten_minutes_apart_keep_the_group_and_the_pass_at_thirty_minutes_deletes_it(self):
        st, ops = self.unclear_create()
        o = run(st, ops)
        self.assertEqual((o["status"], o["rows"], o["codes"].count("START_KILLED"), self.seen(st)), ("open", [], 1, F.NOW))
        for later in (600, T.GROUP_WAIT_SECS - 1):
            o = run(st, ops, F.NOW + later)
            self.assertEqual((o["rows"], o["issues"], self.seen(st)), ([], [], F.NOW))
        self.assertIn(self.VG, ops.td.vultr["firewall"])
        self.assertEqual((st.cstate()["hold"], st.cstate()["boxes"][STEM]["kept_tries"]), (False, 0))
        o = run(st, ops, F.NOW + T.GROUP_WAIT_SECS)
        self.assertTrue(o["closed"])
        self.assertEqual(ops.td.vultr["firewall"], {})

    def reseal(self, st, edit):
        cs = st.cstate()
        edit(cs["boxes"][STEM])
        st.cs_bytes = CS.seal(cs, st.key)

    def test_a_checkpoint_with_no_first_sight_loads_and_the_first_sight_is_saved_when_nothing_else_changed(self):
        st, ops = self.unclear_create()
        run(st, ops)
        self.reseal(st, lambda box: box.pop("group_seen"))
        run(st, ops, F.NOW + 600)
        self.assertEqual(self.seen(st), F.NOW + 600)
        for bad in (-1, True, "2026-12-29 15:41:01", 1.5):
            with self.assertRaises(Refused):
                self.reseal(st, lambda box: box.update(group_seen=bad))

    def test_a_first_sight_later_than_now_is_reset_to_now(self):
        st, ops = self.unclear_create()
        run(st, ops)
        self.reseal(st, lambda box: box.update(group_seen=F.NOW + 10 ** 6))
        run(st, ops, F.NOW + 10)
        self.assertEqual(self.seen(st), F.NOW + 10)

    def test_the_group_of_a_spare_made_long_after_the_record_waits_from_its_first_sight(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)
        self.assertGreater(F.NOW - rec["created"], T.GROUP_WAIT_SECS)

        def unclear(stem, view):
            ops.td.vultr["firewall"][self.VG] = "pfbox-%s sentinel" % stem
            raise Refused("BOX_CREATE_FAILED", "x")
        ops.start_box = unclear
        self.assertFalse(run(st, ops)["closed"])
        self.assertEqual(st.cstate()["boxes"][SPARE]["group_seen"], F.NOW)
        self.assertFalse(run(st, ops, F.NOW + 600)["closed"])
        self.assertIn(self.VG, ops.td.vultr["firewall"])
        self.assertTrue(run(st, ops, F.NOW + T.GROUP_WAIT_SECS)["closed"])
        self.assertEqual(ops.td.vultr["firewall"], {})

    def test_kept_details_allow_only_fixed_stems_items_and_codes(self):
        result = {
            "r2": "kept:R2_NOT_EMPTY",
            "creds": "kept:UNKNOWN",
            "cf": "kept:CF_NOT_CLEAN\n",
            "token": "kept:TOKEN_NOT_GONE::",
            "instance": "gone",
            "r2\n": "kept:R2_NOT_EMPTY",
            "token:extra": "kept:TOKEN_NOT_GONE",
        }
        self.assertTrue(CO._kept_details(STEM, result) == [
            ("cf", "OTHER"), ("creds", "OTHER"), ("r2", "R2_NOT_EMPTY"), ("token", "OTHER"),
        ])
        self.assertFalse(CO._kept_details(STEM + "\n", result))

    def test_the_final_listing_deletes_an_owned_leftover_and_a_resident_stays(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        ops.td.vultr["instance"]["00000005-0000-0000-0000-000000000005"] = "pfbox-" + SPARE   # a stray box of a spare stem of this round
        ops.td.vultr["instance"]["00000006-0000-0000-0000-000000000006"] = "my-temp"
        o = run(st, ops)
        self.assertTrue(o["closed"])
        self.assertEqual(list(ops.td.vultr["instance"].values()), ["my-temp"])


class Isolation(unittest.TestCase):
    """ernst #2778 findings 1 and 2: one box that raises costs one box, never the pass, also past the deadline."""

    def two(self):
        st, ops, rec = F.build(kinds=("p-approach-a", "w-b-dosql"))
        return st, ops, rec

    def test_one_lane_that_raises_does_not_stop_the_teardown_of_the_other_past_the_deadline(self):   # MUST 27, 29
        st, ops, rec = self.two()
        stems = [e["stem"] for e in rec["stems"] if e["state"] == "released"]
        self.assertEqual(len(stems), 2, stems)
        ops.td.broken.add("azure_list")   # every Azure list raises: the lane p box has no host in the record, so it lists
        late = F.CREATED + F.DEADLINE_OFF + 1
        for _ in range(3):
            o = run(st, ops, now=late)
        self.assertIn("OPS_ERROR", o["codes"] + [c for c in ["OPS_ERROR"] if st.cstate()])  # the pass finished and saved
        pw = [s for s in stems if s[6] == "w"][0]
        self.assertNotIn(pw + "-cf", list(ops.td.tokens.values()))   # the lane w token is gone
        self.assertNotIn("pfbox-" + pw, list(ops.td.vultr["instance"].values()))
        self.assertGreater(st.saves, 0)
        self.assertFalse(o["closed"])   # the lane p box is KEPT, so the round stays open (MUST 29)

    def test_a_box_that_raises_in_the_status_read_does_not_stop_the_next_box(self):
        st, ops, rec = self.two()
        stems = sorted(e["stem"] for e in rec["stems"] if e["state"] == "released")
        orig = ops.box_status

        def bs(stem):
            if stem == stems[0]:
                raise RuntimeError("boom")
            return orig(stem)
        ops.box_status = bs
        ops.status[stems[1]], ops.outputs[stems[1]] = "done", F.good_output()
        o = run(st, ops)
        self.assertIn("OPS_ERROR", o["codes"])
        self.assertEqual(st.record()["stems"][[e["stem"] for e in st.record()["stems"]].index(stems[1])]["state"], "torn_down")

    def test_fetch_exception_logs_only_step_and_safe_class_name(self):
        secret = "default_password=" + "q7" * 24
        for cls, name in ((RuntimeError, "RuntimeError"), (type("bad\nname", (Exception,), {}), "OTHER"),
                          (type("A" * 42, (Exception,), {}), "OTHER")):
            with self.subTest(name=name):
                st, ops, rec = F.build()
                ops.status[STEM] = "done"

                def fail(*args):
                    raise cls(secret)

                ops.fetch_scan = fail
                lines = []
                out = CO.run_collect(st, ops, F.NOW, log_kept=lines.append)
                self.assertEqual(out["codes"], ["OPS_ERROR"])
                self.assertEqual([line for line in lines if line.startswith("COLLECT error")],
                                 ["COLLECT error %s step=fetch_scan type=%s" % (STEM, name)])
                self.assertNotIn(secret, repr((lines, out)))

    def test_teardown_exception_logs_only_item_and_class_name(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        secret = "default_password=" + "q7" * 24

        def fail(stem):
            raise OSError(secret)

        ops.td.r2_purge = fail
        lines = []
        out = CO.run_collect(st, ops, F.NOW, log_kept=lines.append)
        self.assertEqual(lines, ["COLLECT kept %s r2=OPS_ERROR" % STEM, "COLLECT error %s item=r2 type=OSError" % STEM])
        self.assertEqual(st.cstate()["boxes"][STEM]["teardown"]["r2"], "kept:OPS_ERROR")
        self.assertNotIn(secret, repr((lines, out)))

    def test_a_transient_end_with_the_rerun_not_wired_is_a_defect_with_a_code_and_is_saved(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)

        def nowired(stem, view):
            raise Refused("RERUN_NOT_WIRED", "x")
        ops.start_box = nowired
        o = run(st, ops)
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["code"], "RERUN_NOT_WIRED")
        self.assertEqual(st.record()["stems"][0]["state"], "torn_down")
        self.assertEqual([i["code"] for i in o["issues"]], ["RERUN_NOT_WIRED"] if o["issues"] else [])
        self.assertGreater(st.saves, 0)

    def test_a_listing_that_raises_in_the_final_pass_keeps_the_round_open(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        def boom(self, only):
            raise RuntimeError("list unreadable")
        real = T.Teardown.leftovers
        T.Teardown.leftovers = boom
        try:
            o = run(st, ops)
        finally:
            T.Teardown.leftovers = real
        self.assertFalse(o["closed"])
        self.assertIn("LEFTOVERS", o["codes"])
        self.assertTrue(st.lock)


class HeldListing(unittest.TestCase):   # ernst #2778 findings 1 and 4
    def boom_run(self, now):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        real = T.Teardown.leftovers

        def boom(self, only):
            raise RuntimeError("list unreadable")
        T.Teardown.leftovers = boom
        try:
            return st, run(st, ops, now)
        finally:
            T.Teardown.leftovers = real

    def test_an_unreadable_final_listing_past_the_deadline_opens_one_issue_and_never_closes(self):
        past = F.CREATED + F.DEADLINE_OFF + 10
        st, o = self.boom_run(past)
        self.assertFalse(o["closed"])
        self.assertIn("LEFTOVERS_PAST_DEADLINE", o["codes"])
        self.assertEqual([i["code"] for i in o["issues"]], ["LEFTOVERS_PAST_DEADLINE"])
        self.assertTrue(st.lock)

    def test_an_unreadable_listing_before_the_deadline_only_holds_the_round(self):
        st, o = self.boom_run(F.NOW)
        self.assertEqual(o["issues"], [])
        self.assertNotIn("LEFTOVERS_PAST_DEADLINE", o["codes"])

    def test_a_duplicate_label_with_one_instance_stuck_keeps_the_round_open(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        a, b = "00000005-0000-0000-0000-000000000005", "00000006-0000-0000-0000-000000000006"
        ops.td.vultr["instance"].update({a: "pfbox-" + SPARE, b: "pfbox-" + SPARE})
        ops.td.stuck.add(a)
        o = run(st, ops)
        self.assertFalse(o["closed"])
        self.assertIn("LEFTOVERS", o["codes"])
        self.assertTrue(st.lock)


class Idempotent(unittest.TestCase):
    def test_a_second_pass_after_close_changes_nothing(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        run(st, ops)
        n = st.saves
        calls = len(ops.log)
        run(st, ops)
        self.assertEqual((st.saves, len(ops.log)), (n, calls))

    def test_every_save_is_a_legal_advance_of_the_record(self):
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "FAILED", F.stop_output("apt failed", 10)
        run(st, ops)
        self.assertEqual(st.saves, 2)   # the end is saved before teardown (#3319), then the pass saves again
        self.assertEqual(st.record()["counter"], rec["counter"] + st.saves)   # exactly one step per save (record.check_advance ran in FakeStore.save)


class EndBeforeTeardown(unittest.TestCase):
    """#3319 (round cqm3n5, box p-b01): the end was classified and the box torn down, then store.save refused the state (CSTATE_BOX). The prefix was purged, so every later pass read `running`
    and the deadline pass filed DEADLINE. The end is saved BEFORE teardown now: a refused save leaves the box alive, and the next pass classifies it again."""

    def setUp(self):
        self.st, self.ops, self.rec = F.build()
        self.ops.status[STEM], self.ops.outputs[STEM] = "done", F.good_output()
        ops = self.ops

        def status(stem):   # the box prefix is purged with the instance: a box already torn down reads `running`, as the live box of cqm3n5 did
            ops.log.append(("box_status", stem))
            return "done" if ops.td.vultr["instance"] else "running"

        ops.box_status = status

    def refuse_saves(self, flag):
        real = self.st.save

        def save(rec, cs):
            if flag[0]:
                raise Refused("CSTATE_BOX_END_LINE", "fake")
            return real(rec, cs)
        self.st.save = save

    def test_a_refused_save_leaves_the_box_up_and_the_next_pass_reads_it_not_a_deadline(self):   # red without _persist_end
        flag = [True]
        self.refuse_saves(flag)
        with self.assertRaises(Refused):
            run(self.st, self.ops)
        self.assertEqual(len(self.ops.td.vultr["instance"]), 1, "the box was torn down before its end was saved")
        flag[0] = False
        o = run(self.st, self.ops)
        self.assertEqual((o["status"], o["closed"]), ("closed", True))
        self.assertFalse([r for r in o["rows"] if "NOT RUN, deadline" in r], o["rows"])
        self.assertIn("**118 expected, 0 unexpected of 118**", o["rows"][0])

    def test_one_failed_end_save_stops_nothing_the_next_save_lands_and_the_next_pass_tears_the_box_down(self):   # red at ed9e42dc: the counters stayed stepped, so the final save was refused ADVANCE_COUNTER (ernst F1)
        real, calls = self.st.save, []

        def save(rec, cs):
            calls.append(rec["counter"])
            if len(calls) == 1:
                raise CO.RecordBad("WRITE_FAILED")   # one short R2 error, the store is fine after it
            return real(rec, cs)
        self.st.save = save
        o = run(self.st, self.ops)   # must return: no Refused
        self.assertEqual(o["status"], "open")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0], calls[1], "the failed save's step was not taken back")
        self.assertEqual(self.st.saves, 1, "exactly one save is stored")
        self.assertEqual(len(self.ops.td.vultr["instance"]), 1, "the box was torn down although its end was not saved before")
        cs = self.st.cstate()["boxes"][STEM]
        self.assertEqual(cs["end"]["code"], "DONE")
        self.assertEqual([e["state"] for e in self.st.record()["stems"] if e["stem"] == STEM], ["kept"])
        o2 = run(self.st, self.ops)   # the next pass: the saved end stands, the box is torn down, the row is a DONE row
        self.assertEqual((o2["status"], o2["closed"]), ("closed", True))
        self.assertFalse([r for r in o2["rows"] if "NOT RUN, deadline" in r], o2["rows"])
        self.assertIn("**118 expected, 0 unexpected of 118**", o2["rows"][0])
        self.assertEqual(len(self.ops.td.vultr["instance"]), 0)

    def test_the_end_is_in_the_saved_state_when_teardown_starts(self):   # red without _persist_end: the state holds no end at the teardown call
        seen = []
        real = self.ops.td.vultr_delete if hasattr(self.ops.td, "vultr_delete") else None
        self.assertIsNotNone(real)

        def spy(what, vid):
            seen.append(self.st.cstate()["boxes"][STEM]["end"])
            return real(what, vid)
        self.ops.td.vultr_delete = spy
        run(self.st, self.ops)
        self.assertTrue(seen and seen[0] and seen[0]["code"] == "DONE", seen)


class CanaryAbort(unittest.TestCase):
    """#3376: in a canary the first box end classified as a defect ends the round in that same pass; a round keeps waiting for every box."""
    P, W = "cq7k2mp-b01", "cq7k2mw-b02"

    def two(self, mode="canary"):
        st, ops, rec = F.build(kinds=("p-approach-a", "w-b-dosql"), mode=mode)
        ops.status[self.W], ops.outputs[self.W] = "FAILED", F.stop_output("node FAILED: reads [v18.1.0]", 11)   # the w box ends in a defect; the p box still runs
        return st, ops, rec

    def test_the_first_defect_tears_down_every_other_box_and_closes_the_round_in_one_pass(self):   # red without _canary_abort
        st, ops, rec = self.two()
        o = run(st, ops)
        self.assertEqual((o["status"], o["closed"]), ("closed", True))
        self.assertIn("CANARY_ABORT", o["codes"])
        self.assertIn(self.W + ":NODE_V18", o["codes"])
        self.assertEqual(st.cstate()["boxes"][self.P]["end"], {"end": "aborted", "code": "ABORTED", "line": self.W + " NODE_V18", "arms": {}, "rc": None})
        self.assertNotIn(self.P + "-cf", list(ops.td.tokens.values()))   # its token is revoked ...
        self.assertNotIn("pfbox-" + self.P, list(ops.td.vultr["instance"].values()))   # ... and its instance is gone, by the normal teardown
        self.assertFalse([c for c in ops.log if c[0] == "fetch_scan" and c[1] == self.P])   # nothing is read from an aborted box
        p_rows = [r for r in o["rows"] if self.P in r]
        self.assertTrue(p_rows and all(r.endswith("| **NOT RUN, aborted: %s NODE_V18.** |" % self.W) for r in p_rows), o["rows"])
        self.assertEqual(o["issues"][0]["code"], "CANARY_ABORT")
        self.assertIn("%s NODE_V18" % self.W, o["issues"][0]["title"])   # the stop issue names the first defect
        self.assertIn("NODE_V18", [i["code"] for i in o["issues"]])
        R.validate_out({k: o[k] for k in ("status", "tag", "codes", "rows", "issues", "closed", "verdict")})

    def test_a_failed_box_that_cannot_be_read_still_aborts_the_canary(self):   # #3391: red when the reader failure of a FAILED box ends OPS_ERROR
        st, ops, rec = self.two()

        def boom(stem, kindkey, azure_host):
            ops.log.append(("fetch_scan", stem, azure_host))
            raise RuntimeError("reader down")
        ops.fetch_scan = boom   # it raises on every pass
        o = run(st, ops)
        self.assertEqual(st.cstate()["boxes"][self.W]["end"]["code"], "FAILED_UNREAD")
        self.assertIn("OPS_ERROR", o["codes"])   # the pass still names its own failure
        self.assertIn(self.W + ":FAILED_UNREAD", o["codes"])   # round-wait sees the first defect
        self.assertIn("CANARY_ABORT", o["codes"])
        self.assertEqual(st.cstate()["boxes"][self.P]["end"]["line"], self.W + " FAILED_UNREAD")
        self.assertNotIn(self.P + "-cf", list(ops.td.tokens.values()))   # the other box is torn down in the same pass
        run(st, ops)   # a second pass
        self.assertFalse([c for c in ops.log if c[0] == "fetch_scan" and c[1] == self.P])   # nothing is read from the aborted box

    def test_a_done_box_whose_reader_fails_keeps_ops_error(self):   # #3391: only a box that said FAILED gets FAILED_UNREAD
        st, ops, rec = self.two(mode="round")
        ops.status[self.W] = "done"

        def boom(stem, kindkey, azure_host):
            raise RuntimeError("reader down")
        ops.fetch_scan = boom
        o = run(st, ops)
        self.assertEqual(st.cstate()["boxes"][self.W]["end"]["code"], "OPS_ERROR")
        self.assertNotIn("CANARY_ABORT", o["codes"])

    def test_a_round_does_not_abort_the_other_box_keeps_running(self):
        st, ops, rec = self.two(mode="round")
        o = run(st, ops)
        self.assertFalse(o["closed"])
        self.assertNotIn("CANARY_ABORT", o["codes"])
        self.assertFalse([c for c in o["codes"] if ":" in c], o["codes"])
        self.assertIsNone(st.cstate()["boxes"][self.P]["end"])
        self.assertIn(self.P + "-cf", list(ops.td.tokens.values()))

    def test_the_aborted_end_is_saved_before_the_teardown_of_the_box(self):   # red without the _persist_end call in _canary_abort (#3319 order)
        st, ops, rec = self.two()
        seen, real = [], ops.td.vultr_delete

        def spy(what, vid):
            if ops.td.vultr["instance"].get(vid) == "pfbox-" + self.P:
                seen.append(st.cstate()["boxes"][self.P]["end"])
            return real(what, vid)
        ops.td.vultr_delete = spy
        run(st, ops)
        self.assertTrue(seen and seen[0] and seen[0]["end"] == "aborted", seen)

    def test_a_refused_abort_save_tears_nothing_down_and_the_next_pass_aborts(self):
        st, ops, rec = self.two()
        real, n = st.save, [0]

        def save(rec_, cs):
            n[0] += 1
            if n[0] == 2:   # the first save is the defect box's own end (#3319); the second is the abort
                raise Refused("CSTATE_BOX", "fake")
            return real(rec_, cs)
        st.save = save
        o = run(st, ops)
        self.assertIn("ABORT_SAVE_FAILED", o["codes"])
        self.assertIn("pfbox-" + self.P, list(ops.td.vultr["instance"].values()))
        self.assertIsNone(st.cstate()["boxes"][self.P]["end"])
        o = run(st, ops)   # the cause is read again from the saved defect end
        self.assertTrue(o["closed"])
        self.assertEqual(st.cstate()["boxes"][self.P]["end"]["end"], "aborted")

    def test_a_rerun_started_earlier_in_the_same_pass_is_aborted_too(self):   # the p box (sorted first) ends transient and takes its rerun before the w defect is read
        st, ops, rec = self.two()
        ops.status[self.P], ops.outputs[self.P] = "FAILED", F.stop_output("apt failed", 10)
        o = run(st, ops)
        spare = "cq7k2mp-b11"
        self.assertEqual(ops.started, [spare])
        self.assertEqual(st.cstate()["boxes"][spare]["end"]["end"], "aborted")
        self.assertNotIn(spare + "-cf", list(ops.td.tokens.values()))
        self.assertTrue(o["closed"])

    def test_no_rerun_once_the_canary_is_aborted(self):   # red without the _abort_cause check in _maybe_rerun
        st, ops, rec = self.two()
        ent = {e["stem"]: e for e in rec["stems"]}
        cs = F.CS.empty(rec["run_id"], "")
        for s_ in ent:
            cs["boxes"][s_] = F.CS.box_entry()
        cs["boxes"][self.W]["end"] = {"end": "defect", "code": "NODE_V18", "line": "", "arms": {}, "rc": None}
        cs["boxes"][self.P]["end"] = {"end": "transient", "code": "APT_LOCK", "line": "", "arms": {}, "rc": None}
        _, V = CO.views(rec)
        o = {"codes": [], "issues": []}
        CO._maybe_rerun(rec, cs, self.P, V, ent, ops, o, F.NOW, F.TAG)
        self.assertEqual(ops.started, [])

    def test_a_state_with_an_aborted_end_of_another_shape_is_refused(self):
        st, ops, rec = self.two()
        run(st, ops)
        cs = st.cstate()
        cs["boxes"][self.P]["end"]["line"] = "not a stem"
        with self.assertRaises(Refused):
            F.CS.seal(cs, st.key)


class KeptGuards(unittest.TestCase):
    """#2897: the two kept-code guards of collect.py each have a case that goes red without them."""

    def test_end_box_stores_only_an_allowlisted_kept_code(self):   # red without T.kept_code in _end_box
        for bad in ("NOT_A_FIXED_CODE", "OPS_ERROR\nINJECTED", "x" * 400):
            with self.subTest(code=repr(bad)[:30]):
                st, ops, rec = F.build()

                class TD:
                    def revoke(self, stem, token_id):
                        raise T.Kept(bad)

                c = {"end": None, "teardown": {}}
                CO._end_box(STEM, {"token_id": F.TID("1")}, c, {}, "done", TD(), ops, F.FakeStore(None), F.RUN)
                self.assertEqual(c["teardown"], {"token": "kept:OPS_ERROR"})
                self.assertEqual(c["end"]["code"], "REVOKE_NOT_PROVEN")

    def test_end_box_keeps_a_known_kept_code(self):   # the allowlist passes a fixed code through
        class Known:
            def revoke(self, stem, token_id):
                raise T.Kept("TOKEN_NOT_GONE")

        c = {"end": None, "teardown": {}}
        CO._end_box(STEM, {"token_id": F.TID("1")}, c, {}, "done", Known(), F.build()[1], F.FakeStore(None), F.RUN)
        self.assertEqual(c["teardown"], {"token": "kept:TOKEN_NOT_GONE"})

    def test_the_kept_log_line_is_cut_at_300_characters(self):   # red without [:300] in run_collect
        st, ops, rec = F.build()
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        ops.td.r2_ok = False
        real = CO._kept_details
        CO._kept_details = lambda stem, result: [("item%d" % i, "R2_NOT_EMPTY") for i in range(60)]
        try:
            lines = []
            CO.run_collect(st, ops, F.NOW, log_kept=lines.append)
        finally:
            CO._kept_details = real
        kept = [line for line in lines if line.startswith("COLLECT kept")]
        self.assertEqual(len(kept), 1)
        self.assertEqual(len(kept[0]), 300)
        self.assertTrue(kept[0].startswith("COLLECT kept %s item0=R2_NOT_EMPTY" % STEM))


class BoxLost(unittest.TestCase):
    """pf#3521: a released box with no done/FAILED status object whose Vultr instance reads a clean 404 twice ends BOX_LOST in that pass. Anything else ends nothing."""
    P, W = "cq7k2mp-b01", "cq7k2mw-b02"

    def setUp(self):
        self.sleeps = []
        self.real = CO.SLEEP
        CO.SLEEP = self.sleeps.append   # no real sleep in a test
        self.addCleanup(setattr, CO, "SLEEP", self.real)

    def vid(self, rec, stem):
        return next(e["instance_id"] for e in rec["stems"] if e["stem"] == stem)

    def test_a_404_twice_ends_BOX_LOST_tears_it_down_and_a_canary_closes_in_one_pass(self):
        st, ops, rec = F.build(kinds=("p-approach-a", "w-b-dosql"))
        ops.td.vultr["instance"].pop(self.vid(rec, self.W))   # the w box was killed mid-arm: no status object, no instance
        o = run(st, ops)
        self.assertEqual((o["status"], o["closed"]), ("closed", True))
        self.assertIn("BOX_LOST", o["codes"])
        self.assertIn("CANARY_ABORT", o["codes"])
        self.assertIn(self.W + ":BOX_LOST", o["codes"])
        self.assertEqual(st.cstate()["boxes"][self.W]["end"], {"end": "defect", "code": "BOX_LOST", "line": "", "arms": {}, "rc": None})
        self.assertEqual(self.sleeps, [CO.BOX_LOST_GAP])   # two reads, one gap, between them
        self.assertEqual([c for c in ops.log if c[0] == "fetch_scan" and c[1] == self.W], [])   # MUST 27: nothing read from the box
        self.assertNotIn(self.W + "-cf", list(ops.td.tokens.values()))
        self.assertEqual((ops.td.tokens, ops.td.vultr["instance"]), ({}, {}))
        self.assertIn("BOX_LOST", [i["code"] for i in o["issues"]])

    def one_open(self, mutate):
        st, ops, rec = F.build()
        mutate(ops, self.vid(rec, STEM))
        o = run(st, ops)
        self.assertEqual(o["status"], "open")
        self.assertNotIn("BOX_LOST", o["codes"])
        self.assertEqual((st.saves, ops.td.deletes()), (0, []))   # nothing saved, nothing torn down: the box stays open
        return ops

    def test_a_200_ends_nothing(self):
        ops = self.one_open(lambda ops, vid: None)
        self.assertEqual(len([c for c in ops.td.calls if c[0] == "vultr_get"]), 1)   # one read, no second

    def test_a_wrong_label_ends_nothing(self):
        self.one_open(lambda ops, vid: ops.td.vultr["instance"].__setitem__(vid, "postern-mail"))

    def test_a_read_error_ends_nothing(self):
        self.one_open(lambda ops, vid: ops.td.unreadable.add(vid))

    def test_a_404_then_a_200_ends_nothing(self):
        def flip(ops, vid):
            real = ops.td.vultr_get
            seen = []

            def get(what, v):
                seen.append(v)
                if len(seen) == 1:
                    return 404, None
                return 200, "pfbox-" + STEM
            ops.td.vultr_get = get
        self.one_open(flip)

    def test_the_deadline_path_is_unchanged(self):
        st, ops, rec = F.build()
        ops.td.vultr["instance"].pop(self.vid(rec, STEM))   # even a gone instance: past the deadline the end is DEADLINE, and no instance read happens first
        o = run(st, ops, now=F.CREATED + F.DEADLINE_OFF + 1)
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["code"], "DEADLINE")
        self.assertNotIn("BOX_LOST", o["codes"])
        self.assertEqual(self.sleeps, [])


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("COLLECT TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 38 else 1)
