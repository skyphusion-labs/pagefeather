"""pagefeather#3604: the rotation release path of COLLECT. A resident conformance token rotated while a round is open leaves the round baseline stale (old id gone, new id `left`).
broker.apply_token_rotation clears exactly that one pair, only when every accept rule holds; every other difference still holds. Every case runs the real compare / diff_and_sweep.
The shape/cq0c5b-tokens.json fixture is the token block of the real round baseline of cq0c5b and the live token list the lead read at 2026-12-20 (id, name, expires_on, policies only)."""
import copy, json, os, unittest
from _h import b, B4Case, FakeCF, ok, state, make_inv, routes_for, PAID, H, mk

HERE = os.path.dirname(os.path.abspath(__file__))
OLD, NEW = H("1"), H("2")
NAME_OLD, NAME_NEW = "conformance-boxlog-deploy", "conformance-boxlog-deploy-v4"
POL = [{"effect": "allow", "resources": {"com.cloudflare.api.account.x": "*"}, "permission_groups": [{"id": "g"}]}]
POL2 = [{"effect": "allow", "resources": {"com.cloudflare.api.account.x": "*"}, "permission_groups": [{"id": "g2"}]}]
RUN = "run0123456789ab"
ROT = {"v": 1, "run_id": RUN, "kind": "tokens", "old_id": OLD, "new_id": NEW, "new_policies_sha256": mk.pol_hash(POL2)}
DECISIVE = ("unreadable", "to_delete", "left", "missing", "modified", "dependent")


def world(live_extra=(), base_extra=(), old_live=False, new_name=NAME_NEW, new_pol=POL2, drop_new=False):
    """A consistent account whose baseline holds the OLD resident token. The live list holds the NEW token (renamed, new policies) and not the old one."""
    api, lb = state()
    lb["tokens"]["ids"] = lb["tokens"]["ids"] + [OLD] + [i for i, _n, _p in base_extra]
    lb["tokens"]["policies_sha256"][OLD] = mk.pol_hash(POL)
    lb["tokens"]["expires_on"][OLD] = "2027-01-18T00:00:00Z"
    for i, _n, p in base_extra:
        lb["tokens"]["policies_sha256"][i] = mk.pol_hash(p); lb["tokens"]["expires_on"][i] = "2027-01-18T00:00:00Z"
    toks = list(api["tokens"])
    for i, n, p in base_extra:
        toks.append({"id": i, "name": n, "policies": p, "expires_on": "2027-01-18T00:00:00Z"})
    if old_live:
        toks.append({"id": OLD, "name": NAME_OLD, "policies": POL, "expires_on": "2027-01-18T00:00:00Z"})
    if not drop_new:
        toks.append({"id": NEW, "name": new_name, "policies": new_pol, "expires_on": "2027-01-18T00:00:00Z"})
    toks += [{"id": i, "name": n, "policies": p, "expires_on": "2027-01-18T00:00:00Z"} for i, n, p in live_extra]
    api["tokens"] = toks
    return api, lb


class Rotation(B4Case):
    def setUp(self):
        B4Case.setUp(self)
        self._run = b.BOXLOG["run"]
        b.BOXLOG["run"] = RUN   # the run the broker serves (COLLECT: configure_boxlog)

    def tearDown(self):
        b.BOXLOG["run"] = self._run
        B4Case.tearDown(self)

    def cmp(self, api, lb, rot=None, now=1766000000):
        lbl = self.loaded(lb)
        inv = make_inv(api, lb=lb)
        return b.compare(inv, lbl, scope=b.scope_for("mr1214p-b01"), now=now, rotation=rot)

    def held(self, rep):
        return {k: rep[k] for k in DECISIVE if rep[k]}

    def test_without_the_input_the_round_holds_as_before(self):
        api, lb = world()
        self.assertEqual(self.held(self.cmp(api, lb)), {"left": {"tokens": [NAME_NEW]}, "missing": {"tokens": [OLD[:8]]}})

    def test_the_signed_pair_clears_exactly_that_pair_and_logs_id8s_only(self):
        api, lb = world()
        rep = self.cmp(api, lb, dict(ROT))
        self.assertEqual(self.held(rep), {})
        self.assertEqual(rep["accepted"], ["token-rotation %s %s" % (OLD[:8], NEW[:8])])

    # one case per accept rule (each has a mutant in rotation_mutants_test.py)
    def test_rule_a_wrong_kind_holds(self):
        api, lb = world()
        for kind in ("kv", "hyperdrive", "", "Tokens", None):
            with self.subTest(kind=kind):
                self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT, kind=kind)))), ["left", "missing"])

    def test_rule_b_a_name_outside_the_pinned_list_holds(self):
        for nm in ("api-token-rotated", "conformance-evil", "xconformance-boxlog-deploy", "conformance-boxlog-deploy-vX", "conformance-boxlog-deploy-v4-extra", "conformance-boxlog-deploy "):
            api, lb = world(new_name=nm)
            with self.subTest(name=nm):
                self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT)))), ["left", "missing"])
        for nm in b.RESIDENT_TOKEN_NAMES + (NAME_NEW, "conformance-boxlog-kv-v12"):   # the list is the repo's: an accepted name is one of these, with or without -vN
            api, lb = world(new_name=nm)
            with self.subTest(name=nm):
                self.assertEqual(self.held(self.cmp(api, lb, dict(ROT))), {})

    def test_rule_b_the_list_is_repo_code_not_an_input(self):
        api, lb = world(new_name="conformance-evil")
        self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT, names=["conformance-evil"], allowed=["conformance-evil"])))), ["left", "missing"])

    def test_rule_c_an_old_id_still_live_holds(self):
        api, lb = world(old_live=True)
        rep = self.cmp(api, lb, dict(ROT))
        self.assertEqual(self.held(rep), {"left": {"tokens": [NAME_NEW]}})   # nothing is missing, and the new one is still unexplained
        self.assertEqual(rep["accepted"], [])

    def test_rule_c_an_old_id_still_live_holds_even_when_another_gone_token_shares_its_id8(self):
        api, lb = world(old_live=True, base_extra=[(OLD[:8] + "d" * 24, "conformance-boxlog-kv", POL)])
        api["tokens"] = [t for t in api["tokens"] if t["id"] != OLD[:8] + "d" * 24]   # that other baseline token is gone, and its id8 is the old id's id8
        rep = self.cmp(api, lb, dict(ROT))
        self.assertEqual(rep["accepted"], [])
        self.assertEqual(rep["missing"], {"tokens": [OLD[:8]]})   # the gone one still holds; the live old id cleared nothing

    def test_rule_d_an_old_id_outside_the_baseline_holds_even_when_a_gone_baseline_token_shares_its_id8(self):
        api, lb = world()   # OLD is in the baseline and gone
        rep = self.cmp(api, lb, dict(ROT, old_id=OLD[:8] + "e" * 24))   # not in the baseline, but the same id8 as the gone OLD
        self.assertEqual(rep["accepted"], [])
        self.assertEqual(sorted(self.held(rep)), ["left", "missing"])

    def test_rule_d_an_old_id_not_in_the_round_baseline_holds(self):
        api, lb = world()
        self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT, old_id=H("9"))))), ["left", "missing"])

    def test_rule_e_a_new_id_not_live_holds(self):
        api, lb = world(drop_new=True)
        rep = self.cmp(api, lb, dict(ROT))
        self.assertEqual(self.held(rep), {"missing": {"tokens": [OLD[:8]]}})

    def test_rule_e_a_new_id_that_is_in_the_baseline_holds(self):
        api, lb = world(base_extra=[(H("7"), "conformance-boxlog-kv", POL)], live_extra=[])
        # NEW is not in the baseline here; make the pair name a baseline token as the new one
        rep = self.cmp(api, lb, dict(ROT, new_id=H("7")))
        self.assertIn("missing", self.held(rep)); self.assertEqual(rep["accepted"], [])

    def test_rule_f_a_new_token_with_unreadable_policies_holds(self):
        api, lb = world()
        api["tokens"][-1]["policies"] = "not a list"
        self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT)))), ["left", "missing"])

    def test_rule_g_a_duplicate_name_holds(self):
        api, lb = world(live_extra=[(H("3"), NAME_NEW, POL2)])
        rep = self.cmp(api, lb, dict(ROT))
        self.assertIn("left", self.held(rep))

    def test_sf1_the_signed_policy_hash_is_compared_every_pass(self):
        api, lb = world(new_pol=POL)   # the new token policies changed after the signature was made over POL2
        rep = self.cmp(api, lb, dict(ROT))
        self.assertEqual(sorted(self.held(rep)), ["left", "missing"]); self.assertEqual(rep["accepted"], [])
        api, lb = world()
        self.assertEqual(self.held(self.cmp(api, lb, dict(ROT))), {})
        for bad in (None, "", "0" * 63, "G" * 64, mk.pol_hash(POL2).upper(), 5):
            with self.subTest(h=bad):
                self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT, new_policies_sha256=bad)))), ["left", "missing"])

    def test_sf2_the_broker_binds_the_run_and_the_version_itself(self):
        api, lb = world()
        for bad in (dict(run_id="run000000000000"), dict(v=2), dict(v=1.0), dict(v=True), dict(run_id=None)):
            with self.subTest(bad=bad):
                self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT, **bad)))), ["left", "missing"])
        b.BOXLOG["run"] = None   # a broker with no run id accepts nothing
        self.assertEqual(sorted(self.held(self.cmp(api, lb, dict(ROT)))), ["left", "missing"])

    def test_every_other_difference_still_holds(self):
        api, lb = world(live_extra=[(H("4"), "conformance-boxlog-read-v2", POL)])   # a second, unnamed-by-the-input new token
        self.assertEqual(self.held(self.cmp(api, lb, dict(ROT)))["left"], {"tokens": ["conformance-boxlog-read-v2"]})
        api, lb = world(base_extra=[(H("5"), "conformance-boxlog-kv", POL)])   # a second baseline token that is gone
        api["tokens"] = [t for t in api["tokens"] if t["id"] != H("5")]
        self.assertEqual(self.held(self.cmp(api, lb, dict(ROT)))["missing"], {"tokens": [H("5")[:8]]})
        api, lb = world(base_extra=[(H("6"), "conformance-boxlog-read", POL)])   # a baseline token whose policies changed
        lb["tokens"]["policies_sha256"][H("6")] = mk.pol_hash(POL2)
        self.assertEqual(self.held(self.cmp(api, lb, dict(ROT)))["modified"], ["token %s policies" % H("6")[:8]])

    def test_a_rotation_does_not_touch_a_non_token_difference(self):
        api, lb = world()
        api["kv"] = api["kv"] + [{"id": H("8"), "title": "a-new-namespace"}]
        rep = self.cmp(api, lb, dict(ROT))
        self.assertEqual(sorted(self.held(rep)), ["left"]); self.assertIn("kv", rep["left"]); self.assertNotIn("tokens", rep["left"])

    def test_the_input_loader_reads_only_the_strict_shape(self):
        b.INPUTS.pop("rotation.json", None)
        self.assertIsNone(b.load_rotation())
        for bad in (dict(ROT, kind="kv"), dict(ROT, extra=1), dict(ROT, old_id=NEW), dict(ROT, old_id="XYZ"), dict(ROT, v=2), dict(ROT, v=1.0), dict(ROT, v=True), dict(ROT, new_policies_sha256="x"), {"v": 1}, [ROT], "x"):
            self.lead("rotation.json", json.dumps(bad))
            with self.subTest(bad=bad):
                self.assertIsNone(b.load_rotation())
        self.lead("rotation.json", json.dumps(ROT))
        self.assertEqual(b.load_rotation(), ROT)
        b.INPUTS.pop("rotation.json", None)

    def sweep(self, api, lb, rot=None):
        self.lead("baseline_%s.json" % b.JOB_ACCT[:8], lb)
        for t in ("mint.tok", "sweep.tok"):
            self.lead(t, t + "-value-0123456789abcdef\n")
        b.OWN_IDS = {"own-mint", "own-sweep"}
        if rot is not None:
            self.lead("rotation.json", json.dumps(rot))
        else:
            b.INPUTS.pop("rotation.json", None)
        r = routes_for(api, PAID, None)
        b.cf = FakeCF(r)
        return b.diff_and_sweep(need_ps=False, sweep=True, stem="mr1214p-b01")

    def test_the_real_sweep_is_clean_only_with_the_input(self):
        api, lb = world()
        self.assertFalse(self.sweep(api, lb)["clean"])
        api, lb = world()
        rep = self.sweep(api, lb, dict(ROT))
        self.assertTrue(rep["clean"], rep)
        api, lb = world()
        self.assertFalse(self.sweep(api, lb, dict(ROT, kind="kv"))["clean"])

    def test_replay_of_round_cq0c5b_the_real_baseline_and_the_live_token_list(self):
        fx = json.load(open(os.path.join(HERE, "shape", "cq0c5b-tokens.json")))
        bt = fx["baseline_tokens"]
        old = [i for i in bt["ids"] if i.startswith("9bbb0f62")][0]
        new = [t["id"] for t in fx["live"] if t["name"] == NAME_NEW][0]
        api, lb = state()
        lb["tokens"] = {"ids": bt["ids"], "policies_sha256": bt["policies_sha256"], "expires_on": bt["expires_on"]}
        api["tokens"] = copy.deepcopy(fx["live"])
        now = 1766246400   # 2026-12-20T16:00:00Z
        newpol = [t["policies"] for t in fx["live"] if t["id"] == new][0]
        b.BOXLOG["run"] = "run8121d6c69711"
        rep = self.cmp(api, lb, None, now=now)
        self.assertEqual(self.held(rep), {"left": {"tokens": [NAME_NEW]}, "missing": {"tokens": ["9bbb0f62"]}})   # the hold the round sat in
        rep = self.cmp(api, lb, {"v": 1, "run_id": "run8121d6c69711", "kind": "tokens", "old_id": old, "new_id": new, "new_policies_sha256": mk.pol_hash(newpol)}, now=now)
        self.assertEqual(self.held(rep), {})
        self.assertEqual(rep["accepted"], ["token-rotation 9bbb0f62 e540743e"])
        # the same input with one rule broken each still holds on the real data
        for broken in (dict(kind="kv"), dict(old_id=bt["ids"][0]), dict(new_id=bt["ids"][1])):
            r = self.cmp(api, lb, dict({"v": 1, "run_id": "run8121d6c69711", "kind": "tokens", "old_id": old, "new_id": new, "new_policies_sha256": mk.pol_hash(newpol)}, **broken), now=now)
            self.assertTrue(self.held(r), broken)


if __name__ == "__main__":
    unittest.main()
