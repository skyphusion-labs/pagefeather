"""Portable broker (pagefeather #2760, epic #2758): the TM-CA1216 MUSTs the library carries. Each test has a control that passes and a case that goes red. Offline; every id is fake.
MUST 4 and 17: one owned rule per resource kind (Vultr label, Azure rule name). MUST 25: ids in a log are cut to 8 characters. MUST 18: no fetch before the token is gone."""
import hashlib, io, json, os, re, tempfile, unittest
from unittest.mock import patch
from contextlib import redirect_stdout
from _h import b, par, B4Case, FakeCF, OUT, ok

import config, pins

STEM = "cq7k2mp-b01"
VID = "0a1b2c3d-0000-4000-8000-0123456789ab"
CONSTS = {"job_account": "32ce15b8" + "a" * 24, "results_account": "b7fc7545" + "b" * 24, "zone_id": "c" * 32, "results_bucket": "pf-conf-results"}


class NoLaptopInTheLibrary(unittest.TestCase):
    """The library runs on ubuntu-latest: no sudo, no BSD stat, no laptop path, no fcntl lock, no seat."""
    FILES = ("broker.py", "parallel.py", "config.py", "pins.py")
    BAD = (("sudo", re.compile(r"\bsudo\b")), ("stat -f", re.compile(r"stat\s+-f")), ("/Users/", re.compile(r"/Users/")), ("fcntl", re.compile(r"\bfcntl\b")))

    def hits(self, name, text):
        return [label for label, rx in self.BAD if rx.search(text)]

    def test_no_laptop_construct_in_the_source(self):
        for fn in self.FILES:
            self.assertEqual(self.hits(fn, open(os.path.join(OUT, fn)).read()), [], fn)

    def test_the_scan_goes_red_on_a_planted_construct(self):
        for plant in ("os.system('sudo -u x ls')", "cmd = 'stat -f %m x'", "p = '/Users/x/dev'", "import fcntl"):
            self.assertTrue(self.hits("x.py", open(os.path.join(OUT, "broker.py")).read() + "\n" + plant), plant)


class DeleteGrammar(B4Case):
    def test_retired_stems_cannot_be_deleted_with_box_or_lane_scope(self):
        baseline = {"names": {"scripts": {"resident"}}, "ids": {}}
        with self.assertRaisesRegex(b.Refused, "lane prefix"):   # #4779: the retired tag makes no scope at all
            par.Scope("mr1214p-")
        for prefix in ("cq7k2ml-",):
            stem = prefix + "b01"
            for scope in (par.Scope(prefix, stem), par.Scope(prefix)):
                with self.assertRaisesRegex(b.Refused, "owned grammar"):
                    par.check_delete(scope, baseline, "scripts", stem + "-x")
        for scope in (par.Scope("cq7k2mp-", "cq7k2mp-b01"), par.Scope("cq7k2mp-")):
            par.check_delete(scope, baseline, "scripts", "cq7k2mp-b01-x")
        with self.assertRaises(b.Refused):
            par.check_baseline_clean(["mr1214p-b01-x"], [])


    def test_legacy_box_cleanup_refuses_before_any_provider_call(self):
        stem = "mr1214p-b01"
        for cleanup in (
            lambda: b.revoke_box_token(stem),
            lambda: b.owned_vultr_delete(stem, VID),
            lambda: b.owned_azure_rule_delete(stem, "unused", stem, None, None),
            lambda: b.destroy_box(stem),
            lambda: b.purge_prefix("box/" + stem + "/"),
        ):
            with self.assertRaisesRegex(b.Refused, "owned grammar"):
                cleanup()


class RevokeByName(B4Case):
    TAG = "cq7k2m"

    def setUp(self):
        super().setUp()
        b.OWN_IDS, b.BASE_TOKEN_IDS = {"a" * 32}, {"b" * 32}
        self.tid = "c" * 32
        self.mint = "fixture-mint-token"
        self.lead("mint.tok", self.mint)
        base = b.token_path(b.JOB_TOKEN_SHAPE, "mint", b.JOB_ACCT)
        self.item = b.token_path(b.JOB_TOKEN_SHAPE, "item", b.JOB_ACCT, self.tid)
        self.verify = b.token_path(b.JOB_TOKEN_SHAPE, "verify", b.JOB_ACCT)
        self.list_page = base + "?page=1&per_page=50"

    def test_known_token_is_deleted_but_fetch_stays_blocked_when_list_fails(self):
        b.cf = FakeCF({
            ("GET", self.item): [ok({"name": STEM + "-cf"}), (404, {})],
            ("DELETE", self.item): (204, {}),
            ("GET", self.list_page): (500, {}),
        })
        b.REVOKED.add(STEM)

        with self.assertRaisesRegex(b.Refused, "^the token list could not be read$"):
            b.revoke_box_token(STEM, self.tid)

        self.assertNotIn(STEM, b.REVOKED)
        self.assertEqual([(method, path == self.item) for _, method, path, _ in b.cf.calls],
                         [("GET", True), ("DELETE", True), ("GET", True), ("GET", False)])

    def test_a_failed_delete_is_never_retried(self):
        """pagefeather#3060: only an idempotent GET read is retried; a DELETE answered 503 gets no 2 s or 6 s read back-off (the token loop has its own, older retry of 5 s)."""
        sleeps = []
        b.SLEEP = lambda s: sleeps.append(s)
        b.cf = FakeCF({("GET", self.item): ok({"name": STEM + "-cf"}), ("DELETE", self.item): (503, {}), ("GET", self.list_page): ok([], result_info={"total_pages": 1})})
        try:
            b.revoke_cf_by_name(STEM, self.mint, self.tid)
        except b.Refused:
            pass
        self.assertNotIn(2, sleeps)   # the read back loop waits its own 5 s; the 2 s and 6 s of a read retry never appear
        self.assertNotIn(6, sleeps)

    def test_cf_read_only_reads(self):
        b.SLEEP = lambda s: None
        b.cf = FakeCF({("GET", "/x"): [(503, {}), (503, {}), (503, {}), ok([])]})
        self.assertEqual(b.cf_read("t", "/x")[0], 503)   # three tries, then the failure stands
        self.assertEqual([m for _, m, _, _ in b.cf.calls], ["GET", "GET", "GET"])

    def test_revoke_refuses_a_list_match_with_a_different_name_by_id(self):
        b.cf = FakeCF({
            ("GET", self.list_page): ok([{"id": self.tid, "name": STEM + "-cf"}],
                                       result_info={"total_pages": 1}),
            ("GET", self.item): ok({"name": "resident"}),
        })

        with self.assertRaisesRegex(b.Refused, "^the token name could not be confirmed by id$"):
            b.revoke_cf_by_name(STEM, self.mint)

        self.assertFalse(any(method == "DELETE" for _, method, _, _ in b.cf.calls))

    def test_revoke_item_404_with_known_value_requires_verify_401(self):
        value = "fixture-box-token"
        for status, expected in ((401, True), (200, False)):
            with self.subTest(verify=status):
                b.cf = FakeCF({
                    ("GET", self.item): (404, {}),
                    ("GET", self.verify): (status, {}),
                    ("GET", self.list_page): ok([], result_info={"total_pages": 1}),
                })

                gone, codes = b.revoke_cf_by_name(STEM, self.mint, self.tid, value)

                self.assertEqual(gone, expected)
                self.assertEqual(codes, {"delete": None, "verify": status, "get": 404})
                self.assertTrue(any(tok == value and method == "GET" and path == self.verify
                                    for tok, method, path, _ in b.cf.calls))
                self.assertFalse(any(method == "DELETE" for _, method, _, _ in b.cf.calls))

    def test_broker_fetch_gate_requires_a_complete_readback_by_name(self):
        base = "b" * 32
        ids = [self.tid, "d" * 32]
        live = dict.fromkeys(ids, STEM + "-cf")
        live[base] = "resident"
        calls = []

        def cf(tok, method, path, body=None):
            if "?" in path:
                calls.append("list")
                rows = [{"name": name, "id": tid} for tid, name in live.items()]
                if "readback" in calls:
                    rows.append({"name": STEM + "-cf", "id": ids[1]})
                return 200, {"result": rows, "result_info": {"total_pages": 1}}
            tid = path.rsplit("/", 1)[1]
            if method == "DELETE":
                del live[tid]
                if tid == ids[1]:
                    calls.append("readback")
                return 204, {}
            return (200, {"result": {"name": live[tid]}}) if tid in live else (404, {})

        b.cf = cf
        self.assertFalse(b.revoke_box_token(STEM, ids[0])["gone"])
        self.assertNotIn(STEM, b.REVOKED)
        self.assertEqual(calls, ["list", "readback", "list"])
        self.assertEqual(list(live.values()), ["resident"])
        calls.clear()
        self.assertTrue(b.revoke_box_token(STEM)["gone"])
        self.assertIn(STEM, b.REVOKED)


class OwnedVultrDelete(B4Case):
    TAG = "cq7k2m"
    def setUp(self):
        super().setUp()
        self.calls = []
        self._va = b.vultr_api

    def tearDown(self):
        b.vultr_api = self._va
        super().tearDown()

    def api(self, label, key="instance", lab="label"):
        state = {"gone": False}

        def f(method, path):
            self.calls.append((method, path))
            if method == "DELETE":
                state["gone"] = True; return 204, {}
            return (404, {}) if state["gone"] else (200, {key: {lab: label}})
        b.vultr_api = f

    def test_a_resident_label_is_never_sent_a_delete(self):
        for label in ("postern-mail", "my-temp", "pfbox-cq7k2mp-b02", "pfbox-cq7k2mp-b011", "pfbox-" + STEM + "x", ""):
            self.calls.clear(); self.api(label)
            with self.assertRaises(b.Refused, msg=label): b.owned_vultr_delete(STEM, VID)
            self.assertNotIn("DELETE", [c[0] for c in self.calls], label)

    def test_the_owned_label_is_deleted_and_read_404(self):
        self.api("pfbox-" + STEM)
        r = b.owned_vultr_delete(STEM, VID)
        self.assertEqual((r["delete"], r["get"], r["gone"]), (204, 404, True))

    def test_a_firewall_group_needs_the_sentinel_description(self):
        b.note_instance(STEM)
        self.addCleanup(b.HAD_INSTANCE.discard, STEM)
        self.api("postern-mail", "firewall_group", "description")
        with self.assertRaises(b.Refused): b.owned_vultr_delete(STEM, VID, "firewall")
        self.assertNotIn("DELETE", [c[0] for c in self.calls])
        self.calls.clear(); self.api("pfbox-" + STEM + " sentinel", "firewall_group", "description")
        self.assertTrue(b.owned_vultr_delete(STEM, VID, "firewall")["gone"])

    def group(self):
        b.HAD_INSTANCE.discard(STEM)
        self.addCleanup(b.HAD_INSTANCE.discard, STEM)
        self.calls.clear()
        self.api("pfbox-" + STEM + " sentinel", "firewall_group", "description")

    def test_a_group_of_a_stem_with_no_known_instance_is_never_sent_a_delete(self):   # #4895
        self.group()
        r = b.owned_vultr_delete(STEM, VID, "firewall")
        self.assertEqual((r["gone"], r["waiting"], [c[0] for c in self.calls]), (False, True, ["GET"]))
        self.group()
        b.note_instance(STEM)
        self.assertTrue(b.owned_vultr_delete(STEM, VID, "firewall")["gone"])

    def test_the_instance_this_process_deleted_frees_its_group(self):
        b.HAD_INSTANCE.discard(STEM)
        self.addCleanup(b.HAD_INSTANCE.discard, STEM)
        self.api("pfbox-" + STEM)
        self.assertTrue(b.owned_vultr_delete(STEM, VID)["gone"])
        self.assertIn(STEM, b.HAD_INSTANCE)

    def destroy(self, leftovers):
        halts = []
        sentinel = "pfbox-%s sentinel" % STEM
        young = {"delete": None, "get": 200, "gone": False, "waiting": True}
        with patch.object(b, "vultr_list", lambda path, key: [{"id": VID, "description": sentinel}]), \
                patch.object(b, "owned_vultr_delete", lambda stem, vid, what="instance": young), \
                patch.object(b, "vultr_leftovers", lambda stem=None: leftovers), \
                patch.object(b, "purge_prefix", lambda prefix: {"ok": True}), \
                patch.object(b, "halt_all", lambda why, account=True: halts.append(why)):
            r = b.destroy_box(STEM)
        return r, halts

    def test_destroy_box_does_not_halt_for_the_group_it_left_and_still_halts_for_anything_else(self):   # #4895
        sentinel = "pfbox-%s sentinel" % STEM
        r, halts = self.destroy({"instances": [], "firewall_groups": [sentinel]})
        self.assertEqual((r["gone"], r["waiting"], halts), (False, True, []))
        r, halts = self.destroy({"instances": ["pfbox-" + STEM], "firewall_groups": [sentinel]})
        self.assertEqual((r["gone"], r["waiting"], len(halts)), (False, False, 1))

    def test_the_sweep_keeps_the_group_of_an_instance_that_is_not_gone(self):   # #4982
        rows = {"/instances": [{"id": VID, "label": "pfbox-" + STEM}], "/firewalls": [{"id": "g1", "description": "pfbox-%s sentinel" % STEM}]}
        asked = []

        def delete(stem, vid, what="instance"):
            asked.append(what)
            return {"delete": 500, "get": 200, "gone": False}

        with patch.object(b, "vultr_list", lambda path, key: rows[path]), patch.object(b, "owned_vultr_delete", delete):
            r = b.vultr_sweep(STEM)
        self.assertEqual(asked, ["instance"])
        self.assertEqual(r["left"], ["instance pfbox-" + STEM, "firewall pfbox-%s sentinel" % STEM])

    def test_destroy_box_keeps_the_group_of_an_instance_that_is_not_gone_and_halts(self):   # #4982
        self.addCleanup(b.HAD_INSTANCE.discard, STEM)
        asked, halts = [], []

        def delete(stem, vid, what="instance"):
            asked.append(what)
            return {"delete": 500, "get": 200, "gone": False}

        with patch.object(b, "vultr_list", lambda path, key: [{"id": "g1", "description": "pfbox-%s sentinel" % STEM}]), \
                patch.object(b, "owned_vultr_delete", delete), patch.object(b, "vultr_leftovers", lambda stem=None: {}), \
                patch.object(b, "purge_prefix", lambda prefix: {"ok": True}), patch.object(b, "halt_all", lambda why, account=True: halts.append(why)):
            r = b.destroy_box(STEM, VID)
        self.assertEqual((asked, r["gone"], len(halts)), (["instance"], False, 1))

    def test_destroy_box_with_no_id_keeps_the_group_while_the_label_is_listed_or_the_list_is_unreadable(self):   # #4982
        self.addCleanup(b.HAD_INSTANCE.discard, STEM)
        b.note_instance(STEM)   # a sweep deleted another instance of the stem, so the group would be sent a DELETE
        for listed in (True, False):
            asked, halts = [], []

            def rows(path, key):
                if path == "/firewalls":
                    return [{"id": "g1", "description": "pfbox-%s sentinel" % STEM}]
                if listed:
                    return [{"id": VID, "label": "pfbox-" + STEM}]
                raise b.Refused("Vultr list instances unreadable (code 500)")

            def delete(stem, vid, what="instance"):
                asked.append(what)
                return {"delete": 204, "get": 404, "gone": True}

            with patch.object(b, "vultr_list", rows), patch.object(b, "owned_vultr_delete", delete), \
                    patch.object(b, "vultr_leftovers", lambda stem=None: {}), patch.object(b, "purge_prefix", lambda prefix: {"ok": True}), \
                    patch.object(b, "halt_all", lambda why, account=True: halts.append(why)):
                r = b.destroy_box(STEM)
            self.assertEqual((asked, r["gone"], len(halts)), ([], False, 1), listed)

    def test_a_non_uuid_id_is_refused_before_any_call(self):
        self.api("pfbox-" + STEM)
        with self.assertRaises(b.Refused): b.owned_vultr_delete(STEM, "../instances")
        self.assertEqual(self.calls, [])


class OwnedAzureRuleDelete(B4Case):
    TAG = "cq7k2m"
    HOST = "mr1214p-mysql-1"

    def arms(self, name):
        st = {"gone": False, "deleted": []}

        def get(server, rule):
            return (404, {}) if st["gone"] else (200, {"name": name})

        def delete(server, rule):
            st["gone"] = True; st["deleted"].append(rule); return 200
        return get, delete, st

    def test_a_rule_name_that_is_not_the_stem_is_refused(self):
        for rule in ("allow-office", "cq7k2mp-b02", STEM + "x", "x" + STEM, STEM.upper(), ""):
            get, delete, st = self.arms(rule)
            with self.assertRaises(b.Refused, msg=rule): b.owned_azure_rule_delete(STEM, self.HOST, rule, get, delete)
            self.assertEqual(st["deleted"], [], rule)

    def test_the_stem_rule_is_deleted_and_read_404(self):
        get, delete, st = self.arms(STEM)
        r = b.owned_azure_rule_delete(STEM, self.HOST, STEM, get, delete)
        self.assertEqual((r["get"], r["gone"], st["deleted"]), (404, True, [STEM]))

    def test_the_live_server_and_another_lanes_server_are_refused(self):
        for host in ("pf-mysql-test", "pf-mysql-test.mysql.database.azure.com", "mr1214w-mysql-1", "other-mysql-1"):
            get, delete, st = self.arms(STEM)
            with self.assertRaises(b.Refused, msg=host): b.owned_azure_rule_delete(STEM, host, STEM, get, delete)
            self.assertEqual(st["deleted"], [], host)


class FetchWaitsForTheRevoke(B4Case):
    TAG = "cq7k2m"
    def test_fetch_is_refused_until_the_token_is_revoked_and_read_404(self):
        b.REVOKED.clear()
        with self.assertRaises(b.Refused): b.fetch_outputs(STEM, os.path.join(self.tmp, "dest"))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "dest")))   # nothing was made, nothing fetched


class LogsCutIds(unittest.TestCase):
    def test_an_id_is_cut_to_eight_characters(self):
        full = "0123456789abcdef0123456789abcdef"
        self.assertEqual(b.clip_ids("acct " + full + " ok"), "acct 01234567 ok")
        self.assertEqual(b.clip_ids("vultr " + VID), "vultr 0a1b2c3d")
        self.assertEqual(b.clip_ids("short abcdef12 stays"), "short abcdef12 stays")

    def test_ids_next_to_underscore_letters_and_in_upper_case_are_cut(self):
        full = "0123456789abcdef0123456789abcdef"
        self.assertEqual(b.clip_ids("id_" + full + "_x"), "id_01234567_x")
        self.assertEqual(b.clip_ids("id=" + full.upper()), "id=01234567")
        self.assertEqual(b.clip_ids("ID_" + VID.upper() + "_z"), "ID_0A1B2C3D_z")
        self.assertEqual(b.clip_ids("x" + full), "x01234567")   # a non-hex letter before it still ends the run: the id is cut
        self.assertEqual(b.clip_ids(full + "0123"), "01234567")   # a longer hex run is one id

    def test_log_never_prints_a_long_id(self):
        buf = io.StringIO()
        with redirect_stdout(buf), patch.object(b, "LOG", os.devnull):
            b.log("run", "0123456789abcdef0123456789abcdef", VID)
        out = buf.getvalue()
        self.assertNotIn("0123456789abcdef0123", out); self.assertNotIn(VID, out)
        self.assertIn("01234567", out)


class DestroyLog(B4Case):
    TAG = "cq7k2m"
    def test_destroy_live_logs_the_rc_and_never_the_box_output(self):
        buf = io.StringIO()
        with patch.object(b, "box", lambda *a, **k: (1, "SECRETTAIL-output-of-box-py")), patch.object(b, "end_box_tokens", lambda *a, **k: None), \
                patch.object(b, "LOG", os.devnull), redirect_stdout(buf):
            os.makedirs(os.path.join(b.S, "state", STEM), exist_ok=True); open(os.path.join(b.S, "state", STEM, "ids.json"), "w").write("{}")
            b.LIVE["run"] = STEM
            b.destroy_live("t")
        self.assertNotIn("SECRETTAIL", buf.getvalue()); self.assertIn("rc 1", buf.getvalue())


class Config(unittest.TestCase):
    def test_a_cq_tag_builds_the_two_lanes(self):
        lanes, raw = config.lanes("cq7k2m", CONSTS)
        self.assertEqual((lanes.lane("p").prefix, lanes.lane("w").prefix), ("cq7k2mp-", "cq7k2mw-"))
        self.assertIsInstance(raw, bytes)

    def test_a_bad_tag_or_account_is_refused(self):
        for tag in ("mr1214", "cq7k2", "cq7k2mm", "CQ7K2M", "cq7k2-", ""):
            with self.assertRaises(b.Refused, msg=tag): config.lanes(tag, CONSTS)
        with self.assertRaises(b.Refused): config.lanes("cq7k2m", dict(CONSTS, job_account="fabcb25d" + "a" * 24))   # production is never a lane

    def test_the_owned_grammar_is_fixed(self):
        for ok in ("cq7k2mp-b01", "cq0000w-b99"):
            self.assertTrue(par.OWNED_STEM_RE.fullmatch(ok), ok)
        for bad in ("cq7k2mx-b01", "cq7k2mp-b1", "cq7k2mp-b001", "mr1214p-b01", "cq7k2mp-b01 "):
            self.assertFalse(par.OWNED_STEM_RE.fullmatch(bad), bad)

    def test_a_legacy_stem_is_refused_in_a_configured_cq_round(self):
        saved = b.SPRINT
        try:
            b.SPRINT = "cq7k2m"
            with self.assertRaises(b.Refused): b._stem_of_lane("mr1214p-b01")
        finally:
            b.SPRINT = saved


class NoEnvironmentDecision(unittest.TestCase):
    """MUST 31.4: no decision value comes from the environment; the only reads are the box call's runner variables and the pinned secrets."""

    def test_the_library_reads_the_environment_in_one_place_each(self):
        want = {"broker.py": 1, "parallel.py": 0, "config.py": 0, "make_lead_baselines.py": 0}   # broker: the minimal runner variables of a box call; pins.py reads only its `environ` argument default
        for fn, n in want.items():
            text = open(os.path.join(OUT, fn)).read()
            self.assertEqual(len([l for l in text.splitlines() if re.search(r"os\.environ|getenv", l)]), n, fn)
            self.assertNotIn("PF_CONF_", text.replace("PF_CONF_*", ""), fn)

    def test_unset_constants_refuse_by_name(self):
        for k in config.REQUIRED:
            c = dict(CONSTS); c[k] = None
            with self.assertRaises(b.Refused, msg=k) as cm: config.lanes("cq7k2m", c)
            self.assertIn(k, str(cm.exception))
        obj, _ = config.lanes("cq7k2m")   # the shipped constants (lead ca1216 follow-up) build a valid lanes object
        self.assertEqual((obj.results["account"], obj.results["buckets"]["p"]), (config.CONSTANTS["results_account"], "pf-conformance-results"))
        self.assertTrue(config.CONSTANTS["results_account"].startswith("b7fc7545"))
        self.assertEqual(config.CONSTANTS["azure_admin_user"], "pfadmin")


class SecretPins(unittest.TestCase):
    NAME = "CF_MINT_TOKEN"

    def table(self, *vals, name=None):
        p = os.path.join(tempfile.mkdtemp(dir=os.environ.get("TMPDIR")), "pins.json")
        json.dump({name or self.NAME: [pins.pin_of(name or self.NAME, v) for v in vals]}, open(p, "w"))
        self.addCleanup(lambda: os.path.exists(p) and os.unlink(p))
        return p

    def test_the_pin_is_domain_name_value_and_never_the_bare_hash(self):
        v = "tok-0123456789"
        want = hashlib.sha256(b"pf-conformance-pin-v1\0" + self.NAME.encode() + b"\0" + v.encode()).hexdigest()
        self.assertEqual(pins.pin_of(self.NAME, v), want)
        self.assertNotEqual(want, hashlib.sha256(v.encode()).hexdigest())
        self.assertNotEqual(pins.pin_of("CF_SWEEP_TOKEN", v), want)   # the name is inside the hash

    def test_a_matching_value_loads_and_a_rotation_accepts_either_pin(self):
        p = self.table("old-value", "new-value")
        for v in ("old-value", "new-value"):
            self.assertEqual(pins.load_secret(self.NAME, {self.NAME: v}, p), v)

    def test_a_replaced_absent_empty_or_unpinned_secret_is_refused_by_name_only(self):
        p = self.table("good-value")
        for env, code in (({self.NAME: "attacker-value"}, "PIN_MISMATCH"), ({}, "PIN_ABSENT"), ({self.NAME: ""}, "PIN_ABSENT"), ({self.NAME: "good-value\n"}, "PIN_MISMATCH")):
            with self.assertRaises(b.Refused, msg=code) as cm: pins.load_secret(self.NAME, env, p)
            m = str(cm.exception)
            self.assertEqual(m, "%s %s" % (code, self.NAME))
            self.assertNotIn("attacker-value", m); self.assertNotIn(pins.pin_of(self.NAME, "attacker-value"), m)
        with self.assertRaises(b.Refused) as cm: pins.load_secret("VULTR_API_KEY", {"VULTR_API_KEY": "x"}, p)
        self.assertEqual(str(cm.exception), "PIN_NOT_DEFINED VULTR_API_KEY")

    def test_a_bad_pin_file_fails_closed(self):
        d = tempfile.mkdtemp(dir=os.environ.get("TMPDIR"))
        for body in ("not json", "[]", json.dumps({self.NAME: []}), json.dumps({self.NAME: ["a" * 64] * 3}), json.dumps({self.NAME: ["XYZ"]}), json.dumps({"lower": ["a" * 64]})):
            p = os.path.join(d, "p.json"); open(p, "w").write(body)
            with self.assertRaises(b.Refused, msg=body): pins.load_secret(self.NAME, {self.NAME: "v"}, p)
        with self.assertRaises(b.Refused): pins.load_secret(self.NAME, {self.NAME: "v"}, os.path.join(d, "missing.json"))

    def test_inputs_from_env_makes_no_input_when_one_secret_is_replaced(self):
        names = list(config.SECRET_NAMES.values()) + [config.azure_secret_name(par.host_server(h)) for h in config.round_hosts()]
        env = {n: "v-" + n for n in names}
        d = tempfile.mkdtemp(dir=os.environ.get("TMPDIR")); p = os.path.join(d, "pins.json")
        json.dump({n: [pins.pin_of(n, env[n])] for n in names}, open(p, "w"))
        consts = dict(CONSTS, azure_admin_user="pfadmin")
        got = b.inputs_from_env(env, p, consts)   # the control: every secret matches
        self.assertEqual(got["mint.tok"], "v-CF_MINT_TOKEN"); self.assertIn("BOX_R2_SECRET=v-RESULTS_R2_SECRET_ACCESS_KEY", got["box.env"])
        self.assertEqual(sum(1 for k in got if k.startswith("azure-admin-")), 5)
        for n in names:
            with self.assertRaises(b.Refused, msg=n) as cm: b.inputs_from_env(dict(env, **{n: "replaced"}), p, consts)
            self.assertEqual(str(cm.exception), "PIN_MISMATCH " + n)


if __name__ == "__main__":
    unittest.main()
