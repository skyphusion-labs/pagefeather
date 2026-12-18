"""pagefeather#3097 (ernst TM-CA1216-a3, RULE-FLOOR): the object count of a resident bucket may rise and may not fall. Tests T1 to T7 (T8, the preflight, is in test_preflight.py).
Every case runs the real compare / diff_and_sweep; T1 and T2 also run the real COLLECT ops line (collect_io.BrokerOps.cf_sweep) into the real Teardown._cf_clean. Offline, fake ids."""
import copy, json, os, sys, types, unittest
from _h import b, B4Case, FakeCF, ok, state, make_inv, routes_for, PAID, OUT, mk

RND = os.path.join(os.path.dirname(os.path.dirname(OUT)), "conformance", "round")
sys.path.append(RND)   # appended: the broker's own modules keep their names
import teardown as TD   # noqa: E402
import collect_io as CIO   # noqa: E402

BUCKET = "resbucket"
DECISIVE = ("unreadable", "to_delete", "left", "missing", "modified", "dependent")


class Floor(B4Case):
    TAG = "cq7k2m"
    STEM = "cq7k2mp-b01"

    def world(self, cnt, live, usage=None):
        """A lead dir whose baseline holds `cnt` objects for the resident bucket, and routes where the live usage read answers `live` (or the raw `usage` answer)."""
        api, lb = state(); lb["r2"][BUCKET] = cnt
        self.lead("baseline_%s.json" % b.JOB_ACCT[:8], lb)
        for t in ("mint.tok", "sweep.tok"):
            self.lead(t, t + "-value-0123456789abcdef\n")
        b.OWN_IDS = {"own-mint", "own-sweep"}
        r = routes_for(api, PAID, None)
        r[("GET", b.R2_USAGE_PATH % (PAID, BUCKET))] = usage if usage is not None else ok({"objectCount": live})
        return api, lb, r

    def sweep(self, r, sweep=True):
        b.cf = FakeCF(r)
        return b.diff_and_sweep(need_ps=False, sweep=sweep, stem=self.STEM)

    def cmp(self, cnt, live, usage=None):
        api, lb, r = self.world(cnt, live, usage)
        lbl = b.load_lead_baselines()
        b.cf = FakeCF(r)
        return b.compare(b.inventory("s", "m", lbl), lbl, scope=b.scope_for(self.STEM))

    def collect_clean(self, r):
        """The COLLECT teardown step: the real BrokerOps.cf_sweep (the broker module as `b`) and the real Teardown._cf_clean."""
        b.cf = FakeCF(r)
        ops = types.SimpleNamespace(b=b, lane=lambda stem: None)
        ops.cf_sweep = lambda stem: CIO.BrokerOps.cf_sweep(ops, stem)
        td = TD.Teardown.__new__(TD.Teardown); td.ops = ops; td.details = {}
        self.td = td
        return td._cf_clean(self.STEM)

    # T1 the cqrk03 pattern
    def test_t1_a_rise_is_no_difference_and_the_collect_teardown_closes(self):
        rep = self.cmp(144, 146)
        self.assertEqual((rep["modified"], rep["unreadable"]), ([], []))
        api, lb, r = self.world(144, 146)
        rep = self.sweep(r)
        self.assertTrue(rep["clean"], rep)
        api, lb, r = self.world(144, 146)
        self.assertEqual(self.collect_clean(r), "gone")

    # T2 a box empties a resident bucket
    def test_t2_an_emptied_bucket_is_modified_and_the_collect_teardown_is_kept(self):
        self.assertEqual(self.cmp(144, 0)["modified"], ["r2 resbucket objects 0 (baseline 144)"])
        api, lb, r = self.world(144, 0)
        rep = self.sweep(r)
        self.assertFalse(rep["clean"]); self.assertIn("r2 resbucket objects 0 (baseline 144)", rep["modified"])
        api, lb, r = self.world(144, 0)
        with self.assertRaises(TD.Kept) as c: self.collect_clean(r)
        self.assertEqual(c.exception.code, "CF_NOT_CLEAN")
        self.assertEqual(self.td.details[self.STEM]["cf"], "not-at-baseline modified")

    def test_t2_a_baseline_of_zero_is_never_skipped_for_a_fall_and_never_falls(self):
        self.assertEqual(self.cmp(0, 0)["modified"], [])   # equal at zero: nothing
        self.assertEqual(self.cmp(1, 0)["modified"], ["r2 resbucket objects 0 (baseline 1)"])

    # T3 the edge
    def test_t3_one_below_is_modified_and_equal_is_clean(self):
        self.assertEqual(self.cmp(144, 143)["modified"], ["r2 resbucket objects 143 (baseline 144)"])
        rep = self.cmp(144, 144)
        self.assertEqual((rep["modified"], rep["accepted"]), ([], []))
        api, lb, r = self.world(144, 144)
        self.assertTrue(self.sweep(r)["clean"])

    # T4 the bucket is gone, also when a usage read still gives a count
    def test_t4_a_bucket_not_in_the_list_is_missing_even_with_a_count(self):
        api, lb, r = self.world(3, 5)
        api["r2"] = {"buckets": []}
        r[("GET", b.list_path("r2"))] = ok(api["r2"])
        lbl = b.load_lead_baselines()
        b.cf = FakeCF(r)
        rep = b.compare(b.inventory("s", "m", lbl), lbl, scope=b.scope_for(self.STEM))
        self.assertEqual(rep["missing"].get("r2"), [BUCKET])

    # T5 unreadable stays closed
    def test_t5_a_count_that_cannot_be_read_is_unreadable_never_a_pass(self):
        bad = [(503, {}), ok({}), ok({"objectCount": True}), ok({"objectCount": -1}), ok({"objectCount": "abc"}), ok({"objectCount": None}), ok({"objectCount": 1.5})]
        for cnt in (3, 0):
            for u in bad:
                with self.subTest(cnt=cnt, usage=json.dumps(u)):
                    rep = self.cmp(cnt, None, usage=u)
                    self.assertEqual(rep["unreadable"], ["r2count resbucket"]); self.assertEqual(rep["accepted"], [])
                    api, lb, r = self.world(cnt, None, usage=u)
                    self.assertFalse(self.sweep(r)["clean"])
        self.assertEqual(self.cmp(3, None, usage=ok({"objectCount": "5"}))["accepted"], ["r2 resbucket objects 5 (baseline 3, rose)"])   # a digit string is a count

    # T6 the rise is seen, and is not a verdict
    def test_t6_the_rise_is_in_accepted_only_and_the_log_line_holds_fixed_words(self):
        rep = self.cmp(144, 146)
        self.assertEqual(rep["accepted"], ["r2 resbucket objects 146 (baseline 144, rose)"])
        self.assertNotIn("r2 resbucket objects 146 (baseline 144, rose)", rep["modified"])
        self.assertEqual(self.cmp(144, 144)["accepted"], [])
        api, lb, r = self.world(144, 146)
        rep = self.sweep(r)
        self.assertTrue(rep["clean"]); self.assertIn("r2 resbucket objects 146 (baseline 144, rose)", rep["accepted"])
        logged = open(b.LOG).read()
        self.assertIn("r2-count-rose", logged)
        for needle in (BUCKET, "146", "144"):
            self.assertNotIn(needle, logged)   # MUST 25e: no bucket name and no count in the line

    # T7 no baseline change
    def test_t7_a_baseline_of_the_shape_of_today_loads_unchanged(self):
        api, lb = state()
        want = copy.deepcopy(lb["r2"])
        self.lead("baseline_%s.json" % b.JOB_ACCT[:8], lb)
        self.assertEqual(b.load_lead_baselines()["r2"], want)
        self.assertEqual(want, {BUCKET: 3})   # {name: count}, no new field


if __name__ == "__main__":
    unittest.main()
