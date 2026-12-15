"""The fixes for ernst's review of PR #2559 at bf5de808 (pullrequestreview-6342139890), one class per finding. Offline; every id, name and value here is fake.
Each test is red on bf5de808 (or, where it closes a test gap, red on ernst's mutant) and green after its fix; the PR body maps finding -> commit -> test."""
import json, os, signal, threading, time, unittest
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


GROUPS = [{"id": "g1", "name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}]
CFG = {"policies": [{"effect": "allow", "resources": {}, "permission_groups": [{"id": "g1"}]}], "life_s": 3600}


class TokWorld:
    """A fake account token API. POST mints the next id (a hook may run INSIDE the call, as a halt from another thread would); DELETE kills it; verify with the value reads 200
    while it lives and 401 after; GET by id reads 200 while it lives and 404 after. Every call is recorded in order."""

    def __init__(self):
        self.alive, self.calls, self.n, self.made = {}, [], 0, {}
        self.on_post = self.on_groups = self.on_item = None
        self.base = "/accounts/%s/tokens" % PAID

    def __call__(self, tok, method, path, body=None):
        self.calls.append((method, path))
        base = self.base
        if (method, path) == ("GET", base + "/permission_groups"):
            if self.on_groups:
                self.on_groups()
            return ok(GROUPS)
        if (method, path) == ("POST", base):
            self.n += 1
            tid, val = "%032x" % (0xabc000 + self.n), "box-token-value-%02d-0123456789abcdef" % self.n
            self.alive[tid], self.made[tid] = val, body
            if self.on_post:
                self.on_post()
            return 200, {"success": True, "result": {"id": tid, "value": val, "name": body["name"]}}
        if (method, path) == ("GET", base + "/verify"):
            return (200, {"success": True, "result": {"status": "active"}}) if tok in self.alive.values() else (401, {})
        if path.startswith(base + "/"):
            tid = path[len(base) + 1:]
            if method == "DELETE":
                return (200, {}) if self.alive.pop(tid, None) else (404, {})
            if method == "GET":
                if tid not in self.alive:
                    return 404, {}
                if self.on_item:
                    self.on_item()
                m = self.made[tid]
                return ok({"id": tid, "expires_on": m["expires_on"], "policies": [dict(p, permission_groups=[{"id": "g1", "name": "Workers Scripts Write"}]) for p in m["policies"]]})
        return 404, {}

    def posts(self):
        return [c for c in self.calls if c[0] == "POST"]

    def deleted(self):
        return [c[1].rsplit("/", 1)[1] for c in self.calls if c[0] == "DELETE"]


class MintCase(B4Case):
    """A box (mr1214p-b02) bound to this thread, the lead's mint cred, and the fake token API."""
    STEM_B = "mr1214p-b02"

    def setUp(self):
        super().setUp()
        self.lead("mint.tok", "mint-cred-value-0123456789abcdef\n")
        b.ALLOW = {"Workers Scripts Write"}
        b.BASE_TOKEN_IDS, b.OWN_IDS = {H("1")}, {H("2")}
        self.w = TokWorld()
        b.cf = self.w
        os.makedirs(b.RUN_ROOT, exist_ok=True)
        self.cfg = json.loads(json.dumps(CFG))
        self.cfg["policies"][0]["resources"] = {b.ACCT_KEY: "*"}
        self._saved_sig = dict(getattr(b, "SIGNAL", {}))   # getattr: the same file runs against bf5de808, which has no SIGNAL, to show the tests red there
        self.d = b.LIVE.bind(self.STEM_B)

    def tearDown(self):
        b.LIVE.unbind()
        if hasattr(b, "SIGNAL"):
            b.SIGNAL.clear(); b.SIGNAL.update(self._saved_sig); b.WAKE.clear()
        super().tearDown()

    def record(self, stem):
        p = os.path.join(b.S, "state", stem, "tokens.json")
        return json.load(open(p)) if os.path.exists(p) else None


class F1HaltStopsAMintInFlight(MintCase):
    """Finding 1 (MUST 7, 15). At bf5de808 a halt that came in while the mint POST was in flight ended the box's token record (None) before the id existed: TypeError, no DELETE,
    no tokens.json, and end_box_tokens then read True. A halt on the signal path (account=False), or one whose file could not be written, did not stop the next mint."""

    def test_a_halt_during_the_post_deletes_the_new_token_and_refuses_the_mint(self):
        b.new_live_tokens(self.STEM_B)
        halter = {}

        def other_box_halts():   # box A (another thread) halts the account while box B's POST is in flight
            t = threading.Thread(target=b.halt_all, args=("box A saw a leak",))
            t.start(); halter["t"] = t
            end = time.time() + 10
            while par.read_halt(b.RUN_ROOT, PAID) is None and time.time() < end:   # the halt file is the first thing halt_all writes
                time.sleep(0.01)
        self.w.on_post = other_box_halts
        with self.assertRaises(b.Refused):
            b.mint_cf(self.STEM_B, self.cfg)
        halter["t"].join(10)
        self.assertFalse(halter["t"].is_alive())
        new = "%032x" % (0xabc000 + 1)
        self.assertIn(new, self.w.deleted())                 # the new id is deleted ...
        self.assertEqual(self.w.alive, {})                   # ... and is gone: its verify reads 401 and its GET by id 404
        self.assertIn(("GET", self.w.base + "/" + new), self.w.calls[self.w.calls.index(("DELETE", self.w.base + "/" + new)):])
        rec = self.record(self.STEM_B)
        self.assertEqual((rec["cf"], rec["deleted"]), (new, True))   # the id was recorded, then marked deleted
        self.assertTrue(b.end_box_tokens("again"))           # true now, and only because the id was deleted, not because it was never recorded

    def test_a_halt_between_the_halt_read_and_the_post_refuses_with_no_post(self):
        b.new_live_tokens(self.STEM_B)
        self.w.on_groups = lambda: par.write_halt(b.RUN_ROOT, PAID, "lane w halted the account", "mr1214w-")   # arrives during the network read before the POST
        with self.assertRaises(b.Refused):
            b.mint_cf(self.STEM_B, self.cfg)
        self.assertEqual(self.w.posts(), [])

    def test_the_signal_path_halt_refuses_the_next_mint(self):
        b.halt_all("broker end: interrupted: 15", account=False)
        self.assertIsNone(par.read_halt(b.RUN_ROOT, PAID))   # the signal path writes no account file ...
        b.new_live_tokens(self.STEM_B)
        with self.assertRaises(b.Refused):                   # ... and still stops this process's next mint
            b.mint_cf(self.STEM_B, self.cfg)
        self.assertEqual(self.w.posts(), [])

    def test_the_signal_handler_sets_the_halt_and_raises_nothing(self):
        try:
            b._sig(signal.SIGTERM, None)   # what the main thread runs on SIGTERM
        except KeyboardInterrupt:
            self.fail("the handler raised: an exception from a handler lands anywhere in the main loop")
        self.assertEqual(b.SIGNAL["n"], signal.SIGTERM)
        self.assertIn("interrupted", b.HALT["why"])
        b.new_live_tokens(self.STEM_B)
        with self.assertRaises(b.Refused):
            b.mint_cf(self.STEM_B, self.cfg)
        self.assertEqual(self.w.posts(), [])

    def test_a_halt_whose_file_cannot_be_written_still_refuses_the_mint(self):
        open(os.path.join(b.RUN_ROOT, "halt"), "w").close()   # a FILE where the halt dir must be: write_halt fails, _Halt swallows the OSError
        b.HALT["why"] = "box A saw a leak"
        self.assertIsNone(par.read_halt(b.RUN_ROOT, PAID))    # no account file: only this process's own reason holds the halt
        b.new_live_tokens(self.STEM_B)
        with self.assertRaises(b.Refused):
            b.mint_cf(self.STEM_B, self.cfg)
        self.assertEqual(self.w.posts(), [])

    def test_no_box_thread_holds_a_signal_mask(self):
        src = open(b.__file__).read()
        self.assertNotIn("pthread_sigmask(", src)   # a thread mask does nothing for a handler that runs in the main thread; the record is made under the token lock instead


class RunJobCase(MintCase):
    """run_job with fakes: the job, the box driver (records every call), Vultr, R2, the sweep and the scan."""

    def setUp(self):
        super().setUp()
        self.calls, self.sweeps = [], []
        self._rj = {k: getattr(b, k) for k in ("take_job", "static_secret_values", "box", "vultr_leftovers", "purge_prefix", "diff_and_sweep", "control_ok", "hand_over", "seat_note", "secrets", "needles")}
        b.take_job = lambda attempt, stem: (os.path.join(b.S, "job.sh"), b"echo hi\n")
        b.static_secret_values = lambda: ([], [])
        b.vultr_leftovers = lambda stem=None: {"instances": [], "firewall_groups": []}
        b.purge_prefix = lambda prefix: {"ok": True}
        b.diff_and_sweep = lambda **kw: (self.sweeps.append(kw), {"clean": True, "hyperdrive_guard": {}})[1]
        b.secrets = lambda *a, **k: ([], [])
        b.needles = lambda *a, **k: []
        b.control_ok = lambda *a, **k: False   # ends run_job after the sweep: nothing to release in these tests
        b.hand_over = lambda *a, **k: None
        b.seat_note = lambda *a, **k: None
        self.status_n = 0
        self.on_create = self.on_status = None

        def box(run, *args, timeout=900):
            self.calls.append(args[0])
            if args[0] == "create":
                os.makedirs(os.path.join(b.S, "state", run), exist_ok=True)
                open(os.path.join(b.S, "state", run, "ids.json"), "w").write("{}")
                if self.on_create:
                    self.on_create()
                return 0, "created"
            if args[0] == "status":
                self.status_n += 1
                if self.status_n > 50:
                    raise AssertionError("the box loop ignored the halt")
                if self.on_status:
                    self.on_status(self.status_n)
                return 0, "running"
            return 0, "ok"
        b.box = box
        self.kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}}
        for d in ("state", "results", "creds", "jobs"):
            os.makedirs(os.path.join(b.S, d), exist_ok=True)

    def tearDown(self):
        for k, v in self._rj.items():
            setattr(b, k, v)
        super().tearDown()

    def run_box(self):
        b.run_job("a1", self.STEM_B, "k", self.kinds)


class F1RunJobReadsTheHalt(RunJobCase):
    """Finding 1, the box thread: a halt stops the mint, the create and the release (the release hands the creds to the box)."""

    def test_a_halt_during_the_mint_post_means_no_create_and_the_token_is_deleted(self):
        self.w.on_post = lambda: par.write_halt(b.RUN_ROOT, PAID, "box A saw a leak", "mr1214p-")
        self.run_box()
        self.assertNotIn("create", self.calls)
        self.assertEqual(self.w.alive, {})
        self.assertEqual(self.record(self.STEM_B)["deleted"], True)

    def test_a_halt_after_the_mint_means_no_create(self):
        self.w.on_item = lambda: par.write_halt(b.RUN_ROOT, PAID, "lane w halted", "mr1214w-")   # the last read of the mint: the mint itself completes
        self.run_box()
        self.assertEqual(len(self.w.posts()), 1)
        self.assertNotIn("create", self.calls)
        self.assertEqual(self.w.alive, {})

    def test_a_halt_after_the_create_means_no_release(self):
        self.on_create = lambda: par.write_halt(b.RUN_ROOT, PAID, "lane w halted", "mr1214w-")
        self.run_box()
        self.assertIn("create", self.calls)
        self.assertNotIn("release", self.calls)
        self.assertIn("destroy", self.calls)
        self.assertEqual(self.w.alive, {})


if __name__ == "__main__":
    unittest.main()
