"""Baselines, the diff and the sweep (rc1212 R1 to R6 controls, adapted to the mr1214 lanes). Offline; every id is fake."""
import copy, json, os, unittest
import unittest.mock
from _h import b, par, mk, B4Case, FakeCF, ok, state, make_inv, routes_for, H, PAID, FREE, OUT

SHAPE = os.path.join(OUT, "tests", "shape")
STEM = "mr1214p-b01"
BV = {"names": {"scripts": {"resident"}, "r2": {"resbucket"}}, "ids": {}}   # a non-empty baseline view: the delete gate refuses an empty one (ernst #2559 finding 4)


def shape_files():
    return mk.load_dir(SHAPE)


def with_extras(files, pfx="32ce"):
    """The shape copies carry no policies, no table counts and no MUST 22 side reads (the lead's real files do): inject them the way the lead's files carry them."""
    f = copy.deepcopy(files)
    for x in f[pfx + "_account_tokens"]:
        x["policies"] = [{"effect": "allow", "resources": {"k": "*"}, "permission_groups": [{"id": x["id"][:8]}]}]
    for x in f[pfx + "_d1"]:
        x["num_tables"] = 7
    f[pfx + "_script_detail"] = {x["id"]: {"bindings": []} for x in f[pfx + "_scripts"]}; f[pfx + "_zone_detail"] = {x["id"]: {"dns": []} for x in f[pfx + "_zones"]}
    f[pfx + "_dispatch_scripts"] = []; f[pfx + "_do_namespaces"] = [{"none": True}]; f[pfx + "_audit_newest"] = {"id": "audit-1", "when": "2026-12-14T00:00:00Z"}
    return f


class MakeLeadBaselines(B4Case):
    def test_shape_copies_alone_refuse_without_policies(self):
        with self.assertRaises(mk.Refused) as cm:
            mk.build_baseline(PAID, shape_files(), pfx="32ce")
        self.assertIn("no policies", str(cm.exception))

    def test_shape_copies_with_policies_tables_and_extras_build(self):
        files = with_extras(shape_files())
        out = mk.build_baseline(PAID, files, pfx="32ce")
        self.assertEqual(out["account"], PAID); self.assertEqual(out["token_list"], "account")
        self.assertNotIn("acct_tokens", out)
        self.assertEqual(set(out["tokens"]["policies_sha256"]), set(out["tokens"]["ids"]))
        self.assertEqual(len(out["ca_certs"]), 3)
        for k in ("script_detail", "zone_detail", "dispatch_scripts", "do_namespaces", "audit_newest"):
            self.assertIn(k, out)
        self.assertNotIn("276dffce77e5c06d27d4922ef10118f3", out["tokens"]["ids"])   # the lead's own read token is dropped

    def test_pol_hash_equals_the_brokers(self):
        pol = [{"effect": "allow", "resources": {"a": "*"}, "permission_groups": [{"id": "x"}]}]
        self.assertEqual(mk.pol_hash(pol), b.pol_hash(pol))

    def test_the_read_token_prefix_is_the_sprints(self):
        self.assertEqual(mk.READ_TOKEN_PREFIX, "mr1214-baseline-read")
        files = with_extras(shape_files())
        files["32ce_account_tokens"].append({"id": "c" * 32, "name": "mr1214-baseline-read-1", "expires_on": "2026-12-15T00:00:00Z", "policies": []})
        files["32ce_account_tokens"].append({"id": "d" * 32, "name": "rc1212-baseline-read", "expires_on": "2026-12-15T00:00:00Z", "policies": [{"p": 1}]})
        out = mk.build_baseline(PAID, files, pfx="32ce")
        self.assertNotIn("c" * 32, out["tokens"]["ids"]); self.assertIn("d" * 32, out["tokens"]["ids"])   # only the sprint's own prefix is dropped

    def test_each_missing_input_refuses(self):
        files = with_extras(shape_files())
        for key in ("32ce_scripts", "32ce_r2_current_counts", "32ce_script_detail", "32ce_zone_detail", "32ce_dispatch_scripts", "32ce_do_namespaces", "32ce_audit_newest"):
            f = copy.deepcopy(files); del f[key]
            with self.assertRaises(mk.Refused, msg=key): mk.build_baseline(PAID, f, pfx="32ce")
        f = copy.deepcopy(files); f["32ce_script_detail"] = []
        with self.assertRaises(mk.Refused): mk.build_baseline(PAID, f, pfx="32ce")   # the wrong type
        f = copy.deepcopy(files); f["32ce_d1"][0].pop("num_tables")
        with self.assertRaises(mk.Refused): mk.build_baseline(PAID, f, pfx="32ce")
        f = copy.deepcopy(files); f["32ce_r2_current_counts"].pop()
        with self.assertRaises(mk.Refused): mk.build_baseline(PAID, f, pfx="32ce")   # a bucket with no current count: could not measure
        f = copy.deepcopy(files); f["32ce_account_tokens"][0]["id"] = "short"
        with self.assertRaises(mk.Refused): mk.build_baseline(PAID, f, pfx="32ce")
        f = copy.deepcopy(files); f["32ce_account_tokens"][0].pop("policies")
        with self.assertRaises(mk.Refused) as cm: mk.build_baseline(PAID, f, pfx="32ce")
        self.assertIn("no policies", str(cm.exception))

    def test_the_side_reads_are_checked_for_content(self):
        """ernst #2559 finding 11 (MUST 22): an empty side read where the account has the thing refuses; the type check alone took {} and []."""
        files = with_extras(shape_files())
        mk.build_baseline(PAID, files, pfx="32ce")   # the control: the full reads build
        sid = files["32ce_scripts"][0]["id"]
        cases = {"script_detail with no entry for a script": lambda f: f["32ce_script_detail"].pop(sid),
                 "script_detail empty": lambda f: f.__setitem__("32ce_script_detail", {}),
                 "zone_detail empty": lambda f: f.__setitem__("32ce_zone_detail", {}),
                 "do_namespaces empty with scripts": lambda f: f.__setitem__("32ce_do_namespaces", []),
                 "audit_newest empty": lambda f: f.__setitem__("32ce_audit_newest", {}),
                 "audit_newest without when": lambda f: f["32ce_audit_newest"].pop("when"),
                 "dispatch_scripts empty with a namespace": lambda f: f["32ce_dispatch"].append({"namespace_name": "fx-ns-99"})}
        for label, mut in cases.items():
            f = copy.deepcopy(files); mut(f)
            with self.assertRaises(mk.Refused, msg=label): mk.build_baseline(PAID, f, pfx="32ce")
        f = copy.deepcopy(files); f["32ce_zone_detail"] = {x["name"]: {} for x in f["32ce_zones"]}
        mk.build_baseline(PAID, f, pfx="32ce")   # a zone detail keyed by name is read too
        f = copy.deepcopy(files); f["32ce_scripts"] = []; f["32ce_script_detail"] = {}; f["32ce_do_namespaces"] = []
        mk.build_baseline(PAID, f, pfx="32ce")   # the control: no scripts, so empty reads are the truth

    def test_side_files_supply_policies_and_tables(self):
        f = with_extras(shape_files())
        for x in f["32ce_account_tokens"]: x.pop("policies")
        for x in f["32ce_d1"]: x.pop("num_tables")
        f["32ce_token_policies"] = {x["id"]: [{"p": 1}] for x in f["32ce_account_tokens"]}
        f["32ce_d1_tables"] = {x["uuid"]: 9 for x in f["32ce_d1"]}
        out = mk.build_baseline(PAID, f, pfx="32ce")
        self.assertEqual(list(out["d1"].values())[0]["tables"], 9)

    def test_a_baseline_that_holds_an_mr1214_name_or_a_results_bucket_refuses(self):
        """MUST 5 and MUST 8: a lane name in the baseline would be a name the sweep could judge; a results bucket on a lane account breaks the split."""
        files = with_extras(shape_files())
        for key, item in (("32ce_scripts", {"id": "mr1214p-b01-x", "modified_on": "t", "etag": "e"}), ("32ce_scripts", {"id": "wp-wfp-mr1214wb03-x", "modified_on": "t", "etag": "e"}),
                          ("32ce_kv", {"id": H("5"), "title": "site-mr1214lb01"}), ("32ce_vectorize", {"name": "mr1214p-b02"})):
            f = copy.deepcopy(files); f[key].append(item)
            with self.assertRaises(mk.Refused, msg=item): mk.build_baseline(PAID, f, pfx="32ce")
        f = copy.deepcopy(files); f["32ce_r2"].append({"name": "mr1214p-results"}); f["32ce_r2_current_counts"].append({"bucket": "mr1214p-results", "objects": 0})
        with self.assertRaises(mk.Refused): mk.build_baseline(PAID, f, pfx="32ce")

    def test_the_hyperdrive_host_is_required(self):
        files = with_extras(shape_files())
        f = copy.deepcopy(files); f["32ce_hyperdrive"] = [{"id": "h" * 32, "name": "hd", "origin": {"host": "ok.example.com"}}]
        self.assertEqual(mk.build_baseline(PAID, f, pfx="32ce")["hyperdrive"], {"h" * 32: {"name": "hd", "host": "ok.example.com"}})
        for bad in ({"id": "h" * 32, "name": "hd"}, {"id": "h" * 32, "name": "hd", "origin": {}}, {"id": "h" * 32, "name": "hd", "origin": {"host": ""}}):
            f = copy.deepcopy(files); f["32ce_hyperdrive"] = [bad]
            with self.assertRaises(mk.Refused): mk.build_baseline(PAID, f, pfx="32ce")

    def test_build_all_makes_one_baseline_per_lane_account_and_none_for_results(self):
        files = with_extras(shape_files())
        files = {(PAID[:4] + k[4:] if k.startswith("32ce") else k): v for k, v in files.items()}
        built = mk.build_all(files, self.lanes)
        self.assertEqual(set(built), {"baseline_%s.json" % PAID[:8]})
        self.assertNotIn("baseline_%s.json" % FREE[:8], built)

    def test_cli_writes_nothing_on_a_refusal(self):
        out = os.path.join(self.tmp, "none")
        consts = {"job_account": "32ce15b8" + "a" * 24, "results_account": "b7fc7545" + "b" * 24, "zone_id": None, "results_bucket": "pf-conf-results", "azure_admin_user": "pfadmin"}
        with unittest.mock.patch.dict(__import__("config").CONSTANTS, consts):
            rc = mk.main(["x", "cq7k2m", SHAPE, out])   # the shape copies carry no policies and the prefix is not this lane's
        self.assertEqual(rc, 1); self.assertFalse(os.path.exists(out))


class LoadBaselines(B4Case):
    def load(self, mutate=None):
        api, lb = self.lead_set()
        if mutate:
            mutate(lb)
            self.lead("baseline_%s.json" % PAID[:8], lb)
        return b.load_lead_baselines()

    def test_good(self):
        self.assertEqual(self.load()["r2"], {"resbucket": 3})

    def test_each_defect_refuses(self):
        cases = {
            "an extra family": lambda lb: lb.__setitem__("hardcoded", []),
            "a missing family": lambda lb: lb.pop("ca_certs"),
            "the other account": lambda lb: lb.__setitem__("account", FREE),
            "the wrong token list shape": lambda lb: lb.__setitem__("token_list", "user"),
            "a token with no pinned policies hash": lambda lb: lb["tokens"]["policies_sha256"].pop(H("b")),
            "a pinned hash for an unlisted id": lambda lb: lb["tokens"]["policies_sha256"].__setitem__(H("f"), "0" * 64),
            "a short token id": lambda lb: lb["tokens"]["ids"].append("abc"),
            "a bad end time": lambda lb: lb["tokens"]["expires_on"].__setitem__(H("b"), "tomorrow"),
            "a script without an etag": lambda lb: lb["scripts"]["resident"].pop("etag"),
            "a bucket without a count": lambda lb: lb["r2"].__setitem__("resbucket", "x"),
            "d1 without tables": lambda lb: lb["d1"]["d1-uuid-0001"].pop("tables"),
            "queues not a list": lambda lb: lb.__setitem__("queues", {"a": 1}),
            "an acct_tokens key (no second list on a lane account)": lambda lb: lb.__setitem__("acct_tokens", {"ids": [H("1")], "policies_sha256": {H("1"): "0" * 64}, "expires_on": {}}),
            "no subscriptions": lambda lb: lb.pop("subscriptions"),
            "an empty plan": lambda lb: lb["subscriptions"].__setitem__(H("f"), ""),
            "the results bucket in the baseline": lambda lb: lb["r2"].__setitem__(b.RESULTS_BUCKET, 0),
            "a sprint name in the baseline": lambda lb: lb["scripts"].__setitem__("mr1214p-b01-x", {"modified_on": "t", "etag": "e"}),
            "a sibling lane name in the baseline": lambda lb: lb["kv"].__setitem__(H("5"), "mr1214wb03"),
        }
        for label, mut in cases.items():
            with self.assertRaises(b.Refused, msg=label):
                self.load(mut)

    def test_the_extra_side_reads_are_allowed(self):
        def add(lb):
            lb.update(script_detail={}, zone_detail={}, dispatch_scripts=[], do_namespaces=[], audit_newest={})
        self.assertTrue(self.load(add))

    def test_missing_or_unreadable_files_refuse(self):
        self.lead_set()
        b.INPUTS.pop("baseline.json", None)
        with self.assertRaises(b.Refused): b.load_lead_baselines()
        self.lead("baseline_%s.json" % PAID[:8], "{not json")
        with self.assertRaises(b.Refused): b.load_lead_baselines()

    def test_the_baseline_is_the_lanes_account_and_cached(self):
        self.lead_set()
        a = b.load_lead_baselines()
        self.assertEqual(a["r2"], {"resbucket": 3})


class DiffCase(B4Case):
    def diff(self, mutate, scope=None, **kw):
        api, lb = state()
        mutate(api, lb)
        lbl = self.loaded(lb)
        return b.compare(make_inv(api, "p", lbl), lbl, scope=scope, **kw)


class Compare(DiffCase):
    def test_clean_account_is_clean(self):
        rep = self.diff(lambda a, l: None)
        for k in ("unreadable", "to_delete", "left", "missing", "modified", "dependent", "accepted", "expired", "declared"):
            self.assertFalse(rep[k], k)

    def test_new_lane_objects_are_swept_others_left(self):
        def m(a, l):
            a["scripts"] += [{"id": "mr1214p-b01-x", "modified_on": "t", "etag": "e"}, {"id": "other", "modified_on": "t", "etag": "e"}]
            a["hyperdrive"].append({"id": H("1"), "name": "wp-wfp-mr1214p-b01-hd", "origin": {"host": "h"}})
            a["kv"].append({"id": H("2"), "title": "mr1214pb01kv"})
            a["r2"]["buckets"] += [{"name": "pf-sa-mr1214p-b01-media"}, {"name": "mr1214p-b01-media"}, {"name": "stray"}]
            a["d1"].append({"uuid": "d1-new", "name": "mr1214p-b01db"})
            a["tokens"] += [{"id": H("3"), "name": "mr1214p-b01-cf", "policies": []}, {"id": H("4"), "name": "mr1214p-lead-key", "policies": []}]
        rep = self.diff(m)
        self.assertEqual(rep["to_delete"]["scripts"], ["mr1214p-b01-x"]); self.assertEqual(rep["left"]["scripts"], ["other"])
        self.assertEqual(rep["to_delete"]["hyperdrive"], ["wp-wfp-mr1214p-b01-hd"])
        self.assertEqual(rep["to_delete"]["kv"], ["mr1214pb01kv"])
        self.assertEqual(sorted(rep["to_delete"]["r2"]), ["mr1214p-b01-media", "pf-sa-mr1214p-b01-media"]); self.assertEqual(rep["left"]["r2"], ["stray"])
        self.assertEqual(rep["to_delete"]["d1"], ["mr1214p-b01db"])
        self.assertEqual(rep["to_delete"]["tokens"], ["mr1214p-b01-cf"])
        self.assertEqual(rep["left"]["tokens"], ["mr1214p-lead-key"])   # a name of the lane that is not a box token: class (d), left and a halt, never swept (ernst #2559 finding 2)
        self.assertFalse(rep["declared"].get("tokens"))

    def test_tokens_are_compared_by_id(self):
        def m(a, l):
            a["tokens"][1]["id"] = H("9")   # same name, new id: a new token, and the old id is missing
        rep = self.diff(m, now=b.parse_iso("2026-12-13T00:00:00Z"))
        self.assertEqual(rep["left"]["tokens"], ["lead-token"]); self.assertEqual(rep["missing"]["tokens"], [H("b")[:8]])

    def test_token_policy_change_is_modified(self):
        rep = self.diff(lambda a, l: a["tokens"][0].__setitem__("policies", [{"effect": "allow", "resources": {"x": "*"}, "permission_groups": [{"id": "wider"}]}]))
        self.assertEqual(rep["modified"], ["token %s policies" % H("a")[:8]])

    def test_an_expired_baseline_token_may_be_gone_but_a_live_one_may_not(self):
        api, lb = state(); api["tokens"].pop()
        lbl = self.loaded(lb)
        inv = make_inv(api, "p", lbl)
        past = b.compare(inv, lbl, now=b.parse_iso("2026-12-15T00:00:00Z"))
        self.assertEqual(past["expired"], [H("b")[:8]]); self.assertFalse(past["missing"])
        early = b.compare(inv, lbl, now=b.parse_iso("2026-12-13T00:00:00Z"))
        self.assertEqual(early["missing"]["tokens"], [H("b")[:8]])
        api2, lb2 = state(); api2["tokens"].pop(0)   # the api-token has no end date: gone is never tolerated
        lbl2 = self.loaded(lb2)
        self.assertEqual(b.compare(make_inv(api2, "p", lbl2), lbl2, now=b.parse_iso("2030-01-01T00:00:00Z"))["missing"]["tokens"], [H("a")[:8]])

    def test_script_modified_and_counts(self):
        def m(a, l):
            a["scripts"][0]["etag"] = "changed"
        self.assertEqual(self.diff(m)["modified"], ["resident"])

    def test_r2_object_count_and_d1_tables_and_d1_uuid(self):
        api, lb = state()
        lbl = self.loaded(lb)
        inv = make_inv(api, "p", lbl)
        inv["r2count"]["resbucket"] = 2; inv["d1info"]["d1-uuid-0001"] = 6
        rep = b.compare(inv, lbl)
        self.assertEqual(sorted(rep["modified"]), ["d1 resdb tables 6 (baseline 4)", "r2 resbucket objects 2 (baseline 3)"])
        api2, lb2 = state(); api2["d1"][0]["uuid"] = "d1-other"
        lbl2 = self.loaded(lb2)
        api2["d1"][0]["uuid"] = "d1-other"
        rep2 = b.compare(make_inv(api2, "p", lbl2), lbl2)
        self.assertEqual(rep2["left"]["d1"], ["resdb"]); self.assertEqual(rep2["missing"]["d1"], ["d1-uuid-0001"[:8]])

    def test_hyperdrive_ca_kv_zones_by_id(self):
        def m(a, l):
            a["hyperdrive"][0]["id"] = H("7")
            a["ca_certs"].append({"id": "ca-2", "name": "stray-ca", "issuer": "CN=x"})
            a["kv"][0]["title"] = "renamed"
            a["zones"].append({"id": H("8"), "name": "new.site"})
        rep = self.diff(m)
        self.assertEqual(rep["left"]["hyperdrive"], ["hdres"]); self.assertEqual(rep["missing"]["hyperdrive"], [H("d")[:8]])
        self.assertEqual(rep["left"]["ca_certs"], ["stray-ca"]); self.assertEqual(rep["left"]["zones"], ["new.site"])
        self.assertEqual(rep["modified"], ["kv %s renamed" % H("c")[:8]])

    G2 = "03:3A:F1:E6:A7:11:A9:A0:BB:28:64:B1:1D:09:FA:E5"   # DigiCert Global Root G2 (the pin is the serial number, not issuer text)

    def test_ca_certificate_digicert_g2_is_accepted_only_once_and_by_serial(self):
        ca = {"id": "ca-9", "name": b.ACCEPTED_CA_NAME, "issuer": "CN=DigiCert Global Root G2,OU=www.digicert.com,O=DigiCert Inc,C=US", "serial_number": self.G2}
        rep = self.diff(lambda a, l: a["ca_certs"].append(dict(ca)))
        self.assertEqual(rep["accepted"], [b.ACCEPTED_CA_NAME]); self.assertFalse(rep["left"]); self.assertFalse(rep["to_delete"])
        for form in ("033af1e6a711a9a0bb2864b11d09fae5", "33AF1E6A711A9A0BB2864B11D09FAE5", str(int("033af1e6a711a9a0bb2864b11d09fae5", 16))):
            rep = self.diff(lambda a, l: a["ca_certs"].append(dict(ca, serial_number=form)))
            self.assertEqual(rep["accepted"], [b.ACCEPTED_CA_NAME], form)
        for label, bad in (("another serial", dict(ca, serial_number="01:02:03")), ("no serial", {k: v for k, v in ca.items() if k != "serial_number"}), ("an empty serial", dict(ca, serial_number=""))):
            rep = self.diff(lambda a, l: a["ca_certs"].append(dict(bad)))
            self.assertEqual(rep["left"]["ca_certs"], [b.ACCEPTED_CA_NAME], label); self.assertFalse(rep["accepted"], label)
        rep = self.diff(lambda a, l: a["ca_certs"].extend([dict(ca), dict(ca, id="ca-10")]))
        self.assertEqual(rep["accepted"], [b.ACCEPTED_CA_NAME]); self.assertEqual(len(rep["left"]["ca_certs"]), 1)   # a second one of the same name is not accepted
        rep = self.diff(lambda a, l: a["ca_certs"].append(dict(ca, name="mr1214p-b01-ca")))
        self.assertEqual(rep["left"]["ca_certs"], ["mr1214p-b01-ca"])   # a CA is never swept, even with a lane name

    def test_a_baseline_certificate_with_the_accepted_name_blocks_the_acceptance(self):
        ca = {"id": "ca-9", "name": b.ACCEPTED_CA_NAME, "issuer": "CN=DigiCert Global Root G2", "serial_number": self.G2}
        def m(a, l):
            a["ca_certs"][0]["name"] = b.ACCEPTED_CA_NAME; l["ca_certs"]["ca-1"] = b.ACCEPTED_CA_NAME
            a["ca_certs"].insert(0, dict(ca))
        rep = self.diff(m)
        self.assertFalse(rep["accepted"]); self.assertTrue(rep["left"]["ca_certs"])

    def test_the_results_bucket_name_on_a_lane_account_is_never_deleted(self):
        rep = self.diff(lambda a, l: a["r2"]["buckets"].append({"name": b.RESULTS_BUCKET}))   # a bucket with the lane's results name on the LANE account is a defect, but not a delete
        self.assertNotIn(b.RESULTS_BUCKET, rep["to_delete"].get("r2", []))
        with self.assertRaises(b.Refused):
            b.delete_obj("t", "r2", b.RESULTS_BUCKET, b.RESULTS_BUCKET, par.Scope(b.PREFIX, STEM, ()), BV)

    def test_a_hyperdrive_origin_host_change_of_a_resident_config_is_modified(self):
        rep = self.diff(lambda a, l: a["hyperdrive"][0]["origin"].__setitem__("host", "other.example.com"))
        self.assertEqual(rep["modified"], ["hyperdrive %s origin host changed" % H("d")[:8]])
        rep = self.diff(lambda a, l: a["hyperdrive"][0].pop("origin"))
        self.assertEqual(rep["modified"], ["hyperdrive %s origin host changed" % H("d")[:8]])
        self.assertFalse(self.diff(lambda a, l: None)["modified"])
        with self.assertRaises(b.Refused):
            self.loaded(dict(state()[1], hyperdrive={H("d"): "hdres"}))   # the old shape (id -> name) is refused
        with self.assertRaises(b.Refused):
            self.loaded(dict(state()[1], hyperdrive={H("d"): {"name": "hdres"}}))

    def test_durable_object_namespaces(self):
        def m(a, l):
            a["do"] = [{"id": "do-res", "script": "resident"}, {"id": "do-new", "script": "mr1214p-b01-x"}, {"id": "do-odd", "script": "stranger"}, {"id": "do-sib", "script": "mr1214w-b01-x"}]
        rep = self.diff(m, scope=par.Scope("mr1214p-", STEM, self.lanes.others("mr1214p-")))
        self.assertEqual(rep["dependent"]["do"], ["do-new"]); self.assertEqual(rep["left"]["do"], ["do-odd"]); self.assertEqual(rep["declared"]["do"], ["do-sib"])

    def test_a_baseline_do_namespace_is_resident_and_a_new_one_is_judged_by_its_owner(self):   # pagefeather#3075
        wfp = {"id": "do-wfp", "script": "wfp-user-script"}   # owner is a WfP user script: not in the account script list
        def old(a, l):
            a["do"] = [wfp]
        self.assertEqual(self.diff(old)["left"].get("do"), ["do-wfp"])   # no baseline `do`: judged by its owner, as today
        def res(a, l):
            a["do"] = [wfp]; l["do"] = ["do-wfp"]
        rep = self.diff(res)
        self.assertEqual((rep["left"].get("do"), rep["dependent"].get("do"), rep["to_delete"].get("do")), (None, None, None))
        def new(a, l):
            a["do"] = [wfp, {"id": "do-new-wfp", "script": "wfp-user-script"}]; l["do"] = ["do-wfp"]
        self.assertEqual(self.diff(new)["left"]["do"], ["do-new-wfp"])
        with self.assertRaises(b.Refused):
            self.loaded(dict(state()[1], do="do-wfp"))   # a baseline `do` that is not a list of names is refused

    def test_unreadable_capped_and_failed_lists(self):
        api, lb = state()
        lb = self.loaded(lb)
        saved = b.cf
        r = routes_for(api, PAID, None)
        r[("GET", b.list_path("hyperdrive"))] = (500, {})
        r[("GET", b.list_path("queues"))] = ok([], result_info={"total_count": 9})
        b.cf = FakeCF(r)
        try:
            rep = b.compare(b.inventory("s", "m", lb), lb)
        finally:
            b.cf = saved
        self.assertIn("hyperdrive", rep["unreadable"])
        r[("GET", b.list_path("queues"))] = ok([{"queue_name": "q", "queue_id": "1"}], result_info={"total_count": 9})
        b.cf = FakeCF(r)
        try:
            rep = b.compare(b.inventory("s", "m", lb), lb)
        finally:
            b.cf = saved
        self.assertIn("queues", rep["unreadable"])   # a capped page proves nothing about absence

    def test_a_lane_account_reads_the_account_token_list(self):
        self.assertEqual(b.list_path("tokens"), "/accounts/%s/tokens" % PAID)


class SubscriptionsAndTokens(DiffCase):
    def test_a_changed_subscription_is_a_non_clean_diff_never_swept(self):
        def new(a, l): a["subscriptions"].append({"id": H("7"), "rate_plan": "mr1214p-plan", "state": "Paid"})   # a lane-looking name: still never swept
        rep = self.diff(new)
        self.assertEqual(rep["left"]["subscriptions"], ["mr1214p-plan"]); self.assertFalse(rep["to_delete"])   # a lane-looking name with no box shape: class (d) (ernst #2559 finding 2)
        rep = self.diff(lambda a, l: a["subscriptions"].append({"id": H("7"), "rate_plan": "other-plan", "state": "Paid"}))
        self.assertEqual(rep["left"]["subscriptions"], ["other-plan"]); self.assertFalse(rep["to_delete"])
        rep = self.diff(lambda a, l: a["subscriptions"].pop())
        self.assertEqual(rep["missing"]["subscriptions"], [H("f")[:8]])
        rep = self.diff(lambda a, l: a["subscriptions"][0].__setitem__("rate_plan", "workers_paid"))
        self.assertTrue(rep["left"] or rep["modified"] or rep["missing"])

    def test_a_subscription_list_that_cannot_be_read_is_unreadable(self):
        api, lb = state(); lb = self.loaded(lb)
        r = routes_for(api, PAID, None)
        r[("GET", b.list_path("subscriptions"))] = (500, {})
        saved = b.cf; b.cf = FakeCF(r)
        try:
            rep = b.compare(b.inventory("s", "m", lb), lb)
        finally:
            b.cf = saved
        self.assertIn("subscriptions", rep["unreadable"])


class SweepAndGuard(B4Case):
    TAG = "cq7k2m"
    STEM = "cq7k2mp-b01"

    def setup_sweep(self):
        api, lb = self.lead_set()
        b.OWN_IDS = {"own-mint", "own-sweep"}
        return api, lb

    def run_diff(self, routes, sweep, stem=None):
        fc = FakeCF(routes)
        b.cf = fc
        return b.diff_and_sweep(need_ps=False, sweep=sweep, stem=stem), fc

    def hd_routes(self, api, with_new, name, host):
        r = routes_for(api, PAID, None)
        new = {"id": H("1"), "name": name, "origin": {"host": host}}
        r[("GET", b.list_path("hyperdrive"))] = [ok(api["hyperdrive"] + [new] if with_new else api["hyperdrive"]), ok(api["hyperdrive"])]
        item = "/accounts/%s/hyperdrive/configs/%s" % (PAID, H("1"))
        r[("DELETE", item)] = ok({})
        r[("GET", item)] = [ok(new), (404, {})]   # the name read by id BEFORE the delete, then the read-back after it
        return r, item

    def test_clean_preflight_read(self):
        api, lb = self.setup_sweep()
        rep, fc = self.run_diff(routes_for(api, PAID, None), False)
        self.assertTrue(rep["clean"], rep)
        self.assertFalse([c for c in fc.calls if c[1] != "GET"])   # a preflight deletes nothing

    def test_a_box_hyperdrive_config_is_swept_after_a_name_reread_by_id(self):
        api, lb = self.setup_sweep()
        r, item = self.hd_routes(api, True, "wp-wfp-cq7k2mp-b01-hd", "rc1212-mysql.mysql.database.azure.com")
        rep, fc = self.run_diff(r, True, stem=self.STEM)
        self.assertTrue(rep["clean"], rep)
        self.assertEqual(rep["deleted"], {"hyperdrive wp-wfp-cq7k2mp-b01-hd": {"delete": 200, "read_back": 404, "gone": True}})
        seq = [(c[1], c[2]) for c in fc.calls if c[2] == item]
        self.assertEqual(seq[:2], [("GET", item), ("DELETE", item)])   # MUST 5: read by id, then delete
        # a read-back that still answers 200 is not clean
        r2, item = self.hd_routes(api, True, "wp-wfp-cq7k2mp-b01-hd", "rc1212-mysql.mysql.database.azure.com")
        r2[("GET", item)] = ok({"id": H("1"), "name": "wp-wfp-cq7k2mp-b01-hd"})
        r2[("GET", b.list_path("hyperdrive"))] = ok(api["hyperdrive"] + [{"id": H("1"), "name": "wp-wfp-cq7k2mp-b01-hd", "origin": {"host": "h"}}])
        rep2, _ = self.run_diff(r2, True, stem=self.STEM)
        self.assertFalse(rep2["clean"])

    def test_a_sibling_boxs_config_is_not_swept(self):
        """MUST 3: with box b02 live, the sweep of b01 leaves b02's config alone."""
        api, lb = self.setup_sweep()
        r, item = self.hd_routes(api, True, "wp-wfp-cq7k2mp-b02-hd", "h")
        rep, fc = self.run_diff(r, True, stem=self.STEM)
        self.assertFalse([c for c in fc.calls if c[1] == "DELETE"])
        self.assertFalse(rep["to_delete"].get("hyperdrive"))

    def test_guard_halts_on_the_live_server_host_even_when_swept(self):
        api, lb = self.setup_sweep()
        r, item = self.hd_routes(api, True, "wp-wfp-cq7k2mp-b01-hd", "pf-mysql-test.mysql.database.azure.com")
        rep, _ = self.run_diff(r, True, stem=self.STEM)
        self.assertFalse(rep["clean"]); self.assertEqual(rep["hyperdrive_guard"]["before"]["bad"], [H("1")[:8]]); self.assertEqual(rep["hyperdrive_guard"]["after"]["bad"], [])
        # a config that is NOT a lane name and points at the live server: left, not swept, halts
        r = routes_for(api, PAID, None)
        r[("GET", b.list_path("hyperdrive"))] = ok(api["hyperdrive"] + [{"id": H("1"), "name": "somebody", "origin": {"host": "pf-mysql-test.mysql.database.azure.com"}}])
        rep, _ = self.run_diff(r, False)
        self.assertFalse(rep["clean"]); self.assertEqual(rep["hyperdrive_guard"]["after"]["bad"], [H("1")[:8]])

    def test_guard_halt_deletes_the_box_token_first_and_sets_the_halt(self):
        order = []
        saved = (b.end_box_tokens, b.halt_all)
        b.end_box_tokens = lambda why: order.append(("tokens", why)) or True
        b.halt_all = lambda why, account=True: order.append(("halt", why))
        try:
            bad = {"hyperdrive_guard": {"before": {"bad": ["abcd1234"], "unreadable": False}, "after": {"bad": [], "unreadable": False}}}
            self.assertTrue(b.guard_halt(bad, self.STEM))
            self.assertEqual([o[0] for o in order], ["halt"]); self.assertIn("pf-mysql-test", order[0][1])
            order.clear()
            self.assertFalse(b.guard_halt({"hyperdrive_guard": {"before": {"bad": [], "unreadable": False}, "after": {"bad": [], "unreadable": False}}}, self.STEM))
            self.assertFalse(order)
        finally:
            b.end_box_tokens, b.halt_all = saved

    def test_a_preflight_read_refuses_the_live_server_host_in_any_case(self):
        api, lb = self.setup_sweep()
        r = routes_for(api, PAID, None)
        r[("GET", b.list_path("hyperdrive"))] = ok(api["hyperdrive"] + [{"id": H("1"), "name": "x", "origin": {"host": "PF-MYSQL-TEST.mysql.database.azure.com"}}])
        rep, _ = self.run_diff(r, False)
        self.assertFalse(rep["clean"]); self.assertTrue(rep["hyperdrive_guard"]["after"]["bad"])

    def test_delete_obj_refusals(self):
        b.OWN_IDS = {"own"}
        b.cf = FakeCF({})
        sc = par.Scope(b.PREFIX, self.STEM, ())
        for kind, name, oid in (("r2", b.RESULTS_BUCKET, "x"), ("r2", "resbucket", "x"), ("scripts", "cq7k2mp-b01-x#dup2", "x"), ("tokens", "cq7k2mp-lead-key", H("1")),   # gitleaks:allow (a fake test value)
                                ("tokens", "cq7k2mp-b01-cf", "own"), ("zones", "mr1214pz", "x"), ("hyperdrive", "other", "x"), ("scripts", "cq7k2mp-b02-x", "x")):
            with self.assertRaises(b.Refused, msg=(kind, name)):
                b.delete_obj("t", kind, name, oid, sc, BV)
        b.OWN_IDS = set()
        with self.assertRaises(b.Refused): b.delete_obj("t", "tokens", "cq7k2mp-b01-cf", H("1"), sc, BV)   # own ids unknown: refuse


if __name__ == "__main__":
    unittest.main()
