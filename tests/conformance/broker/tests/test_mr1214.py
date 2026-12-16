"""One class per MUST of ernst's TM-MR1214 (#2548 comment 7716275667) that the broker carries, each with a red case that goes red when its control is removed. Offline; every id is fake.
MUST 1 (no laptop path or account id in the repo) is in test_mint_creds.Names; MUST 11 (the selftest) and the mutants are in test_scan.SelfTest; MUST 13 to 16 broker side, here and in
test_mint_creds.AccountMint."""
import json, os, threading, unittest
from _h import b, par, mk, B4Case, FakeCF, ok, state, make_inv, routes_for, make_receipt_for, H, PAID, FREE, JOB_BODY, RECEIPT_FILES

BASE = {"names": {"scripts": {"resident"}, "r2": {"resbucket"}, "d1": {"resdb"}, "kv": {"kvres"}, "hyperdrive": {"hdres"}}, "ids": {"kv": {H("c")}, "d1": {"d1-uuid-0001"}}}


class Must2LaneFile(B4Case):
    """MUST 2: a lane is (account, prefix) from the lead's file; nothing else makes a lane; one process per lane."""

    def obj(self):
        return b.synthetic_lanes_obj(os.path.join(self.tmp, "run"))

    def test_a_lane_not_in_the_file_is_refused(self):
        with self.assertRaises(b.Refused): b.configure_lane(self.lanes, "z")
        with self.assertRaises(b.Refused): self.lanes.lane("z")

    def test_a_prefix_must_match_the_grammar_and_the_letter(self):
        for bad in ("mr1214-", "mr1214p", "mr1214pp-", "rc1212-", "mr1214P-", "mr1214p-b", "xmr1214p-", "mr1214p--", ""):
            o = self.obj(); o["lanes"]["p"]["prefix"] = bad
            with self.assertRaises(b.Refused, msg=bad): par.parse_lanes(o)
        o = self.obj(); o["lanes"]["p"]["prefix"] = "mr1214w-"   # the letter of the lane is its prefix letter
        with self.assertRaises(b.Refused): par.parse_lanes(o)
        self.assertTrue(par.parse_lanes(self.obj()))   # the control: the good file parses

    def test_a_prefix_of_another_prefix_and_a_duplicate_are_refused(self):
        o = self.obj(); o["lanes"]["w"]["prefix"] = "mr1214p-"
        with self.assertRaises(b.Refused): par.parse_lanes(o)
        o = self.obj(); o["declared"]["l"]["prefix"] = "mr1214p-"
        with self.assertRaises(b.Refused): par.parse_lanes(o)

    def test_the_schema_is_strict(self):
        for mut in (lambda o: o.__setitem__("extra", 1), lambda o: o.pop("results"), lambda o: o.__setitem__("schema", 2), lambda o: o.__setitem__("run_root", "relative/run"),
                    lambda o: o["lanes"]["p"].__setitem__("extra", 1), lambda o: o["paths"].pop("lead_dir"), lambda o: o["lanes"]["p"].__setitem__("max_boxes", 0),
                    lambda o: o["lanes"]["p"].__setitem__("parallel", True), lambda o: o["lanes"]["p"].__setitem__("account", "short"), lambda o: o["accounts"].clear()):
            o = self.obj(); mut(o)
            with self.assertRaises(b.Refused): par.parse_lanes(o)

    def test_a_second_process_on_a_lane_is_refused_and_another_lane_is_not(self):
        root = os.path.join(self.tmp, "run"); os.makedirs(root)
        fd = par.lane_lock(root, PAID, "mr1214p-")
        with self.assertRaises(b.Refused): par.lane_lock(root, PAID, "mr1214p-")
        fd2 = par.lane_lock(root, PAID, "mr1214w-")   # the control: another lane of the same account is a different lock
        held = par.other_locks_held(root, PAID, "mr1214p-")
        self.assertEqual(len(held), 1); self.assertIn("mr1214w-", held[0])
        os.close(fd); os.close(fd2)
        self.assertEqual(par.other_locks_held(root, PAID, "mr1214p-"), [])

    def test_a_lock_path_outside_the_run_root_is_refused(self):
        """ernst #2559 finding 8: lane_lock has no path parameter (a second lock file for the same lane is not possible), and a locks dir that is a link out of the run root is refused."""
        root = os.path.join(self.tmp, "run"); os.makedirs(root)
        with self.assertRaises(TypeError): par.lane_lock(root, PAID, "mr1214p-", path=os.path.join(root, "locks", "x.lock"))
        linked = os.path.join(self.tmp, "run-linked"); os.makedirs(linked); os.makedirs(os.path.join(self.tmp, "out"))
        os.symlink(os.path.join(self.tmp, "out"), os.path.join(linked, "locks"))
        with self.assertRaises(b.Refused): par.lane_lock(linked, PAID, "mr1214p-")
        self.assertEqual(os.listdir(os.path.join(self.tmp, "out")), [])   # no lock file was made out of the root
        inside = os.path.join(self.tmp, "run-inside"); os.makedirs(os.path.join(inside, "other"))
        os.symlink(os.path.join(inside, "other"), os.path.join(inside, "locks"))   # a link that stays under the root is still not THE locks dir
        with self.assertRaises(b.Refused): par.lane_lock(inside, PAID, "mr1214p-")
        self.assertEqual(os.listdir(os.path.join(inside, "other")), [])
        fd = par.lane_lock(root, PAID, "mr1214p-"); os.close(fd)   # the control

    def test_the_broker_takes_the_lock_before_it_reads_or_mints(self):
        b.LOCK["fd"] = None
        b.acquire_lock()
        self.assertIsNotNone(b.LOCK["fd"])
        with self.assertRaises(b.Refused): par.lane_lock(b.RUN_ROOT, b.JOB_ACCT, b.PREFIX)
        os.close(b.LOCK["fd"]); b.LOCK["fd"] = None


class Must3Stem(B4Case):
    """MUST 3: a box stem is single-use; every name of a box starts with its stem; a sibling's names are not this box's."""

    def test_two_boxes_on_one_stem_are_refused(self):
        sd = os.path.join(self.tmp, "state")
        self.assertEqual(par.claim_stem(sd, "mr1214p-", "mr1214p-b01"), "mr1214p-b01")
        with self.assertRaises(b.Refused): par.claim_stem(sd, "mr1214p-", "mr1214p-b01")   # the same stem again
        with self.assertRaises(b.Refused): par.claim_run(sd, "mr1214p-", 1)   # by number too
        self.assertEqual(par.claim_run(sd, "mr1214p-", 2), "mr1214p-b02")   # the control: a new id is taken
        for bad in ("mr1214w-b03", "mr1214p-b100", "mr1214p-b3", "rc1212-b03", "../mr1214p-b03", "mr1214p-b03/x"):
            with self.assertRaises(b.Refused, msg=bad): par.claim_stem(sd, "mr1214p-", bad)

    def test_two_threads_racing_for_one_stem_one_wins(self):
        sd = os.path.join(self.tmp, "state"); won, lost = [], []
        def go():
            try: par.claim_stem(sd, "mr1214p-", "mr1214p-b05"); won.append(1)
            except b.Refused: lost.append(1)
        ts = [threading.Thread(target=go) for _ in range(8)]
        [t.start() for t in ts]; [t.join() for t in ts]
        self.assertEqual((len(won), len(lost)), (1, 7))

    def test_a_stem_owns_its_six_shapes_and_nothing_longer(self):
        for n in ("mr1214p-b07", "mr1214p-b07-x", "site-mr1214p-b07-a", "wp-mr1214p-b07", "wp-wfp-mr1214p-b07", "wp-wfp-probe-mr1214p-b07-x", "pf-sa-mr1214p-b07-media", "mr1214pb07a", "wp-mr1214pb07a-x"):
            self.assertTrue(par.owned("mr1214p-b07", n), n)
        for n in ("mr1214p-b08", "mr1214p-b070", "mr1214p-b0", "mr1214pb070", "wp-mr1214pb070", "wp-wfp-mr1214p-b070", "mr1214w-b07", "mr1214wb07", "xmr1214p-b07", "postern", "resident", "", "pf-purge-budget", "mr1214p-b07#dup2"):
            self.assertFalse(par.owned("mr1214p-b07", n), n)
        for not_str in (None, 7, b"mr1214p-b07", ["mr1214p-b07"]):
            self.assertFalse(par.owned("mr1214p-b07", not_str))
        for bad_stem in (None, "", "mr1214p-", "mr1214p-b07x", "rc1212-b07"):
            self.assertFalse(par.owned(bad_stem, "mr1214p-b07"))

    def test_b01_does_not_own_a_b010_name_with_or_without_hyphens(self):
        """The coordinator's point: a plain prefix test lets box b01 own b010 names."""
        for stem in ("mr1214p-b01", "mr1214w-b01"):
            pfx = stem[:8]
            for n in (stem + "0", stem + "09-x", "wp-" + stem + "0", pfx + "b010", "wp-wfp-" + pfx + "b010", "site-" + pfx + "b019x", "pf-sa-" + stem + "1"):
                self.assertFalse(par.owned(stem, n), n)
            for n in (stem, stem + "-x", pfx + "b01", pfx + "b01a", "wp-" + pfx + "b01a-x"):
                self.assertTrue(par.owned(stem, n), n)
        self.assertTrue(par.lane_owned("mr1214p-", "mr1214pb12x") and par.lane_owned("mr1214p-", "mr1214p-b99-x"))
        self.assertFalse(par.lane_owned("mr1214p-", "mr1214p-b100")); self.assertFalse(par.lane_owned("mr1214p-", "mr1214w-b01"))

    def test_the_sweep_of_one_box_leaves_a_sibling_alone(self):
        scope = par.Scope("mr1214p-", "mr1214p-b01", ("mr1214l-",))
        self.assertEqual(par.classify(scope, BASE, "scripts", "mr1214p-b01-x"), "owned")
        self.assertEqual(par.classify(scope, BASE, "scripts", "mr1214p-b02-x"), "declared")   # a sibling box of the lane
        self.assertEqual(par.classify(scope, BASE, "scripts", "mr1214l-b01"), "declared")   # another lane or user on the account
        self.assertEqual(par.classify(scope, BASE, "scripts", "stranger"), "unknown")
        for sib in ("mr1214p-b02-x", "wp-wfp-mr1214p-b02", "mr1214pb02a"):
            with self.assertRaises(b.Refused): par.check_delete(scope, BASE, "scripts", sib)

    def test_a_lane_wide_sweep_is_refused_while_a_box_is_live(self):
        api, lb = self.lead_set(); b.OWN_IDS = {"x"}
        b.cf = FakeCF(routes_for(api, PAID, None))
        b.LIVE.bind("mr1214p-b01")
        try:
            with self.assertRaises(b.Refused): b.diff_and_sweep(sweep=True)   # stem None and a live box
            self.assertEqual(b.cf.calls, [])   # refused before any API call
            self.assertTrue(b.diff_and_sweep(sweep=True, stem="mr1214p-b01")["clean"])   # the control: the box's own sweep runs
        finally:
            b.LIVE.unbind()
        self.assertTrue(b.diff_and_sweep(sweep=True)["clean"])   # no box live: the lane-wide sweep runs

    def test_the_vultr_leftover_filter_is_by_stem(self):
        calls = []
        class R:
            def __init__(s, d): s.d = d
            def __enter__(s): return s
            def __exit__(s, *a): pass
            def read(s): return json.dumps(s.d).encode()
        def fake(req, timeout=0):
            calls.append(req.full_url)
            if "instances" in req.full_url:
                # the labels box.py really writes (pfbox-<run>), plus one bare stem (still counted) and other lanes and names (never counted)
                return R({"instances": [{"label": "pfbox-mr1214p-b01"}, {"label": "pfbox-mr1214p-b010"}, {"label": "mr1214p-b02"}, {"label": "pfbox-mr1214w-b01"}, {"label": "other"}, {"label": "pfbox-other"}]})
            return R({"firewall_groups": [{"description": "pfbox-mr1214p-b01 sentinel"}, {"description": "pfbox-mr1214p-b010 sentinel"}, {"description": "mr1214p-b02 sentinel"}]})
        b.VULTR_KEY_FILE = os.path.join(self.tmp, "vk"); open(b.VULTR_KEY_FILE, "w").write("vultr-key-0123456789abcdef\n")
        saved = b.urllib.request.urlopen; b.urllib.request.urlopen = fake
        try:
            self.assertEqual(b.vultr_leftovers("mr1214p-b01"), {"instances": ["pfbox-mr1214p-b01"], "firewall_groups": ["pfbox-mr1214p-b01 sentinel"]})
            self.assertEqual(b.vultr_leftovers("mr1214p-b02"), {"instances": ["mr1214p-b02"], "firewall_groups": ["mr1214p-b02 sentinel"]})   # a bare stem is still a leftover
            self.assertEqual(sorted(b.vultr_leftovers()["instances"]), ["mr1214p-b02", "pfbox-mr1214p-b01", "pfbox-mr1214p-b010"])   # no stem: the lane
        finally:
            b.urllib.request.urlopen = saved

    def test_the_leftover_label_is_the_one_box_py_writes(self):
        # #2548 lead 17: the fake above once used bare stems while box.py labels "pfbox-<run>", so the real check never matched. Read box.py itself.
        src = open(os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(b.__file__)), "..", "..", "..", "tools", "box", "box.py"))).read()
        self.assertIn('create(api, "%s" + run,' % b.BOX_LABEL_PREFIX, src)
        self.assertIn('{"description": label + " sentinel"}', src)

    def test_box_state_is_per_box(self):
        results = {}
        def box(st):
            b.LIVE.bind(st); b.LIVE["tokvals"].append("val-" + st); results[st] = list(b.LIVE["tokvals"]); b.LIVE.unbind()
        ts = [threading.Thread(target=box, args=(s,)) for s in ("mr1214p-b01", "mr1214p-b02")]
        [t.start() for t in ts]; [t.join() for t in ts]
        self.assertEqual(results, {"mr1214p-b01": ["val-mr1214p-b01"], "mr1214p-b02": ["val-mr1214p-b02"]})


class Must4Names(B4Case):
    """MUST 4: the box names are the broker's, not the job's."""

    def test_the_env_is_owned_by_the_stem(self):
        env = par.box_env("mr1214p-b07")
        self.assertEqual(env, {"NAMESPACE": "mr1214p-b07", "WFP_OUTBOUND": "wp-wfp-mr1214p-b07", "WFP_SITEMAP_TITLE": "mr1214p-b07", "WFP_PROBE": "wp-wfp-probe-mr1214p-b07", "WFP_STATE_BUCKET": "mr1214p-b07-state"})
        self.assertTrue(all(par.owned("mr1214p-b07", v) for v in env.values()))
        for bad in (None, "", "mr1214p-b7", "rc1212-b01", "mr1214p-b07x"):
            with self.assertRaises(b.Refused, msg=bad): par.box_env(bad)

    def test_a_job_that_sets_a_name_differently_or_keeps_a_live_default_is_refused(self):
        par.check_box_env("mr1214p-b07", par.box_env("mr1214p-b07"))   # the control
        par.check_box_env("mr1214p-b07", {})
        for env in ({"NAMESPACE": "wp-wfp"}, {"WFP_OUTBOUND": "wp-dispatch"}, {"WFP_PROBE": "wp-wfp-probe-other"}, {"WFP_STATE_BUCKET": "wp-on-cf-tfstate"}, {"NAMESPACE": "mr1214p-b08"},
                    {"SHARED_DISPATCHER": "wp-dispatch"}, {"WFP_ZONE_ID": "z" * 32}, {"WFP_CUSTOM_DOMAIN": "x.example"}, {"SITE_WP": "pf-purge-budget"}, {"X": "wp-on-cf-tfstate"}):
            with self.assertRaises(b.Refused, msg=env): par.check_box_env("mr1214p-b07", env)

    def test_the_creds_carry_the_brokers_names_only(self):
        kv = {"CLOUDFLARE_API_TOKEN": "t" * 40, "CLOUDFLARE_ACCOUNT_ID": PAID}
        kv.update(par.box_env("mr1214p-b01"))
        self.assertTrue(b.validate_creds(kv, (), False, stem="mr1214p-b01"))
        with self.assertRaises(b.Refused): b.validate_creds(dict(kv, NAMESPACE="wp-wfp"), (), False, stem="mr1214p-b01")
        with self.assertRaises(b.Refused): b.validate_creds(dict(kv, SHARED_DISPATCHER="wp-dispatch"), (), False, stem="mr1214p-b01")


class Must5Resident(B4Case):
    """MUST 5: a resident Worker, D1, R2 bucket, KV namespace (and the rest) pass the diff untouched and cannot be deleted."""
    SC = par.Scope("mr1214p-", "mr1214p-b01", ("mr1214l-",))

    def test_a_resident_of_every_kind_cannot_be_deleted(self):
        for kind, name, oid in (("scripts", "resident", None), ("r2", "resbucket", None), ("d1", "resdb", "d1-uuid-0001"), ("kv", "kvres", H("c")), ("hyperdrive", "hdres", H("d")), ("scripts", "pf-purge-budget", None)):
            with self.assertRaises(b.Refused, msg=(kind, name)):
                par.check_delete(self.SC, BASE, kind, name, oid, read_name=lambda k, i, n=name: n, own_ids={"own"})

    def test_a_resident_named_like_the_box_is_refused_at_the_baseline(self):
        for name in ("mr1214p-b01-x", "wp-wfp-mr1214pb01", "mr1214w-b09", "site-mr1214lb01"):
            with self.assertRaises(b.Refused, msg=name): par.check_baseline_clean([name], ["mr1214p-", "mr1214w-", "mr1214l-"])
        par.check_baseline_clean(["resident", "postern", "pf-purge-budget"], ["mr1214p-"])   # the control

    def test_a_resident_passes_the_diff_untouched(self):
        rep = DiffHelper.diff(self, lambda a, l: None)
        self.assertFalse(rep["to_delete"] or rep["left"] or rep["missing"] or rep["modified"])

    def test_a_resident_whose_id_is_swapped_under_its_name_is_not_deleted(self):
        """delete reads the name BY ID right before the DELETE: an id that now answers another name is refused."""
        api, lb = self.lead_set(); b.OWN_IDS = {"x"}
        new = {"id": H("1"), "name": "wp-wfp-mr1214p-b01-hd", "origin": {"host": "h"}}
        item = "/accounts/%s/hyperdrive/configs/%s" % (PAID, H("1"))
        r = routes_for(api, PAID, None)
        r[("GET", b.list_path("hyperdrive"))] = [ok(api["hyperdrive"] + [new]), ok(api["hyperdrive"] + [new])]
        r[("GET", item)] = ok({"id": H("1"), "name": "hdres"})   # the id now answers a resident's name
        r[("DELETE", item)] = ok({})
        b.cf = FakeCF(r)
        with self.assertRaises(b.Refused): b.diff_and_sweep(sweep=True, stem="mr1214p-b01")
        self.assertFalse([c for c in b.cf.calls if c[1] == "DELETE"])

    def test_the_four_resident_kinds_never_appear_in_to_delete(self):
        rep = DiffHelper.diff(self, lambda a, l: (a["scripts"][0].__setitem__("etag", "changed"), a["r2"]["buckets"].append({"name": "stray"})), scope=par.Scope("mr1214p-", "mr1214p-b01", ()))
        self.assertEqual(rep["modified"], ["resident"]); self.assertEqual(rep["left"]["r2"], ["stray"]); self.assertFalse(rep["to_delete"])

    def test_a_token_is_deleted_only_by_its_shape_and_never_the_brokers_own(self):
        for name in ("lead-token", "mr1214p-lead-key", "mr1214p-b01", "mr1214p-b01-cf-x", "mr1214p-b02-cf", "mr1214w-b01-cf"):   # gitleaks:allow (a fake test value)
            with self.assertRaises(b.Refused, msg=name): par.check_delete(self.SC, BASE, "tokens", name, H("3"), own_ids={"own"})
        par.check_delete(self.SC, BASE, "tokens", "mr1214p-b01-cf", H("3"), own_ids={"own"})   # the control
        with self.assertRaises(b.Refused): par.check_delete(self.SC, BASE, "tokens", "mr1214p-b01-cf", "own", own_ids={"own"})

    def test_a_kind_that_is_never_swept_is_refused(self):
        for kind in ("zones", "ca_certs", "subscriptions", "subdomain", "do", "acct_tokens", "nonsense"):
            with self.assertRaises(b.Refused, msg=kind): par.check_delete(self.SC, BASE, kind, "mr1214p-b01-x", H("5"), read_name=lambda k, i: "mr1214p-b01-x", own_ids={"o"})


class DiffHelper:
    @staticmethod
    def diff(case, mutate, scope=None):
        api, lb = state()
        mutate(api, lb)
        lbl = case.loaded(lb)
        return b.compare(make_inv(api, "p", lbl), lbl, scope=scope)


class Must6Classes(B4Case):
    """MUST 6: the diff has four classes: a owned, b declared-other, c baseline, d unknown."""
    SC = par.Scope("mr1214p-", "mr1214p-b01", ("mr1214l-",))

    def test_class_a_owned(self):
        for kind, n in (("scripts", "wp-wfp-mr1214p-b01"), ("kv", "site-mr1214p-b01"), ("r2", "pf-sa-mr1214p-b01-m")):
            self.assertEqual(par.classify(self.SC, BASE, kind, n), "owned")

    def test_class_b_declared_other(self):
        for n in ("mr1214l-b01-x", "mr1214p-b02", "wp-wfp-mr1214pb02a", "mr1214lb03"):
            self.assertEqual(par.classify(self.SC, BASE, "scripts", n), "declared", n)

    def test_class_c_baseline_by_name_or_id_even_when_the_name_looks_owned(self):
        self.assertEqual(par.classify(self.SC, BASE, "scripts", "resident"), "baseline")
        self.assertEqual(par.classify(self.SC, BASE, "kv", "renamed", H("c")), "baseline")   # by id
        b2 = {"names": {"scripts": {"mr1214p-b01-x"}}, "ids": {}}
        self.assertEqual(par.classify(self.SC, b2, "scripts", "mr1214p-b01-x"), "baseline")   # in the baseline: not owned (and the loader refuses such a baseline)

    def test_class_d_unknown_is_left_and_not_clean(self):
        self.assertEqual(par.classify(self.SC, BASE, "scripts", "stranger"), "unknown")
        rep = DiffHelper.diff(self, lambda a, l: a["scripts"].append({"id": "stranger", "modified_on": "t", "etag": "e"}), scope=self.SC)
        self.assertEqual(rep["left"]["scripts"], ["stranger"]); self.assertFalse(rep["to_delete"])

    def test_declared_names_are_reported_not_judged(self):
        rep = DiffHelper.diff(self, lambda a, l: a["scripts"].append({"id": "mr1214p-b02-x", "modified_on": "t", "etag": "e"}), scope=self.SC)
        self.assertEqual(rep["declared"]["scripts"], ["mr1214p-b02-x"]); self.assertFalse(rep["to_delete"]); self.assertFalse(rep["left"])


class Must7Halt(B4Case):
    """MUST 7: a halt is per account; the tokens go first, then the boxes."""

    def test_a_halt_file_of_the_account_stops_the_other_lane(self):
        par.write_halt(b.RUN_ROOT, PAID, "lane p saw a leak", "mr1214p-")
        self.lane("w")
        self.assertIn("leak", b.HALT["why"])   # lane w reads lane p's halt
        with self.assertRaises(b.Refused): par.check_not_halted(b.RUN_ROOT, PAID)
        self.lead("mint.tok", "mint-cred-value-0123456789abcdef\n")
        with self.assertRaises(b.Refused) as cm: b.mint_cf("mr1214w-b01", {"policies": []})
        self.assertIn("halted", str(cm.exception))

    def test_without_a_halt_file_the_mint_is_not_refused_for_it(self):
        self.assertIsNone(par.read_halt(b.RUN_ROOT, PAID)); par.check_not_halted(b.RUN_ROOT, PAID)

    def test_a_halt_file_that_cannot_be_read_is_a_halt(self):
        p = par.halt_path(b.RUN_ROOT, PAID); os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "w").write("{not json")
        self.assertIn("unreadable", par.read_halt(b.RUN_ROOT, PAID))
        with self.assertRaises(b.Refused): par.check_not_halted(b.RUN_ROOT, PAID)

    def test_a_halt_is_for_the_account_not_for_another_account(self):
        par.write_halt(b.RUN_ROOT, PAID, "x")
        self.assertIsNone(par.read_halt(b.RUN_ROOT, "9" * 32))
        self.assertFalse(par.write_halt(b.RUN_ROOT, PAID, "second"))   # the first reason stands
        self.assertEqual(par.read_halt(b.RUN_ROOT, PAID), "x")

    def test_halt_deletes_every_live_boxs_tokens_first_then_destroys(self):
        order = []
        saved = (b.end_box_tokens, b.destroy_live)
        b.end_box_tokens = lambda why: order.append(("tokens", b.LIVE["run"]))
        b.destroy_live = lambda why: order.append(("destroy", b.LIVE["run"]))
        try:
            for st in ("mr1214p-b01", "mr1214p-b02"):   # two live boxes, as two box threads would have registered them
                b.LIVE._by[st] = {"run": st, "tokens": None, "tokvals": [], "tokids": [], "creds": None}
            b.halt_all("a leak")
        finally:
            b.end_box_tokens, b.destroy_live = saved
        kinds = [o[0] for o in order]
        self.assertEqual(sorted(o[1] for o in order if o[0] == "tokens"), ["mr1214p-b01", "mr1214p-b02"])
        self.assertEqual(kinds, ["tokens", "tokens", "destroy", "destroy"])   # every box's tokens before any box is destroyed
        self.assertIn("leak", par.read_halt(b.RUN_ROOT, PAID))   # the account file is written first

    def test_the_signal_path_does_not_write_the_account_file(self):
        saved = (b.end_box_tokens, b.destroy_live)
        b.end_box_tokens = lambda why: True; b.destroy_live = lambda why: None
        try:
            b.halt_all("interrupted", account=False)
        finally:
            b.end_box_tokens, b.destroy_live = saved
        self.assertIsNone(par.read_halt(b.RUN_ROOT, PAID))


class Must8Split(B4Case):
    """MUST 8 (the rest is in test_mint_creds.ResultsAccount): the results account is in no lane, a box token never reaches it."""

    def test_a_presign_is_limited_to_the_lane_prefix(self):
        ep = "https://%s.r2.cloudflarestorage.com" % FREE
        self.assertTrue(b._sign("GET", "/mr1214p-results/box/mr1214p-b03/k", {}, ep, "kid", "secret"))
        for path in ("/mr1214p-results/box/mr1214w-b03/k", "/mr1214p-results/box/k", "/mr1214p-results/other/mr1214p-b03/k", "/mr1214w-results/box/mr1214p-b03/k"):
            with self.assertRaises(b.Refused, msg=path): b._sign("GET", path, {}, ep, "kid", "secret")

    def test_a_baseline_with_a_results_bucket_is_refused(self):
        api, lb = state(); lb["r2"]["mr1214p-results"] = 0
        with self.assertRaises(b.Refused): self.loaded(lb)

    def test_no_minted_policy_may_name_the_results_account(self):
        pols = {"policies": [{"effect": "allow", "resources": {"com.cloudflare.api.account.%s" % FREE: "*"}, "permission_groups": [{"id": "g1"}]}]}
        with self.assertRaises(b.Refused): b.check_scopes(pols, {"g1": {"name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}}, {"Workers Scripts Write"})


class Must9Caps(B4Case):
    """MUST 9: caps, and the c1 (exclusive) row."""

    def test_max_boxes_covers_planned_plus_retries(self):
        self.assertEqual(par.check_caps(self.lanes, "p", 8, 4)["max_boxes"], 12)
        for planned, retries in ((9, 4), (12, 1), (13, 0)):
            with self.assertRaises(b.Refused, msg=(planned, retries)): par.check_caps(self.lanes, "p", planned, retries)

    def test_parallel_may_not_exceed_max_boxes_or_the_free_hyperdrive_limit(self):
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run")); o["lanes"]["p"]["parallel"] = 13
        with self.assertRaises(b.Refused): par.check_caps(par.parse_lanes(o), "p", 1, 0)   # parallel above max_boxes 12
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run")); o["lanes"]["p"].update(max_boxes=20, parallel=20); o["lanes"]["w"].update(max_boxes=20, parallel=5)
        with self.assertRaises(b.Refused): par.check_caps(par.parse_lanes(o), "p", 1, 0)   # 20 + 5 + the declared user 1 is above 25
        o["lanes"]["p"].update(parallel=19)
        self.assertEqual(par.check_caps(par.parse_lanes(o), "p", 1, 0)["account_parallel_sum"], 25)   # exactly the limit passes

    def test_a_declared_users_cap_counts(self):
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run")); o["lanes"]["p"].update(max_boxes=22, parallel=22); o["declared"]["l"]["parallel"] = 1
        with self.assertRaises(b.Refused): par.check_caps(par.parse_lanes(o), "p", 1, 0)   # 22 + 3 + 1 = 26

    def test_the_exclusive_row_is_refused_while_another_lane_lock_is_held(self):
        root = os.path.join(self.tmp, "run"); os.makedirs(root)
        mine = par.lane_lock(root, PAID, "mr1214p-")
        par.exclusive_begin(root, PAID, "mr1214p-")   # the control: alone, it is taken
        par.exclusive_end(root, PAID, "mr1214p-")
        other = par.lane_lock(root, PAID, "mr1214w-")
        with self.assertRaises(b.Refused): par.exclusive_begin(root, PAID, "mr1214p-")
        os.close(other); os.close(mine)

    def test_other_lanes_refuse_to_mint_while_the_marker_exists(self):
        root = os.path.join(self.tmp, "run"); os.makedirs(root)
        par.exclusive_begin(root, PAID, "mr1214p-")
        with self.assertRaises(b.Refused): par.check_no_exclusive(root, PAID, "mr1214w-")
        par.check_no_exclusive(root, PAID, "mr1214p-")   # the holder itself is not refused
        with self.assertRaises(b.Refused): par.exclusive_begin(root, PAID, "mr1214w-")
        par.exclusive_end(root, PAID, "mr1214p-")
        par.check_no_exclusive(root, PAID, "mr1214w-")   # released: the other lane mints again

    def test_the_broker_mint_reads_the_marker(self):
        par.exclusive_begin(b.RUN_ROOT, PAID, "mr1214w-")
        self.lead("mint.tok", "mint-cred-value-0123456789abcdef\n")
        with self.assertRaises(b.Refused) as cm: b.mint_cf("mr1214p-b01", {"policies": []})
        self.assertIn("exclusively", str(cm.exception))

    def test_a_zone_kind_runs_on_the_zone_lane_only_and_serial(self):
        self.assertTrue(b.is_serial_kind("z", {"cf": {"policies": [{"resources": {b.zone_key(): "*"}}]}}))
        self.lane("w")
        with self.assertRaises(b.Refused): b.validate_kinds_static({"z": {"cf": dict(policies=[{"effect": "allow", "resources": {"com.cloudflare.api.account.zone.%s" % self.lanes.accounts[PAID]["zone_id"]: "*"}, "permission_groups": [{"id": "g"}]}], life_s=3600), "doc": "d"}})


class Must10Accounts(B4Case):
    """MUST 10: the lanes are on the accounts the lead named; no lane on production."""

    def test_a_lane_on_the_production_account_is_refused(self):
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run"))
        prod = "fabcb25d" + "0" * 24
        o["accounts"][prod] = {"token_shape": "account", "zone_id": None}
        o["lanes"]["p"]["account"] = prod
        with self.assertRaises(b.Refused): par.parse_lanes(o)
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run")); o["declared"]["l"]["account"] = prod; o["accounts"][prod] = {"token_shape": "account", "zone_id": None}
        with self.assertRaises(b.Refused): par.parse_lanes(o)
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run")); o["results"]["account"] = prod
        with self.assertRaises(b.Refused): par.parse_lanes(o)

    def test_a_lane_on_an_account_not_in_the_file_is_refused(self):
        o = b.synthetic_lanes_obj(os.path.join(self.tmp, "run")); o["lanes"]["w"]["account"] = "5" * 32
        with self.assertRaises(b.Refused): par.parse_lanes(o)

    def test_the_example_lanes_name_no_production_lane(self):
        text = json.dumps(b.synthetic_lanes_obj("/r"))
        self.assertNotIn("fabcb25d", text)

    def test_the_broker_takes_no_account_from_anywhere_but_the_file(self):
        b.configure_lane(self.lanes, "p")
        self.assertEqual(b.JOB_ACCT, self.lanes.lane("p").account)
        b.JOB_ACCT = "5" * 32
        with self.assertRaises(b.Refused): b.assert_split()


class Must12Singleton(B4Case):
    """MUST 12: pf-purge-budget is accepted present or absent, never judged, never deleted."""
    SC = par.Scope("mr1214p-", "mr1214p-b01", ())

    def test_present_or_absent_is_clean(self):
        for present in (True, False):
            def m(a, l, present=present):
                l["scripts"]["pf-purge-budget"] = {"modified_on": "t", "etag": "e"}
                if present:
                    a["scripts"].append({"id": "pf-purge-budget", "modified_on": "t", "etag": "e"})
            rep = DiffHelper.diff(self, m)
            self.assertFalse(rep["missing"] or rep["left"] or rep["to_delete"] or rep["modified"], (present, rep))

    def test_present_but_new_or_redeployed_is_clean_and_not_deleted(self):
        rep = DiffHelper.diff(self, lambda a, l: a["scripts"].append({"id": "pf-purge-budget", "modified_on": "t", "etag": "e"}))
        self.assertFalse(rep["left"] or rep["to_delete"] or rep["modified"])
        def redeployed(a, l):
            l["scripts"]["pf-purge-budget"] = {"modified_on": "t0", "etag": "e0"}
            a["scripts"].append({"id": "pf-purge-budget", "modified_on": "t1", "etag": "e1"})
        rep = DiffHelper.diff(self, redeployed)
        self.assertFalse(rep["modified"] or rep["to_delete"])

    def test_it_is_never_deleted(self):
        with self.assertRaises(b.Refused): par.check_delete(self.SC, BASE, "scripts", "pf-purge-budget")
        self.assertEqual(par.classify(self.SC, {"names": {}, "ids": {}}, "scripts", "pf-purge-budget"), "singleton")

    def test_only_that_one_script_is_a_singleton(self):
        self.assertEqual(par.classify(self.SC, BASE, "scripts", "pf-purge-budget2"), "unknown")
        self.assertEqual(par.classify(self.SC, BASE, "r2", "pf-purge-budget"), "unknown")   # the singleton is a scripts-kind name


class Must13to16Tokens(B4Case):
    """MUST 13 to 16, broker side: per-box token names, the 3 h life, the 401 read back."""

    def test_the_token_name_is_the_stem_and_cf(self):
        now = 1.8e9
        b.check_token_body({"name": "mr1214p-b01-cf", "expires_on": b.iso(now + 3600)}, now)
        self.lane("w")
        b.check_token_body({"name": "mr1214w-b12-cf", "expires_on": b.iso(now + 3600)}, now)
        with self.assertRaises(b.Refused): b.check_token_body({"name": "mr1214p-b01-cf", "expires_on": b.iso(now + 3600)}, now)   # a token of another lane's box
        self.lane("p")
        for name in ("mr1214p-cf", "mr1214p-b01", "mr1214p-b01-cf-x", "mr1214pb01-cf", "wp-mr1214p-b01-cf", "mr1214p-b001-cf", "mr1214p-b01-CF", "mr1214p-b01-ps"):
            with self.assertRaises(b.Refused, msg=name): b.check_token_body({"name": name, "expires_on": b.iso(now + 3600)}, now)

    def test_the_life_cap_and_the_reason(self):
        self.assertEqual(par.check_life(10800), 10800)
        self.assertEqual(par.check_life(86400, "c1 row holds a day"), 86400)
        for life, why in ((10801, None), (10801, ""), (10801, "   "), (86401, "x"), (0, None), (-1, None), (True, None), (3.5, None), ("3600", None)):
            with self.assertRaises(b.Refused, msg=(life, why)): par.check_life(life, why)

    def test_the_expiry_of_the_body_is_the_life(self):
        now = 1.8e9
        with self.assertRaises(b.Refused): b.check_token_body({"name": "mr1214p-b01-cf", "expires_on": b.iso(now + 3 * 86400)}, now)   # past the 24 h hard cap
        with self.assertRaises(b.Refused): b.check_token_body({"name": "mr1214p-b01-cf", "expires_on": b.iso(now - 60)}, now)   # in the past
        with self.assertRaises(b.Refused): b.check_token_body({"name": "mr1214p-b01-cf"}, now)   # no expiry at all

    def test_a_token_is_gone_only_when_its_own_verify_reads_401(self):
        tid = H("9"); base = "/accounts/%s/tokens" % PAID
        b.BASE_TOKEN_IDS, b.OWN_IDS = {H("1")}, {H("2")}
        def codes(delete, verify, item):
            def cf(tok, method, path, body=None):
                if method == "DELETE": return delete, {}
                if path == base + "/verify": return verify, {}
                if path == base + "/" + tid: return item, {}
                return 404, {}
            b.cf = cf
            return b.cf_token_confirm_gone("mint", tid, "box-token-value-xyz")[0]
        self.assertTrue(codes(200, 401, 404)); self.assertTrue(codes(404, 401, 404))
        for d, v, i in ((200, 200, 404), (200, 403, 404), (500, 401, 404), (200, 401, 200), (200, 0, 404)):
            self.assertFalse(codes(d, v, i), (d, v, i))


class Must17and20cHost(B4Case):
    """MUST 17 and 20 (c): the exact sprint database host, and the live server never named."""

    def test_the_host_is_exact(self):
        self.assertTrue(par.host_ok("rc1212-mysql.mysql.database.azure.com"))
        for h in ("rc1212-mysql.mysql.database.azure.com.", "rc1212-mysql.mysql.database.azure.com ", "xrc1212-mysql.mysql.database.azure.com", "rc1212-mysql.mysql.database.azure.comx",
                  "rc1212-mysq.mysql.database.azure.com", "RC1212-MYSQL.mysql.database.azure.com", "rc1212-mysql.mysql.database.azure.com:3306", "other.mysql.database.azure.com", "", None, 5):
            self.assertFalse(par.host_ok(h), h)

    SIX = ("rc1212-mysql", "mr1214p-mysql-1", "mr1214p-mysql-2", "mr1214w-mysql-1", "mr1214w-mysql-2", "mr1214w-mysql-3")
    AZ = ".mysql.database.azure.com"

    def test_the_six_real_hosts_are_green(self):
        self.assertEqual(sorted(par.SPRINT_AZURE_HOSTS), sorted(n + self.AZ for n in self.SIX))   # the exact set, no more
        for n in self.SIX:
            self.assertTrue(par.host_ok(n + self.AZ), n); self.assertEqual(par.host_server(n + self.AZ), n)
        self.assertTrue(par.check_hosts({"mr1214p-b01": "mr1214p-mysql-1" + self.AZ, "mr1214p-b03": "mr1214p-mysql-2" + self.AZ, "mr1214w-b01": "mr1214w-mysql-1" + self.AZ,
                                          "mr1214w-b03": "mr1214w-mysql-2" + self.AZ, "mr1214w-b04": "mr1214w-mysql-3" + self.AZ, "mr1214l-b01": "rc1212-mysql" + self.AZ}))   # six boxes, six servers

    def test_a_lookalike_host_is_red(self):
        for h in ("mr1214p-mysql-1.mysql.database.azure.com.evil.com", "pf-mysql-test.mysql.database.azure.com", "PF-MYSQL-TEST.mysql.database.azure.com", "pf-mysql-2.mysql.database.azure.com",
                  "rg-pf-mysql-test", "pf-mysql-test", "pf%2Dmysql%2Dtest.mysql.database.azure.com", "MR1214P-MYSQL-1.MYSQL.DATABASE.AZURE.COM", "Mr1214p-mysql-1.mysql.database.azure.com",
                  "mr1214p-mysql-1.mysql.database.azure.com.", "mr1214p-mysql-1.mysql.database.azure.com ", " mr1214p-mysql-1.mysql.database.azure.com", "mr1214p-mysql-1.mysql.database.azure.com\n",
                  "mr1214p-mysql-1.mysql.database.azure.com:3306", "xmr1214p-mysql-1.mysql.database.azure.com", "mr1214p-mysql-3.mysql.database.azure.com", "mr1214w-mysql-4.mysql.database.azure.com",
                  "mr1214p-mysql-1.mysql.database.azure.comx", "mr1214p-mysql-1.mysql.database.windows.net", "mr1214p-mysql-.mysql.database.azure.com", "mr1214-mysql-1.mysql.database.azure.com", "", None, 5):
            self.assertFalse(par.host_ok(h), repr(h))
            with self.assertRaises(b.Refused, msg=repr(h)): par.check_hosts({"mr1214p-b01": h})

    def test_the_deny_of_pf_mysql_wins_over_the_set(self):
        live, other = "pf-mysql-test" + self.AZ, "pf-mysql-2" + self.AZ
        saved = par.SPRINT_AZURE_HOSTS
        par.SPRINT_AZURE_HOSTS = frozenset(saved | {live, other, "PF-MYSQL-TEST" + self.AZ})   # the control: the names are IN the set, and are still refused
        try:
            for h in (live, other, "PF-MYSQL-TEST" + self.AZ):
                self.assertIn(h, par.SPRINT_AZURE_HOSTS); self.assertTrue(par.host_denied(h)); self.assertFalse(par.host_ok(h), h)
                with self.assertRaises(b.Refused): par.check_hosts({"mr1214p-b01": h})
                with self.assertRaises(b.Refused): par.host_server(h)
            self.assertTrue(par.host_ok("mr1214p-mysql-1" + self.AZ))
        finally:
            par.SPRINT_AZURE_HOSTS = saved

    def test_two_boxes_on_one_host_are_red_unless_the_plan_marks_it_shareable(self):
        h, h2 = "mr1214w-mysql-1" + self.AZ, "mr1214w-mysql-2" + self.AZ
        with self.assertRaises(b.Refused): par.check_hosts({"mr1214w-b01": h, "mr1214w-b02": h})
        with self.assertRaises(b.Refused): par.check_hosts({"mr1214w-b01": h, "mr1214w-b02": h}, [h2])   # sharing another host does not share this one
        self.assertTrue(par.check_hosts({"mr1214w-b01": h, "mr1214w-b02": h}, [h]))
        self.assertTrue(par.check_hosts({"mr1214w-b01": h, "mr1214w-b02": h2}))
        for bad in (["pf-mysql-test" + self.AZ], ["other" + self.AZ], "mr1214w-mysql-1", [None]):
            with self.assertRaises(b.Refused, msg=repr(bad)): par.check_hosts({"mr1214w-b01": h}, bad)

    def test_a_lane_may_use_only_its_own_servers(self):
        """ernst #2665 SHOULD 5: lane p only mr1214p-*, lane w only mr1214w-*, rc1212-mysql the latency lane l only. An explicit map, no pattern."""
        want = {"rc1212-mysql": "l", "mr1214p-mysql-1": "p", "mr1214p-mysql-2": "p", "mr1214w-mysql-1": "w", "mr1214w-mysql-2": "w", "mr1214w-mysql-3": "w"}
        for n, lane in want.items():
            self.assertTrue(par.check_hosts({"mr1214%s-b01" % lane: n + self.AZ}), n)   # the control: its own lane is green
            for other in "plw":
                if other != lane:
                    with self.assertRaises(b.Refused, msg="%s on lane %s" % (n, other)): par.check_hosts({"mr1214%s-b01" % other: n + self.AZ})
        # the same through the receipt the broker verifies: a lane p box bound to a lane w server
        jobs = {"a1": ("mr1214p-b01", JOB_BODY)}
        with self.assertRaises(b.Refused): par.verify_receipt(make_receipt_for(self.lanes, jobs=jobs, hosts={"a1": "mr1214w-mysql-1" + self.AZ}), self.lanes, "p", RECEIPT_FILES)
        self.assertTrue(par.verify_receipt(make_receipt_for(self.lanes, jobs=jobs, hosts={"a1": "mr1214p-mysql-1" + self.AZ}), self.lanes, "p", RECEIPT_FILES))

    def test_a_box_with_no_host_is_red(self):
        for none in (None, ""):
            with self.assertRaises(b.Refused): par.check_hosts({"mr1214w-b01": none})
        with self.assertRaises(b.Refused): par.host_for_box({"boxes": {"a1": "mr1214p-b01"}, "hosts": {}}, "mr1214p-b01")
        with self.assertRaises(b.Refused): par.host_for_box({"boxes": {"a1": "mr1214p-b01"}, "hosts": {"a1": "other" + self.AZ}}, "mr1214p-b01")
        with self.assertRaises(b.Refused): par.host_for_box({"boxes": {"a1": "mr1214p-b01"}, "hosts": {"a1": "mr1214p-mysql-1" + self.AZ}}, "mr1214p-b02")   # a box the receipt does not name
        self.assertEqual(par.host_for_box({"boxes": {"a1": "mr1214p-b01"}, "hosts": {"a1": "mr1214p-mysql-1" + self.AZ}}, "mr1214p-b01"), "mr1214p-mysql-1" + self.AZ)

    def test_the_receipt_carries_the_host_per_job_and_the_broker_checks_it(self):
        jobs = {"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b02", JOB_BODY)}
        h1, h2 = "mr1214p-mysql-1" + self.AZ, "mr1214p-mysql-2" + self.AZ
        def verify(**kw):
            return par.verify_receipt(make_receipt_for(self.lanes, jobs=jobs, **kw), self.lanes, "p", RECEIPT_FILES)
        self.assertTrue(verify(hosts={"a1": h1, "a2": h2}))   # the control: two boxes, two servers, green
        self.assertTrue(verify(hosts={"a1": h1}))              # a box with no azure kind has no host
        self.assertTrue(verify(hosts={"a1": h1, "a2": h1}, shared=[h1]))
        for label, kw in (("two boxes on one host", dict(hosts={"a1": h1, "a2": h1})), ("a lookalike host", dict(hosts={"a1": h1 + ".evil.com"})), ("the live server", dict(hosts={"a1": "pf-mysql-test" + self.AZ})),
                          ("a host for a job that is not in the receipt", dict(hosts={"zz": h1})), ("shared_hosts naming a host outside the set", dict(hosts={"a1": h1}, shared=["x" + self.AZ])),
                          ("an empty host", dict(hosts={"a1": ""}))):
            with self.assertRaises(b.Refused, msg=label): verify(**kw)
        for mut in (lambda r: r.pop("hosts"), lambda r: r.pop("shared_hosts"), lambda r: r.__setitem__("hosts", [])):
            with self.assertRaises(b.Refused): par.verify_receipt(make_receipt_for(self.lanes, jobs=jobs, mutate=mut), self.lanes, "p", RECEIPT_FILES)

    def test_the_live_server_is_seen_in_every_form(self):
        for enc in ("pf-mysql-test", "rg-pf-mysql-test", "PF-MYSQL-TEST", "%70f-mysql-test", "pf%2Dmysql%2Dtest", "70662d6d7973716c2d74657374", "cGYtbXlzcWwtdGVzdA==", "cGYtbXlzcWwtdGVzdA", "x pf-mysql-test y"):
            self.assertTrue(par.live_server_ref(enc), enc)
        for ok_ in ("rc1212-mysql.mysql.database.azure.com", "pf-mysql", "mysql-test", "", None, 3):
            self.assertFalse(par.live_server_ref(ok_), ok_)

    def test_a_job_that_names_the_live_server_never_gets_a_box(self):
        self.assertIsNotNone(b.job_body_refusal(b"mysql -h pf-mysql-test.mysql.database.azure.com"))
        self.assertIsNone(b.job_body_refusal(b"mysql -h rc1212-mysql.mysql.database.azure.com"))


class Must21Receipt(B4Case):
    """MUST 21: the broker refuses to start without a matching preflight receipt; a changed job after the receipt is refused."""

    def check(self, **kw):
        return par.verify_receipt(make_receipt_for(self.lanes, **kw), self.lanes, "p", RECEIPT_FILES)

    def test_a_good_receipt_passes_and_gives_the_stem(self):
        r = self.check()
        self.assertEqual(par.stem_for(r, "a1", "mr1214p-"), "mr1214p-b01"); self.assertIsNone(par.stem_for(r, "a1", "mr1214w-"))
        self.assertTrue(par.verify_job(r, "a1", JOB_BODY))

    def test_no_receipt_or_a_malformed_one_refuses(self):
        for w in (None, {}, [], "x", {"receipt": "x"}, {"receipt": {}}):
            with self.assertRaises(b.Refused, msg=repr(w)): par.verify_receipt(w, self.lanes, "p", RECEIPT_FILES)
        with self.assertRaises(b.Refused): b.check_receipt(None)
        self.assertFalse(b.RECEIPT["inner"])

    def test_the_broker_start_refuses_without_a_receipt(self):
        os.makedirs(b.S, exist_ok=True)
        rc = b.main(["--lanes", os.path.join(self.tmp, "nolanes.json"), "--lane", "p", "--receipt", os.path.join(self.tmp, "none.json")])
        self.assertEqual(rc, 2)   # a start with no lanes file, no receipt: refused
        self.assertEqual(b.main(["--lanes", "x"]), 2)   # the three options are required

    def test_a_receipt_that_is_not_a_pass_or_whose_digest_is_wrong_refuses(self):
        for mut in (lambda w: w.__setitem__("result", "fail"), lambda w: w.__setitem__("failed", 1), lambda w: w.__setitem__("digest", "0" * 64), lambda w: w["receipt"]["jobs"].__setitem__("a1", "1" * 64),
                    lambda w: w["receipt"].__setitem__("round", "other"), lambda w: w["receipt"].__setitem__("extra", 1), lambda w: w["receipt"].pop("boxes")):
            w = make_receipt_for(self.lanes); mut(w)
            with self.assertRaises(b.Refused): par.verify_receipt(w, self.lanes, "p", RECEIPT_FILES)

    def test_a_changed_job_after_the_receipt_refuses(self):
        r = self.check()
        with self.assertRaises(b.Refused): par.verify_job(r, "a1", JOB_BODY + b"echo more\n")
        with self.assertRaises(b.Refused): par.verify_job(r, "a2", JOB_BODY)   # a job that is not in the receipt
        with self.assertRaises(b.Refused): par.verify_job(r, "a1", b"")

    def test_take_job_checks_every_job_against_the_receipt(self):
        os.makedirs(os.path.join(b.S, "jobs"), exist_ok=True)
        b.RECEIPT["inner"] = None
        saved = b.seat
        class R: returncode = 0; stdout = JOB_BODY
        b.seat = lambda *a, **k: R()
        try:
            with self.assertRaises(b.Refused): b.take_job("a1", "mr1214p-b01")   # no verified receipt: no job is taken
            b.RECEIPT["inner"] = self.check()
            self.assertTrue(b.take_job("a1", "mr1214p-b01"))
            R.stdout = JOB_BODY + b"# changed\n"
            with self.assertRaises(b.Refused): b.take_job("a1", "mr1214p-b01")
        finally:
            b.seat = saved

    def test_the_lanes_and_caps_must_match_lanes_json(self):
        for label, mut in (("a lane of another account", lambda r: r["lanes"]["p"].__setitem__("account", "5" * 32)), ("a lane of another prefix", lambda r: r["lanes"]["p"].__setitem__("prefix", "mr1214w-")),
                           ("a lane not in lanes.json", lambda r: r["lanes"].__setitem__("z", {"account": PAID, "prefix": "mr1214z-"})), ("this lane missing", lambda r: r["lanes"].pop("p")),
                           ("a cap above the installed one", lambda r: r["caps"]["lanes"]["p"].__setitem__("max_boxes", 99)), ("a parallel above the installed one", lambda r: r["caps"]["lanes"]["p"].__setitem__("parallel", 9)),
                           ("no caps for the lane", lambda r: r["caps"]["lanes"].pop("p")), ("lanes hash wrong", lambda r: r.__setitem__("lanes_sha256", "0" * 64)),
                           ("caps hash wrong", lambda r: r.__setitem__("caps_sha256", "0" * 64)), ("retries below zero", lambda r: r["lanes"]["p"].__setitem__("retries", -1)),
                           ("a job with no hash", lambda r: r["jobs"].__setitem__("a1", "x")), ("a box of no lane", lambda r: r["boxes"].__setitem__("a1", "rc1212-b01")),
                           ("a box that is a prefix", lambda r: r["boxes"].__setitem__("a1", "mr1214p-b1")), ("boxes of other jobs", lambda r: r["boxes"].__setitem__("zz", "mr1214p-b02"))):
            w = make_receipt_for(self.lanes, mutate=mut)
            with self.assertRaises(b.Refused, msg=label): par.verify_receipt(w, self.lanes, "p", RECEIPT_FILES)

    def test_two_jobs_on_one_box_are_refused(self):
        with self.assertRaises(b.Refused): self.check(jobs={"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b01", JOB_BODY + b"x")})
        self.check(jobs={"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b02", JOB_BODY + b"x")})   # the control: two boxes

    def test_the_cap_counts_the_highest_box_number(self):
        """The rc1212 b14 defect: boxes b09 to b13 were taken by tools, so b14 was refused although few boxes had run."""
        self.check(jobs={"a1": ("mr1214p-b12", JOB_BODY)})
        with self.assertRaises(b.Refused): self.check(jobs={"a1": ("mr1214p-b13", JOB_BODY)})
        with self.assertRaises(b.Refused): self.check(jobs={"a1": ("mr1214p-b12", JOB_BODY)}, retries=1)
        with self.assertRaises(b.Refused): self.check(jobs={"a%d" % i: ("mr1214p-b%02d" % i, JOB_BODY) for i in range(1, 12)}, retries=2)

    def test_the_files_the_receipt_hashes_are_checked(self):
        w = make_receipt_for(self.lanes)
        for key in par.FILE_HASHES:
            files = dict(RECEIPT_FILES, **{key: b"changed"})
            with self.assertRaises(b.Refused, msg=key): par.verify_receipt(w, self.lanes, "p", files)
            files = dict(RECEIPT_FILES); files[key] = None   # a file that is not here
            with self.assertRaises(b.Refused, msg=key): par.verify_receipt(w, self.lanes, "p", files)
        with self.assertRaises(b.Refused): par.verify_receipt(w, self.lanes, "p", None)

    def test_the_real_receipt_files_are_the_right_files(self):
        """ernst #2559 finding 7: this ran against the stand-in, so mutant Q6 (receipt_files reads box-job.sh as preflight.py) stayed green. It now calls the REAL receipt_files
        (#2552 is on main, so the three files are here) and checks each key against its own file, read here by its own path."""
        real = self._rcpt[1]   # B4Case saved the real function before it put the stand-in in place
        files = real()
        conf = os.path.dirname(os.path.dirname(os.path.abspath(b.__file__)))
        for key, rel in (("rules_sha256", "preflight/broker_adapter.py"), ("preflight_sha256", "preflight.py"), ("box_job_sha256", "box-job.sh")):
            self.assertEqual(files[key], open(os.path.join(conf, rel), "rb").read(), key)
        self.assertEqual(len({files[k] for k in par.FILE_HASHES}), 3)   # three different files
        bdir = os.path.dirname(os.path.abspath(b.__file__))
        self.assertEqual(sorted(files["broker_files"]), sorted(f for f in os.listdir(bdir) if f.endswith(".py")))
        for fn in ("broker.py", "parallel.py"):
            self.assertEqual(files["broker_files"][fn], open(os.path.join(bdir, fn), "rb").read())
        self.assertEqual(set(par.RECEIPT_KEYS) & set(par.FILE_HASHES), set(par.FILE_HASHES))

    def test_the_job_to_stem_map_is_the_plans(self):
        r = self.check(jobs={"a1": ("mr1214p-b03", JOB_BODY), "w1": ("mr1214w-b01", JOB_BODY)})
        self.assertEqual(par.stem_for(r, "a1", "mr1214p-"), "mr1214p-b03"); self.assertIsNone(par.stem_for(r, "w1", "mr1214p-"))
        with self.assertRaises(b.Refused): par.stem_for(r, "unknown", "mr1214p-")


class BoxPlan(unittest.TestCase):
    """Canary c11 (2026-12-16): the local dev server did not answer in 180 s on vc2-2c-2gb. The broker's one box plan is vhf-3c-8gb, in region lax, and boxenv and the attempt record both take it from the one constant."""

    def test_the_plan_is_the_3c_8gb_in_lax(self):
        self.assertEqual(b.BOX_PLAN, "vhf-3c-8gb")

    def test_no_other_plan_is_pinned_and_both_uses_name_the_constant(self):
        src = open(b.__file__).read()
        self.assertNotIn('"vc2-2c-2gb"', src)
        self.assertIn("BOX_PLAN=BOX_PLAN", src)       # boxenv: what box.py create reads
        self.assertIn('"plan": BOX_PLAN', src)        # the attempt record
        self.assertIn('BOX_REGION="lax"', src)        # the region is unchanged


if __name__ == "__main__":
    unittest.main()
