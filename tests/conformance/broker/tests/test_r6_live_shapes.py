"""R6 (lead 5, 2026-12-13): live API shapes seen on the first fresh read. rate_plan is an object; a token with no end date has no expires_on key."""
import copy, os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import broker as b
import make_lead_baselines as m


class LiveShapes(unittest.TestCase):
    def sub(self, rp):
        return {"success": True, "result": [{"id": "a" * 32, "rate_plan": rp, "state": "Paid"}], "result_info": {}}

    def test_rate_plan_object_reads_its_id(self):
        self.assertEqual(b.parse_list("subscriptions", 200, self.sub({"id": "workers_paid", "public_name": "Workers Paid"}))["items"], {"workers_paid": "a" * 32})

    def test_rate_plan_string_still_reads(self):
        self.assertEqual(b.parse_list("subscriptions", 200, self.sub("r2_paid"))["items"], {"r2_paid": "a" * 32})

    def test_rate_plan_object_without_id_fails_closed(self):
        self.assertIsNone(b.parse_list("subscriptions", 200, self.sub({"public_name": "x"}))["items"])

    def test_non_string_name_fails_closed_not_typeerror(self):
        for kind in ("scripts", "kv", "tokens", "r2", "hyperdrive"):
            nk = b.LIST_KEYS[kind][0]
            item = {"id": "i"}; item[nk] = {"x": 1}   # the name key last: for scripts it IS "id"
            d = {"success": True, "result": [item], "result_info": {}}
            if kind == "r2":
                d["result"] = {"buckets": d["result"]}
            self.assertIsNone(b.parse_list(kind, 200, d)["items"], kind)

    def test_make_takes_rate_plan_object(self):
        out = {m._field(m._plan(x), "rate_plan", "s") for x in [{"id": "f" * 32, "rate_plan": {"id": "pro"}}]}
        self.assertEqual(out, {"pro"})
        with self.assertRaises(m.Refused):
            m._field(m._plan({"id": "f" * 32, "rate_plan": {"public_name": "pro"}}), "rate_plan", "s")

    def test_make_token_without_expires_on_pins_null(self):
        t = m._tokens([{"id": "c" * 32, "name": "api-token", "policies": []}], "32ce", {})
        self.assertIsNone(t["expires_on"]["c" * 32])
        with self.assertRaises(m.Refused):   # policies are still required
            m._tokens([{"id": "c" * 32, "name": "api-token"}], "32ce", {})


if __name__ == "__main__":
    unittest.main()

