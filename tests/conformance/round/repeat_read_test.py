#!/usr/bin/env python3
"""Tests of the reading side of the repeat runs (#4732, TM-RP1226 N8 to N12; repeat_read.py). No network. The redaction cases run the real redact.py over real files.
Run: python3 -I tests/conformance/round/repeat_read_test.py"""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import cstate as CS  # noqa: E402
import failures as FL  # noqa: E402
from kinds import Refused  # noqa: E402
import repeat_read as RR  # noqa: E402

FR = FL.FR
KEY = b"k" * 32
RUN = "run0123456789ab"
STEM = "cqab12p-b01"
A, B, C = "a.test.js > Posts > a", "a.test.js > Posts > b", "a.test.js > Posts > c"
ENTRIES = (("unstable", "u.spec.ts > S > flaky one"), ("known", "u.spec.ts > S > always"), ("by-design", "u.spec.ts > S > off"))
KINDS = ["p-approach-a", "w-kind-a"]


def baseline():
    entries = [{"name": n, "class": c, "kinds": KINDS} for c, n in ENTRIES]
    return {"suites": {a: entries for a in FR.ARMS}}


def entry(name, passed=5, runs=5, reason="ok"):
    return {"name": name, "runs": runs, "passed": passed, "reason": reason}


def doc(entries, arm="wp", **over):
    d = {"schema": 1, "arm": arm, "recording": "off", "evidence": "ran", "unreadable": 0, "names": entries}
    d.update(over)
    return (json.dumps(d, sort_keys=True) + "\n").encode("ascii")


def rows(v):
    return {r["name"]: (r["runs"], r["passed"], r["reason"]) for r in v["rows"]}


def section(*names, **over):
    s = {"state": "READ", "names": sorted(names), "unreadable": 0}
    s.update(over)
    return s


class Parser(unittest.TestCase):
    def read(self, data, first=(A, B), arm="wp"):
        return RR.read_arm(data, arm, sorted(first))

    def refused(self, data, state="REFUSED", first=(A, B)):
        v = self.read(data, first)
        self.assertEqual(v["state"], state)
        self.assertEqual([r["name"] for r in v["rows"]], sorted(first))
        self.assertEqual({(r["runs"], r["passed"]) for r in v["rows"]}, {(0, 0)})
        self.assertEqual(RR.for_compare(v["rows"]), {})

    def test_a_good_file_gives_one_row_for_each_first_name(self):
        v = self.read(doc([entry(A, 3)]))
        self.assertEqual(v["state"], "READ")
        self.assertEqual(rows(v), {A: (5, 3, "ok"), B: (0, 0, "no-entry")})
        self.assertEqual(RR.for_compare(v["rows"]), {A: (5, 2)})

    def test_N9_a_count_for_a_name_that_did_not_fail_first_gives_nothing(self):
        v = self.read(doc([entry(C, 5), entry(A, 5)]), first=(A,))
        self.assertEqual(rows(v), {A: (5, 5, "ok")})
        self.assertNotIn(C, RR.for_compare(v["rows"]))

    def test_N9_runs_4_and_passed_6_are_not_repeated(self):
        for bad in (entry(A, 4, 4), entry(A, 6), entry(A, -1), entry(A, 5, 6)):
            v = self.read(doc([bad, entry(B, 0)]))
            self.assertEqual(rows(v), {A: (0, 0, "bad-count"), B: (5, 0, "ok")}, bad)

    def test_a_boolean_or_a_float_is_not_an_integer(self):
        for bad in (entry(A, True), entry(A, 5.0), entry(A, 5, True), entry(A, "5")):
            self.refused(doc([bad]))
        for over in ({"schema": True}, {"schema": 1.0}, {"unreadable": False}):
            self.refused(doc([entry(A)], **over))

    def test_only_reason_ok_gives_a_count_and_a_short_entry_with_runs_does_not_refuse_the_file(self):
        # repeats.py writes "short" with the runs it did see (1 to 4), so a number beside it must not cost the other names
        for reason in RR.BOX_REASONS:
            v = self.read(doc([entry(A, 3, 3, reason) if reason != "ok" else entry(A, 3), entry(B, 1)]))
            self.assertEqual(rows(v)[B], (5, 1, "ok"), reason)
            self.assertEqual(rows(v)[A], (5, 3, "ok") if reason == "ok" else (0, 0, reason), reason)
        self.assertEqual(RR.BOX_REASONS, ("ok", "over-name-cap", "no-location", "hint", "short", "ambiguous", "bad-recording", "no-report", "not-started"))

    def test_the_box_words_are_the_words_of_the_box_writer(self):
        # repeats.py comes with the box part (#4744); until it is on the tree the literal list above is the check
        path = os.path.join(HERE, "..", "repeats.py")
        if not os.path.exists(path):
            self.skipTest("repeats.py is not on this tree")
        with open(path, encoding="utf-8") as f:
            words = re.search(r"^REASONS = \(([^)]*)\)", f.read(), re.M).group(1)
        self.assertEqual(RR.BOX_REASONS, tuple(re.findall(r'"([^"]*)"', words)))

    def test_the_schema_is_closed(self):
        extra = dict(entry(A), flaky=1)
        for data in (doc([entry(A)], note="x"), doc([extra]), doc([entry(A, reason="skipped")]), doc([entry(A, reason="no-entry")]), doc([entry(A)], schema=2),
                     doc([entry(A)], arm="wc"), doc([entry(A)], recording="on"), doc([entry(A)], evidence="maybe"), doc([entry(A)], unreadable=-1),
                     doc([{"name": A, "runs": 5, "passed": 5}]), doc([dict(entry(A), name=7)]), doc("x"), doc([["x"]]), b"[]", b"", b"{", b"\xff", b"NaN",
                     b'{"schema":1,"schema":1}', b"[" * 100000, doc([entry(B)] * (FR.MAX_NAMES + 1))):
            self.refused(data)

    def test_a_duplicate_name_is_refused(self):
        self.refused(doc([entry(A, 5), entry(A, 0)]))
        self.refused(doc([entry(C), entry(C)]))
        self.refused(doc([entry("x > password: ab12cd34"), entry("x > password: \\x2a\\x2a\\x2a")]))   # one name after redaction

    def test_the_entry_cap_and_the_name_length_cap(self):
        many = [entry("n %04d" % i) for i in range(FR.MAX_NAMES + 1)]   # all different: only the cap can refuse them
        self.assertEqual(self.read(doc(many[:-1]))["state"], "READ")
        self.refused(doc(many))
        self.assertEqual(self.read(doc([entry("n" + " n" * 599 + "n")]))["state"], "READ")   # 1200 characters
        self.refused(doc([entry("n" + " n" * 600)]))                                          # 1201
        self.refused(doc([entry("")]))

    def test_the_bounds_of_unreadable(self):
        self.assertEqual(self.read(doc([entry(A)], unreadable=9999))["state"], "READ")
        self.refused(doc([entry(A)], unreadable=10000))

    def test_data_that_is_not_bytes_is_refused(self):
        self.refused(doc([entry(A)]).decode("ascii"))

    def test_two_first_names_with_one_key_get_no_count(self):
        one, two = "x > password: aaaaaa", "x > password: bbbbbb"
        v = self.read(doc([entry(one)]), first=(one, two, A))
        self.assertEqual(rows(v), {one: (0, 0, "ambiguous"), two: (0, 0, "ambiguous"), A: (0, 0, "no-entry")})

    def test_each_name_part_is_redacted_on_its_own_as_in_the_report(self):
        one, two = "x > Cookie: h > k=barbaz", "x > Cookie: h > k=quxqux"   # redacted as ONE string, the two would mask to one key
        v = self.read(doc([entry(one, 1), entry(two, 2)]), first=(one, two))
        self.assertEqual(rows(v), {one: (5, 1, "ok"), two: (5, 2, "ok")})

    def test_a_long_word_run_is_not_given_to_redact_and_still_matches_exactly(self):
        # the time of redact_text is not linear in the length of one word run, and a name is box or suite text
        long_name, other, plain = "x > " + "ab" * 300, "y > " + "cd" * 598, "z > " + "word " * 100
        seen, real = [], RR.RD.redact_text

        def spy(text):
            seen.append(text)
            return real(text)
        RR.RD.redact_text = spy
        try:
            v = self.read(doc([entry(long_name, 1), entry(other), entry(plain.strip(), 2)]), first=(long_name, plain.strip(), A))
        finally:
            RR.RD.redact_text = real
        self.assertEqual(rows(v), {long_name: (5, 1, "ok"), plain.strip(): (5, 2, "ok"), A: (0, 0, "no-entry")})
        self.assertTrue(seen)
        self.assertEqual([t for t in seen if re.search(r"[\w.-]{101}", t)], [])

    def test_the_run_bound_is_64_exactly(self):
        seen, real = [], RR.RD.redact_text

        def spy(text):
            seen.append(text)
            return real(text)
        RR.RD.redact_text = spy
        try:
            self.read(doc([]), first=("q" * 64, "r" * 65))
        finally:
            RR.RD.redact_text = real
        self.assertEqual(RR.RUN_MAX, 64)
        self.assertEqual(sorted(set(seen)), ["q" * 64])

    def test_a_key_two_times_is_refused(self):
        # json would take the last value: a box file could then hold two counts for one name
        good = doc([entry(A)])
        for old, new in ((b'"unreadable": 0', b'"unreadable": 1, "unreadable": 0'), (b'"passed": 5', b'"passed": 0, "passed": 5')):
            self.assertEqual(good.count(old), 1)
            self.refused(good.replace(old, new))

    def test_the_work_bound_counts_each_secret_word_run_of_both_sides(self):
        name = "x > pwd"   # one run of 3 characters that holds a secret word, in the file and in the first names: 9 + 9
        old = RR.WORK_MAX
        try:
            RR.WORK_MAX = 18
            self.assertEqual(rows(self.read(doc([entry(name, 1)]), first=(name,))), {name: (5, 1, "ok")})
            RR.WORK_MAX = 17
            self.refused(doc([entry(name, 1)]), first=(name,))
        finally:
            RR.WORK_MAX = old
        self.assertEqual(RR.WORK_MAX, 4000000)

    def test_a_file_that_would_make_redact_slow_is_refused_after_a_fixed_amount_of_work(self):
        # redact_text is slow on a long run with many secret words: 400 such names cost more than 10 s with the run bound alone
        names = ["%04d" % i + (" " + "pwd" * 21) * 9 for i in range(FR.MAX_NAMES)]
        seen, real = [], RR.RD.redact_text

        def spy(text):
            seen.append(text)
            return real(text)
        RR.RD.redact_text = spy
        try:
            self.refused(doc([entry(n) for n in names]), first=names)
        finally:
            RR.RD.redact_text = real
        self.assertLessEqual(sum(len(run) ** 2 for t in seen for run in re.findall(r"[\w.-]+", t) if "pwd" in run), RR.WORK_MAX)

    def test_redact_never_gets_a_long_white_space_run(self):
        # the time of redact_text grows with the white space after a secret word (and with its square after "authorization:"), and RUN_MAX and the work count do not see it
        seen, real = [], RR.RD.redact_text

        def spy(text):
            seen.append(text)
            return real(text)
        at, over = "x > pwd" + " " * 8 + "at", "x > pwd" + " " * 9 + "over"
        others = ["x > token" + "\\xa0" * 9, "x > secret" + "\\u2003" * 9, "x > authorization:" + " " * 500 + "y"]
        names = [at, over] + others
        RR.RD.redact_text = spy
        try:
            v = self.read(doc([entry(n, 2) for n in names]), first=names)
        finally:
            RR.RD.redact_text = real
        self.assertEqual(sorted(set(seen)), ["pwd" + " " * 8 + "at", "x"])
        self.assertEqual(RR.SPACE_MAX, 8)
        self.assertEqual(rows(v), {n: (5, 2, "ok") for n in names})   # not given to redact_text: it still matches as written

    def test_many_usual_names_with_secret_words_are_inside_the_work_bound(self):
        names = ["application-passwords.spec.ts > Application passwords > %04d creates an application-password and a consumer_key" % i for i in range(FR.MAX_NAMES)]
        v = self.read(doc([entry(n) for n in names]), first=names)
        self.assertEqual((v["state"], {r["reason"] for r in v["rows"]}), ("READ", {"ok"}))

    def test_the_secret_words_are_the_words_of_redact(self):
        self.assertIn("(?:%s)" % RR.SECRET_WORDS, RR.RD.SECRET_KV.pattern)

    def test_the_size_cap_is_checked_before_the_parse(self):
        good = doc([entry(A)])
        at = good + b" " * (RR.FILE_MAX - len(good))
        self.assertEqual(self.read(at)["state"], "READ")
        self.refused(at + b" ", state="TOO_LARGE")
        self.refused(b"{" * (RR.FILE_MAX + 1), state="TOO_LARGE")

    def test_no_file_is_not_repeated(self):
        self.refused(None, state="NO_FILE")


TITLES = ["login with password: hunter2secret works", 'the "password": hunter2secret field', "sends token=xxxxxxxxxxxx in the query", "shows security: enabled",
          "a nonce: 1a2b3c4d5e is kept", "opens https://admin:pw123456@example.test/x", "mails admin:pw123456@example.test", "Cookie: a=bbbbbb; c=dddddd", "plain title",
          # a value with a character that the escaped form of the box file writes as \\xNN: redact stops there in that file and not in the report
          "sets password: hunt@er on the form", "shows token: abc123! in the list", "user password: passw\u00f6rt", "a nonce: abc#def is refused", "api_key: sk_live$123"]


class Redaction(unittest.TestCase):
    """The box redacts report-<arm>.json and repeats-<arm>.json as text, after the counts were made from the raw report. So one test has two spellings of its name."""

    def redacted(self, top, raw_names):
        """(first names, the read of the box file) after the real redact.py ran over both files."""
        redact = os.path.join(HERE, "..", "redact.py")
        report = {"stats": {}, "suites": [dict({"title": "s.spec.ts", "file": "s.spec.ts"}, **top)]}
        with tempfile.TemporaryDirectory() as d:
            rp, cp = os.path.join(d, "report-wp.json"), os.path.join(d, "repeats-wp.json")
            with open(rp, "w", encoding="utf-8") as f:
                json.dump(report, f, indent=2, ensure_ascii=False)   # the shape of a Playwright report: redact.py reads raw text, line by line
            with open(cp, "wb") as f:
                # the box writes one entry on each line before redact.py reads the file (repeats.py mask)
                f.write((json.dumps(json.loads(doc([entry(n, 2) for n in raw_names])), sort_keys=True, indent=1) + "\n").encode("ascii"))
            subprocess.run([sys.executable, "-I", redact, "--enforce", d], check=True, capture_output=True)
            with open(rp, "rb") as f:
                first = FL.read_report(f.read())
            with open(cp, "rb") as f:
                v = RR.read_arm(f.read(), "wp", first["names"])
        return first, v

    def test_the_comparison_works_for_names_that_redact_changed(self):
        raw_names = ["s.spec.ts > " + FR.encode_name(t) for t in TITLES]
        specs = [{"title": t, "file": "s.spec.ts", "tests": [{"status": "unexpected"}]} for t in TITLES]
        first, v = self.redacted({"specs": specs}, raw_names)
        self.assertEqual(len(first["names"]), len(TITLES))
        self.assertGreater(len(set(first["names"]) - set(raw_names)), 4)   # redaction did change names: the case is real
        self.assertEqual(v["state"], "READ")
        self.assertEqual(rows(v), {n: (5, 2, "ok") for n in first["names"]})

    def test_curl_in_one_name_part_and_the_user_flag_in_a_later_one(self):
        # the box file holds the whole name of an entry on one line, so redact masks there; the report has one line for each title. A box can have masks that leave such a report
        # line as it is, and #3375 masks it too: the rows must join in both cases
        pairs = [("curl basics", "runs -u admin:hunter2x here"), ("with wget", "takes --user admin:hunt@er here"), ("plain", "runs -u admin:hunter2x here")]   # gitleaks:allow (a fake test value)
        suites = [{"title": outer, "file": "s.spec.ts", "specs": [{"title": t, "file": "s.spec.ts", "tests": [{"status": "unexpected"}]}]} for outer, t in pairs]
        raw_names = ["s.spec.ts > %s > %s" % (FR.encode_name(o), FR.encode_name(t)) for o, t in pairs]
        first, v = self.redacted({"suites": suites}, raw_names)
        self.assertEqual(rows(v), {n: (5, 2, "ok") for n in first["names"]})

    def test_a_report_that_is_not_masked_joins_the_masked_box_file(self):
        # the spelling of a box whose masks do not count a curl word across two title lines: written here, so it does not change with redact.py
        pairs = [("curl basics", "runs -u admin:hunter2x here"), ("with wget", "takes --user admin:hunt@er here")]   # gitleaks:allow (a fake test value)
        first_names = ["s.spec.ts > %s > %s" % (FR.encode_name(o), FR.encode_name(t)) for o, t in pairs]
        stars = FR.encode_name("***")
        box_names = [first_names[0].replace("hunter2x", stars), first_names[1].replace(FR.encode_name("hunt@er"), stars)]
        self.assertFalse(set(box_names) & set(first_names))   # the two spellings differ: the case is real
        v = RR.read_arm(doc([entry(n, 2) for n in box_names]), "wp", first_names)
        self.assertEqual(rows(v), {n: (5, 2, "ok") for n in first_names})

    def test_a_name_that_matches_no_first_name_stays_unmatched(self):
        v = RR.read_arm(doc([entry("x > \\U00ffffff"), entry("x > password: other")]), "wp", [A])
        self.assertEqual(rows(v), {A: (0, 0, "no-entry")})


class Box(unittest.TestCase):
    def test_each_arm_is_read_against_its_own_first_names(self):
        failures = {"wp": section(A), "wc": section(B), "wc-api": {"state": "NO_REPORT", "names": [], "unreadable": 0}}
        files = {"repeats-wp.json": doc([entry(A, 1), entry(B, 1)]), "repeats-wc.json": doc([entry(A, 1)], arm="wc"), "repeats-wc-api.json": doc([entry(C)], arm="wc-api")}
        v = RR.box_verdict(failures, files)
        self.assertEqual(rows(v["wp"]), {A: (5, 1, "ok")})
        self.assertEqual(rows(v["wc"]), {B: (0, 0, "no-entry")})
        self.assertEqual(v["wc-api"], {"state": "NO_REPORT", "rows": []})
        self.assertTrue(RR.verdict_ok(v))

    def test_a_marked_file_a_deadline_and_a_held_scan(self):
        failures = {"wp": section(A)}
        files = {"repeats-wp.json": doc([entry(A)])}
        self.assertEqual(RR.box_verdict(failures, dict(files, **{"repeats-wp.json.bad": b"1"}))["wp"]["state"], "REFUSED")
        for kw, state in (({"deadline": True}, "DEADLINE"), ({"scan": "hold"}, "SCAN_HOLD")):
            v = RR.box_verdict(failures, files, **kw)
            self.assertEqual((v["wp"]["state"], RR.for_compare(v["wp"]["rows"])), (state, {}))
            self.assertTrue(RR.verdict_ok(v))

    def test_a_state_with_no_counts_carries_no_count_and_no_report_carries_no_row(self):
        self.assertTrue(RR.verdict_ok({"wp": {"state": "NO_REPORT", "rows": []}}))
        self.assertFalse(RR.verdict_ok({"wp": {"state": "NO_REPORT", "rows": [entry(A)]}}))
        for state in RR.STATES[2:]:
            self.assertFalse(RR.verdict_ok({"wp": {"state": state, "rows": [entry(A)]}}), state)

    def test_counts_are_integers_and_closed_words(self):
        v = RR.box_verdict({"wp": section(A, B)}, {"repeats-wp.json": doc([entry(A)])})
        c = RR.counts(v)
        self.assertEqual(c, {"wp": {"state": "READ", "names": 2, "counted": 1}})
        self.assertTrue(RR.counts_ok(c))
        for bad in ({}, {"xx": c["wp"]}, {"wp": dict(c["wp"], names=True)}, {"wp": dict(c["wp"], counted=3)}, {"wp": dict(c["wp"], state="OK")}, {"wp": dict(c["wp"], x=1)}):
            self.assertFalse(RR.counts_ok(bad), bad)

    def test_the_latest_box_of_a_job_is_the_only_one_that_counts(self):
        old = RR.box_verdict({"wp": section(A)}, {"repeats-wp.json": doc([entry(A)])})
        boxes = {"cqab12p-b01": {"job": "p-approach-a", "repeats": old}, "cqab12p-b02": {"job": "p-approach-a", "repeats": None}}
        self.assertEqual(RR.round_input(boxes), {})
        boxes["cqab12p-b02"]["repeats"] = old
        self.assertEqual(list(RR.round_input(boxes)), [("p-approach-a", "wp")])


def good_verdict(passed=4):
    return RR.box_verdict({"wp": section(A, B)}, {"repeats-wp.json": doc([entry(A, passed)])})


class Signed(unittest.TestCase):
    def code(self, fn, *a):
        with self.assertRaises(Refused) as e:
            fn(*a)
        return e.exception.code

    def test_it_reads_back_what_it_sealed_with_its_own_key_name(self):
        v = good_verdict()
        data = RR.seal(RUN, STEM, v, KEY)
        self.assertEqual(RR.open_signed(data, KEY, RUN, STEM), v)
        self.assertEqual(RR.object_key(RUN, STEM), "run/%s/repeats-%s.json" % (RUN, STEM))
        self.assertNotEqual(RR.DOMAIN, CS.FAIL_DOMAIN)

    def test_N11_a_failures_object_is_refused_by_the_mac_and_the_other_way(self):
        fv = {"wp": section(A)}
        self.assertEqual(self.code(RR.open_signed, CS.seal_failures(RUN, STEM, fv, KEY), KEY, RUN, STEM), "REPEATS_MAC")
        self.assertEqual(self.code(CS.open_failures, RR.seal(RUN, STEM, good_verdict(), KEY), KEY, RUN, STEM), "FAILURES_MAC")

    def test_N11_the_same_body_under_the_failures_domain_is_refused(self):
        env = json.loads(RR.seal(RUN, STEM, good_verdict(), KEY))
        env["mac"] = CS._mac(KEY, env["state"], CS.FAIL_DOMAIN)
        self.assertEqual(self.code(RR.open_signed, CS._canon(env), KEY, RUN, STEM), "REPEATS_MAC")

    def test_N11_another_stem_another_run_another_key_and_a_changed_count_are_refused(self):
        data = RR.seal(RUN, STEM, good_verdict(), KEY)
        self.assertEqual(self.code(RR.open_signed, data, KEY, RUN, "cqab12p-b02"), "REPEATS_BODY")
        self.assertEqual(self.code(RR.open_signed, data, KEY, "runffffffffffff", STEM), "REPEATS_BODY")
        self.assertEqual(self.code(RR.open_signed, data, b"z" * 32, RUN, STEM), "REPEATS_MAC")
        self.assertEqual(self.code(RR.open_signed, data.replace(b'"passed":4', b'"passed":5'), KEY, RUN, STEM), "REPEATS_MAC")

    def test_an_arm_outside_the_suite_arms_is_refused(self):
        arms = {"xx": good_verdict()["wp"]}
        self.assertEqual(self.code(RR.seal, RUN, STEM, arms, KEY), "REPEATS_VERDICT")
        body = {"v": 1, "run_id": RUN, "stem": STEM, "arms": arms}
        self.assertEqual(self.code(RR.open_signed, CS._canon({"state": body, "mac": CS._mac(KEY, body, RR.DOMAIN)}), KEY, RUN, STEM), "REPEATS_BODY")

    def test_an_extra_key_in_the_envelope_or_in_the_body_is_refused(self):
        env = json.loads(RR.seal(RUN, STEM, good_verdict(), KEY))
        self.assertEqual(self.code(RR.open_signed, CS._canon(dict(env, x=1)), KEY, RUN, STEM), "REPEATS_MAC")
        body = dict(env["state"], x=1)   # signed with the right key: only the key set can refuse it
        self.assertEqual(self.code(RR.open_signed, CS._canon({"state": body, "mac": CS._mac(KEY, body, RR.DOMAIN)}), KEY, RUN, STEM), "REPEATS_BODY")

    def test_the_object_key_checks_the_run_id_and_the_stem(self):
        for run_id, stem in (("../x", STEM), (RUN, "../x"), (None, STEM), (RUN, None), (RUN + "/", STEM), (RUN, STEM + "/x")):
            self.assertEqual(self.code(RR.object_key, run_id, stem), "REPEATS_KEY", (run_id, stem))

    def test_a_signed_object_with_a_bad_body_is_refused(self):
        def signed(**over):
            body = {"v": 1, "run_id": RUN, "stem": STEM, "arms": good_verdict()}
            body.update(over)
            return CS._canon({"state": body, "mac": CS._mac(KEY, body, RR.DOMAIN)})
        self.assertEqual(RR.open_signed(signed(), KEY, RUN, STEM), good_verdict())
        for over in ({"arms": {}}, {"arms": {"wp": {"state": "READ", "rows": [entry(A, 6)]}}}, {"v": True}, {"v": 1.0}, {"v": 2}):
            self.assertEqual(self.code(RR.open_signed, signed(**over), KEY, RUN, STEM), "REPEATS_BODY", over)

    def test_N11_one_byte_over_the_cap_is_refused(self):
        data = RR.seal(RUN, STEM, good_verdict(), KEY)
        at = data + b" " * (RR.MAX_BYTES - len(data))
        self.assertEqual(RR.open_signed(at, KEY, RUN, STEM), good_verdict())
        self.assertEqual(self.code(RR.open_signed, at + b" ", KEY, RUN, STEM), "REPEATS_SIZE")

    def test_the_writer_refuses_a_bad_verdict_and_an_object_over_the_cap(self):
        for bad in ({}, {"wp": {"state": "READ", "rows": [entry(A, 6)]}}, {"wp": {"state": "READ", "rows": [entry(B), entry(A)]}},
                    {"wp": {"state": "READ", "rows": [entry(A, 0, 0, "ok")]}}, {"wp": {"state": "READ", "rows": [entry(A, 1, 5, "short")]}},
                    {"wp": {"state": "READ", "rows": [entry("x`y")]}}, {"wp": {"state": "NO", "rows": []}}):
            self.assertEqual(self.code(RR.seal, RUN, STEM, bad, KEY), "REPEATS_VERDICT", bad)
        old, RR.MAX_BYTES = RR.MAX_BYTES, 100
        try:
            self.assertEqual(self.code(RR.seal, RUN, STEM, good_verdict(), KEY), "REPEATS_BIG")
        finally:
            RR.MAX_BYTES = old

    def test_the_cap_holds_the_largest_verdict(self):
        name = "\\x40" * (FR.MAX_NAME // 4 - 2)
        many = sorted("%s%04d" % (name, i) for i in range(FR.MAX_NAMES))
        v = {a: {"state": "READ", "rows": [entry(n) for n in many]} for a in FL.SUITE_ARMS}
        self.assertLessEqual(len(RR.seal(RUN, STEM, v, KEY)), RR.MAX_BYTES)


class Rule(unittest.TestCase):
    """The decision table of the epic body, from a box file to name_baseline.compare."""

    def run_rule(self, arm, name, entries, tier="p-approach-a"):
        v = RR.box_verdict({arm: section(name)}, {"repeats-%s.json" % arm: doc(entries, arm=arm)})
        return RR.decide(baseline(), tier, arm, section(name), v[arm]["rows"])

    def test_known_and_by_design_never_block(self):
        for cls, name in ENTRIES[1:]:
            for entries in ([], [entry(name, 0)], [entry(name, 0, 0, "hint")]):
                got = self.run_rule("wc", name, entries)
                self.assertEqual((got["blocking"], got["needs_repeats"]), ([], []), cls)

    def test_unstable_blocks_when_all_5_fail_or_it_was_not_repeated(self):
        name = ENTRIES[0][1]
        for arm in FR.ARMS:
            for entries, blocks in (([entry(name, 0)], True), ([entry(name, 1)], False), ([entry(name, 5)], False), ([], True), ([entry(name, 0, 0, "short")], True)):
                self.assertEqual(self.run_rule(arm, name, entries)["blocking"], [name] if blocks else [], (arm, entries))

    def test_a_new_wp_or_wc_api_failure_always_blocks(self):
        for arm in ("wp", "wc-api"):
            for entries in ([], [entry(A, 5)], [entry(A, 0)]):
                self.assertEqual(self.run_rule(arm, A, entries)["blocking"], [A], arm)

    def test_a_new_wc_failure_blocks_on_1_failed_repeat_or_none(self):
        for entries, blocks in (([entry(A, 5)], False), ([entry(A, 4)], True), ([entry(A, 0)], True), ([], True), ([entry(A, 0, 0, "not-started")], True)):
            self.assertEqual(self.run_rule("wc", A, entries)["blocking"], [A] if blocks else [], entries)

    def test_N9_a_box_hint_that_calls_a_new_name_known_blocks_as_not_repeated(self):
        got = self.run_rule("wc", A, [entry(A, 0, 0, "hint")])
        self.assertEqual((got["new"], got["blocking"], got["needs_repeats"]), ([A], [A], [A]))

    def test_the_box_words_and_evidence_change_nothing(self):
        name = ENTRIES[0][1]
        for reason in ("hint", "over-name-cap"):
            self.assertEqual(self.run_rule("wc", name, [entry(name, 0, 0, reason)])["blocking"], [name])
        for evidence in RR.EVIDENCE:
            v = RR.read_arm(doc([entry(A)], arm="wc", evidence=evidence, unreadable=3), "wc", [A])
            self.assertEqual(RR.for_compare(v["rows"]), {A: (5, 0)})


class Report(unittest.TestCase):
    def arm(self, arm, names, entries, tier="p-approach-a"):
        v = RR.box_verdict({arm: section(*names)}, {"repeats-%s.json" % arm: doc(entries, arm=arm)})[arm]
        got = RR.decide(baseline(), tier, arm, section(*names), v["rows"])
        e = {k: got[k] for k in RR.CLASS_LISTS + ("blocking",)}
        e.update({"tier": tier, "arm": arm, "not_repeated": [n for n in got["blocking"] if n in got["needs_repeats"]], "repeats": v["rows"]})
        return e

    def test_a_first_failure_is_listed_also_when_each_repeat_passed(self):
        name = ENTRIES[0][1]
        lines, held = RR.report_lines([self.arm("wc", (A, name), [entry(A, 5), entry(name, 5)])], 40)
        text = "\n".join(lines)
        self.assertIn("- `p-approach-a wc` `%s` (5 of 5 repeats passed)" % A, text)
        self.assertIn("- `p-approach-a wc` `%s` (5 of 5 repeats passed)" % name, text)
        self.assertEqual(held, 0)

    def test_the_marks_say_why_a_name_has_no_count(self):
        known = ENTRIES[1][1]
        lines, _ = RR.report_lines([self.arm("wp", (A, B, known), [entry(A, 0), entry(known, 0, 0, "hint")])], 40)
        text = "\n".join(lines)
        self.assertIn("`%s` (blocks, 0 of 5 repeats passed)" % A, text)
        self.assertIn("`%s` (blocks, not repeated: no-entry)" % B, text)
        self.assertIn("`%s`\n" % known, text + "\n")

    def test_a_name_with_no_row_says_that_no_repeat_result_was_read(self):
        # no row means COLLECT has no repeat result for the box (a refused signed object, a lost box). "no-entry" is a statement about the box file, and it was not read
        arm = self.arm("wp", (A, B), [entry(A, 0)])
        arm["repeats"] = []
        text = "\n".join(RR.report_lines([arm], 40)[0])
        self.assertIn("`%s` (blocks, not repeated: unread)" % A, text)
        self.assertNotIn("no-entry", text)

    def test_the_cap_holds_across_arms_and_new_names_come_first(self):
        known = ENTRIES[1][1]
        arms = [self.arm("wp", (known,), []), self.arm("wc", (A, B), [])]
        lines, held = RR.report_lines(arms, 2)
        self.assertEqual(sum(ln.startswith("- ") for ln in lines), 2)
        self.assertEqual(held, sum(len(e[k]) for e in arms for k in RR.CLASS_LISTS) - 2)
        self.assertEqual([ln.split("`")[3] for ln in lines if ln.startswith("- ")], [A, B])

    def test_a_blocking_name_is_inside_the_cap_when_many_others_come_before_it(self):
        passed = ["p %02d" % i for i in range(5)]   # new wc names that passed each repeat: listed, not blocking
        flaky = ENTRIES[0][1]
        arm = self.arm("wc", passed + [flaky], [entry(n) for n in passed] + [entry(flaky, 0)])
        self.assertEqual(arm["blocking"], [flaky])
        lines, held = RR.report_lines([arm], 3)
        listed = [ln.split("`")[3] for ln in lines if ln.startswith("- ")]
        total = sum(len(arm[k]) for k in RR.CLASS_LISTS)
        self.assertEqual((listed, held), ([passed[0], passed[1], flaky], total - 3))


if __name__ == "__main__":
    unittest.main()
