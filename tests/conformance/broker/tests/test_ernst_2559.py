"""The fixes for ernst's review of PR #2559 at bf5de808 (pullrequestreview-6342139890), one class per finding. Offline; every id, name and value here is fake.
Each test is red on bf5de808 and green after its fix; the PR body maps finding -> commit -> test."""
import unittest
from _h import b, par, B4Case, FakeCF, ok, state, routes_for, H, PAID

STEM = "mr1214p-b01"
BV = {"names": {"scripts": {"resident"}}, "ids": {}}   # a non-empty baseline view


class F2NoBoxShapeIsClassD(B4Case):
    """Finding 2 (MUST 6): a name of the lane's own prefix with no box shape is judged by nobody at bf5de808 (class b). It must be class (d): left, a halt, never deleted."""
    ODD_P = ("mr1214p-zzz", "mr1214pbanana", "wp-mr1214p-leftover", "mr1214p-b1")

    def scopes(self, prefix, stem):
        others = self.lanes.others(prefix)
        return {"box": par.Scope(prefix, stem, others), "lane": par.Scope(prefix, None, others)}

    def test_a_name_of_the_own_prefix_with_no_box_shape_is_unknown_in_both_scopes(self):
        for where, sc in self.scopes("mr1214p-", STEM).items():
            for n in self.ODD_P:
                self.assertEqual(par.classify(sc, BV, "scripts", n), "unknown", (where, n))
                self.assertFalse(sc.is_declared_other(n), (where, n))
        for where, sc in self.scopes("mr1214w-", "mr1214w-b01").items():
            self.assertEqual(par.classify(sc, BV, "scripts", "mr1214w-zzz"), "unknown", where)

    def test_the_controls_a_sibling_box_and_another_lane_stay_declared(self):
        sc = self.scopes("mr1214p-", STEM)
        self.assertEqual(par.classify(sc["box"], BV, "scripts", "mr1214p-b02-x"), "declared")   # a sibling box of the lane: class (b) in a box scope
        self.assertEqual(par.classify(sc["lane"], BV, "scripts", "mr1214p-b02-x"), "owned")     # the lane-wide scope owns every box shape
        self.assertEqual(par.classify(sc["box"], BV, "scripts", "mr1214w-zzz"), "declared")     # a declared prefix of another lane stays class (b)
        self.assertEqual(par.classify(sc["box"], BV, "scripts", "mr1214l-anything"), "declared")   # and of the declared user (#2549)
        self.assertEqual(par.classify(sc["box"], BV, "scripts", "mr1214p-b01-x"), "owned")

    def sweep(self, stem, extra):
        api, lb = self.lead_set()
        b.OWN_IDS = {"own-mint", "own-sweep"}
        api["scripts"] = api["scripts"] + [{"id": n, "modified_on": "2026-12-14T00:00:00Z", "etag": "e" + n} for n in extra]
        fc = FakeCF(routes_for(api, PAID, None))
        b.cf = fc
        return b.diff_and_sweep(sweep=True, stem=stem), fc

    def test_the_sweep_leaves_them_reports_left_and_is_not_clean(self):
        for stem in (STEM, None):   # the box sweep, and the lane-wide sweep at the broker end (no box live)
            rep, fc = self.sweep(stem, self.ODD_P)
            self.assertEqual(sorted(rep["left"].get("scripts", [])), sorted(self.ODD_P), stem)
            self.assertFalse(rep["declared"].get("scripts"), stem)
            self.assertFalse(rep["clean"], stem)
            self.assertFalse([c for c in fc.calls if c[1] == "DELETE"], stem)

    def test_the_lane_w_sweep_leaves_a_lane_w_name_with_no_box_shape(self):
        self.lane("w")
        rep, fc = self.sweep(None, ("mr1214w-zzz",))
        self.assertEqual(rep["left"].get("scripts"), ["mr1214w-zzz"])
        self.assertFalse(rep["clean"])
        self.assertFalse([c for c in fc.calls if c[1] == "DELETE"])


class F4DeleteGateFailsClosed(B4Case):
    """Finding 4 (MUST 5, 3): delete_obj had a lane-wide default scope and an empty default baseline; the baseline rule of check_delete had no red case (mutant D3b)."""
    KINDS = (("scripts", STEM + "-x"), ("d1", STEM + "-db"), ("r2", STEM + "-bk"), ("kv", STEM + "-kv"), ("hyperdrive", "wp-wfp-" + STEM + "-hd"),
             ("dispatch", STEM), ("queues", STEM + "-q"), ("tokens", STEM + "-cf"))

    def setUp(self):
        super().setUp()
        self.sc = par.Scope(b.PREFIX, STEM, self.lanes.others(b.PREFIX))
        self.read = lambda k, i: dict(self.KINDS)[k]   # the name read by id is the same name: that check passes

    def gate(self, kind, name, base):
        par.check_delete(self.sc, base, kind, name, H("9"), read_name=self.read, own_ids={"own"})

    def test_an_owned_name_in_the_baseline_by_name_or_by_id_is_refused_for_every_kind(self):
        for kind, name in self.KINDS:
            self.gate(kind, name, BV)   # the control: owned, not in the baseline: the gate passes, so the baseline rule below is the only reason for the refusal
            by_name = {"names": {"scripts": {"resident"}, kind: {name}}, "ids": {}}
            by_id = {"names": {"scripts": {"resident"}}, "ids": {kind: {H("9")}}}
            for label, base in (("by name", by_name), ("by id", by_id)):
                with self.assertRaises(b.Refused, msg=(kind, label)):
                    self.gate(kind, name, base)
                b.OWN_IDS = {"own"}
                fc = FakeCF({}); b.cf = fc
                with self.assertRaises(b.Refused, msg=(kind, label, "delete_obj")):
                    b.delete_obj("t", kind, name, H("9"), self.sc, base)
                self.assertFalse([c for c in fc.calls if c[1] == "DELETE"], (kind, label))

    def test_delete_obj_refuses_with_no_scope_no_baseline_or_an_empty_baseline(self):
        b.LIVE.bind("mr1214p-b02")   # ernst's red case: a box is live and no baseline is loaded
        try:
            fc = FakeCF({("DELETE", b.DEL_PATHS["scripts"][0] % (PAID, "mr1214p-b02-x")): ok({})}); b.cf = fc
            for label, args in (("no scope", (None, BV)), ("no baseline", (par.Scope(b.PREFIX, "mr1214p-b02", ()), None)),
                                ("an empty baseline", (par.Scope(b.PREFIX, "mr1214p-b02", ()), {"names": {}, "ids": {}})),
                                ("a lane-wide scope while a box is live", (par.Scope(b.PREFIX, None, ()), BV))):
                with self.assertRaises(b.Refused, msg=label):
                    b.delete_obj("sweep", "scripts", "mr1214p-b02-x", None, *args)
            with self.assertRaises(TypeError):
                b.delete_obj("sweep", "scripts", "mr1214p-b02-x", None)   # no default at all: the arguments are required
            self.assertFalse([c for c in fc.calls if c[1] == "DELETE"])
        finally:
            b.LIVE.unbind()

    def test_check_delete_refuses_no_scope_and_an_empty_or_malformed_baseline(self):
        for base in (None, {}, {"names": {}, "ids": {}}, {"names": [], "ids": {}}):
            with self.assertRaises(b.Refused, msg=base):
                par.check_delete(self.sc, base, "scripts", STEM + "-x")
        with self.assertRaises(b.Refused):
            par.check_delete(None, BV, "scripts", STEM + "-x")


class F6OneZoneLanePerZone(B4Case):
    """Finding 6 (MUST 9): two zone lanes on one zone parsed at bf5de808, so two zone boxes could run on the one test zone at once."""

    def test_two_zone_lanes_on_one_account_are_refused(self):
        o = b.synthetic_lanes_obj("/tmp/mr1214-f6")
        par.parse_lanes(o)   # the control: lane p alone is the zone lane
        o["lanes"]["w"]["zone"] = True
        with self.assertRaises(b.Refused):
            par.parse_lanes(o)

    def test_two_accounts_that_name_the_same_zone_are_refused_too(self):
        o = b.synthetic_lanes_obj("/tmp/mr1214-f6")
        other = "4" * 32
        o["accounts"][other] = {"token_shape": "account", "zone_id": o["accounts"][PAID]["zone_id"]}
        o["lanes"]["w"].update(account=other, zone=True)
        with self.assertRaises(b.Refused):
            par.parse_lanes(o)
        o["accounts"][other]["zone_id"] = "5" * 32   # the control: a zone lane on another zone parses
        par.parse_lanes(o)


if __name__ == "__main__":
    unittest.main()
