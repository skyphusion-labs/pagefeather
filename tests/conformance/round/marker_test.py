#!/usr/bin/env python3
"""The open-round marker (#4764, threat model MUST 28): unit tests of marker.py, the guards on who may release the lock, and the COLLECT side. The START side is in start_test.py."""
import ast
import json
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))

import collect as CO  # noqa: E402
import collect_io as IO  # noqa: E402
import config as BC  # noqa: E402
import kinds as K  # noqa: E402
import marker as M  # noqa: E402
import plan as P  # noqa: E402
import record as R  # noqa: E402
import start as T  # noqa: E402

RUN = "run0123456789ab"
OTHER = "run000000000000"
KEY = "run/open/" + RUN


class R2Fake:
    """The calls RoundStore makes on r2.R2: a dict, with switches for the failures."""

    def __init__(self, **fail):
        self.o, self.fail, self.log = {}, fail, []

    def get(self, key):
        return (500, b"") if self.fail.get("get") else ((200, self.o[key]) if key in self.o else (404, b""))

    def put_if_absent(self, key, data):
        self.log.append(("put_if_absent", key))
        if self.fail.get("unsure"):
            return None
        if key in self.o:
            return False
        self.o[key] = bytes(data)
        return True

    def delete(self, key):
        self.log.append(("delete", key))
        if self.fail.get("delete"):
            return 403
        if not self.fail.get("stuck"):
            self.o.pop(key, None)
        return 204

    def exists(self, key):
        return key in self.o


def stores(**marker_fail):
    lr, mr = R2Fake(), R2Fake(**marker_fail)
    lr.o[R.LOCK_KEY] = RUN.encode()
    mr.o[KEY] = M.body(RUN, 1000)
    return lr, mr, IO.RoundStore(lr, None, markers=IO.RoundStore(mr, None))


class Format(unittest.TestCase):
    def test_the_key_and_the_body_are_the_ones_the_monitor_reads(self):
        self.assertEqual(M.key_for(RUN), KEY)
        self.assertEqual(json.loads(M.body(RUN, 1791000000)), {"run_id": RUN, "deadline": 1791000000})
        for bad in ("run1", "run0123456789AB", "run0123456789ab/x", "../x"):
            with self.assertRaises(K.Refused):
                M.key_for(bad)
        for bad in ("5", 5.0, True, 0, -1):
            with self.assertRaises(K.Refused):
                M.body(RUN, bad)

    def test_the_second_clock_is_the_longest_legal_round(self):
        self.assertEqual(M.MAX_OPEN_S, K.TOKEN_CAP_S + T.DEADLINE_SLACK_S)
        self.assertEqual(M.MAX_OPEN_S, 93600)   # skyphusion-monitor holds the same number


class Create(unittest.TestCase):
    def test_a_marker_is_created_once_and_read_back(self):
        r = R2Fake()
        s = IO.RoundStore(r, None)
        M.create(s, RUN, 1000)
        first = r.o[KEY]
        with self.assertRaises(K.Refused) as c:
            M.create(s, RUN, 2000)
        self.assertEqual(c.exception.code, "MARKER_EXISTS")
        self.assertEqual(r.o[KEY], first)   # MUST 4: never written a second time

    def test_an_answer_that_is_neither_created_nor_exists_refuses(self):
        with self.assertRaises(K.Refused) as c:
            M.create(IO.RoundStore(R2Fake(unsure=True), None), RUN, 1000)
        self.assertEqual(c.exception.code, "MARKER_UNREADABLE")

    def test_a_marker_that_does_not_read_back_refuses(self):
        with self.assertRaises(K.Refused) as c:
            M.create(IO.RoundStore(R2Fake(get=True), None), RUN, 1000)
        self.assertEqual(c.exception.code, "MARKER_NOT_READ_BACK")


class Release(unittest.TestCase):
    def test_the_lock_goes_first_then_the_marker(self):
        lr, mr, st = stores()
        self.assertIsNone(st.release_lock(RUN))
        self.assertEqual((lr.o, mr.o), ({}, {}))

    def test_a_lock_that_stays_keeps_the_marker(self):   # MUST 2
        for fail in ("delete", "stuck"):
            lr, mr, st = stores()
            lr.fail[fail] = True
            with self.assertRaises(K.Refused):
                st.release_lock(RUN)
            self.assertIn(KEY, mr.o, fail)

    def test_a_lock_of_another_run_keeps_the_marker(self):
        lr, mr, st = stores()
        lr.o[R.LOCK_KEY] = OTHER.encode()
        with self.assertRaises(K.Refused):
            st.release_lock(RUN)
        self.assertIn(KEY, mr.o)

    def test_a_marker_that_stays_has_its_own_code_and_the_lock_is_released(self):
        for fail in ("delete", "stuck"):
            lr, mr, st = stores(**{fail: True})
            self.assertEqual(st.release_lock(RUN), "MARKER_DELETE_FAILED", fail)
            self.assertEqual(lr.o, {})

    def test_a_store_without_a_marker_store_releases_nothing(self):
        lr = R2Fake()
        lr.o[R.LOCK_KEY] = RUN.encode()
        with self.assertRaises(K.Refused) as c:
            IO.RoundStore(lr, None).release_lock(RUN)
        self.assertEqual(c.exception.code, "MARKER_STORE_ABSENT")
        self.assertIn(R.LOCK_KEY, lr.o)

    def test_discard_never_deletes_the_marker_of_a_held_lock(self):
        lr, mr, st = stores()
        self.assertIsNone(M.discard(st, st.markers, RUN))
        self.assertIn(KEY, mr.o)

    def test_discard_keeps_the_marker_and_says_so_when_the_lock_cannot_be_read(self):
        lr, mr, st = stores()
        lr.fail["get"] = True
        self.assertEqual(M.discard(st, st.markers, RUN), "MARKER_KEPT_LOCK_UNREAD")
        self.assertIn(KEY, mr.o)

        class Raises:
            def get(self, key):
                raise OSError("an API error with text that must not come out")

        self.assertEqual(M.discard(Raises(), st.markers, RUN), "MARKER_KEPT_LOCK_UNREAD")
        self.assertIn(KEY, mr.o)

    def test_discard_deletes_when_this_run_does_not_hold_the_lock(self):
        for lock in (None, OTHER.encode()):
            lr, mr, st = stores()
            lr.o = {R.LOCK_KEY: lock} if lock else {}
            self.assertIsNone(M.discard(st, st.markers, RUN))
            self.assertEqual(mr.o, {})


class Collect(unittest.TestCase):
    def test_a_marker_that_stays_adds_a_code_and_an_issue_and_nothing_else(self):
        lr, mr, st = stores(delete=True)
        out = {"codes": [], "issues": [], "status": "open", "closed": True}
        CO._release_lock(st, RUN, out)
        self.assertEqual((out["codes"], [i["code"] for i in out["issues"]], out["status"], out["closed"]), (["MARKER_DELETE_FAILED"], ["MARKER_DELETE_FAILED"], "open", True))

    def test_a_failed_lock_release_keeps_the_marker_and_its_code(self):
        lr, mr, st = stores()
        lr.fail["delete"] = True
        out = {"codes": [], "issues": []}
        CO._release_lock(st, RUN, out)
        self.assertEqual(out["codes"], ["LOCK_RELEASE_FAILED"])
        self.assertIn(KEY, mr.o)


class Guards(unittest.TestCase):
    def test_the_record_lock_is_released_in_one_place_only(self):   # MUST 1
        calls = []
        for name in sorted(os.listdir(HERE)):
            if not name.endswith(".py") or name.endswith("_test.py") or name in ("fakes.py", "rfakes.py"):
                continue
            with open(os.path.join(HERE, name), encoding="utf-8") as f:
                tree = ast.parse(f.read())
            for n in ast.walk(tree):
                if isinstance(n, ast.Attribute) and n.attr == "release_lock" and isinstance(n.value, ast.Name) and n.value.id in ("R", "REC", "record"):
                    calls.append(name)
                elif isinstance(n, ast.Name) and n.id == "release_lock" or isinstance(n, ast.ImportFrom) and any(a.name == "release_lock" for a in n.names):
                    calls.append(name)
        self.assertEqual(calls, ["marker.py"])

    def test_no_minted_token_can_reach_the_marker_bucket(self):   # MUST 3, SM-09
        c = BC.CONSTANTS
        self.assertNotEqual(c["marker_bucket"], c["results_bucket"])
        self.assertNotEqual(c["results_account"], c["job_account"])
        built = P.make_plan("cq7k2m", "a" * 40, "canary", ["p-approach-a", "p-paid-dosql"])
        for j in built["plan"]["jobs"]:
            text = json.dumps(j)
            self.assertNotIn(c["marker_bucket"], text)
            self.assertNotIn(c["results_account"], text)


if __name__ == "__main__":
    unittest.main()
