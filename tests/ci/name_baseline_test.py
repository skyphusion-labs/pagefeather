#!/usr/bin/env python3
"""Tests of tests/ci/name_baseline.py (#4658, #3662): the pinned test-name baseline, its guard and the comparison."""
import contextlib
import copy
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import failure_rows as FR  # noqa: E402
import merge_base_sha as MB  # noqa: E402
import name_baseline as NB  # noqa: E402

PLANTED = "planted.spec.ts > a planted new failure"
KINDS = ("p-approach-a", "p-paid-dosql", "w-kind-a", "w-b-dosql")


def listed(b, suite, cls, kind):
    return sorted(e["name"] for e in b["suites"][suite] if e["class"] == cls and kind in e["kinds"])


def constant(b, suite, kind):
    return sorted(listed(b, suite, "known", kind) + listed(b, suite, "by-design", kind))


class Compare(unittest.TestCase):
    def test_the_same_arm_without_a_new_failure_passes(self):
        b = base()
        for suite, kind in (("wp", "w-b-dosql"), ("wc", "w-kind-a")):
            got = NB.compare(b, kind, suite, FR.READ, constant(b, suite, kind))
            self.assertTrue(got["passed"], got)
            self.assertEqual([got["new"], got["blocking"], got["now_passing"]], [[], [], []])
            self.assertEqual(got["known"], listed(b, suite, "known", kind))
            self.assertEqual(got["by_design"], listed(b, suite, "by-design", kind))

    def test_a_planted_new_failure_is_red(self):
        b = base()
        for suite in ("wp", "wc", "wc-api"):
            got = NB.compare(b, "w-kind-a", suite, FR.READ, constant(b, suite, "w-kind-a") + [PLANTED])
            self.assertFalse(got["passed"], suite)
            self.assertEqual(got["new"], [PLANTED])
            self.assertEqual(got["blocking"], [PLANTED])
            self.assertEqual(got["needs_repeats"], [PLANTED])

    def test_new_wp_and_wc_api_names_block_even_when_every_repeat_passes(self):
        for suite in ("wp", "wc-api"):
            got = NB.compare(base(), "w-kind-a", suite, FR.READ, [PLANTED], repeats={PLANTED: (5, 0)})
            self.assertEqual([got["blocking"], got["needs_repeats"], got["passed"]], [[PLANTED], [], False])

    def test_a_new_browser_name_blocks_on_one_failed_repeat_or_too_few_repeats(self):
        for repeats, blocks in (((5, 0), False), ((5, 1), True), ((4, 0), True), ((0, 0), True), (None, True), ((6, 0), False)):
            got = NB.compare(base(), "w-kind-a", "wc", FR.READ, [PLANTED], repeats=None if repeats is None else {PLANTED: repeats})
            self.assertEqual(got["passed"], not blocks, repeats)
            self.assertEqual(got["new"], [PLANTED], "a first failure is listed, also when each repeat passes")

    def test_an_unstable_name_blocks_when_all_repeats_fail_or_did_not_run(self):
        b = base()
        name = listed(b, "wp", "unstable", "w-b-dosql")[0]
        for repeats, blocks in (((5, 4), False), ((5, 5), True), ((4, 0), True), (None, True)):
            got = NB.compare(b, "w-b-dosql", "wp", FR.READ, [name], repeats=None if repeats is None else {name: repeats})
            self.assertEqual([got["unstable"], got["passed"]], [[name], not blocks], repeats)

    def test_an_unstable_name_is_new_on_a_kind_that_never_showed_it(self):
        b = base()
        e = next(e for e in b["suites"]["wc"] if e["class"] == "unstable" and "w-kind-a" not in e["kinds"])
        got = NB.compare(b, "w-kind-a", "wc", FR.READ, [e["name"]])
        self.assertEqual(got["new"], [e["name"]])

    def test_known_and_by_design_names_that_pass_are_reported_and_do_not_block(self):
        got = NB.compare(base(), "p-paid-dosql", "wp", FR.READ, [])
        self.assertTrue(got["passed"])
        self.assertEqual(got["now_passing"], constant(base(), "wp", "p-paid-dosql"))

    def test_no_report_is_not_measured_and_never_a_pass(self):
        for state in [s for s in FR.STATES if s != FR.READ] + [None]:
            got = NB.compare(base(), "w-kind-a", "wp", state, [])
            self.assertEqual([got["measured"], got["passed"], got["now_passing"]], [False, False, []], state)

    def test_an_unreadable_name_is_never_a_pass(self):
        got = NB.compare(base(), "w-kind-a", "wp", FR.READ, [], unreadable=1)
        self.assertEqual([got["measured"], got["passed"]], [True, False])

    def test_bad_input_is_refused(self):
        b = base()
        bad = (
            ("w-kind-b", "wp", [], {}),
            ("w-kind-a", "gb", [], {}),
            ("w-kind-a", "wp", ["a `b`"], {}),
            ("w-kind-a", "wp", [PLANTED, PLANTED], {}),
            ("w-kind-a", "wp", PLANTED, {}),
            ("w-kind-a", "wp", [PLANTED], {"repeats": {PLANTED: (5, 6)}}),
            ("w-kind-a", "wp", [PLANTED], {"repeats": {PLANTED: (5, -1)}}),
            ("w-kind-a", "wp", [PLANTED], {"repeats": {PLANTED: (True, False)}}),
            ("w-kind-a", "wp", [], {"unreadable": -1}),
        )
        for kind, suite, failed, kw in bad:
            with self.assertRaises(NB.BaselineError, msg=(kind, suite, failed, kw)):
                NB.compare(b, kind, suite, FR.READ, failed, **kw)


class Guard(unittest.TestCase):
    """Each case plants one defect in a copy of the fixed tree and expects its refusal code."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="name-baseline-")
        self.addCleanup(shutil.rmtree, self.tmp)
        fixed_tree(self.tmp)
        self.path = os.path.join(self.tmp, "tests", "ci", NB.BASELINE_NAME)
        with open(self.path, encoding="ascii") as f:
            self.data = json.load(f)

    def refused(self, edit):
        data = copy.deepcopy(self.data)
        edit(data)
        with open(self.path, "w", encoding="ascii") as f:
            json.dump(data, f)
        try:
            NB.check(self.tmp)
        except NB.BaselineError as e:
            return e.code
        return None

    def entry(self, d, cls, suite="wp"):
        return next(e for e in d["suites"][suite] if e["class"] == cls)

    def test_the_real_tree_passes(self):
        self.assertIsNone(self.refused(lambda d: None))
        NB.check(ROOT)

    def test_each_planted_defect_is_refused(self):
        cases = {
            "NO_ISSUE": lambda d: self.entry(d, "known").pop("issue"),
            "BAD_ISSUE": lambda d: self.entry(d, "unstable").update(issue=0),
            "NO_DOC": lambda d: self.entry(d, "by-design").pop("doc"),
            "DOC_LINE_MISSING": lambda d: self.entry(d, "by-design")["doc"].update(text="a line that no doc holds"),
            "BAD_DOC": lambda d: self.entry(d, "by-design")["doc"].update(file="/".join(("docs", "..", "..", "secret.md"))),
            "NOT_IN_SUITE": lambda d: self.entry(d, "known").update(name="renamed.test.js > gone"),
            "SUITE_MOVED": lambda d: d["suite_shas"].update(wordpress="0" * 40),
            "EVIDENCE": lambda d: self.entry(d, "unstable").update(failed=1),
            "KINDS": lambda d: self.entry(d, "unstable", "wc")["kinds"].append("p-paid-dosql"),
            "NOT_CONSTANT": lambda d: [self.entry(d, "unstable").pop(k) for k in ("failed", "arms")] and self.entry(d, "unstable").update({"class": "known"}),
            "DUPLICATE": lambda d: d["suites"]["wp"].append(dict(d["suites"]["wp"][0])),
            "PINNED_ROUND": lambda d: d["pinned_rounds"][0].update(main="0" * 40),
            "RULE": lambda d: d["rule"].update(repeats=1),
            "SCHEMA": lambda d: d.update(extra=1),
        }
        for code, edit in cases.items():
            self.assertEqual(self.refused(edit), code)

    def test_a_line_of_the_generated_readme_block_is_not_a_doc_line(self):
        # The conformance block counts by the baseline (#4731), so its lines cannot be the evidence of an entry.
        generated, by_hand = "A generated line about a plugin upload.", "A limit that a person wrote in the README."
        begin = "<!-- conformance:begin run=#1 -->\n"
        for block in (begin + generated + "\n<!-- conformance:end -->\n", begin + generated + "\n"):
            with open(os.path.join(self.tmp, "README.md"), "w", encoding="utf-8") as f:
                f.write(by_hand + "\n" + block)
            for text, code in ((generated, "DOC_LINE_MISSING"), (by_hand, None)):
                self.assertEqual(self.refused(lambda d: self.entry(d, "by-design").update(doc={"file": "README.md", "text": text})), code, block)

    def test_a_duplicate_json_key_is_refused(self):
        # json.loads keeps the last of two equal keys, so a second "suites" or "class" would change the verdict unseen.
        with open(self.path, encoding="ascii") as f:
            text = f.read()
        for old, new in (('{\n "rule"', '{\n "suites": {},\n "rule"'), ('"class": "known"', '"class": "by-design", "class": "known"')):
            self.assertIn(old, text)
            with open(self.path, "w", encoding="ascii") as f:
                f.write(text.replace(old, new, 1))
            with self.assertRaises(NB.BaselineError) as got:
                NB.load(self.path)
            self.assertEqual(got.exception.code, "DUPLICATE_KEY")

    def test_a_one_off_failure_cannot_be_listed_as_unstable(self):
        name = WC_ONE_ROUND
        def plant(d):
            d["suites"]["wc"].append({"name": name, "class": "unstable", "kinds": ["p-approach-a"], "failed": 1, "arms": self.entry(d, "unstable", "wc")["arms"], "issue": 3669})
        self.assertEqual(self.refused(plant), "ONE_ROUND")

    def test_a_pin_move_in_pins_env_is_red(self):
        pins = os.path.join(self.tmp, "tests", "conformance", "pins.env")
        with open(pins, encoding="utf-8") as f:
            text = f.read()
        with open(pins, "w", encoding="utf-8") as f:
            f.write(text.replace("WC_SHA=cccc", "WC_SHA=0000"))
        self.assertEqual(self.refused(lambda d: None), "SUITE_MOVED")

    def test_a_wordpress_move_alone_or_a_pin_that_is_gone_is_red(self):
        pins = os.path.join(self.tmp, "tests", "conformance", "pins.env")
        with open(pins, encoding="utf-8") as f:
            text = f.read()
        for key in ("WP_VERSION", "WP_DEVELOP_SHA", "WC_SHA"):
            for new in ("%s=9.9" % key, ""):
                with open(pins, "w", encoding="utf-8") as f:
                    f.write(re.sub("(?m)^%s=.*$" % key, new, text))
                self.assertEqual(self.refused(lambda d: None), "SUITE_MOVED", (key, new))


# The data of these tests is fixed here. A pin of a new round changes the committed baseline and must not change a verdict
# below. CommittedTree, Guard.test_the_real_tree_passes and the two ci.yml tests are the ones that read the committed tree.
FIXED_PINS = {"WP_VERSION": "1.0", "WP_DEVELOP_SHA": "a" * 40, "WC_SHA": "c" * 40}
FIXED_MAIN = "d" * 40
FIXED_ROUNDS = ("cqaaaa", "cqbbbb")
DOC = {"file": "/".join(("docs", "fixed-limit.md")),   # a path of the fixed tree, not of this one
       "text": "The fixed feature is off on every Pagefeather site."}
WP_KNOWN = "wp.spec.ts > Posts > fails everywhere"
WP_BY_DESIGN = "wp.spec.ts > Uploads > is turned off"
WP_UNSTABLE = "wp.spec.ts > Posts > fails sometimes"
WC_KNOWN = "cart.spec.ts > Cart > fails everywhere"
WC_UNSTABLE = "cart.spec.ts > Cart > applies a coupon"
WC_ONE_ROUND = "shop.spec.ts > Shop > fails in one round"
API_KNOWN = "orders.test.js > Orders > fails everywhere"
README = "# T\n\n<!-- conformance:begin run=#9 -->\nold\n<!-- conformance:end -->\n"   # what readme_conformance.py writes into
RESULTS = "| #9 stock wp | stock | 2026-01-02 | - | x | **5 of 5 expected, 0 unexpected** |\n"

_ALL = list(KINDS)
_FULL = ["p-approach-a", "w-kind-a"]
FIXED = {
    "rule": {"repeats": NB.REPEATS, "text": ["The rule text of the fixed data."]},
    "pinned_rounds": [{"tag": tag, "main": FIXED_MAIN} for tag in FIXED_ROUNDS],
    "wordpress_version": FIXED_PINS["WP_VERSION"],
    "suite_shas": {"wordpress": FIXED_PINS["WP_DEVELOP_SHA"], "woocommerce": FIXED_PINS["WC_SHA"]},
    "suites": {
        "wp": [
            {"name": WP_KNOWN, "class": "known", "kinds": _ALL, "issue": 1},
            {"name": WP_BY_DESIGN, "class": "by-design", "kinds": _ALL, "issue": 2, "doc": DOC},
            {"name": WP_UNSTABLE, "class": "unstable", "kinds": ["w-b-dosql"], "failed": 2, "arms": 8, "issue": 3},
        ],
        "wc": [
            {"name": WC_KNOWN, "class": "known", "kinds": _FULL, "issue": 4},
            {"name": WC_UNSTABLE, "class": "unstable", "kinds": ["p-approach-a"], "failed": 2, "arms": 4, "issue": 5},
        ],
        "wc-api": [{"name": API_KNOWN, "class": "known", "kinds": _FULL, "issue": 6}],
    },
}


def base():
    return copy.deepcopy(FIXED)


def sections(*kinds, state=FR.READ):
    return {(k, a): {"state": state, "names": [], "unreadable": 0, "recording": "unknown"} for k in kinds for a in (FR.ARMS if k.endswith(("approach-a", "kind-a")) else ("wp",))}


def put(root, rel, data):
    path = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def fixed_tree(root):
    """The files that check() reads, made from FIXED: the pins, the doc line, the run files of the pinned rounds and the baseline."""
    put(root, "tests/conformance/pins.env", "".join("%s=%s\n" % kv for kv in FIXED_PINS.items()).encode("ascii"))
    put(root, DOC["file"], (DOC["text"] + "\n").encode("ascii"))
    for i, tag in enumerate(FIXED_ROUNDS):
        secs = sections(*KINDS)
        for (kind, suite), sec in secs.items():
            sec["names"] = sorted(e["name"] for e in FIXED["suites"][suite] if kind in e["kinds"])
        if i == 0:
            secs[("p-approach-a", "wc")]["names"] = sorted(secs[("p-approach-a", "wc")]["names"] + [WC_ONE_ROUND])
        run = {"tag": tag, "date": "2026-01-0%d" % (i + 1), "sha": FIXED_MAIN, "mode": "round", "sections": secs}
        put(root, "%s/%s.md" % (FR.FAILURES_DIR, tag), FR.render_file(run))
    put(root, "tests/ci/" + NB.BASELINE_NAME, NB.render(FIXED))


class FullRound(unittest.TestCase):
    """Which run file is a full round (#4810). The data of the file decides, never a hand list and never its mode."""

    def test_a_full_round_holds_every_suite_arm_of_both_mysql_kinds_and_one_report(self):
        both = sections("p-approach-a", "w-kind-a")
        self.assertTrue(NB.is_full({"mode": "canary", "sections": both}))
        self.assertTrue(NB.is_full({"mode": "round", "sections": sections(*KINDS)}))
        one_read = sections("p-approach-a", "w-kind-a", state="NO_REPORT")
        one_read[("w-kind-a", "wp")] = both[("w-kind-a", "wp")]
        self.assertTrue(NB.is_full({"mode": "round", "sections": one_read}))
        self.assertFalse(NB.is_full({"mode": "round", "sections": sections("p-approach-a", "w-kind-a", state="NO_REPORT")}))
        for gone in both:
            self.assertFalse(NB.is_full({"mode": "round", "sections": {k: v for k, v in both.items() if k != gone}}), gone)

    def test_the_two_kinds_are_the_kinds_that_run_all_suites_and_no_nightly_round_is_full(self):
        sys.path.insert(0, os.path.join(ROOT, "tests", "conformance", "round"))
        import kinds as K
        import nightly as N
        self.assertEqual(sorted(NB.FULL_KINDS), sorted(k.name for k in K.FIXED if set(FR.ARMS) <= set(k.arms.split())))
        self.assertFalse(NB.is_full({"mode": "canary", "sections": sections(*N.KINDS)}))


class Rounds(unittest.TestCase):
    """The pinned rounds are every full round at the pinned suite commits (#4810)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="name-rounds-")
        self.addCleanup(shutil.rmtree, self.tmp)
        self.data = base()
        fixed_tree(self.tmp)
        self.old = {}   # {round main sha: pins that differ}
        patcher = mock.patch.object(NB, "_pins_at", lambda root, sha: dict(NB._pins(self.tmp), **self.old.get(sha, {})))
        patcher.start()
        self.addCleanup(patcher.stop)

    def got(self, data=None, base_sha=""):
        try:
            return NB.check_rounds(self.tmp, data or self.data, base_sha)
        except NB.BaselineError as e:
            return e.code

    def without(self, tag):
        return dict(self.data, pinned_rounds=[r for r in self.data["pinned_rounds"] if r["tag"] != tag])

    def add(self, tag, kinds=("p-approach-a", "w-kind-a"), sha=None):
        sha = sha or self.data["pinned_rounds"][0]["main"]
        run = {"tag": tag, "date": "2026-12-27", "sha": sha, "mode": "round", "sections": sections(*kinds)}
        with open(os.path.join(self.tmp, *FR.FAILURES_DIR.split("/"), tag + ".md"), "wb") as f:
            f.write(FR.render_file(run))

    def test_each_pinned_round_that_is_removed_is_red(self):
        self.assertEqual(self.got(), [])
        for r in self.data["pinned_rounds"]:
            self.assertEqual(self.got(self.without(r["tag"])), "ROUND_MISSING", r["tag"])

    def test_a_new_full_round_is_red_without_a_base(self):
        self.add("cqzzzz")
        self.assertEqual(self.got(), "ROUND_MISSING")

    def test_a_round_that_is_not_full_needs_no_pin_and_cannot_be_pinned(self):
        self.add("cqzzzz", kinds=("p-approach-a", "w-b-dosql"))
        self.assertEqual(self.got(), [])
        data = dict(self.data, pinned_rounds=self.data["pinned_rounds"] + [{"tag": "cqzzzz", "main": self.data["pinned_rounds"][0]["main"]}])
        self.assertEqual(self.got(data), "ROUND_NOT_FULL")

    def test_a_round_at_an_older_suite_commit_or_wordpress_does_not_count(self):
        self.assertEqual(NB.SUITE_PINS, ("WP_VERSION", "WP_DEVELOP_SHA", "WC_SHA"))
        for key in ("WP_VERSION", "WP_DEVELOP_SHA", "WC_SHA"):   # by name: a loop over SUITE_PINS would follow a shorter list
            self.old = {"b" * 40: {key: "0"}}
            self.add("cqzzzz", sha="b" * 40)
            self.assertEqual(self.got(), [], key)
            data = dict(self.data, pinned_rounds=self.data["pinned_rounds"] + [{"tag": "cqzzzz", "main": "b" * 40}])
            self.assertEqual(self.got(data), "ROUND_NOT_FULL", key)

    def test_after_a_pin_move_with_no_new_round_the_old_list_stays_and_is_still_judged(self):
        self.old = {r["main"]: {"WC_SHA": "0"} for r in self.data["pinned_rounds"]}
        said = []
        self.assertEqual(NB.check_rounds(self.tmp, self.data, "", said.append), [])
        self.assertIn("no committed full round has the pins of the tree", " ".join(said))
        for r in self.data["pinned_rounds"]:
            self.assertEqual(self.got(self.without(r["tag"])), "ROUND_MISSING", r["tag"])
        for hand in ("cqzzzz", "nosuch"):
            data = dict(self.data, pinned_rounds=[{"tag": hand, "main": "b" * 40}])
            self.assertEqual(self.got(data), "ROUND_NOT_FULL", hand)

    def test_after_a_pin_move_the_list_is_the_pins_of_the_newest_full_round(self):
        # A hand cannot keep a still older set of rounds while the tree waits for its first full round.
        self.old = {r["main"]: {"WC_SHA": "1"} for r in self.data["pinned_rounds"]}
        self.old["b" * 40] = {"WC_SHA": "0"}
        self.add("cqzzzz", sha="b" * 40)   # dated after every pinned round
        self.assertEqual(self.got(), "ROUND_MISSING")   # the old list is only behind: the new round is the one to name
        self.assertEqual(self.got(dict(self.data, pinned_rounds=[{"tag": "cqzzzz", "main": "b" * 40}])), [])

    def test_the_check_says_how_it_judged_the_list(self):
        said = []
        NB.check_rounds(self.tmp, self.data, "", said.append)
        self.assertEqual(said, ["rounds: %d pinned, every full round at the pins of the tree" % len(self.data["pinned_rounds"])])

    def test_a_run_file_with_the_tag_of_another_round_is_red(self):
        run = {"tag": "cqyyyy", "date": "2026-12-27", "sha": "b" * 40, "mode": "round", "sections": sections("p-approach-a", "w-b-dosql")}
        with open(os.path.join(self.tmp, *FR.FAILURES_DIR.split("/"), "cqzzzz.md"), "wb") as f:
            f.write(FR.render_file(run))
        self.assertEqual(self.got(), "ROUND_FILE")

    def test_a_run_file_that_does_not_parse_is_red(self):
        with open(os.path.join(self.tmp, *FR.FAILURES_DIR.split("/"), "cqzzzz.md"), "w") as f:
            f.write("not a run file\n")
        self.assertEqual(self.got(), "ROUND_FILE")


class Owed(unittest.TestCase):
    """The PR that brings a run file cannot pin it (check_alone), so that one diff passes and names the round. A real throwaway git repo."""

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d)
        self.git("init", "-q")
        self.write("tests/conformance/pins.env", "".join("%s=1\n" % k for k in NB.SUITE_PINS))
        self.main = self.commit()   # the commit a round ran
        self.first = {"tag": "cqaaaa", "main": self.main}
        self.round("cqaaaa")
        self.base = self.commit()
        self.data = {"pinned_rounds": [self.first]}

    def round(self, tag, sha=None, date="2026-12-27"):
        run = {"tag": tag, "date": date, "sha": sha or self.main, "mode": "round", "sections": sections("p-approach-a", "w-kind-a")}
        self.write("%s/%s.md" % (FR.FAILURES_DIR, tag), FR.render_file(run).decode("ascii"))

    def got(self, base_sha):
        try:
            return NB.check_rounds(self.d, self.data, base_sha)
        except NB.BaselineError as e:
            return e.code

    def commit_of_head(self):
        return self.git("rev-parse", "HEAD")

    def owe(self):
        """cqbbbb is merged and not pinned. Returns that commit."""
        self.round("cqbbbb")
        return self.commit()

    def test_a_round_that_this_diff_adds_is_owed_and_an_unrelated_diff_stays_green(self):
        head = self.owe()
        self.assertEqual(self.got(self.base), ["cqbbbb"])
        self.write("product.txt", "two")
        self.commit()
        self.assertEqual(self.got(head), ["cqbbbb"])

    def test_without_a_base_as_in_the_scheduled_run_a_missing_round_is_red(self):
        self.owe()
        self.assertEqual(self.got(""), "ROUND_MISSING")

    def test_a_diff_that_touches_the_baseline_or_the_pins_is_red(self):
        for path, text in (("tests/ci/name_baseline.json", "{}"), ("tests/conformance/pins.env", "".join("%s=1\n" % k for k in NB.SUITE_PINS) + "# c\n")):
            with self.subTest(path=path):
                head = self.owe()
                self.write(path, text)
                self.commit()
                self.assertEqual(self.got(head), "ROUND_MISSING")
                self.git("reset", "-q", "--hard", self.base)

    def test_a_diff_that_edits_or_removes_a_run_file_is_red(self):
        """Each way to change a committed run file, alone and together with the run file of a new round."""
        old = os.path.join(self.d, FR.FAILURES_DIR, "cqaaaa.md")

        def mode():
            os.chmod(old, 0o755)

        def link():   # the same text behind a symlink: the type of the file changes
            shutil.copy(old, os.path.join(self.d, "docs", "results", "copy.md"))
            os.remove(old)
            os.symlink("../copy.md", old)

        def move():
            os.rename(old, os.path.join(self.d, "docs", "results", "moved.md"))
            self.data = {"pinned_rounds": []}

        def remove():
            os.remove(old)
            self.data = {"pinned_rounds": []}

        def rename():   # inside the folder, to a name that is no run file
            os.rename(old, os.path.join(self.d, FR.FAILURES_DIR, "old.md"))
            self.data = {"pinned_rounds": []}

        changes = {"edit": lambda: self.round("cqaaaa", date="2026-12-26"), "mode": mode, "link": link, "move": move, "remove": remove, "rename": rename}
        for name, change in changes.items():
            for adds in (False, True):
                with self.subTest(change=name, adds=adds):
                    self.data = {"pinned_rounds": [self.first]}
                    head = self.owe()
                    change()
                    if adds:
                        self.round("cqcccc")
                    self.commit()
                    self.assertEqual(self.got(head), "ROUND_CHANGED")
                    self.git("reset", "-q", "--hard", self.base)

    def test_a_diff_that_changes_a_run_file_is_red_also_when_nothing_is_owed(self):
        """A pinned run file is the whole evidence of its names, so no diff with a base may touch it."""
        old = os.path.join(self.d, FR.FAILURES_DIR, "cqaaaa.md")
        for name, change in (("edit", lambda: self.round("cqaaaa", date="2026-12-26")), ("remove", lambda: os.remove(old))):
            with self.subTest(change=name):
                self.data = {"pinned_rounds": [self.first]}
                self.assertEqual(self.got(self.base), [])
                change()
                self.commit()
                if name == "remove":   # the list drops the round with its file, so no round is owed or wrong
                    self.data = {"pinned_rounds": []}
                self.assertEqual(self.got(self.base), "ROUND_CHANGED")
                self.git("reset", "-q", "--hard", self.base)

    def test_a_diff_that_only_adds_result_files_is_owed_while_a_round_is_owed(self):
        head = self.owe()
        self.write("docs/results.md", "a row\n")
        self.write("README.md", "a block\n")
        self.commit()
        for kinds, owed in ((("p-approach-a",), ["cqbbbb"]), (("p-approach-a", "w-kind-a"), ["cqbbbb", "cqcccc"])):   # a nightly round, a full round
            with self.subTest(owed=owed):
                before = self.commit_of_head()
                run = {"tag": "cqcccc", "date": "2026-12-27", "sha": self.main, "mode": "round", "sections": sections(*kinds)}
                self.write("%s/cqcccc.md" % FR.FAILURES_DIR, FR.render_file(run).decode("ascii"))
                self.write("docs/results/latency/%s.md" % run["tag"], "latency\n")
                self.write("docs/results.md", "a row\nanother row\n")
                self.write("README.md", "a new block\n")
                self.commit()
                said = []
                self.assertEqual(NB.check_rounds(self.d, self.data, before, said.append), owed)
                self.assertEqual(said, ["rounds: 1 pinned, %d owed: the list is not every full round at the pins of the tree" % len(owed)])
                self.assertEqual(self.got(""), "ROUND_MISSING")
                self.git("reset", "-q", "--hard", head)

    def test_an_added_run_file_with_a_change_of_the_baseline_or_the_pins_is_red(self):
        for path, text in (("tests/ci/name_baseline.json", "{}"), ("tests/conformance/pins.env", "".join("%s=1\n" % k for k in NB.SUITE_PINS) + "# c\n")):
            with self.subTest(path=path):
                head = self.owe()
                self.round("cqcccc")
                self.write(path, text)
                self.commit()
                self.assertEqual(self.got(head), "ROUND_MISSING")
                self.git("reset", "-q", "--hard", self.base)

    def test_the_results_diff_that_also_touches_the_baseline_and_does_not_pin_is_red(self):
        self.round("cqbbbb")
        self.write("tests/ci/name_baseline.json", "{}")
        self.commit()
        self.assertEqual(self.got(self.base), "ROUND_MISSING")

    def test_the_rounds_line_is_exact_when_a_round_is_owed(self):
        head = self.owe()
        self.write("product.txt", "two")
        self.commit()
        said = []
        NB.check_rounds(self.d, self.data, head, said.append)
        self.assertEqual(said, ["rounds: 1 pinned, 1 owed: the list is not every full round at the pins of the tree"])

    def test_after_a_pin_move_an_unrelated_diff_is_owed_and_a_wrong_list_stays_red(self):
        self.write("tests/conformance/pins.env", "".join("%s=2\n" % k for k in NB.SUITE_PINS))
        moved = self.commit()
        self.round("cqbbbb", moved)
        head = self.commit()
        self.write("product.txt", "two")
        self.commit()
        said = []
        self.assertEqual(NB.check_rounds(self.d, self.data, head, said.append), ["cqbbbb"])
        self.assertEqual(said, ["rounds: 1 pinned, 1 owed: the list is not every full round at the pins of the tree"])
        self.data = {"pinned_rounds": [{"tag": "cqzzzz", "main": self.main}]}
        self.assertEqual(self.got(head), "ROUND_NOT_FULL")

    def test_a_round_that_is_on_the_base_is_owed_in_an_add_and_red_without_a_base(self):
        self.data = {"pinned_rounds": []}
        self.round("cqbbbb")
        self.commit()
        self.assertEqual(self.got(self.base), ["cqaaaa", "cqbbbb"])
        self.assertEqual(self.got(""), "ROUND_MISSING")

    def test_the_pins_of_a_round_come_from_its_commit(self):
        self.write("tests/conformance/pins.env", "".join("%s=2\n" % k for k in NB.SUITE_PINS))
        moved = self.commit()
        self.assertEqual(self.got(""), [])   # no round at the new pins yet
        self.round("cqbbbb", moved)
        self.commit()
        self.assertEqual(self.got(""), "ROUND_MISSING")
        self.data = {"pinned_rounds": [{"tag": "cqbbbb", "main": moved}]}
        self.assertEqual(self.got(""), [])

    def test_the_first_round_after_a_pin_move_is_owed_in_its_own_diff(self):
        self.write("tests/conformance/pins.env", "".join("%s=2\n" % k for k in NB.SUITE_PINS))
        moved = self.commit()
        self.round("cqbbbb", moved)
        self.commit()
        self.assertEqual(self.got(moved), ["cqbbbb"])

    def move_on_a_side_branch(self):
        """A pin move that is not merged, with a round that ran it. Returns (the pins text, the commit); the tree is back at the base."""
        pins = "".join("%s=2\n" % k for k in NB.SUITE_PINS)
        self.write("tests/conformance/pins.env", pins)
        moved = self.commit()
        self.git("reset", "-q", "--hard", self.base)
        return pins, moved

    def said_of(self, base_sha):
        said = []
        NB.check_rounds(self.d, self.data, base_sha, said.append)
        return said

    def merged_before_its_pin_move(self):
        """cqbbbb ran a pin move and is on main before it. Returns (the pins text, the commit of the round, the head of main)."""
        pins, moved = self.move_on_a_side_branch()
        self.round("cqbbbb", moved)
        return pins, moved, self.commit()

    def test_a_round_that_is_merged_before_its_pin_move_is_owed_in_the_pin_move_and_red_on_main_until_the_pin(self):
        pins, moved, head = self.merged_before_its_pin_move()
        self.write("tests/conformance/pins.env", pins)
        self.write("tests/ci/name_baseline.json", "{}")   # the pin move edits suite_shas
        self.commit()
        said = []
        self.assertEqual(NB.check_rounds(self.d, self.data, head, said.append), ["cqbbbb"])
        self.assertEqual(said, ["rounds: 1 pinned, 1 owed: the list is not every full round at the pins of the tree"])
        self.assertEqual(self.got(""), "ROUND_MISSING")
        head = self.commit_of_head()
        self.data = {"pinned_rounds": [{"tag": "cqbbbb", "main": moved}]}
        self.write("tests/ci/name_baseline.json", "[]")
        self.commit()
        self.assertEqual((self.got(head), self.got("")), ([], []))   # the pin PR

    def test_the_revert_of_a_pin_move_owes_the_older_round_and_is_red_on_main_until_the_pin(self):
        pins = "".join("%s=2\n" % k for k in NB.SUITE_PINS)
        self.write("tests/conformance/pins.env", pins)
        moved = self.commit()
        self.round("cqbbbb", moved)
        self.data = {"pinned_rounds": [{"tag": "cqbbbb", "main": moved}]}   # the new round is pinned
        head = self.commit()
        self.assertEqual(self.got(""), [])
        self.write("tests/conformance/pins.env", "".join("%s=1\n" % k for k in NB.SUITE_PINS))
        self.write("tests/ci/name_baseline.json", "{}")
        self.commit()
        self.assertEqual(self.got(head), ["cqaaaa"])
        self.assertEqual(self.got(""), "ROUND_MISSING")
        head = self.commit_of_head()
        self.data = {"pinned_rounds": [self.first]}
        self.write("tests/ci/name_baseline.json", "[]")
        self.commit()
        self.assertEqual((self.got(head), self.got("")), ([], []))

    def test_a_round_that_the_base_pins_already_counted_is_red_in_a_pin_move(self):
        head = self.owe()   # cqbbbb ran the pins of the base and is not pinned
        self.write("tests/conformance/pins.env", "".join("%s=2\n" % k for k in NB.SUITE_PINS))
        self.commit()
        with self.assertRaises(NB.BaselineError) as got:
            NB.check_rounds(self.d, self.data, head)
        self.assertEqual((got.exception.code, got.exception.where), ("ROUND_MISSING", "cqbbbb"))

    def test_after_the_pin_move_is_merged_a_change_of_the_baseline_that_does_not_pin_is_red(self):
        pins, _, _ = self.merged_before_its_pin_move()
        self.write("tests/conformance/pins.env", pins)
        head = self.commit()
        self.write("tests/ci/name_baseline.json", "{}")
        self.commit()
        self.assertEqual(self.got(head), "ROUND_MISSING")

    def test_a_pin_move_that_changes_or_removes_a_run_file_is_red(self):
        old = os.path.join(self.d, FR.FAILURES_DIR, "cqaaaa.md")
        for name, change in (("edit", lambda: self.round("cqaaaa", date="2026-12-26")), ("remove", lambda: os.remove(old))):
            with self.subTest(change=name):
                pins, _, head = self.merged_before_its_pin_move()
                self.write("tests/conformance/pins.env", pins)
                change()
                self.commit()
                self.assertEqual(self.got(head), "ROUND_CHANGED")
                self.git("reset", "-q", "--hard", self.base)

    def test_a_pin_move_still_does_not_bring_its_own_entries(self):
        pins, _, _ = self.merged_before_its_pin_move()
        data = base()
        self.write("tests/ci/name_baseline.json", NB.render(data).decode("ascii"))
        head = self.commit()
        data["suites"]["wc"][0]["issue"] += 1
        self.write("tests/conformance/pins.env", pins)
        self.write("tests/ci/name_baseline.json", NB.render(data).decode("ascii"))
        self.commit()
        with self.assertRaises(NB.BaselineError) as got:
            NB.check_alone(self.d, head)
        self.assertEqual(got.exception.code, "NOT_ALONE")

    def test_a_base_with_no_readable_pins_excuses_no_round(self):
        pins, moved = self.move_on_a_side_branch()
        os.remove(os.path.join(self.d, "tests", "conformance", "pins.env"))
        self.round("cqbbbb", moved)
        head = self.commit()
        self.write("tests/conformance/pins.env", pins)
        self.commit()
        self.assertEqual(self.got(head), "ROUND_MISSING")

    def test_the_runbook_order_after_a_pin_move_is_green_at_each_step(self):
        pins, moved = self.move_on_a_side_branch()
        self.write("tests/conformance/pins.env", pins)
        self.commit()
        self.assertEqual(self.got(self.base), [])   # 1. the pin move
        head = self.commit_of_head()
        self.round("cqbbbb", moved)
        self.commit()
        self.assertEqual(self.got(head), ["cqbbbb"])   # 2. the results
        head = self.commit_of_head()
        self.data = {"pinned_rounds": [{"tag": "cqbbbb", "main": moved}]}
        self.write("tests/ci/name_baseline.json", "{}")
        self.commit()
        self.assertEqual(self.got(head), [])   # 3. the pin

    def test_an_added_full_round_at_other_pins_than_the_tree_warns_to_merge_the_pin_move_first(self):
        _, moved = self.move_on_a_side_branch()
        self.round("cqcccc")   # the pins of the tree: no warning
        self.commit()
        self.assertEqual([line for line in self.said_of(self.base) if line.startswith("::warning::")], [])
        self.round("cqbbbb", moved)
        self.commit()
        warned = [line for line in self.said_of(self.base) if line.startswith("::warning::")]
        self.assertEqual(len(warned), 1, warned)
        self.assertIn("cqbbbb ran suite pins that are not the pins of this tree", warned[0])
        self.assertNotIn("cqcccc", warned[0])
        self.assertIn("merge the pin move first", warned[0])

    def test_a_base_or_a_round_commit_that_cannot_be_read_is_red(self):
        self.round("cqbbbb")
        self.commit()
        for sha in ("0" * 40, "main", "-x"):
            self.assertEqual(self.got(sha), "BASE", sha)
        self.round("cqcccc", "c" * 40)
        self.commit()
        self.assertEqual(self.got(""), "ROUND_PINS")

    def test_the_ci_step_gives_the_base_to_the_check(self):
        with open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8") as f:
            self.assertIn('python3 -I tests/ci/name_baseline.py --check . "$BASE_SHA"\n', f.read())


class Command(unittest.TestCase):
    """`--check` as CI runs it, on the fixed tree in a throwaway git repo. The round commits are not in that repo, so their pins are given."""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="name-command-")
        self.addCleanup(shutil.rmtree, self.d)
        self.data = base()
        fixed_tree(self.d)
        self.git("init", "-q")
        self.base = self.commit()
        patcher = mock.patch.object(NB, "_pins_at", lambda root, sha: NB._pins(self.d))
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_check(self, *base_sha):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = NB.main(["x", "--check", self.d] + list(base_sha))
        return code, out.getvalue(), err.getvalue()

    def test_a_full_round_that_is_not_pinned_is_refused_and_is_owed_only_in_its_own_diff(self):
        self.assertEqual(self.run_check()[0], 0)
        run = {"tag": "cqzzzz", "date": "2026-12-27", "sha": self.data["pinned_rounds"][0]["main"], "mode": "round", "sections": sections("p-approach-a", "w-kind-a")}
        self.write("%s/cqzzzz.md" % FR.FAILURES_DIR, FR.render_file(run).decode("ascii"))
        head = self.commit()
        for args in ((), ("",)):
            code, _, err = self.run_check(*args)
            self.assertEqual(code, 2, args)
            self.assertIn("ROUND_MISSING cqzzzz", err)
        for sha in (self.base, head):
            code, out, _ = self.run_check(sha)
            self.assertEqual(code, 0)
            self.assertIn("name_baseline: owed: cqzzzz", out)
            self.assertIn("name_baseline: rounds: ", out)

    def test_each_owed_round_is_named_in_the_owed_line(self):
        for tag in ("cqyyyy", "cqzzzz"):
            run = {"tag": tag, "date": "2026-12-27", "sha": self.data["pinned_rounds"][0]["main"], "mode": "round", "sections": sections("p-approach-a", "w-kind-a")}
            self.write("%s/%s.md" % (FR.FAILURES_DIR, tag), FR.render_file(run).decode("ascii"))
        head = self.commit()
        code, out, _ = self.run_check(head)
        self.assertEqual(code, 0)
        self.assertIn("name_baseline: owed: cqyyyy cqzzzz.", out)

    def test_the_early_round_warning_is_a_workflow_command_at_the_start_of_its_line(self):
        other = "b" * 40
        run = {"tag": "cqzzzz", "date": "2026-12-27", "sha": other, "mode": "round", "sections": sections("p-approach-a", "w-kind-a")}
        self.write("%s/cqzzzz.md" % FR.FAILURES_DIR, FR.render_file(run).decode("ascii"))
        self.commit()
        with mock.patch.object(NB, "_pins_at", lambda root, sha: dict(NB._pins(self.d), **({"WC_SHA": "0"} if sha == other else {}))):
            code, out, err = self.run_check(self.base)
        self.assertEqual(code, 0, err)
        self.assertIn("\n::warning::cqzzzz ran suite pins", "\n" + out)

    def test_the_scheduled_run_of_ci_gives_no_base(self):
        with open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("\n  schedule:\n", text)
        self.assertIn("          PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}\n"
                      "          MG_BASE_SHA: ${{ github.event.merge_group.base_sha }}\n"
                      "        run: |\n"
                      "          python3 -I tests/ci/name_baseline_test.py\n"
                      "          BASE_SHA=\"$(python3 -I tests/ci/merge_base_sha.py)\"\n"
                      "          python3 -I tests/ci/name_baseline.py --check . \"$BASE_SHA\"\n", text)
        self.assertEqual(MB.base_sha(ROOT, {"GITHUB_EVENT_NAME": "schedule"}), ("", None))

    def test_a_suite_sha_that_is_not_a_commit_is_refused_also_when_the_pin_is_gone(self):
        for value in (None, "", "main", "a" * 39, "A" * 40):
            with self.subTest(value=value):
                d = copy.deepcopy(self.data)
                d["suite_shas"]["woocommerce"] = value
                with self.assertRaises(NB.BaselineError) as got:
                    NB.loads(json.dumps(d).encode())
                self.assertEqual((got.exception.code, got.exception.where), ("SCHEMA", "suite_shas"))


class Write(unittest.TestCase):
    """`--write` on the fixed tree with a fixed README and results page, in a throwaway git repo (#4810)."""

    PLANTED_ROUNDS = ("cqyyyy", "cqzzzz")

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="name-write-")
        self.addCleanup(shutil.rmtree, self.d)
        fixed_tree(self.d)
        self.write("README.md", README)
        self.write("docs/results.md", RESULTS)
        self.path = os.path.join(self.d, "tests", "ci", NB.BASELINE_NAME)
        self.git("init", "-q")
        self.commit()
        patcher = mock.patch.object(NB, "_pins_at", lambda root, sha: NB._pins(self.d))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.data = base()

    def bytes(self):
        with open(self.path, "rb") as f:
            return f.read()

    def run_write(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = NB.main(["x", "--write", self.d] + list(args))
        return code, out.getvalue(), err.getvalue()

    def plant(self, tags, names):
        """Full rounds that failed `names` in wc on both kinds, and nothing else."""
        for tag in tags:
            secs = sections("p-approach-a", "w-kind-a")
            for kind in ("p-approach-a", "w-kind-a"):
                secs[(kind, "wc")] = {"state": FR.READ, "names": sorted(names), "unreadable": 0, "recording": "unknown"}
            run = {"tag": tag, "date": "2026-12-27", "sha": self.data["pinned_rounds"][0]["main"], "mode": "round", "sections": secs}
            self.write("%s/%s.md" % (FR.FAILURES_DIR, tag), FR.render_file(run).decode("ascii"))

    def test_it_puts_back_a_round_that_the_list_lost(self):
        before = self.bytes()
        lost = self.data["pinned_rounds"][0]["tag"]
        self.write("tests/ci/" + NB.BASELINE_NAME, re.sub(r'  \{"tag": "%s".*\n' % lost, "", before.decode("ascii")))
        code, out, err = self.run_write()
        self.assertEqual((code, self.bytes()), (0, before), err)
        self.assertIn("name_baseline: write: pinned: added %s" % lost, out)

    def test_a_new_name_that_needs_an_issue_stops_with_its_name_and_writes_nothing(self):
        before = self.bytes()
        self.plant(self.PLANTED_ROUNDS, [PLANTED])
        code, out, err = self.run_write()
        self.assertEqual((code, self.bytes()), (2, before))
        self.assertIn("NEEDS_ISSUE", err)
        self.assertIn("wc: new -> unstable: %s" % PLANTED, err)

    def test_with_the_issue_it_writes_lists_each_class_change_and_the_tree_is_green(self):
        self.plant(self.PLANTED_ROUNDS, [PLANTED])
        code, out, err = self.run_write("--issue", "4810", PLANTED)
        self.assertEqual(code, 0, err)
        self.assertIn("name_baseline: write: wc: new -> unstable: %s" % PLANTED, out)
        self.assertIn("name_baseline: write: wc: known -> unstable: %s" % WC_KNOWN, out)
        entry = next(e for e in json.loads(self.bytes())["suites"]["wc"] if e["name"] == PLANTED)
        self.assertEqual((entry["class"], entry["issue"], entry["failed"], entry["kinds"]), ("unstable", 4810, 4, ["p-approach-a", "w-kind-a"]))
        self.commit()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(NB.main(["x", "--check", self.d]), 0, said.getvalue())
        got = subprocess.run([sys.executable, "-I", os.path.join(HERE, "readme_conformance.py"), "--check", "--baseline", self.path,
                              os.path.join(self.d, "README.md"), os.path.join(self.d, "docs", "results.md")], capture_output=True, text=True)
        self.assertEqual(got.returncode, 0, got.stdout[:2000])

    def test_a_kind_that_a_listed_name_gains_is_printed(self):
        name = WC_UNSTABLE
        before = next(e for e in self.data["suites"]["wc"] if e["name"] == name)
        self.assertEqual((before["class"], before["kinds"]), ("unstable", ["p-approach-a"]))
        secs = sections("p-approach-a", "w-kind-a")
        secs[("w-kind-a", "wc")] = {"state": FR.READ, "names": [name], "unreadable": 0, "recording": "unknown"}
        run = {"tag": "cqzzzz", "date": "2026-12-27", "sha": self.data["pinned_rounds"][0]["main"], "mode": "round", "sections": secs}
        self.write("%s/cqzzzz.md" % FR.FAILURES_DIR, FR.render_file(run).decode("ascii"))
        code, out, err = self.run_write()
        self.assertEqual(code, 0, err)
        self.assertIn("name_baseline: write: wc: kinds +w-kind-a: %s\n" % name, out)

    def test_a_kind_that_a_listed_name_loses_and_a_name_that_leaves_the_list_are_printed(self):
        data = json.loads(self.bytes())
        entry = next(e for e in data["suites"]["wc"] if e["class"] == "unstable" and e["kinds"] == ["p-approach-a"])
        entry["kinds"] = ["p-approach-a", "w-kind-a"]
        data["suites"]["wc"].append({"name": PLANTED, "class": "known", "kinds": ["w-kind-a"], "issue": 4810})
        self.write("tests/ci/" + NB.BASELINE_NAME, NB.render(data).decode("ascii"))
        code, out, err = self.run_write()
        self.assertEqual(code, 0, err)
        self.assertIn("name_baseline: write: wc: kinds -w-kind-a: %s\n" % entry["name"], out)
        self.assertIn("name_baseline: write: wc: known -> new: %s\n" % PLANTED, out)

    def test_a_readme_that_cannot_be_written_leaves_the_baseline_as_it_was(self):
        before = self.bytes()
        self.plant(self.PLANTED_ROUNDS, [PLANTED])
        self.write("README.md", "no conformance block\n")
        code, _, err = self.run_write("--issue", "4810", PLANTED)
        self.assertEqual((code, self.bytes()), (2, before), err)
        self.assertIn("README", err)
        self.assertEqual(os.listdir(os.path.dirname(self.path)), [NB.BASELINE_NAME])

    def test_two_issues_for_one_name_are_refused(self):
        before = self.bytes()
        self.plant(self.PLANTED_ROUNDS, [PLANTED])
        code, _, err = self.run_write("--issue", "4810", PLANTED, "--issue", "4811", PLANTED)
        self.assertEqual((code, self.bytes()), (2, before), err)
        self.assertIn("refused: ISSUE_TWICE", err)

    def test_a_name_of_one_round_is_not_listed(self):
        self.plant(self.PLANTED_ROUNDS[:1], [PLANTED])
        code, out, err = self.run_write()
        self.assertEqual(code, 0, err)
        self.assertNotIn(PLANTED, out)
        self.assertNotIn(PLANTED, self.bytes().decode("ascii"))

    def listed_before(self, issue, cls="known"):
        """Commit a baseline that lists PLANTED with `issue`, then the baseline of now, which does not."""
        now = self.bytes().decode("ascii")
        data = json.loads(now)
        entry = {"name": PLANTED, "class": cls, "kinds": ["p-approach-a", "w-kind-a"], "issue": issue}
        if cls == "by-design":
            entry["doc"] = DOC
        data["suites"]["wc"].append(entry)
        self.write("tests/ci/" + NB.BASELINE_NAME, NB.render(data).decode("ascii"))
        self.commit()
        self.write("tests/ci/" + NB.BASELINE_NAME, now)
        self.commit()

    def issue_of_planted(self):
        return next(e for e in json.loads(self.bytes())["suites"]["wc"] if e["name"] == PLANTED)

    def test_a_name_that_was_listed_before_gets_its_issue_from_the_last_commit_that_listed_it(self):
        self.listed_before(4001)
        self.listed_before(4002, "by-design")
        self.plant(self.PLANTED_ROUNDS, [PLANTED])
        code, out, err = self.run_write()
        self.assertEqual(code, 0, err)
        self.assertEqual((self.issue_of_planted()["class"], self.issue_of_planted()["issue"]), ("unstable", 4002))
        self.assertRegex(out, r"name_baseline: write: wc: issue #4002 from commit [0-9a-f]{12}, where it was by-design: %s\n" % re.escape(PLANTED))

    def test_an_issue_on_the_command_line_wins_over_the_history(self):
        self.listed_before(4001)
        self.plant(self.PLANTED_ROUNDS, [PLANTED])
        code, out, err = self.run_write("--issue", "4810", PLANTED)
        self.assertEqual((code, self.issue_of_planted()["issue"]), (0, 4810), err)
        self.assertNotIn("from commit", out)

    def test_an_issue_for_a_name_that_needs_none_is_refused(self):
        before = self.bytes()
        for args in (("--issue", "4810", PLANTED), ("--issue", "0", PLANTED), ("--issue", "x", PLANTED), ("--issue", "4810")):
            code, _, err = self.run_write(*args)
            self.assertEqual((code, self.bytes()), (2, before), args)


class CommittedTree(unittest.TestCase):
    """`--write` on a copy of the committed tree. Of the run files the copy holds the pinned rounds only, so no round is owed
    when a test starts, whatever the committed tree holds (#4936). These tests must hold after each pin."""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="name-committed-")
        self.addCleanup(shutil.rmtree, self.d)
        shutil.copytree(os.path.join(ROOT, "docs"), os.path.join(self.d, "docs"))
        for rel in ("README.md", "tests/ci/" + NB.BASELINE_NAME, "tests/conformance/pins.env"):
            os.makedirs(os.path.dirname(os.path.join(self.d, rel)), exist_ok=True)
            shutil.copy(os.path.join(ROOT, rel), os.path.join(self.d, rel))
        self.path = os.path.join(self.d, "tests", "ci", NB.BASELINE_NAME)
        pinned = {r["tag"] + ".md" for r in NB.load(self.path)["pinned_rounds"]}
        folder = os.path.join(self.d, *FR.FAILURES_DIR.split("/"))
        for name in set(os.listdir(folder)) - pinned:
            os.remove(os.path.join(folder, name))
        self.git("init", "-q")
        self.commit()
        patcher = mock.patch.object(NB, "_pins_at", lambda root, sha: NB._pins(self.d))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.data = NB.load(self.path)

    def test_a_round_that_is_not_pinned_in_the_source_tree_does_not_reach_the_copy(self):
        # A results PR holds such a round: the pin is a PR of its own (#4827), so the source tree of these tests can owe one (#4936).
        source = self.d   # this copy is the source tree of a second setUp
        owed = ("cqwwww", "cqxxxx")
        Write.plant(self, owed, [PLANTED])
        self.assertEqual(NB.list_state(source, self.data)[0], sorted(owed))
        with mock.patch.dict(globals(), {"ROOT": source}):
            self.setUp()
        self.assertNotEqual(self.d, source)
        before = self.bytes()
        code, out, err = self.run_write()
        self.assertEqual((code, self.bytes()), (0, before), err)
        self.assertIn("name_baseline: write: no change", out)

    def test_on_the_committed_tree_it_changes_no_byte(self):
        before = self.bytes()
        code, out, err = self.run_write()
        self.assertEqual((code, self.bytes()), (0, before), err)
        self.assertIn("name_baseline: write: no change", out)

    bytes, run_write = Write.bytes, Write.run_write


class NotRun(unittest.TestCase):
    """#4885: `not_run` lists a test that did not run after a listed failure of its group. The entry needs an issue."""

    setUp, refused = Guard.setUp, Guard.refused

    def entry_for(self, d):
        known = next(e for e in d["suites"]["wc"] if e["class"] == "known")
        return {"name": known["name"].rsplit(" > ", 1)[0] + " > a later step", "kinds": list(known["kinds"]), "issue": 4885}

    def planted(self, edit=lambda e: None, suite="wc"):
        def plant(d):
            e = self.entry_for(d)
            edit(e)
            d["not_run"] = {suite: [e]}
        return self.refused(plant)

    def test_an_entry_beside_a_listed_failure_passes_and_each_defect_is_refused(self):
        self.assertIsNone(self.planted())
        listed_name = next(e["name"] for e in self.data["suites"]["wc"] if e["class"] == "known")
        for code, edit in (("NO_ISSUE", lambda e: e.pop("issue")), ("BAD_ISSUE", lambda e: e.update(issue=0)), ("SCHEMA", lambda e: e.update({"class": "known"})),
                           ("KINDS", lambda e: e.update(kinds=[])), ("DUPLICATE", lambda e: e.update(name=listed_name)),
                           ("NO_LISTED_FAILURE", lambda e: e.update(name="other.spec.ts > Other > a later step"))):
            self.assertEqual(self.planted(edit), code)
        self.assertEqual(self.planted(suite="gb"), "SCHEMA")

    def test_an_entry_forgives_no_failure(self):
        b = base()
        e = self.entry_for(b)
        b["not_run"] = {"wc": [e]}
        got = NB.compare(b, e["kinds"][0], "wc", FR.READ, [e["name"]])
        self.assertEqual((got["new"], got["blocking"], e["name"] in got["now_passing"]), ([e["name"]], [e["name"]], False))

    def test_the_written_file_keeps_the_entries(self):
        b = base()
        self.assertNotIn(b"not_run", NB.render(b))
        b["not_run"] = {"wc": [self.entry_for(b)]}
        self.assertEqual(NB.loads(NB.render(b)), b)


class Alone(unittest.TestCase):
    """A change to the entries is a PR of its own (ernst TM-RP1226 SHOULD 1). A real throwaway git repo."""

    PATH = "tests/ci/name_baseline.json"

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d)
        self.git("init", "-q")
        self.write("product.txt", "one")
        self.first = self.commit()
        self.data = base()
        self.put(self.data)
        self.base = self.commit()

    def git(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
        who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        return subprocess.run(["git", "-C", self.d] + who + list(args), check=True, capture_output=True, text=True, env=env).stdout.strip()

    def write(self, path, text):
        full = os.path.join(self.d, *path.split("/"))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as f:
            f.write(text)

    def put(self, data):
        self.write(self.PATH, json.dumps(data))

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "c")
        return self.git("rev-parse", "HEAD")

    def alone(self, sha=None):
        try:
            return NB.check_alone(self.d, sha or self.base)
        except NB.BaselineError as e:
            return e.code

    def forgiving(self):
        d = copy.deepcopy(self.data)
        d["suites"]["wp"].append(dict(d["suites"]["wp"][0], name=PLANTED))
        return d

    def test_an_entry_change_with_a_product_change_is_red(self):
        self.put(self.forgiving())
        self.write("product.txt", "two")
        self.commit()
        self.assertEqual(self.alone(), "NOT_ALONE")

    def test_a_not_run_entry_with_a_product_change_is_red(self):
        d = copy.deepcopy(self.data)
        d["not_run"] = {"wp": [{"name": PLANTED, "kinds": ["w-kind-a"], "issue": 4885}]}
        self.put(d)
        self.write("product.txt", "two")
        self.commit()
        self.assertEqual(self.alone(), "NOT_ALONE")

    def test_an_entry_change_with_docs_only_passes(self):
        self.put(self.forgiving())
        self.write("/".join(("docs", "note.md")), "why")   # a path of the throwaway repo, not of this one
        self.commit()
        self.assertEqual(self.alone(), "the entries change in a PR of their own")

    def test_an_entry_change_with_its_own_evidence_is_red(self):   # --check proves an entry from the run files
        self.put(self.forgiving())
        self.write("/".join(("docs", "results", "failures", "cq7k2m.md")), "edited")
        self.commit()
        self.assertEqual(self.alone(), "NOT_ALONE")

    def test_a_pin_move_with_no_entry_change_passes(self):
        d = copy.deepcopy(self.data)
        d["suite_shas"]["woocommerce"] = "0" * 40
        self.put(d)
        self.write("tests/conformance/pins.env", "WC_SHA=" + "0" * 40)
        self.commit()
        self.assertEqual(self.alone(), "no entry changed")

    def test_a_product_change_alone_and_a_new_baseline_pass(self):
        self.write("product.txt", "two")
        self.commit()
        self.assertEqual((self.alone(), self.alone(self.first)), ("the baseline did not change", "the baseline is new"))

    def test_a_base_that_cannot_be_read_is_red(self):
        for sha in ("0" * 40, "main", "-x"):
            self.assertEqual(self.alone(sha), "BASE", sha)

    def test_the_command_refuses_an_empty_base_on_a_pull_request_only(self):
        for event, want in (("pull_request", 2), ("merge_group", 2), ("schedule", 0)):
            with mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": event}), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(NB.main(["x", "--alone", self.d, ""]), want, event)


Owed.git, Owed.write, Owed.commit = Alone.git, Alone.write, Alone.commit
Command.git, Command.write, Command.commit = Alone.git, Alone.write, Alone.commit
Write.git, Write.write, Write.commit = Alone.git, Alone.write, Alone.commit
CommittedTree.git, CommittedTree.write, CommittedTree.commit = Alone.git, Alone.write, Alone.commit


class MergeBase(unittest.TestCase):
    """The base of a pull request is the first parent of the merge checkout (#5041). Real throwaway git repos and real merges."""

    PATH = Alone.PATH
    git, write, put, commit, forgiving = Alone.git, Alone.write, Alone.put, Alone.commit, Alone.forgiving

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d)
        self.git("init", "-q")
        self.data = base()
        self.put(self.data)
        self.write("product.txt", "one")
        self.opened_at = self.commit()   # the tip of main when the pull request was opened: what base.sha keeps

    def branch(self, start, change):
        self.git("checkout", "-q", "--detach", start)
        change()
        return self.commit()

    def merge(self, main, *heads):
        self.git("checkout", "-q", "--detach", main)
        self.git("merge", "-q", "--no-ff", "-m", "m", *heads)

    def env(self, head, event="pull_request"):
        return {"GITHUB_EVENT_NAME": event, "PR_HEAD_SHA": head}

    def pin(self):
        self.put(self.forgiving())

    def product(self):
        self.write("product.txt", "two")

    def verdict(self, sha):
        try:
            return NB.check_alone(self.d, sha)
        except NB.BaselineError as e:
            return e.code

    def refused(self, env):
        sha, why = MB.base_sha(self.d, env)
        self.assertEqual(sha, "")
        return why.split(":", 1)[0]

    def test_a_pull_request_opened_before_a_pin_passes_after_the_merge_with_the_pin(self):
        head = self.branch(self.opened_at, self.product)
        main = self.branch(self.opened_at, self.pin)
        self.merge(main, head)
        sha, why = MB.base_sha(self.d, self.env(head))
        self.assertEqual((sha, why), (main, None))
        self.assertEqual(self.verdict(sha), "the baseline did not change")
        self.assertEqual(self.verdict(self.opened_at), "NOT_ALONE")   # the fault: what base.sha gave

    def test_a_pull_request_that_changes_the_pin_and_another_file_is_still_refused(self):
        def both():
            self.pin()
            self.product()
        head = self.branch(self.opened_at, both)
        main = self.branch(self.opened_at, lambda: self.write("other.txt", "from main"))
        self.merge(main, head)
        self.assertEqual(self.verdict(MB.base_sha(self.d, self.env(head))[0]), "NOT_ALONE")

    def test_a_pin_alone_passes(self):
        head = self.branch(self.opened_at, self.pin)
        main = self.branch(self.opened_at, self.product)
        self.merge(main, head)
        self.assertEqual(self.verdict(MB.base_sha(self.d, self.env(head))[0]), "the entries change in a PR of their own")

    def test_a_head_that_is_not_a_merge_of_two_is_refused(self):
        head = self.branch(self.opened_at, self.product)
        self.assertEqual(self.refused(self.env(head)), "NOT_A_MERGE")
        second = self.branch(self.opened_at, lambda: self.write("b.txt", "b"))
        main = self.branch(self.opened_at, lambda: self.write("c.txt", "c"))
        self.merge(main, head, second)
        self.assertEqual(self.refused(self.env(head)), "NOT_A_MERGE")

    def test_a_merge_of_another_head_and_a_head_that_is_no_sha_are_refused(self):
        head = self.branch(self.opened_at, self.product)
        main = self.branch(self.opened_at, lambda: self.write("c.txt", "c"))
        self.merge(main, head)
        for other in (main, self.opened_at, "a" * 40):
            self.assertEqual(self.refused(self.env(other)), "OTHER_HEAD", other)
        for bad in ("", "main", "a" * 39, "A" * 40):
            self.assertEqual(self.refused(self.env(bad)), "PR_HEAD", bad)

    def test_a_folder_with_no_commit_is_refused(self):
        empty = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, empty)
        sha, why = MB.base_sha(empty, self.env("a" * 40))
        self.assertEqual((sha, why.split(":", 1)[0]), ("", "HEAD"))

    def test_a_shallow_checkout_fetches_the_base_and_refuses_when_it_cannot(self):
        head = self.branch(self.opened_at, self.product)
        main = self.branch(self.opened_at, self.pin)
        self.merge(main, head)
        self.git("branch", "merged")
        self.git("config", "uploadpack.allowAnySHA1InWant", "true")
        clone = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, clone)
        subprocess.run(["git", "clone", "-q", "--depth=1", "--branch", "merged", "file://" + self.d, clone], check=True, capture_output=True)
        self.assertNotEqual(subprocess.run(["git", "-C", clone, "cat-file", "-e", main], capture_output=True).returncode, 0)
        self.assertEqual(MB.base_sha(clone, self.env(head)), (main, None))
        again = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, again)
        subprocess.run(["git", "clone", "-q", "--depth=1", "--branch", "merged", "file://" + self.d, again], check=True, capture_output=True)
        subprocess.run(["git", "-C", again, "remote", "set-url", "origin", os.path.join(again, "gone")], check=True, capture_output=True)
        sha, why = MB.base_sha(again, self.env(head))
        self.assertEqual((sha, why.split(":", 1)[0]), ("", "ABSENT"))

    def test_the_other_events(self):
        for event in ("schedule", "workflow_dispatch"):
            self.assertEqual(MB.base_sha(self.d, {"GITHUB_EVENT_NAME": event}), ("", None))
        self.assertEqual(MB.base_sha(self.d, {"GITHUB_EVENT_NAME": "merge_group", "MG_BASE_SHA": "a" * 40}), ("a" * 40, None))
        for bad in ("", "main", "a" * 39):
            self.assertEqual(self.refused({"GITHUB_EVENT_NAME": "merge_group", "MG_BASE_SHA": bad}), "MG_BASE")
        for event in ("", "push", "pull_request_target"):
            self.assertEqual(self.refused({"GITHUB_EVENT_NAME": event}), "EVENT")

    def test_the_command_prints_the_base_or_exits_2(self):
        head = self.branch(self.opened_at, self.product)
        main = self.branch(self.opened_at, self.pin)
        self.merge(main, head)

        def command(env):
            full = dict(os.environ, **env)
            return subprocess.run([sys.executable, "-I", os.path.join(HERE, "merge_base_sha.py")], cwd=self.d, env=full, capture_output=True, text=True, timeout=60)

        got = command(self.env(head))
        self.assertEqual((got.returncode, got.stdout), (0, main + "\n"))
        got = command(self.env(self.opened_at))
        self.assertEqual((got.returncode, got.stdout), (2, ""))
        self.assertIn("merge_base_sha: refused: OTHER_HEAD", got.stderr)


if __name__ == "__main__":
    unittest.main()
