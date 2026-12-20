"""pagefeather#3422: the COLLECT sweep empties an OWNED R2 bucket (after check_delete), then deletes it and reads it back 404. Offline; every id is fake."""
import unittest
from _h import b, par, B4Case, FakeCF, ok, routes_for, PAID, state

NEW = "wp-wfp-cq7k2mpb01a-media"     # a box bucket of stem cq7k2mp-b01 (the stem without its hyphen, as box-job.sh names it)
STATE = "cq7k2mp-b01-state"
OTHER = "wp-wfp-cq7k2mpb02a-media"   # a sibling box's bucket
OBJ = "/accounts/%s/r2/buckets/%%s/objects" % PAID
LQ = "?per_page=1000"
ITEM = "/accounts/%s/r2/buckets/%%s" % PAID


def objs(*keys):
    return ok([{"key": k, "size": 1} for k in keys])


class Empty(B4Case):
    TAG = "cq7k2m"
    STEM = "cq7k2mp-b01"

    def setUp(self):
        super().setUp()
        self.saved = (b.cf, b.SLEEP, b.R2_EMPTY_PAGES, b.R2_EMPTY_MAX_OBJECTS)
        b.SLEEP = lambda s: None
        self.api, self.lb = self.lead_set()
        b.OWN_IDS = {"own-mint", "own-sweep"}

    def tearDown(self):
        b.cf, b.SLEEP, b.R2_EMPTY_PAGES, b.R2_EMPTY_MAX_OBJECTS = self.saved
        super().tearDown()

    def routes(self, buckets, listing, bucket=NEW):
        """The account with the new buckets, then without the swept one; the object list of `bucket` is a sequence (the last repeats)."""
        r = routes_for(self.api, PAID, None)
        base = self.api["r2"]["buckets"]
        with_new = {"buckets": base + [{"name": n} for n in buckets]}
        r[("GET", b.list_path("r2"))] = [ok(with_new), ok({"buckets": base})]
        for n in buckets:
            r[("GET", b.R2_USAGE_PATH % (PAID, n))] = ok({"objectCount": 5})
        r[("GET", OBJ % bucket + LQ)] = listing
        return r

    def sweep(self, r):
        fc = FakeCF(r)
        b.cf = fc
        return b.diff_and_sweep(need_ps=False, sweep=True, stem=self.STEM), fc

    def test_a_non_empty_owned_bucket_is_emptied_then_deleted_and_read_back_404(self):
        r = self.routes([NEW], [objs("a", "b/c"), ok([])])
        r[("DELETE", OBJ % NEW + "/a")] = ok({})
        r[("DELETE", OBJ % NEW + "/b%2Fc")] = ok({})
        r[("DELETE", ITEM % NEW)] = ok({})
        r[("GET", ITEM % NEW)] = (404, {})
        rep, fc = self.sweep(r)
        self.assertTrue(rep["clean"], rep)
        self.assertEqual(rep["deleted"]["r2 " + NEW], {"delete": 200, "read_back": 404, "gone": True})
        seq = [(c[1], c[2]) for c in fc.calls if c[1] == "DELETE"]
        self.assertEqual(seq, [("DELETE", OBJ % NEW + "/a"), ("DELETE", OBJ % NEW + "/b%2Fc"), ("DELETE", ITEM % NEW)])   # objects first, the bucket last

    def test_an_already_empty_owned_bucket_is_deleted(self):
        r = self.routes([NEW], [ok([])])
        r[("DELETE", ITEM % NEW)] = ok({}); r[("GET", ITEM % NEW)] = (404, {})
        rep, fc = self.sweep(r)
        self.assertTrue(rep["clean"], rep)
        self.assertEqual([c[2] for c in fc.calls if c[1] == "DELETE"], [ITEM % NEW])

    def test_a_not_owned_bucket_is_never_listed_or_emptied(self):
        r = self.routes([OTHER], objs("x"), bucket=OTHER)
        fc = FakeCF(r); b.cf = fc
        rep = b.diff_and_sweep(need_ps=False, sweep=True, stem=self.STEM)
        self.assertNotIn(OTHER, rep["to_delete"].get("r2", []))
        self.assertFalse([c for c in fc.calls if "/objects" in c[2] or c[1] == "DELETE"], fc.calls)

    def test_the_results_bucket_is_never_emptied(self):
        fc = FakeCF({("GET", OBJ % b.RESULTS_BUCKET + LQ): objs("x")}); b.cf = fc
        with self.assertRaises(b.Refused):
            b.delete_obj("t", "r2", b.RESULTS_BUCKET, b.RESULTS_BUCKET, par.Scope(b.PREFIX, self.STEM, ()), {"names": {"r2": {"resbucket"}}, "ids": {}})
        self.assertEqual(fc.calls, [])

    def test_a_baseline_bucket_is_never_emptied(self):
        fc = FakeCF({("GET", OBJ % "resbucket" + LQ): objs("x")}); b.cf = fc
        with self.assertRaises(b.Refused):
            b.delete_obj("t", "r2", "resbucket", "resbucket", par.Scope(b.PREFIX, self.STEM, ()), {"names": {"r2": {"resbucket"}}, "ids": {}})
        self.assertEqual(fc.calls, [])

    def test_the_page_cap_keeps_the_bucket_and_says_why(self):
        b.R2_EMPTY_PAGES = 2
        r = self.routes([NEW], [objs("a")])   # a list that never empties
        r[("DELETE", OBJ % NEW + "/a")] = ok({})
        rep, fc = self.sweep(r)
        self.assertFalse(rep["clean"])
        self.assertEqual(rep["deleted"]["r2 " + NEW], {"delete": None, "read_back": None, "gone": False, "why": "r2-not-empty"})
        self.assertEqual(len([c for c in fc.calls if c[1] == "DELETE"]), 2)   # two pages, then stop
        self.assertNotIn(("DELETE", ITEM % NEW), [(c[1], c[2]) for c in fc.calls])
        self.assertIn("r2-not-empty", b.baseline_refusal_code(rep).split())

    def test_the_object_cap_stops_mid_page(self):
        b.R2_EMPTY_MAX_OBJECTS = 2
        r = self.routes([NEW], [objs("a", "b", "c", "d")])
        for k in "abcd":
            r[("DELETE", OBJ % NEW + "/" + k)] = ok({})
        rep, fc = self.sweep(r)
        self.assertEqual(len([c for c in fc.calls if c[1] == "DELETE"]), 2)
        self.assertEqual(rep["deleted"]["r2 " + NEW]["why"], "r2-not-empty")

    def test_a_refused_list_is_a_fixed_word_not_a_delete(self):
        r = self.routes([NEW], [(403, {"success": False})])
        rep, fc = self.sweep(r)
        self.assertEqual(rep["deleted"]["r2 " + NEW]["why"], "r2-list-refused")
        self.assertFalse([c for c in fc.calls if c[1] == "DELETE"])
        self.assertIn("r2-list-refused", b.baseline_refusal_code(rep).split())

    def test_a_refused_object_delete_stops_before_the_bucket_delete(self):
        r = self.routes([NEW], [objs("a")])
        r[("DELETE", OBJ % NEW + "/a")] = (403, {})
        rep, fc = self.sweep(r)
        self.assertEqual(rep["deleted"]["r2 " + NEW]["why"], "r2-list-refused")
        self.assertNotIn(("DELETE", ITEM % NEW), [(c[1], c[2]) for c in fc.calls])

    def test_a_list_answer_that_does_not_parse_is_refused(self):
        for bad in (ok({"x": 1}), ok([{"nokey": 1}]), ok("s")):
            b.cf = FakeCF({("GET", OBJ % NEW + LQ): bad})
            self.assertEqual(b.empty_r2_bucket("t", NEW), "r2-list-refused")


if __name__ == "__main__":
    unittest.main()
