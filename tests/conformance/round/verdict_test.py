#!/usr/bin/env python3
"""The verdict of a closed round by test name (#4658, #3662; ernst TM-RP1226 N1 to N6, SM-11, SM-12). Offline: the fakes of rfakes.py and the committed files of one real round.
N6 (no input plants or forgives a failure) keeps its existing red test too: plan_test.py refuses every input key outside INPUT_KEYS."""
import contextlib
import copy
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import collect as CO  # noqa: E402
import collect_io as IO  # noqa: E402
import collect_main as M  # noqa: E402
import classify as C  # noqa: E402
import cstate as CS  # noqa: E402
import kinds as K  # noqa: E402
import main_test as MT  # noqa: E402
import record as REC  # noqa: E402
import repeat_read as RR  # noqa: E402
import repeats as RP  # noqa: E402  (the writer of the box; tests/conformance is on the path by repeat_read)
import results as R  # noqa: E402
import rfakes as F  # noqa: E402
import verdict as VD  # noqa: E402
from results_test import FakeApi  # noqa: E402

FR, NB = VD.FR, VD.NB
ROOT = VD.REPO_ROOT
DIGEST = "d" * 64
STEM = "cq7k2mp-b01"
TIER = "p-approach-a"


def baseline(**suites):
    """A small baseline in the shape compare() reads: {suite: [(name, class)]}, each on TIER."""
    return {"suites": {a: [{"name": n, "class": c, "kinds": [TIER]} for n, c in suites.get(a.replace("-", "_"), [])] for a in FR.ARMS}}


WANT = {"wp": 118, "wc": 229, "wc-api": 214}


def box(job=TIER, stem=STEM, failed=None, end="done", rc=0, states=None, unreadable=None, totals=None, unexpected=None, latency=None, wants=None, passed=None, site="approach-a"):
    """One box of `info`. failed: {arm: [names]}; an arm of `failed` has a READ report."""
    failed = {"wp": [], "wc": [], "wc-api": []} if failed is None else failed
    arms, sections = {}, {}
    for a, names in failed.items():
        want = (wants or {}).get(a, WANT[a])
        total = (totals or {}).get(a, want)
        red = (unexpected or {}).get(a, len(names) + (unreadable or {}).get(a, 0))
        arms[a] = {"total": total, "want": want, "match": total == want, "unexpected": red, "expected": (passed or {}).get(a, max(total - red, 0))}
        state = (states or {}).get(a, FR.READ)
        sections[a] = {"state": state, "names": sorted(names) if state == FR.READ else [], "unreadable": (unreadable or {}).get(a, 0) if state == FR.READ else 0}
    e = {"end": end, "rc": rc, "code": "", "arms": arms, "failures": sections}
    if latency is not None:
        e["latency"] = latency
    return {stem: {"job": job, "site_kind": site, "arms": list(failed), "end": e}}


def with_repeats(boxes, repeats):
    """The boxes with their repeat rows, as COLLECT puts them there. repeats: {(tier, arm): {name: (runs, failed runs)}}, full counts only."""
    out = copy.deepcopy(boxes)
    for b in out.values():
        rv = {}
        for (tier, arm), names in (repeats or {}).items():
            if tier == b["job"]:
                rv[arm] = {"state": "READ", "rows": [{"name": n, "runs": runs, "passed": runs - bad, "reason": "ok"} for n, (runs, bad) in sorted(names.items())]}
        if rv:
            b["repeats"] = rv
    return out


def make(boxes, base=None, planned=None, repeats=None, mode="round"):
    planned = {TIER: ["wp", "wc", "wc-api"]} if planned is None else planned
    return VD.check(VD.make({"boxes": with_repeats(boxes, repeats), "mode": mode}, planned, base or baseline(), DIGEST, F.COMMIT))


def report_file(*titles):
    specs = [{"title": t, "file": "a.spec.js", "tests": [{"status": "unexpected"}]} for t in titles]
    return json.dumps({"stats": {}, "suites": [{"title": "a.spec.js", "specs": specs, "suites": []}]}).encode()


def failing_output(*titles):
    """A released, done box whose wp report lists these failed tests."""
    out = F.good_output()
    arms = dict(F.PASSING, wp=(118 - len(titles), len(titles), 0, 0, 640000, 118))
    out["files"]["conditions.txt"] = F.conditions(arms)
    out["files"]["report-wp.json"] = report_file(*titles)
    return out


def collect(output, mode="canary"):
    st, ops, _ = F.build(mode=mode)
    ops.status[STEM], ops.outputs[STEM] = "done", output
    return CO.run_collect(st, ops, F.NOW), st


def run_file_name(title):
    return "a.spec.js > " + FR.encode_name(title)


class Words(unittest.TestCase):
    def test_a_planted_new_name_is_red_and_the_same_arm_without_it_is_green(self):
        known = baseline(wp=[("old failure", "known")])
        green = make(box(failed={"wp": ["old failure"], "wc": [], "wc-api": []}), known)
        red = make(box(failed={"wp": ["old failure", "planted failure"], "wc": [], "wc-api": []}), known)
        self.assertEqual((green["verdict"], red["verdict"]), ("pass", "new failures"))
        self.assertEqual(red["arms"][0]["new"], ["planted failure"])

    def test_a_name_that_differs_by_one_character_is_new(self):   # N4
        got = make(box(failed={"wp": ["old failurf"], "wc": [], "wc-api": []}), baseline(wp=[("old failure", "known")]))
        self.assertEqual((got["verdict"], got["arms"][0]["new"], got["arms"][0]["now_passing"]), ("new failures", ["old failurf"], ["old failure"]))

    def test_each_missing_proof_is_never_a_pass(self):   # N3
        cases = [({"states": {"wp": s}}, s) for s in ("NO_REPORT", "PARSE", "SCAN_HOLD", "DEADLINE")]
        cases += [({"unreadable": {"wp": 1}}, "UNREADABLE"), ({"totals": {"wp": 99}}, "TOTAL"), ({"unexpected": {"wp": 1}}, "NAME_COUNT")]
        for kw, why in cases:
            got = make(box(**kw))
            self.assertEqual((got["verdict"], got["arms"][0]["why"]), ("not measured", why), why)
        self.assertEqual(make(box())["verdict"], "pass")

    def test_an_arm_is_proven_only_at_the_total_of_main(self):   # S2: a box that reports 1 of 1, or the old 22 of 22, proves nothing
        for want in (1, 22):
            got = make(box(wants={"wp": want}))
            self.assertEqual((got["verdict"], got["arms"][0]["why"]), ("not measured", "TOTAL"), want)
        got = make(box(site="b-dosql", wants={"wc-api": 214}))   # wc-api is 244 on b-dosql
        self.assertEqual([e["why"] for e in got["arms"]], ["", "", "TOTAL"])

    def test_an_arm_where_no_test_passed_is_never_proven(self):   # S3
        got = make(box(passed={"wc": 0}))
        self.assertEqual((got["verdict"], [e["why"] for e in got["arms"]]), ("not measured", ["", "NONE_PASSED", ""]))

    def test_the_verdict_names_the_mode_and_the_planned_kinds(self):   # S4
        got = make(box(), mode="canary")
        self.assertEqual((got["mode"], got["kinds"]), ("canary", [TIER]))
        self.assertEqual(VD.report("cq7k2m", got).split("\n")[0], "Test names, round cq7k2m: **pass** (canary, 1 of %d kinds)." % len(K.KIND_NAMES))

    def test_a_planned_job_with_no_box_or_no_done_end_is_never_a_pass(self):   # N3
        planned = {TIER: ["wp", "wc", "wc-api"], "w-kind-a": ["wp", "wc", "wc-api"]}
        got = make(box(), planned=planned)
        self.assertEqual((got["verdict"], got["jobs_not_done"], {e["why"] for e in got["arms"] if e["tier"] == "w-kind-a"}), ("not measured", ["w-kind-a"], {"NO_BOX"}))
        other = box(job="w-upgrade-kind-a", stem="cq7k2mw-b04", failed={}, rc=1)
        got = make(dict(box(), **other), planned={TIER: ["wp", "wc", "wc-api"], "w-upgrade-kind-a": ["upgrade"]})
        self.assertEqual((got["verdict"], got["jobs_not_done"]), ("not measured", ["w-upgrade-kind-a"]))

    def test_a_round_with_no_suite_arm_is_never_a_pass(self):   # nothing was measured by test name
        other = box(job="w-upgrade-kind-a", stem="cq7k2mw-b04", failed={})
        got = make(other, planned={"w-upgrade-kind-a": ["upgrade"]})
        self.assertEqual((got["verdict"], got["arms"], got["jobs_not_done"]), ("not measured", [], []))
        self.assertIn("No suite arm was planned, so no test name was measured.", VD.report("cq7k2m", got))
        with self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
            R.validate_out(closed_out(dict(got, verdict="pass")))

    def test_an_arm_that_is_not_proven_shows_no_name_as_passing(self):
        got = make(box(totals={"wp": 3}), baseline(wp=[("old failure", "known")]))
        self.assertEqual(got["arms"][0]["now_passing"], [])

    def test_the_latest_box_of_a_job_is_the_one_read(self):
        first = box(failed={"wp": ["planted failure"], "wc": [], "wc-api": []})
        got = make(dict(first, **box(stem="cq7k2mp-b02")))
        self.assertEqual(got["verdict"], "pass")

    def test_an_unstable_name_blocks_until_five_repeats_pass_once(self):   # N9: the input of the later repeats PR
        base = baseline(wp=[("flaky one", "unstable")])
        boxes = box(failed={"wp": ["flaky one"], "wc": [], "wc-api": []})
        none = make(boxes, base)
        self.assertEqual((none["verdict"], none["arms"][0]["not_repeated"]), ("new failures", ["flaky one"]))
        self.assertIn("(blocks, not repeated: unread)", VD.report("cq7k2m", none))
        ok = make(boxes, base, repeats={(TIER, "wp"): {"flaky one": (5, 4)}})
        bad = make(boxes, base, repeats={(TIER, "wp"): {"flaky one": (5, 5)}})
        self.assertEqual((ok["verdict"], bad["verdict"], bad["arms"][0]["not_repeated"]), ("pass", "new failures", []))

    def test_a_latency_arm_that_did_not_run_is_listed_and_changes_no_word(self):
        got = make(box(), planned={TIER: ["wp", "wc", "wc-api", VD.LAT.ARM]})
        self.assertEqual((got["verdict"], got["latency_missing"]), ("pass", [TIER]))
        self.assertIn("Missing measurement, latency arm not run (no change to the verdict): p-approach-a.", VD.report("cq7k2m", got))


FIRST = ("timeout", 12, "Error: the button is not there")


def repeated(lines, passed=0, first=FIRST, name="planted", state="READ", base=None):
    """The verdict of one new wp name with `passed` of 5 repeats, the first-run line `first` and the repeat lines `lines`: (class, line, text) each."""
    boxes = box(failed={"wp": [name], "wc": [], "wc-api": []})
    if state is not None:
        entry = {"name": name, "class": first[0], "line": first[1], "column": 1, "ms": 1, "run": 0, "text": first[2], "other": 0, "requests": [],
                 "repeats": [{"run": i + 1, "class": c, "line": ln, "text": t} for i, (c, ln, t) in enumerate(lines)]}
        sec = {"state": state, "failures": [entry], "over": 0, "masked": 0} if state == "READ" else {"state": state, "failures": [], "over": 0, "masked": 0}
        boxes[STEM]["summary"] = {"wp": sec}
    return make(boxes, base, repeats={(TIER, "wp"): {name: (5, 5 - passed)}})


class RepeatErrors(unittest.TestCase):
    """#4807: the verdict says if the failed repeats failed with the error of the first run."""

    def word(self, *a, **kw):
        v = repeated(*a, **kw)
        self.assertEqual([e["name"] for e in v["arms"][0]["errors"]], ["planted"])
        return v["arms"][0]["errors"][0]["error"]

    def test_each_word(self):
        other = ("network", 12, "Error: another thing")
        cases = [("same error", [FIRST] * 5, {}), ("same error", [FIRST] * 3, {"passed": 2}), ("another error", [FIRST] * 4 + [other], {}),
                 ("another error", [("timeout", 13, FIRST[2])] * 5, {}), ("another error", [("network", 12, FIRST[2])] * 5, {}), ("another error", [other], {}),
                 ("no repeat error", [], {}), ("no repeat error", [FIRST] * 4, {}), ("no repeat error", [FIRST] * 4 + [("timeout", 12, "")], {}),
                 ("no repeat error", [FIRST] * 5, {"passed": 2}), ("no first error", [FIRST] * 5, {"first": ("timeout", 12, "")}),
                 ("no first error", [("timeout", 12, "")] * 5, {"first": ("timeout", 12, "")}), ("no first error", [], {"state": "REFUSED"}), ("no first error", [], {"state": None})]
        for want, lines, kw in cases:
            self.assertEqual(self.word(lines, **kw), want, (want, lines, kw))

    def test_a_name_with_5_of_5_passes_has_no_word(self):
        self.assertEqual(repeated([], passed=5)["arms"][0]["errors"], [])

    def test_the_report_says_the_word_and_the_one_used_site(self):
        text = VD.report("cq7k2m", repeated([FIRST] * 5))
        self.assertIn("(blocks, 0 of 5 repeats passed, same error)", text)
        self.assertIn("The 5 repeats of a name run on one used site, so 5 failures can be one lasting state counted 5 times.", text)
        self.assertIn("(blocks, 0 of 5 repeats passed, no repeat error)", VD.report("cq7k2m", repeated([])))
        self.assertNotIn("used site", VD.report("cq7k2m", make(box())))

    def test_the_schema_is_closed(self):
        v = repeated([FIRST] * 5)
        arm = v["arms"][0]
        for errors in ([], [{"name": "planted", "error": "fine"}], [{"name": "other", "error": "same error"}], [{"name": "planted", "error": "same error", "x": 1}], None):
            with self.subTest(errors=errors), self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
                VD.check(dict(v, arms=[dict(arm, errors=errors)] + v["arms"][1:]))


def pinned_checkout(case, source=ROOT):
    """A tree for name_baseline.list_state that owes no round, whatever the tree `source` holds (#4943): the committed baseline, pins.env and
    the run files of the pinned rounds, of `source`. VD.REPO_ROOT points at it until `case` ends. The pins of a round still come from the
    git history of this checkout."""
    d = tempfile.mkdtemp()
    case.addCleanup(shutil.rmtree, d, ignore_errors=True)
    baseline_file = os.path.join("tests", "ci", NB.BASELINE_NAME)
    pinned = [os.path.join(*FR.FAILURES_DIR.split("/"), r["tag"] + ".md") for r in NB.load(os.path.join(source, baseline_file))["pinned_rounds"]]
    for rel in [baseline_file, os.path.join(*NB.PINS_PATH.split("/"))] + pinned:
        os.makedirs(os.path.dirname(os.path.join(d, rel)), exist_ok=True)
        shutil.copy(os.path.join(source, rel), os.path.join(d, rel))
    real = NB._pins_at
    for patcher in (mock.patch.object(VD, "REPO_ROOT", d), mock.patch.object(NB, "_pins_at", lambda root, sha: real(ROOT, sha))):
        patcher.start()
        case.addCleanup(patcher.stop)
    return d


class OwnCheckout(unittest.TestCase):
    def test_the_baseline_and_the_commit_are_those_of_this_checkout(self):   # N1, N2, SM-09
        with mock.patch.object(VD, "own_commit", F.REAL_OWN_COMMIT), mock.patch.dict(os.environ, {"GIT_DIR": "/nonexistent"}):
            base, digest, commit = VD.own_baseline()
        with open(os.path.join(ROOT, "tests", "ci", NB.BASELINE_NAME), "rb") as f:
            self.assertEqual(digest, hashlib.sha256(f.read()).hexdigest())
        self.assertRegex(commit, r"\A[0-9a-f]{40}\Z")
        self.assertEqual(base, NB.check(ROOT))

    def test_a_box_that_ships_its_own_baseline_changes_nothing(self):   # N1, N6
        out = failing_output("planted failure")
        forged = {"suites": {"wp": [{"name": run_file_name("planted failure"), "class": "known", "kinds": [TIER], "issue": 1}]}}
        out["files"]["name_baseline.json"] = json.dumps(forged).encode()
        got, _ = collect(out)
        v = got["verdict"]
        self.assertEqual((got["closed"], v["verdict"], v["arms"][0]["new"]), (True, "new failures", [run_file_name("planted failure")]))
        self.assertEqual((v["commit"], v["baseline_sha256"]), (F.COMMIT, VD.own_baseline()[1]))

    def test_a_round_with_no_failure_passes(self):
        got, _ = collect(F.good_output())
        self.assertEqual((got["closed"], got["verdict"]["verdict"]), (True, "pass"))
        R.validate_out(json.loads(json.dumps(got)))

    def held(self, got, st, code):
        self.assertEqual((got["closed"], code in got["codes"], "verdict" in got, st.lock, st.record()["state"]), (False, True, False, True, "open"))
        self.assertIn(code, [i["code"] for i in got["issues"]])
        R.validate_out(json.loads(json.dumps(got)))

    def test_a_commit_that_cannot_be_read_holds_the_round(self):   # N-a, N-d: git rev-parse fails in a directory that is no checkout
        with mock.patch.object(VD, "own_commit", F.REAL_OWN_COMMIT), mock.patch.object(VD, "REPO_ROOT", tempfile.mkdtemp()):
            got, st = collect(F.good_output())
        self.held(got, st, "COMMIT_UNREAD")

    def test_each_missing_proof_in_a_real_pass_is_never_a_pass(self):   # N3, through run_collect
        def made(change):
            out = F.good_output()
            change(out["files"])
            got, _ = collect(out)
            v = got["verdict"]
            return v["verdict"], v["arms"][0]["why"]

        def conditions(**arm):
            return lambda f: f.update({"conditions.txt": F.conditions(dict(F.PASSING, **arm))})

        one = report_file("one failure")
        cases = {
            "NO_REPORT": lambda f: f.pop("report-wp.json"),
            "PARSE": lambda f: f.update({"report-wp.json": b"not a report"}),
            "TOTAL": conditions(wp=(117, 0, 0, 0, 640000, 118)),
            "NAME_COUNT": conditions(wp=(116, 2, 0, 0, 640000, 118)),
            "UNREADABLE": lambda f: (f.update({"report-wp.json": report_file("x" * 1300)}), conditions(wp=(117, 1, 0, 0, 640000, 118))(f)),
            "NONE_PASSED": conditions(wp=(0, 0, 118, 0, 640000, 118)),
        }
        for why, change in cases.items():
            with self.subTest(why):
                self.assertEqual(made(change), ("not measured", why))
        with self.subTest("the report of one failure is read"):
            word, why = made(lambda f: (f.update({"report-wp.json": one}), conditions(wp=(117, 1, 0, 0, 640000, 118))(f)))
            self.assertEqual((word, why), ("new failures", ""))

    def test_the_closing_save_keeps_the_verdict_word_and_its_source(self):   # S1
        got, st = collect(F.good_output())
        self.assertEqual(st.cstate()["verdict"], {"word": "pass", "baseline": VD.own_baseline()[1], "commit": F.COMMIT, "mode": "canary"})
        red, st = collect(failing_output("planted failure"))
        self.assertEqual(st.cstate()["verdict"]["word"], "new failures")
        self.assertNotIn("planted", json.dumps(st.cstate()["verdict"]))

    def cloud(self, st, ops):
        d = tempfile.mkdtemp()
        with contextlib.redirect_stdout(io.StringIO()) as log:
            rc = M.cloud(d, environ=MT.VALUES, now=F.NOW, pins_path=MT.pins_file(d), make_store=lambda sec: st, make_ops=lambda sec: ops)
        with open(os.path.join(d, "out.json")) as f:
            return rc, log.getvalue(), json.load(f)

    def closing(self):
        st, ops, _ = F.build(mode="canary")
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        return st, ops

    def test_the_closing_pass_prints_the_source_of_the_word(self):   # S1 read-back
        pinned_checkout(self)   # an owed round adds a line between the word and its source
        rc, log, _ = self.cloud(*self.closing())
        self.assertIn("COLLECT verdict pass\nCOLLECT verdict source baseline=%s commit=%s mode=canary\n" % (VD.own_baseline()[1], F.COMMIT), log)
        self.assertEqual(rc, 0)

    def test_the_printed_source_is_read_from_the_saved_state(self):   # S1 read-back: never the value in memory
        st, ops = self.closing()
        real = st.save

        def save(rec, cs):
            cs = copy.deepcopy(cs)
            if "verdict" in cs:
                cs["verdict"]["commit"] = "e" * 40
            real(rec, cs)

        st.save = save
        _, log, _ = self.cloud(st, ops)
        self.assertIn(" commit=%s " % ("e" * 40), log)
        self.assertNotIn(F.COMMIT, log)

    def test_a_saved_state_that_does_not_parse_prints_no_source(self):   # S1 read-back: the round is closed already, so the pass goes on
        st, ops = self.closing()
        real = st.save

        def save(rec, cs):
            real(rec, cs)
            st.cs_bytes = st.cs_bytes.replace(b'"mode":"canary"', b'"mode":"a b c!"')

        st.save = save
        rc, log, out = self.cloud(st, ops)
        self.assertIn("COLLECT verdict source not read\n", log)
        self.assertNotIn("a b c!", log)
        self.assertEqual((rc, out["closed"], st.lock), (0, True, False))

    def test_the_real_store_reads_the_saved_verdict_through_the_strict_parser(self):   # S1 read-back
        _, st = collect(F.good_output())
        r2, state = MT.FakeR2(), st.cstate()
        real = IO.RoundStore(r2, F.KEY)
        r2.put(CS.key_for(F.RUN), CS.seal(state, F.KEY))
        self.assertEqual(real.saved_verdict(F.RUN), state["verdict"])
        r2.put(CS.key_for(F.RUN), CS.seal(state, F.KEY).replace(b'"mode":"canary"', b'"mode":"round"'))
        with self.assertRaises(CS.Refused):
            real.saved_verdict(F.RUN)

    def lost_answer(self):
        """The closing save is written and its answer is lost: (store, r2, ops) after that pass, on the real RoundStore."""
        st0, ops, _ = F.build(mode="canary")
        ops.status[STEM], ops.outputs[STEM] = "done", failing_output("planted failure")

        class LostAnswer(MT.FakeR2):
            def put_if_absent(self, k, d):
                made = super().put_if_absent(k, d)
                return False if b'"state":"closed"' in d else made   # only the closing save: COLLECT also saves before a teardown

        r2 = LostAnswer()
        r2.o[REC.history_key(F.RUN, 1)], r2.o[REC.LOCK_KEY] = st0.rec_bytes, F.RUN.encode()
        st = IO.RoundStore(r2, F.KEY)
        rc, _, out = self.cloud(st, ops)
        self.assertEqual((rc, out["status"], self.output(out)), (1, "stopped", "verdict=none"))
        return st, r2, ops

    def output(self, out):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "out.json"), "w") as f:
            json.dump(out, f)
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            M.flag(d)
        return [ln for ln in buf.getvalue().split("\n") if ln.startswith("verdict=")][0]

    def test_a_lost_answer_to_the_closing_save_is_red_on_the_next_pass(self):
        st, r2, ops = self.lost_answer()
        rc, log, out = self.cloud(st, ops)
        self.assertEqual((rc, out["status"], out["closed"], self.output(out)), (0, "closed", False, "verdict=new_failures"))
        self.assertIn("COLLECT verdict new failures\nCOLLECT verdict source baseline=%s " % VD.own_baseline()[1], log)
        self.assertNotIn(REC.LOCK_KEY, r2.o)
        _, _, out = self.cloud(st, ops)
        self.assertEqual((out["status"], self.output(out)), ("no_round", "verdict=none"))

    def test_a_closed_state_without_a_verdict_is_none_and_a_bad_one_is_unreadable(self):
        key = CS.REC._key_bytes(F.KEY)
        for what, change, want in (("no key", lambda s: s.pop("verdict"), "verdict=none"), ("bad word", lambda s: s["verdict"].update(word="passed"), "verdict=unreadable")):
            with self.subTest(what):
                st, r2, ops = self.lost_answer()
                state = CS.open_signed(r2.o[CS.key_for(F.RUN)], F.KEY, F.RUN)
                change(state)
                r2.o[CS.key_for(F.RUN)] = CS._canon({"state": state, "mac": CS._mac(key, state)})
                rc, _, out = self.cloud(st, ops)
                self.assertEqual((rc, out["status"], self.output(out)), (0, "closed", want))
                self.assertNotIn(REC.LOCK_KEY, r2.o)   # the pass goes on to release the lock, with a word or without one
                R.validate_out(out)

    def test_an_open_record_with_an_old_verdict_key_is_not_read(self):
        st0, ops, _ = F.build(mode="canary")
        ops.status[STEM], ops.outputs[STEM] = "done", F.good_output()
        closed, st1 = collect(F.good_output())
        state = CS.empty(F.RUN, "")
        state["verdict"] = st1.cstate()["verdict"]
        st0.cs_bytes, ops.status[STEM] = CS.seal(state, F.KEY), "running"
        with mock.patch.object(st0, "saved_verdict", side_effect=AssertionError("read")) as read:
            _, _, out = self.cloud(st0, ops)
        self.assertEqual((out["status"], self.output(out), read.called), ("open", "verdict=none", False))

    def test_a_baseline_or_a_commit_that_cannot_be_read_makes_the_collect_step_red(self):
        cases = {"BASELINE_UNREAD": mock.patch.object(VD, "BASELINE_PATH", os.path.join(HERE, "no-such-file.json")),
                 "COMMIT_UNREAD": mock.patch.object(VD, "own_commit", side_effect=VD.Unproven("COMMIT_UNREAD"))}
        for code, broken in cases.items():
            with self.subTest(code), broken:
                rc, _, out = self.cloud(*self.closing())
                self.assertEqual((rc, code in out["codes"], out["closed"]), (1, True, False))

    def test_an_arm_of_a_kind_that_was_not_planned_is_refused_with_no_latency_arm(self):
        v = make(box())
        self.assertEqual((v["latency_missing"], v["jobs_not_done"]), ([], []))
        R.validate_out(closed_out(v))
        with self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
            R.validate_out(closed_out(dict(v, kinds=["w-kind-a"])))

    def test_a_state_with_a_malformed_verdict_is_refused(self):   # S1: closed words and hex only
        _, st = collect(F.good_output())
        good = st.cstate()
        self.assertEqual(tuple(CS.VERDICT_WORDS), VD.WORDS)
        CS.validate(good)
        for bad in ({"word": "passed"}, {"baseline": "x" * 64}, {"commit": "c" * 39}, {"mode": "full"}, {"name": "a"}):
            with self.subTest(bad=bad), self.assertRaises(CS.Refused):
                CS.validate(dict(good, verdict=dict(good["verdict"], **bad)))

    def test_a_baseline_that_cannot_be_read_holds_the_round(self):
        with mock.patch.object(VD, "BASELINE_PATH", os.path.join(HERE, "no-such-file.json")):
            got, st = collect(F.good_output())
        self.assertEqual((got["closed"], "BASELINE_UNREAD" in got["codes"], "verdict" in got, st.lock), (False, True, False, True))
        self.assertIn("BASELINE_UNREAD", [i["code"] for i in got["issues"]])
        R.validate_out(json.loads(json.dumps(got)))


class OwedNotice(unittest.TestCase):
    """#4810: the verdict says when the baseline of its checkout owes a round. Real run files, the real rule, no stub of it.
    The checkout is a tree with the pinned rounds only (pinned_checkout), so each test says itself what is owed."""

    def setUp(self):
        self.checkout = pinned_checkout(self)

    def test_an_owed_round_of_the_source_tree_does_not_reach_the_checkout_of_these_tests(self):
        # A results PR holds such a round: the pin is a PR of its own (#4827), so the committed tree can owe one (#4943).
        source, base = self.checkout, VD.own_baseline()[0]
        secs = {(kind, arm): {"state": FR.READ, "names": [], "unreadable": 0, "recording": "unknown"} for kind in NB.FULL_KINDS for arm in FR.ARMS}
        run = {"tag": "cqwwww", "date": "2026-12-27", "sha": base["pinned_rounds"][0]["main"], "mode": "round", "sections": secs}
        with open(os.path.join(source, *FR.FAILURES_DIR.split("/"), "cqwwww.md"), "wb") as f:
            f.write(FR.render_file(run))
        self.assertEqual(NB.list_state(source, base), (["cqwwww"], False))
        self.assertNotEqual(pinned_checkout(self, source), source)
        self.assertNotIn("baseline_owed", make(box(), base))

    def tmp(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, ignore_errors=True)
        return d

    def behind(self):
        base = json.loads(json.dumps(VD.own_baseline()[0]))
        return base, base["pinned_rounds"].pop()["tag"]

    def test_a_verdict_from_a_list_that_owes_a_round_says_so_in_plain_words(self):
        base, lost = self.behind()
        v = make(box(), base)
        self.assertEqual((v["verdict"], v["baseline_owed"]), ("pass", [lost]))
        self.assertIn("**The baseline of this verdict is old. It owes these rounds: %s.**" % lost, VD.report("cq7k2m", v))
        R.validate_out(closed_out(v))

    def test_an_error_word_and_an_owed_round_are_both_in_one_verdict(self):   # #4807 with #4810
        base, lost = self.behind()
        v = repeated([FIRST] * 5, base=base)
        self.assertEqual((v["arms"][0]["errors"], v["baseline_owed"]), ([{"name": "planted", "error": "same error"}], [lost]))
        R.validate_out(closed_out(v))
        text = VD.report("cq7k2m", v)
        self.assertIn("(blocks, 0 of 5 repeats passed, same error)", text)
        self.assertIn("It owes these rounds: %s." % lost, text.split("\n")[2])

    def test_a_list_that_owes_nothing_gives_no_notice(self):
        v = make(box(), VD.own_baseline()[0])
        self.assertNotIn("baseline_owed", v)
        self.assertNotIn("owes", VD.report("cq7k2m", v))

    def test_a_list_that_cannot_be_judged_says_that_and_keeps_the_word(self):
        with mock.patch.object(VD, "REPO_ROOT", self.tmp()):
            v = make(box(), NB.load(VD.BASELINE_PATH))
        self.assertEqual((v["verdict"], v["baseline_owed"]), ("pass", None))
        self.assertIn("**It is not known if the baseline of this verdict owes a round.**", VD.report("cq7k2m", v))

    def moved(self):
        real = NB._pins
        return mock.patch.object(NB, "_pins", lambda root: dict(real(root), WP_VERSION="99.0"))

    def test_a_list_of_older_pins_says_so_after_a_pin_move_with_no_new_round(self):
        with self.moved():
            v = make(box(), VD.own_baseline()[0])
        self.assertEqual((v["verdict"], v["baseline_old_pins"]), ("pass", True))
        self.assertNotIn("baseline_owed", v)
        self.assertIn("**No pinned round has the pins of this checkout", VD.report("cq7k2m", v))
        R.validate_out(closed_out(v))

    def test_the_schema_refuses_a_bad_old_pins_value(self):
        v = make(box(), VD.own_baseline()[0])
        self.assertNotIn("baseline_old_pins", v)
        for bad in (False, None, 1, "true"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                VD.check(dict(v, baseline_old_pins=bad))

    def test_the_flag_step_gives_one_closed_word_for_the_list(self):
        good = make(box(), VD.own_baseline()[0])
        late = {"status": "closed", "tag": "cq7k2m", "codes": [], "rows": [], "issues": [], "closed": False, "saved_verdict": "pass"}
        no_round = {"status": "no_round", "tag": "?", "codes": [], "rows": [], "issues": [], "closed": False}
        cases = (("current", closed_out(good)), ("owed", closed_out(dict(good, baseline_owed=["cqaaaa"]))), ("old_pins", closed_out(dict(good, baseline_old_pins=True))),
                 ("unknown", closed_out(dict(good, baseline_owed=None))), ("unknown", late), ("none", no_round), ("unknown", None))
        for word, out in cases:
            with self.subTest(word=word, out=out is None):
                d = self.tmp()
                if out is not None:
                    with open(os.path.join(d, "out.json"), "w") as f:
                        json.dump(out, f)
                with contextlib.redirect_stdout(io.StringIO()) as buf:
                    M.flag(d)
                self.assertEqual([ln for ln in buf.getvalue().split("\n") if ln.startswith("baseline=")], ["baseline=" + word])

    def test_the_collect_log_names_the_owed_rounds_and_no_test_name(self):
        for owed, old, want in ((["cqaaaa", "cqbbbb"], False, "COLLECT verdict baseline owes cqaaaa cqbbbb\n"), (None, False, "COLLECT verdict baseline not judged\n"),
                                ([], True, "COLLECT verdict baseline has older pins\n")):
            with self.subTest(want=want), mock.patch.object(NB, "list_state", return_value=(owed, old), create=True):
                if owed is None:
                    NB.list_state.side_effect = ValueError
                st, ops, _ = F.build(mode="canary")
                ops.status[STEM], ops.outputs[STEM] = "done", failing_output("planted failure")
                with contextlib.redirect_stdout(io.StringIO()) as log:
                    self.assertEqual(M.cloud(self.tmp(), environ=MT.VALUES, now=F.NOW, pins_path=MT.pins_file(self.tmp()), make_store=lambda sec: st, make_ops=lambda sec: ops), 0)
                self.assertIn(want, log.getvalue())
                self.assertNotIn("spec.js", log.getvalue())

    def test_the_schema_refuses_a_bad_owed_value(self):
        v = make(box(), VD.own_baseline()[0])
        for bad in ([], ["x"], ["cqaaaa", "cqaaaa"], "cqaaaa", ["cqbbbb", "cqaaaa"]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                VD.check(dict(v, baseline_owed=bad))


def closed_out(verdict):
    return {"status": "closed", "tag": "cq7k2m", "codes": [], "rows": [], "issues": [], "closed": True, "verdict": verdict}


class Schema(unittest.TestCase):
    def good(self):
        return make(box(failed={"wp": ["planted failure"], "wc": [], "wc-api": []}), planned={TIER: ["wp", "wc", "wc-api", VD.LAT.ARM]})

    def refused(self, out):
        with self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
            R.validate_out(out)

    def test_a_closed_artifact_carries_a_verdict_and_no_other_does(self):   # N2
        R.validate_out(closed_out(self.good()))
        out = closed_out(self.good())
        del out["verdict"]
        self.refused(out)
        self.refused(dict(closed_out(self.good()), closed=False, status="open"))

    def test_one_broken_cell_refuses_the_whole_artifact(self):   # N2, SM-12
        def with_(f):
            v = copy.deepcopy(self.good())
            f(v)
            return v
        cases = {
            "no baseline hash": lambda v: v.pop("baseline_sha256"),
            "short hash": lambda v: v.update(baseline_sha256="d" * 63),
            "upper hash": lambda v: v.update(baseline_sha256="D" * 64),
            "short commit": lambda v: v.update(commit="c" * 39),
            "unknown key": lambda v: v.update(note="x"),
            "word": lambda v: v.update(verdict="passed"),
            "word against the names": lambda v: v.update(verdict="pass"),
            "tier": lambda v: v["arms"][0].update(tier="p-approach-b"),
            "arm": lambda v: v["arms"][0].update(arm="wpx"),
            "arm twice": lambda v: v["arms"].append(copy.deepcopy(v["arms"][0])),
            "why": lambda v: v["arms"][0].update(why="TOTALS"),
            "arm key": lambda v: v["arms"][0].update(extra=[]),
            "raw name": lambda v: v["arms"][0]["new"].append("x`y"),
            "name type": lambda v: v["arms"][0]["new"].append(1),
            "name twice": lambda v: v["arms"][0]["new"].append("planted failure"),
            "job": lambda v: v.update(jobs_not_done=["w-kind-A"]),
            "latency job": lambda v: v.update(latency_missing=[TIER, TIER]),
            "no mode": lambda v: v.pop("mode"),
            "mode": lambda v: v.update(mode="full"),
            "no kinds": lambda v: v.update(kinds=[]),
            "kind": lambda v: v.update(kinds=[TIER, "w-kind-A"]),
            "kind twice": lambda v: v.update(kinds=[TIER, TIER]),
            "arm of a kind that was not planned": lambda v: v.update(kinds=["w-kind-a"]),
            "job that was not planned": lambda v: v.update(jobs_not_done=["w-kind-a"]),
        }
        for what, f in cases.items():
            with self.subTest(what):
                self.refused(closed_out(with_(f)))

    def test_a_pass_with_an_unproven_arm_is_refused(self):
        v = make(box(states={"wp": "PARSE"}))
        self.refused(closed_out(dict(v, verdict="pass")))

    def test_a_saved_word_is_taken_only_from_a_pass_that_found_a_closed_round(self):
        late = {"status": "closed", "tag": "cq7k2m", "codes": [], "rows": [], "issues": [], "closed": False, "saved_verdict": "pass"}
        R.validate_out(late)
        cases = {"another status": dict(late, status="open"), "a closing pass": dict(closed_out(make(box())), saved_verdict="pass"), "a word outside the set": dict(late, saved_verdict="passed")}
        for what, out in cases.items():
            with self.subTest(what):
                self.refused(out)

    def test_a_blocking_or_not_repeated_name_must_come_from_the_list_above_it(self):
        v = make(box(failed={"wp": ["planted new"]}))
        arm = v["arms"][0]
        self.assertEqual((arm["new"], arm["blocking"], arm["not_repeated"]), (["planted new"], ["planted new"], ["planted new"]))
        R.validate_out(closed_out(v))
        for change in ({"blocking": ["another"], "not_repeated": []}, {"not_repeated": ["another"]}, {"new": [], "not_repeated": []}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
                R.validate_out(closed_out(dict(v, arms=[dict(arm, **change)] + v["arms"][1:])))


class Publish(unittest.TestCase):
    HOSTILE = "@user #1 fixes `x` ::error:: www.example.com\nTitle"
    RAW = ("@user", "#1", "`x`", "::error::", "www.", "\nTitle")

    def test_no_published_byte_holds_a_raw_name_and_title_and_log_hold_none(self):   # SM-11
        d = tempfile.mkdtemp()
        st, ops, _ = F.build(mode="canary")
        ops.status[STEM], ops.outputs[STEM] = "done", failing_output(self.HOSTILE)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = M.cloud(d, environ=MT.VALUES, now=F.NOW, pins_path=MT.pins_file(d), make_store=lambda sec: st, make_ops=lambda sec: ops)
        self.assertEqual(rc, 0)   # M1: the run goes red in the `verdict` job, so a re-run of a failed job never repeats the collect job
        self.assertIn("COLLECT verdict new failures\n", buf.getvalue())
        with open(os.path.join(d, "out.json")) as f:
            out = json.load(f)
        name = run_file_name(self.HOSTILE)
        self.assertIn(name, out["verdict"]["arms"][0]["new"])
        api = FakeApi()
        keep = os.getcwd()
        os.chdir(ROOT)
        try:
            with contextlib.redirect_stdout(io.StringIO()) as log:
                self.assertEqual(M.pr(d, environ=MT.VALUES, api=api, pins_path=MT.pins_file(d)), 0)
        finally:
            os.chdir(keep)
        posts = [c[2] for c in api.calls if c[0] == "POST" and c[1].endswith(("/issues", "/pulls"))]
        mine = [p for p in posts if "test names verdict" in p["title"]]
        self.assertEqual([p["title"] for p in mine], ["conformance round cq7k2m: test names verdict new failures"])
        pr_body = next(c[2] for c in api.calls if c[0] == "POST" and c[1].endswith("/pulls"))["body"]
        for body in (mine[0]["body"], pr_body):
            self.assertIn("`%s`" % name, body)
            for raw in self.RAW[:3] + ("::error::", "www."):
                self.assertNotIn(raw, body.replace("`%s`" % name, ""), raw)
        for raw in ("@user", "::error::", "\nTitle"):
            self.assertNotIn(raw, name)
        for text in [p["title"] for p in posts] + [buf.getvalue(), log.getvalue()] + [c[2]["message"] for c in api.calls if c[0] == "PUT"]:
            self.assertNotIn("spec.js", text)

    def test_forty_names_at_most_then_a_count(self):   # SM-11
        names = ["planted %02d" % i for i in range(43)]
        text = VD.report("cq7k2m", make(box(failed={"wp": names, "wc": [], "wc-api": []})))
        self.assertEqual(len(re.findall(r"(?m)^- `p-approach-a wp` `planted", text)), 40)
        self.assertIn("3 more names are not listed here.", text)
        self.assertNotIn("planted 40", text)

    def test_the_lists_are_named_by_class(self):
        base = baseline(wp=[("k", "known"), ("g", "known"), ("u", "unstable")], wc=[("b", "by-design")])
        text = VD.report("cq7k2m", make(box(failed={"wp": ["k", "u", "n"], "wc": ["b"], "wc-api": []}), base))
        for part in ("New:\n- `p-approach-a wp` `n` (blocks, not repeated: unread)", "Unstable:\n- `p-approach-a wp` `u`", "Known:\n- `p-approach-a wp` `k`",
                     "By design:\n- `p-approach-a wc` `b`", "Now passing:\n- `p-approach-a wp` `g`"):
            self.assertIn(part, text)

    def test_the_results_pr_can_never_hold_the_baseline(self):   # N5
        api = FakeApi()
        with self.assertRaisesRegex(ValueError, "PATH_NOT_ALLOWED"):
            R.open_pr(api, closed_out(make(box())), {"tests/ci/name_baseline.json": "{}"})
        self.assertEqual(api.calls, [])

    def test_a_red_verdict_with_no_rows_still_runs_the_pr_job(self):
        for verdict, want in ((make(box()), "work=no"), (make(box(states={"wp": "PARSE"})), "work=yes")):
            d = tempfile.mkdtemp()
            with open(os.path.join(d, "out.json"), "w") as f:
                json.dump(closed_out(verdict), f)
            with contextlib.redirect_stdout(io.StringIO()) as buf:
                M.flag(d)
            self.assertIn(want, buf.getvalue().split("\n"))


class Flag(unittest.TestCase):
    def said(self, out):
        d = tempfile.mkdtemp()
        if out is not None:
            with open(os.path.join(d, "out.json"), "w") as f:
                json.dump(out, f)
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            self.assertEqual(M.flag(d), 0)
        return [ln for ln in buf.getvalue().split("\n") if ln.startswith("verdict=")]

    def test_the_verdict_output_is_one_closed_word(self):   # M1
        good = closed_out(make(box()))
        no_round = {"status": "no_round", "tag": "?", "codes": [], "rows": [], "issues": [], "closed": False}
        cases = {"pass": good, "new_failures": closed_out(make(box(failed={"wp": ["n"], "wc": [], "wc-api": []}))),
                 "not_measured": closed_out(make(box(states={"wp": "PARSE"}))), "none": no_round,
                 "unreadable": dict(good, verdict=dict(good["verdict"], verdict="passed"))}
        for word, out in cases.items():
            with self.subTest(word):
                self.assertEqual(self.said(out), ["verdict=" + word])
        self.assertEqual(self.said(None), ["verdict=unreadable"])


class RealRound(unittest.TestCase):
    """The committed failing-test file of round cqjdbq (main c7ee6ba5) with the arm totals of docs/results.md. Every planned job ended done in that round."""
    TOTALS = {("p-approach-a", "wp"): 118, ("p-approach-a", "wc"): 229, ("p-approach-a", "wc-api"): 214, ("w-kind-a", "wp"): 118,
              ("w-kind-a", "wc"): 229, ("w-kind-a", "wc-api"): 214, ("w-b-dosql", "wp"): 118}

    def replay(self, repeats=None):
        with open(os.path.join(ROOT, *FR.FAILURES_DIR.split("/"), "cqjdbq.md"), "rb") as f:
            run = FR.parse_text(f.read())
        self.assertEqual(set(run["sections"]), set(self.TOTALS))
        boxes, planned = {}, {}
        for i, job in enumerate(("p-approach-a", "w-kind-a", "w-b-dosql"), 1):
            arms = [a for a in FR.ARMS if (job, a) in self.TOTALS]
            planned[job] = arms
            boxes.update(box(job=job, stem="cqjdbqw-b%02d" % i, failed={a: run["sections"][(job, a)]["names"] for a in arms}, site={"p-approach-a": "approach-a", "w-kind-a": "a", "w-b-dosql": "b-dosql"}[job]))
        for i, job in enumerate(("w-upgrade-kind-a", "w-upgrade-b-dosql"), 4):
            planned[job] = ["upgrade"]
            boxes.update(box(job=job, stem="cqjdbqw-b%02d" % i, failed={}))
        with open(os.path.join(ROOT, "docs", "results.md"), encoding="utf-8") as f:
            rows = [ln for ln in f if "cqjdbq" in ln and ln.startswith("|")]
        for total in set(self.TOTALS.values()):
            self.assertTrue(any("of %d" % total in ln for ln in rows), total)
        return VD.check(VD.make({"boxes": with_repeats(boxes, repeats), "mode": "round"}, planned, VD.own_baseline()[0], DIGEST, F.COMMIT))

    def test_the_round_is_red_by_two_new_names_and_by_unstable_names_with_no_repeat(self):
        v = self.replay()
        self.assertEqual((v["verdict"], v["jobs_not_done"], [e["why"] for e in v["arms"] if e["why"]]), ("new failures", [], []))
        new = [(e["tier"], e["arm"], n) for e in v["arms"] for n in e["new"]]
        self.assertEqual([(t, a) for t, a, _ in new], [("w-kind-a", "wc")] * 2, new)
        self.assertTrue(any("does not bulk edit when saving variation changes fails" in n for _, _, n in new))
        self.assertTrue(any("should let user sort the products in the shop" in n for _, _, n in new))
        unstable = [n for e in v["arms"] for n in e["unstable"]]
        self.assertTrue(unstable)
        self.assertEqual(sum(len(e["not_repeated"]) for e in v["arms"]), len(unstable) + 2)

    def test_it_stays_red_when_every_unstable_name_passes_a_repeat(self):
        first = self.replay()
        repeats = {(e["tier"], e["arm"]): {n: (5, 0) for n in e["unstable"]} for e in first["arms"]}
        v = self.replay(repeats)
        self.assertEqual((v["verdict"], sum(len(e["blocking"]) for e in v["arms"])), ("new failures", 2))


# Names of the real baseline of this checkout, as [file, suite titles..., test title].
NEW_WP = ("a.spec.js", "planted wp")
NEW_WC = ("a.spec.js", "planted wc browser")
UNSTABLE_WP = ("media-upload.test.js", "uploads a JPEG and shows the completed attachment")
KNOWN_WP = ("empty-trash.test.js", "Empty Trash", "Empty Trash")


def escaped(parts):
    return " > ".join(FR.encode_name(p) for p in parts)


def nested_report(tests):
    suites = []
    for parts in tests:
        file, title = parts[0], parts[-1]
        node = {"title": file, "file": file, "specs": [], "suites": []}
        suites.append(node)
        for t in parts[1:-1]:
            child = {"title": t, "file": file, "specs": [], "suites": []}
            node["suites"].append(child)
            node = child
        node["specs"].append({"title": title, "file": file, "tests": [{"status": "unexpected"}]})
    return json.dumps({"stats": {}, "suites": suites}).encode()


def repeat_file(arm, entries):
    """entries: [(parts, passed runs of 5) or (parts, runs, passed, reason)]."""
    names = []
    for e in entries:
        parts, runs, passed, reason = e if len(e) == 4 else (e[0], 5, e[1], "ok")
        names.append({"name": escaped(parts), "runs": runs, "passed": passed, "reason": reason})
    return json.dumps({"schema": 1, "arm": arm, "recording": "off", "evidence": "ran", "unreadable": 0, "names": names}).encode()


def wired_output(failed, repeats=None, recording=None):
    """A released, done box. failed: {arm: [parts]}. repeats: {arm: [entries] or raw bytes}. recording: the lines of the box, {arm: word}."""
    out = F.good_output()
    arms = dict(F.PASSING)
    for a, tests in failed.items():
        e, _u, s, f, d, w = arms[a]
        arms[a] = (e - len(tests), len(tests), s, f, d, w)
        out["files"]["report-%s.json" % a] = nested_report(tests)
    cond = F.conditions(arms)
    for a, word in (recording or {}).items():
        cond += ("\n  arm %s PF_TIER=Hyperdrive recording=%s" % (a, word)).encode()
    out["files"]["conditions.txt"] = cond
    for a, got in (repeats or {}).items():
        out["files"]["repeats-%s.json" % a] = got if isinstance(got, bytes) else repeat_file(a, got)
    return out


def read_members(members, released, held=()):
    d = tempfile.mkdtemp()
    with tarfile.open(os.path.join(d, "out.tgz"), "w:gz") as t:
        for name, data in members:
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            t.addfile(ti, io.BytesIO(data))
    return IO._read_members(d, "out.tgz", "STOP.txt", set(released), set(held))


class Wired(unittest.TestCase):
    """#4732: the repeat results reach the verdict through run_collect, the whole COLLECT pass."""

    def verdict(self, output, mode="canary"):
        out, st = collect(output, mode)
        self.assertTrue(out["closed"], out["codes"])
        R.validate_out(out)
        return out["verdict"], st

    def arm(self, v, name):
        return next(e for e in v["arms"] if e["arm"] == name)

    def expect(self, arm_name, parts, repeats, blocks, mark, files=None):
        v, _st = self.verdict(wired_output({arm_name: [parts]}, files if files is not None else ({arm_name: repeats} if repeats is not None else None)))
        e, name = self.arm(v, arm_name), escaped(parts)
        self.assertEqual(e["why"], "", e)
        self.assertEqual((v["verdict"], e["blocking"]), ("new failures", [name]) if blocks else ("pass", []))
        line = next(ln for ln in VD.report("cq7k2m", v).split("\n") if ln.startswith("- `p-approach-a %s` `%s`" % (arm_name, name)))
        self.assertEqual(line.partition("` (")[2], mark)

    def test_a_new_wordpress_name_blocks_when_five_of_five_repeats_pass(self):
        self.expect("wp", NEW_WP, [(NEW_WP, 5)], True, "blocks, 5 of 5 repeats passed)")

    def test_a_new_woocommerce_browser_name_with_five_of_five_passes_does_not_block_and_is_listed(self):
        self.expect("wc", NEW_WC, [(NEW_WC, 5)], False, "5 of 5 repeats passed)")

    def test_a_new_woocommerce_browser_name_blocks_when_one_repeat_of_five_fails(self):
        self.expect("wc", NEW_WC, [(NEW_WC, 4)], True, "blocks, 4 of 5 repeats passed, no first error)")

    def test_an_unstable_name_blocks_when_five_of_five_repeats_fail(self):
        self.expect("wp", UNSTABLE_WP, [(UNSTABLE_WP, 0)], True, "blocks, 0 of 5 repeats passed, no first error)")

    def test_an_unstable_name_does_not_block_when_four_of_five_repeats_fail(self):
        self.expect("wp", UNSTABLE_WP, [(UNSTABLE_WP, 1)], False, "1 of 5 repeats passed, no first error)")

    def test_refused_absent_late_and_partly_read_repeats_block(self):
        other = ("a.spec.js", "another name")
        for what, repeats, word in (("refused", b"{not json", "refused"), ("absent", None, "no-file"), ("cut by the time limit", [(NEW_WC, 3, 3, "short")], "short"),
                                    ("another name only", [(other, 5)], "no-entry"), ("four runs", [(NEW_WC, 4, 4, "ok")], "bad-count")):
            with self.subTest(what):
                self.expect("wc", NEW_WC, repeats, True, "blocks, not repeated: %s)" % word)
        with self.subTest("unstable, refused"):
            self.expect("wp", UNSTABLE_WP, b"[]", True, "blocks, not repeated: refused)")

    def test_a_name_with_no_entry_blocks_beside_a_name_that_passed(self):
        lost = ("a.spec.js", "lost")
        v, _st = self.verdict(wired_output({"wc": [NEW_WC, lost]}, {"wc": [(NEW_WC, 5)]}))
        self.assertEqual((v["verdict"], self.arm(v, "wc")["blocking"]), ("new failures", [escaped(lost)]))

    def test_a_known_name_never_blocks(self):
        for what, repeats in (("no repeat", None), ("five failed repeats", [(KNOWN_WP, 0)]), ("refused", b"x")):
            with self.subTest(what):
                v, _st = self.verdict(wired_output({"wp": [KNOWN_WP]}, {"wp": repeats} if repeats else None))
                e = self.arm(v, "wp")
                self.assertEqual((v["verdict"], e["known"], e["blocking"]), ("pass", [escaped(KNOWN_WP)], []))

    def test_passing_repeats_never_turn_an_unproven_arm_green(self):
        output = wired_output({"wc": [NEW_WC]}, {"wc": [(NEW_WC, 5)]})
        output["files"]["report-wc.json"] = b"{"
        v, _st = self.verdict(output)
        self.assertEqual((v["verdict"], self.arm(v, "wc")["why"], self.arm(v, "wc")["repeats"]), ("not measured", "PARSE", []))

    def test_the_counts_go_to_a_signed_object_before_teardown_and_the_state_keeps_integers_only(self):
        st, ops, _ = F.build(mode="canary")
        st.order = ops.td.calls
        ops.status[STEM], ops.outputs[STEM] = "done", wired_output({"wc": [NEW_WC]}, {"wc": [(NEW_WC, 5)]})
        CO.run_collect(st, ops, F.NOW)
        calls = ops.td.calls
        self.assertLess(calls.index(("put_repeats", STEM)), calls.index(("r2_purge", STEM)))
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["repeats"]["wc"], {"state": "READ", "names": 1, "counted": 1})
        self.assertNotIn("planted", st.cs_bytes.decode())

    def test_no_repeats_object_is_written_when_no_arm_has_a_row(self):
        _v, st = self.verdict(F.good_output())
        self.assertEqual(st.rep_log, [])
        self.assertEqual(st.cstate()["boxes"][STEM]["end"]["repeats"]["wc"], {"state": "NO_FILE", "names": 0, "counted": 0})

    def test_a_failed_repeats_write_costs_the_counts_and_not_the_box(self):
        for what, arm, parts, word, blocking in (("a new name", "wc", NEW_WC, "new failures", [escaped(NEW_WC)]), ("a known name", "wp", KNOWN_WP, "pass", [])):
            with self.subTest(what):
                st, ops, _ = F.build(mode="canary")
                st.rep_fail.add(STEM)
                ops.status[STEM], ops.outputs[STEM] = "done", wired_output({arm: [parts]}, {arm: [(parts, 5)]})
                out = CO.run_collect(st, ops, F.NOW)
                self.assertTrue(out["closed"], out["codes"])
                R.validate_out(out)
                self.assertIn("REPEATS_WRITE", out["codes"])
                self.assertNotIn("OPS_ERROR", out["codes"])
                end = st.cstate()["boxes"][STEM]["end"]
                self.assertEqual((end["end"], end["repeats"][arm]["counted"], st.rep_log), ("done", 1, []))
                v = out["verdict"]
                self.assertEqual((v["verdict"], v["jobs_not_done"], self.arm(v, arm)["blocking"]), (word, [], blocking))
                if blocking:
                    self.assertIn("(blocks, not repeated: unread)", VD.report("cq7k2m", v))

    def test_a_box_read_after_the_deadline_is_never_green_and_writes_no_object(self):
        st, ops, rec = F.build(mode="canary")
        ops.status[STEM], ops.outputs[STEM] = "done", wired_output({"wc": [NEW_WC]}, {"wc": [(NEW_WC, 5)]})
        out = CO.run_collect(st, ops, rec["deadline"])
        self.assertTrue(out["closed"], out["codes"])
        self.assertEqual((out["verdict"]["verdict"], st.rep_log, self.arm(out["verdict"], "wc")["repeats"]), ("not measured", [], []))

    def test_the_state_takes_no_name_and_no_free_word_from_the_repeats_and_the_recording(self):
        _v, st = self.verdict(wired_output({"wc": [NEW_WC]}, {"wc": [(NEW_WC, 5)]}))
        end = st.cstate()["boxes"][STEM]["end"]
        self.assertIsNone(CS._end_bad(end))
        for key, value, word in (("repeats", {"wc": {"state": "READ", "names": ["a"], "counted": 0}}, "END_REPEATS"), ("recording", {"wp": "maybe"}, "END_RECORDING"),
                                 ("recording", {"elsewhere": "on"}, "END_RECORDING")):
            with self.subTest(value=value):
                self.assertEqual(CS._end_bad(dict(end, **{key: value})), word)

    def test_a_repeats_object_that_cannot_be_read_at_close_blocks(self):
        rows = [{"name": n, "runs": 5, "passed": 5, "reason": "ok"} for n in (escaped(NEW_WC), "z")]   # signed and well formed, but not the counts of the state
        other = {a: {"state": "NO_FILE", "rows": []} for a in ("wp", "wc-api")} | {"wc": {"state": "READ", "rows": rows}}
        for what, change in (("absent", lambda st: st.reps.clear()), ("not the counted one", lambda st: st.reps.update({STEM: RR.seal(F.RUN, STEM, other, F.KEY)}))):
            with self.subTest(what):
                st, ops, _ = F.build(mode="canary")
                put = st.put_repeats

                def put_then_change(run_id, stem, v, put=put, st=st, change=change):
                    put(run_id, stem, v)
                    change(st)

                st.put_repeats = put_then_change
                ops.status[STEM], ops.outputs[STEM] = "done", wired_output({"wc": [NEW_WC]}, {"wc": [(NEW_WC, 5)]})
                out = CO.run_collect(st, ops, F.NOW)
                self.assertTrue(out["closed"], out["codes"])
                self.assertEqual((out["verdict"]["verdict"], self.arm(out["verdict"], "wc")["blocking"]), ("new failures", [escaped(NEW_WC)]))
                self.assertIn("(blocks, not repeated: unread)", VD.report("cq7k2m", out["verdict"]))

    def test_the_stored_object_is_refused_under_another_domain_stem_or_size(self):   # N11, through the store of the cloud job
        r2 = MT.FakeR2()
        store = IO.RoundStore(r2, F.KEY)
        rv = {"wc": {"state": "READ", "rows": [{"name": "a", "runs": 5, "passed": 5, "reason": "ok"}]}}
        store.put_repeats(F.RUN, STEM, rv)
        self.assertEqual(store.get_repeats(F.RUN, STEM), rv)
        key, other = RR.object_key(F.RUN, STEM), "cq7k2mp-b11"
        store.put_failures(F.RUN, STEM, {"wc": {"state": "READ", "names": ["a"], "unreadable": 0}})
        good = r2.o[key]
        for what, stem, body, code in (("the failures object", STEM, r2.o[CS.failures_key(F.RUN, STEM)], "REPEATS_MAC"), ("another stem", other, good, "REPEATS_BODY"),
                                       ("one byte over the cap", STEM, good + b" " * (RR.MAX_BYTES + 1 - len(good)), "REPEATS_SIZE")):
            with self.subTest(what):
                r2.o[RR.object_key(F.RUN, stem)] = body
                with self.assertRaises(IO.Refused) as got:
                    store.get_repeats(F.RUN, stem)
                self.assertEqual(got.exception.code, code)

    def test_a_put_that_the_bucket_does_not_take_is_refused(self):   # N11: written before teardown, so a lost write must be seen
        class Refuses(MT.FakeR2):
            def put(self, k, d):
                return 500

        store = IO.RoundStore(Refuses(), F.KEY)
        for put, sec, code in ((store.put_repeats, {"state": "NO_FILE", "rows": []}, "REPEATS_WRITE"), (store.put_failures, {"state": "READ", "names": [], "unreadable": 0}, "FAILURES_WRITE")):
            with self.subTest(code), self.assertRaises(IO.Refused) as got:
                put(F.RUN, STEM, {"wc": sec})
            self.assertEqual(got.exception.code, code)

    def test_a_repeats_file_that_the_scan_holds_reads_scan_hold(self):
        for what, held in (("not on the release list", {"release": []}), ("named as held", {"held": ["repeats-wc.json"]})):
            with self.subTest(what):
                files = read_members([("repeats-wc.json", repeat_file("wc", [(NEW_WC, 5)]))], held.get("release", ["results/repeats-wc.json"]), held.get("held", []))
                got = RR.box_verdict({"wc": {"state": "READ", "names": [escaped(NEW_WC)], "unreadable": 0}}, files)["wc"]
                self.assertEqual((got["state"], [r["reason"] for r in got["rows"]]), ("SCAN_HOLD", ["scan-hold"]))

    def test_the_file_of_the_box_writer_is_read_by_collect(self):   # repeats.py writes it, repeat_read.py reads it
        self.assertEqual((RP.REASONS, RP.RUNS, RP.SCHEMA), (RR.BOX_REASONS, RR.RUNS, RR.SCHEMA))
        for what, statuses, mark, blocks in (("5 of 5", ["passed"] * 5, "5 of 5 repeats passed)", False), ("4 of 5", ["passed"] * 4 + ["failed"], "blocks, 4 of 5 repeats passed, no first error)", True),
                                             ("cut", ["passed"] * 3, "blocks, not repeated: short)", True)):
            with self.subTest(what):
                d = tempfile.mkdtemp()
                report = json.loads(nested_report([NEW_WC]))
                report["config"] = {"metadata": {"pfRecording": "off"}}
                report["suites"][0]["specs"][0]["tests"] = [{"status": "expected" if s == "passed" else "unexpected", "results": [{"status": s}]} for s in statuses]
                for suffix, text in ((".started", ""), (".rc", "0"), (".json", json.dumps(report))):
                    with open(os.path.join(d, "name-1" + suffix), "w") as f:
                        f.write(text)
                doc = RP.count({"names": [{"name": escaped(NEW_WC), "reason": ""}], "unreadable": 0}, d, "wc", "ran")
                data = json.dumps(RP.mask(doc, {}, []), indent=1).encode()
                self.expect("wc", NEW_WC, None, blocks, mark, {"wc": data})

    def test_the_runbook_names_each_reason_word(self):
        with open(os.path.join(ROOT, "docs", "runbooks", "conformance.md"), encoding="utf-8") as f:
            text = f.read()
        part = text[text.index("### The verdict by test name"):text.index("## 13.")]
        self.assertEqual([w for w in RR.ROW_REASONS + ("unread",) if w != "ok" and "`%s`" % w not in part], [])
        self.assertNotIn("Until the repeat runs exist", part)

    def test_the_report_says_whether_each_arm_was_recorded(self):   # N18
        v, _st = self.verdict(wired_output({}, recording={"wp": "off", "wc": "on"}))
        self.assertEqual([(e["arm"], e["recording"]) for e in v["arms"]], [("wp", "off"), ("wc", "on"), ("wc-api", "unknown")])
        self.assertIn("Recording in the arm run, as the box stated it: `p-approach-a wp` off, `p-approach-a wc` on, `p-approach-a wc-api` unknown.", VD.report("cq7k2m", v))

    def test_the_tier_line_of_each_suite_site_kind_gives_its_recording_word(self):   # N18
        with open(os.path.join(ROOT, "tests", "conformance", "box-job.sh"), encoding="utf-8") as f:
            tiers = dict(re.findall(r'^  (b-dosql|a|approach-a|paid-dosql)\)\s+PF_TIER_VAL=("[^"]*"|\w+);', f.read(), re.M))
        self.assertEqual({k: w.strip('"') for k, w in tiers.items()}, {"b-dosql": "WfP", "a": "Hyperdrive", "approach-a": "Hyperdrive", "paid-dosql": "Paid DO"})
        for kind, word in tiers.items():
            line = "  arm wp PF_TIER=%s recording=off" % word.strip('"')
            with self.subTest(kind):
                self.assertEqual(C.recording_words(["wp"], line.encode()), {"wp": "off"})
        self.assertEqual(C.recording_words(["wp"], b"  arm wp PF_TIER=Paid recording=off"), {"wp": "unknown"})

    def test_a_recording_word_that_is_not_certain_is_unknown(self):
        for what, lines in (("a word outside the list", ["maybe"]), ("two words", ["on", "off"]), ("a good word and a bad line", ["on", "on extra"]),
                            ("two recording parts on one line", ["on recording=off"])):
            with self.subTest(what):
                output = wired_output({})
                for word in lines:
                    output["files"]["conditions.txt"] += ("\n  arm wp PF_TIER=Hyperdrive recording=%s" % word).encode()
                v, _st = self.verdict(output)
                self.assertEqual(self.arm(v, "wp")["recording"], "unknown")

    def test_a_verdict_that_clears_a_name_without_a_passing_count_is_refused(self):
        v, _st = self.verdict(wired_output({"wc": [NEW_WC]}, {"wc": [(NEW_WC, 5)]}))
        i = next(i for i, e in enumerate(v["arms"]) if e["arm"] == "wc")
        row = v["arms"][i]["repeats"][0]
        for what, rows in (("no row", []), ("no run passed", [dict(row, passed=0)]), ("a name of no list", [row, dict(row, name="z")])):
            with self.subTest(what), self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
                VD.check(dict(v, arms=v["arms"][:i] + [dict(v["arms"][i], repeats=rows)] + v["arms"][i + 1:]))

    def test_a_verdict_that_clears_a_name_the_rule_blocks_is_refused(self):
        for what, arm, parts, passed in (("a new wordpress name, 5 of 5", "wp", NEW_WP, 5), ("a new woocommerce name, 4 of 5", "wc", NEW_WC, 4),
                                         ("an unstable name, 0 of 5", "wp", UNSTABLE_WP, 0)):
            with self.subTest(what):
                v, _st = self.verdict(wired_output({arm: [parts]}, {arm: [(parts, passed)]}))
                self.assertEqual(v["verdict"], "new failures")
                cleared = dict(v, verdict="pass", arms=[dict(e, blocking=[], not_repeated=[]) for e in v["arms"]])
                with self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
                    VD.check(cleared)

    def test_a_verdict_cannot_hide_that_a_blocking_name_was_not_repeated(self):
        v, _st = self.verdict(wired_output({"wc": [NEW_WC]}))
        i = next(i for i, e in enumerate(v["arms"]) if e["arm"] == "wc")
        self.assertEqual(v["arms"][i]["not_repeated"], [escaped(NEW_WC)])
        with self.assertRaisesRegex(ValueError, r"\AOUT_VERDICT\Z"):
            VD.check(dict(v, arms=v["arms"][:i] + [dict(v["arms"][i], not_repeated=[])] + v["arms"][i + 1:]))

    def test_a_row_for_a_name_the_first_report_does_not_have_is_dropped(self):   # N9
        v = make(box(failed={"wp": ["x"], "wc": [], "wc-api": []}), repeats={(TIER, "wp"): {"ghost": (5, 0), "x": (5, 0)}})
        self.assertEqual([r["name"] for r in v["arms"][0]["repeats"]], ["x"])

    def test_the_repeats_member_is_read_only_when_released_and_named_once(self):
        read = read_members
        n, rel = "repeats-wc.json", ["results/repeats-wc.json"]
        self.assertEqual(read([(n, b"one")], rel), {n: b"one"})
        self.assertEqual(read([(n, b"one")], []), {n + ".held": b"1"})   # the bytes are not read: only the fact that the scan held them
        self.assertEqual(read([(n, b"one")], rel, [n]), {n + ".held": b"1"})
        self.assertEqual(read([(n, b"one"), (n, b"two")], rel), {n + ".bad": b"1"})
        self.assertEqual(len(read([(n, b" " * (RR.FILE_MAX + 9))], rel)[n]), RR.FILE_MAX + 1)


if __name__ == "__main__":
    unittest.main()
