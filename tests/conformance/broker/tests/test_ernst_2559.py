"""The fixes for ernst's review of PR #2559 at bf5de808 (pullrequestreview-6342139890), one class per finding. Offline; every id, name and value here is fake.
Each test is red on bf5de808 (or, where it closes a test gap, red on ernst's mutant) and green after its fix; the PR body maps finding -> commit -> test."""
import json, os, signal, threading, time, unittest
from unittest.mock import patch
from _h import b, par, B4Case, FakeCF, ok, state, routes_for, make_receipt_for, H, PAID, RECEIPT_FILES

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

    def test_a_process_halt_between_the_halt_read_and_the_post_refuses_with_no_post(self):
        """The in-process reason (a signal, or a halt whose file cannot be written) has no file for check_not_halted to read: the re-read under the lock is what stops the POST."""
        b.new_live_tokens(self.STEM_B)

        def halt_in_process():
            b.HALT.mine = "interrupted: signal 15"
        self.w.on_groups = halt_in_process
        try:
            with self.assertRaises(b.Refused):
                b.mint_cf(self.STEM_B, self.cfg)
            self.assertEqual(self.w.posts(), [])
        finally:
            b.HALT.mine = None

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
                return 0, "done True"
            return 0, "ok"
        b.box = box
        self.kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}}
        self.arm_kinds(self.kinds)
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


class F7ReceiptBindsTheFiles(B4Case):
    """Finding 7 (MUST 21): receipt_format 1 bound the jobs, the adapter, preflight.py and box-job.sh only. A changed kinds.json, lanes.json or broker file after the preflight passed.
    receipt_format 2 binds broker_sha256 (every broker *.py), lanes_file_sha256 and kinds_sha256 per lane; the broker checks them at the start and kinds.json again before every mint."""

    def verify(self, files):
        return par.verify_receipt(make_receipt_for(self.lanes, files=RECEIPT_FILES), self.lanes, "p", files)

    def test_the_control_a_matching_receipt_passes(self):
        self.verify(dict(RECEIPT_FILES))

    def test_a_changed_kinds_lanes_or_broker_file_refuses_the_start(self):
        for label, files in (("kinds.json", dict(RECEIPT_FILES, kinds_file=b"kinds-file-changed")),
                             ("lanes.json", dict(RECEIPT_FILES, lanes_file=b"lanes-file-changed")),
                             ("broker.py", dict(RECEIPT_FILES, broker_files=dict(RECEIPT_FILES["broker_files"], **{"broker.py": b"changed"}))),
                             ("parallel.py", dict(RECEIPT_FILES, broker_files=dict(RECEIPT_FILES["broker_files"], **{"parallel.py": b"changed"}))),
                             ("a new broker file", dict(RECEIPT_FILES, broker_files=dict(RECEIPT_FILES["broker_files"], **{"extra.py": b"x"}))),
                             ("a removed broker file", dict(RECEIPT_FILES, broker_files={"broker.py": b"broker-file"})),
                             ("kinds.json not here", dict(RECEIPT_FILES, kinds_file=None)), ("lanes.json not here", dict(RECEIPT_FILES, lanes_file=None)),
                             ("no broker files", dict(RECEIPT_FILES, broker_files={}))):
            with self.assertRaises(b.Refused, msg=label):
                self.verify(files)

    def test_a_format_1_receipt_is_refused(self):
        def old(r):
            r["receipt_format"] = 1
            for k in ("broker_sha256", "lanes_file_sha256", "kinds_sha256"):
                r.pop(k)
        with self.assertRaises(b.Refused):
            par.verify_receipt(make_receipt_for(self.lanes, mutate=old), self.lanes, "p", RECEIPT_FILES)

    def test_kinds_json_changed_in_the_window_refuses_the_next_mint(self):
        kinds = {"k": {"cf": {"policies": []}, "doc": "kind-doc:1"}}
        self.arm_kinds(kinds)
        self.assertEqual(b.load_kinds_checked(), kinds)   # the control
        self.lead("kinds.json", {"k": {"cf": {"policies": [{"x": 1}]}, "doc": "kind-doc:1"}})   # the lead (or anyone) edits kinds.json after the preflight
        with self.assertRaises(b.Refused):
            b.load_kinds_checked()

    def test_the_lanes_bytes_hashed_are_the_bytes_parsed(self):
        p = os.path.join(self.tmp, "lanes.json")
        data = json.dumps(self.lanes_obj).encode()
        open(p, "wb").write(data)
        lanes, got = par.read_lanes(p)
        self.assertEqual(got, data)
        self.assertEqual(lanes.lane("p").prefix, "mr1214p-")


class F7KindsBeforeEveryMint(RunJobCase):
    def test_a_kinds_change_after_the_receipt_means_no_mint_and_a_halt(self):
        self.lead("kinds.json", {"k": {"cf": self.cfg, "doc": "kind-doc:2"}})
        self.run_box()
        self.assertEqual(self.w.posts(), [])
        self.assertNotIn("create", self.calls)
        self.assertIn("token mint refused", par.read_halt(b.RUN_ROOT, PAID) or "")


class F5BoxThread(RunJobCase):
    """Finding 5, the box thread (mutants H7, S3, H13 were green): the status loop stops on a halt; the sweep is this box's only; a box error halts the account."""

    def test_the_status_loop_stops_on_a_halt(self):
        self.on_status = lambda i: par.write_halt(b.RUN_ROOT, PAID, "lane w halted", "mr1214w-") if i == 2 else None
        self.run_box()
        self.assertLessEqual(self.status_n, 3)
        self.assertEqual(self.w.alive, {})

    def test_the_sweep_after_a_box_is_this_box_only(self):
        self.run_box()
        self.assertEqual([kw.get("stem") for kw in self.sweeps], [self.STEM_B])

    def test_a_box_error_halts_the_account(self):
        def boom(*a):
            raise RuntimeError("a defect in the box path")
        saved = b.run_job
        b.run_job = boom
        try:
            b._box_thread("a1", self.STEM_B, "k", self.kinds, False)
        finally:
            b.run_job = saved
        self.assertIn("job error", par.read_halt(b.RUN_ROOT, PAID) or "")


class F8LaneNamesBindToTheLane(B4Case):
    """Finding 8 (mutants L7 and O4 were green): a lane's prefix is its own letter's, and a sweep scope refuses a stem of another lane."""

    def test_a_lane_with_another_letters_prefix_is_refused(self):
        o = json.loads(json.dumps(self.lanes_obj)); o["lanes"]["p"]["prefix"] = "mr1214w-"; o["lanes"].pop("w")
        with self.assertRaises(b.Refused): par.parse_lanes(o)
        o = json.loads(json.dumps(self.lanes_obj)); o["lanes"]["p"]["prefix"] = "mr1214q-"
        with self.assertRaises(b.Refused): par.parse_lanes(o)
        par.parse_lanes(json.loads(json.dumps(self.lanes_obj)))   # the control

    def test_a_scope_refuses_a_stem_of_another_lane(self):
        for stem in ("mr1214w-b01", "mr1214q-b01", "mr1214p-x01", "mr1214p-"):
            with self.assertRaises(b.Refused, msg=stem): par.Scope("mr1214p-", stem)
        self.assertEqual(par.Scope("mr1214p-", "mr1214p-b01").stem, "mr1214p-b01")   # the control


class F12TokenStatusInTheRecord(RunJobCase):
    """Finding 12 (MUST 15): the three statuses of the token end (DELETE, verify 401, GET by id 404) go in the box record and tokens.json, not only in the log."""

    def test_the_box_record_and_tokens_json_carry_the_three_statuses(self):
        self.run_box()
        rec = json.load(open(os.path.join(b.S, "results", self.STEM_B + ".json")))
        st = rec.get("token_status")
        self.assertTrue(st, rec.keys())
        self.assertEqual({k: st[0][k] for k in ("delete", "verify", "get", "gone")}, {"delete": 200, "verify": 401, "get": 404, "gone": True})
        self.assertEqual(self.record(self.STEM_B).get("status"), st)


class F9ExclusiveOrder(B4Case):
    """Finding 9 (MUST 9, the c1 row): the marker is written BEFORE the other locks and markers are read (two lanes that begin at once cannot both pass), and is removed on a refusal."""

    def setUp(self):
        super().setUp()
        self.root = os.path.join(self.tmp, "run"); os.makedirs(self.root)
        self._olh = par.other_locks_held

    def tearDown(self):
        par.other_locks_held = self._olh
        super().tearDown()

    def test_the_marker_exists_when_the_other_locks_are_read(self):
        seen = []

        def spy(root, account, prefix):
            seen.append(os.listdir(par.exclusive_dir(root, account)) if os.path.isdir(par.exclusive_dir(root, account)) else [])
            return self._olh(root, account, prefix)
        par.other_locks_held = spy
        par.exclusive_begin(self.root, PAID, "mr1214p-")
        self.assertEqual(seen, [["mr1214p-"]])
        par.exclusive_end(self.root, PAID, "mr1214p-")

    def test_a_refusal_leaves_no_marker_of_its_own(self):
        other = par.lane_lock(self.root, PAID, "mr1214w-")
        try:
            with self.assertRaises(b.Refused): par.exclusive_begin(self.root, PAID, "mr1214p-")
        finally:
            os.close(other)
        d = par.exclusive_dir(self.root, PAID)
        self.assertEqual(os.listdir(d) if os.path.isdir(d) else [], [])
        par.exclusive_begin(self.root, PAID, "mr1214p-")   # the control: alone, it is taken
        par.exclusive_end(self.root, PAID, "mr1214p-")

    def test_a_concurrent_begin_by_another_lane_is_seen(self):
        """The window: lane w begins while lane p is between its own marker and the read. With the marker first, w sees p: never both pass."""
        def spy(root, account, prefix):
            if prefix == "mr1214p-":
                par.other_locks_held = self._olh
                with self.assertRaises(b.Refused): par.exclusive_begin(root, account, "mr1214w-")   # w begins in p's window: it sees p's marker
            return self._olh(root, account, prefix)
        par.other_locks_held = spy
        try:
            par.exclusive_begin(self.root, PAID, "mr1214p-")
        except b.Refused:
            pass
        d = par.exclusive_dir(self.root, PAID)
        self.assertLessEqual(len(os.listdir(d)), 1)   # never two holders
        for n in os.listdir(d):
            par.exclusive_end(self.root, PAID, n)


class F9DeclaredIdleRecord(B4Case):
    """Finding 9 (c): #2549 holds no lane lock, so the broker cannot see it run; a c1 row needs the lead's record that every declared user of the account is idle."""

    NOW = 1797300000

    def rec(self, **kw):
        record = {
            "account": PAID, "idle": ["l"],
            "recorded_utc": b.iso(self.NOW - 600),
            "hold_until_utc": b.iso(self.NOW + par.BOX_LIFE_CAP_S),
        }
        record.update(kw)
        return record

    def test_a_fresh_full_record_passes_and_every_gap_is_refused(self):
        par.check_declared_idle(self.rec(), self.lanes, PAID, self.NOW, par.BOX_LIFE_CAP_S)
        bad = {
            "no record": None,
            "another account": self.rec(account="5" * 32),
            "a declared user missing": self.rec(idle=[]),
            "ill-typed idle list": self.rec(idle=[1, "l"]),
            "an extra key": dict(self.rec(), note="x"),
            "no hold": {k: v for k, v in self.rec().items() if k != "hold_until_utc"},
            "hold one second short": self.rec(hold_until_utc=b.iso(self.NOW + par.BOX_LIFE_CAP_S - 1)),
            "stale (31 min)": self.rec(recorded_utc=b.iso(self.NOW - 31 * 60)),
            "in the future": self.rec(recorded_utc=b.iso(self.NOW + 1)),
            "not a time": self.rec(recorded_utc="today"),
            "invalid date": self.rec(recorded_utc="2026-13-15T00:00:00Z"),
            "invalid hold": self.rec(hold_until_utc="2026-12-32T00:00:00Z"),
        }
        for label, record in bad.items():
            with self.subTest(label=label), self.assertRaises(b.Refused):
                par.check_declared_idle(record, self.lanes, PAID, self.NOW, par.BOX_LIFE_CAP_S)
        with self.assertRaises(b.Refused):
            par.check_declared_idle(self.rec(), self.lanes, PAID, self.NOW, 12 * 3600)


class F9MintIdleRecord(MintCase):
    """Check the idle record through mint_set with the real token builder and a fake token API."""

    NOW = F9DeclaredIdleRecord.NOW

    def record_idle(self, hold):
        return self.lead("c1-idle.json", {
            "account": PAID, "idle": ["l"],
            "recorded_utc": b.iso(self.NOW - 60),
            "hold_until_utc": b.iso(self.NOW + hold),
        })

    def test_record_removed_after_admission_stops_the_mint(self):
        cfg = {"exclusive": True, "cf": self.cfg}
        path = self.record_idle(self.cfg["life_s"])
        b.check_exclusive_idle(cfg, self.NOW)
        os.unlink(path)
        with patch.object(b.time, "time", return_value=self.NOW), self.assertRaises(b.Refused):
            b.mint_set(self.STEM_B, cfg)
        self.assertEqual(self.w.posts(), [])

    def test_hold_for_three_hours_cannot_mint_a_twelve_hour_token(self):
        self.cfg.update(life_s=12 * 3600, life_reason="exclusive long fixture")
        self.record_idle(3 * 3600)
        cfg = {"exclusive": True, "cf": self.cfg}
        with patch.object(b.time, "time", return_value=self.NOW), self.assertRaises(b.Refused):
            b.mint_set(self.STEM_B, cfg)
        self.assertEqual(self.w.posts(), [])

    def test_token_expiry_uses_the_same_clock_as_the_hold_check(self):
        self.record_idle(self.cfg["life_s"])
        cfg = {"exclusive": True, "cf": self.cfg}
        deadline = b.iso(self.NOW + self.cfg["life_s"])
        # A fresh clock read in mint_cf would extend the token beyond the hold.
        ticks = iter((self.NOW,))
        with patch.object(b.time, "time", side_effect=lambda: next(ticks, self.NOW + 7)):
            b.mint_set(self.STEM_B, cfg)
        self.assertEqual(len(self.w.posts()), 1)
        self.assertEqual(next(iter(self.w.made.values()))["expires_on"], deadline)


class F10HyperdriveRoom(B4Case):
    """Finding 10 (MUST 9): the caps fit in the FREE Hyperdrive configs (25 minus the resident ones), not in 25."""

    def test_resident_configs_shrink_the_room(self):
        total = par.account_parallel_sum(self.lanes, PAID)   # p 3 + w 3 + l 1 = 7
        self.assertEqual(total, 7)
        self.assertEqual(par.check_hyperdrive_room(self.lanes, "p", 25 - total), total)   # the control: just fits
        with self.assertRaises(b.Refused): par.check_hyperdrive_room(self.lanes, "p", 25 - total + 1)
        for bad in (-1, True, "3", None):
            with self.assertRaises(b.Refused, msg=bad): par.check_hyperdrive_room(self.lanes, "p", bad)


class MainCase(MintCase):
    """b.main() with fakes: the seat queue, the box jobs (a fake run_job in the real box threads), the preflight, Vultr and the end sweep. The lane lock, the caps, the gate, the
    claim and the halt paths are the real code. WAIT counts the turns of the main loop; a turn hook can halt or signal; STOP ends a run that would otherwise idle."""

    def setUp(self):
        super().setUp()
        b.LIVE.unbind()
        self._m = {k: getattr(b, k) for k in ("selftest", "preflight", "secrets", "needles", "control_ok", "seat", "vultr_leftovers", "diff_and_sweep", "run_job", "WAIT", "box", "load_receipt", "seat_note")}
        self._handlers = {s: signal.getsignal(s) for s in b.SIGS}
        self.started, self.events, self.mu = [], [], threading.Lock()
        self.active = self.max_active = self.turns = 0
        self.gate, self.stop, self.jobs, self.turn_hook, self.hold_until_deleted = threading.Event(), False, [], None, False
        b.selftest = lambda quiet=False: (True, [])
        b.secrets = lambda *a, **k: ([], [])
        b.needles = lambda *a, **k: []
        b.control_ok = lambda *a, **k: True
        b.vultr_leftovers = lambda stem=None: {"instances": [], "firewall_groups": []}
        b.diff_and_sweep = lambda **kw: (self.events.append(("sweep", kw.get("stem"))), {"clean": True})[1]
        b.seat_note = lambda *a, **k: None

        def seat(script, *args, stdin=None, timeout=60):
            if "ls -1" in script:
                names = [j + s for j in self.jobs for s in (".sh", ".ready")] + (["STOP"] if self.stop else [])
                return b._R(0, "\n".join(names).encode())
            return b._R(0)
        b.seat = seat

        def wait(s):
            self.turns += 1
            if self.turn_hook:
                self.turn_hook(self.turns)
            if self.turns >= 3:
                self.gate.set()
            if self.turns >= 60:
                self.stop = True
            time.sleep(0.005)
        b.WAIT = wait

        def box(run, *args, timeout=900):
            self.events.append(("box", args[0], run)); return 0, "ok"
        b.box = box

        def run_job(attempt, stem, kind, kinds):
            with self.mu:
                self.started.append((attempt, stem, kind, b.LIVE["run"]))
                self.events.append(("start", stem))
                self.active += 1; self.max_active = max(self.max_active, self.active)
            tid, val = "%032x" % (0xdef000 + len(self.started)), "box-token-value-%s-0123456789abcdef" % stem
            if self.hold_until_deleted:   # a live box with a live token: only a halt ends it
                b.new_live_tokens(stem)
                b.LIVE["tokens"]["cf"] = {"id": tid, "value": val}
                self.w.alive[tid] = val
                os.makedirs(os.path.join(b.S, "state", stem), exist_ok=True)
                open(os.path.join(b.S, "state", stem, "ids.json"), "w").write("{}")
                end = time.time() + 5
                while tid in self.w.alive and time.time() < end:
                    time.sleep(0.005)
            else:
                self.gate.wait(5)
            with self.mu:
                self.active -= 1
                self.events.append(("end", stem))
        b.run_job = run_job

        orig_cf = self.w.__call__

        def cf_logged(tok, method, path, body=None):
            if method == "DELETE":
                self.events.append(("DELETE", path.rsplit("/", 1)[1]))
            return orig_cf(tok, method, path, body)
        b.cf = cf_logged

    def tearDown(self):
        for k, v in self._m.items():
            setattr(b, k, v)
        for s, h in self._handlers.items():
            signal.signal(s, h)
        if b.LOCK["fd"] is not None and b.LOCK["fd"] != self._lock_fd:
            os.close(b.LOCK["fd"])
        super().tearDown()

    def run_main(self, parallel=2, max_boxes=6, jobs=None, kinds=None, assign=None, boxes=None, handover=False, drop=()):
        self.lanes_obj["lanes"]["p"].update(parallel=parallel, max_boxes=max_boxes)
        lp = os.path.join(self.tmp, "lanes.json"); json.dump(self.lanes_obj, open(lp, "w"))
        rp = os.path.join(self.tmp, "receipt.json"); json.dump({"receipt": {}}, open(rp, "w"))
        self.jobs = list(jobs or ["a1", "a2", "a3", "a4", "a5"])
        kinds = kinds or {"k": {"cf": self.cfg, "doc": "kind-doc:1"}}
        boxes = boxes or {j: "mr1214p-b%02d" % (i + 1) for i, j in enumerate(self.jobs)}
        lead = os.path.join(self.tmp, "lead", "lane-p")
        json.dump(kinds, open(os.path.join(lead, "kinds.json"), "w"))
        json.dump(assign or {j: "k" for j in self.jobs}, open(os.path.join(lead, "assign.json"), "w"))
        if handover:
            open(os.path.join(lead, "HANDOVER"), "w").close()

        kinds_sha = par._sha(open(os.path.join(lead, "kinds.json"), "rb").read())

        def preflight():
            b.RECEIPT["inner"] = {"jobs": {j: "0" * 64 for j in self.jobs if j not in drop}, "boxes": boxes, "kinds_sha256": {"p": kinds_sha}}
            self.events.append(("preflight", b.LOCK["fd"] is not None))
            return kinds
        b.preflight = preflight
        return b.main(["--lanes", lp, "--lane", "p", "--receipt", rp])

    def overlap(self, a, b_):
        """True when a box of job a and a box of job b_ were live at the same time (from the start and end events)."""
        live, both = set(), False
        stem_of = {s[0]: s[1] for s in self.started}
        for e in self.events:
            if e[0] == "start":
                live.add(e[1])
            elif e[0] == "end":
                live.discard(e[1])
            both = both or (stem_of.get(a) in live and stem_of.get(b_) in live)
        return both


class F5Main(MainCase):
    """Finding 5 (MUST 2, 3, 7, 9): the threaded main had no test; mutants L5, C1, C1b, C2, C7, H8, H10 were green."""

    def test_no_more_than_parallel_boxes_are_live_at_once(self):
        self.assertEqual(self.run_main(parallel=2, max_boxes=6), 0)
        self.assertEqual(len(self.started), 5)
        self.assertEqual(self.max_active, 2)   # the control: 2, not 1, so the cap is the reason, not a serial loop

    def test_no_box_starts_after_max_boxes(self):
        self.run_main(parallel=2, max_boxes=3)
        self.assertEqual(len(self.started), 3)

    def test_the_stem_is_the_plans_and_is_claimed(self):
        self.run_main(jobs=["a1"], boxes={"a1": "mr1214p-b07"})
        self.assertEqual([(s[0], s[1], s[3]) for s in self.started], [("a1", "mr1214p-b07", "mr1214p-b07")])   # the plan's stem, bound to the box thread
        self.assertTrue(os.path.exists(os.path.join(b.S, "state", "runs", "mr1214p-b07")))   # claimed by the exclusive create (single-use)

    def test_a_used_stem_is_refused_and_halts(self):
        os.makedirs(os.path.join(self.tmp, "run", "lane-p", "state", "runs"), exist_ok=True)
        open(os.path.join(self.tmp, "run", "lane-p", "state", "runs", "mr1214p-b01"), "w").close()
        self.run_main(jobs=["a1"])
        self.assertEqual(self.started, [])
        self.assertIn("run id refused", par.read_halt(b.RUN_ROOT, PAID) or "")

    def test_two_zone_rows_never_run_at_once(self):
        zcfg = json.loads(json.dumps(self.cfg)); zcfg["policies"][0]["resources"] = {"com.cloudflare.api.account.zone.%s" % self.lanes_obj["accounts"][PAID]["zone_id"]: "*"}
        kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}, "z": {"cf": zcfg, "doc": "kind-doc:1"}}
        self.run_main(parallel=3, jobs=["z1", "z2", "k1"], kinds=kinds, assign={"z1": "z", "z2": "z", "k1": "k"}, handover=True)
        self.assertEqual(sorted(s[0] for s in self.started), ["k1", "z1", "z2"])
        self.assertFalse(self.overlap("z1", "z2"))
        self.assertTrue(self.overlap("z1", "k1") or self.overlap("z2", "k1"))   # the control: a normal row runs beside a zone row, so the overlap check can see an overlap

    def test_a_row_beside_an_exclusive_row_is_deferred(self):
        kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}, "x": {"cf": self.cfg, "doc": "kind-doc:1", "exclusive": True}}
        self.idle_record()
        self.run_main(parallel=3, jobs=["k1", "x1", "k2"], kinds=kinds, assign={"k1": "k", "x1": "x", "k2": "k"})
        self.assertEqual(sorted(s[0] for s in self.started), ["k1", "k2", "x1"])
        self.assertFalse(self.overlap("x1", "k1")); self.assertFalse(self.overlap("x1", "k2"))
        self.assertTrue(self.overlap("k1", "k2"))   # the control
        self.assertEqual(os.listdir(par.exclusive_dir(b.RUN_ROOT, PAID)), [])   # the c1 marker is removed when the row ends

    def idle_record(self):
        """Finding 9 (c): the lead's record that every declared user of the account (l, #2549) is idle."""
        now = time.time()
        rec = {"account": PAID, "idle": ["l"], "recorded_utc": b.iso(now), "hold_until_utc": b.iso(now + par.LIFE_HARD_CAP_S + 60)}
        json.dump(rec, open(os.path.join(self.tmp, "lead", "lane-p", "c1-idle.json"), "w"))

    def test_no_row_starts_while_an_exclusive_row_runs(self):
        """The exclusive row starts first (a1 sorts before k1): k1 waits until it ends (mutant C2: only the check on running exclusive rows stops it)."""
        kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}, "x": {"cf": self.cfg, "doc": "kind-doc:1", "exclusive": True}}
        self.idle_record()
        self.run_main(parallel=3, jobs=["a1", "k1"], kinds=kinds, assign={"a1": "x", "k1": "k"})
        self.assertEqual(sorted(s[0] for s in self.started), ["a1", "k1"])
        self.assertEqual(self.started[0][0], "a1")
        self.assertFalse(self.overlap("a1", "k1"))

    def test_a_halt_during_a_turn_stops_the_next_start_in_the_same_turn(self):
        """Mutant H8: the halt is read before EACH start, not only once per turn. The halt comes in right after the first box's claim, inside the same turn."""
        real = par.claim_stem

        def claim(state_dir, prefix, stem):
            out = real(state_dir, prefix, stem)
            par.write_halt(b.RUN_ROOT, PAID, "lane w saw a leak", "mr1214w-")
            return out
        par.claim_stem = claim
        try:
            self.run_main(parallel=3, max_boxes=6, jobs=["a1", "a2", "a3"])
        finally:
            par.claim_stem = real
        self.assertEqual([s[0] for s in self.started], ["a1"])

    def test_an_exclusive_row_without_the_idle_record_is_not_run_and_leaves_no_marker(self):
        kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}, "x": {"cf": self.cfg, "doc": "kind-doc:1", "exclusive": True}}
        self.run_main(parallel=3, jobs=["x1", "k1"], kinds=kinds, assign={"x1": "x", "k1": "k"})
        self.assertEqual(sorted(s[0] for s in self.started), ["k1"])
        d = par.exclusive_dir(b.RUN_ROOT, PAID)
        self.assertEqual(os.listdir(d) if os.path.isdir(d) else [], [])

    def test_an_exclusive_row_refused_by_the_plan_leaves_no_marker(self):
        """Finding 9 (a): stem_for refuses a job that is not in the receipt; it runs before the marker, so the marker never leaks and lane w still mints."""
        kinds = {"k": {"cf": self.cfg, "doc": "kind-doc:1"}, "x": {"cf": self.cfg, "doc": "kind-doc:1", "exclusive": True}}
        self.idle_record()
        self.run_main(parallel=3, jobs=["x1", "k1"], kinds=kinds, assign={"x1": "x", "k1": "k"}, drop=("x1",))
        self.assertEqual(sorted(s[0] for s in self.started), ["k1"])
        d = par.exclusive_dir(b.RUN_ROOT, PAID)
        self.assertEqual(os.listdir(d) if os.path.isdir(d) else [], [])
        par.check_no_exclusive(b.RUN_ROOT, PAID, "mr1214w-")

    def test_main_holds_the_lane_lock_before_the_first_read(self):
        os.makedirs(self.lanes_obj["run_root"], exist_ok=True)
        held = par.lane_lock(self.lanes_obj["run_root"], PAID, "mr1214p-")   # another broker holds lane p
        try:
            self.assertEqual(self.run_main(), 2)
        finally:
            os.close(held)
        self.assertEqual(self.started, [])
        self.assertNotIn("preflight", [e[0] for e in self.events])
        self._lock_ok()

    def _lock_ok(self):
        self.events.clear(); self.started.clear()
        self.assertEqual(self.run_main(jobs=["a1"]), 0)   # the control: with the lock free, the same run starts
        self.assertEqual(self.events[0], ("preflight", True))   # the lock was held before the preflight read anything

    def assert_tokens_before_destroy(self, n):
        dels = [i for i, e in enumerate(self.events) if e[0] == "DELETE"]
        destroys = [i for i, e in enumerate(self.events) if e[0] == "box" and e[1] == "destroy"]
        self.assertEqual(len(dels), n, self.events)
        self.assertEqual(len(destroys), n, self.events)
        self.assertLess(max(dels), min(destroys))   # every live box's token is deleted before any box is destroyed
        self.assertEqual(self.w.alive, {})

    def test_a_halt_file_stops_the_next_start_and_ends_every_live_box_tokens_first(self):
        self.hold_until_deleted = True
        self.turn_hook = lambda t: par.write_halt(b.RUN_ROOT, PAID, "lane w saw a leak", "mr1214w-") if len(self.started) >= 2 else None
        self.run_main(parallel=2, max_boxes=6)
        self.assertEqual(len(self.started), 2)
        self.assert_tokens_before_destroy(2)

    def test_a_sigterm_ends_every_live_box_tokens_first(self):
        self.hold_until_deleted = True
        sent = []

        def hook(t):
            if len(self.started) >= 2 and not sent:
                sent.append(1); os.kill(os.getpid(), signal.SIGTERM)
        self.turn_hook = hook
        self.run_main(parallel=2, max_boxes=6)
        self.assertEqual(len(self.started), 2)
        self.assert_tokens_before_destroy(2)
        self.assertIsNone(par.read_halt(b.RUN_ROOT, PAID))   # the signal path writes no account file (account=False)


if __name__ == "__main__":
    unittest.main()
